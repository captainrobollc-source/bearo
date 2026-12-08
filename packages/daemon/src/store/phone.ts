import { config } from '../core/config.js';
import { kvGet, kvSet } from '../core/db.js';
import { now } from '../core/util.js';

/**
 * What Clara put on the user's phone outside the Telegram conversation itself: approval cards and what became of
 * them, alerts, and the results of tasks approved from the phone. A Telegram message like "well what did you get?" or
 * "no, on the test" is usually about the newest of these, which the main chat's history doesn't hold.
 */
export interface PhoneEntry {
  at: number;
  text: string;
  profileIds: string[];
  /** The chat the thing belongs to, when it isn't the Telegram conversation. */
  chatId?: string | null;
  taskId?: string | null;
  /** A later note with the same key replaces the earlier one (a card, then what was decided on it). */
  key?: string;
}

const LOG_KEY = 'telegram.recent';
const FOLLOW_KEY = 'telegram.follow';
const KEEP_MS = 24 * 60 * 60_000;
const MAX_ENTRIES = 30;
/** How long after an approval from the phone its task's outcome is still sent there. */
const FOLLOW_MS = 3 * 60 * 60_000;

export function notePhone(e: Omit<PhoneEntry, 'at'>): void {
  const cutoff = now() - KEEP_MS;
  const list = kvGet<PhoneEntry[]>(LOG_KEY, []).filter((x) => x.at > cutoff && (!e.key || x.key !== e.key));
  list.push({ ...e, text: e.text.replace(/\s+/g, ' ').trim().slice(0, 600), at: now() });
  kvSet(LOG_KEY, list.slice(-MAX_ENTRIES));
}

/**
 * Entries from the last `withinMs`, oldest first, about profiles all in `scope`. One that names no profile (an alert
 * about several at once, such as a clash between a Work and a School event) is shown only where every profile is.
 */
export function phoneLately(scope: string[], withinMs = 3 * 60 * 60_000): PhoneEntry[] {
  const cutoff = now() - withinMs;
  const all = config.profiles.map((p) => p.id);
  return kvGet<PhoneEntry[]>(LOG_KEY, []).filter((x) => x.at > cutoff && (x.profileIds.length ? x.profileIds : all).every((p) => scope.includes(p)));
}

export interface Follow {
  at: number;
  /** What the user decided on the phone ("approved “Send the email to Sam”"). */
  what: string;
}

/** The task's outcome goes to the phone when it ends: the user acted on it from there. */
export function followOnPhone(taskId: string, what: string): void {
  const t = now();
  const map = Object.fromEntries(Object.entries(kvGet<Record<string, Follow>>(FOLLOW_KEY, {})).filter(([, f]) => t - f.at < FOLLOW_MS));
  map[taskId] = { at: t, what };
  kvSet(FOLLOW_KEY, map);
}

/** What the phone is following the task for (null if it isn't), and stop following it. */
export function takeFollow(taskId: string): Follow | null {
  const map = kvGet<Record<string, Follow>>(FOLLOW_KEY, {});
  const f = map[taskId];
  if (!f) return null;
  delete map[taskId];
  kvSet(FOLLOW_KEY, map);
  return now() - f.at < FOLLOW_MS ? f : null;
}
