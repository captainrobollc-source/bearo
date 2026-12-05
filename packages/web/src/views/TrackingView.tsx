import { createContext, useContext, useMemo, useState, type FormEvent, type ReactNode } from 'react';
import { AnimatePresence, motion } from 'framer-motion';
import {
  BellRing,
  Check,
  ChevronDown,
  Clock,
  ExternalLink,
  Eye,
  Mail,
  Package,
  Pause,
  Pencil,
  Play,
  Plus,
  Receipt,
  RefreshCw,
  Search,
  Trash,
  X,
} from 'lucide-react';
import clsx from 'clsx';
import type { Bill, BillCadence, BillInput, FollowUp, Settings, Shipment, ShipmentInput, Watch, WatchInput, WatchMode } from '@dot/shared';
import { ApiError, del, patch, post } from '../lib/api';
import { hostOf, relativeTime } from '../lib/format';
import { useLocalStorage, useNow } from '../lib/hooks';
import type { Route } from '../lib/router';
import { navigate } from '../lib/router';
import { localNotice, store, useDot } from '../store';
import { DAY, parseAmount, startOfDay, trackerAlerts } from '../lib/trackers';
import { ProfileDot } from '../components/pills';
import { Button, Chip, Collapse, EmptyState, IconButton, Input, Modal, Segmented, Select, Skeleton, Textarea, Toggle, ViewHeader, quick } from '../components/ui';
import { ErrorNote, Field, ProfileSelect } from '../components/connections/ConnectFlow';

type Tab = 'watches' | 'bills' | 'packages' | 'followups';
const TABS: Tab[] = ['watches', 'bills', 'packages', 'followups'];

const money = (n: number | null | undefined, currency = 'USD') => {
  if (n == null) return '';
  try {
    return new Intl.NumberFormat(undefined, { style: 'currency', currency }).format(n);
  } catch {
    return `${n.toFixed(2)} ${currency}`;
  }
};

/** "$1,200.00 + €10.00": amounts in different currencies are never added together. */
function moneyTotal(items: Array<{ amount: number; currency: string }>) {
  const by = new Map<string, number>();
  for (const i of items) by.set(i.currency, (by.get(i.currency) ?? 0) + i.amount);
  return [...by.entries()]
    .sort((a, b) => b[1] - a[1])
    .map(([c, n]) => money(n, c))
    .join(' + ');
}

/** A typed amount, or an error the form can show. */
function amountOrThrow(raw: string, what: string): number | null {
  const n = parseAmount(raw);
  if (n != null && Number.isNaN(n)) throw new Error(`${what} must be a number, like 19.99`);
  return n;
}

/** The profile filter on the page: new items go there instead of the default profile. */
const FilterProfile = createContext('');

/** "today", "tomorrow", "in 4 days", "3 days ago", or a date. */
function dueLabel(ts: number) {
  const days = Math.round((startOfDay(ts) - startOfDay()) / DAY);
  if (days === 0) return 'today';
  if (days === 1) return 'tomorrow';
  if (days === -1) return 'yesterday';
  if (days > 1 && days < 14) return `in ${days} days`;
  if (days < -1 && days > -14) return `${-days} days ago`;
  return new Date(ts).toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: new Date(ts).getFullYear() === new Date().getFullYear() ? undefined : 'numeric' });
}

const dateInput = (ts: number | null) => {
  if (ts == null) return '';
  const d = new Date(ts);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};

const errText = (e: unknown) => (e instanceof Error ? e.message : 'Something went wrong');

async function act<T>(fn: () => Promise<T>, failTitle: string): Promise<T | null> {
  try {
    return await fn();
  } catch (e) {
    localNotice('warning', failTitle, errText(e));
    return null;
  }
}

// ─── shared bits ────────────────────────────────────────────────────────────

function Row({ children, muted }: { children: ReactNode; muted?: boolean }) {
  return (
    <motion.div
      layout="position"
      initial={{ opacity: 0 }}
      animate={{ opacity: 1 }}
      exit={{ opacity: 0 }}
      transition={quick}
      className={clsx('group flex items-start gap-3 border-b border-line px-4 py-3 last:border-b-0', muted && 'opacity-60')}
    >
      {children}
    </motion.div>
  );
}

function Actions({ children }: { children: ReactNode }) {
  return <div className="flex shrink-0 items-center gap-0.5 opacity-70 transition-opacity group-hover:opacity-100 focus-within:opacity-100">{children}</div>;
}

function ProfileTag({ id }: { id: string }) {
  const profiles = useDot((s) => s.profiles);
  const p = profiles.find((x) => x.id === id);
  if (!p || profiles.length < 2) return null;
  return (
    <span className="inline-flex items-center gap-1 text-[12px] text-muted">
      <ProfileDot color={p.color} /> {p.name}
    </span>
  );
}

function ListCard({ children }: { children: ReactNode }) {
  return (
    <div className="overflow-hidden rounded-2xl border border-line">
      <AnimatePresence initial={false}>{children}</AnimatePresence>
    </div>
  );
}

function Folded({ title, count, children }: { title: string; count: number; children: ReactNode }) {
  const [open, setOpen] = useState(false);
  if (!count) return null;
  return (
    <div className="mt-5">
      <button type="button" onClick={() => setOpen(!open)} className="mb-2 flex items-center gap-1.5 px-1 text-[13px] font-medium text-muted hover:text-fg">
        <ChevronDown size={14} className={clsx('transition-transform', !open && '-rotate-90')} />
        {title} · {count}
      </button>
      <Collapse open={open}>{children}</Collapse>
    </div>
  );
}

function useSaving() {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const run = async (fn: () => Promise<void>) => {
    setBusy(true);
    setError(null);
    try {
      await fn();
    } catch (e) {
      setError(e instanceof ApiError || e instanceof Error ? e.message : 'Not saved');
    } finally {
      setBusy(false);
    }
  };
  return { busy, error, run };
}

function useDefaultProfile() {
  const profiles = useDot((s) => s.profiles);
  const filter = useContext(FilterProfile);
  return filter || (profiles.find((p) => p.isDefault)?.id ?? profiles[0]?.id ?? '');
}

// ─── page watches ───────────────────────────────────────────────────────────

const MODE_LABEL: Record<WatchMode, string> = {
  change: 'Any change',
  appears: 'Text appears',
  vanishes: 'Text disappears',
  price: 'Price drop',
};

const INTERVALS = [
  { v: 15, l: 'Every 15 minutes' },
  { v: 30, l: 'Every 30 minutes' },
  { v: 60, l: 'Every hour' },
  { v: 180, l: 'Every 3 hours' },
  { v: 360, l: 'Every 6 hours' },
  { v: 1440, l: 'Once a day' },
];

const everyLabel = (m: number) => INTERVALS.find((i) => i.v === m)?.l.toLowerCase() ?? `every ${m} min`;

function WatchForm({ watch, onDone }: { watch: Watch | null; onDone: () => void }) {
  const def = useDefaultProfile();
  const [url, setUrl] = useState(watch?.url ?? '');
  const [name, setName] = useState(watch?.name ?? '');
  const [mode, setMode] = useState<WatchMode>(watch?.mode ?? 'change');
  const [target, setTarget] = useState(watch?.target ?? '');
  const [threshold, setThreshold] = useState(watch?.threshold != null ? String(watch.threshold) : '');
  const [interval, setIntervalMin] = useState(watch?.intervalMinutes ?? 60);
  const [useBrowser, setUseBrowser] = useState(watch?.useBrowser ?? false);
  const [profileId, setProfileId] = useState(watch?.profileId ?? def);
  const { busy, error, run } = useSaving();

  const needsTarget = mode === 'appears' || mode === 'vanishes';
  const submit = (e: FormEvent) => {
    e.preventDefault();
    void run(async () => {
      const body: WatchInput = {
        profileId,
        url: url.trim(),
        name: name.trim() || undefined,
        mode,
        target: target.trim() || null,
        threshold: mode === 'price' ? amountOrThrow(threshold, 'The price target') : null,
        intervalMinutes: interval,
        useBrowser,
      };
      const r = watch ? await patch<{ watch: Watch }>(`/api/watches/${watch.id}`, body) : await post<{ watch: Watch }>('/api/watches', body);
      store.upsertTracker('watch', r.watch);
      if (!watch) localNotice(r.watch.error ? 'warning' : 'success', r.watch.error ? 'Watching — but the first check had a problem' : 'Watching it', r.watch.error ?? r.watch.lastValue ?? null);
      onDone();
    });
  };

  return (
    <form onSubmit={submit} className="grid gap-4">
      <Field label="Page address">
        <Input autoFocus={!watch} placeholder="https://store.com/item/123" value={url} onChange={(e) => setUrl(e.target.value)} inputMode="url" />
      </Field>
      <Field label="Name" hint="Optional — shown in alerts.">
        <Input placeholder={url ? hostOf(url.includes('://') ? url : `https://${url}`) : 'e.g. Concert tickets'} value={name} onChange={(e) => setName(e.target.value)} />
      </Field>
      <div>
        <div className="mb-1.5 text-[13px] font-medium">Tell me when</div>
        <Segmented
          label="What to watch for"
          value={mode}
          onChange={setMode}
          size="sm"
          options={(Object.keys(MODE_LABEL) as WatchMode[]).map((m) => ({ value: m, label: MODE_LABEL[m] }))}
        />
      </div>
      {needsTarget ? (
        <Field label={mode === 'appears' ? 'Text to look for' : 'Text that should disappear'} hint={mode === 'appears' ? 'e.g. “In stock”, “Add to cart”, “Seats available”' : 'e.g. “Sold out”, “Waitlist”, “No appointments”'}>
          <Input value={target} onChange={(e) => setTarget(e.target.value)} />
        </Field>
      ) : (
        <Field label={mode === 'price' ? 'Price is next to (optional)' : 'Only this part of the page (optional)'} hint="A phrase near what matters, so ads and timestamps don’t count as changes.">
          <Input placeholder={mode === 'price' ? 'e.g. the product name' : 'e.g. “Office hours”'} value={target} onChange={(e) => setTarget(e.target.value)} />
        </Field>
      )}
      {mode === 'price' && (
        <Field label="Alert at or below (optional)" hint="Leave empty to hear about every drop.">
          <Input inputMode="decimal" placeholder="e.g. 199" value={threshold} onChange={(e) => setThreshold(e.target.value)} />
        </Field>
      )}
      <div className="grid gap-4 sm:grid-cols-2">
        <Field label="Check">
          <Select value={interval} onChange={(e) => setIntervalMin(Number(e.target.value))}>
            {!INTERVALS.some((i) => i.v === interval) && <option value={interval}>{`Every ${interval} minutes`}</option>}
            {INTERVALS.map((i) => (
              <option key={i.v} value={i.v}>
                {i.l}
              </option>
            ))}
          </Select>
        </Field>
        <ProfileSelect value={profileId} onChange={setProfileId} />
      </div>
      <div className="flex items-center justify-between gap-3 rounded-xl border border-line px-3.5 py-2.5">
        <div>
          <div className="text-[13.5px] font-medium">Use Dot’s Chrome</div>
          <div className="text-[12px] text-muted">For pages that need JavaScript or your sign-in, or that block simple checks.</div>
        </div>
        <Toggle checked={useBrowser} onChange={setUseBrowser} label="Use Dot’s Chrome" />
      </div>
      {error && <ErrorNote message={error} />}
      <div className="flex justify-end gap-2">
        <Button variant="ghost" onClick={onDone}>
          Cancel
        </Button>
        <Button type="submit" variant="primary" disabled={busy || !url.trim() || (needsTarget && !target.trim())}>
          {busy ? (watch ? 'Saving…' : 'Checking the page…') : watch ? 'Save' : 'Start watching'}
        </Button>
      </div>
    </form>
  );
}

function WatchRow({ w, now, onEdit }: { w: Watch; now: number; onEdit: () => void }) {
  const [busy, setBusy] = useState(false);
  const fired = !!w.triggeredAt;
  const price = w.mode === 'price' && w.lastValue ? Number(w.lastValue) : null;
  const reading = price != null ? `${money(price)}${w.lowestPrice != null && w.lowestPrice < price ? ` · lowest ${money(w.lowestPrice)}` : ''}` : w.lastChange ?? w.lastValue;
  const check = async () => {
    setBusy(true);
    const r = await act(() => post<{ watch: Watch }>(`/api/watches/${w.id}/check`), 'Couldn’t check');
    if (r) store.upsertTracker('watch', r.watch);
    setBusy(false);
  };
  const toggle = async () => {
    const r = await act(() => patch<{ watch: Watch }>(`/api/watches/${w.id}`, { enabled: !w.enabled }), 'Not changed');
    if (r) store.upsertTracker('watch', r.watch);
  };
  const remove = async () => {
    if (!window.confirm(`Stop watching ${w.name}?`)) return;
    if (await act(() => del(`/api/watches/${w.id}`), 'Not removed')) store.removeTracker('watch', w.id);
  };
  return (
    <Row muted={!w.enabled}>
      <div className={clsx('mt-0.5 flex size-8 shrink-0 items-center justify-center rounded-lg', fired ? 'bg-ok/15 text-ok' : w.error ? 'bg-warn/12 text-warn' : 'bg-hover text-muted')}>
        <Eye size={16} />
      </div>
      <div className="min-w-0 flex-1">
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
          <span className="truncate text-[14px] font-medium">{w.name}</span>
          <Chip>{MODE_LABEL[w.mode]}{w.target && w.mode !== 'price' && w.mode !== 'change' ? ` · “${w.target}”` : ''}{w.threshold != null ? ` ≤ ${money(w.threshold)}` : ''}</Chip>
          {fired && <Chip tone="ok">{w.mode === 'price' ? 'Target hit' : 'Found'}</Chip>}
          {!w.enabled && <Chip>Paused</Chip>}
          <ProfileTag id={w.profileId} />
        </div>
        {reading && <div className="mt-1 line-clamp-2 text-[13px] text-fg/85">{reading}</div>}
        {w.error && <div className="mt-1 text-[12.5px] text-warn">{w.error}</div>}
        <div className="mt-1 flex flex-wrap items-center gap-x-3 text-[12px] text-muted">
          <a href={w.url} target="_blank" rel="noreferrer noopener" className="inline-flex items-center gap-1 hover:text-fg">
            {hostOf(w.url)} <ExternalLink size={11} />
          </a>
          <span>{everyLabel(w.intervalMinutes)}</span>
          <span>{w.lastCheckedAt ? `checked ${relativeTime(w.lastCheckedAt, now)}` : 'not checked yet'}</span>
          {w.lastChangedAt && <span>changed {relativeTime(w.lastChangedAt, now)}</span>}
        </div>
      </div>
      <Actions>
        <IconButton label="Check now" size="sm" onClick={check} disabled={busy}>
          <RefreshCw size={14} className={clsx(busy && 'animate-spin')} />
        </IconButton>
        <IconButton label={w.enabled ? 'Pause' : 'Resume'} size="sm" onClick={toggle}>
          {w.enabled ? <Pause size={14} /> : <Play size={14} />}
        </IconButton>
        <IconButton label="Edit" size="sm" onClick={onEdit}>
          <Pencil size={14} />
        </IconButton>
        <IconButton label="Remove" size="sm" onClick={remove}>
          <Trash size={14} />
        </IconButton>
      </Actions>
    </Row>
  );
}

function WatchesTab({ list, now }: { list: Watch[]; now: number }) {
  const [editing, setEditing] = useState<Watch | 'new' | null>(null);
  return (
    <>
      <TabBar
        hint="Bearo checks these pages on its own and tells you the moment something happens — restocks, price drops, seats opening up."
        actions={
          <Button size="sm" variant="primary" icon={<Plus size={14} />} onClick={() => setEditing('new')}>
            Watch a page
          </Button>
        }
      />
      {list.length ? (
        <ListCard>
          {list.map((w) => (
            <WatchRow key={w.id} w={w} now={now} onEdit={() => setEditing(w)} />
          ))}
        </ListCard>
      ) : (
        <Empty icon={<Eye size={26} />} title="No pages watched yet" body="Try a product page you’re waiting to go on sale, a class with a waitlist, or a page that should announce something." />
      )}
      <Modal open={editing !== null} onClose={() => setEditing(null)} title={editing === 'new' ? 'Watch a page' : 'Edit watch'}>
        {editing !== null && <WatchForm key={editing === 'new' ? 'new' : editing.id} watch={editing === 'new' ? null : editing} onDone={() => setEditing(null)} />}
      </Modal>
    </>
  );
}

// ─── bills & subscriptions ──────────────────────────────────────────────────

const CADENCE: Record<BillCadence, string> = { once: 'One time', weekly: 'Weekly', monthly: 'Monthly', quarterly: 'Every 3 months', yearly: 'Yearly' };
const PER_MONTH: Record<BillCadence, number> = { once: 0, weekly: 52 / 12, monthly: 1, quarterly: 1 / 3, yearly: 1 / 12 };

function BillForm({ bill, onDone }: { bill: Bill | null; onDone: () => void }) {
  const def = useDefaultProfile();
  const [kind, setKind] = useState<Bill['kind']>(bill?.kind ?? 'bill');
  const [name, setName] = useState(bill?.name ?? '');
  const [amount, setAmount] = useState(bill?.amount != null ? String(bill.amount) : '');
  const [currency, setCurrency] = useState(bill?.currency ?? 'USD');
  const [due, setDue] = useState(dateInput(bill?.nextDue ?? null));
  const [cadence, setCadence] = useState<BillCadence>(bill?.cadence ?? 'monthly');
  const [autopay, setAutopay] = useState(bill?.autopay ?? false);
  const [url, setUrl] = useState(bill?.url ?? '');
  const [notes, setNotes] = useState(bill?.notes ?? '');
  const [profileId, setProfileId] = useState(bill?.profileId ?? def);
  const { busy, error, run } = useSaving();

  const submit = (e: FormEvent) => {
    e.preventDefault();
    void run(async () => {
      const body: BillInput = {
        profileId,
        kind,
        name: name.trim(),
        amount: amountOrThrow(amount, 'The amount'),
        currency,
        nextDue: due || null,
        cadence,
        autopay: kind === 'subscription' ? true : autopay,
        url: url.trim() || null,
        notes: notes.trim() || null,
      };
      const r = bill ? await patch<{ bill: Bill }>(`/api/bills/${bill.id}`, body) : await post<{ bill: Bill }>('/api/bills', body);
      store.upsertTracker('bill', r.bill);
      onDone();
    });
  };

  return (
    <form onSubmit={submit} className="grid gap-4">
      <Segmented
        label="Type"
        value={kind}
        onChange={setKind}
        size="sm"
        options={[
          { value: 'bill', label: 'Bill I pay' },
          { value: 'subscription', label: 'Subscription' },
        ]}
      />
      <Field label={kind === 'subscription' ? 'Service' : 'Who it’s from'}>
        <Input autoFocus={!bill} placeholder={kind === 'subscription' ? 'e.g. Spotify' : 'e.g. Electric company'} value={name} onChange={(e) => setName(e.target.value)} />
      </Field>
      <div className="grid gap-4 sm:grid-cols-[1fr_110px]">
        <Field label="Amount">
          <Input inputMode="decimal" placeholder="0.00" value={amount} onChange={(e) => setAmount(e.target.value)} />
        </Field>
        <Field label="Currency">
          <Select value={currency} onChange={(e) => setCurrency(e.target.value)}>
            {[...new Set([currency, 'USD', 'CAD', 'EUR', 'GBP', 'AUD', 'MXN', 'INR', 'JPY'])].map((c) => (
              <option key={c}>{c}</option>
            ))}
          </Select>
        </Field>
      </div>
      <div className="grid gap-4 sm:grid-cols-2">
        <Field label={kind === 'subscription' ? 'Next renewal' : 'Next due date'}>
          <Input type="date" value={due} onChange={(e) => setDue(e.target.value)} />
        </Field>
        <Field label="Repeats">
          <Select value={cadence} onChange={(e) => setCadence(e.target.value as BillCadence)}>
            {(Object.keys(CADENCE) as BillCadence[]).map((c) => (
              <option key={c} value={c}>
                {CADENCE[c]}
              </option>
            ))}
          </Select>
        </Field>
      </div>
      {kind === 'bill' && (
        <div className="flex items-center justify-between gap-3 rounded-xl border border-line px-3.5 py-2.5">
          <div>
            <div className="text-[13.5px] font-medium">Autopay</div>
            <div className="text-[12px] text-muted">Bearo reminds you it’s coming instead of asking you to pay.</div>
          </div>
          <Toggle checked={autopay} onChange={setAutopay} label="Autopay" />
        </div>
      )}
      <Field label="Where to pay or manage it (optional)">
        <Input placeholder="https://" value={url} onChange={(e) => setUrl(e.target.value)} />
      </Field>
      <Field label="Notes (optional)">
        <Textarea rows={2} value={notes} onChange={(e) => setNotes(e.target.value)} />
      </Field>
      <ProfileSelect value={profileId} onChange={setProfileId} />
      {error && <ErrorNote message={error} />}
      <div className="flex justify-end gap-2">
        <Button variant="ghost" onClick={onDone}>
          Cancel
        </Button>
        <Button type="submit" variant="primary" disabled={busy || !name.trim()}>
          {busy ? 'Saving…' : bill ? 'Save' : 'Add'}
        </Button>
      </div>
    </form>
  );
}

function BillRow({ b, onEdit }: { b: Bill; onEdit: () => void }) {
  const renews = b.kind === 'subscription' || b.autopay;
  const days = b.nextDue != null ? Math.round((startOfDay(b.nextDue) - startOfDay()) / DAY) : null;
  const overdue = days != null && days < 0 && !renews && b.status === 'active';
  const soon = days != null && days >= 0 && days <= 3 && b.status === 'active';
  const paid = async () => {
    const r = await act(() => post<{ bill: Bill }>(`/api/bills/${b.id}/paid`), 'Not updated');
    if (r) {
      store.upsertTracker('bill', r.bill);
      localNotice('success', `${b.name} marked paid`, r.bill.nextDue ? `Next one ${dueLabel(r.bill.nextDue)}.` : null);
    }
  };
  const setStatus = async (status: Bill['status']) => {
    const r = await act(() => patch<{ bill: Bill }>(`/api/bills/${b.id}`, { status }), 'Not updated');
    if (r) store.upsertTracker('bill', r.bill);
  };
  const remove = async () => {
    if (!window.confirm(`Stop tracking ${b.name}?`)) return;
    if (await act(() => del(`/api/bills/${b.id}`), 'Not removed')) store.removeTracker('bill', b.id);
  };
  return (
    <Row muted={b.status !== 'active'}>
      <div className={clsx('mt-0.5 flex size-8 shrink-0 items-center justify-center rounded-lg', overdue ? 'bg-danger/10 text-danger' : soon ? 'bg-warn/12 text-warn' : 'bg-hover text-muted')}>
        <Receipt size={16} />
      </div>
      <div className="min-w-0 flex-1">
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
          <span className="truncate text-[14px] font-medium">{b.name}</span>
          {b.amount != null && <span className="text-[14px] tabular-nums">{money(b.amount, b.currency)}</span>}
          <Chip>{b.kind === 'subscription' ? 'Subscription' : b.autopay ? 'Autopay' : 'Bill'}</Chip>
          {b.status !== 'active' && (b.cadence === 'once' && b.lastPaidAt ? <Chip tone="ok">Paid</Chip> : <Chip>{b.status === 'paused' ? 'Paused' : 'Cancelled'}</Chip>)}
          <ProfileTag id={b.profileId} />
        </div>
        <div className="mt-1 flex flex-wrap items-center gap-x-3 text-[12.5px] text-muted">
          {b.nextDue != null ? (
            <span className={clsx(overdue && 'font-medium text-danger', soon && !overdue && 'font-medium text-warn')}>
              {overdue ? 'Was due' : renews ? (b.kind === 'subscription' ? 'Renews' : 'Charges') : 'Due'} {dueLabel(b.nextDue)}
            </span>
          ) : (
            <span>No date yet</span>
          )}
          <span>{CADENCE[b.cadence]}</span>
          {b.lastPaidAt && <span>last paid {new Date(b.lastPaidAt).toLocaleDateString(undefined, { month: 'short', day: 'numeric' })}</span>}
          {b.url && (
            <a href={b.url} target="_blank" rel="noreferrer noopener" className="inline-flex items-center gap-1 hover:text-fg">
              {hostOf(b.url)} <ExternalLink size={11} />
            </a>
          )}
        </div>
        {b.notes && <div className="mt-1 text-[12.5px] text-muted">{b.notes}</div>}
      </div>
      <Actions>
        {b.status === 'active' && !renews && (
          <Button size="sm" variant="ghost" icon={<Check size={14} />} onClick={paid}>
            Paid
          </Button>
        )}
        {b.status === 'active' ? (
          <IconButton label={b.kind === 'subscription' ? 'Cancelled it' : 'Pause'} size="sm" onClick={() => void setStatus(b.kind === 'subscription' ? 'cancelled' : 'paused')}>
            {b.kind === 'subscription' ? <X size={14} /> : <Pause size={14} />}
          </IconButton>
        ) : (
          <IconButton label="Track again" size="sm" onClick={() => void setStatus('active')}>
            <Play size={14} />
          </IconButton>
        )}
        <IconButton label="Edit" size="sm" onClick={onEdit}>
          <Pencil size={14} />
        </IconButton>
        <IconButton label="Remove" size="sm" onClick={remove}>
          <Trash size={14} />
        </IconButton>
      </Actions>
    </Row>
  );
}

function BillsTab({ list, settings }: { list: Bill[]; settings: Settings | null }) {
  const [editing, setEditing] = useState<Bill | 'new' | null>(null);
  const [scanning, setScanning] = useState(false);
  const filter = useContext(FilterProfile);
  const active = list.filter((b) => b.status === 'active');
  const inactive = list.filter((b) => b.status !== 'active');
  const recurring = active.filter((b) => b.amount != null && PER_MONTH[b.cadence] > 0).map((b) => ({ amount: b.amount! * PER_MONTH[b.cadence], currency: b.currency }));
  const monthly = recurring.length ? moneyTotal(recurring) : '';
  const scan = async () => {
    setScanning(true);
    const r = await act(() => post<{ taskId: string | null }>('/api/trackers/scan', { kind: 'bills', profileId: filter || undefined }), 'Couldn’t start');
    setScanning(false);
    if (r) localNotice('info', 'Looking through your email', 'Bearo will add what it finds here and post a summary in Chat.');
  };
  const setDays = async (n: number) => {
    const r = await act(() => patch<{ settings: Settings }>('/api/settings', { billReminderDays: n }), 'Not saved');
    if (r) store.setSettings(r.settings);
  };
  return (
    <>
      <TabBar
        hint={
          <>
            Bearo reminds you{' '}
            <InlineSelect label="Days of notice before a bill is due" value={settings?.billReminderDays ?? 3} onChange={setDays} options={[1, 2, 3, 5, 7].map((n) => ({ v: n, l: `${n} day${n === 1 ? '' : 's'}` }))} /> before
            each one. Bills and renewals in your email are picked up automatically.
          </>
        }
        actions={
          <>
            <Button size="sm" icon={<Search size={14} />} onClick={scan} disabled={scanning}>
              {scanning ? 'Starting…' : 'Find in my email'}
            </Button>
            <Button size="sm" variant="primary" icon={<Plus size={14} />} onClick={() => setEditing('new')}>
              Add
            </Button>
          </>
        }
      />
      {monthly && (
        <div className="mb-3 px-1 text-[13px] text-muted">
          About <span className="font-medium text-fg tabular-nums">{monthly}</span> a month in recurring bills and subscriptions.
        </div>
      )}
      {active.length ? (
        <ListCard>
          {active.map((b) => (
            <BillRow key={b.id} b={b} onEdit={() => setEditing(b)} />
          ))}
        </ListCard>
      ) : (
        <Empty icon={<Receipt size={26} />} title="No bills tracked yet" body="Add one, or let Bearo look through your email for bills, renewals and subscriptions." />
      )}
      <Folded title="Paid, paused & cancelled" count={inactive.length}>
        <ListCard>
          {inactive.map((b) => (
            <BillRow key={b.id} b={b} onEdit={() => setEditing(b)} />
          ))}
        </ListCard>
      </Folded>
      <Modal open={editing !== null} onClose={() => setEditing(null)} title={editing === 'new' ? 'Add a bill or subscription' : 'Edit'}>
        {editing !== null && <BillForm key={editing === 'new' ? 'new' : editing.id} bill={editing === 'new' ? null : editing} onDone={() => setEditing(null)} />}
      </Modal>
    </>
  );
}

// ─── packages ───────────────────────────────────────────────────────────────

const SHIP: Record<Shipment['status'], { label: string; tone: 'neutral' | 'info' | 'ok' | 'warn' | 'danger' }> = {
  pending: { label: 'Label created', tone: 'neutral' },
  in_transit: { label: 'On the way', tone: 'info' },
  out_for_delivery: { label: 'Out for delivery', tone: 'warn' },
  delivered: { label: 'Delivered', tone: 'ok' },
  exception: { label: 'Problem', tone: 'danger' },
  unknown: { label: 'Unknown', tone: 'neutral' },
};

const CARRIER: Record<Shipment['carrier'], string> = { ups: 'UPS', usps: 'USPS', fedex: 'FedEx', dhl: 'DHL', amazon: 'Amazon', other: 'Carrier' };

function PackageForm({ onDone }: { onDone: () => void }) {
  const def = useDefaultProfile();
  const [number, setNumber] = useState('');
  const [description, setDescription] = useState('');
  const [profileId, setProfileId] = useState(def);
  const { busy, error, run } = useSaving();
  const submit = (e: FormEvent) => {
    e.preventDefault();
    void run(async () => {
      const body: ShipmentInput = { profileId, trackingNumber: number.trim() || null, description: description.trim() || undefined };
      const r = await post<{ shipment: Shipment }>('/api/shipments', body);
      store.upsertTracker('shipment', r.shipment);
      onDone();
    });
  };
  return (
    <form onSubmit={submit} className="grid gap-4">
      <Field label="Tracking number" hint="UPS, USPS, FedEx and DHL numbers are checked on the carrier’s site every few hours.">
        <Input autoFocus className="font-mono" value={number} onChange={(e) => setNumber(e.target.value)} spellCheck={false} />
      </Field>
      <Field label="What is it?">
        <Input placeholder="e.g. Running shoes" value={description} onChange={(e) => setDescription(e.target.value)} />
      </Field>
      <ProfileSelect value={profileId} onChange={setProfileId} />
      {error && <ErrorNote message={error} />}
      <div className="flex justify-end gap-2">
        <Button variant="ghost" onClick={onDone}>
          Cancel
        </Button>
        <Button type="submit" variant="primary" disabled={busy || (!number.trim() && !description.trim())}>
          {busy ? 'Looking it up…' : 'Track it'}
        </Button>
      </div>
    </form>
  );
}

function PackageRow({ s, now }: { s: Shipment; now: number }) {
  const [busy, setBusy] = useState(false);
  const st = SHIP[s.status];
  const refresh = async () => {
    setBusy(true);
    const r = await act(() => post<{ shipment: Shipment }>(`/api/shipments/${s.id}/refresh`), 'Couldn’t check');
    if (r) store.upsertTracker('shipment', r.shipment);
    setBusy(false);
  };
  const update = async (body: Partial<ShipmentInput>) => {
    const r = await act(() => patch<{ shipment: Shipment }>(`/api/shipments/${s.id}`, body), 'Not updated');
    if (r) store.upsertTracker('shipment', r.shipment);
  };
  const remove = async () => {
    if (await act(() => del(`/api/shipments/${s.id}`), 'Not removed')) store.removeTracker('shipment', s.id);
  };
  const done = s.status === 'delivered' || s.archived;
  return (
    <Row muted={s.archived}>
      <div className={clsx('mt-0.5 flex size-8 shrink-0 items-center justify-center rounded-lg', st.tone === 'ok' ? 'bg-ok/15 text-ok' : st.tone === 'danger' ? 'bg-danger/10 text-danger' : st.tone === 'warn' ? 'bg-warn/12 text-warn' : 'bg-hover text-muted')}>
        <Package size={16} />
      </div>
      <div className="min-w-0 flex-1">
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
          <span className="truncate text-[14px] font-medium">{s.description}</span>
          <Chip tone={st.tone}>{st.label}</Chip>
          <ProfileTag id={s.profileId} />
        </div>
        {s.statusDetail && <div className="mt-1 text-[13px] text-fg/85">{s.statusDetail}</div>}
        <div className="mt-1 flex flex-wrap items-center gap-x-3 text-[12px] text-muted">
          {s.eta && !done && <span className="font-medium text-fg/80">Expected {s.eta}</span>}
          {s.deliveredAt && <span>delivered {relativeTime(s.deliveredAt, now)}</span>}
          <span>
            {CARRIER[s.carrier]}
            {s.trackingNumber && <span className="ml-1 font-mono">{s.trackingNumber}</span>}
          </span>
          {s.lastCheckedAt && !done && <span>checked {relativeTime(s.lastCheckedAt, now)}</span>}
        </div>
      </div>
      <Actions>
        {s.trackingUrl && (
          <IconButton label="Open on the carrier’s site" size="sm" onClick={() => window.open(s.trackingUrl!, '_blank', 'noopener')}>
            <ExternalLink size={14} />
          </IconButton>
        )}
        {!done && s.trackingUrl && (
          <IconButton label="Check now" size="sm" onClick={refresh} disabled={busy}>
            <RefreshCw size={14} className={clsx(busy && 'animate-spin')} />
          </IconButton>
        )}
        {!done && (
          <IconButton label="Mark delivered" size="sm" onClick={() => void update({ status: 'delivered' })}>
            <Check size={14} />
          </IconButton>
        )}
        <IconButton label={s.archived ? 'Remove' : 'Hide'} size="sm" onClick={() => (s.archived ? void remove() : void update({ archived: true }))}>
          {s.archived ? <Trash size={14} /> : <X size={14} />}
        </IconButton>
      </Actions>
    </Row>
  );
}

function PackagesTab({ list, now }: { list: Shipment[]; now: number }) {
  const [adding, setAdding] = useState(false);
  const [scanning, setScanning] = useState(false);
  const filter = useContext(FilterProfile);
  const live = list.filter((s) => !s.archived);
  const hidden = list.filter((s) => s.archived);
  const scan = async () => {
    setScanning(true);
    const r = await act(() => post<{ taskId: null; found?: number }>('/api/trackers/scan', { kind: 'shipments', profileId: filter || undefined }), 'Couldn’t look');
    setScanning(false);
    if (r) localNotice(r.found ? 'success' : 'info', r.found ? `Found ${r.found} new package${r.found === 1 ? '' : 's'}` : 'No new tracking numbers in the last 3 weeks of email', null);
  };
  return (
    <>
      <TabBar
        hint="Tracking numbers in shipping emails are added automatically. Bearo tells you when something is out for delivery, delivered, or stuck."
        actions={
          <>
            <Button size="sm" icon={<Search size={14} />} onClick={scan} disabled={scanning}>
              {scanning ? 'Looking…' : 'Find in my email'}
            </Button>
            <Button size="sm" variant="primary" icon={<Plus size={14} />} onClick={() => setAdding(true)}>
              Add
            </Button>
          </>
        }
      />
      {live.length ? (
        <ListCard>
          {live.map((s) => (
            <PackageRow key={s.id} s={s} now={now} />
          ))}
        </ListCard>
      ) : (
        <Empty icon={<Package size={26} />} title="Nothing on the way" body="When a shipping email arrives, the package shows up here." />
      )}
      <Folded title="Older" count={hidden.length}>
        <ListCard>
          {hidden.map((s) => (
            <PackageRow key={s.id} s={s} now={now} />
          ))}
        </ListCard>
      </Folded>
      <Modal open={adding} onClose={() => setAdding(false)} title="Track a package">
        {adding && <PackageForm onDone={() => setAdding(false)} />}
      </Modal>
    </>
  );
}

// ─── follow-ups ─────────────────────────────────────────────────────────────

const FOLLOW: Record<FollowUp['status'], { label: string; tone: 'neutral' | 'info' | 'ok' | 'warn' }> = {
  waiting: { label: 'Waiting', tone: 'info' },
  nudged: { label: 'No reply yet', tone: 'warn' },
  replied: { label: 'Replied', tone: 'ok' },
  dismissed: { label: 'Dismissed', tone: 'neutral' },
};

function FollowRow({ f, now }: { f: FollowUp; now: number }) {
  const st = FOLLOW[f.status];
  const open = f.status === 'waiting' || f.status === 'nudged';
  const update = async (body: { status: 'dismissed' | 'waiting'; remindAt?: number }) => {
    const r = await act(() => patch<{ followup: FollowUp }>(`/api/followups/${f.id}`, body), 'Not updated');
    if (r) store.upsertTracker('followup', r.followup);
  };
  const remove = async () => {
    if (await act(() => del(`/api/followups/${f.id}`), 'Not removed')) store.removeTracker('followup', f.id);
  };
  return (
    <Row muted={!open}>
      <div className={clsx('mt-0.5 flex size-8 shrink-0 items-center justify-center rounded-lg', f.status === 'nudged' ? 'bg-warn/12 text-warn' : f.status === 'replied' ? 'bg-ok/15 text-ok' : 'bg-hover text-muted')}>
        <Mail size={16} />
      </div>
      <div className="min-w-0 flex-1">
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
          <span className="truncate text-[14px] font-medium">{f.subject}</span>
          <Chip tone={st.tone}>{st.label}</Chip>
          <ProfileTag id={f.profileId} />
        </div>
        <div className="mt-1 flex flex-wrap items-center gap-x-3 text-[12.5px] text-muted">
          <span className="truncate">to {f.to.replace(/<[^>]+>/g, '').replace(/"/g, '').trim() || f.to}</span>
          <span>sent {relativeTime(f.sentAt, now)}</span>
          {f.status === 'waiting' && <span>nudge {f.remindAt <= now ? 'soon' : relativeTime(f.remindAt, now)}</span>}
          {f.status === 'nudged' && <span>a follow-up draft may be waiting in Drafts</span>}
        </div>
      </div>
      <Actions>
        {open && (
          <>
            <IconButton label="Remind me in 3 more days" size="sm" onClick={() => void update({ status: 'waiting', remindAt: Date.now() + 3 * DAY })}>
              <Clock size={14} />
            </IconButton>
            <IconButton label="No follow-up needed" size="sm" onClick={() => void update({ status: 'dismissed' })}>
              <X size={14} />
            </IconButton>
          </>
        )}
        {!open && (
          <IconButton label="Remove" size="sm" onClick={remove}>
            <Trash size={14} />
          </IconButton>
        )}
      </Actions>
    </Row>
  );
}

function FollowupsTab({ list, now, settings }: { list: FollowUp[]; now: number; settings: Settings | null }) {
  const [checking, setChecking] = useState(false);
  const hasMail = useDot((s) => s.workspace.accounts.some((a) => a.type === 'gmail' || a.type === 'imap' || a.type === 'outlook'));
  const open = list.filter((f) => f.status === 'waiting' || f.status === 'nudged').sort((a, b) => (a.status === b.status ? a.remindAt - b.remindAt : a.status === 'nudged' ? -1 : 1));
  const done = list.filter((f) => f.status === 'replied' || f.status === 'dismissed');
  const days = settings?.followUpDays ?? 3;
  const check = async () => {
    setChecking(true);
    const r = await act(() => post('/api/trackers/scan', { kind: 'followups' }), 'Couldn’t check');
    setChecking(false);
    if (r) localNotice('info', 'Checking your sent mail', 'New ones show up here in a minute.');
  };
  const setDays = async (n: number) => {
    const r = await act(() => patch<{ settings: Settings }>('/api/settings', { followUpDays: n }), 'Not saved');
    if (r) store.setSettings(r.settings);
  };
  return (
    <>
      <TabBar
        hint={
          <>
            Emails you sent that asked for something. If nobody answers within{' '}
            <InlineSelect label="Days to wait for a reply" value={days} onChange={setDays} options={[{ v: 0, l: 'never (off)' }, ...[2, 3, 5, 7, 10].map((n) => ({ v: n, l: `${n} days` }))]} />, Bearo tells you and drafts a polite
            follow-up — it never sends one by itself.
          </>
        }
        actions={
          <Button size="sm" icon={<RefreshCw size={14} className={clsx(checking && 'animate-spin')} />} onClick={check} disabled={checking || !hasMail || days === 0}>
            Check now
          </Button>
        }
      />
      {open.length ? (
        <ListCard>
          {open.map((f) => (
            <FollowRow key={f.id} f={f} now={now} />
          ))}
        </ListCard>
      ) : (
        <Empty
          icon={<BellRing size={26} />}
          title={hasMail ? 'Not waiting on anyone' : 'Connect your email first'}
          body={
            hasMail ? (
              days === 0 ? 'Follow-up nudges are off.' : 'When you send an email that asks a question, it shows up here until someone replies.'
            ) : (
              <button type="button" className="underline underline-offset-2 hover:text-fg" onClick={() => navigate('connections')}>
                Open Connections
              </button>
            )
          }
        />
      )}
      <Folded title="Answered & dismissed" count={done.length}>
        <ListCard>
          {done.map((f) => (
            <FollowRow key={f.id} f={f} now={now} />
          ))}
        </ListCard>
      </Folded>
    </>
  );
}

// ─── page ───────────────────────────────────────────────────────────────────

function InlineSelect({ label, value, onChange, options }: { label: string; value: number; onChange: (n: number) => void; options: { v: number; l: string }[] }) {
  return (
    <select
      aria-label={label}
      value={value}
      onChange={(e) => onChange(Number(e.target.value))}
      className="cursor-pointer rounded-md border border-line bg-transparent px-1 py-0.5 text-[12.5px] font-medium text-fg outline-none hover:bg-hover"
    >
      {options.map((o) => (
        <option key={o.v} value={o.v}>
          {o.l}
        </option>
      ))}
    </select>
  );
}

function TabBar({ hint, actions }: { hint: ReactNode; actions: ReactNode }) {
  return (
    <div className="mb-3 flex flex-wrap items-end justify-between gap-3 px-1">
      <p className="max-w-[520px] text-[13px] leading-relaxed text-muted">{hint}</p>
      <div className="flex shrink-0 items-center gap-2">{actions}</div>
    </div>
  );
}

function Empty({ icon, title, body }: { icon: ReactNode; title: string; body: ReactNode }) {
  return (
    <div className="rounded-2xl border border-dashed border-line">
      <EmptyState icon={icon} title={title} body={body} />
    </div>
  );
}

function StatTab({ active, onClick, icon, label, value, sub, alert }: { active: boolean; onClick: () => void; icon: ReactNode; label: string; value: ReactNode; sub: ReactNode; alert?: boolean }) {
  return (
    <button
      type="button"
      aria-pressed={active}
      onClick={onClick}
      className={clsx(
        'relative flex min-w-0 flex-col items-start gap-1 rounded-2xl border px-4 py-3 text-left transition-colors',
        active ? 'border-line-strong bg-elevated' : 'border-line hover:bg-hover',
      )}
    >
      <span className="flex items-center gap-1.5 text-[12.5px] font-medium text-muted">
        {icon}
        {label}
        {alert && (
          <>
            <span className="size-1.5 rounded-full bg-warn" aria-hidden />
            <span className="sr-only">(needs attention)</span>
          </>
        )}
      </span>
      <span className="text-[20px] font-semibold tabular-nums leading-tight">{value}</span>
      <span className="w-full truncate text-[12px] text-muted">{sub}</span>
    </button>
  );
}

export function TrackingView({ route }: { route: Route }) {
  const ready = useDot((s) => s.ready);
  const trackers = useDot((s) => s.trackers);
  const settings = useDot((s) => s.settings);
  const profiles = useDot((s) => s.profiles);
  const now = useNow(true);
  const fromUrl = route.params.get('tab') as Tab | null;
  const [saved, setSaved] = useLocalStorage<Tab>('dot.tracking.tab', 'watches');
  const tab: Tab = fromUrl && TABS.includes(fromUrl) ? fromUrl : saved;
  const setTab = (t: Tab) => {
    setSaved(t);
    navigate('tracking', { tab: t });
  };
  const [savedProfile, setProfile] = useLocalStorage<string>('dot.tracking.profile', '');
  // A filter on a profile that's since been deleted would hide everything with no way back.
  const profile = profiles.some((p) => p.id === savedProfile) ? savedProfile : '';
  const inScope = <T extends { profileId: string }>(xs: T[]) => (profile ? xs.filter((x) => x.profileId === profile) : xs);

  const watches = useMemo(() => inScope(Object.values(trackers.watch)).sort((a, b) => b.createdAt - a.createdAt), [trackers.watch, profile]); // eslint-disable-line react-hooks/exhaustive-deps
  const bills = useMemo(
    () => inScope(Object.values(trackers.bill)).sort((a, b) => (a.nextDue ?? Infinity) - (b.nextDue ?? Infinity) || a.name.localeCompare(b.name)),
    [trackers.bill, profile], // eslint-disable-line react-hooks/exhaustive-deps
  );
  const packages = useMemo(() => inScope(Object.values(trackers.shipment)).sort((a, b) => b.createdAt - a.createdAt), [trackers.shipment, profile]); // eslint-disable-line react-hooks/exhaustive-deps
  const followups = useMemo(() => inScope(Object.values(trackers.followup)).sort((a, b) => b.sentAt - a.sentAt), [trackers.followup, profile]); // eslint-disable-line react-hooks/exhaustive-deps

  const weekAhead = startOfDay() + 8 * DAY;
  const dueSoon = bills.filter((b) => b.status === 'active' && b.nextDue != null && b.nextDue < weekAhead);
  const dueTotal = moneyTotal(dueSoon.filter((b) => b.amount != null).map((b) => ({ amount: b.amount!, currency: b.currency })));
  const alerts = trackerAlerts(trackers, profile, now);
  const onTheWay = packages.filter((s) => !s.archived && s.status !== 'delivered');
  const outToday = onTheWay.filter((s) => s.status === 'out_for_delivery').length;
  const waiting = followups.filter((f) => f.status === 'waiting' || f.status === 'nudged');
  const nudged = waiting.filter((f) => f.status === 'nudged').length;
  const fired = watches.filter((w) => w.triggeredAt).length;
  const broken = watches.filter((w) => w.error && w.enabled).length;

  return (
    <div className="h-full overflow-y-auto">
      <div className="mx-auto max-w-[860px] px-6 py-8">
        <ViewHeader
          title="Tracking"
          subtitle="Pages Bearo keeps an eye on, bills it reminds you about, packages on the way, and emails waiting on a reply."
          actions={
            profiles.length > 1 ? (
              <Select value={profile} onChange={(e) => setProfile(e.target.value)} className="w-auto min-w-[150px]" aria-label="Profile">
                <option value="">All profiles</option>
                {profiles.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name}
                  </option>
                ))}
              </Select>
            ) : undefined
          }
        />

        {!ready ? (
          <div className="space-y-3">
            <Skeleton className="h-20 w-full rounded-2xl" />
            <Skeleton className="h-48 w-full rounded-2xl" />
          </div>
        ) : (
          <>
            <div role="group" aria-label="Show" className="mb-6 grid grid-cols-2 gap-2.5 sm:grid-cols-4">
              <StatTab
                active={tab === 'watches'}
                onClick={() => setTab('watches')}
                icon={<Eye size={14} />}
                label="Page watches"
                value={watches.filter((w) => w.enabled).length}
                sub={fired ? `${fired} found something` : broken ? `${broken} can’t be checked` : watches.length ? 'all quiet' : 'none yet'}
                alert={alerts.watches > 0}
              />
              <StatTab
                active={tab === 'bills'}
                onClick={() => setTab('bills')}
                icon={<Receipt size={14} />}
                label="Bills & subs"
                value={dueSoon.length}
                sub={dueSoon.length ? `due this week${dueTotal ? ` · ${dueTotal}` : ''}` : bills.length ? 'nothing due this week' : 'none yet'}
                alert={alerts.bills > 0}
              />
              <StatTab
                active={tab === 'packages'}
                onClick={() => setTab('packages')}
                icon={<Package size={14} />}
                label="Packages"
                value={onTheWay.length}
                sub={outToday ? `${outToday} out for delivery` : onTheWay.length ? 'on the way' : 'nothing on the way'}
                alert={alerts.packages > 0}
              />
              <StatTab
                active={tab === 'followups'}
                onClick={() => setTab('followups')}
                icon={<Mail size={14} />}
                label="Follow-ups"
                value={waiting.length}
                sub={nudged ? `${nudged} with no reply` : waiting.length ? 'waiting on replies' : 'not waiting on anyone'}
                alert={alerts.followups > 0}
              />
            </div>

            <FilterProfile.Provider value={profile}>
            <AnimatePresence mode="wait" initial={false}>
              <motion.div key={tab} initial={{ opacity: 0, y: 4 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0 }} transition={quick}>
                {tab === 'watches' && <WatchesTab list={watches} now={now} />}
                {tab === 'bills' && <BillsTab list={bills} settings={settings} />}
                {tab === 'packages' && <PackagesTab list={packages} now={now} />}
                {tab === 'followups' && <FollowupsTab list={followups} now={now} settings={settings} />}
              </motion.div>
            </AnimatePresence>
            </FilterProfile.Provider>
          </>
        )}
      </div>
    </div>
  );
}
