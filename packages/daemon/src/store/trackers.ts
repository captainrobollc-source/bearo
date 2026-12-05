import type { Bill, BillCadence, BillInput, FollowUp, Shipment, ShipmentInput, ShipmentStatus, TrackerKind, Trackers, Watch, WatchInput, WatchMode } from '@dot/shared';
import { db } from '../core/db.js';
import { hub } from '../core/hub.js';
import { isIP } from 'node:net';
import { isPrivate } from '../core/net.js';
import { now, truncate, uid } from '../core/util.js';

const bad = (message: string) => Object.assign(new Error(message), { status: 400 });

const emit = (kind: TrackerKind, item: Watch | Bill | Shipment | FollowUp) => {
  hub.send({ type: 'tracker', kind, item });
  hub.emit('tracker.changed', kind, item);
};
const emitRemoved = (kind: TrackerKind, id: string) => hub.send({ type: 'tracker.removed', kind, id });

const inScope = (profiles: string[] | null | undefined, pid: string) => !profiles || profiles.includes(pid);

// ─── dates ──────────────────────────────────────────────────────────────────

/** "2026-12-15", "Dec 15 2026", or ms → local midnight of that day (ms). */
export function parseDay(v: string | number | null | undefined): number | null {
  if (v == null || v === '') return null;
  if (typeof v === 'number') {
    if (!Number.isFinite(v)) return null;
    const d = new Date(v);
    d.setHours(0, 0, 0, 0);
    return d.getTime();
  }
  const str = String(v).trim();
  const m = str.match(/^(\d{4})-(\d{1,2})-(\d{1,2})/);
  if (m) {
    const [y, mo, da] = [Number(m[1]), Number(m[2]), Number(m[3])];
    const d = new Date(y, mo - 1, da);
    // "2026-02-31" would quietly become March 3rd.
    return d.getFullYear() === y && d.getMonth() === mo - 1 && d.getDate() === da ? d.getTime() : null;
  }
  // Without a year ("Dec 15", "12/15") JavaScript guesses 2001.
  if (!/\b\d{4}\b/.test(str)) return null;
  const d = new Date(str);
  if (Number.isNaN(d.getTime())) return null;
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}

/** The next date after `ts`. `anchorDay` keeps month-based bills on their real day (31st → Feb 28 → Mar 31). */
export function addCadence(ts: number, cadence: BillCadence, anchorDay?: number | null): number | null {
  const d = new Date(ts);
  const day = anchorDay && anchorDay >= 1 && anchorDay <= 31 ? anchorDay : d.getDate();
  switch (cadence) {
    case 'once':
      return null;
    case 'weekly':
      d.setDate(d.getDate() + 7);
      return d.getTime();
    case 'monthly':
    case 'quarterly':
    case 'yearly': {
      const months = cadence === 'monthly' ? 1 : cadence === 'quarterly' ? 3 : 12;
      d.setDate(1);
      d.setMonth(d.getMonth() + months);
      // Keep the day of month, clamped (Jan 31 → Feb 28).
      const last = new Date(d.getFullYear(), d.getMonth() + 1, 0).getDate();
      d.setDate(Math.min(day, last));
      return d.getTime();
    }
  }
}

const CADENCES: BillCadence[] = ['once', 'weekly', 'monthly', 'quarterly', 'yearly'];
const WATCH_MODES: WatchMode[] = ['change', 'appears', 'vanishes', 'price'];
const SHIP_STATUSES: ShipmentStatus[] = ['pending', 'in_transit', 'out_for_delivery', 'delivered', 'exception', 'unknown'];
const CARRIERS: Shipment['carrier'][] = ['ups', 'usps', 'fedex', 'dhl', 'amazon', 'other'];

// ─── watches ────────────────────────────────────────────────────────────────

interface WatchRow {
  id: string;
  profile_id: string;
  name: string;
  url: string;
  mode: WatchMode;
  target: string | null;
  threshold: number | null;
  interval_min: number;
  use_browser: number;
  enabled: number;
  last_value: string | null;
  last_text: string | null;
  lowest_price: number | null;
  last_checked_at: number | null;
  last_changed_at: number | null;
  triggered_at: number | null;
  last_change: string | null;
  error: string | null;
  fail_count: number;
  created_at: number;
}

export interface WatchFull extends Watch {
  lastText: string | null;
  failCount: number;
}

const toWatch = (r: WatchRow): WatchFull => ({
  id: r.id,
  profileId: r.profile_id,
  name: r.name,
  url: r.url,
  mode: r.mode,
  target: r.target,
  threshold: r.threshold,
  intervalMinutes: r.interval_min,
  useBrowser: !!r.use_browser,
  enabled: !!r.enabled,
  lastValue: r.last_value,
  lowestPrice: r.lowest_price,
  lastCheckedAt: r.last_checked_at,
  lastChangedAt: r.last_changed_at,
  triggeredAt: r.triggered_at,
  lastChange: r.last_change,
  error: r.error,
  createdAt: r.created_at,
  lastText: r.last_text,
  failCount: r.fail_count,
});

export const publicWatch = ({ lastText: _t, failCount: _f, ...w }: WatchFull): Watch => w;

function normalizeWatch(input: Partial<WatchInput>, prev?: WatchFull) {
  const url = String(input.url ?? prev?.url ?? '').trim();
  let parsed: URL;
  try {
    parsed = new URL(/^https?:\/\//i.test(url) ? url : `https://${url}`);
  } catch {
    throw bad('Enter the full page address, like https://example.com/item');
  }
  if (!/^https?:$/.test(parsed.protocol)) throw bad('Only web pages (http or https) can be watched');
  const host = parsed.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || (isIP(host) && isPrivate(host)))
    throw bad('Only public web pages can be watched, not this computer or your home network');
  const mode = (input.mode ?? prev?.mode ?? 'change') as WatchMode;
  if (!WATCH_MODES.includes(mode)) throw bad('Pick what to watch for');
  const target = input.target !== undefined ? (input.target ? String(input.target).trim().slice(0, 300) : null) : (prev?.target ?? null);
  if ((mode === 'appears' || mode === 'vanishes') && !target) throw bad('Enter the text to look for');
  const thrRaw = input.threshold !== undefined ? input.threshold : (prev?.threshold ?? null);
  const threshold = thrRaw == null || (thrRaw as unknown) === '' ? null : Number(thrRaw);
  if (threshold != null && (!Number.isFinite(threshold) || threshold < 0)) throw bad('The price target must be a number');
  const interval = Math.round(Number(input.intervalMinutes ?? prev?.intervalMinutes ?? 60));
  if (!Number.isFinite(interval)) throw bad('Pick how often to check');
  const name = String(input.name ?? prev?.name ?? '').trim().slice(0, 120) || parsed.hostname.replace(/^www\./, '');
  return {
    url: parsed.toString(),
    mode,
    target,
    threshold: mode === 'price' ? threshold : null,
    interval: Math.min(7 * 24 * 60, Math.max(5, interval)),
    name,
    useBrowser: input.useBrowser ?? prev?.useBrowser ?? false,
    enabled: input.enabled ?? prev?.enabled ?? true,
  };
}

export const watches = {
  list(profiles?: string[] | null): WatchFull[] {
    return (db.prepare('SELECT * FROM watches ORDER BY created_at DESC').all() as WatchRow[]).map(toWatch).filter((w) => inScope(profiles, w.profileId));
  },
  get(id: string): WatchFull | null {
    const r = db.prepare('SELECT * FROM watches WHERE id = ?').get(id) as WatchRow | undefined;
    return r ? toWatch(r) : null;
  },
  create(input: WatchInput): WatchFull {
    const n = normalizeWatch(input);
    const id = uid('wch');
    db.prepare(
      'INSERT INTO watches (id, profile_id, name, url, mode, target, threshold, interval_min, use_browser, enabled, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
    ).run(id, input.profileId, n.name, n.url, n.mode, n.target, n.threshold, n.interval, n.useBrowser ? 1 : 0, n.enabled ? 1 : 0, now());
    const w = watches.get(id)!;
    emit('watch', publicWatch(w));
    return w;
  },
  update(id: string, input: Partial<WatchInput>): WatchFull | null {
    const prev = watches.get(id);
    if (!prev) return null;
    const n = normalizeWatch(input, prev);
    // A new address or condition starts from a clean reading.
    const reset = n.url !== prev.url || n.mode !== prev.mode || n.target !== prev.target;
    // A new price target re-arms the alert; switching how the page loads gives it a fresh chance.
    const rearm = n.threshold !== prev.threshold;
    const reload = n.useBrowser !== prev.useBrowser;
    const extra = reset
      ? ', last_value=NULL, last_text=NULL, lowest_price=NULL, triggered_at=NULL, last_change=NULL, error=NULL, fail_count=0'
      : `${rearm ? ', triggered_at=NULL, last_change=NULL' : ''}${reload ? ', error=NULL, fail_count=0' : ''}`;
    db.prepare(
      `UPDATE watches SET profile_id=?, name=?, url=?, mode=?, target=?, threshold=?, interval_min=?, use_browser=?, enabled=?${extra} WHERE id=?`,
    ).run(input.profileId || prev.profileId, n.name, n.url, n.mode, n.target, n.threshold, n.interval, n.useBrowser ? 1 : 0, n.enabled ? 1 : 0, id);
    const w = watches.get(id)!;
    emit('watch', publicWatch(w));
    return w;
  },
  /** Store a check's outcome. */
  record(id: string, r: Partial<Pick<WatchFull, 'lastValue' | 'lastText' | 'lowestPrice' | 'lastChangedAt' | 'triggeredAt' | 'lastChange' | 'error' | 'failCount'>>) {
    const cur = watches.get(id);
    if (!cur) return null;
    const next = { ...cur, ...r, lastCheckedAt: now() };
    db.prepare(
      'UPDATE watches SET last_value=?, last_text=?, lowest_price=?, last_checked_at=?, last_changed_at=?, triggered_at=?, last_change=?, error=?, fail_count=? WHERE id=?',
    ).run(
      next.lastValue ? truncate(next.lastValue, 500) : null,
      next.lastText,
      next.lowestPrice,
      next.lastCheckedAt,
      next.lastChangedAt,
      next.triggeredAt,
      next.lastChange ? truncate(next.lastChange, 500) : null,
      next.error ? truncate(next.error, 300) : null,
      next.failCount,
      id,
    );
    const w = watches.get(id)!;
    emit('watch', publicWatch(w));
    return w;
  },
  remove(id: string): boolean {
    const r = db.prepare('DELETE FROM watches WHERE id = ?').run(id);
    if (r.changes) emitRemoved('watch', id);
    return r.changes > 0;
  },
  due(at = now()): WatchFull[] {
    return watches.list().filter((w) => w.enabled && (!w.lastCheckedAt || w.lastCheckedAt + w.intervalMinutes * 60_000 <= at));
  },
};

// ─── bills & subscriptions ──────────────────────────────────────────────────

interface BillRow {
  id: string;
  profile_id: string;
  kind: Bill['kind'];
  name: string;
  amount: number | null;
  currency: string;
  cadence: BillCadence;
  next_due: number | null;
  autopay: number;
  status: Bill['status'];
  source: string;
  url: string | null;
  notes: string | null;
  last_paid_at: number | null;
  reminded_for: number | null;
  due_day: number | null;
  created_at: number;
  updated_at: number;
}

export interface BillFull extends Bill {
  remindedFor: number | null;
  /** Day of month the user gave for the due date, so month-end bills don't drift after February. */
  dueDay: number | null;
}

const toBill = (r: BillRow): BillFull => ({
  id: r.id,
  profileId: r.profile_id,
  kind: r.kind,
  name: r.name,
  amount: r.amount,
  currency: r.currency,
  cadence: r.cadence,
  nextDue: r.next_due,
  autopay: !!r.autopay,
  status: r.status,
  source: r.source,
  url: r.url,
  notes: r.notes,
  lastPaidAt: r.last_paid_at,
  createdAt: r.created_at,
  updatedAt: r.updated_at,
  remindedFor: r.reminded_for,
  dueDay: r.due_day,
});

export const publicBill = ({ remindedFor: _r, dueDay: _d, ...b }: BillFull): Bill => b;
const dayOf = (ts: number | null) => (ts == null ? null : new Date(ts).getDate());

function normalizeBill(input: Partial<BillInput>, prev?: BillFull) {
  const name = String(input.name ?? prev?.name ?? '').trim().slice(0, 120);
  if (!name) throw bad('Enter who the bill is from');
  const kind = input.kind ?? prev?.kind ?? 'bill';
  if (kind !== 'bill' && kind !== 'subscription') throw bad('Pick bill or subscription');
  const cadence = (input.cadence ?? prev?.cadence ?? (kind === 'subscription' ? 'monthly' : 'once')) as BillCadence;
  if (!CADENCES.includes(cadence)) throw bad('Pick how often it repeats');
  const amtRaw = input.amount !== undefined ? input.amount : (prev?.amount ?? null);
  const amount = amtRaw == null || (amtRaw as unknown) === '' ? null : Math.round(Number(amtRaw) * 100) / 100;
  if (amount != null && (!Number.isFinite(amount) || amount < 0)) throw bad('The amount must be a number');
  const nextDue = input.nextDue !== undefined ? parseDay(input.nextDue) : (prev?.nextDue ?? null);
  if (input.nextDue && nextDue == null) throw bad('The due date isn’t a full date — use YYYY-MM-DD, like 2026-12-15');
  const currency = String(input.currency ?? prev?.currency ?? 'USD').trim().toUpperCase().slice(0, 3) || 'USD';
  const status = input.status ?? prev?.status ?? 'active';
  if (!['active', 'paused', 'cancelled'].includes(status)) throw bad('Unknown status');
  const url = input.url !== undefined ? (input.url ? String(input.url).trim().slice(0, 500) : null) : (prev?.url ?? null);
  const notes = input.notes !== undefined ? (input.notes ? String(input.notes).trim().slice(0, 1000) : null) : (prev?.notes ?? null);
  return { name, kind, cadence, amount, nextDue, currency, status, url, notes, autopay: input.autopay ?? prev?.autopay ?? false };
}

export const bills = {
  list(profiles?: string[] | null): BillFull[] {
    return (db.prepare('SELECT * FROM bills ORDER BY next_due IS NULL, next_due, name').all() as BillRow[]).map(toBill).filter((b) => inScope(profiles, b.profileId));
  },
  get(id: string): BillFull | null {
    const r = db.prepare('SELECT * FROM bills WHERE id = ?').get(id) as BillRow | undefined;
    return r ? toBill(r) : null;
  },
  findByName(profileId: string, name: string): BillFull | null {
    const key = name.trim().toLowerCase();
    return bills.list([profileId]).find((b) => b.status !== 'cancelled' && b.name.toLowerCase() === key) ?? null;
  },
  create(input: BillInput, source = 'manual'): BillFull {
    const n = normalizeBill(input);
    const id = uid('bil');
    const ts = now();
    db.prepare(
      'INSERT INTO bills (id, profile_id, kind, name, amount, currency, cadence, next_due, due_day, autopay, status, source, url, notes, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
    ).run(id, input.profileId, n.kind, n.name, n.amount, n.currency, n.cadence, n.nextDue, dayOf(n.nextDue), n.autopay ? 1 : 0, n.status, source, n.url, n.notes, ts, ts);
    const b = bills.get(id)!;
    emit('bill', publicBill(b));
    return b;
  },
  update(id: string, input: Partial<BillInput>): BillFull | null {
    const prev = bills.get(id);
    if (!prev) return null;
    const n = normalizeBill(input, prev);
    const dueMoved = n.nextDue !== prev.nextDue;
    db.prepare(
      `UPDATE bills SET profile_id=?, kind=?, name=?, amount=?, currency=?, cadence=?, next_due=?, due_day=?, autopay=?, status=?, url=?, notes=?, updated_at=?${dueMoved ? ', reminded_for=NULL' : ''} WHERE id=?`,
    ).run(input.profileId || prev.profileId, n.kind, n.name, n.amount, n.currency, n.cadence, n.nextDue, dueMoved ? dayOf(n.nextDue) : (prev.dueDay ?? dayOf(n.nextDue)), n.autopay ? 1 : 0, n.status, n.url, n.notes, now(), id);
    const b = bills.get(id)!;
    emit('bill', publicBill(b));
    return b;
  },
  /** Paid: one-off bills are done; recurring ones move to their next date. */
  markPaid(id: string): BillFull | null {
    const b = bills.get(id);
    if (!b) return null;
    const base = b.nextDue ?? parseDay(now())!;
    let next = addCadence(base, b.cadence, b.dueDay);
    // If it was paid late, skip any periods already behind us.
    while (next != null && next < parseDay(now())!) next = addCadence(next, b.cadence, b.dueDay);
    db.prepare(
      `UPDATE bills SET last_paid_at=?, next_due=?, reminded_for=NULL, status=?, updated_at=? WHERE id=?`,
    ).run(now(), next, next == null && b.cadence === 'once' ? 'cancelled' : b.status, now(), id);
    const out = bills.get(id)!;
    emit('bill', publicBill(out));
    return out;
  },
  setReminded(id: string, due: number) {
    db.prepare('UPDATE bills SET reminded_for=? WHERE id=?').run(due, id);
  },
  /** Recurring charges that renew on their own (subscriptions, autopay) roll forward once the date passes. */
  rollPast(at = now()): BillFull[] {
    const today = parseDay(at)!;
    const out: BillFull[] = [];
    for (const b of bills.list()) {
      if (b.status !== 'active' || b.nextDue == null || b.nextDue >= today || b.cadence === 'once') continue;
      if (!(b.kind === 'subscription' || b.autopay)) continue;
      let next: number | null = b.nextDue;
      while (next != null && next < today) next = addCadence(next, b.cadence, b.dueDay);
      db.prepare('UPDATE bills SET next_due=?, last_paid_at=?, reminded_for=NULL, updated_at=? WHERE id=?').run(next, b.nextDue, now(), b.id);
      const nb = bills.get(b.id)!;
      emit('bill', publicBill(nb));
      out.push(nb);
    }
    return out;
  },
  remove(id: string): boolean {
    const r = db.prepare('DELETE FROM bills WHERE id = ?').run(id);
    if (r.changes) emitRemoved('bill', id);
    return r.changes > 0;
  },
};

// ─── shipments ──────────────────────────────────────────────────────────────

interface ShipRow {
  id: string;
  profile_id: string;
  carrier: Shipment['carrier'];
  tracking_number: string | null;
  description: string;
  status: ShipmentStatus;
  status_detail: string | null;
  eta: string | null;
  source: string;
  source_ref: string | null;
  last_checked_at: number | null;
  delivered_at: number | null;
  archived: number;
  created_at: number;
  updated_at: number;
}

export function trackingUrl(carrier: Shipment['carrier'], n: string | null): string | null {
  if (!n) return null;
  const e = encodeURIComponent(n);
  switch (carrier) {
    case 'ups':
      return `https://www.ups.com/track?tracknum=${e}`;
    case 'usps':
      return `https://tools.usps.com/go/TrackConfirmAction?tLabels=${e}`;
    case 'fedex':
      return `https://www.fedex.com/fedextrack/?trknbr=${e}`;
    case 'dhl':
      return `https://www.dhl.com/us-en/home/tracking/tracking-express.html?submit=1&tracking-id=${e}`;
    default:
      return null;
  }
}

export interface ShipmentFull extends Shipment {
  sourceRef: string | null;
}

const toShip = (r: ShipRow): ShipmentFull => ({
  id: r.id,
  profileId: r.profile_id,
  carrier: r.carrier,
  trackingNumber: r.tracking_number,
  description: r.description,
  status: r.status,
  statusDetail: r.status_detail,
  eta: r.eta,
  trackingUrl: trackingUrl(r.carrier, r.tracking_number),
  source: r.source,
  lastCheckedAt: r.last_checked_at,
  deliveredAt: r.delivered_at,
  archived: !!r.archived,
  createdAt: r.created_at,
  updatedAt: r.updated_at,
  sourceRef: r.source_ref,
});

export const publicShipment = ({ sourceRef: _s, ...x }: ShipmentFull): Shipment => x;

/** How far along a package is; a problem can follow any step before delivery. */
const STATUS_RANK: Record<ShipmentStatus, number> = { unknown: 0, pending: 1, in_transit: 2, out_for_delivery: 3, exception: 3, delivered: 4 };

export const shipments = {
  list(profiles?: string[] | null): ShipmentFull[] {
    return (db.prepare('SELECT * FROM shipments ORDER BY archived, created_at DESC').all() as ShipRow[]).map(toShip).filter((s) => inScope(profiles, s.profileId));
  },
  get(id: string): ShipmentFull | null {
    const r = db.prepare('SELECT * FROM shipments WHERE id = ?').get(id) as ShipRow | undefined;
    return r ? toShip(r) : null;
  },
  byNumber(profileId: string, n: string): ShipmentFull | null {
    const r = db.prepare('SELECT * FROM shipments WHERE profile_id = ? AND tracking_number = ?').get(profileId, n) as ShipRow | undefined;
    return r ? toShip(r) : null;
  },
  /** Add, or update the one with the same tracking number. Returns [shipment, created]. */
  upsert(input: ShipmentInput & { source?: string; sourceRef?: string | null }): [ShipmentFull, boolean] {
    const num = input.trackingNumber ? String(input.trackingNumber).replace(/\s+/g, '').toUpperCase().slice(0, 40) : null;
    const carrier = input.carrier && CARRIERS.includes(input.carrier) ? input.carrier : num ? guessCarrier(num) : 'other';
    const status = input.status && SHIP_STATUSES.includes(input.status) ? input.status : undefined;
    const existing = num ? shipments.byNumber(input.profileId, num) : null;
    if (existing) {
      const patch: Partial<ShipmentInput> = {};
      if (input.description && (existing.description === 'Package' || !existing.description)) patch.description = input.description;
      // Emails arrive out of order (and scans re-read old ones): only ever move a package forward.
      const forward = !!status && status !== 'unknown' && !existing.archived && existing.status !== 'delivered' && STATUS_RANK[status] >= STATUS_RANK[existing.status];
      if (forward) {
        patch.status = status;
        if (input.statusDetail) patch.statusDetail = input.statusDetail;
      }
      if (input.eta && existing.status !== 'delivered' && (forward || !status)) patch.eta = input.eta;
      return [Object.keys(patch).length ? shipments.update(existing.id, patch)! : existing, false];
    }
    if (!num && !input.description?.trim()) throw bad('Enter a tracking number or what the package is');
    const id = uid('shp');
    const ts = now();
    db.prepare(
      'INSERT INTO shipments (id, profile_id, carrier, tracking_number, description, status, status_detail, eta, source, source_ref, delivered_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
    ).run(
      id,
      input.profileId,
      carrier,
      num,
      (input.description ?? '').trim().slice(0, 160) || 'Package',
      status ?? 'pending',
      input.statusDetail ?? null,
      input.eta ?? null,
      input.source ?? 'manual',
      input.sourceRef ?? null,
      status === 'delivered' ? ts : null,
      ts,
      ts,
    );
    const s = shipments.get(id)!;
    emit('shipment', publicShipment(s));
    return [s, true];
  },
  update(id: string, input: Partial<ShipmentInput> & { lastCheckedAt?: number }): ShipmentFull | null {
    const prev = shipments.get(id);
    if (!prev) return null;
    const status = input.status && SHIP_STATUSES.includes(input.status) ? input.status : prev.status;
    const carrier = input.carrier && CARRIERS.includes(input.carrier) ? input.carrier : prev.carrier;
    const num = input.trackingNumber !== undefined ? (input.trackingNumber ? String(input.trackingNumber).replace(/\s+/g, '').toUpperCase() : null) : prev.trackingNumber;
    db.prepare(
      'UPDATE shipments SET profile_id=?, carrier=?, tracking_number=?, description=?, status=?, status_detail=?, eta=?, last_checked_at=?, delivered_at=?, archived=?, updated_at=? WHERE id=?',
    ).run(
      input.profileId || prev.profileId,
      carrier,
      num,
      input.description !== undefined ? String(input.description).trim().slice(0, 160) || 'Package' : prev.description,
      status,
      input.statusDetail !== undefined ? input.statusDetail : prev.statusDetail,
      input.eta !== undefined ? input.eta : prev.eta,
      input.lastCheckedAt ?? prev.lastCheckedAt,
      status === 'delivered' ? (prev.deliveredAt ?? now()) : null,
      input.archived !== undefined ? (input.archived ? 1 : 0) : prev.archived ? 1 : 0,
      now(),
      id,
    );
    const s = shipments.get(id)!;
    emit('shipment', publicShipment(s));
    return s;
  },
  remove(id: string): boolean {
    const r = db.prepare('DELETE FROM shipments WHERE id = ?').run(id);
    if (r.changes) emitRemoved('shipment', id);
    return r.changes > 0;
  },
};

/** Carrier from the shape of a tracking number. */
export function guessCarrier(n: string): Shipment['carrier'] {
  const s = n.toUpperCase();
  if (/^1Z[0-9A-Z]{16}$/.test(s)) return 'ups';
  if (/^TBA\d{9,}$/.test(s)) return 'amazon';
  if (/^(94|93|92|95)\d{18,20}$/.test(s) || /^[A-Z]{2}\d{9}US$/.test(s)) return 'usps';
  if (/^\d{12}$|^\d{15}$/.test(s)) return 'fedex';
  if (/^\d{10}$/.test(s) || /^JJD\d+$/.test(s)) return 'dhl';
  return 'other';
}

// ─── follow-ups ─────────────────────────────────────────────────────────────

interface FollowRow {
  id: string;
  profile_id: string;
  account_id: string;
  message_id: string;
  thread_id: string | null;
  rfc_message_id: string | null;
  recipients: string;
  subject: string;
  sent_at: number;
  remind_at: number;
  status: FollowUp['status'];
  draft_id: string | null;
  created_at: number;
  updated_at: number;
  excerpt: string | null;
}

export interface FollowUpFull extends FollowUp {
  rfcMessageId: string | null;
  /** A short excerpt of what the user wrote (for the nudge draft). */
  excerpt: string | null;
}

const EXCERPT_MAX = 600;

const toFollow = (r: FollowRow): FollowUpFull => ({
  id: r.id,
  profileId: r.profile_id,
  accountId: r.account_id,
  messageId: r.message_id,
  threadId: r.thread_id,
  to: r.recipients,
  subject: r.subject,
  sentAt: r.sent_at,
  remindAt: r.remind_at,
  status: r.status,
  draftId: r.draft_id,
  createdAt: r.created_at,
  updatedAt: r.updated_at,
  rfcMessageId: r.rfc_message_id,
  excerpt: r.excerpt ?? null,
});

export const publicFollowUp = ({ rfcMessageId: _r, excerpt: _e, ...f }: FollowUpFull): FollowUp => f;

export const followups = {
  list(profiles?: string[] | null): FollowUpFull[] {
    return (db.prepare('SELECT * FROM followups ORDER BY remind_at DESC').all() as FollowRow[]).map(toFollow).filter((f) => inScope(profiles, f.profileId));
  },
  get(id: string): FollowUpFull | null {
    const r = db.prepare('SELECT * FROM followups WHERE id = ?').get(id) as FollowRow | undefined;
    return r ? toFollow(r) : null;
  },
  byMessage(accountId: string, messageId: string): FollowUpFull | null {
    const r = db.prepare('SELECT * FROM followups WHERE account_id = ? AND message_id = ?').get(accountId, messageId) as FollowRow | undefined;
    return r ? toFollow(r) : null;
  },
  /** Start waiting on a sent message (no-op if it's already tracked). */
  add(f: {
    profileId: string;
    accountId: string;
    messageId: string;
    threadId: string | null;
    rfcMessageId: string | null;
    to: string;
    subject: string;
    sentAt: number;
    remindAt: number;
    excerpt?: string | null;
  }): FollowUpFull {
    const existing = followups.byMessage(f.accountId, f.messageId);
    if (existing) return existing;
    const id = uid('fol');
    const ts = now();
    const excerpt = f.excerpt?.trim() ? truncate(f.excerpt.trim(), EXCERPT_MAX) : null;
    db.prepare(
      'INSERT INTO followups (id, profile_id, account_id, message_id, thread_id, rfc_message_id, recipients, subject, sent_at, remind_at, status, created_at, updated_at, excerpt) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
    ).run(id, f.profileId, f.accountId, f.messageId, f.threadId, f.rfcMessageId, truncate(f.to, 300), truncate(f.subject, 300), f.sentAt, f.remindAt, 'waiting', ts, ts, excerpt);
    const out = followups.get(id)!;
    emit('followup', publicFollowUp(out));
    return out;
  },
  update(id: string, patch: Partial<Pick<FollowUp, 'status' | 'remindAt' | 'draftId'>>): FollowUpFull | null {
    const prev = followups.get(id);
    if (!prev) return null;
    if (patch.status && !['waiting', 'replied', 'nudged', 'dismissed'].includes(patch.status)) throw bad('Unknown status');
    db.prepare('UPDATE followups SET status=?, remind_at=?, draft_id=?, updated_at=? WHERE id=?').run(
      patch.status ?? prev.status,
      patch.remindAt ?? prev.remindAt,
      patch.draftId !== undefined ? patch.draftId : prev.draftId,
      now(),
      id,
    );
    const out = followups.get(id)!;
    emit('followup', publicFollowUp(out));
    return out;
  },
  remove(id: string): boolean {
    const r = db.prepare('DELETE FROM followups WHERE id = ?').run(id);
    if (r.changes) emitRemoved('followup', id);
    return r.changes > 0;
  },
};

export function trackersSnapshot(profiles?: string[] | null): Trackers {
  const recent = now() - 30 * 86400_000;
  return {
    watches: watches.list(profiles).map(publicWatch),
    bills: bills.list(profiles).map(publicBill),
    shipments: shipments
      .list(profiles)
      .filter((s) => !s.archived || s.updatedAt > recent)
      .map(publicShipment),
    followups: followups
      .list(profiles)
      .filter((f) => f.status === 'waiting' || f.status === 'nudged' || f.updatedAt > recent)
      .map(publicFollowUp),
  };
}

/** Remove everything a profile owned (used when a profile is deleted). */
export function dropProfileTrackers(profileId: string) {
  const tables: Array<[string, TrackerKind]> = [
    ['watches', 'watch'],
    ['bills', 'bill'],
    ['shipments', 'shipment'],
    ['followups', 'followup'],
  ];
  for (const [table, kind] of tables) {
    const ids = (db.prepare(`SELECT id FROM ${table} WHERE profile_id = ?`).all(profileId) as Array<{ id: string }>).map((r) => r.id);
    db.prepare(`DELETE FROM ${table} WHERE profile_id = ?`).run(profileId);
    for (const id of ids) emitRemoved(kind, id);
  }
}

