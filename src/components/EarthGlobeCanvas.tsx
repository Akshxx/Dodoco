import { useState, useEffect, useRef, useMemo, useCallback } from 'react';
import Globe, { type GlobeMethods } from 'react-globe.gl';
import * as THREE from 'three';
import {
  Play,
  Pause,
  RotateCcw,
  Layers,
  Flame,
  Grid3X3,
  Sun,
  Moon,
  AlertTriangle,
} from 'lucide-react';
import type { FireEvent, Intensity } from '@/services/apiTypes';

export interface EarthGlobeCanvasProps {
  fires: FireEvent[];
  onFireSelect: (fire: FireEvent) => void;
  isLoading: boolean;
}

type EarthSurface = 'natural' | 'night';

const DEFAULT_POV = { lat: 18, lng: 15, altitude: 2.2 };

// Natural blackbody thermal palette for pinpoint cores, hover badges & legend
const INTENSITY_STYLE: Record<
  Intensity,
  { coreHex: string; hex: string; badgeBg: string; badgeText: string; label: string; severity: number; pulseMask: number }
> = {
  extreme: {
    coreHex: '#fff5d6',
    hex: '#ef4423',
    badgeBg: 'rgba(220, 38, 38, 0.22)',
    badgeText: '#fca5a5',
    label: 'EXTREME',
    severity: 1.0,
    pulseMask: 1.0,
  },
  high: {
    coreHex: '#ffe3a3',
    hex: '#ff6f1a',
    badgeBg: 'rgba(234, 88, 12, 0.22)',
    badgeText: '#fdba74',
    label: 'HIGH',
    severity: 0.8,
    pulseMask: 0.62,
  },
  medium: {
    coreHex: '#ffd27d',
    hex: '#f59e0b',
    badgeBg: 'rgba(245, 158, 11, 0.22)',
    badgeText: '#fcd34d',
    label: 'MEDIUM',
    severity: 0.58,
    pulseMask: 0.0,
  },
  low: {
    coreHex: '#fde68a',
    hex: '#d99116',
    badgeBg: 'rgba(250, 204, 21, 0.18)',
    badgeText: '#fde68a',
    label: 'LOW',
    severity: 0.36,
    pulseMask: 0.0,
  },
};

const INTENSITY_ORDER: Intensity[] = ['low', 'medium', 'high', 'extreme'];

function createStarSpriteTexture(): THREE.CanvasTexture {
  const size = 32;
  const canvas = document.createElement('canvas');
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext('2d')!;
  const half = size / 2;
  const grad = ctx.createRadialGradient(half, half, 0, half, half, half);
  grad.addColorStop(0, 'rgba(255,255,255,1)');
  grad.addColorStop(0.35, 'rgba(235,245,255,0.7)');
  grad.addColorStop(1, 'rgba(200,220,255,0)');
  ctx.fillStyle = grad;
  ctx.fillRect(0, 0, size, size);
  const texture = new THREE.CanvasTexture(canvas);
  texture.needsUpdate = true;
  return texture;
}

/**
 * Great-circle angular distance (in degrees) between two lat/lng points.
 * Correctly handles longitude wrapping across the antimeridian (±180°).
 */
function greatCircleDeg(lat1: number, lng1: number, lat2: number, lng2: number): number {
  const toRad = Math.PI / 180;
  const p1 = lat1 * toRad;
  const p2 = lat2 * toRad;
  let dLng = lng2 - lng1;
  if (dLng > 180) dLng -= 360;
  else if (dLng < -180) dLng += 360;
  const dp = (lat2 - lat1) * toRad;
  const dl = dLng * toRad;
  const a =
    Math.sin(dp * 0.5) * Math.sin(dp * 0.5) +
    Math.cos(p1) * Math.cos(p2) * Math.sin(dl * 0.5) * Math.sin(dl * 0.5);
  return (2 * Math.atan2(Math.sqrt(a), Math.sqrt(Math.max(0, 1 - a)))) / toRad;
}

interface ThermalInstanceSet {
  mesh: THREE.InstancedMesh;
  material: THREE.ShaderMaterial;
  dispose: () => void;
}

/**
 * Builds localized, surface-conforming spherical thermal footprints using a
 * single GPU-instanced ShaderMaterial.
 *
 * Why this replaces the previous global 2048x1024 equirectangular texture:
 * - Zero artificial continent-wide merging (each fire has a localized,
 *   geographically adaptive angular radius: ~0.95°–1.92° outer zero-fade,
 *   visible core ~0.25°–0.75°).
 * - Infinite analytical resolution at any zoom level (no blurry texels).
 * - True spherical projection matching three-globe's polar2Cartesian().
 * - Keeps FRP intensity and local spatial density conceptually distinct:
 *   intensity controls core temperature/color; density only subtly enriches
 *   the outer deep-crimson halo of genuine clusters.
 * - Zero wasted ocean memory and proper Three.js disposal on updates/unmount.
 */
function buildLocalizedThermalLayer(
  globeRadius: number,
  fires: FireEvent[]
): ThermalInstanceSet {
  // Sort ascending so lower-intensity halos render beneath crisp higher-FRP cores
  const sorted = [...fires]
    .filter((f) => Number.isFinite(f.coordinates[0]) && Number.isFinite(f.coordinates[1]))
    .sort((a, b) => a.frp - b.frp);

  const count = sorted.length;

  // Subdivided unit quad mapped onto an exact spherical tangent cap in vertex shader
  const geometry = new THREE.PlaneGeometry(2, 2, 10, 10);

  const aGeo = new Float32Array(count * 2); // [latRad, lngRad]
  const aParams = new Float32Array(count * 4); // [angularRadiusRad, severity, pulseStrength, seed]
  const aDensity = new Float32Array(count); // [0..1 local cluster density, distinct from FRP]

  // Fast local density & nearest-neighbor spatial lookup (bucketed for large datasets)
  const useBucket = count > 250;
  const BUCKET_DEG = 4;
  const buckets = useBucket ? new Map<string, number[]>() : null;
  if (buckets) {
    for (let i = 0; i < count; i++) {
      const by = Math.floor((sorted[i].coordinates[0] + 90) / BUCKET_DEG);
      const bx = Math.floor((sorted[i].coordinates[1] + 180) / BUCKET_DEG);
      const key = `${bx},${by}`;
      let list = buckets.get(key);
      if (!list) {
        list = [];
        buckets.set(key, list);
      }
      list.push(i);
    }
  }

  const maxGridX = Math.ceil(360 / BUCKET_DEG);
  const toRad = Math.PI / 180;

  for (let i = 0; i < count; i++) {
    const fire = sorted[i];
    const [lat, lng] = fire.coordinates;
    const style = INTENSITY_STYLE[fire.intensity];
    const frp = Math.max(fire.frp, 1);
    const frpNorm = Math.min(Math.log1p(frp) / Math.log1p(12000), 1.0);

    // Measure true spherical proximity to other detections
    let neighbors = 0;
    let nearestDeg = 999;

    const visitNeighbor = (j: number) => {
      if (j === i) return;
      const other = sorted[j];
      const d = greatCircleDeg(lat, lng, other.coordinates[0], other.coordinates[1]);
      if (d < nearestDeg) nearestDeg = d;
      if (d < 3.2) neighbors += 1;
    };

    if (buckets) {
      const by = Math.floor((lat + 90) / BUCKET_DEG);
      const bx = Math.floor((lng + 180) / BUCKET_DEG);
      for (let dy = -1; dy <= 1; dy++) {
        for (let dx = -1; dx <= 1; dx++) {
          const wx = ((bx + dx) % maxGridX + maxGridX) % maxGridX;
          const list = buckets.get(`${wx},${by + dy}`);
          if (list) {
            for (let k = 0; k < list.length; k++) visitNeighbor(list[k]);
          }
        }
      }
    } else {
      for (let j = 0; j < count; j++) visitNeighbor(j);
    }

    // Conceptually separate: density tracks spatial clustering (0..1), NOT fire severity
    const density = Math.min(neighbors / 7, 1.0);

    // Geographically localized outer zero-fade radius (degrees):
    // Visible region is ~45-55% of this outer fade limit so distant clusters never merge.
    const baseRadiusDeg =
      fire.intensity === 'extreme'
        ? 1.55 + frpNorm * 0.35
        : fire.intensity === 'high'
          ? 1.24 + frpNorm * 0.30
          : fire.intensity === 'medium'
            ? 0.98 + frpNorm * 0.24
            : 0.78 + frpNorm * 0.18;

    // Adaptively tighten slightly in tight clusters so individual fires stay distinct
    const tightFactor =
      nearestDeg < 1.8 ? 0.76 + 0.24 * Math.max(0, nearestDeg / 1.8) : 1.0;
    const radiusRad = baseRadiusDeg * tightFactor * toRad;

    // Deterministic severity driven purely by real intensity + FRP
    const severity = Math.min(1.0, style.severity * 0.65 + frpNorm * 0.40);
    const seed = ((i * 1.6180339 + Math.abs(lat) * 0.37 + Math.abs(lng) * 0.71) % 100);

    aGeo[i * 2] = lat * toRad;
    aGeo[i * 2 + 1] = lng * toRad;
    aParams[i * 4] = radiusRad;
    aParams[i * 4 + 1] = severity;
    aParams[i * 4 + 2] = style.pulseMask;
    aParams[i * 4 + 3] = seed;
    aDensity[i] = density;
  }

  geometry.setAttribute('aGeo', new THREE.InstancedBufferAttribute(aGeo, 2));
  geometry.setAttribute('aParams', new THREE.InstancedBufferAttribute(aParams, 4));
  geometry.setAttribute('aDensity', new THREE.InstancedBufferAttribute(aDensity, 1));

  const material = new THREE.ShaderMaterial({
    uniforms: {
      uGlobeRadius: { value: globeRadius },
      uTime: { value: 0 },
      uNightMode: { value: 0 },
    },
    vertexShader: `
      attribute vec2 aGeo;
      attribute vec4 aParams;
      attribute float aDensity;

      uniform float uGlobeRadius;

      varying vec2 vLocal;
      varying vec4 vParams;
      varying float vDensity;

      void main() {
        float lat = aGeo.x;
        float lng = aGeo.y;
        float angRadius = aParams.x;

        // Exact orthonormal tangent frame matching three-globe polar2Cartesian(lat, lng)
        float cosLat = cos(lat);
        float sinLat = sin(lat);
        float cosLng = cos(lng);
        float sinLng = sin(lng);

        vec3 normal = vec3(cosLat * sinLng, sinLat, cosLat * cosLng);
        vec3 east   = vec3(cosLng, 0.0, -sinLng);
        vec3 north  = vec3(-sinLat * sinLng, cosLat, -sinLat * cosLng);

        // Project flat grid point onto exact great-circle spherical cap
        vec2 offset = position.xy * angRadius;
        float dist = length(offset);
        vec3 dir;
        if (dist < 1e-6) {
          dir = normal;
        } else {
          vec3 tangentDir = (east * offset.x + north * offset.y) / dist;
          dir = normal * cos(dist) + tangentDir * sin(dist);
        }

        // Flush with Earth curvature (0.20% radius offset prevents z-fighting)
        vec3 spherePos = dir * (uGlobeRadius * 1.0020);

        vLocal = position.xy;
        vParams = aParams;
        vDensity = aDensity;

        gl_Position = projectionMatrix * modelViewMatrix * vec4(spherePos, 1.0);
      }
    `,
    fragmentShader: `
      uniform float uTime;
      uniform float uNightMode;

      varying vec2 vLocal;
      varying vec4 vParams;
      varying float vDensity;

      float hash21(vec2 p) {
        p = fract(p * vec2(123.34, 456.21));
        p += dot(p, p + 45.32);
        return fract(p.x * p.y);
      }

      float noise2(vec2 p) {
        vec2 i = floor(p);
        vec2 f = fract(p);
        f = f * f * (3.0 - 2.0 * f);
        float a = hash21(i);
        float b = hash21(i + vec2(1.0, 0.0));
        float c = hash21(i + vec2(0.0, 1.0));
        float d = hash21(i + vec2(1.0, 1.0));
        return mix(mix(a, b, f.x), mix(c, d, f.x), f.y);
      }

      // Restrained professional satellite thermal ramp:
      // low: deep crimson/dark red -> medium: red-orange -> high: vivid orange/amber
      // -> extreme: bright amber with a tiny restrained yellow-white core
      vec3 thermalPalette(float t) {
        vec3 deepCrimson = vec3(0.46, 0.04, 0.03);
        vec3 darkRed     = vec3(0.72, 0.11, 0.03);
        vec3 redOrange   = vec3(0.90, 0.27, 0.04);
        vec3 vividAmber  = vec3(0.98, 0.58, 0.09);
        vec3 brightAmber = vec3(1.00, 0.78, 0.28);
        vec3 warmCore    = vec3(1.00, 0.92, 0.66);

        vec3 col = mix(deepCrimson, darkRed, smoothstep(0.00, 0.28, t));
        col = mix(col, redOrange, smoothstep(0.24, 0.56, t));
        col = mix(col, vividAmber, smoothstep(0.52, 0.78, t));
        col = mix(col, brightAmber, smoothstep(0.76, 0.92, t));
        col = mix(col, warmCore, smoothstep(0.90, 1.00, t));
        return col;
      }

      void main() {
        float r = length(vLocal);
        if (r >= 1.0) discard;

        float severity = vParams.y;
        float pulseMask = vParams.z;
        float seed = vParams.w;

        // Subtle organic irregularity strictly in outer halo (keeps GPS core pinned)
        float n = noise2(vLocal * 3.2 + seed) * 0.65 + noise2(vLocal * 6.4 - seed * 0.7) * 0.35;
        float outerMask = smoothstep(0.18, 0.75, r);
        float rOrganic = r + (n - 0.5) * 0.16 * outerMask;
        rOrganic = max(0.0, rOrganic);

        // Restrained thermal scintillation exclusively on high/extreme cores
        float shimmer = 1.0 + sin(uTime * 1.45 + seed * 1.9) * 0.055 * pulseMask;

        // Dual Gaussian thermal falloff: soft outer halo + crisp compact core
        float haloShape = exp(-rOrganic * rOrganic * 5.8) * smoothstep(0.96, 0.24, r);
        float coreShape = exp(-r * r * 44.0) * smoothstep(0.46, 0.0, r);

        // Keep intensity & density conceptually distinct:
        // - severity (FRP) drives core brightness & palette position
        // - density only subtly enriches the outer deep-crimson halo of true clusters
        float haloEnergy = haloShape * (0.30 + severity * 0.26 + vDensity * 0.10);
        float coreEnergy = coreShape * (0.42 + severity * 0.58) * shimmer;

        // Temperature coordinate for color ramp (low fires stay dark red/crimson,
        // medium reach red-orange, high reach vivid amber, ONLY extreme reaches small warm core)
        float tempCoord = clamp(
          max(
            haloShape * (0.14 + severity * 0.42),
            coreShape * (0.32 + severity * 0.68)
          ),
          0.0,
          1.0
        );

        vec3 color = thermalPalette(tempCoord);

        // Carefully controlled opacity keeps continents, forests & deserts crisp beneath
        float modeScale = mix(0.84, 1.06, uNightMode);
        float alpha = clamp((haloEnergy * 0.68 + coreEnergy * 0.88) * modeScale, 0.0, 0.90);

        if (alpha < 0.008) discard;

        // Subtle radiance lift in Night mode only (no blinding white wash in Natural mode)
        color *= mix(0.98, 1.14, uNightMode);

        gl_FragColor = vec4(color, alpha);
      }
    `,
    transparent: true,
    depthWrite: false,
    depthTest: true,
    blending: THREE.NormalBlending,
    side: THREE.FrontSide,
  });

  const mesh = new THREE.InstancedMesh(geometry, material, Math.max(count, 1));
  mesh.count = count;
  mesh.name = 'dodoco-thermal-heatmap';
  mesh.renderOrder = 3;
  // Instances are displaced onto the full globe sphere in the vertex shader
  mesh.frustumCulled = false;

  // Identity instance matrices (all placement is done in vertex shader from aGeo)
  const identity = new THREE.Matrix4();
  for (let i = 0; i < count; i++) {
    mesh.setMatrixAt(i, identity);
  }
  mesh.instanceMatrix.needsUpdate = true;

  return {
    mesh,
    material,
    dispose: () => {
      geometry.dispose();
      material.dispose();
    },
  };
}

/** Create procedural astronomical starfield with subtle temperature variance */
function buildStarfield(): { points: THREE.Points; dispose: () => void } {
  const count = 2200;
  const positions = new Float32Array(count * 3);
  const colors = new Float32Array(count * 3);

  const palette = [
    new THREE.Color('#dce9ff'), // blue-white
    new THREE.Color('#f4f7ff'), // pure white
    new THREE.Color('#fff6e5'), // warm white
    new THREE.Color('#ffdcb8'), // faint amber star
  ];

  let seed = 4219;
  const rand = () => {
    seed = (seed * 16807) % 2147483647;
    return (seed - 1) / 2147483646;
  };

  for (let i = 0; i < count; i++) {
    const radius = 580 + rand() * 340;
    const theta = rand() * Math.PI * 2;
    const phi = Math.acos(2 * rand() - 1);

    positions[i * 3] = radius * Math.sin(phi) * Math.cos(theta);
    positions[i * 3 + 1] = radius * Math.sin(phi) * Math.sin(theta);
    positions[i * 3 + 2] = radius * Math.cos(phi);

    const tint = palette[Math.floor(rand() * palette.length)];
    const brightness = 0.35 + Math.pow(rand(), 2.2) * 0.65;
    colors[i * 3] = tint.r * brightness;
    colors[i * 3 + 1] = tint.g * brightness;
    colors[i * 3 + 2] = tint.b * brightness;
  }

  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.BufferAttribute(positions, 3));
  geometry.setAttribute('color', new THREE.BufferAttribute(colors, 3));

  const spriteTex = createStarSpriteTexture();
  const material = new THREE.PointsMaterial({
    size: 2.1,
    map: spriteTex,
    vertexColors: true,
    transparent: true,
    opacity: 0.85,
    depthWrite: false,
    blending: THREE.AdditiveBlending,
    sizeAttenuation: true,
  });

  const points = new THREE.Points(geometry, material);
  points.name = 'dodoco-starfield';
  return {
    points,
    dispose: () => {
      geometry.dispose();
      material.dispose();
      spriteTex.dispose();
    },
  };
}

/** Subtle orbital limb Fresnel scatter shell (authentic blue horizon rim) */
function buildFresnelHalo(globeRadius: number): { mesh: THREE.Mesh; dispose: () => void } {
  const geometry = new THREE.SphereGeometry(globeRadius * 1.008, 72, 72);
  const material = new THREE.ShaderMaterial({
    uniforms: {
      glowColor: { value: new THREE.Color('#6db8ff') },
    },
    vertexShader: `
      varying vec3 vNormal;
      varying vec3 vViewPosition;
      void main() {
        vNormal = normalize(normalMatrix * normal);
        vec4 mvPosition = modelViewMatrix * vec4(position, 1.0);
        vViewPosition = -mvPosition.xyz;
        gl_Position = projectionMatrix * mvPosition;
      }
    `,
    fragmentShader: `
      uniform vec3 glowColor;
      varying vec3 vNormal;
      varying vec3 vViewPosition;
      void main() {
        vec3 viewDir = normalize(vViewPosition);
        float rim = 1.0 - max(dot(normalize(vNormal), viewDir), 0.0);
        float intensity = pow(rim, 3.8) * 0.48;
        gl_FragColor = vec4(glowColor, intensity);
      }
    `,
    transparent: true,
    blending: THREE.AdditiveBlending,
    depthWrite: false,
    side: THREE.FrontSide,
  });

  const mesh = new THREE.Mesh(geometry, material);
  mesh.name = 'dodoco-fresnel-rim';
  mesh.renderOrder = 2;
  return {
    mesh,
    dispose: () => {
      geometry.dispose();
      material.dispose();
    },
  };
}

const EarthGlobeCanvas = ({ fires, onFireSelect, isLoading }: EarthGlobeCanvasProps) => {
  const containerRef = useRef<HTMLDivElement>(null);
  const globeRef = useRef<GlobeMethods | undefined>(undefined);
  const thermalMatRef = useRef<THREE.ShaderMaterial | null>(null);
  const thermalSetRef = useRef<ThermalInstanceSet | null>(null);
  const [dimensions, setDimensions] = useState({ width: 0, height: 0 });
  const [globeReady, setGlobeReady] = useState(false);

  // Interactive controls state
  const [surface, setSurface] = useState<EarthSurface>('natural');
  const [autoRotate, setAutoRotate] = useState(true);
  const [showMarkers, setShowMarkers] = useState(true);
  const [showHeatmap, setShowHeatmap] = useState(true);
  const [showGraticules, setShowGraticules] = useState(false);
  const [hoveredFire, setHoveredFire] = useState<FireEvent | null>(null);
  const [hasInteracted, setHasInteracted] = useState(false);
  const [contextLost, setContextLost] = useState(false);

  const isLive = fires.length > 0 && fires[0].id.startsWith('firms-');

  // High-resolution local NASA Earth textures
  const earthTextures = useMemo(() => {
    const loader = new THREE.TextureLoader();
    const blueMarble = loader.load('/earth/earth-blue-marble.jpg');
    blueMarble.colorSpace = THREE.SRGBColorSpace;
    const night = loader.load('/earth/earth-night.jpg');
    night.colorSpace = THREE.SRGBColorSpace;
    const topology = loader.load('/earth/earth-topology.png');
    const water = loader.load('/earth/earth-water.png');
    return { blueMarble, night, topology, water };
  }, []);

  useEffect(() => {
    return () => {
      Object.values(earthTextures).forEach((t) => t.dispose());
    };
  }, [earthTextures]);

  // Custom realistic MeshPhongMaterial tuned for matte continents + subtle ocean glint
  const globeMaterial = useMemo(() => {
    return new THREE.MeshPhongMaterial({
      map: earthTextures.blueMarble,
      bumpMap: earthTextures.topology,
      bumpScale: 9,
      specularMap: earthTextures.water,
      specular: new THREE.Color('#2d5985'),
      shininess: 16,
    });
  }, [earthTextures]);

  useEffect(() => {
    return () => {
      globeMaterial.dispose();
    };
  }, [globeMaterial]);

  // Update Earth material & lighting when switching Natural <-> Night surface
  useEffect(() => {
    if (surface === 'natural') {
      globeMaterial.map = earthTextures.blueMarble;
      globeMaterial.emissiveMap = null;
      globeMaterial.emissive = new THREE.Color('#000000');
      globeMaterial.emissiveIntensity = 0;
      globeMaterial.specular = new THREE.Color('#2d5985');
      globeMaterial.shininess = 16;
      globeMaterial.bumpScale = 9;
    } else {
      globeMaterial.map = earthTextures.night;
      globeMaterial.emissiveMap = earthTextures.night;
      globeMaterial.emissive = new THREE.Color('#ffcf96');
      globeMaterial.emissiveIntensity = 0.6;
      globeMaterial.specular = new THREE.Color('#13243b');
      globeMaterial.shininess = 8;
      globeMaterial.bumpScale = 4;
    }
    globeMaterial.needsUpdate = true;

    if (thermalMatRef.current) {
      thermalMatRef.current.uniforms.uNightMode.value = surface === 'night' ? 1.0 : 0.0;
    }

    if (globeRef.current && globeReady) {
      if (surface === 'natural') {
        const sun = new THREE.DirectionalLight('#fff5e6', 2.05);
        sun.position.set(190, 90, 175);
        const rim = new THREE.DirectionalLight('#60a5fa', 0.45);
        rim.position.set(-200, -40, -160);
        const hemi = new THREE.HemisphereLight('#c8e1ff', '#162844', 0.65);
        const amb = new THREE.AmbientLight('#8fb3dc', 0.52);
        globeRef.current.lights([amb, hemi, sun, rim]);
      } else {
        const amb = new THREE.AmbientLight('#6b88b5', 0.72);
        const sun = new THREE.DirectionalLight('#8ab4f8', 0.55);
        sun.position.set(180, 70, 160);
        const rim = new THREE.DirectionalLight('#4f9cf9', 0.5);
        rim.position.set(-180, 40, -160);
        globeRef.current.lights([amb, sun, rim]);
      }
    }
  }, [surface, earthTextures, globeMaterial, globeReady]);

  // Track responsive container size cleanly
  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    const update = () => {
      setDimensions({ width: el.clientWidth, height: el.clientHeight });
    };
    update();
    const ro = new ResizeObserver(update);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  // Configure OrbitControls, starfield, Fresnel halo, thermal shader mesh, and GPU context guard
  useEffect(() => {
    if (!globeReady || !globeRef.current) return;
    const globe = globeRef.current;
    const scene = globe.scene();
    const renderer = globe.renderer();
    const controls = globe.controls();

    renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    renderer.toneMapping = THREE.ACESFilmicToneMapping;
    renderer.toneMappingExposure = 1.06;

    const maxAniso = renderer.capabilities.getMaxAnisotropy();
    Object.values(earthTextures).forEach((tex) => {
      tex.anisotropy = Math.min(maxAniso, 8);
      tex.needsUpdate = true;
    });

    globe.pointOfView(DEFAULT_POV, 0);
    controls.enableDamping = true;
    controls.dampingFactor = 0.06;
    controls.rotateSpeed = 0.55;
    controls.zoomSpeed = 0.75;
    controls.enablePan = false;
    controls.minDistance = 148;
    controls.maxDistance = 520;
    controls.autoRotateSpeed = 0.35;

    const onControlStart = () => setHasInteracted(true);
    controls.addEventListener('start', onControlStart);

    const canvas = renderer.domElement;
    const onContextLost = (e: Event) => {
      e.preventDefault();
      setContextLost(true);
    };
    const onContextRestored = () => setContextLost(false);
    canvas.addEventListener('webglcontextlost', onContextLost, false);
    canvas.addEventListener('webglcontextrestored', onContextRestored, false);

    // Scene atmosphere & starfield
    const radius = globe.getGlobeRadius();
    const starfield = buildStarfield();
    const halo = buildFresnelHalo(radius);

    scene.add(starfield.points);
    scene.add(halo.mesh);

    // Restrained GPU-only animation loop (1 float uniform update per frame)
    const prefersReducedMotion =
      typeof window !== 'undefined' &&
      window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    let rafId = 0;
    const startMs = performance.now();
    const tick = (now: number) => {
      if (thermalMatRef.current && !prefersReducedMotion) {
        thermalMatRef.current.uniforms.uTime.value = (now - startMs) * 0.001;
      }
      rafId = requestAnimationFrame(tick);
    };
    if (!prefersReducedMotion) {
      rafId = requestAnimationFrame(tick);
    }

    return () => {
      cancelAnimationFrame(rafId);
      controls.removeEventListener('start', onControlStart);
      canvas.removeEventListener('webglcontextlost', onContextLost);
      canvas.removeEventListener('webglcontextrestored', onContextRestored);
      scene.remove(starfield.points);
      scene.remove(halo.mesh);
      starfield.dispose();
      halo.dispose();
    };
  }, [globeReady, earthTextures]);

  // Rebuild instanced localized thermal layer only when fire data changes (disposes old GPU buffers)
  useEffect(() => {
    if (!globeReady || !globeRef.current) return;
    const scene = globeRef.current.scene();
    const radius = globeRef.current.getGlobeRadius();

    if (thermalSetRef.current) {
      scene.remove(thermalSetRef.current.mesh);
      thermalSetRef.current.dispose();
      thermalSetRef.current = null;
      thermalMatRef.current = null;
    }

    if (fires.length === 0) return;

    const layer = buildLocalizedThermalLayer(radius, fires);
    layer.material.uniforms.uNightMode.value = surface === 'night' ? 1.0 : 0.0;
    layer.mesh.visible = showHeatmap;

    thermalSetRef.current = layer;
    thermalMatRef.current = layer.material;
    scene.add(layer.mesh);

    return () => {
      scene.remove(layer.mesh);
      layer.dispose();
      if (thermalSetRef.current === layer) {
        thermalSetRef.current = null;
        thermalMatRef.current = null;
      }
    };
    // showHeatmap & surface sync separately without reallocating GPU buffers
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [globeReady, fires]);

  // Toggle visibility & surface radiance mode without rebuilding GPU geometry
  useEffect(() => {
    if (thermalMatRef.current) {
      thermalMatRef.current.uniforms.uNightMode.value = surface === 'night' ? 1.0 : 0.0;
    }
    if (thermalSetRef.current) {
      thermalSetRef.current.mesh.visible = showHeatmap;
    }
  }, [showHeatmap, surface]);

  // Keep auto-rotation in sync (pause while hovering a marker for effortless clicking)
  useEffect(() => {
    if (!globeReady || !globeRef.current) return;
    const controls = globeRef.current.controls();
    controls.autoRotate = autoRotate && !hoveredFire;
  }, [autoRotate, hoveredFire, globeReady]);

  // Clear hover card if markers layer is hidden
  useEffect(() => {
    if (!showMarkers) setHoveredFire(null);
  }, [showMarkers]);

  const handlePointHover = useCallback((point: object | null) => {
    setHoveredFire(point ? (point as FireEvent) : null);
  }, []);

  const handlePointClick = useCallback(
    (point: object) => {
      const fire = point as FireEvent;
      setHasInteracted(true);
      if (globeRef.current) {
        const curAlt = globeRef.current.pointOfView().altitude;
        globeRef.current.pointOfView(
          {
            lat: fire.coordinates[0],
            lng: fire.coordinates[1],
            altitude: Math.min(curAlt, 1.55),
          },
          700
        );
      }
      onFireSelect(fire);
    },
    [onFireSelect]
  );

  const handleResetView = useCallback(() => {
    if (!globeRef.current) return;
    globeRef.current.pointOfView(DEFAULT_POV, 1000);
    setHoveredFire(null);
  }, []);

  return (
    <div
      ref={containerRef}
      className="relative w-full overflow-hidden rounded-xl border border-white/10 shadow-2xl select-none"
      style={{
        height: 'clamp(460px, 72vh, 760px)',
        background:
          'radial-gradient(ellipse at 50% 44%, #071429 0%, #030812 58%, #010207 100%)',
      }}
    >
      {/* WebGL Canvas */}
      {dimensions.width > 0 && dimensions.height > 0 && !contextLost && (
        <Globe
          ref={globeRef}
          width={dimensions.width}
          height={dimensions.height}
          backgroundColor="rgba(0,0,0,0)"
          globeMaterial={globeMaterial}
          showAtmosphere={true}
          atmosphereColor={surface === 'natural' ? '#56a6ff' : '#3b82f6'}
          atmosphereAltitude={surface === 'natural' ? 0.16 : 0.13}
          showGraticules={showGraticules}
          onGlobeReady={() => setGlobeReady(true)}
          animateIn={true}
          // Surface-flush pinpoint ember cores for accurate hover/click selection
          // (Zero extruded 3D cylinders or floating circular stickers)
          pointsData={showMarkers ? fires : []}
          pointLat={(d) => (d as FireEvent).coordinates[0]}
          pointLng={(d) => (d as FireEvent).coordinates[1]}
          pointColor={(d) => {
            const f = d as FireEvent;
            if (hoveredFire?.id === f.id) return '#ffffff';
            if (f.intensity === 'extreme') return '#f5c45e';
            if (f.intensity === 'high') return '#ea6a1a';
            if (f.intensity === 'medium') return '#c83e14';
            return '#991b1b';
          }}
          pointRadius={(d) => {
            const f = d as FireEvent;
            const base = 0.12 + Math.min(Math.log1p(Math.max(f.frp, 1)) / 36, 0.16);
            return hoveredFire?.id === f.id ? base * 2.1 : base;
          }}
          pointAltitude={0.0028}
          pointResolution={10}
          pointsMerge={false}
          pointsTransitionDuration={250}
          onPointHover={handlePointHover}
          onPointClick={handlePointClick}
          showPointerCursor={(objType) => objType === 'point'}
        />
      )}

      {/* Subtle loading veil while textures initialize */}
      {(!globeReady || isLoading) && !contextLost && (
        <div
          className="absolute inset-0 flex flex-col items-center justify-center gap-3 pointer-events-none transition-opacity duration-500"
          style={{ background: globeReady ? 'transparent' : 'rgba(2,6,15,0.65)' }}
        >
          {!globeReady && (
            <>
              <div className="w-9 h-9 rounded-full border-2 border-sky-400/30 border-t-sky-400 animate-spin" />
              <p className="text-xs font-mono tracking-widest uppercase text-slate-300/80">
                Initializing Planetary View…
              </p>
            </>
          )}
        </div>
      )}

      {/* GPU context lost notice */}
      {contextLost && (
        <div className="absolute inset-0 flex flex-col items-center justify-center gap-3 bg-slate-950/95 text-center p-6">
          <AlertTriangle className="w-8 h-8 text-amber-400" />
          <p className="text-sm font-heading font-semibold text-white">
            WebGL rendering context was interrupted
          </p>
          <p className="text-xs text-slate-400 max-w-sm">
            Your GPU paused the 3D scene. Reload the page or select fires from the leaderboard below.
          </p>
        </div>
      )}

      {/* Subtle vignette around space edges for cinematic depth */}
      <div
        className="pointer-events-none absolute inset-0"
        style={{
          boxShadow: 'inset 0 0 90px rgba(0, 0, 0, 0.55)',
        }}
      />

      {/* ── Top-Left: Scientific Status Badge ───────────────────────────── */}
      <div className="pointer-events-none absolute top-3.5 left-3.5 sm:top-4 sm:left-4 z-10 flex flex-col gap-1">
        <div className="inline-flex items-center gap-2 rounded-full bg-slate-950/65 backdrop-blur-md border border-white/10 px-3 py-1.5 shadow-lg">
          <span
            className="w-2 h-2 rounded-full shrink-0"
            style={{
              backgroundColor: isLive ? '#22c55e' : '#f59e0b',
              boxShadow: isLive
                ? '0 0 8px rgba(34,197,94,0.85)'
                : '0 0 8px rgba(245,158,11,0.75)',
            }}
          />
          <span className="text-[10px] sm:text-[11px] font-mono tracking-wider uppercase text-slate-100/95">
            {isLive ? 'NASA FIRMS · Live Thermal' : 'Thermal Monitor · Demo Data'}
          </span>
        </div>
        <div className="pl-1 text-[10px] font-mono text-slate-300/70 tracking-wide">
          {fires.length} active {fires.length === 1 ? 'cluster' : 'clusters'}
          {isLoading ? ' · updating…' : ''}
        </div>
      </div>

      {/* ── Top-Right: Refined Control Bar ──────────────────────────────── */}
      <div className="absolute top-3.5 right-3.5 sm:top-4 sm:right-4 z-10 flex flex-wrap justify-end items-center gap-1.5 max-w-[65%] sm:max-w-none">
        {/* Surface mode switch */}
        <div className="inline-flex items-center rounded-full bg-slate-950/65 backdrop-blur-md border border-white/10 p-0.5 shadow-lg">
          <button
            type="button"
            onClick={() => setSurface('natural')}
            title="Natural Blue Marble satellite view"
            className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-[11px] font-medium transition-colors ${
              surface === 'natural'
                ? 'bg-white/15 text-white'
                : 'text-slate-300/70 hover:text-white'
            }`}
          >
            <Sun className="w-3.5 h-3.5" />
            <span className="hidden sm:inline">Natural</span>
          </button>
          <button
            type="button"
            onClick={() => setSurface('night')}
            title="Night Black Marble thermal view"
            className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-[11px] font-medium transition-colors ${
              surface === 'night'
                ? 'bg-white/15 text-white'
                : 'text-slate-300/70 hover:text-white'
            }`}
          >
            <Moon className="w-3.5 h-3.5" />
            <span className="hidden sm:inline">Night</span>
          </button>
        </div>

        {/* Layer toggles */}
        <div className="inline-flex items-center rounded-full bg-slate-950/65 backdrop-blur-md border border-white/10 p-0.5 shadow-lg">
          <button
            type="button"
            onClick={() => setShowMarkers((v) => !v)}
            title="Toggle wildfire markers"
            aria-pressed={showMarkers}
            className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-[11px] font-medium transition-colors ${
              showMarkers
                ? 'bg-orange-500/25 text-orange-200'
                : 'text-slate-400 hover:text-white'
            }`}
          >
            <Flame className="w-3.5 h-3.5" />
            <span className="hidden md:inline">Fires</span>
          </button>
          <button
            type="button"
            onClick={() => setShowHeatmap((v) => !v)}
            title="Toggle thermal heatmap layer"
            aria-pressed={showHeatmap}
            className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-[11px] font-medium transition-colors ${
              showHeatmap
                ? 'bg-amber-500/25 text-amber-200'
                : 'text-slate-400 hover:text-white'
            }`}
          >
            <Layers className="w-3.5 h-3.5" />
            <span className="hidden md:inline">Heatmap</span>
          </button>
          <button
            type="button"
            onClick={() => setShowGraticules((v) => !v)}
            title="Toggle lat/lng coordinate grid"
            aria-pressed={showGraticules}
            className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-[11px] font-medium transition-colors ${
              showGraticules
                ? 'bg-sky-500/25 text-sky-200'
                : 'text-slate-400 hover:text-white'
            }`}
          >
            <Grid3X3 className="w-3.5 h-3.5" />
            <span className="hidden md:inline">Grid</span>
          </button>
        </div>

        {/* Camera controls */}
        <div className="inline-flex items-center rounded-full bg-slate-950/65 backdrop-blur-md border border-white/10 p-0.5 shadow-lg">
          <button
            type="button"
            onClick={() => setAutoRotate((v) => !v)}
            title={autoRotate ? 'Pause auto-rotation' : 'Resume auto-rotation'}
            aria-label={autoRotate ? 'Pause auto-rotation' : 'Resume auto-rotation'}
            className={`p-1.5 rounded-full transition-colors ${
              autoRotate
                ? 'text-sky-300 bg-sky-500/15'
                : 'text-slate-300/75 hover:text-white'
            }`}
          >
            {autoRotate ? <Pause className="w-3.5 h-3.5" /> : <Play className="w-3.5 h-3.5" />}
          </button>
          <button
            type="button"
            onClick={handleResetView}
            title="Reset globe view"
            aria-label="Reset globe view"
            className="p-1.5 rounded-full text-slate-300/75 hover:text-white transition-colors"
          >
            <RotateCcw className="w-3.5 h-3.5" />
          </button>
        </div>
      </div>

      {/* ── Bottom-Left: Hover Telemetry Card ───────────────────────────── */}
      {hoveredFire && (
        <div
          className="pointer-events-none absolute bottom-4 left-4 z-10 w-[268px] sm:w-[292px] rounded-xl bg-slate-950/82 backdrop-blur-xl border border-white/15 p-3.5 shadow-2xl text-slate-100"
          role="status"
        >
          <div className="flex items-start justify-between gap-2 mb-2">
            <div className="min-w-0">
              <p className="text-xs font-heading font-semibold leading-snug text-white truncate">
                {hoveredFire.countryFlag} {hoveredFire.name}
              </p>
              <p className="text-[10px] font-mono text-slate-400 truncate mt-0.5">
                {hoveredFire.biome} · {hoveredFire.coordinates[0].toFixed(2)}°,{' '}
                {hoveredFire.coordinates[1].toFixed(2)}°
              </p>
            </div>
            <span
              className="shrink-0 text-[9px] font-mono font-bold px-2 py-0.5 rounded-full tracking-wider"
              style={{
                background: INTENSITY_STYLE[hoveredFire.intensity].badgeBg,
                color: INTENSITY_STYLE[hoveredFire.intensity].badgeText,
              }}
            >
              {INTENSITY_STYLE[hoveredFire.intensity].label}
            </span>
          </div>

          <div className="grid grid-cols-3 gap-2 pt-2 border-t border-white/10 text-center">
            <div>
              <p className="text-xs font-mono font-bold text-amber-300">
                {hoveredFire.frp.toLocaleString()}
              </p>
              <p className="text-[9px] font-mono uppercase text-slate-400">FRP (MW)</p>
            </div>
            <div>
              <p className="text-xs font-mono font-bold text-slate-100">
                {hoveredFire.areaBurned.toLocaleString()}
              </p>
              <p className="text-[9px] font-mono uppercase text-slate-400">Hectares</p>
            </div>
            <div>
              <p className="text-xs font-mono font-bold text-emerald-300">
                {hoveredFire.biodiversityScore}/100
              </p>
              <p className="text-[9px] font-mono uppercase text-slate-400">Bio Score</p>
            </div>
          </div>

          <p className="text-[10px] font-mono text-sky-300/85 mt-2.5 text-center tracking-wide">
            Click marker to open incident analysis
          </p>
        </div>
      )}

      {/* ── Bottom-Center: Subtle Interaction Hint ──────────────────────── */}
      {!hasInteracted && !hoveredFire && globeReady && (
        <div className="pointer-events-none hidden sm:flex absolute bottom-4 left-1/2 -translate-x-1/2 z-10 items-center rounded-full bg-slate-950/55 backdrop-blur-md border border-white/10 px-3.5 py-1 text-[10px] font-mono text-slate-300/80 tracking-wider">
          Drag to rotate · Scroll to zoom · Click fire marker to inspect
        </div>
      )}

      {/* ── Bottom-Right: Thermal Intensity Legend ──────────────────────── */}
      <div className="pointer-events-none absolute bottom-3.5 right-3.5 sm:bottom-4 sm:right-4 z-10 rounded-xl bg-slate-950/65 backdrop-blur-md border border-white/10 px-3 py-2 shadow-lg">
        <p className="text-[9px] font-mono uppercase tracking-widest text-slate-400 mb-1.5">
          Fire Intensity (FRP)
        </p>
        <div className="flex items-center gap-2.5">
          {INTENSITY_ORDER.map((level, idx) => (
            <div key={level} className="flex items-center gap-1">
              <span
                className="rounded-full shrink-0"
                style={{
                  width: 6 + idx * 2,
                  height: 6 + idx * 2,
                  backgroundColor: INTENSITY_STYLE[level].hex,
                  boxShadow: `0 0 ${4 + idx * 2}px ${INTENSITY_STYLE[level].hex}`,
                }}
              />
              <span className="text-[10px] font-mono capitalize text-slate-300/90">
                {level}
              </span>
            </div>
          ))}
        </div>
      </div>
    </div>
  );
};

export default EarthGlobeCanvas;
