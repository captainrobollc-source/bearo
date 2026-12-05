import type { TrackerState } from '../store';

export const DAY = 86400_000;

export const startOfDay = (ts = Date.now()) => {
  const d = new Date(ts);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
};

/**
 * What needs the user on the Tracking page. The sidebar pill (`total`) and the page's alert dots both use this,
 * so they always agree.
 */
export function trackerAlerts(t: TrackerState, profile = '', at = Date.now()) {
  const scope = <T extends { profileId: string }>(xs: T[]) => (profile ? xs.filter((x) => x.profileId === profile) : xs);
  const today = startOfDay(at);
  const watches = scope(Object.values(t.watch)).filter((w) => w.enabled && (w.triggeredAt || w.error)).length;
  // Bills you pay yourself, due today or tomorrow (or overdue). Subscriptions and autopay take care of themselves.
  const bills = scope(Object.values(t.bill)).filter(
    (b) => b.status === 'active' && b.kind === 'bill' && !b.autopay && b.nextDue != null && b.nextDue < today + 2 * DAY,
  ).length;
  const packages = scope(Object.values(t.shipment)).filter((s) => !s.archived && (s.status === 'out_for_delivery' || s.status === 'exception')).length;
  const followups = scope(Object.values(t.followup)).filter((f) => f.status === 'nudged').length;
  return { watches, bills, packages, followups, total: bills + packages + followups };
}

/**
 * A typed amount: "$1,299.00", "1299", "12,50" or "1.234,56" (comma decimals), "€5".
 * Returns null for an empty field and NaN for anything that isn't a number.
 */
export function parseAmount(raw: string): number | null {
  const t = raw.trim();
  if (!t) return null;
  let s = t.replace(/[^\d.,]/g, '');
  if (!s) return NaN;
  if (s.lastIndexOf(',') > s.lastIndexOf('.') && /,\d{1,2}$/.test(s)) s = s.replace(/\./g, '').replace(',', '.');
  else s = s.replace(/,/g, '');
  const n = Number(s);
  return Number.isFinite(n) && n >= 0 ? n : NaN;
}
