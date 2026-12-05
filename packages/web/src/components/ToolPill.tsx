import { memo, useState } from 'react';
import { motion } from 'framer-motion';
import {
  Ban,
  Check,
  ChevronRight,
  CircleExclamationPoint,
  CircleX,
  Clock,
  Globe,
  Hand,
  LoaderCircle,
  ShieldCheck,
} from 'lucide-react';
import type { ToolActivity, ToolStatus } from '@dot/shared';
import clsx from 'clsx';
import { useNow } from '../lib/hooks';
import { elapsed } from '../lib/format';
import { navigate } from '../lib/router';
import { Collapse, spring } from './ui';
import { JsonView } from './Markdown';
import { ProfilePill, TierBadge } from './pills';

function StatusIcon({ status }: { status: ToolStatus }) {
  switch (status) {
    case 'running':
      return <LoaderCircle size={15} className="animate-spin text-muted" />;
    case 'done':
      return <Check size={15} className="text-muted" />;
    case 'error':
      return <CircleExclamationPoint size={15} className="text-danger/90" />;
    case 'waiting_approval':
      return <Clock size={15} className="text-warn" />;
    case 'waiting_human':
      return <Hand size={15} className="text-warn" />;
    case 'rejected':
      return <CircleX size={15} className="text-muted" />;
    case 'blocked':
      return <Ban size={15} className="text-muted" />;
  }
}

const LIVE: ToolStatus[] = ['running', 'waiting_approval', 'waiting_human'];

export const ToolPill = memo(function ToolPill({
  activity: a,
  showProfile = false,
}: {
  activity: ToolActivity;
  showProfile?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const live = LIVE.includes(a.status);
  const now = useNow(live);
  const duration = (a.endedAt ?? (live ? now : a.createdAt)) - a.createdAt;
  const waiting = a.status === 'waiting_approval' || a.status === 'waiting_human';

  return (
    <div className="-mx-2">
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
        className={clsx(
          'group flex w-full min-w-0 items-center gap-2 rounded-lg px-2 py-1 text-left text-[14px] transition-colors duration-150 hover:bg-hover',
          open && 'bg-hover',
        )}
      >
        <span className="flex size-4 shrink-0 items-center justify-center">
          <StatusIcon status={a.status} />
        </span>
        <span className="min-w-0 truncate">
          <span className={clsx(waiting ? 'text-warn' : 'text-fg/80')}>{a.title}</span>
          {a.summary && (
            <>
              <span className="mx-1.5 text-muted/60">•</span>
              <span className="text-muted">{a.summary}</span>
            </>
          )}
        </span>
        {showProfile && a.profileId && (
          <span className="shrink-0">
            <ProfilePill id={a.profileId} size="xs" />
          </span>
        )}
        {(live || duration >= 1500) && (
          <span className="shrink-0 font-mono text-[11.5px] tabular-nums text-muted/80">{elapsed(duration)}</span>
        )}
        <motion.span
          animate={{ rotate: open ? 90 : 0 }}
          transition={spring}
          className="ml-auto shrink-0 text-muted opacity-0 transition-opacity group-hover:opacity-100"
          style={open ? { opacity: 1 } : undefined}
        >
          <ChevronRight size={14} />
        </motion.span>
      </button>
      <Collapse open={open}>
        <div className="mt-1 mb-2 ml-8 space-y-3 border-l border-line pl-4">
          <div className="flex flex-wrap items-center gap-2 pt-1">
            <span className="font-mono text-[12px] text-muted">{a.tool}</span>
            <TierBadge tier={a.tier} />
            {a.profileId && <ProfilePill id={a.profileId} size="xs" />}
            {a.approvalId && (
              <button
                type="button"
                onClick={() => navigate('approvals', { focus: a.approvalId })}
                className="inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[12px] text-warn hover:bg-warn/10"
              >
                <ShieldCheck size={13} /> Open approval
              </button>
            )}
            {a.browserSessionId && (
              <button
                type="button"
                onClick={() =>
                  navigate('activity', { session: a.browserSessionId, task: a.taskId ?? undefined })
                }
                className="inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[12px] text-info hover:bg-info/10"
              >
                <Globe size={13} /> View browser
              </button>
            )}
          </div>
          {a.input !== undefined && a.input !== null && (
            <div>
              <div className="mb-1 text-[11.5px] font-medium tracking-wide text-muted uppercase">Input</div>
              <JsonView value={a.input} />
            </div>
          )}
          {a.output !== undefined && a.output !== null && (
            <div>
              <div className="mb-1 text-[11.5px] font-medium tracking-wide text-muted uppercase">Result</div>
              <JsonView value={a.output} />
            </div>
          )}
        </div>
      </Collapse>
    </div>
  );
});
