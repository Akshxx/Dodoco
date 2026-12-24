import { Component, lazy, Suspense, useEffect, useState, type ReactNode } from 'react';
import { Globe2, Flame } from 'lucide-react';
import type { FireEvent } from '@/services/apiTypes';
import { useFireData } from '@/hooks/useFireData';

const EarthGlobeCanvas = lazy(() => import('./EarthGlobeCanvas'));

interface Props {
  onFireSelect: (f: FireEvent) => void;
}

const FALLBACK_INTENSITY_COLOR: Record<string, string> = {
  extreme: '#ef4444',
  high: '#f97316',
  medium: '#f59e0b',
  low: '#eab308',
};

function isWebGLAvailable(): boolean {
  try {
    if (typeof window === 'undefined' || typeof document === 'undefined') return false;
    const canvas = document.createElement('canvas');
    const gl =
      canvas.getContext('webgl2') ||
      canvas.getContext('webgl') ||
      canvas.getContext('experimental-webgl');
    return Boolean(gl);
  } catch {
    return false;
  }
}

interface BoundaryProps {
  fallback: ReactNode;
  children: ReactNode;
}

interface BoundaryState {
  hasError: boolean;
}

class GlobeErrorBoundary extends Component<BoundaryProps, BoundaryState> {
  state: BoundaryState = { hasError: false };

  static getDerivedStateFromError(): BoundaryState {
    return { hasError: true };
  }

  componentDidCatch(error: unknown) {
    console.warn('[FireMap] 3D globe encountered a rendering error:', error);
  }

  render() {
    if (this.state.hasError) {
      return this.props.fallback;
    }
    return this.props.children;
  }
}

const GlobeFallback = ({
  fires,
  onFireSelect,
  reason,
}: {
  fires: FireEvent[];
  onFireSelect: (f: FireEvent) => void;
  reason: string;
}) => {
  const topFires = [...fires]
    .sort((a, b) => b.frp - a.frp)
    .slice(0, 8);

  return (
    <div
      className="w-full rounded-xl border border-white/10 p-6 flex flex-col justify-between gap-5 overflow-hidden"
      style={{
        minHeight: 460,
        background:
          'radial-gradient(ellipse at 50% 35%, #081529 0%, #030812 65%, #010207 100%)',
      }}
    >
      <div className="flex items-start gap-3">
        <div className="p-2.5 rounded-xl bg-sky-500/15 border border-sky-400/20 text-sky-300 shrink-0">
          <Globe2 className="w-5 h-5" />
        </div>
        <div>
          <h3 className="text-sm sm:text-base font-heading font-semibold text-white">
            3D Earth Visualization Unavailable
          </h3>
          <p className="text-xs text-slate-300/80 mt-1 max-w-xl leading-relaxed">
            {reason} All {fires.length} active fire clusters remain accessible below — select any event to open the full incident panel.
          </p>
        </div>
      </div>

      <div className="grid sm:grid-cols-2 lg:grid-cols-4 gap-2.5">
        {topFires.map((fire) => (
          <button
            key={fire.id}
            type="button"
            onClick={() => onFireSelect(fire)}
            className="text-left rounded-lg bg-white/5 hover:bg-white/10 border border-white/10 p-3 transition-colors"
          >
            <div className="flex items-center justify-between gap-2 mb-1.5">
              <span className="text-xs font-medium text-white truncate">
                {fire.countryFlag} {fire.locationLabel ?? fire.country}
              </span>
              <span
                className="w-2 h-2 rounded-full shrink-0"
                style={{ backgroundColor: FALLBACK_INTENSITY_COLOR[fire.intensity] }}
              />
            </div>
            <p className="text-[11px] font-mono text-amber-300 flex items-center gap-1">
              <Flame className="w-3 h-3" />
              {fire.frp.toLocaleString()} MW · {fire.areaBurned.toLocaleString()} ha
            </p>
            <p className="text-[10px] font-mono text-slate-400 mt-1">
              Bio Score: {fire.biodiversityScore}/100
            </p>
          </button>
        ))}
      </div>
    </div>
  );
};

const GlobeLoadingSkeleton = () => (
  <div
    className="w-full flex flex-col items-center justify-center rounded-xl border border-white/10 gap-4"
    style={{
      height: 'clamp(460px, 72vh, 760px)',
      background:
        'radial-gradient(ellipse at 50% 44%, #071429 0%, #030812 58%, #010207 100%)',
    }}
  >
    <div className="relative w-14 h-14">
      <div className="absolute inset-0 rounded-full border border-sky-400/20" />
      <div className="absolute inset-0 rounded-full border-2 border-transparent border-t-sky-400 animate-spin" />
    </div>
    <p className="text-xs font-mono uppercase tracking-widest text-slate-300/80">
      Loading 3D Earth Globe…
    </p>
  </div>
);

const FireMap = ({ onFireSelect }: Props) => {
  const { data: fireEvents = [], isLoading } = useFireData();
  const [webglSupported, setWebglSupported] = useState<boolean | null>(null);

  useEffect(() => {
    setWebglSupported(isWebGLAvailable());
  }, []);

  const fallback = (
    <GlobeFallback
      fires={fireEvents}
      onFireSelect={onFireSelect}
      reason="WebGL is disabled or unsupported in this browser."
    />
  );

  return (
    <section id="fire-map" className="mb-6">
      {webglSupported === null ? (
        <GlobeLoadingSkeleton />
      ) : !webglSupported ? (
        fallback
      ) : (
        <GlobeErrorBoundary fallback={fallback}>
          <Suspense fallback={<GlobeLoadingSkeleton />}>
            <EarthGlobeCanvas
              fires={fireEvents}
              onFireSelect={onFireSelect}
              isLoading={isLoading}
            />
          </Suspense>
        </GlobeErrorBoundary>
      )}
    </section>
  );
};

export default FireMap;
