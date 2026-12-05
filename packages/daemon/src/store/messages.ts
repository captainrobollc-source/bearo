import type { AttachmentRef, ChatMessage, MessageSource, SuggestedRule, Tier, ToolActivity, ToolStatus } from '@dot/shared';
import { db } from '../core/db.js';
import { hub } from '../core/hub.js';
import { redact, redactDeep } from '../core/vault.js';
import { json, now, parseJson, uid } from '../core/util.js';
import { chats, MAIN_CHAT } from './chats.js';

// ─── Chat messages ──────────────────────────────────────────────────────────

interface MessageRow {
  id: string;
  role: ChatMessage['role'];
  text: string;
  profile_ids: string;
  task_id: string | null;
  source: MessageSource;
  created_at: number;
  attachments: string;
  suggested_rule: string | null;
  chat_id: string | null;
}

const toMessage = (r: MessageRow): ChatMessage => ({
  id: r.id,
  role: r.role,
  text: r.text,
  profileIds: parseJson<string[]>(r.profile_ids, []),
  taskId: r.task_id,
  source: r.source,
  createdAt: r.created_at,
  attachments: parseJson<AttachmentRef[]>(r.attachments, []),
  streaming: false,
  suggestedRule: parseJson<SuggestedRule | null>(r.suggested_rule, null),
  chatId: r.chat_id ?? '',
});

const insertMsg = db.prepare(
  `INSERT INTO messages (id, role, text, profile_ids, task_id, source, created_at, attachments, suggested_rule, chat_id)
   VALUES (@id, @role, @text, @profile_ids, @task_id, @source, @created_at, @attachments, @suggested_rule, @chat_id)
   ON CONFLICT(id) DO UPDATE SET text = excluded.text, suggested_rule = excluded.suggested_rule`,
);

export function addMessage(m: {
  role: ChatMessage['role'];
  text: string;
  profileIds: string[];
  taskId?: string | null;
  source: MessageSource;
  attachments?: AttachmentRef[];
  suggestedRule?: SuggestedRule | null;
  id?: string;
  /** Omitted (or a deleted chat): the active chat. */
  chatId?: string | null;
}): ChatMessage {
  const msg: ChatMessage = {
    id: m.id ?? uid('msg'),
    role: m.role,
    // A saved password typed into chat is kept (and indexed) as [REDACTED], never in plain text.
    text: redact(m.text),
    profileIds: m.profileIds,
    taskId: m.taskId ?? null,
    source: m.source,
    createdAt: now(),
    attachments: m.attachments ?? [],
    streaming: false,
    suggestedRule: m.suggestedRule ?? null,
    chatId: chats.resolve(m.chatId),
  };
  saveMessage(msg);
  hub.send({ type: 'message', message: msg });
  hub.emit('chat.message', msg);
  return msg;
}

export function saveMessage(msg: ChatMessage) {
  insertMsg.run({
    id: msg.id,
    role: msg.role,
    text: msg.text,
    profile_ids: json(msg.profileIds),
    task_id: msg.taskId,
    source: msg.source,
    created_at: msg.createdAt,
    attachments: json(msg.attachments),
    suggested_rule: msg.suggestedRule ? json(msg.suggestedRule) : null,
    chat_id: msg.chatId,
  });
  if (!msg.streaming) chats.touch(msg.chatId, msg.createdAt);
  if (!msg.streaming) {
    db.prepare('DELETE FROM messages_fts WHERE id = ?').run(msg.id);
    db.prepare('INSERT INTO messages_fts (id, profile_ids, text) VALUES (?, ?, ?)').run(msg.id, json(msg.profileIds), msg.text);
  }
}

/** Streaming assistant message: create lazily on first delta, finalize at end. */
export class StreamingMessage {
  msg: ChatMessage | null = null;
  constructor(
    private profileIds: string[],
    private taskId: string | null,
    private source: MessageSource,
    private chatId: string | null = null,
  ) {}

  delta(text: string) {
    if (!this.msg) {
      this.msg = {
        id: uid('msg'),
        role: 'assistant',
        text: '',
        profileIds: this.profileIds,
        taskId: this.taskId,
        source: this.source,
        createdAt: now(),
        attachments: [],
        streaming: true,
        suggestedRule: null,
        chatId: chats.resolve(this.chatId),
      };
      hub.send({ type: 'message', message: { ...this.msg } });
    }
    this.msg.text += text;
    hub.send({ type: 'message.delta', id: this.msg.id, delta: redact(text) });
  }

  /** The reply was cut off (stopped, rewound or failed): take back what was shown. It was never saved. */
  discard() {
    if (!this.msg) return;
    hub.send({ type: 'message', message: { ...this.msg, text: '', streaming: false } });
    this.msg = null;
  }

  /** Persist; returns the final message (or null if nothing streamed). */
  finish(finalText?: string): ChatMessage | null {
    if (!this.msg && finalText?.trim()) this.delta(finalText);
    if (!this.msg) return null;
    if (finalText !== undefined) this.msg.text = finalText;
    this.msg.text = redact(this.msg.text.trim());
    this.msg.streaming = false;
    if (!this.msg.text) {
      // Nothing worth keeping (e.g. the model only called tools).
      db.prepare('DELETE FROM messages WHERE id = ?').run(this.msg.id);
      hub.send({ type: 'message', message: { ...this.msg, text: '' } });
      const m = this.msg;
      this.msg = null;
      return m.text ? m : null;
    }
    saveMessage(this.msg);
    hub.send({ type: 'message', message: { ...this.msg } });
    hub.emit('chat.message', this.msg);
    const m = this.msg;
    this.msg = null;
    return m;
  }
}

/** The latest messages of one chat, oldest first. */
export function recentMessages(chatId: string, limit = 150, before?: number): ChatMessage[] {
  const rows = (
    before
      ? db.prepare('SELECT * FROM messages WHERE chat_id = ? AND created_at < ? ORDER BY created_at DESC LIMIT ?').all(chatId, before, limit)
      : db.prepare('SELECT * FROM messages WHERE chat_id = ? ORDER BY created_at DESC LIMIT ?').all(chatId, limit)
  ) as MessageRow[];
  return rows.reverse().map(toMessage);
}

/**
 * Rewind: remove a chat's messages after `afterTs` (and `includeId`, the message being rewound to, if given).
 * Tool pills after the cut leave the chat but stay in Activity. Returns the removed message ids.
 */
export function removeMessagesAfter(chatId: string, afterTs: number, includeId: string | null): string[] {
  const ids = (db.prepare('SELECT id FROM messages WHERE chat_id = ? AND (created_at > ? OR id = ?)').all(chatId, afterTs, includeId ?? '') as Array<{ id: string }>).map((r) => r.id);
  const acts = db.prepare('SELECT * FROM activities WHERE chat_id = ? AND in_chat = 1 AND created_at > ?').all(chatId, afterTs) as ActivityRow[];
  db.transaction(() => {
    for (const id of ids) {
      db.prepare('DELETE FROM messages_fts WHERE id = ?').run(id);
      db.prepare('DELETE FROM messages WHERE id = ?').run(id);
    }
    db.prepare('UPDATE activities SET in_chat = 0 WHERE chat_id = ? AND in_chat = 1 AND created_at > ?').run(chatId, afterTs);
  })();
  for (const r of acts) hub.send({ type: 'activity', activity: { ...toActivity(r), inChat: false } });
  hub.send({ type: 'messages.removed', chatId, ids, after: afterTs });
  chats.settle(chatId);
  return ids;
}

export function getMessage(id: string): ChatMessage | null {
  const r = db.prepare('SELECT * FROM messages WHERE id = ?').get(id) as MessageRow | undefined;
  return r ? toMessage(r) : null;
}

export function searchMessages(q: string, limit = 10) {
  return db
    .prepare('SELECT id, profile_ids, snippet(messages_fts, 2, \'[\', \']\', \'…\', 12) AS snip, bm25(messages_fts) AS score FROM messages_fts WHERE messages_fts MATCH ? ORDER BY score LIMIT ?')
    .all(q, limit) as Array<{ id: string; profile_ids: string; snip: string; score: number }>;
}

// ─── Tool activities (pills) ────────────────────────────────────────────────

interface ActivityRow {
  id: string;
  task_id: string | null;
  tool: string;
  title: string;
  summary: string | null;
  status: ToolStatus;
  tier: Tier;
  profile_id: string | null;
  created_at: number;
  ended_at: number | null;
  input: string | null;
  output: string | null;
  browser_session_id: string | null;
  approval_id: string | null;
  in_chat: number;
  chat_id: string | null;
}

const toActivity = (r: ActivityRow): ToolActivity => ({
  id: r.id,
  taskId: r.task_id,
  tool: r.tool,
  title: r.title,
  summary: r.summary,
  status: r.status,
  tier: r.tier,
  profileId: r.profile_id,
  createdAt: r.created_at,
  endedAt: r.ended_at,
  input: parseJson(r.input, null),
  output: parseJson(r.output, null),
  browserSessionId: r.browser_session_id,
  approvalId: r.approval_id,
  inChat: !!r.in_chat,
  chatId: r.chat_id,
});

const upsertAct = db.prepare(
  `INSERT INTO activities (id, task_id, tool, title, summary, status, tier, profile_id, created_at, ended_at, input, output, browser_session_id, approval_id, in_chat, chat_id)
   VALUES (@id, @task_id, @tool, @title, @summary, @status, @tier, @profile_id, @created_at, @ended_at, @input, @output, @browser_session_id, @approval_id, @in_chat, @chat_id)
   ON CONFLICT(id) DO UPDATE SET title=excluded.title, summary=excluded.summary, status=excluded.status, tier=excluded.tier,
     ended_at=excluded.ended_at, input=excluded.input, output=excluded.output, browser_session_id=excluded.browser_session_id,
     approval_id=excluded.approval_id, in_chat=excluded.in_chat, chat_id=excluded.chat_id`,
);

function persistActivity(a: ToolActivity) {
  const safe = { ...a, input: redactDeep(a.input), output: redactDeep(a.output), summary: a.summary ? redact(a.summary) : null };
  upsertAct.run({
    id: safe.id,
    task_id: safe.taskId,
    tool: safe.tool,
    title: safe.title,
    summary: safe.summary,
    status: safe.status,
    tier: safe.tier,
    profile_id: safe.profileId,
    created_at: safe.createdAt,
    ended_at: safe.endedAt,
    input: json(safe.input),
    output: json(safe.output),
    browser_session_id: safe.browserSessionId,
    approval_id: safe.approvalId,
    in_chat: safe.inChat ? 1 : 0,
    chat_id: safe.chatId,
  });
  hub.send({ type: 'activity', activity: safe });
  return safe;
}

export function startActivity(a: Partial<ToolActivity> & Pick<ToolActivity, 'tool' | 'title'>): ToolActivity {
  // Shown in the chat its task reports to; a task with no chat (started outside one) shows in the active chat.
  let chatId = a.chatId ?? null;
  if (!chatId && a.taskId) chatId = (db.prepare('SELECT chat_id FROM tasks WHERE id = ?').get(a.taskId) as { chat_id: string | null } | undefined)?.chat_id ?? null;
  if (!chatId && a.inChat) chatId = MAIN_CHAT;
  return persistActivity({
    id: uid('act'),
    taskId: null,
    summary: null,
    status: 'running',
    tier: 1,
    profileId: null,
    createdAt: now(),
    endedAt: null,
    input: null,
    output: null,
    browserSessionId: null,
    approvalId: null,
    inChat: false,
    ...a,
    chatId,
  });
}

export function updateActivity(id: string, patch: Partial<ToolActivity>): ToolActivity | null {
  const cur = getActivity(id);
  if (!cur) return null;
  const next = { ...cur, ...patch };
  if (patch.status && !['running', 'waiting_approval', 'waiting_human'].includes(patch.status) && !next.endedAt) next.endedAt = now();
  return persistActivity(next);
}

export function getActivity(id: string): ToolActivity | null {
  const r = db.prepare('SELECT * FROM activities WHERE id = ?').get(id) as ActivityRow | undefined;
  return r ? toActivity(r) : null;
}

export function activitiesForChat(chatId: string, sinceTs: number): ToolActivity[] {
  return (db.prepare('SELECT * FROM activities WHERE in_chat = 1 AND chat_id = ? AND created_at >= ? ORDER BY created_at').all(chatId, sinceTs) as ActivityRow[]).map(toActivity);
}

export function activitiesBetween(chatId: string, from: number, to: number): ToolActivity[] {
  return (
    db.prepare('SELECT * FROM activities WHERE in_chat = 1 AND chat_id = ? AND created_at >= ? AND created_at < ? ORDER BY created_at').all(chatId, from, to) as ActivityRow[]
  ).map(toActivity);
}

export function activitiesForTasks(taskIds: string[]): ToolActivity[] {
  if (!taskIds.length) return [];
  const q = `SELECT * FROM activities WHERE task_id IN (${taskIds.map(() => '?').join(',')}) ORDER BY created_at`;
  return (db.prepare(q).all(...taskIds) as ActivityRow[]).map(toActivity);
}

/** On restart, anything still "running" was interrupted. */
export function closeOrphanActivities() {
  db.prepare("UPDATE activities SET status = 'error', summary = COALESCE(summary, 'Interrupted by restart'), ended_at = ? WHERE status = 'running'").run(now());
}
