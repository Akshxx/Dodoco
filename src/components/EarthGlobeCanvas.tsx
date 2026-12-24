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
 * Rasterizes active fire detections into a multi-channel equirectangular
 * spherical thermal field texture (RGBA8, 2048x1024).
 *
 * Uses true cosine-corrected angular distance + antimeridian wrapping so
 * dense wildfire clusters naturally merge into shared irregular thermal
 * regions while isolated detections stay crisp and distinguishable.
 *
 * Channels:
 *   R = broad thermal plume density (softly saturated sum)
 *   G = tight radiant hotspot core density (softly saturated sum)
 *   B = active pulse mask (only high/extreme hotspots)
 *   A = max local single-fire severity
 *
 * Runs once per fire dataset update (off the render loop). Handles thousands
 * of fire points efficiently via clamped local bounding boxes.
 */
function buildThermalFieldTexture(fires: FireEvent[]): THREE.DataTexture {
  const W = 2048;
  const H = 1024;
  const totalPixels = W * H;

  const plumeAcc = new Float32Array(totalPixels);
  const coreAcc = new Float32Array(totalPixels);
  const pulseAcc = new Float32Array(totalPixels);
  const peakAcc = new Float32Array(totalPixels);

  // Dynamically tighten spread radius slightly for very large datasets (1000+ pts)
  // so continents remain legible and build time stays fast.
  const densityDamp = fires.length > 800 ? Math.max(0.55, 1 - (fires.length - 800) / 5000) : 1.0;

  const pxPerDegX = W / 360;
  const pxPerDegY = H / 180;

  for (let i = 0; i < fires.length; i++) {
    const fire = fires[i];
    const lat = fire.coordinates[0];
    const lng = fire.coordinates[1];
    if (!Number.isFinite(lat) || !Number.isFinite(lng)) continue;

    const style = INTENSITY_STYLE[fire.intensity];
    const frp = Math.max(fire.frp, 1);
    const frpNorm = Math.min(Math.log1p(frp) / Math.log1p(9000), 1.0); // 0..1

    // Broad plume sigma (degrees) & tight core sigma (degrees)
    const sigmaPlumeDeg = (0.95 + frpNorm * 1.45) * densityDamp;
    const sigmaCoreDeg = (0.26 + frpNorm * 0.34) * densityDamp;
    const cutoffDeg = sigmaPlumeDeg * 3.4;

    // Weight contributions from real FRP + severity
    const plumeWeight = (0.24 + frpNorm * 0.72) * (0.65 + style.severity * 0.35);
    const coreWeight = (0.35 + frpNorm * 0.95) * (0.6 + style.severity * 0.55);

    const inv2PlumeSq = 1 / (2 * sigmaPlumeDeg * sigmaPlumeDeg);
    const inv2CoreSq = 1 / (2 * sigmaCoreDeg * sigmaCoreDeg);
    const cutoffSq = cutoffDeg * cutoffDeg;

    const cosLat = Math.max(Math.cos((lat * Math.PI) / 180), 0.12);
    const lngCutoffDeg = Math.min(180, cutoffDeg / cosLat);

    // Clamp latitude bounds (row 0 = -90°, row H-1 = +90°; flipY=false)
    const yMin = Math.max(0, Math.floor((lat - cutoffDeg + 90) * pxPerDegY));
    const yMax = Math.min(H - 1, Math.ceil((lat + cutoffDeg + 90) * pxPerDegY));
    const xStart = Math.floor((lng - lngCutoffDeg + 180) * pxPerDegX);
    const xEnd = Math.ceil((lng + lngCutoffDeg + 180) * pxPerDegX);

    for (let y = yMin; y <= yMax; y++) {
      const pixLat = (y + 0.5) / pxPerDegY - 90;
      const dLat = pixLat - lat;
      const dLatSq = dLat * dLat;
      if (dLatSq > cutoffSq) continue;

      const rowCos = Math.max(Math.cos((pixLat * Math.PI) / 180), 0.12);
      const rowOffset = y * W;

      for (let xRaw = xStart; xRaw <= xEnd; xRaw++) {
        // Seamless antimeridian wrap
        const x = ((xRaw % W) + W) % W;
        const pixLng = (x + 0.5) / pxPerDegX - 180;
        let dLng = pixLng - lng;
        if (dLng > 180) dLng -= 360;
        else if (dLng < -180) dLng += 360;

        const dLngScaled = dLng * rowCos;
        const distSq = dLatSq + dLngScaled * dLngScaled;
        if (distSq > cutoffSq) continue;

        const idx = rowOffset + x;
        const plumeVal = Math.exp(-distSq * inv2PlumeSq) * plumeWeight;
        plumeAcc[idx] += plumeVal;

        if (distSq < sigmaCoreDeg * sigmaCoreDeg * 12) {
          const coreVal = Math.exp(-distSq * inv2CoreSq) * coreWeight;
          coreAcc[idx] += coreVal;

          if (style.pulseMask > 0) {
            const pVal = Math.exp(-distSq * inv2CoreSq * 0.7) * style.pulseMask;
            if (pVal > pulseAcc[idx]) pulseAcc[idx] = pVal;
          }
        }

        if (style.severity > peakAcc[idx] && plumeVal > 0.03) {
          peakAcc[idx] = Math.max(peakAcc[idx], style.severity * Math.min(1, plumeVal * 3.5));
        }
      }
    }
  }

  // Pack with exponential soft saturation (prevents harsh clipping & flat blobs
  // while letting dense wildfire clusters organically intensify).
  const data = new Uint8Array(totalPixels * 4);
  for (let i = 0; i < totalPixels; i++) {
    const p = 1 - Math.exp(-plumeAcc[i] * 0.92);
    const c = 1 - Math.exp(-coreAcc[i] * 1.18);
    const b = Math.min(1, pulseAcc[i]);
    const a = Math.min(1, peakAcc[i]);

    const o = i * 4;
    data[o] = Math.round(p * 255);
    data[o + 1] = Math.round(c * 255);
    data[o + 2] = Math.round(b * 255);
    data[o + 3] = Math.round(a * 255);
  }

  const tex = new THREE.DataTexture(data, W, H, THREE.RGBAFormat);
  tex.wrapS = THREE.RepeatWrapping;
  tex.wrapT = THREE.ClampToEdgeWrapping;
  tex.magFilter = THREE.LinearFilter;
  tex.minFilter = THREE.LinearFilter;
  tex.generateMipmaps = false;
  tex.flipY = false;
  tex.needsUpdate = true;
  return tex;
}

/**
 * Creates a surface-embedded GPU spherical thermal visualization shell.
 * Samples the multi-channel thermal field with seamless 3D domain-warped fBM
 * noise (zero UV seams, zero geometric extrusion, crisp terrain underneath).
 */
function buildThermalShaderMesh(
  globeRadius: number,
  fieldTexture: THREE.DataTexture
): {
  mesh: THREE.Mesh;
  material: THREE.ShaderMaterial;
  dispose: () => void;
} {
  // Flush with planetary curvature (0.22% radius offset prevents z-fighting)
  const geometry = new THREE.SphereGeometry(globeRadius * 1.0022, 96, 64);

  const material = new THREE.ShaderMaterial({
    uniforms: {
      uField: { value: fieldTexture },
      uTime: { value: 0 },
      uNightMode: { value: 0 },
      uOpacity: { value: 1 },
    },
    vertexShader: `
      varying vec3 vDir;
      void main() {
        vDir = normalize(position);
        gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
      }
    `,
    fragmentShader: `
      #define PI 3.14159265359

      uniform sampler2D uField;
      uniform float uTime;
      uniform float uNightMode;
      uniform float uOpacity;

      varying vec3 vDir;

      // Fast seamless 3D value noise (no seams across poles or antimeridian)
      float hash31(vec3 p) {
        p = fract(p * vec3(443.897, 441.423, 437.195));
        p += dot(p, p.yzx + 19.19);
        return fract((p.x + p.y) * p.z);
      }

      float noise3(vec3 p) {
        vec3 i = floor(p);
        vec3 f = fract(p);
        f = f * f * (3.0 - 2.0 * f);

        float n000 = hash31(i + vec3(0.0, 0.0, 0.0));
        float n100 = hash31(i + vec3(1.0, 0.0, 0.0));
        float n010 = hash31(i + vec3(0.0, 1.0, 0.0));
        float n110 = hash31(i + vec3(1.0, 1.0, 0.0));
        float n001 = hash31(i + vec3(0.0, 0.0, 1.0));
        float n101 = hash31(i + vec3(1.0, 0.0, 1.0));
        float n011 = hash31(i + vec3(0.0, 1.0, 1.0));
        float n111 = hash31(i + vec3(1.0, 1.0, 1.0));

        float nx00 = mix(n000, n100, f.x);
        float nx10 = mix(n010, n110, f.x);
        float nx01 = mix(n001, n101, f.x);
        float nx11 = mix(n011, n111, f.x);
        float nxy0 = mix(nx00, nx10, f.y);
        float nxy1 = mix(nx01, nx11, f.y);
        return mix(nxy0, nxy1, f.z);
      }

      float fbm(vec3 p) {
        float v = 0.0;
        float a = 0.5;
        for (int i = 0; i < 3; i++) {
          v += a * noise3(p);
          p = p * 2.07 + vec3(11.3, 7.7, 5.1);
          a *= 0.5;
        }
        return v;
      }

      // Exact inverse of three-globe polar2Cartesian(lat, lng):
      //   x = cos(lat)*sin(lng), y = sin(lat), z = cos(lat)*cos(lng)
      vec2 dirToFieldUv(vec3 d) {
        vec3 n = normalize(d);
        float lat = asin(clamp(n.y, -1.0, 1.0));
        float lng = atan(n.x, n.z);
        return vec2(lng / (2.0 * PI) + 0.5, lat / PI + 0.5);
      }

      // Monotonic blackbody thermal radiance ramp (zero dark banding):
      // transparent deep red-amber edge -> orange -> golden yellow -> yellow-white core
      vec3 thermalRamp(float t) {
        vec3 c0 = vec3(0.58, 0.09, 0.04); // faint deep crimson-amber outer glow
        vec3 c1 = vec3(0.84, 0.22, 0.04); // warm burnt red-orange
        vec3 c2 = vec3(0.97, 0.42, 0.06); // bright fiery orange
        vec3 c3 = vec3(1.00, 0.66, 0.13); // golden orange
        vec3 c4 = vec3(1.00, 0.85, 0.38); // incandescent golden yellow
        vec3 c5 = vec3(1.00, 0.97, 0.86); // concentrated yellow-white core

        vec3 col = mix(c0, c1, smoothstep(0.00, 0.24, t));
        col = mix(col, c2, smoothstep(0.22, 0.48, t));
        col = mix(col, c3, smoothstep(0.46, 0.68, t));
        col = mix(col, c4, smoothstep(0.66, 0.86, t));
        col = mix(col, c5, smoothstep(0.84, 1.00, t));
        return col;
      }

      void main() {
        vec3 dir = normalize(vDir);
        vec2 baseUv = dirToFieldUv(dir);
        vec4 baseField = texture2D(uField, baseUv);

        // Seamless 3D domain warp for organic, wind-drift-like outer edges.
        // Warp shrinks smoothly to 0 inside intense cores so GPS position stays exact.
        float coreLock = smoothstep(0.05, 0.50, baseField.g);
        vec3 warpSample = vec3(
          fbm(dir * 16.0 + vec3(2.3, -1.7, 4.1)) - 0.5,
          fbm(dir * 16.0 + vec3(-5.1, 3.4, 1.9)) - 0.5,
          fbm(dir * 16.0 + vec3(3.7, 6.2, -2.9)) - 0.5
        );
        float warpStrength = (1.0 - coreLock) * 0.022;
        vec3 warpedDir = normalize(dir + warpSample * warpStrength);
        vec4 warpedField = texture2D(uField, dirToFieldUv(warpedDir));

        // Fast reject after warp so outer organic tendrils are never clipped
        if (warpedField.r < 0.015 && baseField.g < 0.015) {
          discard;
        }

        // Subtle high-frequency edge breakup so outer thermal contours stay irregular
        float edgeBreak = fbm(dir * 34.0 + vec3(0.0, uTime * 0.03, 0.0));
        float plume = warpedField.r * mix(0.66, 1.22, edgeBreak);
        float core = baseField.g;
        float pulseMask = baseField.b;
        float peakSev = max(baseField.a, warpedField.a);

        // Restrained thermal scintillation exclusively on high/extreme active hotspots
        float phase = dot(dir, vec3(47.3, 63.1, 31.7));
        float pulse = 1.0 + sin(uTime * 1.6 + phase) * 0.085 * pulseMask
                          + sin(uTime * 2.9 + phase * 1.7) * 0.035 * pulseMask;

        // Blend broad cluster plume + tight incandescent epicenter
        float combined = max(
          plume * (0.50 + peakSev * 0.28),
          core * (0.85 + peakSev * 0.35)
        );
        combined *= mix(1.0, pulse, smoothstep(0.25, 0.85, core));
        float t = clamp(combined, 0.0, 1.0);

        // Smooth edge feathering — keeps underlying Blue Marble terrain crisp
        float alphaPlume = smoothstep(0.04, 0.60, t) * mix(0.62, 0.84, uNightMode);
        float alphaCore = smoothstep(0.16, 0.76, core) * 0.96;
        float alpha = clamp(max(alphaPlume, alphaCore), 0.0, 0.97) * uOpacity;

        if (alpha < 0.008) {
          discard;
        }

        // Core gets extra blackbody radiance so extreme hotspots show bright yellow-white centers
        float colorCoord = clamp(
          max(t * 0.74, core * (0.76 + peakSev * 0.30)),
          0.0,
          1.0
        );
        vec3 color = thermalRamp(colorCoord);

        // Subtle luminous boost on dark night surface & active hotspot cores
        float nightBoost = mix(1.06, 1.30, uNightMode);
        float coreBoost = 1.0 + smoothstep(0.45, 1.0, core) * 0.28 * pulse;
        color *= nightBoost * coreBoost;

        gl_FragColor = vec4(color, alpha);
      }
    `,
    transparent: true,
    depthWrite: false,
    depthTest: true,
    blending: THREE.NormalBlending,
  });

  const mesh = new THREE.Mesh(geometry, material);
  mesh.name = 'dodoco-thermal-heatmap';
  mesh.renderOrder = 3;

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
  const thermalMeshRef = useRef<THREE.Mesh | null>(null);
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

  // Build multi-channel GPU thermal field texture once per fire dataset update
  const thermalTexture = useMemo(() => buildThermalFieldTexture(fires), [fires]);

  useEffect(() => {
    return () => {
      thermalTexture.dispose();
    };
  }, [thermalTexture]);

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

    // Scene atmosphere, starfield & surface-embedded GPU thermal layer
    const radius = globe.getGlobeRadius();
    const starfield = buildStarfield();
    const halo = buildFresnelHalo(radius);
    const thermal = buildThermalShaderMesh(radius, thermalTexture);
    thermalMatRef.current = thermal.material;
    thermalMeshRef.current = thermal.mesh;

    scene.add(starfield.points);
    scene.add(halo.mesh);
    scene.add(thermal.mesh);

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
      scene.remove(thermal.mesh);
      thermalMatRef.current = null;
      thermalMeshRef.current = null;
      starfield.dispose();
      halo.dispose();
      thermal.dispose();
    };
    // thermalTexture is synced separately in the effect below to avoid rebuilding scene meshes
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [globeReady, earthTextures]);

  // Swap field texture & visibility without recreating shader mesh or scene objects
  useEffect(() => {
    const mat = thermalMatRef.current;
    if (!mat) return;
    mat.uniforms.uField.value = thermalTexture;
    mat.uniforms.uOpacity.value = showHeatmap ? 1.0 : 0.0;
    mat.uniforms.uNightMode.value = surface === 'night' ? 1.0 : 0.0;
    if (thermalMeshRef.current) {
      thermalMeshRef.current.visible = showHeatmap;
    }
  }, [thermalTexture, showHeatmap, surface, globeReady]);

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
            return hoveredFire?.id === f.id
              ? '#ffffff'
              : INTENSITY_STYLE[f.intensity].coreHex;
          }}
          pointRadius={(d) => {
            const f = d as FireEvent;
            const base = 0.16 + Math.min(Math.log1p(Math.max(f.frp, 1)) / 28, 0.2);
            return hoveredFire?.id === f.id ? base * 1.9 : base;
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
