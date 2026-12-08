import type { BillCadence, BillInput, Shipment, ShipmentStatus, WatchMode } from '@dot/shared';
import { profileName } from '../core/config.js';
import { fmtDateTime, truncate } from '../core/util.js';
import { register, S, ok, fail, type ToolContext, type ToolDef } from '../agent/tools.js';
import { bills, followups, parseDay, shipments, watches } from '../store/trackers.js';
import { checkWatch } from '../trackers/watcher.js';
import { refreshShipment } from '../trackers/shipments.js';
import { money } from '../trackers/notify.js';

const profileArg = S.str('Profile id (optional; defaults to the task profile)');
const pickProfile = (p: string | undefined, ctx: ToolContext) => (p && ctx.profiles.includes(p) ? p : ctx.profile);
const day = (ts: number | null) => (ts == null ? 'no date' : new Date(ts).toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric', year: 'numeric' }));

// ─── web watches ────────────────────────────────────────────────────────────

const watchCreate: ToolDef = {
  name: 'watch_create',
  group: 'trackers',
  tier: 1,
  inChat: true,
  description:
    'Watch a web page and alert the user: any change (mode "change", optionally focused on a phrase), when text appears ("appears", e.g. "In stock", "Seats available") or disappears ("vanishes", e.g. "Sold out"), or when the price drops ("price", optional threshold). Checks run in the background without the LLM. Use use_browser for JavaScript-heavy or signed-in pages.',
  parameters: S.obj(
    {
      url: S.str('Page URL'),
      name: S.str('Short name, e.g. "PS5 at Best Buy"'),
      mode: S.enum(['change', 'appears', 'vanishes', 'price'], 'What to watch for'),
      target: S.str('appears/vanishes: the exact text; change/price: optional phrase near the part of the page to watch'),
      threshold: S.num('price mode: alert at or below this amount'),
      interval_minutes: S.num('How often to check (default 60, minimum 5)'),
      use_browser: S.bool("Load in Clara's Chrome instead of a plain request"),
      profile: profileArg,
    },
    ['url', 'mode'],
  ),
  title: (a) => `Watching ${truncate(a.name ?? a.url ?? 'a page', 40)}`,
  async run(a, ctx) {
    const w = watches.create({
      profileId: pickProfile(a.profile, ctx),
      url: a.url,
      name: a.name,
      mode: a.mode as WatchMode,
      target: a.target ?? null,
      threshold: a.threshold ?? null,
      intervalMinutes: a.interval_minutes ?? 60,
      useBrowser: !!a.use_browser,
    });
    const checked = (await checkWatch(w, { manual: true })) ?? w;
    return ok(
      `Watch ${w.id} created (every ${w.intervalMinutes} min). First check: ${checked.error ? `ERROR ${checked.error}` : checked.lastValue ? truncate(checked.lastValue, 200) : 'ok'}`,
      checked.error ? 'Created — first check failed' : `Every ${w.intervalMinutes} min`,
      { id: w.id },
    );
  },
};

const watchList: ToolDef = {
  name: 'watch_list',
  group: 'trackers',
  tier: 1,
  description: 'List page watches in scope with their last reading.',
  parameters: S.obj({}),
  title: () => 'Checked page watches',
  async run(_a, ctx) {
    const rows = watches.list(ctx.profiles);
    return ok(
      rows
        .map(
          (w) =>
            `- id=${w.id} · ${w.name} · ${w.mode}${w.target ? ` “${w.target}”` : ''}${w.threshold != null ? ` ≤ ${w.threshold}` : ''} · every ${w.intervalMinutes} min${
              w.enabled ? '' : ' · PAUSED'
            } · last: ${w.error ? `ERROR ${w.error}` : (w.lastValue ?? 'not checked')} · ${w.url}`,
        )
        .join('\n') || 'No watches.',
      `${rows.length} watch${rows.length === 1 ? '' : 'es'}`,
    );
  },
};

const watchRemove: ToolDef = {
  name: 'watch_remove',
  group: 'trackers',
  tier: 1,
  inChat: true,
  description: 'Stop watching a page (by watch id).',
  parameters: S.obj({ id: S.str('Watch id') }, ['id']),
  title: () => 'Stopped a page watch',
  async run(a, ctx) {
    const w = watches.get(a.id);
    if (!w || !ctx.profiles.includes(w.profileId)) return fail('No such watch in scope.');
    watches.remove(w.id);
    return ok(`Removed watch “${w.name}”.`, truncate(w.name, 50));
  },
};

// ─── bills & subscriptions ──────────────────────────────────────────────────

const billTrack: ToolDef = {
  name: 'bill_track',
  group: 'trackers',
  tier: 1,
  inChat: true,
  description:
    'Record a bill or subscription so Clara reminds the user before it is due / renews (updates the existing entry with the same name). Use for bills, invoices, statements with an amount due, renewal notices and subscription receipts. Never pays anything.',
  parameters: S.obj(
    {
      name: S.str('Payee or service, e.g. "Verizon", "Netflix"'),
      kind: S.enum(['bill', 'subscription'], 'bill = pay it yourself; subscription = charges automatically'),
      amount: S.num('Amount (number only)'),
      currency: S.str('ISO currency, default USD'),
      due_date: S.str('Next due / renewal date YYYY-MM-DD'),
      cadence: S.enum(['once', 'weekly', 'monthly', 'quarterly', 'yearly'], 'How often it repeats'),
      autopay: S.bool('Paid automatically'),
      url: S.str('Where to pay or manage it'),
      notes: S.str('Short note (account last 4 digits at most — never full numbers)'),
      profile: profileArg,
    },
    ['name'],
  ),
  title: (a) => `Tracking ${truncate(a.name ?? 'a bill', 40)}`,
  async run(a, ctx) {
    const pid = pickProfile(a.profile, ctx);
    const input = {
      profileId: pid,
      name: a.name,
      kind: a.kind,
      amount: a.amount,
      currency: a.currency,
      nextDue: a.due_date,
      cadence: a.cadence as BillCadence | undefined,
      autopay: a.autopay,
      url: a.url,
      notes: a.notes,
    };
    const existing = bills.findByName(pid, a.name);
    const patch: Partial<BillInput> = Object.fromEntries(Object.entries(input).filter(([, v]) => v !== undefined && v !== ''));
    // An old statement mustn't pull a bill that's already been paid back to its previous due date.
    if (existing?.lastPaidAt && existing.nextDue != null && patch.nextDue != null) {
      const due = parseDay(patch.nextDue);
      if (due != null && due < existing.nextDue) delete patch.nextDue;
    }
    const b = existing ? bills.update(existing.id, patch)! : bills.create({ ...input, nextDue: input.nextDue || null }, ctx.task.origin === 'heartbeat' ? 'email' : 'chat');
    return ok(
      `${existing ? 'Updated' : 'Tracking'} ${b.kind} ${b.name}${b.amount != null ? ` ${money(b.amount, b.currency)}` : ''}, next ${day(b.nextDue)} (${b.cadence}${b.autopay ? ', autopay' : ''}). id=${b.id}`,
      `${b.name}${b.nextDue ? ` · ${day(b.nextDue)}` : ''}`,
      { id: b.id },
    );
  },
};

const billsList: ToolDef = {
  name: 'bills_list',
  group: 'trackers',
  tier: 1,
  description: 'Tracked bills and subscriptions in scope, soonest first, with monthly totals.',
  parameters: S.obj({ include_cancelled: S.bool('Include cancelled ones') }),
  title: () => 'Checked bills',
  async run(a, ctx) {
    const rows = bills.list(ctx.profiles).filter((b) => a.include_cancelled || b.status !== 'cancelled');
    const monthly = rows
      .filter((b) => b.status === 'active' && b.amount != null && b.cadence !== 'once')
      .reduce((s, b) => s + b.amount! * ({ weekly: 52 / 12, monthly: 1, quarterly: 1 / 3, yearly: 1 / 12, once: 0 } as const)[b.cadence], 0);
    return ok(
      `${rows
        .map(
          (b) =>
            `- id=${b.id} · ${b.kind} · ${b.name} · ${b.amount != null ? money(b.amount, b.currency) : 'amount ?'} · next ${day(b.nextDue)} · ${b.cadence}${b.autopay ? ' · autopay' : ''}${
              b.status !== 'active' ? ` · ${b.status.toUpperCase()}` : ''
            } · ${profileName(b.profileId)}`,
        )
        .join('\n') || 'Nothing tracked.'}\n\nRecurring total ≈ ${money(monthly)}/month`,
      `${rows.length} tracked`,
    );
  },
};

const billUpdate: ToolDef = {
  name: 'bill_update',
  group: 'trackers',
  tier: 1,
  inChat: true,
  description: 'Mark a tracked bill paid (moves a recurring one to its next date), or change/cancel/remove it.',
  parameters: S.obj(
    {
      id: S.str('Bill id'),
      paid: S.bool('Mark the current due date paid'),
      status: S.enum(['active', 'paused', 'cancelled'], 'New status'),
      amount: S.num('New amount'),
      due_date: S.str('New due date YYYY-MM-DD'),
      remove: S.bool('Delete it entirely'),
    },
    ['id'],
  ),
  title: () => 'Updated a bill',
  async run(a, ctx) {
    const b = bills.get(a.id);
    if (!b || !ctx.profiles.includes(b.profileId)) return fail('No such bill in scope.');
    if (a.remove) {
      bills.remove(b.id);
      return ok(`Removed ${b.name}.`, b.name);
    }
    let out = b;
    if (a.status || a.amount !== undefined || a.due_date) out = bills.update(b.id, { status: a.status, amount: a.amount, nextDue: a.due_date ?? undefined })!;
    if (a.paid) out = bills.markPaid(b.id)!;
    return ok(`${out.name}: next ${day(out.nextDue)}, ${out.status}.`, out.name);
  },
};

// ─── packages ───────────────────────────────────────────────────────────────

const packageTrack: ToolDef = {
  name: 'package_track',
  group: 'trackers',
  tier: 1,
  inChat: true,
  description:
    'Track a package (tracking numbers in shipping emails are picked up automatically — use this for ones without, like Amazon orders, or when the user asks). Updates the existing entry with the same tracking number.',
  parameters: S.obj(
    {
      description: S.str('What it is, e.g. "AirPods from Apple"'),
      tracking_number: S.str('Tracking number, if any'),
      carrier: S.enum(['ups', 'usps', 'fedex', 'dhl', 'amazon', 'other'], 'Carrier (guessed from the number if omitted)'),
      status: S.enum(['pending', 'in_transit', 'out_for_delivery', 'delivered', 'exception'], 'Current status if known'),
      eta: S.str('Expected delivery as written, e.g. "Thu Dec 10"'),
      profile: profileArg,
    },
    ['description'],
  ),
  title: (a) => `Tracking ${truncate(a.description ?? 'a package', 40)}`,
  async run(a, ctx) {
    const [s, created] = shipments.upsert({
      profileId: pickProfile(a.profile, ctx),
      description: a.description,
      trackingNumber: a.tracking_number ?? null,
      carrier: a.carrier as Shipment['carrier'] | undefined,
      status: a.status as ShipmentStatus | undefined,
      eta: a.eta ?? null,
      source: ctx.task.origin === 'heartbeat' ? 'email' : 'chat',
    });
    const fresh = created && s.trackingNumber ? await refreshShipment(s) : s;
    return ok(
      `${created ? 'Tracking' : 'Updated'} ${fresh.description} (${fresh.carrier.toUpperCase()}${fresh.trackingNumber ? ` ${fresh.trackingNumber}` : ''}) — ${fresh.status.replace(/_/g, ' ')}${fresh.eta ? `, expected ${fresh.eta}` : ''}. id=${fresh.id}`,
      truncate(fresh.description, 50),
      { id: fresh.id },
    );
  },
};

const packagesList: ToolDef = {
  name: 'packages_list',
  group: 'trackers',
  tier: 1,
  description: 'Packages being tracked in scope (status, carrier, expected delivery).',
  parameters: S.obj({ include_delivered: S.bool('Include delivered/archived ones') }),
  title: () => 'Checked packages',
  async run(a, ctx) {
    const rows = shipments.list(ctx.profiles).filter((s) => a.include_delivered || (!s.archived && s.status !== 'delivered'));
    return ok(
      rows
        .map(
          (s) =>
            `- id=${s.id} · ${s.description} · ${s.carrier.toUpperCase()} ${s.trackingNumber ?? ''} · ${s.status.replace(/_/g, ' ')}${s.statusDetail ? ` (${s.statusDetail})` : ''}${
              s.eta ? ` · expected ${s.eta}` : ''
            }${s.lastCheckedAt ? ` · checked ${fmtDateTime(s.lastCheckedAt)}` : ''}`,
        )
        .join('\n') || 'No packages on the way.',
      `${rows.length} package${rows.length === 1 ? '' : 's'}`,
    );
  },
};

// ─── follow-ups ─────────────────────────────────────────────────────────────

const followupsList: ToolDef = {
  name: 'followups_list',
  group: 'trackers',
  tier: 1,
  description: 'Sent emails Clara is waiting on a reply for.',
  parameters: S.obj({}),
  title: () => 'Checked follow-ups',
  async run(_a, ctx) {
    const rows = followups.list(ctx.profiles).filter((f) => f.status === 'waiting' || f.status === 'nudged');
    return ok(
      rows
        .map((f) => `- followup_id=${f.id} · account=${f.accountId} · message_id=${f.messageId} · to ${f.to} · “${f.subject}” · sent ${fmtDateTime(f.sentAt)} · ${f.status} · remind ${fmtDateTime(f.remindAt)}`)
        .join('\n') || 'Not waiting on anyone.',
      `${rows.length} waiting`,
    );
  },
};

const followupDismiss: ToolDef = {
  name: 'followup_dismiss',
  group: 'trackers',
  tier: 1,
  description: 'Stop waiting for a reply to a sent email (no follow-up needed), or snooze it by N days.',
  parameters: S.obj({ id: S.str('followup_id'), snooze_days: S.num('Remind again in N days instead of dismissing') }, ['id']),
  title: () => 'Updated a follow-up',
  async run(a, ctx) {
    const f = followups.get(a.id);
    if (!f || !ctx.profiles.includes(f.profileId)) return fail('No such follow-up in scope.');
    if (a.snooze_days && a.snooze_days > 0) {
      followups.update(f.id, { status: 'waiting', remindAt: Date.now() + a.snooze_days * 86400_000 });
      return ok(`Will check “${f.subject}” again in ${a.snooze_days} days.`, 'Snoozed');
    }
    followups.update(f.id, { status: 'dismissed' });
    return ok(`Stopped waiting on “${f.subject}”.`, 'Dismissed');
  },
};


register(watchCreate, watchList, watchRemove, billTrack, billsList, billUpdate, packageTrack, packagesList, followupsList, followupDismiss);
