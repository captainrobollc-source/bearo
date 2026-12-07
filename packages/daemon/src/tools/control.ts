import { profileName } from '../core/config.js';
import { hub } from '../core/hub.js';
import { now, truncate } from '../core/util.js';
import { runner } from '../agent/runner.js';
import { register, S, ok, fail, type ToolDef } from '../agent/tools.js';
import { addMessage } from '../store/messages.js';
import { createTask, getTask, liveTasks, listTasks } from '../store/tasks.js';

function parseWhen(args: { minutes?: number; until?: string }): number | null {
  if (typeof args.minutes === 'number' && args.minutes > 0) return now() + Math.min(args.minutes, 60 * 24 * 60) * 60_000;
  if (args.until) {
    const t = Date.parse(args.until);
    if (!Number.isNaN(t) && t > now()) return t;
  }
  return null;
}

const spawnTask: ToolDef = {
  name: 'spawn_task',
  group: 'control',
  scope: 'foreground',
  inChat: true,
  tier: 1,
  description:
    'Start a background task that runs autonomously (multi-step work, support chats, monitoring, anything slow or later). Give it a complete, self-contained goal — the task cannot see this chat.',
  parameters: S.obj(
    {
      title: S.str('Short title, e.g. "Get refund status from Acme support"'),
      goal: S.str('Full instructions: what to do, relevant facts, constraints, and what "done" looks like.'),
      profile: S.str('Profile id this task belongs to (must be in scope).'),
      also_profiles: S.arr({ type: 'string' }, 'Extra profile ids — ONLY if the user explicitly referenced them together in this request.'),
      start_in_minutes: S.num('Optional delay before starting (self-scheduling).'),
    },
    ['title', 'goal'],
  ),
  title: (a) => `Started background task`,
  async run(a, ctx) {
    const profile = a.profile && ctx.profiles.includes(a.profile) ? a.profile : ctx.profile;
    const extra = ((a.also_profiles as string[] | undefined) ?? []).filter((p) => ctx.profiles.includes(p) && p !== profile);
    const delay = typeof a.start_in_minutes === 'number' && a.start_in_minutes > 0 ? a.start_in_minutes : 0;
    const t = createTask({
      title: a.title,
      goal: a.goal,
      profileIds: [profile, ...extra],
      origin: ctx.task.origin === 'telegram' ? 'telegram' : 'chat',
      replyChannel: ctx.task.replyChannel,
      parentTaskId: ctx.task.id,
      chatId: ctx.task.chatId,
      status: delay ? 'sleeping' : 'queued',
      wakeAt: delay ? now() + delay * 60_000 : null,
      state: { messages: [{ role: 'user', content: `Task: ${a.title}\n\n${a.goal}` }] },
    });
    if (delay) runner.scheduleWake();
    else runner.enqueue(t.id);
    return ok(
      `Started background task ${t.id} ("${t.title}") in profile ${profileName(profile)}${delay ? `, starting in ${delay} min` : ''}.`,
      truncate(a.title, 60),
      { taskId: t.id },
    );
  },
};

const replyToTask: ToolDef = {
  name: 'reply_to_task',
  group: 'control',
  scope: 'foreground',
  tier: 1,
  description: "Deliver the user's answer to a background task that is waiting for their reply (status waiting_human).",
  parameters: S.obj({ task_id: S.str('The waiting task id'), answer: S.str("The user's answer, verbatim or faithfully paraphrased") }, ['task_id', 'answer']),
  title: () => 'Passed your answer to a task',
  async run(a, ctx) {
    const t = getTask(a.task_id);
    if (!t || !t.profileIds.every((p) => ctx.profiles.includes(p))) return fail('No such task in scope.');
    if (!runner.replyToTask(a.task_id, a.answer)) return fail('That task is not waiting for an answer.');
    return ok(`Delivered to "${t.title}". It will continue now.`, truncate(t.title, 60));
  },
};

const listTasksTool: ToolDef = {
  name: 'list_tasks',
  group: 'control',
  tier: 1,
  inChat: false,
  description: 'List live and recent background tasks in scope (ids, status, progress, wake times).',
  parameters: S.obj({ include_finished: S.bool('Also include recently finished tasks') }),
  title: () => 'Checked tasks',
  async run(a, ctx) {
    const rows = (a.include_finished ? listTasks({ limit: 40 }) : liveTasks())
      .filter((t) => !t.foreground && t.profileIds.every((p) => ctx.profiles.includes(p)))
      .map((t) => ({
        id: t.id,
        title: t.title,
        status: t.status,
        profiles: t.profileIds,
        progress: t.progress,
        wakeAt: t.wakeAt ? new Date(t.wakeAt).toISOString() : null,
        waitingFor: t.state.waiting?.type === 'human' ? t.state.waiting.question : t.state.waiting?.type ?? null,
        summary: t.summary,
      }));
    return ok(JSON.stringify(rows, null, 1), `${rows.length} task${rows.length === 1 ? '' : 's'}`, rows);
  },
};

const cancelTask: ToolDef = {
  name: 'cancel_task',
  group: 'control',
  tier: 1,
  description: 'Cancel a background task (when the user asks to stop it, or it became pointless).',
  parameters: S.obj({ task_id: S.str('Task id'), reason: S.str('Why') }, ['task_id']),
  title: () => 'Cancelled a task',
  async run(a, ctx) {
    const t = getTask(a.task_id);
    if (!t || !t.profileIds.every((p) => ctx.profiles.includes(p))) return fail('No such task in scope.');
    // Cancelled from the chat that started it: this reply says so. From anywhere else, that chat is told.
    runner.cancel(t.id, a.reason || 'Cancelled', { quiet: ctx.task.foreground && ctx.task.chatId === t.chatId });
    return ok(`Cancelled "${t.title}".`, truncate(t.title, 60));
  },
};

const taskSleep: ToolDef = {
  name: 'task_sleep',
  group: 'control',
  scope: 'background',
  tier: 1,
  inChat: false,
  description:
    'Pause this task and wake up later (self-scheduling). Use for follow-ups ("check again tomorrow 9am"), waiting on replies, or before a deadline. Provide minutes or an ISO time.',
  parameters: S.obj(
    { minutes: S.num('Minutes from now'), until: S.str('ISO 8601 time to wake at'), reason: S.str('What you are waiting for') },
    ['reason'],
  ),
  title: (a) => `Sleeping — ${truncate(a.reason ?? '', 50)}`,
  async run(a) {
    const at = parseWhen(a);
    if (!at) return fail('Provide minutes > 0 or a future ISO time.');
    return {
      content: `Sleeping until ${new Date(at).toLocaleString()}.`,
      summary: `until ${new Date(at).toLocaleString(undefined, { weekday: 'short', hour: 'numeric', minute: '2-digit' })}`,
      control: { type: 'sleep', wakeAt: at, reason: a.reason },
    };
  },
};

const taskComplete: ToolDef = {
  name: 'task_complete',
  group: 'control',
  scope: 'background',
  tier: 1,
  inChat: false,
  description: 'Finish this background task with a brief user-facing summary, 1–3 sentences (posted to the chat).',
  parameters: S.obj({ summary: S.str('What happened, outcomes, and anything the user needs to do. Markdown ok.') }, ['summary']),
  title: () => 'Finished task',
  async run(a) {
    return { content: 'Task complete.', summary: 'Done', control: { type: 'complete', summary: a.summary } };
  },
};

const askUser: ToolDef = {
  name: 'ask_user',
  group: 'control',
  scope: 'background',
  tier: 1,
  inChat: true,
  description: 'Ask the user a question and pause until they answer (posted to chat and, if urgent or from Telegram, to the phone).',
  parameters: S.obj({ question: S.str('Clear, answerable question with the context they need'), urgent: S.bool('Push to phone even outside Telegram threads') }, [
    'question',
  ]),
  title: () => 'Asked you a question',
  async run(a, ctx) {
    const msg = addMessage({
      role: 'assistant',
      text: a.question,
      profileIds: ctx.task.profileIds,
      taskId: ctx.task.id,
      source: ctx.task.replyChannel === 'telegram' ? 'telegram' : 'task',
      chatId: ctx.task.chatId,
    });
    if (a.urgent) hub.notice({ level: 'urgent', title: `${ctx.task.title}: needs your answer`, body: truncate(a.question, 300), taskId: ctx.task.id });
    return {
      content: 'Question posted; waiting for the user.',
      summary: 'Waiting for your reply',
      control: { type: 'wait_human', question: a.question, messageId: msg.id },
    };
  },
};

const notifyUser: ToolDef = {
  name: 'notify_user',
  group: 'control',
  tier: 1,
  inChat: false,
  description:
    'Proactively tell the user something (urgent email, deadline, conflict, finished step). Posts to chat; urgent ones also push to Telegram, where it is read on a phone. Keep it to 2–4 short lines and actionable.',
  parameters: S.obj(
    {
      title: S.str('One-line headline'),
      message: S.str('Short body (Markdown)'),
      urgency: S.enum(['info', 'urgent'], 'urgent = push to phone now'),
    },
    ['title', 'message'],
  ),
  title: (a) => `Notified you: ${truncate(a.title ?? '', 50)}`,
  async run(a, ctx) {
    addMessage({
      role: 'assistant',
      text: `**${a.title}**\n\n${a.message}`,
      profileIds: ctx.task.profileIds,
      taskId: ctx.task.foreground ? null : ctx.task.id,
      source: ctx.task.origin === 'heartbeat' ? 'heartbeat' : ctx.task.replyChannel === 'telegram' ? 'telegram' : 'task',
      chatId: ctx.task.chatId,
    });
    hub.notice({
      level: a.urgency === 'urgent' ? 'urgent' : 'info',
      title: a.title,
      body: truncate(a.message, 400),
      taskId: ctx.task.id,
      profileId: ctx.profile,
    });
    return ok('Notified.', truncate(a.title, 60));
  },
};

const proposeRule: ToolDef = {
  name: 'propose_standing_rule',
  group: 'control',
  tier: 1,
  inChat: false,
  description:
    'After the user corrects you or states a lasting preference, propose saving it as a Standing Feedback Rule. Shows a one-click "Save as standing rule" chip; nothing is saved until they click.',
  parameters: S.obj(
    {
      title: S.str('Short rule name'),
      rule: S.str('The rule, phrased as an instruction to yourself, e.g. "Always sign School emails as Alex R."'),
      global: S.bool('True if it applies across all profiles'),
    },
    ['title', 'rule'],
  ),
  title: () => 'Suggested a standing rule',
  async run(a, ctx) {
    addMessage({
      role: 'assistant',
      text: `Want me to remember this permanently?\n\n> ${a.rule}`,
      profileIds: ctx.task.profileIds,
      taskId: ctx.task.foreground ? null : ctx.task.id,
      source: 'app',
      chatId: ctx.task.chatId,
      suggestedRule: { title: a.title, body: a.rule, profileId: a.global ? null : ctx.profile },
    });
    return ok('Suggestion shown to the user.');
  },
};

register(spawnTask, replyToTask, listTasksTool, cancelTask, taskSleep, taskComplete, askUser, notifyUser, proposeRule);
