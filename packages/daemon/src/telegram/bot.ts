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
import { getTask, liveTasks } from '../store/tasks.js';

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
  reply_to_message?: { message_id: number };
}
interface TgUpdate {
  update_id: number;
  message?: TgMessage;
  callback_query?: { id: string; from: TgUser; message?: TgMessage; data?: string };
}

const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

/** Telegram caps a message at 4,096 characters; keep a margin. */
const TG_MESSAGE_MAX = 4000;
/** Longest submission text shown in full in an approval message (the rest of the card needs room too). */
const TG_SUBMISSION_MAX = 3000;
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
  /** Telegram message id → (task id waiting on a reply) */
  private questionMap = new Map<number, string>();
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

  private async call<T>(method: string, body: Record<string, unknown>, timeoutMs = 20_000): Promise<T> {
    const res = await fetch(`${API()}/${method}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
    const j = (await res.json()) as { ok: boolean; result: T; description?: string };
    if (!j.ok) throw new Error(`Telegram ${method}: ${j.description}`);
    return j.result;
  }

  /** A JPEG (base64) as a photo, with a plain-text caption. */
  private async sendPhoto(jpegBase64: string, caption: string): Promise<void> {
    const form = new FormData();
    form.set('chat_id', String(env.telegramChatId));
    form.set('caption', redact(caption).slice(0, 1000));
    form.set('photo', new Blob([Buffer.from(jpegBase64, 'base64')], { type: 'image/jpeg' }), 'page.jpg');
    const res = await fetch(`${API()}/sendPhoto`, { method: 'POST', body: form, signal: AbortSignal.timeout(30_000) });
    const j = (await res.json()) as { ok: boolean; description?: string };
    if (!j.ok) throw new Error(`Telegram sendPhoto: ${j.description}`);
  }

  /** Send a message. `html` = text is already Telegram HTML; otherwise Markdown is converted. */
  async send(text: string, extra: Record<string, unknown> = {}, html = false): Promise<number | null> {
    if (!this.configured) return null;
    let last: number | null = null;
    for (const chunk of split(redact(text))) {
      try {
        const r = await this.call<{ message_id: number }>('sendMessage', {
          chat_id: env.telegramChatId,
          text: html ? chunk : toHtml(chunk),
          parse_mode: 'HTML',
          disable_web_page_preview: true,
          ...extra,
        });
        last = r.message_id;
      } catch (e) {
        // Fall back to plain text if our HTML conversion upset the parser.
        const r = await this.call<{ message_id: number }>('sendMessage', { chat_id: env.telegramChatId, text: chunk, ...extra }).catch(() => null);
        last = r?.message_id ?? null;
        if (!r) log.warn('send failed', errMsg(e));
      }
    }
    return last;
  }

  start() {
    if (!this.subscribed) {
      this.subscribed = true;
      hub.on('approval.created', (a: ApprovalRecord) => this.running && void this.sendApproval(a));
      hub.on('approval.decided', (a: ApprovalRecord) => this.running && void this.syncApproval(a));
      hub.on('chat.message', (m: ChatMessage) => this.running && void this.mirror(m));
      hub.on('notice', (n: Notice) => this.running && void this.alert(n));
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
    this.questionMap.clear();
    this.start();
    hub.send({ type: 'connector', connector: this.status() });
  }

  private async loop(gen: number) {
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
    } catch (e) {
      this.lastError = errMsg(e);
      log.warn('getMe failed', this.lastError);
    }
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
          hub.send({ type: 'connector', connector: this.status() });
        }
        backoff = 1000;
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
    await handleUserMessage({ text: body, profileId, attachments, source: 'telegram' });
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
      }).catch(() =>
        // The HTML upset Telegram's parser (or was cut mid-tag): send the same card as plain text, so it still arrives.
        this.call<{ message_id: number }>('sendMessage', {
          chat_id: env.telegramChatId,
          text: html.replace(/<[^>]+>/g, '').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&').slice(0, TG_MESSAGE_MAX),
          disable_web_page_preview: true,
          reply_markup: markup,
        }),
      );
      const fresh = getApproval(a.id);
      if (fresh) {
        fresh.telegramMessageId = r.message_id;
        saveApproval(fresh);
      }
    } catch (e) {
      log.warn('sendApproval failed', errMsg(e));
    }
  }

  private async syncApproval(a: ApprovalRecord) {
    const fresh = getApproval(a.id);
    if (!this.configured || !fresh?.telegramMessageId) return;
    const verdict = fresh.status === 'approved' ? '✅ Approved' : fresh.status === 'rejected' ? '✖️ Rejected' : '— Cancelled';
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
        const a = runner.decideApproval(id, verdict === 'y' ? 'approve' : 'reject', 'telegram');
        answer = a ? (a.status === 'approved' ? 'Approved' : a.status === 'rejected' ? 'Rejected' : `Already ${a.status}`) : 'Not found';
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
    const id = await this.send(withProfile(profileLabel(m.profileIds?.length ? m.profileIds : (task?.profileIds ?? [])), m.text));
    // Replying (swipe-reply) to a task's message routes the answer to that task if it is waiting.
    if (id && task && !task.foreground) this.questionMap.set(id, task.id);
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
    );
    if (id && n.taskId) this.questionMap.set(id, n.taskId);
  }

  rememberQuestion(telegramMessageId: number, taskId: string) {
    this.questionMap.set(telegramMessageId, taskId);
  }
}

export const telegram = new TelegramBridge();
