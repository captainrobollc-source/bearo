import { AnimatePresence, motion } from 'framer-motion';
import { CirclePause, Hand, ShieldCheck, WifiOff } from 'lucide-react';
import type { ReactNode } from 'react';
import { useDot } from '../store';
import { navigate } from '../lib/router';
import { Orb } from './Orb';
import { quick } from './ui';

function stateLabel(orb: string, active: number, paused: boolean, offline: boolean, waitingHuman: number, approvals: number) {
  if (offline) return 'Offline';
  if (paused) return 'Paused';
  if (orb === 'waiting') {
    if (approvals > 0 && waitingHuman > 0) return 'Waiting on you';
    if (approvals > 0) return approvals === 1 ? '1 approval waiting' : `${approvals} approvals waiting`;
    return 'Waiting on you';
  }
  if (orb === 'working') return active > 1 ? `Working on ${active} tasks` : 'Working';
  return 'Idle';
}

export function TopBar({ title, right }: { title?: ReactNode; right?: ReactNode }) {
  const status = useDot((s) => s.status);
  const connection = useDot((s) => s.connection);
  const offline = connection !== 'open';
  const label = stateLabel(
    status?.orb ?? 'idle',
    status?.activeTasks ?? 0,
    status?.paused ?? false,
    offline,
    status?.waitingOnHuman ?? 0,
    status?.pendingApprovals ?? 0,
  );

  return (
    <header className="relative z-10 flex h-14 shrink-0 items-center gap-3 px-4">
      <button
        type="button"
        onClick={() => navigate('activity')}
        className="flex items-center gap-1.5 rounded-xl py-1 pr-3 pl-1 transition-colors hover:bg-hover"
        title="Daemon state"
      >
        <Orb state={status?.orb ?? 'idle'} paused={status?.paused} offline={offline} size={11} />
        <AnimatePresence mode="wait" initial={false}>
          <motion.span
            key={label}
            initial={{ opacity: 0, y: 3 }}
            animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0, y: -3 }}
            transition={quick}
            className={
              status?.orb === 'waiting' && !offline ? 'text-[13.5px] text-warn' : 'text-[13.5px] text-muted'
            }
          >
            {label}
          </motion.span>
        </AnimatePresence>
      </button>
      {title && (typeof title === 'string' ? <span className="text-[14px] font-medium text-fg/90">{title}</span> : title)}

      <div className="ml-auto flex items-center gap-2">
        {offline && (
          <span className="inline-flex items-center gap-1.5 rounded-full bg-hover px-2.5 py-1 text-[12.5px] text-muted">
            <WifiOff size={13} /> Reconnecting…
          </span>
        )}
        {status?.paused && !offline && (
          <span className="inline-flex items-center gap-1.5 rounded-full bg-hover px-2.5 py-1 text-[12.5px] text-muted">
            <CirclePause size={13} /> Daemon paused
          </span>
        )}
        {status?.takeoverActive && (
          <button
            type="button"
            onClick={() => navigate('activity')}
            className="inline-flex items-center gap-1.5 rounded-full bg-info/12 px-2.5 py-1 text-[12.5px] text-info"
          >
            <Hand size={13} /> You have control
          </button>
        )}
        {(status?.pendingApprovals ?? 0) > 0 && (
          <button
            type="button"
            onClick={() => navigate('approvals')}
            className="inline-flex items-center gap-1.5 rounded-full bg-warn/12 px-2.5 py-1 text-[12.5px] text-warn transition-colors hover:bg-warn/20"
          >
            <ShieldCheck size={13} /> {status?.pendingApprovals} to review
          </button>
        )}
        {right}
      </div>
    </header>
  );
}
