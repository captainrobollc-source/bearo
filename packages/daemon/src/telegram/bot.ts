import type { ChatMessage, ConnectorStatus, Notice } from '@dot/shared';
import { config, env, getProfile, profileName } from '../core/config.js';
import { kvGet, kvSet } from '../core/db.js';
import { hub } from '../core/hub.js';
import { logger } from '../core/log.js';
import { getSettings } from '../core/settings.js';
import { redact, redactDeep } from '../core/vault.js';
import { errMsg, inQuietHours, sleep, truncate } from '../core/util.js';
import { freshStart, handleUserMessage } from '../agent/conductor.js';
import { MAIN_CHAT } from '../store/chats.js';
import { runner } from '../agent/runner.js';
import { ingestBuffer } from '../docs/ingest.js';
import { llm } from '../llm/router.js';
import { getApproval, pendingApprovals, saveApproval, type ApprovalRecord } from '../store/approvals.js';
import { getTask, liveTasks, type TaskRecord } from '../store/tasks.js';
import { recentMessages } from '../store/messages.js';
import { followOnPhone, notePhone, takeFollow } from '../store/phone.js';

const log = logger('telegram');
const API = () => `https://api.telegram.org/bot${env.telegramToken}`;

interface TgUser {
  id: number;
}
interface TgMessage {
  message_id: number;
  chat: { id: number; type: string };
  from?: TgUser;
  text?: string;
  caption?: string;
  photo?: Array<{ file_id: string; file_size?: number; width: number; height: number }>;
  document?: { file_id: string; file_name?: string; mime_type?: string; file_size?: number };
  voice?: { file_id: string; mime_type?: string };
  audio?: { file_id: string; mime_type?: string; file_name?: string };
  reply_to_message?: { message_id: number; text?: string; caption?: string };
}

/** An error Telegram itself answered with (code, and how long to wait when it says "too many requests"). */
class TelegramError extends Error {
  constructor(
    method: string,
    description: string,
    readonly code: number,
    readonly retryAfter?: number,
  ) {
    super(`Telegram ${method}: ${description}`);
  }
}

/**
 * How long to wait before trying a call again, or null when trying again can't help (or could send twice): the
 * connection failed before an answer came (a network blip), Telegram is overloaded, or it asked to slow down.
 * A timeout isn't retried: the message may have gone through.
 */
function retryDelay(e: unknown, attempt: number): number | null {
  if (e instanceof TelegramError) {
    if (e.code === 429) return Math.min(30, e.retryAfter ?? 3) * 1000;
    return e.code >= 500 ? 1500 * attempt : null;
  }
  return isNetworkError(e) ? 1500 * attempt : null;
}

/** The request never got an answer because the connection failed ("fetch failed", reset, DNS). */
function isNetworkError(e: unknown): boolean {
  if (!(e instanceof Error) || e instanceof TelegramError || e.name === 'TimeoutError' || e.name === 'AbortError') return false;
  const cause = (e as { cause?: { code?: string } }).cause;
  return /fetch failed|network|socket|ECONN|ENOTFOUND|EAI_AGAIN|ETIMEDOUT|EPIPE|UND_ERR/i.test(`${e.message} ${cause?.code ?? ''}`);
}

/** Telegram couldn't read our HTML (a tag cut in half, say): the same text as plain text will go through. */
const isParseError = (e: unknown) => e instanceof TelegramError && e.code === 400 && /parse|entit|tag/i.test(e.message);

/** Messages that couldn't be sent because Telegram was unreachable: sent when it answers again, if still recent. */
const OUTBOX_MAX = 30;
const OUTBOX_KEEP_MS = 6 * 60 * 60_000;
/** Swipe-replies to Bearo's messages are routed by message id; kept across restarts. */
const QUESTIONS_KEY = 'telegram.questions';
const QUESTIONS_MAX = 300;
interface TgUpdate {
  update_id: number;
  message?: TgMessage;
  callback_query?: { id: string; from: TgUser; message?: TgMessage; data?: string };
}

/** "Cancelled by you" -> "cancelled by you" (an acronym like "API ..." stays). */
const lowerFirst = (s: string) => (/^[A-Z][a-z]/.test(s) ? s.charAt(0).toLowerCase() + s.slice(1) : s);

const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

/** Telegram caps a message at 4,096 characters; keep a margin. */
const TG_MESSAGE_MAX = 4000;
/** Longest submission text shown in full in an approval message (the rest of the card needs room too). */
const TG_SUBMISSION_MAX = 3000;
/** How much of a task's reply is sent after a decision made on the phone; the rest is in the app. */
const FOLLOW_TEXT_MAX = 1500;
/** How much of an email an approval card shows; the full text is in the app. */
const TG_EMAIL_PREVIEW = 900;

/** Minimal Markdown → Telegram HTML. */
function toHtml(md: string): string {
  const blocks: string[] = [];
  let s = md.replace(/```[a-z]*\n?([\s\S]*?)```/g, (_, code: string) => {
    blocks.push(`<pre>${esc(code.trim())}</pre>`);
    return `\u0000${blocks.length - 1}\u0000`;
  });
  s = esc(s)
    .replace(/`([^`\n]+)`/g, '<code>$1</code>')
    .replace(/\*\*([^*\n]+)\*\*/g, '<b>$1</b>')
    .replace(/(^|[^*])\*([^*\n]+)\*(?!\*)/g, '$1<i>$2</i>')
    .replace(/\[([^\]]+)\]\((https?:[^)\s]+)\)/g, '<a href="$2">$1</a>')
    .replace(/^#{1,6}\s+(.+)$/gm, '<b>$1</b>')
    .replace(/^&gt;\s?(.*)$/gm, '<blockquote>$1</blockquote>');
  return s.replace(/\u0000(\d+)\u0000/g, (_, i: string) => blocks[Number(i)]!);
}

/** Which profile a message is about ("Personal", "Personal + Business"); '' when it isn't about one. */
export function profileLabel(ids: Array<string | null | undefined>): string {
  return [...new Set(ids.filter((x): x is string => !!x))].map((id) => profileName(id)).join(' + ');
}

/**
 * A reply in Markdown with its profile in front: on the first line, or on a line of its own when the reply starts
 * with a heading, list, quote, table or code block (a prefix would break those).
 */
export function withProfile(label: string, md: string): string {
  if (!label) return md;
  const tag = `**[${label}]**`;
  return /^\s*(#|```|>|[-*•] |\d+[.)] |\|)/.test(md) ? `${tag}\n${md}` : `${tag} ${md}`;
}

/** A title that already says its profile ("… · Business", "Take over the browser (Personal)"), not just the word. */
function namesProfile(title: string, label: string): boolean {
  return !!label && [`· ${label}`, `(${label})`, `[${label}]`, `${label}:`].some((f) => title.includes(f));
}

function split(text: string, max = 3800): string[] {
  const out: string[] = [];
  let cur = '';
  for (const para of text.split(/\n\n/)) {
    if ((cur + '\n\n' + para).length > max && cur) {
      out.push(cur);
      cur = para;
    } else cur = cur ? `${cur}\n\n${para}` : para;
    while (cur.length > max) {
      out.push(cur.slice(0, max));
      cur = cur.slice(max);
    }
  }
  if (cur) out.push(cur);
  return out;
}

class TelegramBridge {
  private running = false;
  private subscribed = false;
  /** Bumped on every (re)start so a superseded poll loop exits. */
  private generation = 0;
  private connected = false;
  private botUsername: string | null = null;
  private lastError: string | null = null;
  /** Telegram message id → (task id waiting on a reply). Saved, so a swipe-reply still lands after a restart. */
  private questionMap = new Map<number, string>(kvGet<Array<[number, string]>>(QUESTIONS_KEY, []));
  /** Chunks not delivered because Telegram was unreachable, with the task a reply to them goes to. */
  private outbox: Array<{ at: number; chunk: string; html: boolean; extra: Record<string, unknown>; taskId?: string }> = [];
  /** Approval cards that never reached the phone: sent again once Telegram answers. */
  private unsentApprovals = new Set<string>();
  /** Current profile context for messages from the phone (set with /profile). */
  private phoneProfile: string | null = kvGet<string | null>('telegram.profile', null);

  get configured() {
    return !!(env.telegramToken && env.telegramChatId);
  }

  info() {
    return { configured: this.configured, connected: this.connected, botUsername: this.botUsername };
  }

  status(): ConnectorStatus {
    return {
      id: 'telegram',
      kind: 'telegram',
      profileId: null,
      label: this.botUsername ? `@${this.botUsername}` : 'Telegram bot',
      state: !this.configured ? 'disabled' : this.connected ? 'connected' : this.lastError ? 'error' : 'syncing',
      detail: !this.configured ? 'Add a bot token and your chat ID in Settings' : this.lastError ?? 'Long polling',
      lastSyncAt: null,
      authUrl: null,
      tools: [],
    };
  }

  /** One Bot API call. A network blip, an overloaded server or "slow down" is tried again (not getUpdates: its loop waits). */
  private async call<T>(method: string, body: Record<string, unknown> | FormData, timeoutMs = 20_000): Promise<T> {
    const tries = method === 'getUpdates' ? 1 : 3;
    for (let attempt = 1; ; attempt++) {
      try {
        return await this.request<T>(method, body, timeoutMs);
      } catch (e) {
        const wait = attempt < tries ? retryDelay(e, attempt) : null;
        if (wait === null) throw e;
        await sleep(wait);
      }
    }
  }

  private async request<T>(method: string, body: Record<string, unknown> | FormData, timeoutMs: number): Promise<T> {
    const form = body instanceof FormData;
    const res = await fetch(`${API()}/${method}`, {
      method: 'POST',
      ...(form ? {} : { headers: { 'content-type': 'application/json' } }),
      body: form ? body : JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
    const j = (await res.json().catch(() => ({ ok: false, error_code: res.status, description: `HTTP ${res.status}` }))) as {
      ok: boolean;
      result: T;
      description?: string;
      error_code?: number;
      parameters?: { retry_after?: number };
    };
    if (!j.ok) throw new TelegramError(method, j.description ?? `HTTP ${res.status}`, j.error_code ?? res.status, j.parameters?.retry_after);
    return j.result;
  }

  /** A JPEG (base64) as a photo, with a plain-text caption. */
  private async sendPhoto(jpegBase64: string, caption: string): Promise<void> {
    const form = new FormData();
    form.set('chat_id', String(env.telegramChatId));
    form.set('caption', redact(caption).slice(0, 1000));
    form.set('photo', new Blob([Buffer.from(jpegBase64, 'base64')], { type: 'image/jpeg' }), 'page.jpg');
    await this.call('sendPhoto', form, 30_000);
  }

  /**
   * Send a message. `html` = text is already Telegram HTML; otherwise Markdown is converted. `taskId`: a swipe-reply
   * to it goes to that task, also when it goes out later because Telegram couldn't be reached.
   */
  async send(text: string, extra: Record<string, unknown> = {}, html = false, taskId?: string): Promise<number | null> {
    if (!this.configured) return null;
    let last: number | null = null;
    const chunks = split(redact(text));
    for (let i = 0; i < chunks.length; i++) {
      const r = await this.sendChunk(chunks[i]!, html, extra);
      if (r === 'unreachable') {
        // Telegram can't be reached: keep this and the rest for when it answers again, in order.
        this.queue(chunks.slice(i), html, extra, taskId);
        break;
      }
      if (r !== null) last = r;
    }
    if (last !== null && taskId) this.rememberQuestion(last, taskId);
    return last;
  }

  /** One chunk; falls back to plain text when Telegram can't read the HTML. */
  private async sendChunk(chunk: string, html: boolean, extra: Record<string, unknown>): Promise<number | null | 'unreachable'> {
    const base = { chat_id: env.telegramChatId, disable_web_page_preview: true, ...extra };
    try {
      return (await this.call<{ message_id: number }>('sendMessage', { ...base, text: html ? chunk : toHtml(chunk), parse_mode: 'HTML' })).message_id;
    } catch (e) {
      if (isNetworkError(e)) {
        log.warn('send failed, will retry when Telegram answers', errMsg(e));
        return 'unreachable';
      }
      const plain = html ? chunk.replace(/<[^>]+>/g, '').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&') : chunk;
      const r = isParseError(e) ? await this.call<{ message_id: number }>('sendMessage', { ...base, text: plain }).catch(() => null) : null;
      if (!r) log.warn('send failed', errMsg(e));
      return r?.message_id ?? null;
    }
  }

  private queue(chunks: string[], html: boolean, extra: Record<string, unknown>, taskId?: string) {
    for (const chunk of chunks) this.outbox.push({ at: Date.now(), chunk, html, extra, ...(taskId ? { taskId } : {}) });
    if (this.outbox.length > OUTBOX_MAX) this.outbox.splice(0, this.outbox.length - OUTBOX_MAX);
  }

  /** Telegram answers again: send what didn't go out while it was unreachable (still recent), and missed approval cards. */
  private async flushMissed() {
    const due = this.outbox.splice(0).filter((m) => Date.now() - m.at < OUTBOX_KEEP_MS);
    for (let i = 0; i < due.length; i++) {
      const m = due[i]!;
      const r = await this.sendChunk(m.chunk, m.html, m.extra);
      if (r === 'unreachable') {
        this.outbox.unshift(...due.slice(i));
        return;
      }
      if (r !== null && m.taskId) this.rememberQuestion(r, m.taskId);
    }
    for (const id of [...this.unsentApprovals]) {
      this.unsentApprovals.delete(id);
      const a = getApproval(id);
      if (a?.status === 'pending' && !a.telegramMessageId) await this.sendApproval(a, true);
    }
  }

  private saveQuestions() {
    const entries = [...this.questionMap.entries()].slice(-QUESTIONS_MAX);
    if (entries.length < this.questionMap.size) this.questionMap = new Map(entries);
    kvSet(QUESTIONS_KEY, entries);
  }

  start() {
    if (!this.subscribed) {
      this.subscribed = true;
      hub.on('approval.created', (a: ApprovalRecord) => this.running && void this.sendApproval(a));
      hub.on('approval.decided', (a: ApprovalRecord) => this.running && void this.syncApproval(a));
      hub.on('chat.message', (m: ChatMessage) => this.running && void this.mirror(m));
      hub.on('notice', (n: Notice) => this.running && void this.alert(n));
      for (const ev of ['task.finished', 'task.cancelled'])
        hub.on(ev, (t: TaskRecord) => this.running && void this.followThrough(t).catch((e) => log.warn('follow-through failed', errMsg(e))));
    }
    if (!this.configured || this.running) return;
    this.running = true;
    void this.loop(++this.generation);
  }

  stop() {
    this.running = false;
    this.connected = false;
    this.generation++;
  }

  /** Token or chat id changed in the Control Center: reconnect with the new values. */
  restart() {
    this.stop();
    this.botUsername = null;
    this.lastError = null;
    // Message ids belong to the old bot and chat: a reply in the new one must not be routed by them, and what was
    // queued for the old chat isn't sent to the new one.
    this.questionMap.clear();
    kvSet(QUESTIONS_KEY, []);
    this.outbox = [];
    this.start();
    hub.send({ type: 'connector', connector: this.status() });
  }

  /** The bot's name and its command menu. Tried again once Telegram answers, if the network was down at start. */
  private async introduce(): Promise<boolean> {
    try {
      const me = await this.call<{ username: string }>('getMe', {});
      this.botUsername = me.username;
      await this.call('setMyCommands', {
        commands: [
          { command: 'status', description: 'What Bearo is doing' },
          { command: 'new', description: 'Fresh start: forget the conversation so far' },
          { command: 'tasks', description: 'Live tasks' },
          { command: 'approvals', description: 'Pending approvals' },
          { command: 'profile', description: 'Set account context: /profile school' },
          { command: 'pause', description: 'Pause all background work' },
          { command: 'resume', description: 'Resume' },
          { command: 'heartbeat', description: 'Check everything now' },
        ],
      }).catch(() => undefined);
      return true;
    } catch (e) {
      this.lastError = errMsg(e);
      log.warn('getMe failed', this.lastError);
      return false;
    }
  }

  private async loop(gen: number) {
    await this.introduce();
    // Offsets are per bot: key them by the bot id (the token's numeric prefix).
    const offsetKey = `telegram.offset.${env.telegramToken.split(':')[0]}`;
    let offset = kvGet<number>(offsetKey, 0);
    if (!offset) {
      // First run for this bot: skip any backlog (e.g. the message sent to find the chat id).
      const last = await this.call<TgUpdate[]>('getUpdates', { offset: -1, timeout: 0 }).catch(() => [] as TgUpdate[]);
      if (last.length) offset = last[last.length - 1]!.update_id + 1;
    }
    let backoff = 1000;
    while (this.running && gen === this.generation) {
      try {
        const updates = await this.call<TgUpdate[]>('getUpdates', { offset, timeout: 30, allowed_updates: ['message', 'callback_query'] }, 40_000);
        if (gen !== this.generation) break;
        if (!this.connected) {
          this.connected = true;
          this.lastError = null;
          if (!this.botUsername) await this.introduce();
          hub.send({ type: 'connector', connector: this.status() });
        }
        backoff = 1000;
        if (this.outbox.length || this.unsentApprovals.size) await this.flushMissed().catch((e) => log.warn('resend failed', errMsg(e)));
        for (const u of updates) {
          if (gen !== this.generation) break;
          offset = u.update_id + 1;
          kvSet(offsetKey, offset);
          try {
            if (u.message) await this.onMessage(u.message);
            else if (u.callback_query) await this.onCallback(u.callback_query);
          } catch (e) {
            log.warn('update handling failed', e);
          }
        }
      } catch (e) {
        if (gen !== this.generation) break;
        if (this.connected || this.lastError !== errMsg(e)) {
          this.connected = false;
          this.lastError = errMsg(e);
          hub.send({ type: 'connector', connector: this.status() });
        }
        await sleep(backoff);
        backoff = Math.min(60_000, backoff * 2);
      }
    }
  }

  /** Only the configured chat is ever served; everything else is dropped silently. */
  private allowed(chatId: number | undefined, fromId?: number) {
    if (chatId === undefined || String(chatId) !== String(env.telegramChatId)) return false;
    // Only your private chat with the bot, where the chat id is your own user id. A group would let any member
    // send tasks and press Approve, so groups are never accepted.
    return chatId > 0 && (fromId === undefined || String(fromId) === String(env.telegramChatId));
  }

  private parseProfile(text: string): { profileId: string | null; text: string } {
    const m = text.match(/^\s*[#/]([a-z0-9_-]+)\b\s*/i);
    if (m && getProfile(m[1]!.toLowerCase())) return { profileId: m[1]!.toLowerCase(), text: text.slice(m[0].length) };
    return { profileId: this.phoneProfile, text };
  }

  private async download(fileId: string): Promise<Buffer> {
    const f = await this.call<{ file_path: string }>('getFile', { file_id: fileId });
    const res = await fetch(`https://api.telegram.org/file/bot${env.telegramToken}/${f.file_path}`);
    if (!res.ok) throw new Error(`download failed ${res.status}`);
    return Buffer.from(await res.arrayBuffer());
  }

  private async onMessage(m: TgMessage) {
    if (!this.allowed(m.chat.id, m.from?.id)) return;
    const raw = m.text ?? m.caption ?? '';
    if (m.text?.startsWith('/') && (await this.command(m.text))) return;

    // Reply to a question a background task asked → route straight to it.
    if (m.reply_to_message && m.text) {
      const taskId = this.questionMap.get(m.reply_to_message.message_id);
      if (taskId && runner.replyToTask(taskId, m.text)) {
        await this.send('↪︎ Sent to the task.', {}, true);
        return;
      }
    }
    // Otherwise the message it replies to says what "this", "why?" or "no, the other one" is about.
    const quoted = m.reply_to_message ? (m.reply_to_message.text ?? m.reply_to_message.caption ?? '').trim() : '';

    const { profileId, text } = this.parseProfile(raw);
    const attachments: string[] = [];
    const files: Array<{ id: string; name: string; mime?: string }> = [];
    if (m.photo?.length) {
      const best = [...m.photo].sort((a, b) => (b.file_size ?? b.width * b.height) - (a.file_size ?? a.width * a.height))[0]!;
      files.push({ id: best.file_id, name: `photo-${m.message_id}.jpg`, mime: 'image/jpeg' });
    }
    if (m.document) files.push({ id: m.document.file_id, name: m.document.file_name ?? `file-${m.message_id}`, mime: m.document.mime_type });
    for (const f of files) {
      const buffer = await this.download(f.id);
      const doc = await ingestBuffer({ buffer, name: f.name, profileId, source: 'telegram', mime: f.mime });
      attachments.push(doc.id);
    }

    let body = text;
    if (m.voice || m.audio) {
      const v = m.voice ?? m.audio!;
      try {
        const buf = await this.download(v.file_id);
        body = await llm.transcribe(buf, v.mime_type ?? 'audio/ogg');
        await this.send(`🎙 <i>${esc(truncate(body, 300))}</i>`, {}, true);
      } catch (e) {
        await this.send(`Couldn't transcribe that voice note: ${esc(errMsg(e))}`, {}, true);
        return;
      }
    }

    if (!body.trim() && attachments.length) {
      await this.send(`📎 Got it — indexing ${esc(files.map((f) => f.name).join(', '))}${profileId ? ` for ${esc(profileName(profileId))}` : ''}. I'll let you know what I find.`, {}, true);
      return;
    }
    if (!body.trim()) return;
    await handleUserMessage({ text: body, profileId, attachments, source: 'telegram', ...(quoted ? { quoted } : {}) });
  }

  private async command(text: string): Promise<boolean> {
    const [cmd, ...rest] = text.slice(1).split(/\s+/);
    const arg = rest.join(' ').trim();
    switch ((cmd ?? '').toLowerCase().replace(/@.*$/, '')) {
      case 'start':
      case 'help':
        await this.send(
          `Hi — I'm Bearo. Message me tasks, forward receipts/screenshots/PDFs, or send voice notes.\n\nPrefix with <code>#${config.profiles[0]?.id}</code> (or use /profile) to pick an account context.\n/new starts the conversation fresh (memory and rules stay).\n/status · /tasks · /approvals · /pause · /resume · /heartbeat`,
          {},
          true,
        );
        return true;
      case 'status': {
        const live = liveTasks().filter((t) => !t.foreground);
        await this.send(
          `${runner.paused ? '⏸ Paused' : '● Running'} · ${live.length} task${live.length === 1 ? '' : 's'} · ${pendingApprovals().length} approval${
            pendingApprovals().length === 1 ? '' : 's'
          } pending\nContext: ${this.phoneProfile ? profileName(this.phoneProfile) : 'Auto'}`,
          {},
          true,
        );
        return true;
      }
      case 'tasks': {
        const live = liveTasks().filter((t) => !t.foreground);
        const line = (t: (typeof live)[number]) => {
          const label = profileLabel(t.profileIds);
          // Background titles often end with the profile already ("Triage 3 new items · Business").
          const who = label && !namesProfile(t.title, label) ? `[${esc(label)}] ` : '';
          return `• ${who}<b>${esc(t.title)}</b> — ${t.status}${t.progress ? `\n  ${esc(truncate(t.progress, 120))}` : ''}`;
        };
        await this.send(live.length ? live.map(line).join('\n') : 'No background tasks.', {}, true);
        return true;
      }
      case 'approvals': {
        const p = pendingApprovals();
        if (!p.length) await this.send('Nothing waiting for approval.', {}, true);
        for (const a of p) await this.sendApproval(a, true);
        return true;
      }
      case 'profile': {
        const id = arg.toLowerCase();
        if (!id || id === 'auto') {
          this.phoneProfile = null;
          kvSet('telegram.profile', null);
          await this.send('Account context: Auto', {}, true);
        } else if (getProfile(id)) {
          this.phoneProfile = id;
          kvSet('telegram.profile', id);
          await this.send(`Account context: <b>${esc(profileName(id))}</b>`, {}, true);
        } else await this.send(`Unknown profile. Options: ${config.profiles.map((p) => p.id).join(', ')}, auto`, {}, true);
        return true;
      }
      case 'pause':
        runner.setGlobalPaused(true);
        await this.send('⏸ Paused all background work.', {}, true);
        return true;
      case 'resume':
        runner.setGlobalPaused(false);
        await this.send('▶️ Resumed.', {}, true);
        return true;
      case 'new':
      case 'fresh':
      case 'clear':
        freshStart(MAIN_CHAT);
        await this.send('Fresh start. I won’t use our earlier messages; your memory notes and standing rules still apply.', {}, true);
        return true;
      case 'heartbeat':
        hub.emit('heartbeat.run', 'telegram');
        await this.send('Checking everything now…', {}, true);
        return true;
      default:
        return false;
    }
  }

  /**
   * An approval whose full content doesn't fit in one Telegram message can't be read in full here, so it's approved
   * in the app only (Telegram still offers Reject). Nothing that runs is ever cut short on a card with Approve.
   */
  private appOnly(a: ApprovalRecord): boolean {
    if (a.kind === 'canvas_submission' && esc(String((a.payload as Record<string, unknown>).body ?? '')).length > TG_SUBMISSION_MAX) return true;
    return this.approvalText(a, true).length > TG_MESSAGE_MAX;
  }

  /**
   * The approval card. `full`: every field that decides what runs is shown whole (email recipients including Bcc,
   * the body, the command, the file content…). Otherwise a shortened preview for a card that's approved in the app.
   */
  private approvalText(a: ApprovalRecord, full = true): string {
    const p = redactDeep(a.payload) as Record<string, unknown>;
    const cut = (s: string, n: number) => (full ? s : truncate(s, n));
    const list = (v: unknown) => esc(((v as string[] | undefined) ?? []).join(', '));
    const lines = [`🟠 <b>Approval needed</b> · ${esc(profileName(a.profileId))}`, `<b>${esc(a.title)}</b>`, `<i>${esc(a.reason)}</i>`, ''];
    if (a.kind === 'canvas_submission') {
      const showSubmission = full;
      const type = String(p.type ?? '');
      lines.push(
        `<b>Assignment:</b> ${esc(truncate(String(p.assignment ?? `#${p.assignmentId ?? '?'}`), 200))} · course ${esc(String(p.courseId ?? '?'))}`,
        `<b>Type:</b> ${esc(type === 'online_upload' ? 'File upload' : type === 'online_text_entry' ? 'Text entry' : type === 'online_url' ? 'Link' : type)}`,
      );
      if (p.file) lines.push(`<b>File:</b> ${esc(truncate(String(p.file), 200))}`);
      if (p.draftTitle) lines.push(`<b>Draft:</b> “${esc(truncate(String(p.draftTitle), 200))}”${p.draftProfile ? ` · ${esc(String(p.draftProfile))}` : ''}`);
      if (p.words != null) lines.push(`<b>Words:</b> ${esc(String(p.words))}`);
      if (p.url) lines.push(`<b>Link:</b> ${esc(String(p.url))}`);
      const body = String(p.body ?? '');
      if (body) {
        lines.push('');
        if (showSubmission) lines.push(esc(body));
      }
    } else if (a.kind === 'email') {
      lines.push(`<b>From:</b> ${esc(String(p.from ?? ''))}`, `<b>To:</b> ${list(p.to)}`);
      if ((p.cc as string[] | undefined)?.length) lines.push(`<b>Cc:</b> ${list(p.cc)}`);
      if ((p.bcc as string[] | undefined)?.length) lines.push(`⚠️ <b>Bcc (hidden from the others):</b> ${list(p.bcc)}`);
      lines.push(`<b>Subject:</b> ${esc(String(p.subject ?? ''))}`, '', esc(cut(String(p.body ?? ''), TG_EMAIL_PREVIEW)));
    } else if (a.kind === 'calendar') {
      lines.push(`${esc(String(p.title ?? ''))}`, `${esc(String(p.start ?? ''))} → ${esc(String(p.end ?? ''))}`);
      if (p.location) lines.push(`📍 ${esc(String(p.location))}`);
      if ((p.attendees as string[] | undefined)?.length) lines.push(`<b>Invites:</b> ${list(p.attendees)}`);
      if (p.description) lines.push('', esc(cut(String(p.description), 600)));
    } else if (a.kind === 'support_chat') {
      const tail = (p.transcriptTail as Array<{ author: string; text: string }> | undefined) ?? [];
      lines.push(`<b>Chat:</b> ${esc(String(p.site ?? ''))}${p.chatHost && p.chatHost !== p.site ? ` (box served by ${esc(String(p.chatHost))})` : ''}`);
      if (tail.length) lines.push(...tail.slice(-4).map((t) => `${t.author === 'me' ? '➡️' : '💬'} ${esc(truncate(t.text, 200))}`), '');
      lines.push(`<b>Will send:</b> ${esc(cut(String(p.message ?? ''), 1500))}`);
      if ((p.flags as string[] | undefined)?.length) lines.push(`⚠️ ${list(p.flags)}`);
    } else {
      // "field: value" lines rather than the raw payload, every field whole (a command, file content, typed text).
      const rows = Object.entries(p).filter(
        ([k, v]) => k !== 'screenshot' && v != null && v !== '' && !(Array.isArray(v) && !v.length) && !(k === 'reason' && v === a.reason),
      );
      for (const [k, v] of rows) lines.push(`<b>${esc(k)}:</b> ${esc(cut(typeof v === 'string' ? v : JSON.stringify(v), 300))}`);
    }
    if (!full) lines.push('', '📱 Too long to show here in full. <b>Open the app to review and approve.</b>');
    return lines.filter((l, i, arr) => !(l === '' && arr[i - 1] === '')).join('\n');
  }

  private async sendApproval(a: ApprovalRecord, force = false) {
    if (!this.configured || (!force && getSettings().telegramAlerts === 'off')) return;
    try {
      const appOnly = this.appOnly(a);
      const reject = { text: '✖️ Reject', callback_data: `a:${a.id}:n` };
      const markup = {
        inline_keyboard: [
          appOnly ? [reject] : [{ text: '✅ Approve', callback_data: `a:${a.id}:y` }, reject],
          ...(a.taskId ? [[{ text: '⏸ Pause task', callback_data: `p:${a.taskId}` }]] : []),
        ],
      };
      // Only an app-only preview can still be too long; Approve cards always fit whole.
      const html = this.approvalText(a, !appOnly);
      // A browser action is approved on what the page shows: send the card's screenshot first (saved-login fields are
      // drawn as dots in it), so the phone shows what the app shows.
      const shot = (a.payload as Record<string, unknown>).screenshot;
      if (a.kind === 'browser_action' && typeof shot === 'string' && shot) {
        await this.sendPhoto(shot, `What Bearo sees: ${truncate(String((a.payload as Record<string, unknown>).url ?? ''), 200)}`).catch((e) =>
          log.warn(`approval screenshot not sent: ${(e as Error).message}`),
        );
      }
      const r = await this.call<{ message_id: number }>('sendMessage', {
        chat_id: env.telegramChatId,
        text: html.length > TG_MESSAGE_MAX ? html.slice(0, TG_MESSAGE_MAX) : html,
        parse_mode: 'HTML',
        disable_web_page_preview: true,
        reply_markup: markup,
      }).catch((e) =>
        // The HTML upset Telegram's parser (or was cut mid-tag): send the same card as plain text, so it still arrives.
        isParseError(e)
          ? this.call<{ message_id: number }>('sendMessage', {
              chat_id: env.telegramChatId,
              text: html.replace(/<[^>]+>/g, '').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&').slice(0, TG_MESSAGE_MAX),
              disable_web_page_preview: true,
              reply_markup: markup,
            })
          : Promise.reject(e),
      );
      const fresh = getApproval(a.id);
      if (fresh) {
        fresh.telegramMessageId = r.message_id;
        saveApproval(fresh);
      }
      const task = a.taskId ? getTask(a.taskId) : null;
      notePhone({
        key: `apr:${a.id}`,
        text: `Approval card: “${a.title}”${a.summary ? ` (${truncate(a.summary, 120)})` : ''}, waiting for a decision`,
        profileIds: a.profileId ? [a.profileId] : (task?.profileIds ?? []),
        chatId: task?.chatId ?? null,
        taskId: a.taskId,
      });
    } catch (e) {
      // Unreachable: the card goes out once Telegram answers again (if it's still waiting by then).
      if (isNetworkError(e)) this.unsentApprovals.add(a.id);
      log.warn('sendApproval failed', errMsg(e));
    }
  }

  private async syncApproval(a: ApprovalRecord) {
    const fresh = getApproval(a.id);
    if (!this.configured || !fresh?.telegramMessageId) return;
    const verdict = fresh.status === 'approved' ? '✅ Approved' : fresh.status === 'rejected' ? '✖️ Rejected' : '— Cancelled';
    const task = fresh.taskId ? getTask(fresh.taskId) : null;
    const phone = fresh.decidedVia === 'telegram';
    notePhone({
      key: `apr:${fresh.id}`,
      text: `${
        fresh.status === 'approved'
          ? phone ? 'You approved on your phone' : 'Approved in the app'
          : fresh.status === 'rejected'
            ? phone ? 'You turned down on your phone' : 'Turned down in the app'
            : 'Withdrawn (its task stopped)'
      }: “${fresh.title}”${fresh.summary ? ` (${truncate(fresh.summary, 120)})` : ''}`,
      profileIds: fresh.profileId ? [fresh.profileId] : (task?.profileIds ?? []),
      chatId: task?.chatId ?? null,
      taskId: fresh.taskId,
    });
    await this.call('editMessageText', {
      chat_id: env.telegramChatId,
      message_id: fresh.telegramMessageId,
      text: `${verdict}${fresh.decidedVia === 'app' ? ' in the app' : ''} · ${esc(profileName(fresh.profileId))} · ${esc(fresh.title)}`,
      parse_mode: 'HTML',
    }).catch(() => undefined);
  }

  private async onCallback(q: NonNullable<TgUpdate['callback_query']>) {
    if (!this.allowed(q.message?.chat.id, q.from.id)) return;
    const [kind, id, verdict] = (q.data ?? '').split(':');
    let answer = 'Done';
    if (kind === 'a' && id) {
      const current = verdict === 'y' ? getApproval(id) : null;
      if (current?.status === 'pending' && this.appOnly(current)) answer = 'Open the app to review and approve';
      else {
        const before = getApproval(id)?.status;
        const a = runner.decideApproval(id, verdict === 'y' ? 'approve' : 'reject', 'telegram');
        answer = a ? (a.status === 'approved' ? 'Approved' : a.status === 'rejected' ? 'Rejected' : `Already ${a.status}`) : 'Not found';
        // Decided from the phone for work that answers in the app: its outcome comes back here too, so "well, what
        // did you get?" isn't the next message.
        const t = a && before === 'pending' && a.decidedVia === 'telegram' && a.taskId ? getTask(a.taskId) : null;
        if (t && t.replyChannel !== 'telegram' && !['done', 'failed', 'cancelled'].includes(t.status))
          followOnPhone(t.id, `${a!.status === 'approved' ? 'approved' : 'turned down'} “${a!.title}”`);
      }
    } else if (kind === 'p' && id) {
      runner.pause(id);
      answer = 'Task paused';
    }
    await this.call('answerCallbackQuery', { callback_query_id: q.id, text: answer }).catch(() => undefined);
  }

  /** Mirror assistant messages that belong to a Telegram conversation. */
  private async mirror(m: ChatMessage) {
    if (!this.configured || m.role !== 'assistant' || !m.text.trim()) return;
    const task = m.taskId ? getTask(m.taskId) : null;
    const isTelegramThread = m.source === 'telegram' || task?.replyChannel === 'telegram';
    if (!isTelegramThread) return;
    // Replying (swipe-reply) to a task's message routes the answer to that task if it is waiting.
    await this.send(withProfile(profileLabel(m.profileIds?.length ? m.profileIds : (task?.profileIds ?? [])), m.text), {}, false, task && !task.foreground ? task.id : undefined);
  }

  /**
   * A task the user approved (or turned down) from the phone has ended: say how it went there, since its reply is in
   * the app's chat. Nothing is sent for work whose replies already come to Telegram.
   */
  private async followThrough(t: TaskRecord) {
    const f = takeFollow(t.id);
    if (!f || !this.configured || t.replyChannel === 'telegram') return;
    const fresh = getTask(t.id) ?? t;
    // Its last reply since the decision: a chat turn's own message, or the background task's post.
    const reply = recentMessages(fresh.chatId ?? MAIN_CHAT, 20)
      .filter((m) => m.role === 'assistant' && m.createdAt >= f.at && (m.taskId === fresh.id || (!m.taskId && fresh.foreground)))
      .pop()?.text;
    const head =
      fresh.status === 'done'
        ? `✅ After you ${f.what}:`
        : fresh.status === 'cancelled'
          ? `⏹ Stopped after you ${f.what}${fresh.summary ? ` (${lowerFirst(fresh.summary)})` : ''}.`
          : `⚠️ Didn't finish after you ${f.what}:`;
    const body = reply ?? (fresh.status === 'cancelled' ? '' : (fresh.summary ?? ''));
    const short = truncate(body, FOLLOW_TEXT_MAX);
    const text = `${head}${short ? `\n${short}` : ''}${short.length < body.length ? '\n\n(The rest is in the app.)' : ''}`;
    await this.send(withProfile(profileLabel(fresh.profileIds), text), {}, false, fresh.id);
    notePhone({
      key: `follow:${fresh.id}`,
      text: `Sent you how it went after you ${f.what}: ${truncate(body || fresh.status, 400)}`,
      profileIds: fresh.profileIds,
      chatId: fresh.chatId,
      taskId: fresh.id,
    });
  }

  private async alert(n: Notice) {
    if (!this.configured) return;
    const s = getSettings();
    if (s.telegramAlerts === 'off') return;
    if (n.title === 'Approval needed') return; // sent with buttons instead
    const urgent = n.level === 'urgent';
    if (s.telegramAlerts === 'urgent' && !urgent) return;
    const quiet = inQuietHours(s.quietHours);
    if (quiet && !urgent) return;
    // Don't double-send things already mirrored as chat messages of a Telegram thread.
    const t = n.taskId ? getTask(n.taskId) : null;
    if (t?.replyChannel === 'telegram' && !urgent) return;
    let label = profileLabel(n.profileId ? [n.profileId] : (t?.profileIds ?? []));
    if (namesProfile(n.title, label)) label = ''; // "Take over the browser (Personal)" already says it
    const id = await this.send(
      `${urgent ? '🔴' : n.level === 'warning' ? '🟠' : n.level === 'success' ? '🟢' : '🔵'} ${label ? `[${esc(label)}] ` : ''}<b>${esc(n.title)}</b>${n.body ? `\n${esc(n.body)}` : ''}`,
      { disable_notification: quiet },
      true,
      n.taskId ?? undefined,
    );
    if (id)
      notePhone({
        text: `Alert: ${n.title}${n.body ? ` — ${truncate(n.body, 200)}` : ''}`,
        profileIds: n.profileId ? [n.profileId] : (t?.profileIds ?? []),
        chatId: t?.chatId ?? null,
        taskId: n.taskId,
      });
  }

  rememberQuestion(telegramMessageId: number, taskId: string) {
    this.questionMap.set(telegramMessageId, taskId);
    this.saveQuestions();
  }
}

export const telegram = new TelegramBridge();
