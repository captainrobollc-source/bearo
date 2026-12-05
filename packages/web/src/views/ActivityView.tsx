import { useCallback, useMemo, useState } from 'react';
import { AnimatePresence, motion } from 'framer-motion';
import {
  Activity,
  AppWindow,
  CirclePause,
  CirclePlay,
  CircleStop,
  Globe,
  Moon,
  OctagonX,
  PanelRightClose,
  PanelRightOpen,
  Plus,
  RefreshCw,
} from 'lucide-react';
import type { BrowserSession, DaemonStatus, Task, TaskOrigin } from '@dot/shared';
import clsx from 'clsx';
import { post } from '../lib/api';
import { countdown, hostOf, relativeTime } from '../lib/format';
import { useClickOutside, useLocalStorage, useNow } from '../lib/hooks';
import { navigate, type Route } from '../lib/router';
import { LIVE_TASK, localNotice, store, useDot } from '../store';
import { BrowserFrame } from '../components/BrowserFrame';
import { StepTimeline } from '../components/StepTimeline';
import { ToolPill } from '../components/ToolPill';
import { ProfileDot, ProfilePills, TaskStatusChip } from '../components/pills';
import { Button, EmptyState, IconButton, quick, spring } from '../components/ui';

const ORIGIN: Record<TaskOrigin, string> = {
  chat: 'From chat',
  heartbeat: 'Proactive',
  telegram: 'From Telegram',
  document: 'From a document',
  schedule: 'Scheduled',
  rule: 'Rule',
};

async function taskAction(id: string, action: 'pause' | 'resume' | 'cancel') {
  try {
    const res = await post<{ task: Task }>(`/api/tasks/${id}/${action}`);
    store.upsertTask(res.task);
  } catch (err) {
    localNotice('warning', `Could not ${action} task`, err instanceof Error ? err.message : null);
  }
}

function GlobalControls() {
  const status = useDot((s) => s.status);
  const [busy, setBusy] = useState(false);
  const run = async (path: string) => {
    setBusy(true);
    try {
      const res = await post<{ status: DaemonStatus }>(path);
      store.setStatus(res.status);
    } catch (err) {
      localNotice('warning', 'Action failed', err instanceof Error ? err.message : null);
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="flex items-center gap-1.5">
      {status?.paused ? (
        <Button size="sm" variant="primary" disabled={busy} icon={<CirclePlay size={14} />} onClick={() => void run('/api/daemon/resume')}>
          Resume all
        </Button>
      ) : (
        <Button size="sm" disabled={busy} icon={<CirclePause size={14} />} onClick={() => void run('/api/daemon/pause')}>
          Pause all
        </Button>
      )}
      <Button
        size="sm"
        variant="danger"
        disabled={busy}
        icon={<OctagonX size={14} />}
        onClick={() => {
          if (window.confirm('Stop every running task now?')) void run('/api/daemon/stop-all');
        }}
      >
        Stop all
      </Button>
    </div>
  );
}

function OpenBrowserMenu() {
  const profiles = useDot((s) => s.profiles);
  const [open, setOpen] = useState(false);
  const close = useCallback(() => setOpen(false), []);
  const ref = useClickOutside<HTMLDivElement>(open, close);
  const openFor = async (profileId: string) => {
    close();
    try {
      const res = await post<{ session: BrowserSession }>('/api/browser/open', { profileId });
      store.upsertSession(res.session);
      navigate('activity', { session: res.session.id });
    } catch (err) {
      localNotice('warning', 'Could not open browser', err instanceof Error ? err.message : null);
    }
  };
  return (
    <div ref={ref} className="relative">
      <Button size="sm" variant="ghost" icon={<AppWindow size={14} />} onClick={() => setOpen((v) => !v)} aria-haspopup="menu" aria-expanded={open}>
        Open browser
      </Button>
      <AnimatePresence>
        {open && (
          <motion.div
            role="menu"
            initial={{ opacity: 0, y: -4 }}
            animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0, y: -4 }}
            transition={quick}
            className="absolute top-full right-0 z-30 mt-1.5 w-56 rounded-2xl border border-line bg-elevated p-1.5 shadow-float"
          >
            <div className="px-2.5 pt-1 pb-1.5 text-[12px] text-muted">Open that profile's Chrome</div>
            {profiles.map((p) => (
              <button
                key={p.id}
                role="menuitem"
                type="button"
                onClick={() => void openFor(p.id)}
                className="flex w-full items-center gap-2.5 rounded-xl px-2.5 py-2 text-left text-[14px] hover:bg-hover"
              >
                <ProfileDot color={p.color} />
                {p.name}
              </button>
            ))}
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  );
}

function TaskRow({ task, selected, now }: { task: Task; selected: boolean; now: number }) {
  return (
    <button
      type="button"
      onClick={() => navigate('activity', { task: task.id })}
      aria-current={selected ? 'true' : undefined}
      className={clsx(
        'flex w-full flex-col gap-1.5 rounded-xl px-3 py-2.5 text-left transition-colors',
        selected ? 'bg-active' : 'hover:bg-hover',
      )}
    >
      <div className="flex w-full items-center gap-2">
        <span className="min-w-0 flex-1 truncate text-[14px] text-fg">{task.title}</span>
      </div>
      <div className="flex flex-wrap items-center gap-1.5">
        <TaskStatusChip status={task.status} />
        <ProfilePills ids={task.profileIds} size="xs" />
        {task.status === 'sleeping' && task.wakeAt && (
          <span className="inline-flex items-center gap-1 text-[11.5px] text-muted">
            <Moon size={11} /> wakes {countdown(task.wakeAt, now)}
          </span>
        )}
      </div>
      {task.progress && <div className="line-clamp-1 text-[12.5px] text-muted">{task.progress}</div>}
    </button>
  );
}

function TaskDetail({ task, session }: { task: Task | null; session: BrowserSession | null }) {
  const activities = useDot((s) => s.activities);
  const now = useNow(task?.status === 'sleeping');
  const log = useMemo(
    () =>
      task
        ? Object.values(activities)
            .filter((a) => a.taskId === task.id)
            .sort((a, b) => a.createdAt - b.createdAt)
        : [],
    [activities, task],
  );
  const live = task ? LIVE_TASK.includes(task.status) : false;

  const closeSession = async () => {
    if (!session) return;
    try {
      await post(`/api/browser/${session.id}/close`);
      navigate('activity', { task: task?.id });
    } catch (err) {
      localNotice('warning', 'Could not close the browser', err instanceof Error ? err.message : null);
    }
  };

  return (
    <div className="mx-auto w-full max-w-[980px] px-6 py-6">
      {task && (
        <div className="mb-5">
          <div className="flex flex-wrap items-start gap-3">
            <div className="min-w-0 flex-1">
              <h2 className="text-[19px] font-semibold tracking-[-0.01em]">{task.title}</h2>
              <div className="mt-1.5 flex flex-wrap items-center gap-1.5 text-[12.5px] text-muted">
                <TaskStatusChip status={task.status} />
                <ProfilePills ids={task.profileIds} size="xs" />
                <span>{ORIGIN[task.origin]}</span>
                <span>·</span>
                <span>started {relativeTime(task.createdAt)}</span>
                {task.status === 'sleeping' && task.wakeAt && (
                  <>
                    <span>·</span>
                    <span>wakes {countdown(task.wakeAt, now)}</span>
                  </>
                )}
              </div>
            </div>
            {live && (
              <div className="flex items-center gap-1.5">
                {task.status === 'paused' ? (
                  <Button size="sm" variant="primary" icon={<CirclePlay size={14} />} onClick={() => void taskAction(task.id, 'resume')}>
                    Resume
                  </Button>
                ) : (
                  <Button size="sm" icon={<CirclePause size={14} />} onClick={() => void taskAction(task.id, 'pause')}>
                    Pause
                  </Button>
                )}
                <Button size="sm" variant="danger" icon={<CircleStop size={14} />} onClick={() => void taskAction(task.id, 'cancel')}>
                  Kill
                </Button>
              </div>
            )}
          </div>
          {task.goal && task.goal !== task.title && (
            <p className="mt-3 text-[14px] leading-relaxed text-muted">{task.goal}</p>
          )}
          {task.error && <p className="mt-2 text-[13.5px] text-danger/90">{task.error}</p>}
          {task.summary && <p className="mt-2 text-[14px] leading-relaxed text-fg/85">{task.summary}</p>}
        </div>
      )}

      {session && (
        <div className="mb-6">
          <BrowserFrame session={session} onClose={!task ? () => void closeSession() : undefined} />
        </div>
      )}

      {task && (
        <div>
          <div className="mb-2 text-[12px] font-medium tracking-wide text-muted uppercase">Live log</div>
          {log.length === 0 ? (
            <div className="text-[13.5px] text-muted">Nothing yet.</div>
          ) : (
            <div className="flex flex-col gap-0.5 pl-2">
              {log.map((a) => (
                <ToolPill key={a.id} activity={a} />
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

export function ActivityView({ route }: { route: Route }) {
  const tasksDict = useDot((s) => s.tasks);
  const sessionsDict = useDot((s) => s.sessions);
  const [timelineOpen, setTimelineOpen] = useLocalStorage('dot.timelineOpen', true);
  const now = useNow(true);

  const { live, recent } = useMemo(() => {
    const all = Object.values(tasksDict).sort((a, b) => b.updatedAt - a.updatedAt);
    return {
      live: all.filter((t) => LIVE_TASK.includes(t.status)),
      recent: all.filter((t) => !LIVE_TASK.includes(t.status) && (!t.foreground || t.browserSessionId)).slice(0, 40),
    };
  }, [tasksDict]);

  const sessions = useMemo(() => Object.values(sessionsDict).sort((a, b) => b.updatedAt - a.updatedAt), [sessionsDict]);

  const taskParam = route.params.get('task');
  const sessionParam = route.params.get('session');
  const selectedTask: Task | null =
    (taskParam && tasksDict[taskParam]) ||
    (sessionParam ? Object.values(tasksDict).find((t) => t.browserSessionId === sessionParam) ?? null : null) ||
    (!taskParam && !sessionParam ? live[0] ?? null : null);
  const session: BrowserSession | null =
    (sessionParam && sessionsDict[sessionParam]) ||
    (selectedTask?.browserSessionId ? sessionsDict[selectedTask.browserSessionId] ?? null : null) ||
    null;

  const orphanSessions = sessions.filter((s) => !s.taskId || !tasksDict[s.taskId]);

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="flex h-12 shrink-0 items-center gap-3 border-b border-line px-5">
        <h1 className="text-[15px] font-semibold">Activity</h1>
        <div className="ml-auto flex items-center gap-1.5">
          <OpenBrowserMenu />
          <GlobalControls />
          <IconButton
            label={timelineOpen ? 'Hide step timeline' : 'Show step timeline'}
            onClick={() => setTimelineOpen(!timelineOpen)}
            size="sm"
          >
            {timelineOpen ? <PanelRightClose size={16} /> : <PanelRightOpen size={16} />}
          </IconButton>
        </div>
      </div>

      <div className="flex min-h-0 flex-1">
        <section className="flex w-[300px] shrink-0 flex-col overflow-y-auto border-r border-line px-2 py-3" aria-label="Tasks">
          <div className="px-3 pb-1.5 text-[12px] font-medium tracking-wide text-muted uppercase">Live</div>
          {live.length === 0 ? (
            <div className="px-3 pb-3 text-[13px] text-muted">Nothing running. Bearo will wake on the next heartbeat.</div>
          ) : (
            <div className="flex flex-col gap-0.5 pb-3">
              {live.map((t) => (
                <TaskRow key={t.id} task={t} selected={selectedTask?.id === t.id} now={now} />
              ))}
            </div>
          )}

          {orphanSessions.length > 0 && (
            <>
              <div className="px-3 pt-2 pb-1.5 text-[12px] font-medium tracking-wide text-muted uppercase">Browser sessions</div>
              <div className="flex flex-col gap-0.5 pb-3">
                {orphanSessions.map((s) => (
                  <button
                    key={s.id}
                    type="button"
                    onClick={() => navigate('activity', { session: s.id })}
                    className={clsx(
                      'flex items-center gap-2 rounded-xl px-3 py-2 text-left text-[13.5px] transition-colors',
                      session?.id === s.id && !selectedTask ? 'bg-active' : 'hover:bg-hover',
                    )}
                  >
                    <Globe size={14} className={s.controller === 'human' ? 'text-info' : 'text-muted'} />
                    <span className="min-w-0 flex-1 truncate">{s.title || hostOf(s.url) || 'New tab'}</span>
                    <ProfilePills ids={[s.profileId]} size="xs" />
                  </button>
                ))}
              </div>
            </>
          )}

          {recent.length > 0 && (
            <>
              <div className="px-3 pt-2 pb-1.5 text-[12px] font-medium tracking-wide text-muted uppercase">Recent</div>
              <div className="flex flex-col gap-0.5">
                {recent.map((t) => (
                  <TaskRow key={t.id} task={t} selected={selectedTask?.id === t.id} now={now} />
                ))}
              </div>
            </>
          )}
        </section>

        <section className="min-w-0 flex-1 overflow-y-auto" aria-label="Task detail">
          {selectedTask || session ? (
            <TaskDetail task={selectedTask} session={session} />
          ) : (
            <EmptyState
              icon={<Activity size={26} />}
              title="No task selected"
              body={
                <span className="inline-flex flex-col items-center gap-3">
                  Background work, scheduled follow-ups and browser runs show up here.
                  <span className="inline-flex gap-2">
                    <Button size="sm" variant="ghost" icon={<Plus size={14} />} onClick={() => navigate('chat')}>
                      Ask Bearo something
                    </Button>
                    <Button
                      size="sm"
                      variant="ghost"
                      icon={<RefreshCw size={14} />}
                      onClick={() =>
                        void post('/api/heartbeat/run').then(
                          () => localNotice('info', 'Heartbeat started'),
                          (err: unknown) => localNotice('warning', 'Could not run heartbeat', err instanceof Error ? err.message : null),
                        )
                      }
                    >
                      Run heartbeat now
                    </Button>
                  </span>
                </span>
              }
            />
          )}
        </section>

        <AnimatePresence initial={false}>
          {timelineOpen && selectedTask && (
            <motion.aside
              key="timeline"
              initial={{ width: 0, opacity: 0 }}
              animate={{ width: 320, opacity: 1 }}
              exit={{ width: 0, opacity: 0 }}
              transition={spring}
              className="shrink-0 overflow-hidden border-l border-line"
              aria-label="Step timeline"
            >
              <div className="flex h-full w-[320px] flex-col">
                <div className="px-4 pt-4 pb-1 text-[12px] font-medium tracking-wide text-muted uppercase">Steps</div>
                <div className="min-h-0 flex-1 overflow-y-auto">
                  <StepTimeline taskId={selectedTask.id} />
                </div>
              </div>
            </motion.aside>
          )}
        </AnimatePresence>
      </div>
    </div>
  );
}
