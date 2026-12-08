import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { motion } from 'framer-motion';
import { Bot, ChevronRight, Cpu, ExternalLink, FolderOpen, Globe, KeyRound, Lock, Pencil, Plug, Puzzle, RefreshCw, Server, TriangleAlert, Users } from 'lucide-react';
import type { AccountInfo, ConnectorKind, ConnectorStatus, CredentialTest } from '@dot/shared';
import { post } from '../lib/api';
import { relativeTime } from '../lib/format';
import { useNow } from '../lib/hooks';
import { navigate } from '../lib/router';
import { localNotice, store, useDot } from '../store';
import { Orb } from '../components/Orb';
import { ProfileDot } from '../components/pills';
import { Button, Chip, IconButton, Skeleton, ViewHeader, quick } from '../components/ui';
import { ConnectModal, EditConnectionModal } from '../components/connections/ConnectFlow';
import { McpServers, Profiles, SavedLogins } from '../components/connections/Manage';
import { PROVIDERS, ProviderMark, TYPE_LABEL, providerOf, type ProviderId } from '../components/connections/providers';

const STATE: Record<ConnectorStatus['state'], { label: string; tone: 'ok' | 'warn' | 'danger' | 'neutral' }> = {
  connected: { label: 'Connected', tone: 'ok' },
  syncing: { label: 'Checking', tone: 'warn' },
  needs_auth: { label: 'Needs sign-in', tone: 'warn' },
  error: { label: 'Problem', tone: 'danger' },
  disabled: { label: 'Off', tone: 'neutral' },
};

function Section({ title, icon, hint, children }: { title: string; icon?: ReactNode; hint?: ReactNode; children: ReactNode }) {
  return (
    <section className="mb-9">
      <div className="mb-2.5 px-1">
        <div className="flex items-center gap-2">
          {icon}
          <h2 className="text-[15px] font-semibold">{title}</h2>
        </div>
        {hint && <p className="mt-0.5 text-[12.5px] leading-snug text-muted">{hint}</p>}
      </div>
      {children}
    </section>
  );
}

// ─── connected accounts ─────────────────────────────────────────────────────

function ConnectionRow({ a, onEdit, now }: { a: AccountInfo; onEdit: () => void; now: number }) {
  const c = useDot((s) => s.connectors[a.id]);
  const [busy, setBusy] = useState(false);
  const state = c?.state ?? (a.enabled ? 'syncing' : 'disabled');
  const st = STATE[state];
  const title = a.label ?? a.email ?? a.baseUrl?.replace(/^https?:\/\//, '') ?? a.username ?? (a.type === 'unifi' ? 'UniFi (cloud)' : a.id);
  const detail =
    state === 'connected'
      ? [TYPE_LABEL[a.type], c?.detail && c.detail !== title ? c.detail : null, c?.lastSyncAt ? `checked ${relativeTime(c.lastSyncAt, now)}` : null].filter(Boolean).join(' · ')
      : `${TYPE_LABEL[a.type]}${c?.detail ? ` · ${c.detail}` : ''}`;

  const sync = async () => {
    setBusy(true);
    try {
      const r = await post<{ connector: ConnectorStatus }>(`/api/connectors/${encodeURIComponent(a.id)}/sync`);
      store.upsertConnector(r.connector);
    } catch (e) {
      localNotice('warning', `Couldn’t check ${title}`, e instanceof Error ? e.message : null);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="flex flex-wrap items-center gap-3 border-b border-line px-4 py-3 last:border-b-0">
      <ProviderMark id={providerOf(a)} size={34} className={a.enabled ? undefined : 'opacity-50 grayscale'} />
      <div className="min-w-0 flex-1">
        <div className="truncate text-[14px] font-medium">{title}</div>
        <div className={`truncate text-[12.5px] ${state === 'error' ? 'text-danger/90' : 'text-muted'}`}>{detail}</div>
      </div>
      {state === 'needs_auth' && c?.authUrl ? (
        <Button size="sm" variant="primary" icon={<ExternalLink size={13} />} onClick={() => window.open(c.authUrl!, '_blank', 'noopener')}>
          Sign in with {a.type === 'outlook' || a.type === 'outlookcal' ? 'Microsoft' : 'Google'}
        </Button>
      ) : (
        <Chip tone={st.tone}>
          {state === 'syncing' && <RefreshCw size={11} className="animate-spin" />}
          {st.label}
        </Chip>
      )}
      {a.enabled && (
        <IconButton size="sm" label="Check now" disabled={busy} onClick={() => void sync()}>
          <RefreshCw size={14} className={busy ? 'animate-spin' : undefined} />
        </IconButton>
      )}
      <IconButton size="sm" label="Settings" onClick={onEdit}>
        <Pencil size={14} />
      </IconButton>
    </div>
  );
}

/** eBay is a pair of app keys rather than an account, so it has its own row: shared by every profile. */
function EbayRow({ onEdit }: { onEdit: () => void }) {
  const [test, setTest] = useState<CredentialTest | null>(null);
  const [busy, setBusy] = useState(false);
  const check = async () => {
    setBusy(true);
    try {
      setTest((await post<{ test: CredentialTest }>('/api/credentials/EBAY_CLIENT_ID/test')).test);
    } catch (e) {
      setTest({ ok: false, message: e instanceof Error ? e.message : 'Couldn’t check' });
    } finally {
      setBusy(false);
    }
  };
  useEffect(() => {
    void check();
  }, []);
  const state = busy && !test ? 'syncing' : test?.ok ? 'connected' : 'error';
  return (
    <div className="flex flex-wrap items-center gap-3 px-4 py-3">
      <ProviderMark id="ebay" size={34} />
      <div className="min-w-0 flex-1">
        <div className="truncate text-[14px] font-medium">eBay</div>
        <div className={`truncate text-[12.5px] ${state === 'error' ? 'text-danger/90' : 'text-muted'}`}>
          {state === 'connected' ? 'Search listings & prices · all profiles' : state === 'syncing' ? 'Checking…' : test?.message}
        </div>
      </div>
      <Chip tone={STATE[state].tone}>
        {state === 'syncing' && <RefreshCw size={11} className="animate-spin" />}
        {STATE[state].label}
      </Chip>
      <IconButton size="sm" label="Check now" disabled={busy} onClick={() => void check()}>
        <RefreshCw size={14} className={busy ? 'animate-spin' : undefined} />
      </IconButton>
      <IconButton size="sm" label="Settings" onClick={onEdit}>
        <Pencil size={14} />
      </IconButton>
    </div>
  );
}

function ProviderGrid({ onPick }: { onPick: (id: ProviderId) => void }) {
  return (
    <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2 lg:grid-cols-3">
      {PROVIDERS.map((p, i) => (
        <motion.button
          key={p.id}
          type="button"
          onClick={() => onPick(p.id)}
          initial={{ opacity: 0, y: 6 }}
          animate={{ opacity: 1, y: 0 }}
          transition={{ ...quick, delay: i * 0.025 }}
          whileHover={{ y: -2 }}
          whileTap={{ scale: 0.985 }}
          className="group flex items-center gap-3 rounded-2xl border border-line px-3.5 py-3 text-left transition-colors hover:border-line-strong hover:bg-hover"
        >
          <ProviderMark id={p.id} size={38} />
          <span className="min-w-0 flex-1">
            <span className="block truncate text-[14px] font-medium">{p.name}</span>
            <span className="block truncate text-[12.5px] text-muted">{p.tagline}</span>
          </span>
          <ChevronRight size={16} className="-mr-1 shrink-0 text-muted opacity-0 transition-opacity group-hover:opacity-100" />
        </motion.button>
      ))}
    </div>
  );
}

// ─── system rows (kept from the old Accounts page) ──────────────────────────

const SYS_ICON: Partial<Record<ConnectorKind, ReactNode>> = {
  browser: <Globe size={16} />,
  vault: <Lock size={16} />,
  dropzone: <FolderOpen size={16} />,
};

function SystemSection() {
  const providers = useDot((s) => s.providers);
  const status = useDot((s) => s.status);
  const telegram = useDot((s) => s.telegram);
  const dropzonePath = useDot((s) => s.dropzonePath);
  const connectors = useDot((s) => s.connectors);
  const system = Object.values(connectors).filter((c) => !c.profileId && (c.kind === 'browser' || c.kind === 'vault'));
  const active = providers.filter((p) => p.configured);
  const settingsLink = (text: string) => (
    <button type="button" className="underline underline-offset-2 hover:text-fg" onClick={() => navigate('settings')}>
      {text}
    </button>
  );
  const Row = ({ icon, title, detail, chip }: { icon: ReactNode; title: ReactNode; detail: ReactNode; chip?: ReactNode }) => (
    <div className="flex flex-wrap items-center gap-3 border-b border-line px-4 py-3 last:border-b-0">
      <span className="flex size-8 shrink-0 items-center justify-center rounded-xl bg-hover text-muted">{icon}</span>
      <div className="min-w-0 flex-1">
        <div className="text-[14px] font-medium">{title}</div>
        <div className="truncate text-[12.5px] text-muted">{detail}</div>
      </div>
      {chip}
    </div>
  );
  return (
    <div className="rounded-2xl border border-line">
      <Row
        icon={<Cpu size={16} />}
        title="AI model"
        detail={
          active.length ? (
            <>
              {active.map((p) => p.label).join(', ')} · {settingsLink('manage keys')}
            </>
          ) : (
            <>Add an API key in {settingsLink('Settings')}</>
          )
        }
        chip={<Chip tone={active.length ? 'ok' : 'warn'}>{active.length ? status?.llm.model ?? 'Ready' : 'Not set'}</Chip>}
      />
      <Row
        icon={<Bot size={16} />}
        title={`Telegram${telegram.botUsername ? ` · @${telegram.botUsername}` : ''}`}
        detail={telegram.configured ? 'Chat with Clara and approve actions from your phone.' : <>Add a bot token in {settingsLink('Settings')} to use Clara from your phone.</>}
        chip={<Chip tone={telegram.connected ? 'ok' : telegram.configured ? 'warn' : 'neutral'}>{telegram.connected ? 'Connected' : telegram.configured ? 'Connecting' : 'Not set'}</Chip>}
      />
      {dropzonePath && <Row icon={<FolderOpen size={16} />} title="Dropzone folder" detail={<span className="font-mono text-[12px]">{dropzonePath}</span>} />}
      {system.map((c) => (
        <Row key={c.id} icon={SYS_ICON[c.kind] ?? <Plug size={16} />} title={c.label} detail={c.detail ?? '—'} chip={<Chip tone={STATE[c.state].tone}>{STATE[c.state].label}</Chip>} />
      ))}
    </div>
  );
}

// ─── page ───────────────────────────────────────────────────────────────────

export function ConnectionsView() {
  const ready = useDot((s) => s.ready);
  const profiles = useDot((s) => s.profiles);
  const accounts = useDot((s) => s.workspace.accounts);
  const status = useDot((s) => s.status);
  const googleReady = useDot((s) => ['GOOGLE_CLIENT_ID', 'GOOGLE_CLIENT_SECRET'].every((k) => s.credentials.find((c) => c.key === k)?.set));
  const now = useNow(true);
  const [adding, setAdding] = useState<ProviderId | null>(null);
  const [editingId, setEditingId] = useState<string | null>(null);
  const editing = accounts.find((a) => a.id === editingId) ?? null;

  const groups = useMemo(
    () => profiles.map((p) => ({ p, list: accounts.filter((a) => a.profileId === p.id) })).filter((g) => g.list.length > 0),
    [profiles, accounts],
  );
  const hasGoogle = accounts.some((a) => a.type === 'gmail' || a.type === 'gcal' || a.type === 'gdrive');
  const hasMicrosoft = accounts.some((a) => a.type === 'outlook' || a.type === 'outlookcal');
  const msReady = useDot((s) => !!s.credentials.find((c) => c.key === 'MS_CLIENT_ID')?.set);
  const ebaySet = useDot((s) => ['EBAY_CLIENT_ID', 'EBAY_CLIENT_SECRET'].every((k) => s.credentials.find((c) => c.key === k)?.set));

  const yours = (
    <Section title="Your connections" icon={<Plug size={16} className="text-muted" />}>
      {hasGoogle && !googleReady && (
        <button
          type="button"
          onClick={() => setAdding('google')}
          className="mb-3 flex w-full items-center gap-2.5 rounded-xl bg-warn/10 px-3.5 py-2.5 text-left text-[13px] text-warn hover:bg-warn/15"
        >
          <TriangleAlert size={15} className="shrink-0" />
          <span className="flex-1">Google accounts need a one-time key before they can sign in.</span>
          <span className="font-medium underline underline-offset-2">Set it up</span>
        </button>
      )}
      {hasMicrosoft && !msReady && (
        <button
          type="button"
          onClick={() => setAdding('microsoft')}
          className="mb-3 flex w-full items-center gap-2.5 rounded-xl bg-warn/10 px-3.5 py-2.5 text-left text-[13px] text-warn hover:bg-warn/15"
        >
          <TriangleAlert size={15} className="shrink-0" />
          <span className="flex-1">Outlook accounts need a one-time app registration before they can sign in.</span>
          <span className="font-medium underline underline-offset-2">Set it up</span>
        </button>
      )}
      <div className="space-y-4">
        {groups.map(({ p, list }) => (
          <div key={p.id}>
            {profiles.length > 1 && (
              <div className="mb-1.5 flex items-center gap-1.5 px-1 text-[12.5px] font-medium text-muted">
                <ProfileDot color={p.color} /> {p.name}
              </div>
            )}
            <div className="rounded-2xl border border-line">
              {list.map((a) => (
                <ConnectionRow key={a.id} a={a} now={now} onEdit={() => setEditingId(a.id)} />
              ))}
            </div>
          </div>
        ))}
        {ebaySet && (
          <div>
            {groups.length > 0 && profiles.length > 1 && <div className="mb-1.5 px-1 text-[12.5px] font-medium text-muted">All profiles</div>}
            <div className="rounded-2xl border border-line">
              <EbayRow onEdit={() => setAdding('ebay')} />
            </div>
          </div>
        )}
      </div>
    </Section>
  );

  return (
    <div className="h-full overflow-y-auto">
      <div className="mx-auto max-w-[860px] px-6 py-8">
        <ViewHeader title="Connections" subtitle="Connect your email, calendars and school. Most take about a minute — passwords and tokens stay in your computer’s keychain." />

        {!ready ? (
          <div className="space-y-3">
            <Skeleton className="h-24 w-full rounded-2xl" />
            <Skeleton className="h-40 w-full rounded-2xl" />
          </div>
        ) : (
          <>
            {accounts.length === 0 && !ebaySet && (
              <div className="mb-6 flex items-center gap-4 rounded-2xl border border-line bg-elevated/40 px-5 py-4">
                <Orb state={status?.orb ?? 'idle'} size={22} />
                <div>
                  <div className="text-[15px] font-medium">Let’s hook up your stuff</div>
                  <div className="text-[13px] text-muted">Pick a service below. Clara will check it works before saving, and will always ask before sending anything.</div>
                </div>
              </div>
            )}

            {(accounts.length > 0 || ebaySet) && yours}

            <Section title={accounts.length ? 'Add another' : 'Add a connection'}>
              <ProviderGrid onPick={setAdding} />
              <button
                type="button"
                onClick={() => navigate('plugins')}
                className="mt-3 flex w-full items-center gap-3 rounded-2xl border border-dashed border-line px-4 py-3 text-left transition-colors hover:bg-hover"
              >
                <Puzzle size={18} className="shrink-0 text-muted" />
                <span className="min-w-0 flex-1">
                  <span className="block text-[14px] font-medium">App not listed?</span>
                  <span className="block text-[13px] text-muted">Add it as a plugin. You, or an AI coding agent like Codex, can build one from Clara’s guide.</span>
                </span>
                <ChevronRight size={16} className="shrink-0 text-muted" />
              </button>
            </Section>

            <Section title="Saved logins" icon={<KeyRound size={16} className="text-muted" />} hint="Usernames and passwords Clara can type into websites. The AI never sees your passwords.">
              <SavedLogins />
            </Section>

            <Section title="Tools (MCP servers)" icon={<Server size={16} className="text-muted" />}>
              <McpServers />
            </Section>

            <Section title="Profiles" icon={<Users size={16} className="text-muted" />} hint="Separate inboxes, calendars, Chrome and memory for each part of your life. Nothing crosses over unless you mention profiles together.">
              <Profiles />
            </Section>

            <Section title="AI & phone" icon={<Cpu size={16} className="text-muted" />}>
              <SystemSection />
            </Section>
          </>
        )}
      </div>

      <ConnectModal provider={adding} onClose={() => setAdding(null)} />
      <EditConnectionModal account={editing} onClose={() => setEditingId(null)} />
    </div>
  );
}
