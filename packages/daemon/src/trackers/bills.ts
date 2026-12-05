import { getSettings } from '../core/settings.js';
import { inQuietHours, now } from '../core/util.js';
import { markSeen } from '../store/misc.js';
import { bills, parseDay, type BillFull } from '../store/trackers.js';
import { dayLabel, money, tell } from './notify.js';

const renews = (b: BillFull) => b.kind === 'subscription' || b.autopay;

function line(b: BillFull) {
  const amt = b.amount != null ? ` — ${money(b.amount, b.currency)}` : '';
  const when = b.nextDue != null ? dayLabel(b.nextDue) : 'soon';
  return `- **${b.name}**${amt} · ${renews(b) ? (b.kind === 'subscription' ? 'renews' : 'autopays') : 'due'} ${when}`;
}

/** Roll renewals forward, then remind about what's coming up and what's overdue (once per due date). */
export function billsTick() {
  bills.rollPast();
  const s = getSettings();
  if (inQuietHours(s.quietHours, new Date())) return;
  const today = parseDay(now())!;
  const soon = new Map<string, BillFull[]>();
  const late = new Map<string, BillFull[]>();
  const push = (m: Map<string, BillFull[]>, b: BillFull) => m.set(b.profileId, [...(m.get(b.profileId) ?? []), b]);
  for (const b of bills.list()) {
    if (b.status !== 'active' || b.nextDue == null) continue;
    const days = Math.round((b.nextDue - today) / 86400_000);
    if (days < 0) {
      if (!renews(b) && markSeen(`bill:overdue:${b.id}:${b.nextDue}`, b.profileId, 'bill')) push(late, b);
      continue;
    }
    if (days <= s.billReminderDays && b.remindedFor !== b.nextDue) {
      push(soon, b);
      bills.setReminded(b.id, b.nextDue);
    }
  }
  for (const [pid, list] of soon) {
    const urgent = list.some((b) => !renews(b) && b.nextDue != null && b.nextDue - today <= 86400_000);
    const title = list.length === 1 ? `${list[0]!.name} ${renews(list[0]!) ? 'renews' : 'is due'} ${dayLabel(list[0]!.nextDue!).split(' (')[0]}` : `${list.length} bills & renewals coming up`;
    tell(pid, title, list.length === 1 ? line(list[0]!).replace(/^- /, '') : list.map(line).join('\n'), urgent ? 'urgent' : 'info');
  }
  for (const [pid, list] of late) {
    tell(pid, list.length === 1 ? `Overdue: ${list[0]!.name}` : `${list.length} bills look overdue`, `${list.map(line).join('\n')}\n\nMark them paid on the Tracking page once they're handled.`, 'urgent');
  }
}
