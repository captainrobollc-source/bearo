import { useEffect } from 'react';
import { AnimatePresence, motion } from 'framer-motion';
import { Bell, CircleCheck, CircleExclamationPoint, Info, X } from 'lucide-react';
import type { Notice } from '@dot/shared';
import clsx from 'clsx';
import { dismissNotice, useDot } from '../store';
import { navigate } from '../lib/router';
import { spring } from './ui';
import { ProfilePill } from './pills';

function ToastIcon({ level }: { level: Notice['level'] }) {
  if (level === 'success') return <CircleCheck size={16} className="text-ok" />;
  if (level === 'warning') return <CircleExclamationPoint size={16} className="text-warn" />;
  if (level === 'urgent') return <Bell size={16} className="text-warn" />;
  return <Info size={16} className="text-muted" />;
}

function Toast({ n }: { n: Notice }) {
  useEffect(() => {
    if (n.level === 'urgent') return;
    const t = window.setTimeout(() => dismissNotice(n.id), n.level === 'warning' ? 9000 : 6000);
    return () => window.clearTimeout(t);
  }, [n.id, n.level]);

  return (
    <motion.div
      layout
      initial={{ opacity: 0, y: 12, scale: 0.98 }}
      animate={{ opacity: 1, y: 0, scale: 1 }}
      exit={{ opacity: 0, x: 24, transition: { duration: 0.16 } }}
      transition={spring}
      role={n.level === 'urgent' ? 'alert' : 'status'}
      className={clsx(
        'pointer-events-auto flex w-[360px] max-w-[calc(100vw-2rem)] items-start gap-3 rounded-2xl border bg-elevated p-3.5 shadow-float',
        n.level === 'urgent' ? 'border-warn/40' : 'border-line',
      )}
    >
      <span className="mt-0.5">
        <ToastIcon level={n.level} />
      </span>
      <button
        type="button"
        className="min-w-0 flex-1 text-left"
        onClick={() => {
          if (n.taskId) navigate('activity', { task: n.taskId });
        }}
      >
        <div className="flex items-center gap-2">
          <span className="truncate text-[14px] font-medium text-fg">{n.title}</span>
          {n.profileId && <ProfilePill id={n.profileId} size="xs" />}
        </div>
        {n.body && <div className="mt-0.5 line-clamp-3 text-[13px] leading-snug text-muted">{n.body}</div>}
      </button>
      <button
        type="button"
        aria-label="Dismiss"
        onClick={() => dismissNotice(n.id)}
        className="-m-1 rounded-md p-1 text-muted hover:bg-hover hover:text-fg"
      >
        <X size={14} />
      </button>
    </motion.div>
  );
}

export function Toasts() {
  const notices = useDot((s) => s.notices);
  return (
    <div className="pointer-events-none fixed right-4 bottom-4 z-[60] flex flex-col items-end gap-2">
      <AnimatePresence initial={false}>
        {notices.map((n) => (
          <Toast key={n.id} n={n} />
        ))}
      </AnimatePresence>
    </div>
  );
}
