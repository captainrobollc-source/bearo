import ICAL from 'ical.js';
import { DAVClient, type DAVCalendar } from 'tsdav';
import type { AccountConfig } from '../core/config.js';
import { resolveRef } from '../core/vault.js';
import { uid } from '../core/util.js';
import { gfetch, hasGoogleToken } from './google.js';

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

// ─── Google Calendar ────────────────────────────────────────────────────────

const GC = 'https://www.googleapis.com/calendar/v3';

interface GEvent {
  id: string;
  summary?: string;
  start?: { date?: string; dateTime?: string };
  end?: { date?: string; dateTime?: string };
  location?: string;
  description?: string;
  attendees?: Array<{ email: string; self?: boolean }>;
  organizer?: { email?: string };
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
    if (e.start) b.start = e.allDay ? { date: dateOnly(e.start) } : { dateTime: new Date(e.start).toISOString() };
    if (e.end) b.end = e.allDay ? { date: dateOnly(e.end) } : { dateTime: new Date(e.end).toISOString() };
    return b;
  }

  async create(e: NewEvent) {
    // "default" (what the approval card shows when none was named) is the account's first calendar.
    const cal = e.calendar && e.calendar !== 'default' ? e.calendar : (await this.calendars())[0]!.id;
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
    const r = await gfetch<GEvent>(this.email, `${GC}/calendars/${encodeURIComponent(cal)}/events/${encodeURIComponent(eid)}?sendUpdates=all`, {
      method: 'PATCH',
      body: JSON.stringify(this.body(patch)),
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
    'PRODID:-//Bearo//EN',
    'BEGIN:VEVENT',
    `UID:${id}`,
    `DTSTAMP:${icsUtc(new Date().toISOString())}`,
    e.allDay ? `DTSTART;VALUE=DATE:${icsDate(e.start)}` : `DTSTART:${icsUtc(e.start)}`,
    e.allDay ? `DTEND;VALUE=DATE:${icsDate(e.end)}` : `DTEND:${icsUtc(e.end)}`,
    `SUMMARY:${icsEscape(e.title)}`,
  ];
  if (e.location) lines.push(`LOCATION:${icsEscape(e.location)}`);
  if (e.description) lines.push(`DESCRIPTION:${icsEscape(e.description)}`);
  for (const a of e.attendees ?? []) lines.push(`ATTENDEE;RSVP=TRUE:mailto:${a}`);
  lines.push('END:VEVENT', 'END:VCALENDAR');
  return lines.join('\r\n');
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
          const comp = new ICAL.Component(ICAL.parse(o.data));
          for (const ve of comp.getAllSubcomponents('vevent')) {
            const ev = new ICAL.Event(ve);
            const push = (start: ICAL.Time, end: ICAL.Time) => {
              const s = start.toJSDate();
              const e = end.toJSDate();
              if (e < from || s > to) return;
              out.push({
                id: `${o.url}#${start.toString()}`,
                calendar: String(cal.displayName ?? cal.url),
                title: ev.summary || '(busy)',
                start: start.isDate ? start.toString().slice(0, 10) : s.toISOString(),
                end: end.isDate ? end.toString().slice(0, 10) : e.toISOString(),
                allDay: start.isDate,
                location: ev.location || null,
                description: ev.description || null,
                attendees: ev.attendees.map((a) => String(a.getFirstValue()).replace(/^mailto:/i, '')),
                organizer: ev.organizer ? String(ev.organizer).replace(/^mailto:/i, '') : null,
                busy: ve.getFirstPropertyValue('transp') !== 'TRANSPARENT',
              });
            };
            if (ev.isRecurring() && !ve.getFirstPropertyValue('recurrence-id')) {
              const it = ev.iterator();
              let next: ICAL.Time | null;
              let n = 0;
              while ((next = it.next()) && n++ < 400) {
                if (next.toJSDate() > to) break;
                const det = ev.getOccurrenceDetails(next);
                push(det.startDate, det.endDate);
              }
            } else push(ev.startDate, ev.endDate);
          }
        } catch {
          /* skip malformed object */
        }
      }
    }
    return out.sort((a, b) => a.start.localeCompare(b.start));
  }

  private calFor(name?: string): DAVCalendar {
    if (name === 'default') name = undefined;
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
    const ve = new ICAL.Component(ICAL.parse(obj.data)).getFirstSubcomponent('vevent');
    if (!ve) return null;
    const ev = new ICAL.Event(ve);
    return {
      id,
      calendar: '',
      title: ev.summary || '(busy)',
      start: ev.startDate.isDate ? ev.startDate.toString().slice(0, 10) : ev.startDate.toJSDate().toISOString(),
      end: ev.endDate.isDate ? ev.endDate.toString().slice(0, 10) : ev.endDate.toJSDate().toISOString(),
      allDay: ev.startDate.isDate,
      location: ev.location || null,
      description: ev.description || null,
      attendees: ev.attendees.map((x) => String(x.getFirstValue()).replace(/^mailto:/i, '')),
      organizer: ev.organizer ? String(ev.organizer).replace(/^mailto:/i, '') : null,
      busy: ve.getFirstPropertyValue('transp') !== 'TRANSPARENT',
    };
  }

  async update(id: string, patch: Partial<NewEvent>) {
    const { c, obj } = await this.findObject(id);
    const comp = new ICAL.Component(ICAL.parse(obj.data));
    const ve = comp.getFirstSubcomponent('vevent');
    if (!ve) throw new Error('Malformed event');
    const ev = new ICAL.Event(ve);
    if (patch.title !== undefined) ev.summary = patch.title;
    if (patch.location !== undefined) ev.location = patch.location;
    if (patch.description !== undefined) ev.description = patch.description;
    if (patch.start) ev.startDate = patch.allDay ? ICAL.Time.fromDateString(dateOnly(patch.start)) : ICAL.Time.fromJSDate(new Date(patch.start), true);
    if (patch.end) ev.endDate = patch.allDay ? ICAL.Time.fromDateString(dateOnly(patch.end)) : ICAL.Time.fromJSDate(new Date(patch.end), true);
    const res = await c.updateCalendarObject({ calendarObject: { url: obj.url, etag: obj.etag, data: comp.toString() } });
    if (!res.ok) throw new Error(`CalDAV update failed: HTTP ${res.status}`);
    return {
      id,
      calendar: '',
      title: ev.summary,
      start: ev.startDate.toJSDate().toISOString(),
      end: ev.endDate.toJSDate().toISOString(),
      allDay: ev.startDate.isDate,
      location: ev.location || null,
      description: ev.description || null,
      attendees: [],
      organizer: null,
      busy: true,
    };
  }

  async remove(id: string) {
    const { c, obj } = await this.findObject(id);
    const res = await c.deleteCalendarObject({ calendarObject: { url: obj.url, etag: obj.etag } });
    if (!res.ok) throw new Error(`CalDAV delete failed: HTTP ${res.status}`);
  }
}

export function makeCalendarAccount(cfg: AccountConfig & { profileId: string }): CalendarAccount {
  return cfg.type === 'gcal' ? new GoogleCalendar(cfg) : new CalDavCalendar(cfg);
}
