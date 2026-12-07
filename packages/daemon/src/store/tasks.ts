import type { StepKind, Task, TaskOrigin, TaskStatus, TaskStep } from '@dot/shared';
import { db } from '../core/db.js';
import { hub } from '../core/hub.js';
import { redact, redactDeep } from '../core/vault.js';
import { json, now, parseJson, truncate, uid } from '../core/util.js';
import type { LlmMessage, ToolCall } from '../llm/types.js';

export type Waiting =
  | { type: 'approval'; approvalId: string; callId: string }
  | { type: 'human'; callId: string; question: string; messageId: string | null }
  | { type: 'takeover'; callId: string; sessionId: string };

export interface RunnerState {
  messages: LlmMessage[];
  pending: { calls: ToolCall[]; index: number } | null;
  waiting: Waiting | null;
  iterations: number;
  /**
   * Tool limits fixed when the task is created (e.g. a drafting task that must never send).
   * Names, or a prefix ending in `*`. allowedTools unset = every tool; deniedTools wins over allowedTools.
   * Enforced by toolsFor() (what the model is offered and what executeCall accepts) and again when a tool runs.
   */
  allowedTools?: string[];
  deniedTools?: string[];
  /**
   * The id of an approved or rule-approved call that has started running. Saved before it runs, cleared after: if
   * Bearo stops in between, the call is reported as uncertain instead of being run (and sent, paid…) a second time.
   */
  inFlight?: string;
  /** A heartbeat triage's observations, put back for the next triage if this one fails. */
  observationIds?: string[];
  /** A follow-up drafting task's follow-ups, waiting again if it fails (so they're drafted next time, not dropped). */
  followupIds?: string[];
  /** Sites and details the user approved once for a round of quote or contact forms (plan_outreach). */
  plan?: OutreachPlan;
  /** Progress checks: when the next one is due (step count), and how many found the task stuck or drifting. */
  checks?: { nextAt: number; strikes: number; last?: string; lastAt?: number };
  /** Set when a progress check decided the task should stop: it gets `grace` more steps, then must report. */
  wrapUp?: { verdict: 'finish' | 'stop'; reason: string; at: number; grace: number };
  /** Files code_run has been handed in this task (doc ids or paths): they're in in/ again on later runs. */
  codeFiles?: string[];
  /** The in/ name each of those files had (by its doc id or path), so it has the same one on later runs. */
  codeNames?: Record<string, string>;
  /** Web searches so far and the sites they found, to say when another search turns up nothing new. */
  searches?: { n: number; hosts: string[] };
  /** Set when the thing we were waiting on is resolved; consumed by the runner. */
  resolution?:
    | { type: 'approval'; approved: boolean; args: Record<string, unknown>; note: string | null; edited?: string[] }
    | { type: 'human'; text: string }
    | { type: 'takeover'; text: string };
}

export interface OutreachPlan {
  goal: string;
  /** Sites the plan covers (their subdomains too). */
  hosts: string[];
  /** What the user agreed may be entered. */
  details: string[];
  approvedAt: number;
}

export interface TaskRecord extends Task {
  state: RunnerState;
  foreground: boolean;
  replyChannel: 'app' | 'telegram';
  parentTaskId: string | null;
}

interface TaskRow {
  id: string;
  title: string;
  goal: string;
  profile_ids: string;
  status: TaskStatus;
  origin: TaskOrigin;
  created_at: number;
  updated_at: number;
  wake_at: number | null;
  summary: string | null;
  progress: string | null;
  browser_session_id: string | null;
  error: string | null;
  state: string;
  foreground: number;
  reply_channel: 'app' | 'telegram';
  parent_task_id: string | null;
  chat_id: string | null;
}

const emptyState = (): RunnerState => ({ messages: [], pending: null, waiting: null, iterations: 0 });

const toRecord = (r: TaskRow): TaskRecord => ({
  id: r.id,
  title: r.title,
  goal: r.goal,
  profileIds: parseJson<string[]>(r.profile_ids, []),
  status: r.status,
  origin: r.origin,
  createdAt: r.created_at,
  updatedAt: r.updated_at,
  wakeAt: r.wake_at,
  summary: r.summary,
  progress: r.progress,
  browserSessionId: r.browser_session_id,
  error: r.error,
  state: { ...emptyState(), ...parseJson<Partial<RunnerState>>(r.state, {}) },
  foreground: !!r.foreground,
  replyChannel: r.reply_channel,
  parentTaskId: r.parent_task_id,
  chatId: r.chat_id,
});

export const publicTask = (t: TaskRecord): Task => ({
  id: t.id,
  title: t.title,
  goal: t.goal,
  profileIds: t.profileIds,
  status: t.status,
  origin: t.origin,
  foreground: t.foreground,
  createdAt: t.createdAt,
  updatedAt: t.updatedAt,
  wakeAt: t.wakeAt,
  summary: t.summary,
  progress: t.progress,
  browserSessionId: t.browserSessionId,
  error: t.error,
  chatId: t.chatId,
});

/** Strip old screenshots so persisted task state stays small. */
function compactForStorage(state: RunnerState): RunnerState {
  let imagesKept = 0;
  const messages = [...state.messages].reverse().map((m) => {
    if (m.role === 'assistant' || typeof m.content === 'string') return m;
    const parts = m.content.map((p) => {
      if (p.type !== 'image') return p;
      imagesKept++;
      return imagesKept <= 2 ? p : { type: 'text' as const, text: '[earlier screenshot omitted]' };
    });
    return { ...m, content: parts } as LlmMessage;
  });
  return { ...state, messages: redactDeep(messages.reverse()) };
}

export function createTask(t: {
  title: string;
  goal: string;
  profileIds: string[];
  origin: TaskOrigin;
  foreground?: boolean;
  replyChannel?: 'app' | 'telegram';
  parentTaskId?: string | null;
  status?: TaskStatus;
  wakeAt?: number | null;
  state?: Partial<RunnerState>;
  /** The chat it reports back to (null: the main chat). */
  chatId?: string | null;
}): TaskRecord {
  const ts = now();
  const rec: TaskRecord = {
    id: uid('tsk'),
    title: truncate(t.title.replace(/\s+/g, ' ').trim(), 80) || 'Task',
    goal: t.goal,
    profileIds: t.profileIds,
    status: t.status ?? 'queued',
    origin: t.origin,
    createdAt: ts,
    updatedAt: ts,
    wakeAt: t.wakeAt ?? null,
    summary: null,
    progress: null,
    browserSessionId: null,
    error: null,
    state: { ...emptyState(), ...(t.state ?? {}) },
    foreground: !!t.foreground,
    replyChannel: t.replyChannel ?? 'app',
    parentTaskId: t.parentTaskId ?? null,
    chatId: t.chatId ?? null,
  };
  db.prepare(
    `INSERT INTO tasks (id, title, goal, profile_ids, status, origin, created_at, updated_at, wake_at, summary, progress, browser_session_id, error, state, foreground, reply_channel, parent_task_id, chat_id)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    rec.id,
    rec.title,
    rec.goal,
    json(rec.profileIds),
    rec.status,
    rec.origin,
    rec.createdAt,
    rec.updatedAt,
    rec.wakeAt,
    null,
    null,
    null,
    null,
    json(compactForStorage(rec.state)),
    rec.foreground ? 1 : 0,
    rec.replyChannel,
    rec.parentTaskId,
    rec.chatId,
  );
  hub.send({ type: 'task', task: publicTask(rec) });
  return rec;
}

export function getTask(id: string): TaskRecord | null {
  const r = db.prepare('SELECT * FROM tasks WHERE id = ?').get(id) as TaskRow | undefined;
  return r ? toRecord(r) : null;
}

/**
 * A status the user set (Stop, Pause) while the task's loop was still running with its own, older copy of the task.
 * Every save keeps it, so the loop can't write "running" back over it. The runner clears it when the loop ends.
 */
const heldStatus = new Map<string, TaskStatus>();
/** Tasks whose loop is running right now (the runner keeps this), even if their status already says cancelled. */
const runningNow = new Set<string>();
export function markRunning(taskId: string, on: boolean) {
  if (on) runningNow.add(taskId);
  else runningNow.delete(taskId);
}
export const isRunningNow = (taskId: string) => runningNow.has(taskId);
export function holdStatus(taskId: string, status: TaskStatus | null) {
  if (status) heldStatus.set(taskId, status);
  else heldStatus.delete(taskId);
}

export function saveTask(t: TaskRecord, opts: { silent?: boolean } = {}) {
  const held = heldStatus.get(t.id);
  if (held) t.status = held;
  t.updatedAt = now();
  db.prepare(
    `UPDATE tasks SET title=?, goal=?, profile_ids=?, status=?, updated_at=?, wake_at=?, summary=?, progress=?, browser_session_id=?, error=?, state=?, reply_channel=? WHERE id=?`,
  ).run(
    t.title,
    t.goal,
    json(t.profileIds),
    t.status,
    t.updatedAt,
    t.wakeAt,
    t.summary ? redact(t.summary) : null,
    t.progress ? redact(t.progress) : null,
    t.browserSessionId,
    t.error,
    json(compactForStorage(t.state)),
    t.replyChannel,
    t.id,
  );
  if (!opts.silent) hub.send({ type: 'task', task: publicTask(t) });
  hub.emit('task.changed', t);
}

export function updateTask(id: string, patch: Partial<TaskRecord>): TaskRecord | null {
  const t = getTask(id);
  if (!t) return null;
  Object.assign(t, patch);
  saveTask(t);
  return t;
}

export function listTasks(opts: { statuses?: TaskStatus[]; limit?: number } = {}): TaskRecord[] {
  const limit = opts.limit ?? 100;
  if (opts.statuses?.length) {
    const q = `SELECT * FROM tasks WHERE status IN (${opts.statuses.map(() => '?').join(',')}) ORDER BY updated_at DESC LIMIT ?`;
    return (db.prepare(q).all(...opts.statuses, limit) as TaskRow[]).map(toRecord);
  }
  return (db.prepare('SELECT * FROM tasks ORDER BY updated_at DESC LIMIT ?').all(limit) as TaskRow[]).map(toRecord);
}

export const LIVE_STATUSES: TaskStatus[] = ['queued', 'running', 'sleeping', 'waiting_approval', 'waiting_human', 'takeover', 'paused'];

export function liveTasks(): TaskRecord[] {
  return listTasks({ statuses: LIVE_STATUSES, limit: 500 });
}

/** Background tasks started from a chat since `since` (any status), newest first. */
export function chatBackgroundTasks(chatId: string, since: number, limit = 10): TaskRecord[] {
  return (
    db.prepare('SELECT * FROM tasks WHERE chat_id = ? AND foreground = 0 AND created_at > ? ORDER BY updated_at DESC LIMIT ?').all(chatId, since, limit) as TaskRow[]
  ).map(toRecord);
}

export function dueSleepers(at = now()): TaskRecord[] {
  return (db.prepare("SELECT * FROM tasks WHERE status = 'sleeping' AND wake_at IS NOT NULL AND wake_at <= ?").all(at) as TaskRow[]).map(toRecord);
}

export function nextWakeAt(): number | null {
  const r = db.prepare("SELECT MIN(wake_at) AS w FROM tasks WHERE status = 'sleeping' AND wake_at IS NOT NULL").get() as { w: number | null };
  return r.w ?? null;
}

// ─── Steps (Activity timeline) ──────────────────────────────────────────────

export function addStep(taskId: string, kind: StepKind, text: string, detail?: unknown): TaskStep {
  const step: TaskStep = { id: uid('stp'), taskId, ts: now(), kind, text: redact(text), detail: redactDeep(detail ?? null) };
  db.prepare('INSERT INTO task_steps (id, task_id, ts, kind, text, detail) VALUES (?, ?, ?, ?, ?, ?)').run(
    step.id,
    taskId,
    step.ts,
    kind,
    step.text,
    json(step.detail),
  );
  hub.send({ type: 'task.step', step });
  if (kind !== 'thought') {
    db.prepare('UPDATE tasks SET progress = ?, updated_at = ? WHERE id = ?').run(truncate(step.text, 200), step.ts, taskId);
  }
  return step;
}

export function stepsFor(taskId: string, limit = 500): TaskStep[] {
  return (
    db.prepare('SELECT * FROM task_steps WHERE task_id = ? ORDER BY ts ASC LIMIT ?').all(taskId, limit) as Array<{
      id: string;
      task_id: string;
      ts: number;
      kind: StepKind;
      text: string;
      detail: string | null;
    }>
  ).map((r) => ({ id: r.id, taskId: r.task_id, ts: r.ts, kind: r.kind, text: r.text, detail: parseJson(r.detail, null) }));
}
