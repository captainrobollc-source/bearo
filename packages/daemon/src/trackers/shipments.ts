import type { Shipment, ShipmentStatus } from '@dot/shared';
import { logger } from '../core/log.js';
import { errMsg, now, truncate } from '../core/util.js';
import { shipments, trackingUrl, type ShipmentFull } from '../store/trackers.js';
import { loadPage } from './page.js';
import { tell } from './notify.js';

const log = logger('packages');

export interface FoundTracking {
  carrier: Shipment['carrier'];
  number: string;
}

/** Tracking numbers in an email: distinctive formats directly, ambiguous ones only from carrier links or nearby carrier names. */
export function extractTracking(text: string): FoundTracking[] {
  const out = new Map<string, FoundTracking>();
  const add = (carrier: Shipment['carrier'], n: string) => {
    const k = n.toUpperCase();
    if (!out.has(k)) out.set(k, { carrier, number: k });
  };
  for (const m of text.matchAll(/\b1Z[0-9A-Z]{16}\b/gi)) add('ups', m[0]);
  for (const m of text.matchAll(/\b(9[2-5]\d{18,20})\b/g)) add('usps', m[1]!);
  for (const m of text.matchAll(/\b([A-Z]{2}\d{9}US)\b/g)) add('usps', m[1]!);
  for (const m of text.matchAll(/tLabels=([0-9A-Z]{10,34})/gi)) add('usps', m[1]!);
  for (const m of text.matchAll(/\b(TBA\d{9,13})\b/g)) add('amazon', m[1]!);
  for (const m of text.matchAll(/fedex\.com\/[^\s"'<>]*?(?:trknbr|tracknumbers|trackingnumber|tracknum)=(\d{12,15})/gi)) add('fedex', m[1]!);
  for (const m of text.matchAll(/dhl\.[a-z.]+\/[^\s"'<>]*?(?:tracking-id|AWB|trackingnumber|tracking_number)=(\d{10,11})/gi)) add('dhl', m[1]!);
  // "FedEx tracking number: 123456789012"
  for (const m of text.matchAll(/fedex[^\n]{0,80}?\b(\d{12}|\d{15})\b/gi)) add('fedex', m[1]!);
  for (const m of text.matchAll(/\bdhl[^\n]{0,80}?\b(\d{10})\b/gi)) add('dhl', m[1]!);
  return [...out.values()].slice(0, 5);
}

/** Shipping words in a subject/snippet worth opening the email for. */
export const SHIPPING_HINT = /\b(shipped|has shipped|on (its|the) way|out for delivery|delivered|tracking|shipment|in transit|delivery (update|attempt)|arriving|your package|your order)\b/i;

/** Status words, most specific first. */
const STATUS_CHECKS: Array<[RegExp, ShipmentStatus]> = [
  [/\bout for delivery\b/i, 'out_for_delivery'],
  [/\b(delivery exception|exception|delayed|delivery attempted|attempted delivery|action required|returned to sender|undeliverable|held at|delivery issue)\b/i, 'exception'],
  [/\bdelivered\b/i, 'delivered'],
  [/\b(in transit|on (its|the) way|shipped|departed|arrived at|picked up|accepted at|processed at|moving through)\b/i, 'in_transit'],
  [/\b(label created|shipping label|pre-?shipment|order processed|awaiting item|info received|preparing to ship)\b/i, 'pending'],
];

/** Step names carrier pages show in their progress bars, whatever the package's actual state. */
const MILESTONES: Array<[RegExp, ShipmentStatus]> = [
  [/^(label created|shipping label created|order (placed|processed)|pre-?shipment|info(rmation)? received|ordered)$/i, 'pending'],
  [/^(we have your package|picked up|shipped|in transit|on the way|accepted|moving through network)$/i, 'in_transit'],
  [/^out for delivery$/i, 'out_for_delivery'],
  [/^(delivered|delivery)$/i, 'delivered'],
];
const CURRENT_MARK = /^(active|current|in progress)$/i;
const ANY_MARK = /^(active|current|in progress|inactive|complete|completed|done|incomplete|upcoming|not started)$/i;

/**
 * Find a progress bar (three or more step names on their own lines, close together).
 * Returns the step marked current, if the page marks one, and the lines to ignore.
 */
function progressBar(lines: string[]): { current: { status: ShipmentStatus; label: string } | null; ignore: Set<number> } {
  const hits: Array<{ i: number; status: ShipmentStatus; label: string }> = [];
  lines.forEach((raw, i) => {
    const t = raw.trim();
    if (t.length > 32) return;
    const hit = MILESTONES.find(([re]) => re.test(t));
    if (hit) hits.push({ i, status: hit[1], label: t });
  });
  const ignore = new Set<number>();
  let current: { status: ShipmentStatus; label: string } | null = null;
  let group: typeof hits = [];
  const flush = () => {
    if (new Set(group.map((h) => h.status)).size >= 3) {
      for (const h of group) {
        ignore.add(h.i);
        const next = lines[h.i + 1]?.trim() ?? '';
        if (ANY_MARK.test(next)) ignore.add(h.i + 1);
        if (CURRENT_MARK.test(next)) current = { status: h.status, label: h.label };
      }
    }
    group = [];
  };
  for (const h of hits) {
    if (group.length && h.i - group[group.length - 1]!.i > 3) flush();
    group.push(h);
  }
  flush();
  return { current, ignore };
}

/**
 * The package's status from an email or a carrier page. A progress bar's marked step wins (unless the page also
 * reports a problem); otherwise the first status phrase in the text, since pages and emails lead with the latest news.
 */
export function statusFrom(text: string): { status: ShipmentStatus; detail: string } | null {
  const lines = text.split('\n');
  const bar = progressBar(lines);
  const rest = bar.ignore.size ? lines.filter((_, i) => !bar.ignore.has(i)).join('\n') : text;
  let best: { status: ShipmentStatus; index: number; match: string } | null = null;
  for (const [re, status] of STATUS_CHECKS) {
    const m = rest.match(re);
    if (m && (best === null || (m.index ?? 0) < best.index)) best = { status, index: m.index ?? 0, match: m[0] };
  }
  if (bar.current && best?.status !== 'exception') {
    const { status, label } = bar.current;
    return { status, detail: label.replace(/^delivery$/i, 'Delivered') };
  }
  if (!best) return null;
  const i = best.index;
  const end = rest.indexOf('\n', i);
  const line = rest.slice(rest.lastIndexOf('\n', i) + 1, end > 0 ? end : i + 120);
  return { status: best.status, detail: truncate(line.trim() || best.match, 140) };
}

export function etaFrom(text: string): string | null {
  const m = text.match(
    /\b(?:estimated|expected|scheduled|anticipated|arriving|arrives)(?: delivery)?(?: date)?[:\s-]*((?:mon|tue|wed|thu|fri|sat|sun)[a-z]*,?\s+)?([a-z]{3,9}\.?\s+\d{1,2}(?:,?\s*\d{4})?|\d{1,2}\/\d{1,2}(?:\/\d{2,4})?|today|tomorrow)/i,
  );
  return m ? truncate(`${m[1] ?? ''}${m[2]}`.trim(), 40) : null;
}

const LABEL: Record<ShipmentStatus, string> = {
  pending: 'Label created',
  in_transit: 'In transit',
  out_for_delivery: 'Out for delivery',
  delivered: 'Delivered',
  exception: 'Delivery problem',
  unknown: 'Unknown',
};

/** Tell the user about the status changes that matter. */
export function announce(prev: ShipmentStatus | null, s: ShipmentFull) {
  if (prev === s.status) return;
  const what = s.description !== 'Package' ? s.description : `${s.carrier.toUpperCase()} ${s.trackingNumber ?? ''}`.trim();
  if (s.status === 'out_for_delivery') tell(s.profileId, `Out for delivery: ${what}`, `${s.statusDetail ?? 'Arriving today.'}${s.trackingUrl ? `\n\n${s.trackingUrl}` : ''}`, 'info', { chat: false });
  else if (s.status === 'delivered') tell(s.profileId, `Delivered: ${what}`, s.statusDetail ?? 'Your package was delivered.', 'success', { chat: false });
  else if (s.status === 'exception')
    tell(s.profileId, `Package problem: ${what}`, `${s.statusDetail ?? 'The carrier reported a problem.'}${s.trackingUrl ? `\n\n${s.trackingUrl}` : ''}`, 'urgent');
}

/** Track (or update) packages mentioned in an email. Returns how many new packages it added. */
export function trackFromEmail(profileId: string, mail: { subject: string; from: string; body: string; id: string; account: string }): number {
  const found = extractTracking(mail.body);
  const st = statusFrom(`${mail.subject}\n${mail.body.slice(0, 1500)}`);
  const eta = etaFrom(`${mail.subject}\n${mail.body}`);
  const merchant = (mail.from.match(/^"?([^"<]+?)"?\s*</)?.[1] ?? mail.from.split('@')[1] ?? '').trim();
  const desc = truncate(mail.subject.replace(/^(fwd?|re):\s*/i, '').trim(), 100) || (merchant ? `Order from ${merchant}` : 'Package');
  let n = 0;
  for (const f of found) {
    const before = shipments.byNumber(profileId, f.number);
    const [s, created] = shipments.upsert({
      profileId,
      carrier: f.carrier,
      trackingNumber: f.number,
      description: desc,
      status: st?.status ?? (before ? undefined : 'pending'),
      statusDetail: st ? `${LABEL[st.status]} — from ${merchant || 'email'}` : null,
      eta,
      source: 'email',
      sourceRef: `${mail.account}:${mail.id}`,
    });
    if (created) n++;
    if (created) tell(profileId, 'Tracking a package', `${s.description} · ${s.carrier.toUpperCase()} ${s.trackingNumber}${eta ? ` · expected ${eta}` : ''}`, 'info', { chat: false });
    else announce(before?.status ?? null, s);
  }
  return n;
}

const inFlight = new Map<string, Promise<ShipmentFull>>();

/** Look the package up on the carrier's own site (best effort: some carriers block automated visits). One check per package at a time. */
export function refreshShipment(s: ShipmentFull): Promise<ShipmentFull> {
  const running = inFlight.get(s.id);
  if (running) return running;
  const p = lookUp(s).finally(() => inFlight.delete(s.id));
  inFlight.set(s.id, p);
  return p;
}

async function lookUp(s: ShipmentFull): Promise<ShipmentFull> {
  const url = trackingUrl(s.carrier, s.trackingNumber);
  if (!url) return shipments.update(s.id, { lastCheckedAt: now() }) ?? s;
  try {
    const page = await loadPage(url, { useBrowser: true, profileId: s.profileId });
    const cur = shipments.get(s.id);
    if (!cur) return s;
    const at = page.text.toUpperCase().indexOf(s.trackingNumber!.toUpperCase());
    // No tracking number on the page means the results didn't load (consent wall, script error). Banners like
    // "packages may be delayed" must not be read as this package's status.
    if (at < 0) return shipments.update(s.id, { lastCheckedAt: now() }) ?? cur;
    const scope = page.text.slice(at, at + 2500);
    const st = statusFrom(scope);
    const eta = etaFrom(scope);
    const keep = cur.status === 'delivered' && st?.status !== 'delivered';
    const next = shipments.update(s.id, {
      lastCheckedAt: now(),
      ...(st && !keep ? { status: st.status, statusDetail: st.detail } : {}),
      ...(eta && cur.status !== 'delivered' ? { eta } : {}),
    })!;
    announce(cur.status, next);
    return next;
  } catch (e) {
    log.info(`couldn't refresh ${s.carrier} ${s.trackingNumber}: ${errMsg(e)}`);
    return shipments.update(s.id, { lastCheckedAt: now() }) ?? s;
  }
}

let sweeping: Promise<void> | null = null;

/** Refresh packages still on their way (every few hours), and tuck away ones delivered days ago. Never two sweeps at once. */
export function refreshShipments(opts: { everyMs?: number } = {}): Promise<void> {
  if (sweeping) return sweeping;
  sweeping = sweep(opts.everyMs ?? 4 * 3600_000).finally(() => {
    sweeping = null;
  });
  return sweeping;
}

async function sweep(every: number) {
  for (const s of shipments.list()) {
    if (s.archived) continue;
    if (s.status === 'delivered') {
      if (s.deliveredAt && now() - s.deliveredAt > 3 * 86400_000) shipments.update(s.id, { archived: true });
      continue;
    }
    // Give up on packages that have gone quiet for 45 days.
    if (now() - s.createdAt > 45 * 86400_000) {
      shipments.update(s.id, { archived: true });
      continue;
    }
    if (!trackingUrl(s.carrier, s.trackingNumber)) continue;
    if (s.lastCheckedAt && now() - s.lastCheckedAt < every) continue;
    await refreshShipment(s);
  }
}
