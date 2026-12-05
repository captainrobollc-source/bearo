import { useEffect, type CSSProperties } from 'react';
import { useDot } from '../store';
import { Orb } from '../components/Orb';

/** Floating desktop widget (Electron): only the orb, on a transparent, draggable surface. */
export function OrbView() {
  const status = useDot((s) => s.status);
  const connection = useDot((s) => s.connection);
  useEffect(() => {
    document.documentElement.classList.add('orb-route');
    return () => document.documentElement.classList.remove('orb-route');
  }, []);
  const pending = status?.pendingApprovals ?? 0;
  return (
    <div
      className="flex h-full w-full items-center justify-center"
      style={{ WebkitAppRegion: 'drag' } as CSSProperties}
      title={pending > 0 ? `${pending} approval${pending === 1 ? '' : 's'} waiting` : undefined}
    >
      <Orb state={status?.orb ?? 'idle'} paused={status?.paused} offline={connection !== 'open'} size={18} />
    </div>
  );
}
