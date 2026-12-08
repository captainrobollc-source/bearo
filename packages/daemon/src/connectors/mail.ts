import { ImapFlow, type ListResponse, type SearchObject } from 'imapflow';
import { simpleParser, type AddressObject } from 'mailparser';
import nodemailer from 'nodemailer';
import MailComposer from 'nodemailer/lib/mail-composer/index.js';
import type { AccountConfig } from '../core/config.js';
import { resolveRef } from '../core/vault.js';
import { stripHtml, truncate } from '../core/util.js';
import { GOOGLE_SCOPES, gfetch, hasGoogleToken, missingScope } from './google.js';
import { hasMicrosoftToken, isGraphNotFound, MicrosoftAuthError, msfetch } from './microsoft.js';

export interface MailSummary {
  id: string;
  threadId: string | null;
  from: string;
  to: string;
  subject: string;
  date: string;
  snippet: string;
  unread: boolean;
  important: boolean;
}

export interface MailFull extends MailSummary {
  cc: string;
  body: string;
  messageId: string | null;
  references: string | null;
  attachments: Array<{ filename: string; mime: string; size: number }>;
}

export interface OutgoingMail {
  to: string[];
  cc?: string[];
  bcc?: string[];
  subject: string;
  body: string;
  /** Our id of the message being replied to. */
  inReplyTo?: string | null;
  /** The body is final as the user approved it, signature included (or removed by them): don't add one. */
  signed?: boolean;
}

/** The body with the account's signature at the end (unless it's already there). */
export function signBody(body: string, signature: string | undefined): string {
  return signature && !body.includes(signature.trim()) ? `${body.trimEnd()}\n\n${signature}` : body;
}

/** A message the user sent (for follow-up nudges). `id` is Gmail's id, or the Message-ID header for IMAP. */
export interface SentMail {
  id: string;
  threadId: string | null;
  rfcMessageId: string | null;
  to: string;
  subject: string;
  date: number;
  text: string;
}

export interface ReplyQuery {
  messageId: string;
  threadId: string | null;
  rfcMessageId: string | null;
  sentAt: number;
}

/**
 * What happened to a sent message:
 * 'replied' = someone answered (auto-replies don't count) · 'superseded' = the user wrote again in the thread ·
 * 'bounced' = it didn't arrive · 'missing' = the sent message itself is gone · false = still waiting.
 */
export type ReplyState = 'replied' | 'superseded' | 'bounced' | 'missing' | false;

export interface SentQuery {
  /** Look back this many days (used when `after` isn't given). */
  sinceDays: number;
  /** Only mail sent after this time (ms). */
  after?: number;
  limit?: number;
  skip?: (id: string) => boolean;
}

export interface MailAccount {
  readonly cfg: AccountConfig & { profileId: string };
  readonly address: string;
  ready(): Promise<{ ok: boolean; detail: string | null; needsAuth?: boolean }>;
  list(opts: { query?: string; unreadOnly?: boolean; limit?: number; sinceDays?: number }): Promise<MailSummary[]>;
  read(id: string): Promise<MailFull>;
  draft(m: OutgoingMail): Promise<string>;
  send(m: OutgoingMail): Promise<string>;
  /** Sent messages from the last N days (or after `after`), skipping ids already processed. */
  listSent(opts: SentQuery): Promise<SentMail[]>;
  /** Did someone else answer after we sent it? See ReplyState. */
  hasReply(q: ReplyQuery): Promise<ReplyState>;
  /** hasReply for many messages at once (one sign-in for IMAP). Results line up with `qs`; a check that failed is an Error. */
  hasReplies(qs: ReplyQuery[]): Promise<Array<ReplyState | Error>>;
}

function addr(a: AddressObject | AddressObject[] | undefined): string {
  if (!a) return '';
  return (Array.isArray(a) ? a : [a]).map((x) => x.text).join(', ');
}

const DAY = 86400_000;

/** Lower-cased email addresses found in a header value. */
const emailsIn = (s: string | undefined | null): string[] => [...(String(s ?? '').toLowerCase().match(/[\w.+'-]+@[\w-]+(\.[\w-]+)+/g) ?? [])];

const BOUNCE_FROM = /(^|[\s<"])(mailer-daemon|postmaster)@|^\s*"?(mailer-daemon|postmaster)\b|mail delivery (subsystem|system)/i;
const BOUNCE_SUBJECT =
  /^\s*(undeliverable|undelivered mail|delivery status notification|mail delivery failed|delivery failure|delivery has failed|failure notice|returned mail|non[- ]?delivery|message not delivered|mail system error)\b/i;
const AUTO_SUBJECT =
  /^\s*(automatic reply|auto(matic)?[- ]?(reply|response)|autoreply|out of (the )?office|away from (the )?office|on vacation|vacation (reply|response)|abwesenheitsnotiz|r[ée]ponse automatique|respuesta autom[aá]tica|risposta automatica)\b/i;

/**
 * Machine-sent mail in a thread. A bounce means the email didn't arrive; an auto-reply (out of office,
 * read receipt, ticket robot) isn't an answer. `get` returns a header value ('' when absent).
 */
export function classifyIncoming(get: (name: string) => string): 'bounce' | 'auto' | 'human' {
  const ct = get('content-type');
  if (/multipart\/report/i.test(ct)) return /disposition-notification/i.test(ct) ? 'auto' : 'bounce';
  if (BOUNCE_FROM.test(get('from')) || BOUNCE_SUBJECT.test(get('subject'))) return 'bounce';
  const auto = get('auto-submitted').trim().toLowerCase();
  if (auto && auto !== 'no') return 'auto';
  if (get('x-autoreply').trim() || get('x-autorespond').trim()) return 'auto';
  if (/^(auto[_-]?reply|bulk|junk)$/i.test(get('precedence').trim())) return 'auto';
  if (AUTO_SUBJECT.test(get('subject'))) return 'auto';
  return 'human';
}

/** Headers fetched to tell replies from auto-replies and bounces. */
const CLASSIFY_HEADERS = ['Auto-Submitted', 'X-Autoreply', 'X-Autorespond', 'Precedence', 'Content-Type'];

/** Raw header lines (as IMAP returns them) → lower-case name → value. */
function parseHeaderLines(buf: Buffer | undefined): Map<string, string> {
  const out = new Map<string, string>();
  if (!buf) return out;
  const text = buf.toString('utf8').replace(/\r?\n[ \t]+/g, ' ');
  for (const line of text.split(/\r?\n/)) {
    const i = line.indexOf(':');
    if (i <= 0) continue;
    const k = line.slice(0, i).trim().toLowerCase();
    const v = line.slice(i + 1).trim();
    out.set(k, out.has(k) ? `${out.get(k)} ${v}` : v);
  }
  return out;
}

/** Google's 404 ("it may be deleted"), as gfetch reports it. */
const isGoogleNotFound = (e: unknown) => /couldn.t find that item|Google API 404\b/i.test(e instanceof Error ? e.message : String(e));

/** The account's Sent folder. */
function sentFolder(boxes: ListResponse[]): string | undefined {
  return boxes.find((b) => b.specialUse === '\\Sent')?.path ?? boxes.find((b) => /^(inbox[./])?(sent|sent items|sent mail|sent messages)$/i.test(b.path))?.path;
}

const SKIP_USE = new Set(['\\Junk', '\\Trash', '\\Drafts', '\\Sent', '\\Flagged', '\\Important']);
const SKIP_NAME =
  /^(spam|junk|junk e-?mail|bulk( mail)?|trash|deleted|deleted items|deleted messages|bin|drafts?|outbox|sent|sent items|sent mail|sent messages|templates|notes|calendar|contacts|tasks|journal|conversation history|sync issues|conflicts|local failures|server failures)$/i;
const MAX_REPLY_FOLDERS = 10;

/**
 * Folders a reply may sit in: All Mail when the server has it (it holds everything else), otherwise
 * INBOX, Archive, then other folders — never Junk, Trash, Drafts or Sent, and only a handful.
 */
export function replyFolders(boxes: ListResponse[]): string[] {
  const usable = boxes.filter((b) => !b.flags?.has('\\Noselect') && !b.flags?.has('\\NonExistent'));
  const all = usable.find((b) => b.specialUse === '\\All');
  if (all) return [all.path];
  const skip = (b: ListResponse) =>
    (b.specialUse && SKIP_USE.has(b.specialUse)) ||
    /^(public folders|shared folders|other users|#)/i.test(b.path) ||
    b.path.split(b.delimiter || '/').some((seg) => SKIP_NAME.test(seg.trim()));
  const inbox = usable.find((b) => b.path.toUpperCase() === 'INBOX');
  const archives = usable.filter((b) => b.specialUse === '\\Archive');
  const others = usable.filter((b) => b !== inbox && !archives.includes(b) && !skip(b)).sort((a, b) => a.path.localeCompare(b.path));
  const out = ['INBOX', ...archives.map((b) => b.path), ...others.map((b) => b.path)];
  return [...new Set(out)].slice(0, MAX_REPLY_FOLDERS);
}

/** Message-ID used to find replies over IMAP. */
const rfcIdOf = (q: ReplyQuery) => q.rfcMessageId || (q.messageId.startsWith('<') ? q.messageId : null);

async function compose(from: string, m: OutgoingMail, signature: string | undefined, reply?: MailFull | null): Promise<Buffer> {
  const body = signature && !m.signed && !m.body.includes(signature.trim()) ? `${m.body.trimEnd()}\n\n${signature}` : m.body;
  const mc = new MailComposer({
    from,
    to: m.to,
    cc: m.cc,
    bcc: m.bcc,
    subject: m.subject,
    text: body,
    inReplyTo: reply?.messageId ?? undefined,
    references: reply ? [reply.references, reply.messageId].filter(Boolean).join(' ') || undefined : undefined,
  });
  // Without this the Bcc header is left out of the message, and Gmail (which reads the recipients from it, then
  // removes it) never sends to them. A draft keeps them the same way.
  const node = mc.compile();
  (node as unknown as { keepBcc: boolean }).keepBcc = true;
  return new Promise((resolve, reject) => node.build((err, msg) => (err ? reject(err) : resolve(msg))));
}

// ─── Gmail (REST) ───────────────────────────────────────────────────────────

const GM = 'https://gmail.googleapis.com/gmail/v1/users/me';

interface GmailMsg {
  id: string;
  threadId: string;
  internalDate?: string;
  labelIds?: string[];
  snippet?: string;
  payload?: GmailPart;
}
interface GmailPart {
  mimeType?: string;
  filename?: string;
  headers?: Array<{ name: string; value: string }>;
  body?: { data?: string; size?: number; attachmentId?: string };
  parts?: GmailPart[];
}

const header = (m: GmailMsg, name: string) => m.payload?.headers?.find((h) => h.name.toLowerCase() === name.toLowerCase())?.value ?? '';

function extractBody(part: GmailPart | undefined): { text: string; attachments: MailFull['attachments'] } {
  const atts: MailFull['attachments'] = [];
  let plain = '';
  let html = '';
  const walk = (p?: GmailPart) => {
    if (!p) return;
    if (p.filename && p.body?.attachmentId) atts.push({ filename: p.filename, mime: p.mimeType ?? '', size: p.body.size ?? 0 });
    else if (p.mimeType === 'text/plain' && p.body?.data && !plain) plain = Buffer.from(p.body.data, 'base64url').toString('utf8');
    else if (p.mimeType === 'text/html' && p.body?.data && !html) html = Buffer.from(p.body.data, 'base64url').toString('utf8');
    p.parts?.forEach(walk);
  };
  walk(part);
  return { text: plain || stripHtml(html), attachments: atts };
}

class GmailAccount implements MailAccount {
  constructor(readonly cfg: AccountConfig & { profileId: string }) {}
  get address() {
    return this.cfg.email ?? '';
  }

  async ready() {
    if (!this.cfg.email) return { ok: false, detail: 'Add the Google address for this account in Connections' };
    if (!(await hasGoogleToken(this.cfg.email))) return { ok: false, detail: 'Waiting for Google sign-in', needsAuth: true };
    if (await missingScope(this.cfg.email, GOOGLE_SCOPES[0]!)) return { ok: false, detail: 'Sign in with Google again to allow Gmail access', needsAuth: true };
    return { ok: true, detail: this.cfg.email };
  }

  private summary(m: GmailMsg): MailSummary {
    return {
      id: m.id,
      threadId: m.threadId,
      from: header(m, 'From'),
      to: header(m, 'To'),
      subject: header(m, 'Subject') || '(no subject)',
      date: header(m, 'Date'),
      snippet: m.snippet ?? '',
      unread: !!m.labelIds?.includes('UNREAD'),
      important: !!m.labelIds?.includes('IMPORTANT'),
    };
  }

  async list(opts: { query?: string; unreadOnly?: boolean; limit?: number; sinceDays?: number }) {
    const q = [opts.query, opts.unreadOnly ? 'is:unread' : '', opts.sinceDays ? `newer_than:${opts.sinceDays}d` : '', 'in:inbox -in:chats']
      .filter(Boolean)
      .join(' ');
    const lim = Math.min(50, opts.limit ?? 15);
    const ids = await gfetch<{ messages?: Array<{ id: string }> }>(this.address, `${GM}/messages?maxResults=${lim}&q=${encodeURIComponent(q)}`);
    const out: MailSummary[] = [];
    for (const { id } of ids.messages ?? []) {
      const m = await gfetch<GmailMsg>(
        this.address,
        `${GM}/messages/${id}?format=metadata&metadataHeaders=From&metadataHeaders=To&metadataHeaders=Subject&metadataHeaders=Date`,
      );
      out.push(this.summary(m));
    }
    return out;
  }

  async read(id: string): Promise<MailFull> {
    const m = await gfetch<GmailMsg>(this.address, `${GM}/messages/${encodeURIComponent(id)}?format=full`);
    const { text, attachments } = extractBody(m.payload);
    return {
      ...this.summary(m),
      cc: header(m, 'Cc'),
      body: text,
      messageId: header(m, 'Message-ID') || header(m, 'Message-Id') || null,
      references: header(m, 'References') || null,
      attachments,
    };
  }

  private async raw(m: OutgoingMail) {
    const reply = m.inReplyTo ? await this.read(m.inReplyTo) : null;
    const buf = await compose(this.address, m, this.cfg.signature, reply);
    return { raw: buf.toString('base64url'), threadId: reply?.threadId ?? undefined };
  }

  async draft(m: OutgoingMail) {
    const r = await gfetch<{ id: string }>(this.address, `${GM}/drafts`, { method: 'POST', body: JSON.stringify({ message: await this.raw(m) }) });
    return r.id;
  }

  async send(m: OutgoingMail) {
    const r = await gfetch<{ id: string }>(this.address, `${GM}/messages/send`, { method: 'POST', body: JSON.stringify(await this.raw(m)) });
    return r.id;
  }

  async listSent(opts: SentQuery): Promise<SentMail[]> {
    // after: takes seconds since the epoch, so the cut-off is exact rather than whole days.
    const q = opts.after ? `in:sent after:${Math.floor(opts.after / 1000)}` : `in:sent newer_than:${Math.max(1, Math.round(opts.sinceDays))}d`;
    const ids = await gfetch<{ messages?: Array<{ id: string }> }>(this.address, `${GM}/messages?maxResults=${Math.min(100, opts.limit ?? 40)}&q=${encodeURIComponent(q)}`);
    const out: SentMail[] = [];
    for (const { id } of ids.messages ?? []) {
      if (opts.skip?.(id)) continue;
      const m = await gfetch<GmailMsg>(this.address, `${GM}/messages/${id}?format=full`);
      const { text } = extractBody(m.payload);
      out.push({
        id,
        threadId: m.threadId,
        rfcMessageId: header(m, 'Message-ID') || header(m, 'Message-Id') || null,
        to: [header(m, 'To'), header(m, 'Cc')].filter(Boolean).join(', '),
        subject: header(m, 'Subject') || '(no subject)',
        date: Number(m.internalDate) || Date.parse(header(m, 'Date')) || Date.now(),
        text: text.slice(0, 6000),
      });
    }
    return out;
  }

  async hasReply(q: ReplyQuery): Promise<ReplyState> {
    let msgs: GmailMsg[];
    try {
      let threadId = q.threadId;
      if (!threadId) threadId = (await gfetch<GmailMsg>(this.address, `${GM}/messages/${encodeURIComponent(q.messageId)}?format=minimal`)).threadId;
      const hdrs = ['From', 'Subject', 'Message-ID', ...CLASSIFY_HEADERS].map((h) => `metadataHeaders=${encodeURIComponent(h)}`).join('&');
      msgs = (await gfetch<{ messages?: GmailMsg[] }>(this.address, `${GM}/threads/${encodeURIComponent(threadId)}?format=metadata&${hdrs}`)).messages ?? [];
    } catch (e) {
      // The sent message (or its whole thread) was deleted: nothing left to wait on.
      if (isGoogleNotFound(e)) return 'missing';
      throw e;
    }
    const me = this.address.trim().toLowerCase();
    const original = msgs.find((m) => m.id === q.messageId);
    let superseded = false;
    let bounced = false;
    for (const m of msgs) {
      if (m.id === q.messageId || m.labelIds?.includes('DRAFT')) continue;
      if (!(Number(m.internalDate) > q.sentAt + 1000)) continue;
      const get = (name: string) => header(m, name) || (name === 'content-type' ? (m.payload?.mimeType ?? '') : '');
      // Another copy of the same message (e.g. echoed back by a mailing list or group).
      if (q.rfcMessageId && get('Message-ID') === q.rfcMessageId) continue;
      // The user's own mail carries SENT, whichever alias or group address it went out under.
      if (m.labelIds?.includes('SENT') || (me && emailsIn(get('From')).includes(me))) {
        superseded = true;
        continue;
      }
      const kind = classifyIncoming((name) => get(name));
      if (kind === 'human') return 'replied';
      if (kind === 'bounce') bounced = true;
    }
    if (!original || original.labelIds?.includes('TRASH')) return 'missing';
    if (superseded) return 'superseded';
    return bounced ? 'bounced' : false;
  }

  async hasReplies(qs: ReplyQuery[]): Promise<Array<ReplyState | Error>> {
    const out: Array<ReplyState | Error> = [];
    for (const q of qs) out.push(await this.hasReply(q).catch((e: unknown) => (e instanceof Error ? e : new Error(String(e)))));
    return out;
  }
}

// ─── IMAP + SMTP ────────────────────────────────────────────────────────────

class ImapAccount implements MailAccount {
  constructor(readonly cfg: AccountConfig & { profileId: string }) {}
  get address() {
    return this.cfg.email ?? this.cfg.username ?? '';
  }

  private async creds() {
    const pass = await resolveRef(this.cfg.password);
    if (!pass) throw new Error(`No password saved for ${this.cfg.label ?? this.cfg.id} — add it in Connections.`);
    this.smtpAuth = { user: this.cfg.username ?? this.address, pass };
    return this.smtpAuth;
  }

  private async withClient<T>(fn: (c: ImapFlow) => Promise<T>): Promise<T> {
    if (!this.cfg.imap?.host) throw new Error(`imap.host missing for ${this.cfg.id}`);
    const c = new ImapFlow({
      host: this.cfg.imap.host,
      port: this.cfg.imap.port ?? 993,
      secure: this.cfg.imap.secure ?? true,
      // Without SSL from the start, upgrade with STARTTLS and refuse to send the password unencrypted.
      doSTARTTLS: (this.cfg.imap.secure ?? true) ? undefined : true,
      auth: await this.creds(),
      logger: false,
      connectionTimeout: 15_000,
      greetingTimeout: 15_000,
      socketTimeout: 60_000,
    });
    await c.connect();
    try {
      return await fn(c);
    } finally {
      await c.logout().catch(() => undefined);
    }
  }

  /** Really signs in to IMAP and SMTP, so a wrong password or server shows up right away. */
  async ready() {
    try {
      const unseen = await this.withClient(async (c) => { const st = await c.status('INBOX', { unseen: true }); return st ? (st.unseen ?? 0) : 0; }).catch((e) => {
        throw new Error(friendlyMailError(e, 'incoming', this.cfg.imap?.host));
      });
      await this.smtp()
        .verify()
        .catch(async (e) => {
          throw new Error(friendlyMailError(e, 'outgoing', this.cfg.smtp?.host));
        });
      return { ok: true, detail: `${this.address} · ${unseen} unread` };
    } catch (e) {
      return { ok: false, detail: e instanceof Error ? e.message : String(e) };
    }
  }

  private smtpAuth: { user: string; pass: string } | null = null;
  private smtp() {
    if (!this.cfg.smtp?.host) throw new Error('Outgoing (SMTP) server is missing — edit it in Connections.');
    return nodemailer.createTransport({
      host: this.cfg.smtp.host,
      port: this.cfg.smtp.port ?? 587,
      secure: this.cfg.smtp.secure ?? false,
      // Port 587 and friends: STARTTLS is required, so the password and mail never go out in the clear.
      requireTLS: !(this.cfg.smtp.secure ?? false),
      auth: this.smtpAuth ?? undefined,
      connectionTimeout: 15_000,
      greetingTimeout: 15_000,
    });
  }

  async list(opts: { query?: string; unreadOnly?: boolean; limit?: number; sinceDays?: number }) {
    return this.withClient(async (c) => {
      const lock = await c.getMailboxLock('INBOX');
      try {
        const criteria: Record<string, unknown> = {};
        if (opts.unreadOnly) criteria.seen = false;
        if (opts.sinceDays) criteria.since = new Date(Date.now() - opts.sinceDays * 86400_000);
        if (opts.query) criteria.or = [{ subject: opts.query }, { from: opts.query }, { body: opts.query }];
        const found = await c.search(Object.keys(criteria).length ? criteria : { all: true }, { uid: true });
        const uids = (Array.isArray(found) ? found : []).slice(-(Math.min(50, opts.limit ?? 15))).reverse();
        const out: MailSummary[] = [];
        if (!uids.length) return out;
        for await (const m of c.fetch(uids.join(','), { envelope: true, flags: true, uid: true, bodyStructure: false }, { uid: true })) {
          const env = m.envelope;
          out.push({
            id: String(m.uid),
            threadId: null,
            from: env?.from?.map((a) => (a.name ? `${a.name} <${a.address}>` : a.address)).join(', ') ?? '',
            to: env?.to?.map((a) => a.address).join(', ') ?? '',
            subject: env?.subject ?? '(no subject)',
            date: env?.date ? new Date(env.date).toISOString() : '',
            snippet: '',
            unread: !m.flags?.has('\\Seen'),
            important: !!m.flags?.has('\\Flagged'),
          });
        }
        return out.sort((a, b) => Number(b.id) - Number(a.id));
      } finally {
        lock.release();
      }
    });
  }

  async read(id: string): Promise<MailFull> {
    return this.withClient(async (c) => {
      const lock = await c.getMailboxLock('INBOX');
      try {
        const m = await c.fetchOne(id, { source: true, flags: true, uid: true }, { uid: true });
        if (!m || !m.source) throw new Error(`Message ${id} not found`);
        const p = await simpleParser(m.source);
        return {
          id,
          threadId: null,
          from: addr(p.from),
          to: addr(p.to),
          cc: addr(p.cc),
          subject: p.subject ?? '(no subject)',
          date: p.date?.toISOString() ?? '',
          snippet: truncate((p.text ?? '').replace(/\s+/g, ' '), 200),
          unread: !m.flags?.has('\\Seen'),
          important: !!m.flags?.has('\\Flagged'),
          body: p.text ?? stripHtml(typeof p.html === 'string' ? p.html : ''),
          messageId: p.messageId ?? null,
          references: Array.isArray(p.references) ? p.references.join(' ') : (p.references ?? null),
          attachments: p.attachments.map((a) => ({ filename: a.filename ?? 'attachment', mime: a.contentType, size: a.size })),
        };
      } finally {
        lock.release();
      }
    });
  }

  async draft(m: OutgoingMail) {
    const reply = m.inReplyTo ? await this.read(m.inReplyTo) : null;
    const raw = await compose(this.address, m, this.cfg.signature, reply);
    return this.withClient(async (c) => {
      const boxes = await c.list();
      const drafts = boxes.find((b) => b.specialUse === '\\Drafts')?.path ?? 'Drafts';
      const r = await c.append(drafts, raw, ['\\Draft', '\\Seen']);
      return r && typeof r === 'object' && 'uid' in r ? `${drafts}:${r.uid}` : drafts;
    });
  }

  async send(m: OutgoingMail) {
    if (!this.cfg.smtp?.host) throw new Error(`smtp.host missing for ${this.cfg.id}`);
    const reply = m.inReplyTo ? await this.read(m.inReplyTo) : null;
    await this.creds();
    const t = this.smtp();
    const body = this.cfg.signature && !m.signed && !m.body.includes(this.cfg.signature.trim()) ? `${m.body.trimEnd()}\n\n${this.cfg.signature}` : m.body;
    const info = await t.sendMail({
      from: this.address,
      to: m.to,
      cc: m.cc,
      bcc: m.bcc,
      subject: m.subject,
      text: body,
      inReplyTo: reply?.messageId ?? undefined,
      references: reply ? [reply.references, reply.messageId].filter(Boolean).join(' ') || undefined : undefined,
    });
    return info.messageId;
  }

  async listSent(opts: SentQuery): Promise<SentMail[]> {
    return this.withClient(async (c) => {
      const sent = sentFolder(await c.list());
      if (!sent) return [];
      const lock = await c.getMailboxLock(sent, { readOnly: true });
      try {
        // SINCE only compares dates (in the server's time zone): look a day further back; callers filter on the exact time.
        const from = opts.after ? opts.after - DAY : Date.now() - opts.sinceDays * DAY;
        const found = await c.search({ since: new Date(from) }, { uid: true });
        const uids = (Array.isArray(found) ? found : []).slice(-(opts.limit ?? 40));
        if (!uids.length) return [];
        // Collect first: no other IMAP command may run while a fetch is streaming.
        const todo: Array<{ uid: number; arrived: number | null }> = [];
        for await (const m of c.fetch(uids.join(','), { envelope: true, internalDate: true, uid: true }, { uid: true })) {
          // A missing Message-ID comes back as '' (not undefined), so `??` wouldn't catch it.
          if (opts.skip?.(m.envelope?.messageId || `uid:${m.uid}`)) continue;
          const arrived = m.internalDate ? new Date(m.internalDate).getTime() : NaN;
          todo.push({ uid: m.uid, arrived: Number.isFinite(arrived) ? arrived : null });
        }
        const out: SentMail[] = [];
        for (const { uid, arrived } of todo) {
          const m = await c.fetchOne(String(uid), { source: true, uid: true }, { uid: true });
          if (!m || !m.source) continue;
          const p = await simpleParser(m.source);
          const dated = p.date?.getTime();
          out.push({
            id: p.messageId || `uid:${uid}`,
            threadId: null,
            rfcMessageId: p.messageId || null,
            to: [addr(p.to), addr(p.cc)].filter(Boolean).join(', '),
            subject: p.subject || '(no subject)',
            date: dated && Number.isFinite(dated) ? dated : (arrived ?? Date.now()),
            text: (p.text || stripHtml(typeof p.html === 'string' ? p.html : '')).slice(0, 6000),
          });
        }
        return out;
      } finally {
        lock.release();
      }
    });
  }

  async hasReply(q: ReplyQuery): Promise<ReplyState> {
    const [r] = await this.hasReplies([q]);
    if (r instanceof Error) throw r;
    return r ?? false;
  }

  /** Checks every follow-up over one IMAP connection. */
  async hasReplies(qs: ReplyQuery[]): Promise<Array<ReplyState | Error>> {
    const out: Array<ReplyState | Error> = qs.map(() => false);
    const items: ThreadItem[] = [];
    qs.forEach((q, i) => {
      const id = rfcIdOf(q);
      if (id) items.push({ i, id, key: id.toLowerCase(), sentAt: q.sentAt });
    });
    if (!items.length) return out;
    const mine = new Set([this.cfg.email, this.cfg.username].flatMap((s) => emailsIn(s)));
    const st = new Map(items.map((x) => [x.i, { replied: false, superseded: false, bounced: false }]));
    const about = (h: ThreadHit) => items.filter((x) => h.messageId !== x.key && h.refs.includes(x.key));
    try {
      await this.withClient(async (c) => {
        const boxes = await c.list();
        // 1. The user's own later messages in the thread (Sent). Best effort: without it, own mail is still told apart by From.
        const ownIds = new Set<string>();
        const sent = sentFolder(boxes);
        if (sent) {
          const hits = await threadHits(c, sent, items).catch(() => [] as ThreadHit[]);
          for (const h of hits) {
            if (h.messageId) ownIds.add(h.messageId);
            for (const x of about(h)) st.get(x.i)!.superseded = true;
          }
        }
        // 2. Replies, wherever they were filed. The first folder (INBOX, or All Mail) must work; the rest are best effort.
        const folders = replyFolders(boxes);
        for (const [n, path] of folders.entries()) {
          let hits: ThreadHit[];
          try {
            hits = await threadHits(c, path, items);
          } catch (e) {
            if (n === 0) throw e;
            continue;
          }
          for (const h of hits) {
            const own = (!!h.messageId && ownIds.has(h.messageId)) || h.from.some((a) => mine.has(a));
            const kind = own ? 'own' : classifyIncoming(h.get);
            for (const x of about(h)) {
              const s = st.get(x.i)!;
              if (kind === 'own') s.superseded = true;
              else if (kind === 'human') s.replied = true;
              else if (kind === 'bounce') s.bounced = true;
            }
          }
        }
        // 3. Bounces mostly quote the original in their body, not in In-Reply-To/References.
        const open = items.filter((x) => !st.get(x.i)!.replied && !st.get(x.i)!.bounced);
        const bounced = await bounceHits(c, open).catch(() => new Set<number>());
        for (const i of bounced) st.get(i)!.bounced = true;
      });
    } catch (e) {
      const err = e instanceof Error ? e : new Error(String(e));
      for (const x of items) out[x.i] = err;
      return out;
    }
    for (const x of items) {
      const s = st.get(x.i)!;
      out[x.i] = s.replied ? 'replied' : s.superseded ? 'superseded' : s.bounced ? 'bounced' : false;
    }
    return out;
  }
}

interface ThreadItem {
  /** Index in the caller's list. */
  i: number;
  /** Message-ID, as sent (with angle brackets). */
  id: string;
  key: string;
  sentAt: number;
}

interface ThreadHit {
  /** Lower-cased Message-ID of the hit. */
  messageId: string;
  /** Lower-cased In-Reply-To + References. */
  refs: string;
  /** Lower-cased From addresses. */
  from: string[];
  get: (name: string) => string;
}

/** Messages in `path` whose In-Reply-To or References name one of `items` (searched ten at a time). */
async function threadHits(c: ImapFlow, path: string, items: ThreadItem[]): Promise<ThreadHit[]> {
  const lock = await c.getMailboxLock(path, { readOnly: true });
  try {
    const uids = new Set<number>();
    for (let k = 0; k < items.length; k += 10) {
      const chunk = items.slice(k, k + 10);
      const since = new Date(Math.min(...chunk.map((x) => x.sentAt)) - DAY);
      const or = chunk.flatMap((x): SearchObject[] => [{ header: { 'in-reply-to': x.id } }, { header: { references: x.id } }]);
      const found = await c.search({ since, or }, { uid: true });
      for (const u of Array.isArray(found) ? found : []) uids.add(u);
    }
    if (!uids.size) return [];
    const list = [...uids].sort((a, b) => a - b).slice(-300);
    const hits: ThreadHit[] = [];
    for await (const m of c.fetch(list.join(','), { uid: true, envelope: true, headers: ['References', ...CLASSIFY_HEADERS] }, { uid: true })) {
      const env = m.envelope;
      const h = parseHeaderLines(m.headers);
      const fromText = (env?.from ?? []).map((a) => `${a.name ?? ''} <${a.address ?? ''}>`).join(', ');
      hits.push({
        messageId: (env?.messageId || '').toLowerCase(),
        refs: `${env?.inReplyTo || ''} ${h.get('references') ?? ''}`.toLowerCase(),
        from: (env?.from ?? []).map((a) => (a.address ?? '').toLowerCase()).filter(Boolean),
        get: (name) => {
          const k = name.toLowerCase();
          if (k === 'from') return fromText;
          if (k === 'subject') return env?.subject ?? '';
          return h.get(k) ?? '';
        },
      });
    }
    return hits;
  } finally {
    lock.release();
  }
}

/** Bounce notices in INBOX that quote one of `items` (indexes of the items that bounced). */
async function bounceHits(c: ImapFlow, items: ThreadItem[]): Promise<Set<number>> {
  const out = new Set<number>();
  if (!items.length) return out;
  const lock = await c.getMailboxLock('INBOX', { readOnly: true });
  try {
    const since = new Date(Math.min(...items.map((x) => x.sentAt)) - DAY);
    const or: SearchObject[] = [
      { from: 'mailer-daemon' },
      { from: 'postmaster' },
      { subject: 'Undeliverable' },
      { subject: 'Undelivered Mail' },
      { subject: 'Delivery Status Notification' },
      { subject: 'Mail delivery failed' },
      { subject: 'failure notice' },
    ];
    const found = await c.search({ since, or }, { uid: true });
    const uids = (Array.isArray(found) ? found : []).slice(-20);
    if (!uids.length) return out;
    for await (const m of c.fetch(uids.join(','), { uid: true, envelope: true, source: { maxLength: 128_000 } }, { uid: true })) {
      if (!m.source) continue;
      const raw = m.source.toString('latin1');
      const top = parseHeaderLines(Buffer.from(raw.split(/\r?\n\r?\n/)[0] ?? '', 'latin1'));
      const fromText = (m.envelope?.from ?? []).map((a) => `${a.name ?? ''} <${a.address ?? ''}>`).join(', ');
      const kind = classifyIncoming((name) => {
        const k = name.toLowerCase();
        return k === 'from' ? fromText : k === 'subject' ? (m.envelope?.subject ?? '') : (top.get(k) ?? '');
      });
      if (kind !== 'bounce') continue;
      const body = raw.toLowerCase();
      for (const x of items) if (body.includes(x.key)) out.add(x.i);
    }
  } finally {
    lock.release();
  }
  return out;
}

/** Turn IMAP/SMTP library errors into something a person can act on. */
export function friendlyMailError(e: unknown, side: 'incoming' | 'outgoing', host: string | undefined): string {
  const err = e as { code?: string; authenticationFailed?: boolean; responseText?: string; responseCode?: number; message?: string };
  const msg = `${err?.message ?? ''} ${err?.responseText ?? ''}`;
  const where = side === 'incoming' ? 'Incoming (IMAP)' : 'Outgoing (SMTP)';
  if (/No password saved/.test(msg)) return err.message!;
  if (err?.authenticationFailed || err?.code === 'EAUTH' || /AUTHENTICATIONFAILED|Invalid credentials|authentication failed|535|LOGIN failed|auth/i.test(msg))
    return 'Wrong email or password. Most providers need an app password here, not your normal password.';
  if (err?.code === 'ENOTFOUND' || err?.code === 'EDNS' || /ENOTFOUND|getaddrinfo/i.test(msg)) return `${where} server “${host}” wasn’t found — check the spelling.`;
  if (/ECONNREFUSED|ETIMEDOUT|ETIMEOUT|timed? ?out|ECONNRESET/i.test(`${err?.code} ${msg}`)) return `Couldn’t reach the ${side} server ${host ?? ''} — check the server and port.`;
  if (/STARTTLS|requireTLS|doesn.t support (TLS|STARTTLS)/i.test(msg))
    return `${where}: the server doesn’t offer an encrypted connection on this port, so Clara won’t send your password over it. Use the SSL port (993 for IMAP, 465 for SMTP) with SSL on.`;
  if (/certificate|SSL|TLS|wrong version number/i.test(msg))
    return `${where}: secure connection failed — check the SSL switch matches the port (993 and 465 use SSL from the start; 143 and 587 switch to it with STARTTLS).`;
  return `${where}: ${(err?.message ?? String(e)).slice(0, 200)}`;
}

// ─── Outlook (Microsoft Graph) ──────────────────────────────────────────────

interface GraphAddress {
  emailAddress?: { name?: string; address?: string };
}

interface GraphMsg {
  id: string;
  conversationId?: string;
  internetMessageId?: string;
  from?: GraphAddress;
  toRecipients?: GraphAddress[];
  ccRecipients?: GraphAddress[];
  subject?: string;
  receivedDateTime?: string;
  sentDateTime?: string;
  bodyPreview?: string;
  body?: { contentType?: string; content?: string };
  isRead?: boolean;
  isDraft?: boolean;
  importance?: string;
  hasAttachments?: boolean;
  parentFolderId?: string;
  internetMessageHeaders?: Array<{ name: string; value: string }>;
}

const SUMMARY_FIELDS = 'id,conversationId,internetMessageId,from,toRecipients,subject,receivedDateTime,bodyPreview,isRead,importance';
const TEXT_BODY = 'outlook.body-content-type="text"';

const who = (r: GraphAddress | undefined) => {
  const e = r?.emailAddress;
  if (!e?.address) return e?.name ?? '';
  return e.name && e.name.toLowerCase() !== e.address.toLowerCase() ? `${e.name} <${e.address}>` : e.address;
};
const whoList = (rs: GraphAddress[] | undefined) => (rs ?? []).map(who).filter(Boolean).join(', ');
const recipients = (list: string[] | undefined) => (list ?? []).filter(Boolean).map((address) => ({ emailAddress: { address } }));
const odataString = (s: string) => `'${s.replace(/'/g, "''")}'`;

/**
 * Gmail-style search words the agent tends to use, turned into what Outlook's search understands. Words Outlook has
 * no filter for (is:unread, newer_than:) become the list options instead.
 */
export function outlookQuery(q: string | undefined): { search: string; unread: boolean; sinceDays: number | null; after: number | null; before: number | null } {
  let s = ` ${q ?? ''} `;
  let unread = false;
  let sinceDays: number | null = null;
  let after: number | null = null;
  let before: number | null = null;
  const UNIT: Record<string, number> = { d: 1, w: 7, m: 30, y: 365 };
  const day = (y: string, m: string, d: string) => new Date(Number(y), Number(m) - 1, Number(d)).getTime();
  s = s.replace(/\s(is:unread)(?=\s)/gi, () => ((unread = true), ' '));
  s = s.replace(/\s(?:newer_than|after):(\d+)([dwmy])(?=\s)/gi, (_m, n: string, u: string) => ((sinceDays = Number(n) * UNIT[u.toLowerCase()]!), ' '));
  s = s.replace(/\solder_than:(\d+)([dwmy])(?=\s)/gi, (_m, n: string, u: string) => ((before = Date.now() - Number(n) * UNIT[u.toLowerCase()]! * DAY), ' '));
  // after:2026/12/01 and before:2026-12-05 (Gmail's date form): after is from the start of that day, before is up to it.
  s = s.replace(/\s(after|before):(\d{4})[/-](\d{1,2})[/-](\d{1,2})(?=\s)/gi, (_m, k: string, y: string, mo: string, d: string) => {
    if (k.toLowerCase() === 'after') after = day(y, mo, d);
    else before = day(y, mo, d);
    return ' ';
  });
  // Gmail folders and labels mean nothing to Outlook's search: leave them out rather than search for the word.
  s = s.replace(/\s(?:in:inbox|is:read|-in:chats|in:anywhere|is:important|is:starred|category:\S+|label:\S+|in:\S+)(?=\s)/gi, ' ');
  s = s.replace(/\shas:attachments?(?=\s)/gi, ' hasattachments:true ');
  return { search: s.replace(/\s+/g, ' ').trim(), unread, sinceDays, after, before };
}

class OutlookAccount implements MailAccount {
  private deletedFolder: Promise<string | null> | null = null;
  constructor(readonly cfg: AccountConfig & { profileId: string }) {}
  get address() {
    return this.cfg.email ?? '';
  }

  async ready() {
    if (!this.cfg.email) return { ok: false, detail: 'Add the Microsoft address for this account in Connections' };
    if (!(await hasMicrosoftToken(this.cfg.email))) return { ok: false, detail: 'Waiting for Microsoft sign-in', needsAuth: true };
    try {
      await msfetch(this.address, '/me/mailFolders/inbox?$select=id');
      return { ok: true, detail: this.cfg.email };
    } catch (e) {
      return { ok: false, detail: e instanceof Error ? e.message : String(e), needsAuth: e instanceof MicrosoftAuthError };
    }
  }

  private summary(m: GraphMsg): MailSummary {
    return {
      id: m.id,
      threadId: m.conversationId ?? null,
      from: who(m.from),
      to: whoList(m.toRecipients),
      subject: m.subject || '(no subject)',
      date: m.receivedDateTime ?? m.sentDateTime ?? '',
      snippet: m.bodyPreview ?? '',
      unread: m.isRead === false,
      important: m.importance === 'high',
    };
  }

  async list(opts: { query?: string; unreadOnly?: boolean; limit?: number; sinceDays?: number }) {
    const lim = Math.min(50, opts.limit ?? 15);
    const q = outlookQuery(opts.query);
    const unread = !!opts.unreadOnly || q.unread;
    const since = opts.sinceDays ?? q.sinceDays;
    const after = Math.max(since ? Date.now() - since * DAY : 0, q.after ?? 0);
    const before = q.before;
    if (q.search) {
      // Outlook can't filter or sort a search, so filter what it finds (newest first already).
      const p = new URLSearchParams({ $search: `"${q.search.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`, $top: String(Math.min(100, lim * 3)), $select: SUMMARY_FIELDS });
      const r = await msfetch<{ value?: GraphMsg[] }>(this.address, `/me/mailFolders/inbox/messages?${p}`);
      return (r.value ?? [])
        .filter((m) => {
          const at = Date.parse(m.receivedDateTime ?? '');
          return (!unread || m.isRead === false) && (!after || at >= after) && (!before || at < before);
        })
        .slice(0, lim)
        .map((m) => this.summary(m));
    }
    // A sort needs its property first in the filter, so there always is a receivedDateTime condition.
    const filter = [
      `receivedDateTime ge ${new Date(after).toISOString()}`,
      before ? `receivedDateTime lt ${new Date(before).toISOString()}` : '',
      unread ? 'isRead eq false' : '',
    ]
      .filter(Boolean)
      .join(' and ');
    const p = new URLSearchParams({ $top: String(lim), $select: SUMMARY_FIELDS, $filter: filter, $orderby: 'receivedDateTime desc' });
    const r = await msfetch<{ value?: GraphMsg[] }>(this.address, `/me/mailFolders/inbox/messages?${p}`);
    return (r.value ?? []).map((m) => this.summary(m));
  }

  /** A message by Outlook id, or by its Message-ID header (<…@…>, what send() hands back). */
  private async find(id: string, select: string): Promise<GraphMsg> {
    if (!id.startsWith('<')) return msfetch<GraphMsg>(this.address, `/me/messages/${encodeURIComponent(id)}?$select=${select}`, { prefer: [TEXT_BODY] });
    const p = new URLSearchParams({ $filter: `internetMessageId eq ${odataString(id)}`, $select: select, $top: '5' });
    const r = await msfetch<{ value?: GraphMsg[] }>(this.address, `/me/messages?${p}`, { prefer: [TEXT_BODY] });
    const m = (r.value ?? []).find((x) => !x.isDraft) ?? r.value?.[0];
    if (!m) throw new Error('Microsoft couldn’t find that item (it may have been deleted or moved).');
    return m;
  }

  async read(id: string): Promise<MailFull> {
    const m = await this.find(id, `${SUMMARY_FIELDS},ccRecipients,body,hasAttachments,internetMessageHeaders`);
    const header = (name: string) => m.internetMessageHeaders?.find((h) => h.name.toLowerCase() === name)?.value ?? '';
    let attachments: MailFull['attachments'] = [];
    if (m.hasAttachments) {
      const r = await msfetch<{ value?: Array<{ name?: string; contentType?: string; size?: number; isInline?: boolean }> }>(
        this.address,
        `/me/messages/${encodeURIComponent(m.id)}/attachments?$select=name,contentType,size,isInline`,
      );
      attachments = (r.value ?? []).filter((x) => !x.isInline).map((x) => ({ filename: x.name ?? 'attachment', mime: x.contentType ?? '', size: x.size ?? 0 }));
    }
    const content = m.body?.content ?? '';
    return {
      ...this.summary(m),
      cc: whoList(m.ccRecipients),
      body: m.body?.contentType?.toLowerCase() === 'html' ? stripHtml(content) : content,
      messageId: m.internetMessageId ?? null,
      references: header('references') || null,
      attachments,
    };
  }

  private withSignature(body: string, signed = false) {
    const sig = this.cfg.signature;
    return sig && !signed && !body.includes(sig.trim()) ? `${body.trimEnd()}\n\n${sig}` : body;
  }

  /** A draft in Outlook's Drafts folder; a reply is made from the original, so it stays in the conversation. */
  private async makeDraft(m: OutgoingMail): Promise<GraphMsg> {
    if (m.inReplyTo) {
      const original = await this.find(m.inReplyTo, 'id');
      // The text goes in as the reply's comment, above the quoted original, like a reply typed in Outlook.
      return msfetch<GraphMsg>(this.address, `/me/messages/${encodeURIComponent(original.id)}/createReply`, {
        method: 'POST',
        body: JSON.stringify({
          message: { toRecipients: recipients(m.to), ccRecipients: recipients(m.cc), bccRecipients: recipients(m.bcc), ...(m.subject ? { subject: m.subject } : {}) },
          comment: this.withSignature(m.body, m.signed),
        }),
      });
    }
    return msfetch<GraphMsg>(this.address, '/me/messages', {
      method: 'POST',
      body: JSON.stringify({
        subject: m.subject,
        body: { contentType: 'Text', content: this.withSignature(m.body, m.signed) },
        toRecipients: recipients(m.to),
        ccRecipients: recipients(m.cc),
        bccRecipients: recipients(m.bcc),
      }),
    });
  }

  async draft(m: OutgoingMail) {
    return (await this.makeDraft(m)).id;
  }

  /**
   * Sends via a draft, so the sent message keeps the draft's Message-ID — which is the id handed back (and what
   * listSent reports), so follow-up tracking matches it however Outlook files the sent copy.
   */
  async send(m: OutgoingMail) {
    const d = await this.makeDraft(m);
    await msfetch(this.address, `/me/messages/${encodeURIComponent(d.id)}/send`, { method: 'POST' });
    if (d.internetMessageId) return d.internetMessageId;
    const sent = await msfetch<GraphMsg>(this.address, `/me/messages/${encodeURIComponent(d.id)}?$select=internetMessageId`).catch(() => null);
    return sent?.internetMessageId ?? d.id;
  }

  async listSent(opts: SentQuery): Promise<SentMail[]> {
    const after = opts.after ?? Date.now() - Math.max(1, opts.sinceDays) * DAY;
    const p = new URLSearchParams({
      $filter: `sentDateTime ge ${new Date(after).toISOString()}`,
      $orderby: 'sentDateTime desc',
      $top: String(Math.min(100, opts.limit ?? 40)),
      $select: 'id,conversationId,internetMessageId,toRecipients,ccRecipients,subject,sentDateTime,body',
    });
    const r = await msfetch<{ value?: GraphMsg[] }>(this.address, `/me/mailFolders/sentitems/messages?${p}`, { prefer: [TEXT_BODY] });
    const out: SentMail[] = [];
    for (const m of r.value ?? []) {
      const id = m.internetMessageId ?? m.id;
      if (opts.skip?.(id)) continue;
      const content = m.body?.content ?? '';
      out.push({
        id,
        threadId: m.conversationId ?? null,
        rfcMessageId: m.internetMessageId ?? null,
        to: [whoList(m.toRecipients), whoList(m.ccRecipients)].filter(Boolean).join(', '),
        subject: m.subject || '(no subject)',
        date: Date.parse(m.sentDateTime ?? '') || Date.now(),
        text: (m.body?.contentType?.toLowerCase() === 'html' ? stripHtml(content) : content).slice(0, 6000),
      });
    }
    return out;
  }

  private deletedItems(): Promise<string | null> {
    this.deletedFolder ??= msfetch<{ id: string }>(this.address, '/me/mailFolders/deleteditems?$select=id')
      .then((f) => f.id)
      .catch(() => {
        this.deletedFolder = null;
        return null;
      });
    return this.deletedFolder;
  }

  async hasReply(q: ReplyQuery): Promise<ReplyState> {
    const rfc = q.rfcMessageId ?? (q.messageId.startsWith('<') ? q.messageId : null);
    let threadId = q.threadId;
    if (!threadId) {
      try {
        threadId = (await this.find(q.messageId, 'id,conversationId')).conversationId ?? null;
      } catch (e) {
        if (isGraphNotFound(e)) return 'missing';
        throw e;
      }
      if (!threadId) return 'missing';
    }
    const p = new URLSearchParams({
      $filter: `conversationId eq ${odataString(threadId)}`,
      $select: 'id,from,subject,receivedDateTime,internetMessageId,internetMessageHeaders,parentFolderId,isDraft',
      $top: '50',
    });
    const msgs = (await msfetch<{ value?: GraphMsg[] }>(this.address, `/me/messages?${p}`)).value ?? [];
    const me = this.address.trim().toLowerCase();
    const isOriginal = (m: GraphMsg) => m.id === q.messageId || (!!rfc && m.internetMessageId === rfc);
    const original = msgs.find((m) => isOriginal(m) && !m.isDraft);
    let superseded = false;
    let bounced = false;
    for (const m of msgs) {
      if (isOriginal(m) || m.isDraft) continue;
      if (!(Date.parse(m.receivedDateTime ?? '') > q.sentAt + 1000)) continue;
      const hdr = (name: string) => m.internetMessageHeaders?.find((h) => h.name.toLowerCase() === name.toLowerCase())?.value ?? '';
      const get = (name: string) => (name.toLowerCase() === 'from' ? hdr('from') || who(m.from) : name.toLowerCase() === 'subject' ? hdr('subject') || (m.subject ?? '') : hdr(name));
      if (me && (m.from?.emailAddress?.address ?? '').toLowerCase() === me) {
        superseded = true;
        continue;
      }
      const kind = classifyIncoming(get);
      if (kind === 'human') return 'replied';
      if (kind === 'bounce') bounced = true;
    }
    if (!original) return 'missing';
    const deleted = await this.deletedItems();
    if (deleted && original.parentFolderId === deleted) return 'missing';
    if (superseded) return 'superseded';
    return bounced ? 'bounced' : false;
  }

  async hasReplies(qs: ReplyQuery[]): Promise<Array<ReplyState | Error>> {
    const out: Array<ReplyState | Error> = [];
    for (const q of qs) out.push(await this.hasReply(q).catch((e: unknown) => (e instanceof Error ? e : new Error(String(e)))));
    return out;
  }
}

export function makeMailAccount(cfg: AccountConfig & { profileId: string }): MailAccount {
  if (cfg.type === 'gmail') return new GmailAccount(cfg);
  if (cfg.type === 'outlook') return new OutlookAccount(cfg);
  return new ImapAccount(cfg);
}
