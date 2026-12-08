import type { TaskStatus } from '@dot/shared';
import { kvGet, kvSet } from '../core/db.js';
import { hub } from '../core/hub.js';
import { logger } from '../core/log.js';
import { getSettings } from '../core/settings.js';
import { redact } from '../core/vault.js';
import { AbortError, errMsg, isAbort, now, truncate } from '../core/util.js';
import { llm, NoProviderError } from '../llm/router.js';
import type { LlmMessage, Part, ToolCall } from '../llm/types.js';
import { cancelApprovalsForTask, getApproval, saveApproval, type ApprovalRecord } from '../store/approvals.js';
import { addMessage, StreamingMessage, updateActivity, startActivity, getActivity } from '../store/messages.js';
import { chats } from '../store/chats.js';
import { audit, rules } from '../store/misc.js';
import { addStep, dueSleepers, getTask, holdStatus, liveTasks, markRunning, nextWakeAt, saveTask, type TaskRecord } from '../store/tasks.js';
import { authorize } from './permissions.js';
import { dynamicContext, systemPrompt, withReference } from './prompts.js';
import { getTool, permittedFor, specs, toolsFor, type Args, type ToolContext, type ToolDef, type ToolResult } from './tools.js';

const log = logger('runner');
/**
 * Safety ceilings only. A task normally ends on its own, or when a progress check (below) finds it has what was asked
 * for, is stuck, or has drifted from the request, long before these.
 */
const MAX_ITERATIONS_FOREGROUND = 150;
const MAX_ITERATIONS_BACKGROUND = 400;
/** Progress checks: the first after this many steps, then every so many (sooner when it looks stuck). */
const CHECK_FIRST = { fg: 20, bg: 30 };
const CHECK_EVERY = { fg: 15, bg: 25 };
/** Steps a task still gets after a check says it has done enough, to finish what it's in the middle of. */
const FINISH_GRACE = 3;
const COMPACT_AT_CHARS = 160_000;

/**
 * A tool's error as the agent should read it. Playwright's carry a colored call log; what matters is the first
 * line and, for a click that couldn't land, why.
 */
export function toolError(e: unknown): string {
  const raw = errMsg(e).replace(/\u001b\[[0-9;]*m/g, '');
  let msg = (raw.split(/\n\s*Call log:/)[0] ?? raw).trim();
  if (/element is inert|intercepts pointer events/.test(raw)) msg += '\nSomething is covering it (a popup, dialog or overlay). Close that first, then try again.';
  else if (/element is not visible/.test(raw)) msg += "\nIt isn't visible. Scroll to it, or open the menu or tab it's in.";
  else if (/element is not enabled/.test(raw)) msg += "\nIt's disabled right now.";
  return truncate(msg, 800);
}

type StepOutcome = 'done' | 'suspend' | 'complete';

const TERMINAL: TaskStatus[] = ['done', 'failed', 'cancelled'];
/** A chat reply cut off by a restart is picked up again only if it was moving this recently. */
const RESUME_REPLY_WITHIN_MS = 10 * 60_000;

class PausedError extends Error {
  constructor() {
    super('Paused');
    this.name = 'PausedError';
  }
}

export class Runner {
  private running = new Map<string, AbortController>();
  private queue: string[] = [];
  private globalPaused = kvGet<boolean>('daemon.paused', false);
  private wakeTimer: NodeJS.Timeout | null = null;
  /** Abort reasons, so the catch block knows what happened. */
  private abortReason = new Map<string, 'cancel' | 'pause' | 'global'>();

  // ─── lifecycle ────────────────────────────────────────────────────────────

  start() {
    // Tasks interrupted mid-run by a restart are resumed from their saved state.
    for (const t of liveTasks()) {
      if (t.status === 'running' && t.foreground && now() - t.updatedAt > RESUME_REPLY_WITHIN_MS) {
        // Resuming it now would act on a request the user may have moved on from.
        const text = 'Clara restarted in the middle of this reply, so I stopped there. Send the message again if you still want it.';
        addMessage({ role: 'assistant', text, profileIds: t.profileIds, source: t.replyChannel === 'telegram' ? 'telegram' : 'app', chatId: t.chatId });
        this.finish(t, 'failed', text);
        continue;
      }
      if (t.status === 'running') {
        t.status = 'queued';
        saveTask(t, { silent: true });
      }
      if (t.status === 'queued') this.queue.push(t.id);
    }
    this.scheduleWake();
    this.pump();
  }

  get paused() {
    return this.globalPaused;
  }

  isRunning(taskId: string) {
    return this.running.has(taskId);
  }

  activeCount() {
    return this.running.size;
  }

  backgroundRunning() {
    let n = 0;
    for (const id of this.running.keys()) if (!getTask(id)?.foreground) n++;
    return n;
  }

  foregroundBusy() {
    for (const id of this.running.keys()) if (getTask(id)?.foreground) return true;
    return false;
  }

  setGlobalPaused(paused: boolean) {
    this.globalPaused = paused;
    kvSet('daemon.paused', paused);
    if (paused) {
      for (const [id, ac] of this.running) {
        this.abortReason.set(id, 'global');
        ac.abort(new AbortError('Paused'));
      }
      hub.notice({ level: 'warning', title: 'Clara is paused', body: 'All background work is halted until you resume.' });
    } else {
      for (const t of liveTasks()) if (t.status === 'queued') this.enqueue(t.id);
      hub.notice({ level: 'success', title: 'Clara resumed' });
    }
    hub.emit('status.dirty');
  }

  stopAll() {
    for (const t of liveTasks()) this.cancel(t.id, 'Stopped by kill switch');
    hub.emit('status.dirty');
  }

  enqueue(taskId: string) {
    if (!this.queue.includes(taskId) && !this.running.has(taskId)) this.queue.push(taskId);
    this.pump();
  }

  private pump() {
    if (this.globalPaused) return;
    const max = getSettings().maxConcurrentTasks;
    const remaining: string[] = [];
    for (const id of this.queue) {
      const t = getTask(id);
      if (!t || TERMINAL.includes(t.status) || this.running.has(id)) continue;
      if (t.foreground || this.backgroundRunning() < max) void this.run(id);
      else remaining.push(id);
    }
    this.queue = remaining;
  }

  // ─── controls ─────────────────────────────────────────────────────────────

  /** `quiet`: the chat that started the task is the one cancelling it, and says so itself. */
  cancel(taskId: string, reason = 'Cancelled', opts: { quiet?: boolean } = {}) {
    const t = getTask(taskId);
    if (!t || TERMINAL.includes(t.status)) return t;
    const said = !opts.quiet && this.saysWhenStopped(t);
    const ac = this.running.get(taskId);
    if (ac) {
      this.abortReason.set(taskId, 'cancel');
      holdStatus(taskId, 'cancelled');
      ac.abort(new AbortError(reason));
    }
    this.queue = this.queue.filter((x) => x !== taskId);
    t.status = 'cancelled';
    t.summary = t.summary ?? reason;
    t.wakeAt = null;
    t.state.waiting = null;
    saveTask(t);
    addStep(taskId, 'info', reason);
    cancelApprovalsForTask(taskId);
    // Otherwise the chat (or the phone) that asked for it is never told, and "any news?" finds nothing.
    if (said) this.postTaskMessage(t, `Stopped **${t.title}** before it finished (${lowerFirst(reason)}).`);
    hub.emit('task.cancelled', t);
    hub.emit('status.dirty');
    return getTask(taskId);
  }

  /** A background task a chat asked for (not a heartbeat check): its chat hears when it stops without a result. */
  private saysWhenStopped(t: TaskRecord): boolean {
    return !t.foreground && t.origin !== 'heartbeat' && !!t.chatId;
  }

  pause(taskId: string) {
    const t = getTask(taskId);
    if (!t || TERMINAL.includes(t.status)) return t;
    const ac = this.running.get(taskId);
    if (ac) {
      this.abortReason.set(taskId, 'pause');
      holdStatus(taskId, 'paused');
      ac.abort(new AbortError('Paused'));
    }
    this.queue = this.queue.filter((x) => x !== taskId);
    t.status = 'paused';
    saveTask(t);
    addStep(taskId, 'info', 'Paused by you');
    hub.emit('status.dirty');
    return getTask(taskId);
  }

  resume(taskId: string) {
    const t = getTask(taskId);
    if (!t || t.status !== 'paused') return t;
    const w = t.state.waiting;
    t.status = w && !t.state.resolution ? (w.type === 'approval' ? 'waiting_approval' : 'waiting_human') : t.wakeAt && t.wakeAt > now() ? 'sleeping' : 'queued';
    // Paused and resumed while the loop is still finishing a tool: hold the new status, or the loop's own copy
    // writes "running" back over it on its way out and nothing ever runs the task again. The loop's end queues it.
    holdStatus(taskId, this.running.has(taskId) ? t.status : null);
    saveTask(t);
    if (t.status === 'sleeping') this.scheduleWake();
    if (t.status === 'queued') this.enqueue(taskId);
    addStep(taskId, 'info', 'Resumed');
    hub.emit('status.dirty');
    return getTask(taskId);
  }

  /** Wake a sleeping task now (e.g. an event it was waiting on happened). */
  wake(taskId: string, reason: string) {
    const t = getTask(taskId);
    if (!t || t.status !== 'sleeping') return;
    t.state.messages.push({ role: 'user', content: `⏰ Woke up early (${reason}). Current time: ${new Date().toLocaleString()}. Continue the task.` });
    t.status = 'queued';
    t.wakeAt = null;
    saveTask(t);
    addStep(taskId, 'wake', `Woke up: ${reason}`);
    this.enqueue(taskId);
  }

  scheduleWake() {
    if (this.wakeTimer) clearTimeout(this.wakeTimer);
    const next = nextWakeAt();
    if (next == null) return;
    const delay = Math.max(250, Math.min(next - now(), 2 ** 31 - 1));
    this.wakeTimer = setTimeout(() => this.wakeDue(), delay);
  }

  private wakeDue() {
    for (const t of dueSleepers()) {
      t.state.messages.push({
        role: 'user',
        content: `⏰ Scheduled wake-up. Current time: ${new Date().toLocaleString()}. Continue the task from where you left off.`,
      });
      t.status = 'queued';
      t.wakeAt = null;
      saveTask(t);
      addStep(t.id, 'wake', 'Woke up on schedule');
      this.enqueue(t.id);
    }
    this.scheduleWake();
  }

  // ─── resolutions (approval / human reply / takeover) ──────────────────────

  decideApproval(id: string, decision: 'approve' | 'reject', via: 'app' | 'telegram', edited?: Record<string, unknown>, note?: string): ApprovalRecord | null {
    const a = getApproval(id);
    if (!a || a.status !== 'pending') return a;
    const tool = getTool(a.tool);
    a.status = decision === 'approve' ? 'approved' : 'rejected';
    a.decidedAt = now();
    a.decidedVia = via;
    a.note = note ?? null;
    let editedKeys: string[] = [];
    if (decision === 'approve' && edited) {
      // Only fields the user actually changed: the card's display defaults (an empty title on an event update, text
      // cut short for display, redacted values) must never be written back over what the action would do.
      const changed: Record<string, unknown> = {};
      for (const k of a.editableFields) {
        if (k in edited && JSON.stringify(edited[k]) !== JSON.stringify(a.payload[k])) changed[k] = edited[k];
      }
      editedKeys = Object.keys(changed);
      if (editedKeys.length) {
        a.payload = { ...a.payload, ...changed };
        a.args = applyEdits(tool, a.args, changed, Object.keys(changed));
      }
    }
    saveApproval(a);
    hub.emit('approval.decided', a);

    const t = a.taskId ? getTask(a.taskId) : null;
    if (t && t.state.waiting?.type === 'approval' && t.state.waiting.approvalId === a.id) {
      t.state.resolution = { type: 'approval', approved: decision === 'approve', args: a.args, note: note ?? null, ...(editedKeys.length ? { edited: editedKeys } : {}) };
      if (t.status !== 'paused' && !TERMINAL.includes(t.status)) {
        t.status = 'queued';
        saveTask(t);
        this.enqueue(t.id);
      } else saveTask(t);
    }
    hub.emit('status.dirty');
    return a;
  }

  replyToTask(taskId: string, text: string): boolean {
    const t = getTask(taskId);
    if (!t || t.state.waiting?.type !== 'human') return false;
    t.state.resolution = { type: 'human', text };
    addStep(taskId, 'message', `You replied: ${truncate(text, 140)}`);
    if (t.status !== 'paused') {
      t.status = 'queued';
      saveTask(t);
      this.enqueue(taskId);
    } else saveTask(t);
    hub.emit('status.dirty');
    return true;
  }

  takeoverReleased(sessionId: string, info: { url: string; title: string; closed?: boolean }) {
    for (const t of liveTasks()) {
      const w = t.state.waiting;
      if (w?.type === 'takeover' && w.sessionId === sessionId) {
        t.state.resolution = info.closed
          ? { type: 'takeover', text: 'The browser tab was closed while the user had control. Open a new one if the task still needs the browser.' }
          : { type: 'takeover', text: `The user returned control of the browser. Current page: ${info.title} — ${info.url}` };
        addStep(t.id, 'browser', info.closed ? 'The browser tab was closed during Take Over' : 'You returned control of the browser');
        if (t.status !== 'paused') {
          t.status = 'queued';
          saveTask(t);
          this.enqueue(t.id);
        } else saveTask(t);
      }
    }
    hub.emit('status.dirty');
  }

  // ─── the loop ─────────────────────────────────────────────────────────────

  async run(taskId: string): Promise<void> {
    if (this.running.has(taskId)) return;
    const ac = new AbortController();
    this.running.set(taskId, ac);
    markRunning(taskId, true);
    const task = getTask(taskId);
    /** The reply being streamed into the chat right now, if any. */
    let stream: StreamingMessage | null = null;
    try {
      if (!task || TERMINAL.includes(task.status)) return;
      if (task.state.waiting && !task.state.resolution) return; // still waiting on a human
      task.status = 'running';
      task.wakeAt = null;
      saveTask(task);
      hub.emit('status.dirty');

      if (task.state.waiting && task.state.resolution) {
        const r = await this.applyResolution(task, ac.signal);
        if (r !== 'done') return;
      }

      const maxIter = task.foreground ? MAX_ITERATIONS_FOREGROUND : MAX_ITERATIONS_BACKGROUND;
      while (true) {
        if (ac.signal.aborted) throw new AbortError();
        if (this.globalPaused) throw new PausedError();

        if (task.state.pending) {
          const r = await this.processPending(task, ac.signal);
          if (r !== 'done') return;
        }

        // A progress check decided this should end: once its grace steps are used, one last reply with the results.
        let w = task.state.wrapUp;
        if (w && task.state.iterations - w.at >= w.grace) {
          await this.closingReport(task, w, ac.signal);
          return;
        }
        if (task.state.iterations >= maxIter) {
          // Say where it got to instead of going quiet (in chat the user is waiting on a reply).
          await this.closingReport(task, { verdict: 'stop', reason: `it reached the most steps one request gets (${maxIter})`, at: task.state.iterations, grace: 0 }, ac.signal, true);
          return;
        }
        if (!w) {
          await this.progressCheck(task, ac.signal);
          w = task.state.wrapUp;
          if (w && w.grace === 0) {
            await this.closingReport(task, w, ac.signal);
            return;
          }
        }
        task.state.iterations++;
        await this.compact(task, ac.signal);

        const tools = toolsFor(task);
        const live = task.foreground ? new StreamingMessage(task.profileIds, null, task.replyChannel === 'telegram' ? 'telegram' : 'app', task.chatId) : null;
        stream = live;
        const lastUser = [...task.state.messages].reverse().find((m) => m.role === 'user');
        const query = `${task.goal}\n${typeof lastUser?.content === 'string' ? lastUser.content : ''}`.slice(0, 2000);
        const context = await dynamicContext(task, query);
        const result = await llm.chat({
          system: systemPrompt(task),
          systemDynamic: context.text,
          messages: withReference(context.reference, task.state.messages),
          tools: specs(tools),
          signal: ac.signal,
          onText: live ? (d) => live.delta(d) : undefined,
        });
        const text = result.text.trim();
        stream?.finish(result.text);
        stream = null;
        task.state.messages.push({
          role: 'assistant',
          content: result.text,
          toolCalls: result.toolCalls.length ? result.toolCalls : undefined,
          providerState: result.providerState,
        });
        if (text && !task.foreground) addStep(task.id, 'thought', truncate(text, 600));

        if (!result.toolCalls.length) {
          if (!task.foreground && task.origin !== 'heartbeat' && text) this.postTaskMessage(task, text);
          this.finish(task, 'done', truncate(text, 400) || 'Done');
          return;
        }
        task.state.pending = { calls: result.toolCalls, index: 0 };
        saveTask(task, { silent: true });
      }
    } catch (e) {
      // Otherwise a half-written reply stays "typing" in the chat and the chat stays busy.
      stream?.discard();
      const t = getTask(taskId);
      if (!t) return;
      const reason = this.abortReason.get(taskId);
      if (e instanceof PausedError || reason === 'global') {
        if (!TERMINAL.includes(t.status) && t.status !== 'paused') {
          t.status = t.state.waiting && !t.state.resolution ? (t.state.waiting.type === 'approval' ? 'waiting_approval' : 'waiting_human') : 'queued';
          saveTask(t);
        }
      } else if (reason === 'cancel' || reason === 'pause' || TERMINAL.includes(t.status) || t.status === 'paused') {
        // cancel()/pause() already set the status.
      } else {
        // Anything else, including an abort nobody asked for, must not leave the task "running" forever.
        log.error(`task ${taskId} failed`, e);
        const msg = e instanceof NoProviderError ? e.message : `Something went wrong: ${errMsg(e)}`;
        if (t.foreground) addMessage({ role: 'assistant', text: msg, profileIds: t.profileIds, source: t.replyChannel === 'telegram' ? 'telegram' : 'app', chatId: t.chatId });
        else {
          // In its chat too: a Telegram thread only hears what's posted there (its notices are left to the mirror).
          if (this.saysWhenStopped(t)) this.postTaskMessage(t, `**${t.title}** stopped with an error: ${truncate(errMsg(e), 200)}`);
          hub.notice({ level: 'warning', title: `Task failed: ${t.title}`, body: truncate(errMsg(e), 200), taskId: t.id });
        }
        this.finish(t, 'failed', truncate(msg, 400), errMsg(e));
      }
    } finally {
      this.running.delete(taskId);
      markRunning(taskId, false);
      this.abortReason.delete(taskId);
      // The loop's own copy of the task is gone, so nothing can overwrite a Stop or Pause any more.
      holdStatus(taskId, null);
      // Paused and resumed while this loop was still finishing a tool: resume() couldn't queue it then.
      if (getTask(taskId)?.status === 'queued' && !this.queue.includes(taskId)) this.queue.push(taskId);
      hub.emit('status.dirty');
      this.pump();
    }
  }

  private finish(task: TaskRecord, status: 'done' | 'failed', summary: string, error?: string) {
    task.status = status;
    task.summary = summary;
    task.error = error ?? null;
    task.state.pending = null;
    task.state.waiting = null;
    task.state.resolution = undefined;
    saveTask(task);
    addStep(task.id, status === 'done' ? 'info' : 'error', status === 'done' ? 'Finished' : summary);
    hub.emit('task.finished', task);
  }

  /**
   * Every so often (and as soon as it looks stuck), a quick look at whether the task is still getting somewhere. A
   * task that keeps producing results keeps going, however long it takes; one that already has what was asked for
   * wraps up; one that is stuck or doing things nobody asked for gets one warning, then stops and reports.
   */
  private async progressCheck(task: TaskRecord, signal: AbortSignal) {
    const fg = task.foreground;
    const n = task.state.iterations;
    const checks = (task.state.checks ??= { nextAt: fg ? CHECK_FIRST.fg : CHECK_FIRST.bg, strikes: 0 });
    const signals = stuckSignals(task.state.messages);
    const lastAt = checks.lastAt ?? -Infinity;
    const due = n >= checks.nextAt || (signals.length > 0 && n >= 6 && n - lastAt >= 5);
    if (!due) return;
    checks.lastAt = n;
    const every = fg ? CHECK_EVERY.fg : CHECK_EVERY.bg;
    let v: { verdict?: string; progress?: string; reason?: string; advice?: string } | null = null;
    try {
      v = await llm.json(
        [
          "You check on an AI agent that is working on a user's request. From the request and the agent's recent steps, decide whether it should keep going.",
          '- "continue": it is getting real results for what the user asked (new facts, prices, answers, forms completed) and more steps would get them more. Long tasks are fine while they keep producing.',
          '- "finish": it already has what the user asked for, or as much as is reasonably out there, and more steps would add little. It should report now.',
          '- "stop": it is stuck (repeating the same actions or errors, blocked by a site or a bot check, going in circles) or drifting from the request (doing things nobody asked for, reading pages that don\'t help).',
          'Judge by results, not effort. Answer as JSON: {"verdict": "continue" | "finish" | "stop", "progress": "<what it has got so far, a few words>", "reason": "<one sentence about the work, not the agent, e.g. \\"every quote site so far blocks automated visits\\">", "advice": "<if continue: the one most useful correction, or empty>"}',
        ].join('\n'),
        `The user's request:\n${truncate(requestOf(task), 2500)}\n\nSteps so far: ${n}.${signals.length ? ` Warning signs: ${signals.join('; ')}.` : ''}${
          checks.last ? `\nThe last check said: ${checks.last}` : ''
        }\n\nRecent steps (oldest first):\n${workLog(task.state.messages, task.goal)}`,
        { signal, maxTokens: 600 },
      );
    } catch (e) {
      if (isAbort(e) || signal.aborted) throw e;
      log.warn('progress check failed', e);
    }
    const verdict = v?.verdict === 'finish' || v?.verdict === 'stop' ? v.verdict : 'continue';
    // Read after "found that…" / "because…": no capital, no closing full stop.
    const reason =
      truncate(String(v?.reason ?? '').trim(), 300)
        .replace(/^[A-Z](?![A-Z])/, (c) => c.toLowerCase())
        .replace(/[.\s]+$/, '') || signals.join('; ') || 'there was no clear progress';
    checks.last = `${verdict}: ${reason}`;
    addStep(task.id, 'info', `Progress check after ${n} steps: ${verdict === 'continue' ? 'on track' : verdict === 'finish' ? 'has enough, wrapping up' : 'stuck or off track'} — ${truncate(reason, 160)}`);
    const note = (text: string) => task.state.messages.push({ role: 'user', content: `[Clara progress check] ${text}` });
    if (verdict === 'continue') {
      checks.nextAt = n + every;
      const advice = String(v?.advice ?? '').trim();
      if (advice) note(`You're on track. ${truncate(advice, 400)}`);
    } else if (verdict === 'finish') {
      task.state.wrapUp = { verdict, reason, at: n, grace: FINISH_GRACE };
      note(
        `You have what the user asked for (${reason}). Wrap up now: take at most one or two more steps, only if something essential is missing, then ${fg ? 'give the user the result' : 'call task_complete with the result'}.`,
      );
    } else if (checks.strikes === 0 && signals.length === 0) {
      // First sign of trouble with nothing mechanical behind it: one chance to change course.
      checks.strikes = 1;
      checks.nextAt = n + 5;
      note(`This looks stuck or off track: ${reason}. Change approach now and stick to what the user asked. If the next few steps don't produce results, stop and report what you have.`);
    } else {
      checks.strikes++;
      task.state.wrapUp = { verdict, reason, at: n, grace: 0 };
    }
    saveTask(task, { silent: true });
  }

  /**
   * The last turn of a task a progress check (or the step ceiling) ended: no tools, just the results so far and what
   * blocked it, said in chat (or posted from the background task).
   */
  private async closingReport(task: TaskRecord, w: NonNullable<TaskRecord['state']['wrapUp']>, signal: AbortSignal, ceiling = false) {
    const instruction =
      w.verdict === 'finish'
        ? `[Clara] Time to report. Do not call any tools. Give the user the result of their request now: what you found (the numbers, names and links that matter), and anything still pending.`
        : `[Clara] Stop here: ${ceiling ? w.reason : `a progress check found that ${w.reason}`}. Do not call any tools. Tell the user briefly what you got done (with the numbers, names and links that matter), what stopped you, and what they could do next. They can say "keep going" to have you try again.`;
    const fallback =
      w.verdict === 'finish'
        ? "I've got what I could; ask me for the details and I'll pull them together."
        : `I stopped because ${w.reason}. Say "keep going" and I'll pick up from here.`;
    const text = await this.finalReply(task, instruction, fallback, signal);
    const summary = truncate(text, 400);
    if (w.verdict === 'finish') this.finish(task, 'done', summary);
    else this.finish(task, 'failed', ceiling ? `Stopped after ${task.state.iterations} steps: ${summary}` : `Stopped: ${truncate(w.reason, 200)}`);
  }

  /** One last model turn with no tools: streamed into the chat, or posted as the background task's message. */
  private async finalReply(task: TaskRecord, instruction: string, fallback: string, signal: AbortSignal): Promise<string> {
    const source = task.replyChannel === 'telegram' ? 'telegram' : 'app';
    const live = task.foreground ? new StreamingMessage(task.profileIds, null, source, task.chatId) : null;
    let text = '';
    try {
      const context = await dynamicContext(task, task.goal);
      const r = await llm.chat({
        system: systemPrompt(task),
        systemDynamic: context.text,
        messages: [...withReference(context.reference, task.state.messages), { role: 'user', content: instruction }],
        // Listed (the conversation has tool calls in it) but not run: whatever it asks for is ignored.
        tools: specs(toolsFor(task)),
        signal,
        onText: live ? (d) => live.delta(d) : undefined,
      });
      text = r.text.trim();
    } catch (e) {
      live?.discard();
      if (isAbort(e) || signal.aborted) throw e;
      log.warn('closing reply failed', e);
    }
    if (live) {
      if (text) live.finish(text);
      else {
        live.discard();
        addMessage({ role: 'assistant', text: fallback, profileIds: task.profileIds, source, chatId: task.chatId });
      }
    } else if (task.origin !== 'heartbeat') this.postTaskMessage(task, text || fallback);
    return text || fallback;
  }

  private postTaskMessage(task: TaskRecord, text: string) {
    addMessage({
      role: 'assistant',
      text,
      profileIds: task.profileIds,
      taskId: task.id,
      source: task.replyChannel === 'telegram' ? 'telegram' : 'task',
      chatId: task.chatId,
    });
  }

  private async processPending(task: TaskRecord, signal: AbortSignal): Promise<StepOutcome> {
    const p = task.state.pending!;
    while (p.index < p.calls.length) {
      if (signal.aborted) throw new AbortError();
      if (this.globalPaused) throw new PausedError();
      const call = p.calls[p.index]!;
      if (task.state.inFlight === call.id) {
        // An approved action was running when Clara stopped or the task was paused: it may already have happened.
        task.state.inFlight = undefined;
        task.state.messages.push({
          role: 'tool',
          toolCallId: call.id,
          name: call.name,
          content: 'This approved action was interrupted while it was running, so it may or may not have gone through. Check whether it happened before doing anything else; do not simply run it again.',
          isError: true,
        });
        addStep(task.id, 'info', `Interrupted while running: ${call.name}`);
        p.index++;
        saveTask(task, { silent: true });
        continue;
      }
      const r = await this.executeCall(task, call, signal);
      if (r === 'suspend' || r === 'complete') return r;
      p.index++;
      saveTask(task, { silent: true });
    }
    task.state.pending = null;
    saveTask(task, { silent: true });
    return 'done';
  }

  /** Remaining calls after a sleep/complete still need a tool_result each. */
  private skipRemaining(task: TaskRecord, reason: string) {
    const p = task.state.pending;
    if (!p) return;
    for (let i = p.index + 1; i < p.calls.length; i++) {
      const c = p.calls[i]!;
      task.state.messages.push({ role: 'tool', toolCallId: c.id, name: c.name, content: `Skipped: ${reason}` });
    }
    task.state.pending = null;
  }

  private ctxFor(task: TaskRecord, activityId: string, signal: AbortSignal, profile: string): ToolContext {
    return {
      task,
      profiles: task.profileIds,
      profile,
      signal,
      activityId,
      chatMode: chats.mode(task.chatId),
      step: (text, kind = 'tool', detail) => addStep(task.id, kind, text, detail),
      progress: (summary) => updateActivity(activityId, { summary }),
      setBrowserSession: (id) => {
        task.browserSessionId = id;
        saveTask(task);
        updateActivity(activityId, { browserSessionId: id });
      },
    };
  }

  private profileFor(task: TaskRecord, args: Args): string {
    const p = typeof args.profile === 'string' ? args.profile : null;
    if (p && task.profileIds.includes(p)) return p;
    return task.profileIds[0] ?? getSettings().defaultProfileId;
  }

  private inChat(tool: ToolDef, task: TaskRecord) {
    if (tool.inChat === 'foreground') return task.foreground;
    if (tool.inChat === undefined) return task.foreground;
    return tool.inChat;
  }

  private async executeCall(task: TaskRecord, call: ToolCall, signal: AbortSignal): Promise<StepOutcome> {
    const tool = getTool(call.name);
    const allowed = tool && toolsFor(task).some((t) => t.name === tool.name);
    if (!tool || !allowed) {
      task.state.messages.push({ role: 'tool', toolCallId: call.id, name: call.name, content: `Unknown or unavailable tool "${call.name}".`, isError: true });
      return 'done';
    }
    const args = (call.args ?? {}) as Args;
    if (typeof args.profile === 'string' && !task.profileIds.includes(args.profile)) {
      task.state.messages.push({
        role: 'tool',
        toolCallId: call.id,
        name: call.name,
        content: `Profile "${args.profile}" is outside this task's scope (${task.profileIds.join(', ')}). Profile isolation forbids it.`,
        isError: true,
      });
      return 'done';
    }
    const profile = this.profileFor(task, args);
    let title = call.name;
    try {
      title = tool.title(args);
    } catch {
      /* keep name */
    }
    const act = startActivity({
      taskId: task.id,
      tool: tool.name,
      title,
      input: args,
      profileId: profile,
      tier: 1,
      inChat: this.inChat(tool, task),
      browserSessionId: tool.group === 'browser' ? task.browserSessionId : null,
    });
    const ctx = this.ctxFor(task, act.id, signal, profile);

    let decision;
    try {
      decision = await authorize(tool, args, ctx);
    } catch (e) {
      // A gate's error can quote a page, a file or a server reply: scrub saved secrets before the model sees it.
      const msg = redact(errMsg(e));
      updateActivity(act.id, { status: 'error', summary: truncate(msg, 120) });
      task.state.messages.push({ role: 'tool', toolCallId: call.id, name: call.name, content: msg, isError: true });
      return 'done';
    }

    // Stopped while the permission check was running (it can take a screenshot): don't post an approval card or run.
    if (signal.aborted) {
      updateActivity(act.id, { status: 'error', summary: 'Stopped' });
      throw new AbortError();
    }

    if (decision.kind === 'approval') {
      const { createApproval } = await import('../store/approvals.js');
      const g = decision.gate;
      const approval = createApproval({
        taskId: task.id,
        profileId: g.profileId ?? profile,
        tool: tool.name,
        kind: g.kind,
        title: g.title,
        summary: g.summary,
        reason: g.reason,
        payload: g.payload,
        editableFields: g.editable,
        toolCallId: call.id,
        // A gate may fix the exact arguments the user approves (e.g. the full text of a submission).
        args: g.args ?? args,
        activityId: act.id,
      });
      updateActivity(act.id, { status: 'waiting_approval', tier: 3, approvalId: approval.id, summary: 'Waiting for your approval' });
      task.state.waiting = { type: 'approval', approvalId: approval.id, callId: call.id };
      task.state.resolution = undefined;
      task.status = 'waiting_approval';
      saveTask(task);
      addStep(task.id, 'approval', `Waiting for approval: ${g.title}`, { approvalId: approval.id });
      hub.notice({ level: 'warning', title: 'Approval needed', body: g.title, taskId: task.id, profileId: profile });
      hub.emit('status.dirty');
      return 'suspend';
    }

    if (decision.kind === 'refused') {
      updateActivity(act.id, { status: 'error', tier: decision.tier, summary: 'Blocked: this chat is Read-only' });
      audit({ taskId: task.id, profileId: profile, tool: tool.name, tier: decision.tier, decision: 'blocked', ruleId: null, args, result: decision.reason });
      task.state.messages.push({ role: 'tool', toolCallId: call.id, name: call.name, content: decision.reason, isError: true });
      return 'done';
    }

    if (decision.kind === 'rule') {
      rules.touch(decision.rule.id);
      addStep(task.id, 'info', `Pre-approved by your rule “${decision.rule.name}”`);
      updateActivity(act.id, { tier: 2 });
    }
    if (decision.kind === 'mode') {
      addStep(task.id, 'info', `Auto-approved (this chat is set to Auto-approve): ${decision.gate.title}`);
      updateActivity(act.id, { tier: 2 });
    }
    if (decision.kind === 'plan') {
      addStep(task.id, 'info', `Covered by the plan you approved: ${decision.gate.title}`);
      updateActivity(act.id, { tier: 2 });
    }
    const runArgs = decision.kind === 'rule' || decision.kind === 'mode' || decision.kind === 'plan' ? (decision.gate.args ?? args) : args;
    const cleared =
      decision.kind === 'rule'
        ? `Pre-approved by the user's rule “${decision.rule.name}”, so no approval card was shown`
        : decision.kind === 'mode'
          ? 'Auto-approved without a card: the user set this chat to Auto-approve'
          : decision.kind === 'plan'
            ? 'Covered by the plan the user approved, so no separate card was shown'
            : null;
    return this.invoke(task, tool, call, runArgs, act.id, ctx, decision.tier, decision.kind === 'rule' ? decision.rule.id : null, decision.kind === 'auto' ? 'auto' : decision.kind, cleared);
  }

  private async invoke(
    task: TaskRecord,
    tool: ToolDef,
    call: ToolCall,
    args: Args,
    activityId: string,
    ctx: ToolContext,
    tier: 1 | 2 | 3,
    ruleId: string | null,
    decision: 'auto' | 'rule' | 'mode' | 'plan' | 'approved',
    /** How an action that needed the user's say-so was cleared, said before its result so the agent reports it truly. */
    cleared: string | null = null,
  ): Promise<StepOutcome> {
    let result: ToolResult;
    // The task's own tool list holds even for an approved or rule-approved call.
    if (!permittedFor(task, tool.name)) {
      updateActivity(activityId, { status: 'error', summary: 'Not available to this task' });
      task.state.messages.push({ role: 'tool', toolCallId: call.id, name: call.name, content: `Tool "${tool.name}" isn't available to this task.`, isError: true });
      return 'done';
    }
    updateActivity(activityId, { status: 'running', tier, summary: tier === 3 ? 'Approved — running' : null });
    // Saved before it runs (with the approval it consumed), so a restart can't run an approved action twice.
    const once = decision !== 'auto';
    if (once) {
      task.state.inFlight = call.id;
      saveTask(task, { silent: true });
    }
    try {
      result = await tool.run(args, ctx);
      if (once) task.state.inFlight = undefined;
    } catch (e) {
      if (once && !ctx.signal.aborted) task.state.inFlight = undefined;
      // Only a real stop (cancel, pause, kill switch) aborts the task. An error that merely says
      // "aborted" (Chrome's net::ERR_ABORTED, a cancelled fetch) is an ordinary tool error the agent can handle.
      if (ctx.signal.aborted) {
        updateActivity(activityId, { status: 'error', summary: 'Stopped' });
        throw e;
      }
      log.warn(`tool ${tool.name} threw`, e);
      const msg = toolError(e);
      result = { content: `Error: ${msg}`, isError: true, summary: truncate(msg.split('\n')[0]!, 100) };
    }
    audit({
      taskId: task.id,
      profileId: ctx.profile,
      tool: tool.name,
      tier,
      decision: result.isError ? 'error' : decision,
      ruleId,
      args,
      result: typeof result.content === 'string' ? result.content : result.content.map((p) => (p.type === 'text' ? p.text : '[image]')).join('\n'),
    });

    const c = result.control;
    if (c?.type === 'wait_human') {
      updateActivity(activityId, { status: 'waiting_human', summary: result.summary ?? 'Waiting for your reply' });
      task.state.waiting = { type: 'human', callId: call.id, question: c.question, messageId: c.messageId };
      task.state.resolution = undefined;
      task.status = 'waiting_human';
      saveTask(task);
      hub.emit('status.dirty');
      return 'suspend';
    }
    if (c?.type === 'wait_takeover') {
      updateActivity(activityId, { status: 'waiting_human', summary: result.summary ?? 'Waiting for you in the browser' });
      task.state.waiting = { type: 'takeover', callId: call.id, sessionId: c.sessionId };
      task.state.resolution = undefined;
      task.status = 'waiting_human';
      saveTask(task);
      addStep(task.id, 'browser', `Handed the browser to you: ${c.reason}`);
      hub.emit('status.dirty');
      return 'suspend';
    }

    task.state.messages.push({
      role: 'tool',
      toolCallId: call.id,
      name: tool.name,
      content: cleared ? withLine(redactContent(result.content), `(${cleared}.)`) : redactContent(result.content),
      isError: result.isError,
    });
    updateActivity(activityId, {
      status: result.isError ? 'error' : 'done',
      summary: result.summary ?? (result.isError ? 'Failed' : null),
      output: result.data ?? (typeof result.content === 'string' ? truncate(result.content, 4000) : '[content with images]'),
    });
    const act = getActivity(activityId);
    if (tool.group !== 'control' && tool.group !== 'memory') {
      addStep(task.id, tool.group === 'browser' ? 'browser' : result.isError ? 'error' : 'tool', `${act?.title ?? tool.name}${result.summary ? ` — ${result.summary}` : ''}`);
    }

    if (c?.type === 'sleep') {
      this.skipRemaining(task, 'task went to sleep');
      task.status = 'sleeping';
      task.wakeAt = c.wakeAt;
      saveTask(task);
      addStep(task.id, 'sleep', `Sleeping until ${new Date(c.wakeAt).toLocaleString()} — ${c.reason}`);
      this.scheduleWake();
      hub.emit('status.dirty');
      return 'suspend';
    }
    if (c?.type === 'complete') {
      this.skipRemaining(task, 'task completed');
      // Heartbeat tasks speak only through notify_user; everything else reports back in chat.
      if (!task.foreground && task.origin !== 'heartbeat') this.postTaskMessage(task, c.summary);
      this.finish(task, 'done', c.summary);
      return 'complete';
    }
    return 'done';
  }

  private async applyResolution(task: TaskRecord, signal: AbortSignal): Promise<StepOutcome> {
    const w = task.state.waiting!;
    const r = task.state.resolution!;
    const call = task.state.pending?.calls[task.state.pending.index];
    task.state.waiting = null;
    task.state.resolution = undefined;
    if (!call || call.id !== w.callId) {
      log.warn(`resolution for ${task.id} has no matching pending call`);
      saveTask(task, { silent: true });
      return 'done';
    }
    let outcome: StepOutcome = 'done';
    if (w.type === 'approval' && r.type === 'approval') {
      const approval = getApproval(w.approvalId);
      const tool = getTool(call.name);
      if (r.approved && tool && approval) {
        const profile = approval.profileId ?? this.profileFor(task, approval.args);
        const actId = approval.activityId ?? startActivity({ taskId: task.id, tool: tool.name, title: tool.title(approval.args) }).id;
        const ctx = this.ctxFor(task, actId, signal, profile);
        addStep(task.id, 'approval', `Approved: ${approval.title}`);
        // Said in the result: without it the agent can't tell an approved action from one that skipped the card,
        // and tells the user it never asked.
        const via = approval.decidedVia === 'telegram' ? ' on Telegram' : approval.decidedVia === 'app' ? ' in the app' : '';
        const edits = r.edited?.length ? `, after changing ${r.edited.join(', ')} (it ran with their version)` : '';
        const note = r.note ? `. Their note: “${truncate(r.note, 200)}”` : '';
        outcome = await this.invoke(task, tool, call, approval.args, actId, ctx, 3, null, 'approved', `You asked, and the user approved this${via}${edits}${note}`);
      } else if (r.approved) {
        // Approved, but the tool (a plugin, an MCP server) or the approval is gone: that's not the user saying no.
        task.state.messages.push({
          role: 'tool',
          toolCallId: call.id,
          name: call.name,
          content: `The user approved this, but it couldn't run: ${tool ? 'the approval record is missing' : `the tool "${call.name}" is no longer available`}. Tell the user it didn't happen.`,
          isError: true,
        });
        if (approval?.activityId) updateActivity(approval.activityId, { status: 'error', summary: "Approved, but couldn't run" });
        addStep(task.id, 'error', `Couldn't run approved action: ${approval?.title ?? call.name}`);
      } else {
        const note = r.note ? ` Their note: "${r.note}"` : '';
        task.state.messages.push({
          role: 'tool',
          toolCallId: call.id,
          name: call.name,
          content: `The user REJECTED this action. Do not retry it or work around it.${note}`,
          isError: true,
        });
        if (approval?.activityId) updateActivity(approval.activityId, { status: 'rejected', summary: r.note ? `Rejected — ${truncate(r.note, 80)}` : 'Rejected' });
        audit({ taskId: task.id, profileId: approval?.profileId ?? null, tool: call.name, tier: 3, decision: 'rejected', ruleId: null, args: approval?.args ?? {}, result: r.note ?? null });
        addStep(task.id, 'approval', `Rejected: ${approval?.title ?? call.name}`);
      }
    } else if ((w.type === 'human' || w.type === 'takeover') && (r.type === 'human' || r.type === 'takeover')) {
      task.state.messages.push({ role: 'tool', toolCallId: call.id, name: call.name, content: w.type === 'human' ? `The user replied: ${r.text}` : r.text });
      const acts = (await import('../store/messages.js')).activitiesForTasks([task.id]);
      const pending = [...acts].reverse().find((a) => a.status === 'waiting_human');
      if (pending) updateActivity(pending.id, { status: 'done', summary: w.type === 'human' ? 'You replied' : 'You returned control' });
    }
    if (outcome !== 'done') return outcome;
    if (task.state.pending) task.state.pending.index++;
    saveTask(task, { silent: true });
    return 'done';
  }

  /** Summarize older turns when the context grows too large. */
  private async compact(task: TaskRecord, signal: AbortSignal) {
    trimImages(task.state.messages);
    trimStalePages(task.state.messages);
    const msgs = task.state.messages;
    // The model's saved reasoning (providerState) is opaque and doesn't count toward the size of the conversation,
    // and an image counts as what it costs the model, not as its base64 (one screenshot would otherwise trigger a
    // summary on every turn).
    const size = JSON.stringify(msgs, (k, v) => (k === 'providerState' ? undefined : k === 'data' && typeof v === 'string' && v.length > 2000 ? 'x'.repeat(2000) : v)).length;
    if (size < COMPACT_AT_CHARS || msgs.length < 16) return;
    let split = -1;
    for (let i = msgs.length - 12; i > 1; i--) {
      if (msgs[i]!.role === 'assistant') {
        split = i;
        break;
      }
    }
    if (split <= 1) return;
    const older = msgs.slice(1, split);
    const transcript = older
      .map((m) => {
        if (m.role === 'assistant') return `ASSISTANT: ${m.content}${m.toolCalls?.length ? ` [called ${m.toolCalls.map((t) => t.name).join(', ')}]` : ''}`;
        const text = typeof m.content === 'string' ? m.content : m.content.map((p) => (p.type === 'text' ? p.text : '[image]')).join(' ');
        return `${m.role === 'tool' ? `TOOL ${m.name}` : 'USER'}: ${text}`;
      })
      .join('\n')
      .slice(-60_000);
    let summary = '';
    try {
      summary = await llm.text(
        'Summarize this agent work log so the agent can continue the task. Keep every concrete fact it will need: ids, URLs, order/ticket numbers, names, dates, what was already tried, what was decided, current state. Be dense.',
        transcript,
        { signal, maxTokens: 1500 },
      );
    } catch (e) {
      if (signal.aborted) throw e;
      summary = transcript.slice(-6000);
    }
    task.state.messages = [msgs[0]!, { role: 'user', content: `[Summary of earlier progress]\n${summary}` }, ...msgs.slice(split)];
    addStep(task.id, 'info', 'Compressed earlier context');
  }
}

/** "Cancelled by you" → "cancelled by you" (leaves an acronym like "API …" alone). */
const lowerFirst = (s: string) => (/^[A-Z][a-z]/.test(s) ? s.charAt(0).toLowerCase() + s.slice(1) : s);

const textOf = (c: string | Part[]) => (typeof c === 'string' ? c : c.map((p) => (p.type === 'text' ? p.text : '[image]')).join(' '));

/** What the user asked this task to do. */
function requestOf(task: TaskRecord): string {
  return task.goal || textOf(task.state.messages.find((m) => m.role === 'user')?.content ?? '');
}

/**
 * The task's recent work as short lines for a progress check: what the agent said, each tool call and the start of
 * what it returned. Only this request's work (not the chat history before it), newest kept when it's long.
 */
export function workLog(msgs: LlmMessage[], goal = '', maxChars = 7000): string {
  let start = 0;
  if (goal) {
    for (let i = msgs.length - 1; i >= 0; i--) {
      const m = msgs[i]!;
      if (m.role === 'user' && textOf(m.content) === goal) {
        start = i + 1;
        break;
      }
    }
  }
  const results = new Map<string, { text: string; err: boolean }>();
  for (const m of msgs) if (m.role === 'tool') results.set(m.toolCallId, { text: textOf(m.content), err: !!m.isError });
  const lines: string[] = [];
  const flat = (s: string, n: number) => truncate(s.replace(/\s+/g, ' ').trim(), n);
  for (const m of msgs.slice(start)) {
    if (m.role === 'user') {
      const t = textOf(m.content);
      if (t.startsWith('[Summary of earlier progress]')) lines.push(`(earlier work) ${flat(t, 1500)}`);
      else if (t.startsWith('[Clara') || t.startsWith('[Bearo')) lines.push(`(note to the agent) ${flat(t, 240)}`);
      continue;
    }
    if (m.role !== 'assistant') continue;
    if (m.content.trim()) lines.push(`Agent: ${flat(m.content, 240)}`);
    for (const c of m.toolCalls ?? []) {
      lines.push(`→ ${c.name} ${flat(JSON.stringify(c.args ?? {}), 160)}`);
      const r = results.get(c.id);
      if (r) lines.push(`   ${r.err ? 'ERROR: ' : ''}${flat(r.text, 220)}`);
    }
  }
  const out: string[] = [];
  let size = 0;
  for (let i = lines.length - 1; i >= 0 && size < maxChars; i--) {
    out.unshift(lines[i]!);
    size += lines[i]!.length + 1;
  }
  return out.join('\n') || '(no steps yet)';
}

/**
 * Mechanical signs a task is stuck: the same call coming back with the same result again and again, or a run of
 * failures. (The same call with a different result, like "Next page" or a fresh snapshot after a click, is progress.)
 */
export function stuckSignals(msgs: LlmMessage[]): string[] {
  const results = new Map<string, { text: string; err: boolean }>();
  for (const m of msgs) if (m.role === 'tool') results.set(m.toolCallId, { text: textOf(m.content), err: !!m.isError });
  const calls: Array<{ key: string; name: string; err: boolean }> = [];
  for (const m of msgs) {
    if (m.role !== 'assistant') continue;
    for (const c of m.toolCalls ?? []) {
      const r = results.get(c.id);
      if (!r) continue;
      calls.push({ key: `${c.name}\u0000${JSON.stringify(c.args ?? {})}\u0000${r.text.slice(0, 400)}`, name: c.name, err: r.err });
    }
  }
  const out: string[] = [];
  const recent = calls.slice(-12);
  const counts = new Map<string, { n: number; name: string }>();
  for (const c of recent) counts.set(c.key, { n: (counts.get(c.key)?.n ?? 0) + 1, name: c.name });
  const top = [...counts.values()].sort((a, b) => b.n - a.n)[0];
  if (top && top.n >= 3) out.push(`the same ${top.name} call got the same result ${top.n} times in the last ${recent.length} steps`);
  const tail = calls.slice(-5);
  if (tail.length === 5 && tail.every((c) => c.err)) out.push('the last 5 tool calls all failed');
  return out;
}

const ELEMENTS_HEAD = '\n\nInteractive elements (use the [ref] number):\n';
const TEXT_HEAD = '\n\nVisible text:\n';
const STALE_NOTE = '\n\n(Element list dropped to save space: use the [ref] numbers from the latest read of this page.)';

/**
 * Every browser step returns the whole page: its numbered elements and its text. Once a newer page has been read,
 * an older page's element list is dead weight (the numbers are reassigned on every read) and its text is mostly
 * repeated, so all but the latest page keep their address, title and the start of their text. On a long form or
 * a run of sites this is most of what the model would otherwise re-read on every step.
 */
export function trimStalePages(msgs: LlmMessage[], keepText = 2500) {
  let latest = true;
  for (let i = msgs.length - 1; i >= 0; i--) {
    const m = msgs[i]!;
    if (m.role !== 'tool' || typeof m.content !== 'string') continue;
    const at = m.content.indexOf(ELEMENTS_HEAD);
    if (at < 0) continue;
    if (latest) {
      latest = false;
      continue;
    }
    const textAt = m.content.indexOf(TEXT_HEAD, at);
    const text = textAt >= 0 ? m.content.slice(textAt + TEXT_HEAD.length) : '';
    msgs[i] = { ...m, content: `${m.content.slice(0, at)}${STALE_NOTE}${text ? `${TEXT_HEAD}${truncate(text, keepText)}` : ''}` };
  }
}

/** Keep only the last few screenshots in a task's conversation: older ones are stale, and they fill memory and storage. */
function trimImages(msgs: LlmMessage[], keep = 2) {
  let seen = 0;
  for (let i = msgs.length - 1; i >= 0; i--) {
    const m = msgs[i]!;
    if (typeof m.content === 'string' || !m.content.some((p) => p.type === 'image')) continue;
    if (m.role === 'assistant') continue;
    const content = m.content.map((p) => (p.type === 'image' && ++seen > keep ? { type: 'text' as const, text: '[earlier screenshot removed]' } : p));
    msgs[i] = { ...m, content } as LlmMessage;
  }
}

/** A tool result with a line put before it. */
function withLine(c: string | Part[], line: string): string | Part[] {
  return typeof c === 'string' ? `${line}\n\n${c}` : [{ type: 'text', text: line }, ...c];
}

function redactContent(c: string | Part[]): string | Part[] {
  if (typeof c === 'string') return redact(c);
  return c.map((p) => (p.type === 'text' ? { ...p, text: redact(p.text) } : p));
}

function applyEdits(tool: ToolDef | undefined, args: Args, payload: Record<string, unknown>, editable: string[]): Args {
  if (tool?.applyEdits) return tool.applyEdits(args, payload);
  const next = { ...args };
  for (const k of editable) if (k in payload) next[k] = payload[k];
  return next;
}

export const runner = new Runner();
