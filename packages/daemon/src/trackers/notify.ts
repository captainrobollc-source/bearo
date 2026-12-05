import type { Notice } from '@dot/shared';
import { kvGet, kvSet } from '../core/db.js';
import { hub } from '../core/hub.js';
import { getSettings } from '../core/settings.js';
import { inQuietHours, truncate } from '../core/util.js';
import { addMessage } from '../store/messages.js';

type Held = { profileId: string; title: string; level: Notice['level'] };
const HELD_KEY = 'trackers.quietQueue';

/**
 * Tell the user something a tracker found: a chat message (kept) plus a notice (toast / Telegram per settings).
 * During quiet hours a notice that isn't urgent waits, and goes out as one summary when they end (otherwise Telegram
 * would drop it for good).
 */
export function tell(profileId: string, title: string, body: string, level: Notice['level'] = 'info', opts: { chat?: boolean } = {}) {
  if (opts.chat !== false) addMessage({ role: 'assistant', text: `**${title}**\n\n${body}`, profileIds: [profileId], taskId: null, source: 'heartbeat' });
  if (level !== 'urgent' && inQuietHours(getSettings().quietHours, new Date())) {
    const held = kvGet<Held[]>(HELD_KEY, []);
    held.push({ profileId, title: truncate(title, 120), level });
    kvSet(HELD_KEY, held.slice(-100));
    return;
  }
  hub.notice({ level, title, body: truncate(body.replace(/[*_`]/g, ''), 300), profileId });
}

/** After quiet hours: one notice per profile for what was held. */
export function flushQuietNotices() {
  if (inQuietHours(getSettings().quietHours, new Date())) return;
  const held = kvGet<Held[]>(HELD_KEY, []);
  if (!held.length) return;
  kvSet(HELD_KEY, []);
  const byProfile = new Map<string, Held[]>();
  for (const h of held) byProfile.set(h.profileId, [...(byProfile.get(h.profileId) ?? []), h]);
  for (const [profileId, list] of byProfile) {
    const level = list.some((h) => h.level === 'warning') ? 'warning' : 'info';
    const title = list.length === 1 ? list[0]!.title : `${list.length} updates during quiet hours`;
    const body = list.length === 1 ? 'Details are in chat.' : list.map((h) => `• ${h.title}`).join('\n');
    hub.notice({ level, title, body: truncate(body, 300), profileId });
  }
}

export const money = (n: number | null | undefined, currency = 'USD') => {
  if (n == null) return '';
  try {
    return new Intl.NumberFormat(undefined, { style: 'currency', currency }).format(n);
  } catch {
    return `${n.toFixed(2)} ${currency}`;
  }
};

export const dayLabel = (ts: number) => {
  const d = new Date(ts);
  const today = new Date();
  today.setHours(0, 0, 0, 0);
  const diff = Math.round((d.getTime() - today.getTime()) / 86400_000);
  const date = d.toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric' });
  if (diff === 0) return `today (${date})`;
  if (diff === 1) return `tomorrow (${date})`;
  if (diff === -1) return `yesterday (${date})`;
  return date;
};
