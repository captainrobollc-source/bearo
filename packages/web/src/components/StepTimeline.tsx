import { useEffect, useRef, useState, type ReactNode } from 'react';
import { motion } from 'framer-motion';
import {
  AlarmClock,
  CircleExclamationPoint,
  Globe,
  Info,
  MessageSquare,
  Moon,
  ShieldCheck,
  Sparkle,
  Wrench,
} from 'lucide-react';
import type { StepKind, TaskStep } from '@dot/shared';
import clsx from 'clsx';
import { api } from '../lib/api';
import { relativeTime } from '../lib/format';
import { useNow } from '../lib/hooks';
import { setSteps, useDot } from '../store';
import { Skeleton, quick } from './ui';

const ICONS: Record<StepKind, ReactNode> = {
  thought: <Sparkle size={13} />,
  tool: <Wrench size={13} />,
  browser: <Globe size={13} />,
  approval: <ShieldCheck size={13} />,
  message: <MessageSquare size={13} />,
  info: <Info size={13} />,
  error: <CircleExclamationPoint size={13} />,
  wake: <AlarmClock size={13} />,
  sleep: <Moon size={13} />,
};

const EMPTY: TaskStep[] = [];

export function StepTimeline({ taskId }: { taskId: string }) {
  const steps = useDot((s) => s.steps[taskId] ?? EMPTY);
  const loaded = useDot((s) => taskId in s.steps);
  const [error, setError] = useState<string | null>(null);
  const now = useNow(true);
  const endRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    let cancelled = false;
    setError(null);
    api<{ steps: TaskStep[] }>(`/api/tasks/${taskId}/steps`)
      .then((r) => {
        if (!cancelled) setSteps(taskId, r.steps);
      })
      .catch((err: unknown) => {
        if (!cancelled) setError(err instanceof Error ? err.message : 'Could not load steps');
      });
    return () => {
      cancelled = true;
    };
  }, [taskId]);

  useEffect(() => {
    endRef.current?.scrollIntoView({ block: 'nearest' });
  }, [steps.length]);

  if (!loaded && !error)
    return (
      <div className="space-y-4 p-4">
        {[0, 1, 2, 3].map((i) => (
          <div key={i} className="flex gap-3">
            <Skeleton className="size-6 rounded-full" />
            <div className="flex-1 space-y-1.5">
              <Skeleton className="h-3.5 w-4/5" />
              <Skeleton className="h-3 w-1/4" />
            </div>
          </div>
        ))}
      </div>
    );

  if (error) return <div className="p-4 text-[13px] text-muted">{error}</div>;
  if (steps.length === 0) return <div className="p-4 text-[13px] text-muted">No steps yet.</div>;

  return (
    <ol className="relative px-4 py-3">
      <span className="absolute top-5 bottom-5 left-[27px] w-px bg-line" aria-hidden />
      {steps.map((s) => (
        <motion.li
          key={s.id}
          initial={{ opacity: 0, x: 6 }}
          animate={{ opacity: 1, x: 0 }}
          transition={quick}
          className="relative flex gap-3 py-1.5"
        >
          <span
            className={clsx(
              'relative z-[1] mt-0.5 flex size-6 shrink-0 items-center justify-center rounded-full border border-line bg-canvas',
              s.kind === 'error' ? 'text-danger' : s.kind === 'approval' ? 'text-warn' : s.kind === 'browser' ? 'text-info' : 'text-muted',
            )}
          >
            {ICONS[s.kind]}
          </span>
          <div className="min-w-0 flex-1">
            <div className={clsx('text-[13.5px] leading-snug', s.kind === 'error' ? 'text-danger/90' : 'text-fg/85')}>
              {s.text}
            </div>
            <div className="mt-0.5 text-[11.5px] text-muted" title={new Date(s.ts).toLocaleString()}>
              {relativeTime(s.ts, now)}
            </div>
          </div>
        </motion.li>
      ))}
      <div ref={endRef} />
    </ol>
  );
}
