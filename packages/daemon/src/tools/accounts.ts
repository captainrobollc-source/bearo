import type { CalendarPayload, EmailPayload } from '@dot/shared';
import { findAccountByName, profileName, type AccountConfig } from '../core/config.js';
import { fmtDateTime, fmtWhen, parseWhen, safeFileName, truncate } from '../core/util.js';
import { redact } from '../core/vault.js';
import { sensitiveFlags } from '../agent/permissions.js';
import { register, S, ok, fail, type Args, type Gate, type ToolContext, type ToolDef } from '../agent/tools.js';
import { connectors } from '../connectors/registry.js';
import type { CalEvent } from '../connectors/calendar.js';
import { signBody } from '../connectors/mail.js';
import { renderDraft, submissionFormat } from '../docs/drafts.js';
import { mdFragment, mdToText } from '../docs/markdown.js';
import { docs } from '../store/misc.js';
import { trackSent } from '../trackers/followups.js';

/**
 * Recipients as one address per entry: "a@x.com, b@y.com" in a single entry is two recipients (that is how the mail
 * library reads it too), so rules and approval cards must see two. Line breaks separate as well.
 */
const toList = (v: unknown): string[] =>
  (Array.isArray(v) ? v.map(String) : typeof v === 'string' ? [v] : [])
    .flatMap((s) => s.split(/[,;\r\n]+/))
    .map((s) => s.trim())
    .filter(Boolean);

/** The bare address in "Name <a@b.com>" or "a@b.com"; null when it isn't exactly one address. */
function bareAddress(s: string): string | null {
  const m = /<([^<>]+)>\s*$/.exec(s);
  const addr = (m ? m[1]! : s).trim();
  return /^[^\s@<>()",;:]+@[^\s@<>()",;:]+\.[^\s@<>()",;:]+$/.test(addr) ? addr.toLowerCase() : null;
}

function checkedRecipients(...lists: string[][]): string[] {
  const out: string[] = [];
  for (const s of lists.flat()) {
    const a = bareAddress(s);
    if (!a) throw new Error(`“${truncate(s, 80)}” isn’t an email address. Give one address per recipient.`);
    out.push(a);
  }
  return out;
}

function pick<T extends { cfg: AccountConfig & { profileId: string } }>(list: T[], account: string | undefined, ctx: ToolContext, what: string): T {
  const inScope = list.filter((x) => ctx.profiles.includes(x.cfg.profileId));
  if (account) {
    const a = findAccountByName(inScope, account);
    if (!a) throw new Error(`No ${what} account "${account}" in scope. Available: ${inScope.map((x) => x.cfg.id).join(', ') || 'none'}`);
    return a;
  }
  const byProfile = inScope.find((x) => x.cfg.profileId === ctx.profile) ?? inScope[0];
  if (!byProfile) throw new Error(`No ${what} account configured for ${ctx.profiles.map(profileName).join(', ')}.`);
  return byProfile;
}

const accountArg = (what: string) => S.str(`${what} account id (optional; defaults to the task profile's account)`);

/**
 * The mail account for a send or draft. A reply's message id only means something in the account it came from, so
 * with more than one account in scope a reply must say which (otherwise another account's message could be quoted).
 */
function mailAccount(a: Args, ctx: ToolContext) {
  const list = connectors.mailFor(ctx.profiles);
  if (a.in_reply_to && !a.account && list.filter((x) => ctx.profiles.includes(x.cfg.profileId)).length > 1) {
    throw new Error('This is a reply: set account to the account the original message is in (message ids only work within their own account).');
  }
  return pick(list, a.account, ctx, 'email');
}

// ─── Email ──────────────────────────────────────────────────────────────────

const emailList: ToolDef = {
  name: 'email_list',
  group: 'email',
  tier: 1,
  inChat: true,
  description: 'List recent inbox messages across the email accounts in scope (or one account). Supports Gmail search syntax for Gmail accounts and Outlook search (from:, subject:, hasattachments:true, OR, "phrases") for Outlook accounts.',
  parameters: S.obj({
    account: accountArg('Email'),
    query: S.str('Search query (Gmail syntax for Gmail, Outlook search for Outlook, plain text for IMAP)'),
    unread_only: S.bool('Only unread'),
    since_days: S.num('Only messages newer than N days'),
    limit: S.num('Max per account (default 15)'),
  }),
  available: (p) => connectors.mailFor(p).length > 0,
  title: (a) => (a.query ? `Searched email for “${truncate(a.query, 30)}”` : 'Checked email'),
  async run(a, ctx) {
    const accts = a.account ? [pick(connectors.mailFor(ctx.profiles), a.account, ctx, 'email')] : connectors.mailFor(ctx.profiles);
    const lines: string[] = [];
    const data: unknown[] = [];
    let unread = 0;
    let total = 0;
    for (const acct of accts) {
      try {
        const msgs = await acct.list({ query: a.query, unreadOnly: a.unread_only, sinceDays: a.since_days, limit: a.limit });
        connectors.markSynced(acct.cfg.id);
        total += msgs.length;
        unread += msgs.filter((m) => m.unread).length;
        lines.push(`## ${acct.cfg.id} <${acct.address}> (${profileName(acct.cfg.profileId)})`);
        for (const m of msgs)
          lines.push(`- id=${m.id} ${m.unread ? '[UNREAD] ' : ''}${m.important ? '[!] ' : ''}${m.date} · ${m.from} · ${m.subject}${m.snippet ? ` — ${truncate(m.snippet, 140)}` : ''}`);
        data.push({ account: acct.cfg.id, messages: msgs.map((m) => ({ id: m.id, from: m.from, subject: m.subject, date: m.date, unread: m.unread })) });
      } catch (e) {
        connectors.markError(acct.cfg.id, e);
        lines.push(`## ${acct.cfg.id}: ERROR ${e instanceof Error ? e.message : e}`);
      }
    }
    return ok(lines.join('\n') || 'No messages.', `${total} message${total === 1 ? '' : 's'}${unread ? `, ${unread} unread` : ''}`, data);
  },
};

const emailRead: ToolDef = {
  name: 'email_read',
  group: 'email',
  tier: 1,
  inChat: 'foreground',
  description: 'Read one email (full body, headers, attachment names).',
  parameters: S.obj({ account: accountArg('Email'), id: S.str('Message id from email_list') }, ['id']),
  available: (p) => connectors.mailFor(p).length > 0,
  title: () => 'Read an email',
  async run(a, ctx) {
    const acct = pick(connectors.mailFor(ctx.profiles), a.account, ctx, 'email');
    const m = await acct.read(a.id);
    return ok(
      `From: ${m.from}\nTo: ${m.to}${m.cc ? `\nCc: ${m.cc}` : ''}\nDate: ${m.date}\nSubject: ${m.subject}\nAttachments: ${
        m.attachments.map((x) => x.filename).join(', ') || 'none'
      }\n\n${truncate(m.body, 15_000)}`,
      truncate(m.subject, 60),
      { from: m.from, subject: m.subject, date: m.date },
    );
  },
};

const emailDraft: ToolDef = {
  name: 'email_draft',
  group: 'email',
  tier: 1,
  inChat: true,
  description:
    "Save a draft (reply or new message) in the account's Drafts folder — nothing is sent. Use the account's tone/signature. Prefer this when the user should review before sending.",
  parameters: S.obj(
    {
      account: accountArg('Email'),
      to: S.arr({ type: 'string' }, 'Recipients'),
      cc: S.arr({ type: 'string' }, 'Cc'),
      subject: S.str('Subject'),
      body: S.str('Plain-text body (signature is appended automatically)'),
      in_reply_to: S.str('Message id being replied to (threads the draft)'),
    },
    ['to', 'subject', 'body'],
  ),
  available: (p) => connectors.mailFor(p).length > 0,
  title: (a) => `Drafted “${truncate(a.subject ?? '', 40)}”`,
  async run(a, ctx) {
    const acct = mailAccount(a, ctx);
    const id = await acct.draft({ to: toList(a.to), cc: toList(a.cc), subject: a.subject, body: a.body, inReplyTo: a.in_reply_to });
    return ok(`Draft saved in ${acct.address} (draft id ${id}).`, `Saved to Drafts (${acct.cfg.id})`, { draftId: id, to: a.to, subject: a.subject });
  },
};

function emailGate(a: Args, ctx: ToolContext): Gate {
  const acct = mailAccount(a, ctx);
  const payload: EmailPayload = {
    account: acct.cfg.id,
    from: acct.address,
    to: toList(a.to),
    cc: toList(a.cc),
    bcc: toList(a.bcc),
    subject: a.subject ?? '',
    // The card shows the email exactly as it goes out, the account's signature included.
    body: signBody(String(a.body ?? ''), acct.cfg.signature),
    inReplyTo: a.in_reply_to ?? null,
  };
  if (!payload.to.length) throw new Error('An email needs at least one recipient.');
  // Everyone it goes to (To, Cc and Bcc): a rule about recipients is checked against all of them.
  payload.recipients = checkedRecipients(payload.to, payload.cc ?? [], payload.bcc ?? []);
  // Sensitive details (card or account numbers, IDs, passwords…) always need your own OK, whatever the rules say.
  const sensitive = sensitiveFlags(`${payload.subject}\n${payload.body}`).filter((f) => f.startsWith('sensitive:'));
  return {
    kind: 'email',
    title: `Send email to ${payload.to.join(', ')}`,
    summary: payload.subject,
    reason: sensitive.length
      ? `Sends an external email from your account. It contains ${sensitive.map((f) => f.slice(10).replace(/_/g, ' ')).join(', ')}, so no rule can approve it.`
      : 'Sends an external email from your account.',
    payload: payload as unknown as Record<string, unknown>,
    editable: ['to', 'cc', 'bcc', 'subject', 'body'],
    whitelistable: sensitive.length === 0,
    profileId: acct.cfg.profileId,
    // What was approved is what's sent: from the account on the card, the signed body, with nothing appended afterwards.
    args: { ...a, account: acct.cfg.id, body: payload.body, signed: true },
  };
}

const emailSend: ToolDef = {
  name: 'email_send',
  group: 'email',
  tier: 3,
  inChat: true,
  description: 'Send an email (or reply). Tier 3: the user sees the exact email and approves, edits or rejects it before it goes out.',
  parameters: S.obj(
    {
      account: accountArg('Email'),
      to: S.arr({ type: 'string' }, 'Recipients'),
      cc: S.arr({ type: 'string' }, 'Cc'),
      bcc: S.arr({ type: 'string' }, 'Bcc'),
      subject: S.str('Subject'),
      body: S.str('Plain-text body (signature appended automatically)'),
      in_reply_to: S.str('Message id being replied to'),
    },
    ['to', 'subject', 'body'],
  ),
  available: (p) => connectors.mailFor(p).length > 0,
  title: (a) => `Send “${truncate(a.subject ?? '', 40)}”`,
  gate: (a, ctx) => emailGate(a, ctx),
  // Only the fields the user changed come in; everything else stays as the agent wrote it.
  applyEdits: (args, p) => ({
    ...args,
    ...('to' in p ? { to: toList(p.to) } : {}),
    ...('cc' in p ? { cc: toList(p.cc) } : {}),
    ...('bcc' in p ? { bcc: toList(p.bcc) } : {}),
    ...('subject' in p ? { subject: p.subject } : {}),
    ...('body' in p ? { body: p.body } : {}),
  }),
  async run(a, ctx) {
    const acct = mailAccount(a, ctx);
    const id = await acct.send({ to: toList(a.to), cc: toList(a.cc), bcc: toList(a.bcc), subject: a.subject, body: a.body, inReplyTo: a.in_reply_to, signed: a.signed === true });
    let waiting = '';
    try {
      const f = trackSent(acct, { id, to: [...toList(a.to), ...toList(a.cc)].join(', '), subject: a.subject, body: a.body });
      if (f) waiting = ` Clara will nudge if there's no reply by ${new Date(f.remindAt).toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric' })}.`;
    } catch {
      /* follow-up tracking is best effort */
    }
    return ok(`Sent (message id ${id}).${waiting}`, `Sent to ${toList(a.to).join(', ')}`, { messageId: id });
  },
};

// ─── Calendar ───────────────────────────────────────────────────────────────

function fmtEvent(e: CalEvent, acct: string) {
  const when = e.allDay ? `${e.start} (all day)` : `${fmtDateTime(Date.parse(e.start))} – ${new Date(e.end).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' })}`;
  return `- [${acct}] id=${e.id} · ${when} · ${e.title}${e.location ? ` @ ${e.location}` : ''}${e.attendees.length ? ` · with ${e.attendees.slice(0, 5).join(', ')}` : ''}${e.busy ? '' : ' (free)'}`;
}

async function eventsInScope(ctx: ToolContext, from: Date, to: Date, account?: string) {
  const accts = account ? [pick(connectors.calendarsFor(ctx.profiles), account, ctx, 'calendar')] : connectors.calendarsFor(ctx.profiles);
  const out: Array<{ acct: string; e: CalEvent }> = [];
  const errors: string[] = [];
  for (const acct of accts) {
    try {
      for (const e of await acct.events(from, to)) out.push({ acct: acct.cfg.id, e });
      connectors.markSynced(acct.cfg.id);
    } catch (err) {
      connectors.markError(acct.cfg.id, err);
      errors.push(`${acct.cfg.id}: ${err instanceof Error ? err.message : err}`);
    }
  }
  out.sort((a, b) => a.e.start.localeCompare(b.e.start));
  return { events: out, errors };
}

const calendarEvents: ToolDef = {
  name: 'calendar_events',
  group: 'calendar',
  tier: 1,
  inChat: true,
  description: 'List events across all calendars in scope for a time range (default: next 7 days).',
  parameters: S.obj({ account: accountArg('Calendar'), from: S.str('ISO start (default now)'), to: S.str('ISO end'), days: S.num('Range length in days if `to` omitted') }),
  available: (p) => connectors.calendarsFor(p).length > 0,
  title: () => 'Checked calendar',
  async run(a, ctx) {
    const from = a.from ? parseWhen(a.from) : new Date();
    const to = a.to ? endOf(a.to) : new Date(from.getTime() + (a.days ?? 7) * 86400_000);
    const { events, errors } = await eventsInScope(ctx, from, to, a.account);
    return ok(
      [`Events ${from.toDateString()} → ${to.toDateString()}:`, ...events.map((x) => fmtEvent(x.e, x.acct)), ...errors.map((e) => `ERROR ${e}`)].join('\n'),
      `${events.length} event${events.length === 1 ? '' : 's'}`,
      events.map((x) => ({ account: x.acct, title: x.e.title, start: x.e.start, end: x.e.end })),
    );
  },
};

const calendarAvailability: ToolDef = {
  name: 'calendar_availability',
  group: 'calendar',
  tier: 1,
  inChat: true,
  description: 'Check real-time availability across all calendars in scope; returns busy blocks and free slots (within working hours) for a range. Use before proposing meeting times.',
  parameters: S.obj(
    {
      from: S.str('ISO start'),
      to: S.str('ISO end'),
      duration_minutes: S.num('Minimum slot length (default 30)'),
      day_start: S.str('Working day start HH:mm (default 08:00)'),
      day_end: S.str('Working day end HH:mm (default 20:00)'),
    },
    ['from', 'to'],
  ),
  available: (p) => connectors.calendarsFor(p).length > 0,
  title: () => 'Checked availability',
  async run(a, ctx) {
    const from = parseWhen(a.from);
    const to = endOf(a.to);
    const { events, errors } = await eventsInScope(ctx, from, to);
    const busy = events
      .filter((x) => x.e.busy && !x.e.allDay)
      .map((x) => [Date.parse(x.e.start), Date.parse(x.e.end)] as [number, number])
      .sort((x, y) => x[0] - y[0]);
    const merged: Array<[number, number]> = [];
    for (const b of busy) {
      const last = merged[merged.length - 1];
      if (last && b[0] <= last[1]) last[1] = Math.max(last[1], b[1]);
      else merged.push([...b]);
    }
    const dur = (a.duration_minutes ?? 30) * 60_000;
    const [sh, sm] = String(a.day_start ?? '08:00').split(':').map(Number);
    const [eh, em] = String(a.day_end ?? '20:00').split(':').map(Number);
    const free: Array<[number, number]> = [];
    for (let d = new Date(from); d < to; d.setDate(d.getDate() + 1)) {
      const dayStart = new Date(d);
      dayStart.setHours(sh ?? 8, sm ?? 0, 0, 0);
      const dayEnd = new Date(d);
      dayEnd.setHours(eh ?? 20, em ?? 0, 0, 0);
      let cur = Math.max(dayStart.getTime(), from.getTime());
      const end = Math.min(dayEnd.getTime(), to.getTime());
      for (const [bs, be] of merged) {
        if (be <= cur || bs >= end) continue;
        if (bs - cur >= dur) free.push([cur, bs]);
        cur = Math.max(cur, be);
      }
      if (end - cur >= dur) free.push([cur, end]);
      d.setHours(0, 0, 0, 0);
    }
    const f = (t: number) => fmtDateTime(t);
    return ok(
      `Busy:\n${merged.map(([s, e]) => `- ${f(s)} – ${f(e)}`).join('\n') || '- none'}\n\nFree (≥${a.duration_minutes ?? 30} min):\n${
        free.map(([s, e]) => `- ${f(s)} – ${f(e)}`).join('\n') || '- none'
      }${errors.length ? `\n\nErrors: ${errors.join('; ')}` : ''}`,
      `${free.length} free slot${free.length === 1 ? '' : 's'}`,
    );
  },
};

/** A bare date ("2026-12-05") is a whole day, whatever all_day says: there's no time to put it at. */
const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/;
const allDayArg = (a: Args): boolean | undefined => (DATE_ONLY.test(String(a.start ?? '').trim()) ? true : a.all_day);

function calGate(a: Args, ctx: ToolContext, action: 'create' | 'update' | 'delete'): Gate {
  const acct = pick(connectors.calendarsFor(ctx.profiles), a.account, ctx, 'calendar');
  const attendees = toList(a.attendees);
  const payload: CalendarPayload = {
    account: acct.cfg.id,
    // Left out, it goes on the account's own main calendar (see the connectors' create).
    calendar: a.calendar ?? 'main calendar',
    action,
    title: a.title ?? (action === 'delete' ? `Event ${a.event_id}` : ''),
    start: a.start ?? '',
    end: a.end ?? '',
    allDay: !!allDayArg(a),
    location: a.location,
    description: a.description,
    attendees,
  };
  return {
    kind: 'calendar',
    title: `${action === 'create' ? 'Add' : action === 'update' ? 'Change' : 'Delete'} “${payload.title}”${attendees.length ? ` and invite ${attendees.length}` : ''}`,
    summary: payload.start ? fmtWhen(payload.start) : String(a.event_id ?? ''),
    reason: attendees.length ? 'Sends calendar invitations to other people.' : action === 'delete' ? 'Deletes a calendar event.' : 'Changes your calendar.',
    payload: { ...payload, eventId: a.event_id ?? null } as unknown as Record<string, unknown>,
    editable: action === 'delete' ? [] : ['title', 'start', 'end', 'location', 'description', 'attendees'],
    whitelistable: action !== 'delete',
    profileId: acct.cfg.profileId,
    // The account on the card is the one used, even if accounts are added or renamed before it's approved.
    args: { ...a, account: acct.cfg.id },
  };
}

/**
 * A change to an existing event, shown against the event as it is now: its real title and time, and which guests
 * the new list adds and which it drops (they get cancellations), since "attendees" replaces the whole list.
 */
async function calUpdateGate(a: Args, ctx: ToolContext): Promise<Gate> {
  const g = calGate(a, ctx, 'update');
  const acct = pick(connectors.calendarsFor(ctx.profiles), a.account, ctx, 'calendar');
  const list = a.attendees === undefined ? null : toList(a.attendees);
  if (list && !acct.canChangeGuests) throw new Error("This calendar (CalDAV) can't change who's invited. Leave attendees out, or tell the user to change the guests themself.");
  const cur = await acct.get(String(a.event_id ?? '')).catch(() => null);
  if (!cur) {
    if (list) g.reason = 'Replaces the whole guest list (the current one couldn’t be read): anyone left out gets a cancellation.';
    return g;
  }
  const p = g.payload as Record<string, unknown>;
  p.title = a.title ?? cur.title;
  p.start = a.start ?? cur.start;
  p.end = a.end ?? cur.end;
  p.allDay = allDayArg(a) ?? cur.allDay;
  if (a.location === undefined && cur.location) p.location = cur.location;
  const low = (x: string) => x.toLowerCase();
  const added = list ? list.filter((x) => !cur.attendees.some((y) => low(y) === low(x))) : [];
  const removed = list ? cur.attendees.filter((x) => !list.some((y) => low(y) === low(x))) : [];
  p.attendees = list ?? cur.attendees;
  g.title = `Change “${p.title}”${added.length ? ` · invite ${added.length}` : ''}${removed.length ? ` · remove ${removed.length}` : ''}`;
  g.summary = fmtWhen(String(p.start));
  g.reason = [
    added.length ? `Invites ${added.join(', ')}.` : '',
    removed.length ? `Removes ${removed.join(', ')} from the event; they’ll get a cancellation.` : '',
    cur.attendees.length && !removed.length ? 'Guests are told about the change.' : '',
  ]
    .filter(Boolean)
    .join(' ') || 'Changes your calendar.';
  return g;
}

/** A delete, shown as the event really is (its title and time from the calendar, not from the request). */
async function calDeleteGate(a: Args, ctx: ToolContext): Promise<Gate> {
  const g = calGate({ ...a, title: undefined }, ctx, 'delete');
  const acct = pick(connectors.calendarsFor(ctx.profiles), a.account, ctx, 'calendar');
  const cur = await acct.get(String(a.event_id ?? '')).catch(() => null);
  const p = g.payload as Record<string, unknown>;
  if (!cur) {
    p.title = `Event ${a.event_id}`;
    g.title = `Delete event ${truncate(String(a.event_id ?? ''), 60)}`;
    g.reason = 'Deletes a calendar event. It couldn’t be read just now, so this card can only show its id.';
    return g;
  }
  p.title = cur.title;
  p.start = cur.start;
  p.end = cur.end;
  p.allDay = cur.allDay;
  p.location = cur.location ?? undefined;
  p.attendees = cur.attendees;
  g.title = `Delete “${cur.title}”`;
  g.summary = cur.allDay ? `${cur.start} (all day)` : fmtWhen(cur.start);
  g.reason = cur.attendees.length ? `Deletes the event; ${cur.attendees.length} guest${cur.attendees.length === 1 ? '' : 's'} may get a cancellation.` : 'Deletes a calendar event.';
  return g;
}

/** The end of a range: a bare date means through the end of that day. */
function endOf(s: string): Date {
  const d = parseWhen(s);
  return /^\d{4}-\d{2}-\d{2}$/.test(String(s).trim()) ? new Date(d.getFullYear(), d.getMonth(), d.getDate() + 1) : d;
}

/** Work the user started themself (a chat message, Telegram, a schedule they set up), not Clara's own background reviews. */
const USER_STARTED = new Set(['chat', 'telegram', 'schedule']);

/**
 * A plain event on the user's own default calendar, with no one invited, added because they asked: nothing leaves
 * their account and it's easy to delete, so it doesn't wait for approval. Background reviews and anything with
 * attendees, or on another calendar, still ask.
 */
export function ownBlock(a: Args, ctx: Pick<ToolContext, 'task'>): boolean {
  const cal = String(a.calendar ?? '').trim().toLowerCase();
  return toList(a.attendees).length === 0 && (!cal || /^(default|primary|main( calendar)?)$/.test(cal)) && USER_STARTED.has(ctx.task.origin);
}

const calEditFields = (args: Args, p: Record<string, unknown>): Args => ({
  ...args,
  title: p.title ?? args.title,
  start: p.start ?? args.start,
  end: p.end ?? args.end,
  location: p.location ?? args.location,
  description: p.description ?? args.description,
  attendees: p.attendees !== undefined ? toList(p.attendees) : args.attendees,
});

const calendarCreate: ToolDef = {
  name: 'calendar_create_event',
  group: 'calendar',
  // The gate decides: it asks for invites, other calendars and background work (see ownBlock).
  tier: 1,
  inChat: true,
  description:
    "Create a calendar event (e.g. block study time, add an appointment). With attendees it sends invitations and waits for approval. An event with no attendees on the user's own calendar is added right away when the user asked for it; from background work it waits for approval unless a Custom Rule pre-approves it.",
  parameters: S.obj(
    {
      account: accountArg('Calendar'),
      calendar: S.str('Calendar id/name (optional)'),
      title: S.str('Title'),
      start: S.str('ISO start (or YYYY-MM-DD for all-day)'),
      end: S.str('ISO end'),
      all_day: S.bool('All-day event'),
      location: S.str('Location'),
      description: S.str('Notes'),
      attendees: S.arr({ type: 'string' }, 'Invitee emails (sends invites!)'),
    },
    ['title', 'start', 'end'],
  ),
  available: (p) => connectors.calendarsFor(p).length > 0,
  title: (a) => `Add “${truncate(a.title ?? '', 40)}” to calendar`,
  gate: (a, ctx) => {
    const g = calGate(a, ctx, 'create'); // checks the account even when it won't ask
    return ownBlock(a, ctx) ? null : g;
  },
  applyEdits: calEditFields,
  async run(a, ctx) {
    const acct = pick(connectors.calendarsFor(ctx.profiles), a.account, ctx, 'calendar');
    const e = await acct.create({
      calendar: a.calendar,
      title: a.title,
      start: a.start,
      end: a.end,
      allDay: allDayArg(a),
      location: a.location,
      description: a.description,
      attendees: toList(a.attendees),
    });
    return ok(`Created event ${e.id}.`, fmtWhen(String(a.start)), { id: e.id });
  },
};

const calendarUpdate: ToolDef = {
  name: 'calendar_update_event',
  group: 'calendar',
  tier: 3,
  inChat: true,
  description: 'Change an existing event (time, title, location, attendees). Notifies attendees. Tier 3.',
  parameters: S.obj(
    {
      account: accountArg('Calendar'),
      event_id: S.str('Event id from calendar_events'),
      title: S.str('New title'),
      start: S.str('New ISO start'),
      end: S.str('New ISO end'),
      all_day: S.bool('All-day'),
      location: S.str('Location'),
      description: S.str('Notes'),
      attendees: S.arr({ type: 'string' }, 'The FULL new guest list: it replaces the current one, so include everyone who should stay invited. Leave out to keep the guests as they are.'),
    },
    ['event_id'],
  ),
  available: (p) => connectors.calendarsFor(p).length > 0,
  title: () => 'Update a calendar event',
  gate: (a, ctx) => calUpdateGate(a, ctx),
  applyEdits: calEditFields,
  async run(a, ctx) {
    const acct = pick(connectors.calendarsFor(ctx.profiles), a.account, ctx, 'calendar');
    const patch: Record<string, unknown> = {};
    for (const k of ['title', 'start', 'end', 'location', 'description'] as const) if (a[k] !== undefined) patch[k] = a[k];
    const allDay = allDayArg(a);
    if (allDay !== undefined) patch.allDay = allDay;
    if (a.attendees !== undefined) patch.attendees = toList(a.attendees);
    const e = await acct.update(a.event_id, patch);
    return ok(`Updated ${e.id}.`, truncate(e.title, 50));
  },
};

const calendarDelete: ToolDef = {
  name: 'calendar_delete_event',
  group: 'calendar',
  tier: 3,
  whitelistable: false,
  inChat: true,
  description: 'Delete an event (notifies attendees). Always requires approval.',
  parameters: S.obj({ account: accountArg('Calendar'), event_id: S.str('Event id'), title: S.str('Event title (for the approval card)') }, ['event_id']),
  available: (p) => connectors.calendarsFor(p).length > 0,
  title: (a) => `Delete “${truncate(a.title ?? a.event_id ?? '', 40)}”`,
  gate: (a, ctx) => calDeleteGate(a, ctx),
  async run(a, ctx) {
    const acct = pick(connectors.calendarsFor(ctx.profiles), a.account, ctx, 'calendar');
    await acct.remove(a.event_id);
    return ok('Deleted.', 'Deleted');
  },
};

// ─── Canvas ─────────────────────────────────────────────────────────────────

const canvasUpcoming: ToolDef = {
  name: 'canvas_upcoming',
  group: 'canvas',
  tier: 1,
  inChat: true,
  description: 'Upcoming and overdue Canvas assignments with due dates and submission status.',
  parameters: S.obj({ account: accountArg('Canvas'), days: S.num('Horizon in days (default 14)') }),
  available: (p) => connectors.canvasFor(p).length > 0,
  title: () => 'Checked Canvas',
  async run(a, ctx) {
    const accts = a.account ? [pick(connectors.canvasFor(ctx.profiles), a.account, ctx, 'Canvas')] : connectors.canvasFor(ctx.profiles);
    const lines: string[] = [];
    let open = 0;
    for (const acct of accts) {
      try {
        const items = await acct.upcoming(a.days ?? 14);
        connectors.markSynced(acct.cfg.id);
        open += items.filter((i) => !i.submitted).length;
        lines.push(`## ${acct.cfg.id}`);
        for (const i of items)
          lines.push(
            `- course_id=${i.courseId} assignment_id=${i.id} · ${i.course} · ${i.name} · due ${i.dueAt ? fmtDateTime(Date.parse(i.dueAt)) : 'no date'}${
              i.submitted ? ' · submitted' : i.missing ? ' · MISSING' : ''
            }${i.pointsPossible != null ? ` · ${i.pointsPossible} pts` : ''} · ${i.url}`,
          );
      } catch (e) {
        connectors.markError(acct.cfg.id, e);
        lines.push(`## ${acct.cfg.id}: ERROR ${e instanceof Error ? e.message : e} (try canvas_browser_check)`);
      }
    }
    return ok(lines.join('\n'), `${open} upcoming deadline${open === 1 ? '' : 's'}`);
  },
};

const canvasAssignment: ToolDef = {
  name: 'canvas_assignment',
  group: 'canvas',
  tier: 1,
  inChat: 'foreground',
  description: 'Full details of a Canvas assignment (instructions, rubric, submission status).',
  parameters: S.obj({ account: accountArg('Canvas'), course_id: S.num('Course id'), assignment_id: S.num('Assignment id') }, ['course_id', 'assignment_id']),
  available: (p) => connectors.canvasFor(p).length > 0,
  title: () => 'Read a Canvas assignment',
  async run(a, ctx) {
    const acct = pick(connectors.canvasFor(ctx.profiles), a.account, ctx, 'Canvas');
    const x = await acct.assignment(a.course_id, a.assignment_id);
    return ok(
      `# ${x.name}\nDue: ${x.due_at ?? 'none'} · ${x.points_possible ?? '?'} pts · types: ${x.submission_types.join(', ')}\nSubmitted: ${
        x.submission?.submitted_at ?? 'no'
      }${x.submission?.grade ? ` · grade ${x.submission.grade}` : ''}\n${x.html_url}\n\n${truncate(x.description, 12_000)}${
        x.rubric?.length ? `\n\nRubric:\n${x.rubric.map((r) => `- ${r.description} (${r.points})`).join('\n')}` : ''
      }`,
      truncate(x.name, 60),
    );
  },
};

const canvasAnnouncements: ToolDef = {
  name: 'canvas_announcements',
  group: 'canvas',
  tier: 1,
  inChat: true,
  description: 'Recent instructor announcements across Canvas courses.',
  parameters: S.obj({ account: accountArg('Canvas'), days: S.num('Look back N days (default 7)') }),
  available: (p) => connectors.canvasFor(p).length > 0,
  title: () => 'Checked Canvas announcements',
  async run(a, ctx) {
    const acct = pick(connectors.canvasFor(ctx.profiles), a.account, ctx, 'Canvas');
    const rows = await acct.announcements(a.days ?? 7);
    return ok(
      rows.map((r) => `## ${r.course}: ${r.title} (${fmtDateTime(Date.parse(r.postedAt))})\n${truncate(r.message, 1500)}\n${r.url}`).join('\n\n') || 'No announcements.',
      `${rows.length} announcement${rows.length === 1 ? '' : 's'}`,
    );
  },
};

const canvasGrades: ToolDef = {
  name: 'canvas_grades',
  group: 'canvas',
  tier: 1,
  inChat: true,
  description: 'Recently posted grades and current course totals.',
  parameters: S.obj({ account: accountArg('Canvas'), days: S.num('Look back N days (default 14)') }),
  available: (p) => connectors.canvasFor(p).length > 0,
  title: () => 'Checked grades',
  async run(a, ctx) {
    const acct = pick(connectors.canvasFor(ctx.profiles), a.account, ctx, 'Canvas');
    const [recent, totals] = await Promise.all([acct.recentGrades(a.days ?? 14), acct.courseGrades()]);
    return ok(
      `Recent grades:\n${recent.map((g) => `- ${g.course} · ${g.assignment}: ${g.score ?? '?'}/${g.pointsPossible ?? '?'}${g.grade ? ` (${g.grade})` : ''} · ${g.gradedAt}`).join('\n') || '- none'}\n\nCourse totals:\n${totals
        .map((t) => `- ${t.course}: ${t.score ?? '—'}${t.grade ? ` (${t.grade})` : ''}`)
        .join('\n')}`,
      `${recent.length} new grade${recent.length === 1 ? '' : 's'}`,
    );
  },
};

/** A draft Clara saved (save_draft) for the Canvas account's own profile — never another profile's document. */
function draftDoc(id: unknown, ctx: ToolContext, profileId: string) {
  const d = id ? docs.get(String(id)) : null;
  if (!d || !ctx.profiles.includes(d.profileId) || !d.text) throw new Error(`No saved draft "${id}" in scope (use the document id save_draft returned).`);
  if (d.source !== 'draft') throw new Error(`Document "${id}" isn't a draft saved with save_draft. Save the text with save_draft first, then submit that draft.`);
  if (d.profileId !== profileId)
    throw new Error(`Draft "${d.title ?? d.name}" belongs to ${profileName(d.profileId)}, but this Canvas account is ${profileName(profileId)}'s. Save the draft under ${profileName(profileId)}.`);
  return d;
}

type SubmitFormat = ReturnType<typeof submissionFormat>;

/** What the user approves for canvas_submit, fixed when the approval is created so exactly that is handed in. */
interface FrozenSubmission {
  /** Shown on the approval card in full: the text entry, or the text of the file. */
  text: string;
  /** online_text_entry: the exact body sent to Canvas (HTML for a saved draft). */
  body: string | null;
  /** online_upload: the draft's Markdown, title, file name and format at approval time. */
  markdown: string | null;
  title: string | null;
  file: string | null;
  format: SubmitFormat | null;
  words: number;
}

const wordCount = (s: string) => s.split(/\s+/).filter(Boolean).length;
const SUBMIT_TYPES = ['online_upload', 'online_text_entry', 'online_url'];

const canvasSubmit: ToolDef = {
  name: 'canvas_submit',
  group: 'canvas',
  tier: 3,
  whitelistable: false,
  inChat: true,
  description:
    'Submit an assignment: online_upload hands in a saved draft as a file (Word, or PDF if that is all the assignment accepts); online_text_entry submits text (a draft_id or body); online_url submits a link. Always requires the user’s explicit approval.',
  parameters: S.obj(
    {
      account: accountArg('Canvas'),
      course_id: S.num('Course id'),
      assignment_id: S.num('Assignment id'),
      assignment_name: S.str('Assignment name (for the approval card)'),
      type: S.enum(['online_upload', 'online_text_entry', 'online_url'], 'Submission type'),
      draft_id: S.str('Library document id from save_draft (online_upload, or online_text_entry)'),
      format: S.enum(['docx', 'pdf'], 'File format for online_upload (default: Word if accepted)'),
      body: S.str('HTML/text body for online_text_entry (when not using draft_id)'),
      url: S.str('URL for online_url'),
    },
    ['course_id', 'assignment_id', 'type'],
  ),
  available: (p) => connectors.canvasFor(p).length > 0,
  title: (a) => `Submit “${truncate(a.assignment_name ?? String(a.assignment_id), 40)}”`,
  gate: async (a, ctx) => {
    const acct = pick(connectors.canvasFor(ctx.profiles), a.account, ctx, 'Canvas');
    const type = String(a.type ?? '');
    if (!SUBMIT_TYPES.includes(type)) throw new Error(`type must be one of ${SUBMIT_TYPES.join(', ')}.`);
    const draft = a.draft_id && type !== 'online_url' ? draftDoc(a.draft_id, ctx, acct.cfg.profileId) : null;
    if (type === 'online_upload' && !draft) throw new Error('online_upload needs draft_id (save the draft first).');
    // Freeze exactly what will be handed in: the card shows all of it, and run() submits this, not a fresh read.
    let frozen: FrozenSubmission | null = null;
    // The card names the assignment Canvas has under these ids, not the name the model gave: a wrong id must show.
    const x = await acct.assignmentFull(a.course_id, a.assignment_id);
    if (!x.submission_types.includes(type)) throw new Error(`“${x.name}” takes ${x.submission_types.join(', ') || 'no online submission'}, not ${type}.`);
    if (type === 'online_upload') {
      const format = submissionFormat(x.allowed_extensions, a.format);
      const title = draft!.title ?? 'submission';
      const text = mdToText(draft!.text!);
      // Same name renderDraft gives the file.
      const file = `${safeFileName(title).slice(0, 100) || 'submission'}.${format}`;
      frozen = { text, body: null, markdown: draft!.text!, title, file, format, words: wordCount(text) };
    } else if (type === 'online_text_entry') {
      const text = draft ? mdToText(draft.text!) : String(a.body ?? '');
      if (!text.trim()) throw new Error('Nothing to submit: give a draft_id or a body.');
      frozen = { text, body: draft ? mdFragment(draft.text!) : text, markdown: draft?.text ?? null, title: draft?.title ?? null, file: null, format: null, words: wordCount(text) };
    } else if (!String(a.url ?? '').trim()) throw new Error('online_url needs url.');
    const url = type === 'online_url' ? String(a.url).trim() : null;
    return {
      kind: 'canvas_submission',
      title: `Submit “${x.name}” on Canvas`,
      summary: url ?? (frozen?.file ? `Upload ${frozen.file} · ${frozen.words} words` : `${frozen!.words} words — ${truncate(frozen!.text.replace(/\s+/g, ' '), 140)}`),
      reason: 'Submitting coursework is final and on your behalf.',
      payload: {
        account: acct.cfg.id,
        courseId: a.course_id,
        assignmentId: a.assignment_id,
        assignment: x.name,
        type,
        file: frozen?.file ?? null,
        draftId: draft?.id ?? null,
        draftTitle: draft ? (draft.title ?? draft.name) : null,
        draftProfileId: draft?.profileId ?? null,
        draftProfile: draft ? profileName(draft.profileId) : null,
        words: frozen?.words ?? null,
        // The full text, never cut: it's what the user approves (and, for a typed text entry, may edit).
        body: frozen?.text ?? null,
        url,
      },
      editable: type === 'online_url' ? ['url'] : type === 'online_text_entry' && !draft ? ['body'] : [],
      whitelistable: false,
      profileId: acct.cfg.profileId,
      args: { ...a, account: acct.cfg.id, type, url, frozen },
    };
  },
  applyEdits: (args, p) => {
    const next: Args = { ...args };
    if (args.type === 'online_url' && typeof p.url === 'string' && p.url.trim()) next.url = p.url.trim();
    const f = args.frozen as FrozenSubmission | null | undefined;
    // Only a typed text entry (not a saved draft) is editable, and only the full text from the card replaces it.
    // An unchanged body (as stored, possibly with secrets redacted) keeps the frozen original.
    if (args.type === 'online_text_entry' && !args.draft_id && f && typeof p.body === 'string' && p.body !== f.text && p.body !== redact(f.text)) {
      next.body = p.body;
      next.frozen = { ...f, text: p.body, body: p.body, words: wordCount(p.body) } satisfies FrozenSubmission;
    }
    return next;
  },
  async run(a, ctx) {
    const acct = pick(connectors.canvasFor(ctx.profiles), a.account, ctx, 'Canvas');
    if (a.type === 'online_url') {
      const r = await acct.submit(a.course_id, a.assignment_id, { type: 'online_url', url: a.url });
      return ok(`Submitted (${r.workflow_state} at ${r.submitted_at}).`, 'Submitted');
    }
    const f = a.frozen as FrozenSubmission | null | undefined;
    if (!f) return fail('This submission was never shown for approval in full. Call canvas_submit again so the user can review it.');
    if (a.type === 'online_upload') {
      if (!f.markdown || !f.format || !f.file) return fail('The approved upload is incomplete. Call canvas_submit again.');
      const rendered = await renderDraft(f.markdown, f.title ?? 'submission', f.format);
      const file = { ...rendered, name: f.file };
      const r = await acct.submitFile(a.course_id, a.assignment_id, file);
      return ok(`Submitted ${file.name} (${r.workflow_state} at ${r.submitted_at}).`, `Submitted ${file.name}`);
    }
    if (!f.body?.trim()) return fail('Nothing to submit.');
    const r = await acct.submit(a.course_id, a.assignment_id, { type: 'online_text_entry', body: f.body });
    return ok(`Submitted (${r.workflow_state} at ${r.submitted_at}).`, 'Submitted');
  },
};

register(
  emailList,
  emailRead,
  emailDraft,
  emailSend,
  calendarEvents,
  calendarAvailability,
  calendarCreate,
  calendarUpdate,
  calendarDelete,
  canvasUpcoming,
  canvasAssignment,
  canvasAnnouncements,
  canvasGrades,
  canvasSubmit,
);
