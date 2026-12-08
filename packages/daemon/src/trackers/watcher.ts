import { logger } from '../core/log.js';
import { errMsg, now, truncate } from '../core/util.js';
import { watches, type WatchFull } from '../store/trackers.js';
import { loadPage } from './page.js';
import { money, tell } from './notify.js';

const log = logger('watcher');

const norm = (s: string) => s.toLowerCase().replace(/\s+/g, ' ');

/** Lines that change on every load and mean nothing ("updated 3 minutes ago", clocks, counters). */
const NOISE = /\b\d+\s*(sec|second|min|minute|hour|hr)s?\s+ago\b|\b(just now|today at|last updated)\b|^\d{1,2}:\d{2}(:\d{2})?\s*(am|pm)?$/i;

function linesOf(text: string): string[] {
  return text
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l.length > 1 && !NOISE.test(l));
}

/** The first price after the phrase; failing that, the closest one before it. */
function priceNear(text: string, phrase: string): number | null {
  const i = text.toLowerCase().indexOf(phrase.toLowerCase());
  if (i < 0) return null;
  const after = pricesIn(text.slice(i, i + 1800));
  if (after.length) return after[0]!.value;
  const before = pricesIn(text.slice(Math.max(0, i - 300), i));
  return before.length ? before[before.length - 1]!.value : null;
}

/** The part of the page around a phrase (or the whole page). */
function focus(text: string, phrase: string | null): string | null {
  if (!phrase) return text;
  const i = text.toLowerCase().indexOf(phrase.toLowerCase());
  if (i < 0) return null;
  return text.slice(Math.max(0, i - 200), i + 1800);
}

const CUR = String.raw`(?:US\$|CA\$|C\$|A\$|AU\$|NZ\$|HK\$|\$|€|£|¥|₹|₩|R\$|CHF\s?|USD\s?|EUR\s?|GBP\s?)`;
// Thousands separators: comma or a non-breaking space. Never a plain space or a line break ("$19\n200 sold", "$25 100% cotton").
const NUM = String.raw`(\d{1,3}(?:,\d{3})+(?:\.\d{1,2})?(?!\d)|\d{1,3}(?:[\u00a0\u202f]\d{3})+(?:[.,]\d{1,2})?(?!\d)|\d{1,3}(?:\.\d{3})+(?:,\d{1,2})?(?!\d)|\d+,\d{1,2}(?!\d)|\d+(?:\.\d{1,2})?(?!\d))`;
/** Currencies written after the amount ("19,99 €", "249 kr"). */
const CUR_AFTER = String.raw`[ \u00a0\u202f]?(?:€|EUR\b|£|zł|kr\b|CHF\b|Kč)`;
const PRICE_BEFORE = new RegExp(`${CUR}[ \u00a0]?${NUM}`, 'gi');
const PRICE_AFTER = new RegExp(`${NUM}${CUR_AFTER}`, 'gi');

/** Every price in a piece of text, in order. */
function pricesIn(text: string): Array<{ at: number; value: number }> {
  const out: Array<{ at: number; value: number }> = [];
  for (const re of [PRICE_BEFORE, PRICE_AFTER]) {
    for (const m of text.matchAll(re)) {
      const value = toNumber(m[1]!);
      if (value != null) out.push({ at: m.index ?? 0, value });
    }
  }
  return out.sort((a, b) => a.at - b.at);
}

function toNumber(raw: string): number | null {
  let s = raw.replace(/\s/g, '');
  // "1.299,99" (European) vs "1,299.99"
  if (/^\d{1,3}(\.\d{3})+(,\d{1,2})?$/.test(s) || /^\d+,\d{1,2}$/.test(s)) s = s.replace(/\./g, '').replace(',', '.');
  else s = s.replace(/,/g, '');
  const n = Number(s);
  return Number.isFinite(n) && n > 0 ? n : null;
}

/** Best guess at the item's price: structured data first, then the first amount in the (focused) text. */
export function findPrice(html: string, text: string, phrase: string | null): number | null {
  if (!phrase) {
    const structured = [
      /"price"\s*:\s*"?(\d[\d,.]*)"?/i,
      /property=["']product:price:amount["'][^>]*content=["'](\d[\d,.]*)["']/i,
      /content=["'](\d[\d,.]*)["'][^>]*property=["']product:price:amount["']/i,
      /itemprop=["']price["'][^>]*content=["'](\d[\d,.]*)["']/i,
      /content=["'](\d[\d,.]*)["'][^>]*itemprop=["']price["']/i,
    ];
    for (const re of structured) {
      const m = html.match(re);
      const n = m ? toNumber(m[1]!) : null;
      if (n) return n;
    }
  }
  if (phrase) {
    const near = priceNear(text, phrase);
    if (near != null) return near;
  }
  return pricesIn(text)[0]?.value ?? null;
}

function diff(prev: string, next: string): { added: string[]; removed: string[] } {
  const a = new Set(linesOf(prev));
  const b = new Set(linesOf(next));
  return { added: [...b].filter((l) => !a.has(l)), removed: [...a].filter((l) => !b.has(l)) };
}

const running = new Set<string>();
/** Watches edited while a check was running: check again with the new settings once it finishes. */
const again = new Set<string>();
/** Watches whose "can't check" warning has gone out; cleared by the next good check. */
const warned = new Set<string>();

const sameCondition = (a: WatchFull, b: WatchFull) =>
  a.url === b.url && a.mode === b.mode && a.target === b.target && a.threshold === b.threshold && a.useBrowser === b.useBrowser;

/** Check one watch now and tell the user if its condition was met. */
export async function checkWatch(w: WatchFull, opts: { manual?: boolean } = {}): Promise<WatchFull | null> {
  if (running.has(w.id)) {
    again.add(w.id);
    return watches.get(w.id);
  }
  running.add(w.id);
  try {
    const page = await loadPage(w.url, { useBrowser: w.useBrowser, profileId: w.profileId });
    // Edited (or deleted) while the page loaded: this reading belongs to the old settings.
    const cur = watches.get(w.id);
    if (!cur || !sameCondition(cur, w)) {
      if (cur) again.add(w.id);
      return cur;
    }
    const out = evaluate(cur, page, now());
    warned.delete(w.id);
    return out;
  } catch (e) {
    const msg = errMsg(e);
    log.warn(`watch ${w.id} (${w.url}): ${msg}`);
    const cur = watches.get(w.id);
    if (!cur || !sameCondition(cur, w)) {
      if (cur) again.add(w.id);
      return cur;
    }
    const fails = (cur.failCount ?? 0) + 1;
    if (fails >= 3 && !opts.manual && !warned.has(w.id)) {
      warned.add(w.id);
      tell(w.profileId, `Can’t check ${w.name}`, `${msg}\n\nDot will keep trying. ${w.url}`, 'warning', { chat: false });
    }
    return watches.record(w.id, { error: msg, failCount: fails });
  } finally {
    running.delete(w.id);
    if (again.delete(w.id)) {
      const next = watches.get(w.id);
      if (next?.enabled) void checkWatch(next, opts);
    }
  }
}

/** Compare a fresh reading with the last one, alert if the condition is met, and store it. */
function evaluate(w: WatchFull, page: { html: string; text: string }, t: number): WatchFull | null {
    switch (w.mode) {
      case 'change': {
        const scoped = focus(page.text, w.target);
        if (scoped == null) throw new Error(`Couldn’t find “${w.target}” on the page any more.`);
        const text = truncate(scoped, 60_000);
        if (w.lastText == null) return watches.record(w.id, { lastText: text, lastValue: truncate(linesOf(text).slice(0, 3).join(' · '), 300), error: null, failCount: 0 });
        const d = diff(w.lastText, text);
        const changedChars = [...d.added, ...d.removed].join('').length;
        if (!d.added.length && !d.removed.length) return watches.record(w.id, { error: null, failCount: 0 });
        if (changedChars < 6) return watches.record(w.id, { lastText: text, error: null, failCount: 0 });
        const summary = d.added.length
          ? `New: ${d.added.slice(0, 3).map((l) => `“${truncate(l, 120)}”`).join(', ')}${d.added.length > 3 ? ` and ${d.added.length - 3} more` : ''}`
          : `Removed: ${d.removed.slice(0, 3).map((l) => `“${truncate(l, 120)}”`).join(', ')}`;
        tell(w.profileId, `${w.name} changed`, `${summary}\n\n${w.url}`);
        return watches.record(w.id, { lastText: text, lastChangedAt: t, lastChange: summary, lastValue: truncate(d.added[0] ?? d.removed[0] ?? '', 300), error: null, failCount: 0 });
      }
      case 'appears':
      case 'vanishes': {
        const present = norm(page.text).includes(norm(w.target ?? ''));
        // "Gone" only counts once it has been seen there: a typo, or a page that loaded without it (a sign-in wall),
        // would otherwise report it gone on the very first check.
        const met = w.mode === 'appears' ? present : !present && (w.lastValue === 'On the page' || !!w.triggeredAt);
        const value = present ? 'On the page' : 'Not on the page';
        if (met && !w.triggeredAt) {
          const what = w.mode === 'appears' ? `“${w.target}” is on the page now.` : `“${w.target}” is gone from the page.`;
          tell(w.profileId, w.name, `${what}\n\n${w.url}`, 'urgent');
          return watches.record(w.id, { lastValue: value, triggeredAt: t, lastChangedAt: t, lastChange: what, error: null, failCount: 0 });
        }
        return watches.record(w.id, {
          lastValue: value,
          triggeredAt: met ? w.triggeredAt : null,
          lastChangedAt: value !== w.lastValue && w.lastValue ? t : w.lastChangedAt,
          error: null,
          failCount: 0,
        });
      }
      case 'price': {
        const price = findPrice(page.html, page.text, w.target);
        if (price == null) throw new Error(w.target ? `Couldn’t find a price near “${w.target}”.` : 'Couldn’t find a price on the page — add a phrase next to the price to focus on.');
        const prev = w.lastValue ? Number(w.lastValue) : null;
        const lowest = w.lowestPrice == null ? price : Math.min(w.lowestPrice, price);
        let triggeredAt = w.triggeredAt;
        let lastChange = w.lastChange;
        let changedAt = w.lastChangedAt;
        if (prev != null && Math.abs(price - prev) >= 0.01) {
          changedAt = t;
          lastChange = `${money(prev)} → ${money(price)}`;
        }
        if (w.threshold != null) {
          if (price <= w.threshold && !triggeredAt) {
            tell(w.profileId, `Price target hit: ${w.name}`, `Now **${money(price)}** (your target ${money(w.threshold)}${prev != null && prev !== price ? `, was ${money(prev)}` : ''}).\n\n${w.url}`, 'urgent');
            triggeredAt = t;
          } else if (price > w.threshold) triggeredAt = null;
        } else if (prev != null && price < prev - 0.005) {
          tell(w.profileId, `Price drop: ${w.name}`, `${money(prev)} → **${money(price)}**${price <= lowest ? ' (lowest Clara has seen)' : ''}.\n\n${w.url}`);
        }
        return watches.record(w.id, { lastValue: String(price), lowestPrice: lowest, triggeredAt, lastChange, lastChangedAt: changedAt, error: null, failCount: 0 });
      }
    }
}

/** Check every watch that's due (two at a time). */
export async function runDueWatches() {
  const due = watches.due().filter((w) => !running.has(w.id));
  for (let i = 0; i < due.length; i += 2) {
    await Promise.all(due.slice(i, i + 2).map((w) => checkWatch(w)));
  }
}
