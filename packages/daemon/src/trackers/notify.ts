import type { Notice } from '@dot/shared';
import { hub } from '../core/hub.js';
import { truncate } from '../core/util.js';
import { addMessage } from '../store/messages.js';

/** Tell the user something a tracker found: a chat message (kept) plus a notice (toast / Telegram per settings). */
export function tell(profileId: string, title: string, body: string, level: Notice['level'] = 'info', opts: { chat?: boolean } = {}) {
  if (opts.chat !== false) addMessage({ role: 'assistant', text: `**${title}**\n\n${body}`, profileIds: [profileId], taskId: null, source: 'heartbeat' });
  hub.notice({ level, title, body: truncate(body.replace(/[*_`]/g, ''), 300), profileId });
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
