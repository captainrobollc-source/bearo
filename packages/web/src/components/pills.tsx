import type { Profile, TaskStatus, Tier } from '@dot/shared';
import clsx from 'clsx';
import { useDot } from '../store';

export function ProfileDot({ color, className }: { color: string; className?: string }) {
  return <span className={clsx('inline-block size-[7px] shrink-0 rounded-full', className)} style={{ background: color }} />;
}

/** Subtle account-context pill, e.g. "● School". */
export function ProfilePill({ id, profile, size = 'sm' }: { id?: string | null; profile?: Profile; size?: 'xs' | 'sm' }) {
  const profiles = useDot((s) => s.profiles);
  const p = profile ?? profiles.find((x) => x.id === id);
  if (!p && !id) return null;
  return (
    <span
      className={clsx(
        'inline-flex shrink-0 items-center gap-1.5 rounded-full border border-line font-medium text-muted',
        size === 'xs' ? 'h-[20px] px-2 text-[11.5px]' : 'h-[22px] px-2.5 text-[12px]',
      )}
    >
      <ProfileDot color={p?.color ?? '#9B9B9B'} />
      {p?.name ?? id}
    </span>
  );
}

export function ProfilePills({ ids, size }: { ids: string[]; size?: 'xs' | 'sm' }) {
  if (ids.length === 0) return null;
  return (
    <span className="inline-flex flex-wrap items-center gap-1">
      {ids.map((id) => (
        <ProfilePill key={id} id={id} size={size} />
      ))}
    </span>
  );
}

export function TierBadge({ tier }: { tier: Tier }) {
  const label = tier === 1 ? 'Tier 1 · auto' : tier === 2 ? 'Tier 2 · rule' : 'Tier 3 · approval';
  return (
    <span
      className={clsx(
        'inline-flex h-[20px] items-center rounded-full px-2 font-mono text-[11px] whitespace-nowrap',
        tier === 3 ? 'bg-warn/12 text-warn' : tier === 2 ? 'bg-info/10 text-info' : 'bg-hover text-muted',
      )}
    >
      {label}
    </span>
  );
}

const TASK_STATUS: Record<TaskStatus, { label: string; tone: 'ok' | 'warn' | 'info' | 'danger' | 'muted'; live?: boolean }> = {
  queued: { label: 'Queued', tone: 'muted' },
  running: { label: 'Running', tone: 'ok', live: true },
  sleeping: { label: 'Sleeping', tone: 'muted' },
  waiting_approval: { label: 'Needs approval', tone: 'warn', live: true },
  waiting_human: { label: 'Waiting on you', tone: 'warn', live: true },
  takeover: { label: 'You have control', tone: 'info', live: true },
  paused: { label: 'Paused', tone: 'muted' },
  done: { label: 'Done', tone: 'muted' },
  failed: { label: 'Failed', tone: 'danger' },
  cancelled: { label: 'Cancelled', tone: 'muted' },
};

export function TaskStatusChip({ status }: { status: TaskStatus }) {
  const s = TASK_STATUS[status];
  const dot = {
    ok: 'bg-ok',
    warn: 'bg-warn',
    info: 'bg-info',
    danger: 'bg-danger',
    muted: 'bg-muted/60',
  }[s.tone];
  return (
    <span className="inline-flex h-[22px] shrink-0 items-center gap-1.5 rounded-full bg-hover px-2.5 text-[12px] font-medium text-muted">
      <span className={clsx('size-1.5 rounded-full', dot, s.live && 'live-dot')} />
      {s.label}
    </span>
  );
}

export function CountPill({ n, tone = 'neutral' }: { n: number; tone?: 'neutral' | 'warn' }) {
  if (n <= 0) return null;
  return (
    <span
      className={clsx(
        'inline-flex h-[18px] min-w-[18px] items-center justify-center rounded-full px-1.5 text-[11px] font-semibold tabular-nums',
        tone === 'warn' ? 'bg-warn/15 text-warn' : 'bg-active text-muted',
      )}
    >
      {n}
    </span>
  );
}
