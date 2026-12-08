import ICAL from 'ical.js';
import { DAVClient, type DAVCalendar } from 'tsdav';
import type { AccountConfig } from '../core/config.js';
import { resolveRef } from '../core/vault.js';
import { uid } from '../core/util.js';
import { GOOGLE_SCOPES, gfetch, hasGoogleToken, missingScope } from './google.js';
import { hasMicrosoftToken, MicrosoftAuthError, msfetch } from './microsoft.js';

/** What "no calendar named" looks like: left out, or the word the model or the approval card uses for it. */
const DEFAULT_CAL = /^\s*(default|primary|main( calendar)?)\s*$/i;

export interface CalEvent {
  id: string;
  calendar: string;
  title: string;
  start: string;
  end: string;
  allDay: boolean;
  location: string | null;
  description: string | null;
  attendees: string[];
  organizer: string | null;
  busy: boolean;
  /** The repeating series an occurrence belongs to (one id for every week of a weekly meeting). */
  seriesId?: string | null;
}

export interface NewEvent {
  calendar?: string;
  title: string;
  start: string;
  end: string;
  allDay?: boolean;
  location?: string;
  description?: string;
  attendees?: string[];
}

export interface CalendarAccount {
  readonly cfg: AccountConfig & { profileId: string };
  ready(): Promise<{ ok: boolean; detail: string | null; needsAuth?: boolean }>;
  calendars(): Promise<Array<{ id: string; name: string }>>;
  events(from: Date, to: Date): Promise<CalEvent[]>;
  create(e: NewEvent): Promise<CalEvent>;
  update(id: string, patch: Partial<NewEvent>): Promise<CalEvent>;
  remove(id: string): Promise<void>;
  /** One event as it is now (to show what a change does), or null if it can't be read. */
  get(id: string): Promise<CalEvent | null>;
  /** Whether update() can change who is invited. */
  readonly canChangeGuests: boolean;
}

const dateOnly = (iso: string) => iso.slice(0, 10);
const isDateOnly = (s: string | undefined) => !!s && /^\d{4}-\d{2}-\d{2}$/.test(s.trim());
/** Whether a write is all-day: said so, or (when not said) a bare date was given. */
const allDayOf = (e: Partial<NewEvent>) => e.allDay ?? (e.start ? isDateOnly(e.start) : undefined);
const nextDay = (d: string) => new Date(Date.parse(`${d}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10);
/** All-day ends are exclusive (the day after the last day): a same-day or earlier end gets one day. */
export const allDayEnd = (start: string, end: string | undefined) => {
  const s = dateOnly(start);
  const e = end ? dateOnly(end) : s;
  return e > s ? e : nextDay(s);
};
const localDate = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
const localZone = () => Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';

/**
 * The date of an Outlook all-day boundary asked for in UTC. Graph sends either the bare date as midnight UTC, or
 * midnight in the event's own zone turned into UTC (the evening before east of Greenwich, the morning of west of it).
 * Midnight UTC is read as the date it says; any other time is rounded to the nearest local midnight, which is right
 * for both whenever the zones are less than 12 hours apart.
 */
export function msAllDayDate(dateTime: string | undefined): string {
  let t: Date;
  try {
    t = new Date(msTime(dateTime));
  } catch {
    return dateOnly(String(dateTime ?? ''));
  }
  if (t.getUTCHours() === 0 && t.getUTCMinutes() === 0) return t.toISOString().slice(0, 10);
  return localDate(new Date(t.getTime() + 12 * 3600_000));
}

// ─── Google Calendar ────────────────────────────────────────────────────────

const GC = 'https://www.googleapis.com/calendar/v3';

interface GEvent {
  id: string;
  summary?: string;
  start?: { date?: string; dateTime?: string };
  end?: { date?: string; dateTime?: string };
  location?: string;
  description?: string;
  attendees?: Array<{ email: string; self?: boolean; responseStatus?: string }>;
  organizer?: { email?: string };
  recurringEventId?: string;
  transparency?: string;
  status?: string;
}

class GoogleCalendar implements CalendarAccount {
  constructor(readonly cfg: AccountConfig & { profileId: string }) {}
  private get email() {
    return this.cfg.email ?? '';
  }

  async ready() {
    if (!this.cfg.email) return { ok: false, detail: 'Add the Google address for this account in Connections' };
    if (!(await hasGoogleToken(this.cfg.email))) return { ok: false, detail: 'Waiting for Google sign-in', needsAuth: true };
    if (await missingScope(this.cfg.email, GOOGLE_SCOPES[1]!)) return { ok: false, detail: 'Sign in with Google again to allow Calendar access', needsAuth: true };
    return { ok: true, detail: this.cfg.email };
  }

  async calendars() {
    const ids = this.cfg.calendars?.length ? this.cfg.calendars : ['primary'];
    return ids.map((id) => ({ id, name: id === 'primary' ? this.email : id }));
  }

  private toEvent(cal: string, e: GEvent): CalEvent {
    const allDay = !!e.start?.date;
    return {
      id: `${cal}::${e.id}`,
      calendar: cal,
      title: e.summary ?? '(busy)',
      start: allDay ? e.start!.date! : new Date(e.start?.dateTime ?? 0).toISOString(),
      end: allDay ? e.end!.date! : new Date(e.end?.dateTime ?? 0).toISOString(),
      allDay,
      location: e.location ?? null,
      description: e.description ?? null,
      attendees: (e.attendees ?? []).filter((a) => !a.self).map((a) => a.email),
      organizer: e.organizer?.email ?? null,
      busy: e.transparency !== 'transparent' && e.status !== 'cancelled',
      seriesId: e.recurringEventId ? `${cal}::${e.recurringEventId}` : null,
    };
  }

  async events(from: Date, to: Date) {
    const out: CalEvent[] = [];
    for (const { id } of await this.calendars()) {
      // Every page, not just the first 250 (a month of a busy shared calendar), up to a sane limit.
      let pageToken: string | undefined;
      for (let page = 0; page < 8; page++) {
        const q = new URLSearchParams({ timeMin: from.toISOString(), timeMax: to.toISOString(), singleEvents: 'true', orderBy: 'startTime', maxResults: '250' });
        if (pageToken) q.set('pageToken', pageToken);
        const r = await gfetch<{ items?: GEvent[]; nextPageToken?: string }>(this.email, `${GC}/calendars/${encodeURIComponent(id)}/events?${q}`);
        out.push(...(r.items ?? []).filter((e) => e.status !== 'cancelled').map((e) => this.toEvent(id, e)));
        pageToken = r.nextPageToken;
        if (!pageToken) break;
      }
    }
    return out;
  }

  private body(e: Partial<NewEvent>) {
    const b: Record<string, unknown> = {};
    if (e.title !== undefined) b.summary = e.title;
    if (e.location !== undefined) b.location = e.location;
    if (e.description !== undefined) b.description = e.description;
    if (e.attendees !== undefined) b.attendees = e.attendees.map((email) => ({ email }));
    const allDay = allDayOf(e);
    if (e.start) b.start = allDay ? { date: dateOnly(e.start) } : { dateTime: new Date(e.start).toISOString() };
    if (e.end) b.end = allDay ? { date: e.start ? allDayEnd(e.start, e.end) : dateOnly(e.end) } : { dateTime: new Date(e.end).toISOString() };
    return b;
  }

  async create(e: NewEvent) {
    // None named: the account's own main calendar (what the approval card says), never a shared one listed first.
    const cal = e.calendar && !DEFAULT_CAL.test(e.calendar) ? e.calendar : 'primary';
    const send = e.attendees?.length ? 'all' : 'none';
    const r = await gfetch<GEvent>(this.email, `${GC}/calendars/${encodeURIComponent(cal)}/events?sendUpdates=${send}`, {
      method: 'POST',
      body: JSON.stringify(this.body(e)),
    });
    return this.toEvent(cal, r);
  }

  readonly canChangeGuests = true;

  async get(id: string) {
    const [cal, eid] = id.split('::') as [string, string];
    if (!cal || !eid) return null;
    const r = await gfetch<GEvent>(this.email, `${GC}/calendars/${encodeURIComponent(cal)}/events/${encodeURIComponent(eid)}`);
    return this.toEvent(cal, r);
  }

  async update(id: string, patch: Partial<NewEvent>) {
    const [cal, eid] = id.split('::') as [string, string];
    const path = `${GC}/calendars/${encodeURIComponent(cal)}/events/${encodeURIComponent(eid)}`;
    const body = this.body(patch);
    if (patch.attendees !== undefined) {
      // The new list replaces the old one: keep the user's own entry and everyone's answers (accepted, declined)
      // rather than resetting them, and don't drop the user from their own meeting.
      const cur = await gfetch<GEvent>(this.email, path);
      const had = new Map((cur.attendees ?? []).map((x) => [x.email.toLowerCase(), x] as const));
      const self = (cur.attendees ?? []).filter((x) => x.self);
      const next = patch.attendees.filter((x) => !self.some((s) => s.email.toLowerCase() === x.toLowerCase())).map((email) => had.get(email.toLowerCase()) ?? { email });
      body.attendees = [...self, ...next];
    }
    const r = await gfetch<GEvent>(this.email, `${path}?sendUpdates=all`, {
      method: 'PATCH',
      body: JSON.stringify(body),
    });
    return this.toEvent(cal, r);
  }

  async remove(id: string) {
    const [cal, eid] = id.split('::') as [string, string];
    await gfetch(this.email, `${GC}/calendars/${encodeURIComponent(cal)}/events/${encodeURIComponent(eid)}?sendUpdates=all`, { method: 'DELETE' });
  }
}

// ─── CalDAV (Apple iCloud, Fastmail, Nextcloud, …) ─────────────────────────

const icsEscape = (s: string) => s.replace(/\\/g, '\\\\').replace(/;/g, '\\;').replace(/,/g, '\\,').replace(/\r?\n/g, '\\n');
const icsUtc = (iso: string) => new Date(iso).toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '');
const icsDate = (iso: string) => dateOnly(iso).replace(/-/g, '');

function buildIcs(id: string, e: NewEvent): string {
  const lines = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//Clara//EN',
    'BEGIN:VEVENT',
    `UID:${id}`,
    `DTSTAMP:${icsUtc(new Date().toISOString())}`,
    allDayOf(e) ? `DTSTART;VALUE=DATE:${icsDate(e.start)}` : `DTSTART:${icsUtc(e.start)}`,
    allDayOf(e) ? `DTEND;VALUE=DATE:${icsDate(allDayEnd(e.start, e.end))}` : `DTEND:${icsUtc(e.end)}`,
    `SUMMARY:${icsEscape(e.title)}`,
  ];
  if (e.location) lines.push(`LOCATION:${icsEscape(e.location)}`);
  if (e.description) lines.push(`DESCRIPTION:${icsEscape(e.description)}`);
  for (const a of e.attendees ?? []) lines.push(`ATTENDEE;RSVP=TRUE:mailto:${a}`);
  lines.push('END:VEVENT', 'END:VCALENDAR');
  return lines.join('\r\n');
}

/** Which occurrence an id names: the part after "#" (empty for a one-off event or the whole series). */
const occurrenceOf = (id: string) => id.slice(id.indexOf('#') + 1 || id.length);
/** An occurrence's key: its original start (RECURRENCE-ID), as a date or a UTC instant. */
const ridKey = (t: ICAL.Time) => (t.isDate ? t.toString().slice(0, 10) : t.toJSDate().toISOString());
const mailtoless = (v: unknown) => String(v).replace(/^mailto:/i, '');

/** Parse an object and register its time zones, so times in them convert correctly. */
function parseIcs(data: string): ICAL.Component {
  const comp = new ICAL.Component(ICAL.parse(data));
  for (const tz of comp.getAllSubcomponents('vtimezone')) {
    try {
      ICAL.TimezoneService.register(tz);
    } catch {
      /* unusable zone: its times read as local */
    }
  }
  return comp;
}

function toCalEvent(id: string, calendar: string, ev: ICAL.Event, start: ICAL.Time, end: ICAL.Time): CalEvent {
  return {
    id,
    calendar,
    title: ev.summary || '(busy)',
    start: start.isDate ? start.toString().slice(0, 10) : start.toJSDate().toISOString(),
    end: end.isDate ? end.toString().slice(0, 10) : end.toJSDate().toISOString(),
    allDay: start.isDate,
    location: ev.location || null,
    description: ev.description || null,
    attendees: ev.attendees.map((a) => mailtoless(a.getFirstValue())),
    organizer: ev.organizer ? mailtoless(ev.organizer) : null,
    busy: ev.component.getFirstPropertyValue('transp') !== 'TRANSPARENT',
  };
}

/** The series and its changed occurrences, with the changes related so each occurrence reads as it really is. */
function seriesOf(comp: ICAL.Component) {
  const vevents = comp.getAllSubcomponents('vevent');
  const master = vevents.find((v) => !v.hasProperty('recurrence-id')) ?? null;
  const overrides = vevents.filter((v) => v !== master);
  const ev = master ? new ICAL.Event(master) : null;
  const recurring = !!ev && (master!.hasProperty('rrule') || master!.hasProperty('rdate'));
  if (ev && recurring) for (const o of overrides) ev.relateException(o);
  return { vevents, master, overrides, ev, recurring };
}

/**
 * Every occurrence of one calendar object between from and to. Servers that expand repeating events send each one
 * with its RECURRENCE-ID; for those that don't, the series is expanded here (from its start, however long ago).
 */
export function expandIcs(data: string, url: string, calendar: string, from: Date, to: Date): CalEvent[] {
  const out: CalEvent[] = [];
  const { vevents, ev, recurring } = seriesOf(parseIcs(data));
  const push = (item: ICAL.Event, start: ICAL.Time, end: ICAL.Time, rid: ICAL.Time | null) => {
    if (end.toJSDate() < from || start.toJSDate() > to) return false;
    out.push({ ...toCalEvent(`${url}#${rid ? ridKey(rid) : ''}`, calendar, item, start, end), seriesId: rid ? `${url}#` : null });
    return true;
  };
  if (ev && recurring) {
    const it = ev.iterator();
    let next: ICAL.Time | null;
    let steps = 0;
    let pushed = 0;
    while ((next = it.next()) && steps++ < 50_000 && pushed < 400) {
      if (next.toJSDate() > to) break;
      const det = ev.getOccurrenceDetails(next);
      if (push(det.item, det.startDate, det.endDate, next)) pushed++;
    }
  } else {
    for (const ve of vevents) {
      const one = new ICAL.Event(ve);
      const rid = ve.getFirstPropertyValue('recurrence-id') as ICAL.Time | null;
      push(one, one.startDate, one.endDate, rid);
    }
  }
  return out;
}

/** Find the occurrence an id names in a series: its RECURRENCE-ID time, in the series' own zone. */
function findOccurrence(ev: ICAL.Event, key: string): ICAL.Time | null {
  const target = key.length === 10 ? new Date(`${key}T00:00:00Z`) : new Date(key);
  if (Number.isNaN(target.getTime())) return null;
  const limit = target.getTime() + 2 * 86_400_000;
  const it = ev.iterator();
  let next: ICAL.Time | null;
  let steps = 0;
  while ((next = it.next()) && steps++ < 50_000) {
    if (ridKey(next) === key) return next;
    if (next.toJSDate().getTime() > limit) break;
  }
  return null;
}

/** A time property written in the same zone (or as a date) as the series' start. */
function timeProp(name: string, like: ICAL.Property | null, value: ICAL.Time): ICAL.Property {
  const p = new ICAL.Property(name);
  if (value.isDate) p.resetType('date');
  const tzid = like?.getParameter('tzid');
  if (!value.isDate && tzid && !String(value).endsWith('Z')) p.setParameter('tzid', String(tzid));
  p.setValue(value);
  return p;
}

/** One event, or one occurrence of a series, as it reads now. */
export function icsOccurrence(data: string, id: string): CalEvent | null {
  const key = occurrenceOf(id);
  const { vevents, ev, recurring } = seriesOf(parseIcs(data));
  if (ev && recurring && key) {
    const at = findOccurrence(ev, key);
    if (!at) return null;
    const det = ev.getOccurrenceDetails(at);
    return toCalEvent(id, '', det.item, det.startDate, det.endDate);
  }
  const ve = (key && vevents.find((v) => { const r = v.getFirstPropertyValue('recurrence-id') as ICAL.Time | null; return !!r && ridKey(r) === key; })) || vevents[0];
  if (!ve) return null;
  const one = new ICAL.Event(ve);
  return toCalEvent(id, '', one, one.startDate, one.endDate);
}

function applyPatch(ev: ICAL.Event, patch: Partial<NewEvent>) {
  if (patch.title !== undefined) ev.summary = patch.title;
  if (patch.location !== undefined) ev.location = patch.location;
  if (patch.description !== undefined) ev.description = patch.description;
  const allDay = allDayOf(patch);
  if (patch.start) ev.startDate = allDay ? ICAL.Time.fromDateString(dateOnly(patch.start)) : ICAL.Time.fromJSDate(new Date(patch.start), true);
  if (patch.end) ev.endDate = allDay ? ICAL.Time.fromDateString(patch.start ? allDayEnd(patch.start, patch.end) : dateOnly(patch.end)) : ICAL.Time.fromJSDate(new Date(patch.end), true);
}

const SERIES_ONLY = new Set(['rrule', 'rdate', 'exdate', 'exrule', 'recurrence-id']);

/**
 * Change (patch) or delete (null) what an id names. A one-off event, or a series named without an occurrence, is
 * changed whole; deleting it returns data null (delete the object). One occurrence of a series is changed through
 * an override (a copy with its RECURRENCE-ID) and deleted with an EXDATE, so the rest of the series stays.
 */
export function editIcs(data: string, id: string, patch: Partial<NewEvent> | null): { data: string | null; event: CalEvent | null } {
  const key = occurrenceOf(id);
  const comp = parseIcs(data);
  const { vevents, master, overrides, ev, recurring } = seriesOf(comp);
  const matches = (v: ICAL.Component) => {
    const r = v.getFirstPropertyValue('recurrence-id') as ICAL.Time | null;
    return !!r && ridKey(r) === key;
  };

  if (!(ev && recurring && key)) {
    // Not one occurrence of a series. An object holding only some changed occurrences (an invitation to one of
    // them) loses just the one named.
    const target = (key && vevents.find(matches)) || master || vevents[0];
    if (!target) throw new Error('Malformed event');
    if (!patch) {
      if (vevents.length > 1 && target !== master) {
        comp.removeSubcomponent(target);
        return { data: comp.toString(), event: null };
      }
      return { data: null, event: null };
    }
    const one = new ICAL.Event(target);
    applyPatch(one, patch);
    return { data: comp.toString(), event: toCalEvent(id, '', one, one.startDate, one.endDate) };
  }

  const at = findOccurrence(ev, key);
  if (!at) throw new Error('That occurrence isn’t part of the series any more (it may have been moved or deleted).');
  const dtstart = master!.getFirstProperty('dtstart');
  if (!patch) {
    for (const o of overrides.filter(matches)) comp.removeSubcomponent(o);
    master!.addProperty(timeProp('exdate', dtstart, at));
    return { data: comp.toString(), event: null };
  }
  let ov = overrides.find(matches);
  if (!ov) {
    const det = ev.getOccurrenceDetails(at);
    ov = new ICAL.Component('vevent');
    for (const p of master!.getAllProperties()) {
      if (SERIES_ONLY.has(p.name)) continue;
      ov.addProperty(new ICAL.Property(structuredClone(p.toJSON())));
    }
    ov.getFirstProperty('dtstart')?.setValue(det.startDate);
    ov.getFirstProperty('dtend')?.setValue(det.endDate);
    ov.addProperty(timeProp('recurrence-id', dtstart, at));
    comp.addSubcomponent(ov);
  }
  const one = new ICAL.Event(ov);
  applyPatch(one, patch);
  return { data: comp.toString(), event: toCalEvent(id, '', one, one.startDate, one.endDate) };
}

class CalDavCalendar implements CalendarAccount {
  private client: DAVClient | null = null;
  private cals: DAVCalendar[] = [];
  constructor(readonly cfg: AccountConfig & { profileId: string }) {}

  private async login() {
    if (this.client) return this.client;
    const password = await resolveRef(this.cfg.password);
    if (!this.cfg.serverUrl || !this.cfg.username || !password) throw new Error('CalDAV needs a server URL, username and app-specific password — edit it in Connections.');
    const c = new DAVClient({
      serverUrl: this.cfg.serverUrl,
      credentials: { username: this.cfg.username, password },
      authMethod: 'Basic',
      defaultAccountType: 'caldav',
    });
    await c.login();
    const all = await c.fetchCalendars();
    const want = this.cfg.calendars?.map((s) => s.toLowerCase());
    this.cals = all.filter((cal) => {
      const name = String(cal.displayName ?? '').toLowerCase();
      const comps = cal.components ?? ['VEVENT'];
      return comps.includes('VEVENT') && (!want || want.includes(name));
    });
    this.client = c;
    return c;
  }

  async ready() {
    try {
      await this.login();
      return { ok: true, detail: `${this.cals.length} calendar${this.cals.length === 1 ? '' : 's'}` };
    } catch (e) {
      this.client = null;
      const m = e instanceof Error ? e.message : String(e);
      if (/401|Invalid credentials|Unauthorized/i.test(m)) return { ok: false, detail: 'Wrong username or password. Use an app-specific password, not your normal one.' };
      if (/ENOTFOUND|getaddrinfo/i.test(m)) return { ok: false, detail: 'Calendar server wasn’t found — check the address.' };
      return { ok: false, detail: m.slice(0, 200) };
    }
  }

  async calendars() {
    await this.login();
    return this.cals.map((c) => ({ id: c.url, name: String(c.displayName ?? c.url) }));
  }

  async events(from: Date, to: Date) {
    const c = await this.login();
    const out: CalEvent[] = [];
    for (const cal of this.cals) {
      const objs = await c.fetchCalendarObjects({ calendar: cal, timeRange: { start: from.toISOString(), end: to.toISOString() }, expand: true });
      for (const o of objs) {
        if (!o.data) continue;
        try {
          out.push(...expandIcs(o.data, o.url, String(cal.displayName ?? cal.url), from, to));
        } catch {
          /* skip malformed object */
        }
      }
    }
    return out.sort((a, b) => a.start.localeCompare(b.start));
  }

  private calFor(name?: string): DAVCalendar {
    if (name && DEFAULT_CAL.test(name)) name = undefined;
    const cal = name ? this.cals.find((c) => String(c.displayName ?? '').toLowerCase() === name.toLowerCase() || c.url === name) : this.cals[0];
    if (!cal) throw new Error(`Calendar "${name ?? '(default)'}" not found`);
    return cal;
  }

  async create(e: NewEvent) {
    const c = await this.login();
    const cal = this.calFor(e.calendar);
    const id = `${uid('dot')}@dot-clone`;
    const filename = `${id.replace(/[^a-z0-9_-]/gi, '')}.ics`;
    const res = await c.createCalendarObject({ calendar: cal, filename, iCalString: buildIcs(id, e) });
    if (!res.ok) throw new Error(`CalDAV create failed: HTTP ${res.status}`);
    return {
      id: `${new URL(filename, cal.url.endsWith('/') ? cal.url : `${cal.url}/`).href}#`,
      calendar: String(cal.displayName ?? cal.url),
      title: e.title,
      start: e.start,
      end: e.end,
      allDay: !!e.allDay,
      location: e.location ?? null,
      description: e.description ?? null,
      attendees: e.attendees ?? [],
      organizer: null,
      busy: true,
    };
  }

  private async findObject(id: string) {
    const c = await this.login();
    const url = id.split('#')[0]!;
    for (const cal of this.cals) {
      if (!url.startsWith(cal.url)) continue;
      const [obj] = await c.fetchCalendarObjects({ calendar: cal, objectUrls: [url] });
      if (obj) return { c, obj };
    }
    throw new Error('Event not found');
  }

  /** Guests aren't written back over CalDAV (update() leaves them as they are). */
  readonly canChangeGuests = false;

  async get(id: string) {
    const { obj } = await this.findObject(id);
    return icsOccurrence(obj.data, id);
  }

  /** One occurrence of a repeating event ("…#2026-12-05T15:00:00.000Z") is changed alone; the series stays. */
  async update(id: string, patch: Partial<NewEvent>) {
    const { c, obj } = await this.findObject(id);
    const { data, event } = editIcs(obj.data, id, patch);
    const res = await c.updateCalendarObject({ calendarObject: { url: obj.url, etag: obj.etag, data: data! } });
    if (!res.ok) throw new Error(`CalDAV update failed: HTTP ${res.status}`);
    return event!;
  }

  /** Deleting one occurrence of a repeating event leaves the rest of the series (an EXDATE), never the whole object. */
  async remove(id: string) {
    const { c, obj } = await this.findObject(id);
    const { data } = editIcs(obj.data, id, null);
    const res = data
      ? await c.updateCalendarObject({ calendarObject: { url: obj.url, etag: obj.etag, data } })
      : await c.deleteCalendarObject({ calendarObject: { url: obj.url, etag: obj.etag } });
    if (!res.ok) throw new Error(`CalDAV delete failed: HTTP ${res.status}`);
  }
}

// ─── Outlook Calendar (Microsoft Graph) ─────────────────────────────────────

interface MsEvent {
  id: string;
  subject?: string;
  start?: { dateTime?: string; timeZone?: string };
  end?: { dateTime?: string; timeZone?: string };
  isAllDay?: boolean;
  location?: { displayName?: string };
  bodyPreview?: string;
  attendees?: Array<{ emailAddress?: { address?: string } }>;
  organizer?: { emailAddress?: { address?: string } };
  showAs?: string;
  isCancelled?: boolean;
  seriesMasterId?: string;
}

const MS_EVENT_FIELDS = 'id,subject,start,end,isAllDay,location,bodyPreview,attendees,organizer,showAs,isCancelled,seriesMasterId';
/** Times come back in UTC, written without a zone ("2026-12-05T15:00:00.0000000"). */
const UTC = 'outlook.timezone="UTC"';
const msTime = (dt: string | undefined) => new Date(`${(dt ?? '').replace(/(\.\d{3})\d+$/, '$1')}Z`).toISOString();

class OutlookCalendar implements CalendarAccount {
  constructor(readonly cfg: AccountConfig & { profileId: string }) {}
  private get email() {
    return this.cfg.email ?? '';
  }

  async ready() {
    if (!this.cfg.email) return { ok: false, detail: 'Add the Microsoft address for this account in Connections' };
    if (!(await hasMicrosoftToken(this.cfg.email))) return { ok: false, detail: 'Waiting for Microsoft sign-in', needsAuth: true };
    try {
      await msfetch(this.email, '/me/calendar?$select=id');
      return { ok: true, detail: this.cfg.email };
    } catch (e) {
      return { ok: false, detail: e instanceof Error ? e.message : String(e), needsAuth: e instanceof MicrosoftAuthError };
    }
  }

  /** The default calendar, or the ones named in the connection (by name or id). */
  async calendars() {
    if (!this.cfg.calendars?.length) return [{ id: 'primary', name: this.email }];
    const r = await msfetch<{ value?: Array<{ id: string; name: string }> }>(this.email, '/me/calendars?$select=id,name&$top=100');
    const all = r.value ?? [];
    const want = this.cfg.calendars.map((c) => c.toLowerCase());
    const picked = all.filter((c) => want.includes(c.name.toLowerCase()) || want.includes(c.id.toLowerCase()));
    return picked.length ? picked.map((c) => ({ id: c.id, name: c.name })) : [{ id: 'primary', name: this.email }];
  }

  private calPath(id: string) {
    return id === 'primary' ? '/me/calendar' : `/me/calendars/${encodeURIComponent(id)}`;
  }

  private toEvent(cal: string, e: MsEvent): CalEvent {
    const allDay = !!e.isAllDay;
    const me = this.email.toLowerCase();
    return {
      id: `${cal}::${e.id}`,
      calendar: cal,
      title: e.subject || '(busy)',
      start: allDay ? msAllDayDate(e.start?.dateTime) : msTime(e.start?.dateTime),
      end: allDay ? msAllDayDate(e.end?.dateTime) : msTime(e.end?.dateTime),
      allDay,
      location: e.location?.displayName || null,
      description: e.bodyPreview || null,
      attendees: (e.attendees ?? []).map((a) => a.emailAddress?.address ?? '').filter((a) => a && a.toLowerCase() !== me),
      organizer: e.organizer?.emailAddress?.address ?? null,
      busy: e.showAs !== 'free' && !e.isCancelled,
      seriesId: e.seriesMasterId ? `${cal}::${e.seriesMasterId}` : null,
    };
  }

  async events(from: Date, to: Date) {
    const out: CalEvent[] = [];
    for (const { id } of await this.calendars()) {
      const q = new URLSearchParams({ startDateTime: from.toISOString(), endDateTime: to.toISOString(), $top: '250', $select: MS_EVENT_FIELDS, $orderby: 'start/dateTime' });
      let url: string | undefined = `${this.calPath(id)}/calendarView?${q}`;
      // Every page, up to a sane limit, like Google's.
      for (let page = 0; page < 8 && url; page++) {
        const r: { value?: MsEvent[]; '@odata.nextLink'?: string } = await msfetch(this.email, url, { prefer: [UTC] });
        out.push(...(r.value ?? []).filter((e) => !e.isCancelled).map((e) => this.toEvent(id, e)));
        url = r['@odata.nextLink'];
      }
    }
    return out;
  }

  private body(e: Partial<NewEvent>) {
    const b: Record<string, unknown> = {};
    if (e.title !== undefined) b.subject = e.title;
    if (e.location !== undefined) b.location = { displayName: e.location };
    if (e.description !== undefined) b.body = { contentType: 'text', content: e.description };
    if (e.attendees !== undefined) b.attendees = e.attendees.map((address) => ({ emailAddress: { address }, type: 'required' }));
    const allDay = allDayOf(e);
    if (allDay !== undefined) b.isAllDay = allDay;
    // All-day events are midnight to midnight in the user's own zone (in UTC they'd show across two days).
    const when = (iso: string) =>
      allDay ? { dateTime: `${dateOnly(iso)}T00:00:00`, timeZone: localZone() } : { dateTime: new Date(iso).toISOString().replace(/Z$/, ''), timeZone: 'UTC' };
    if (e.start) b.start = when(e.start);
    // An all-day event ends at the start of the day after its last day: a same-day end (a timed event made all-day) gets one day.
    if (e.end) b.end = when(allDay && e.start ? allDayEnd(e.start, e.end) : e.end);
    return b;
  }

  async create(e: NewEvent) {
    // None named: the account's own main calendar (what the approval card says), never a shared one listed first.
    const cal = e.calendar && !DEFAULT_CAL.test(e.calendar) ? e.calendar : 'primary';
    // Outlook sends the invitations itself when there are attendees.
    const r = await msfetch<MsEvent>(this.email, `${this.calPath(cal)}/events`, { method: 'POST', body: JSON.stringify(this.body(e)), prefer: [UTC] });
    return this.toEvent(cal, r);
  }

  readonly canChangeGuests = true;

  async get(id: string) {
    const [cal, eid] = id.split('::') as [string, string];
    if (!cal || !eid) return null;
    const r = await msfetch<MsEvent>(this.email, `/me/events/${encodeURIComponent(eid)}?$select=${MS_EVENT_FIELDS}`, { prefer: [UTC] });
    return this.toEvent(cal, r);
  }

  async update(id: string, patch: Partial<NewEvent>) {
    const [cal, eid] = id.split('::') as [string, string];
    // An all-day flag change needs both times in the new form; keep the event's own times when they weren't given.
    let p = patch;
    if (allDayOf(patch) !== undefined && (!patch.start || !patch.end)) {
      const cur = await this.get(id);
      if (cur) p = { start: cur.start, end: cur.end, ...patch };
    }
    const r = await msfetch<MsEvent>(this.email, `/me/events/${encodeURIComponent(eid)}`, { method: 'PATCH', body: JSON.stringify(this.body(p)), prefer: [UTC] });
    return this.toEvent(cal, r);
  }

  /** Deleting a meeting you organize sends the attendees a cancellation. */
  async remove(id: string) {
    const [, eid] = id.split('::') as [string, string];
    await msfetch(this.email, `/me/events/${encodeURIComponent(eid)}`, { method: 'DELETE' });
  }
}

export function makeCalendarAccount(cfg: AccountConfig & { profileId: string }): CalendarAccount {
  if (cfg.type === 'gcal') return new GoogleCalendar(cfg);
  if (cfg.type === 'outlookcal') return new OutlookCalendar(cfg);
  return new CalDavCalendar(cfg);
}
