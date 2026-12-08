import { useEffect, useState, type FormEvent, type ReactNode } from 'react';
import { motion } from 'framer-motion';
import { Check, ExternalLink, Loader2, TriangleAlert } from 'lucide-react';
import type { AccountInfo, AccountInput, AccountType, AccountSaveResult, CredentialSaveResult, CredentialTest, ServerEndpoint } from '@dot/shared';
import clsx from 'clsx';
import { api, ApiError, del, patch, post } from '../../lib/api';
import { localNotice, store, useDot } from '../../store';
import { Button, Input, Modal, Select, Textarea, Toggle, spring } from '../ui';
import { ProviderMark, TYPE_LABEL, providerById, providerOf, type Provider, type ProviderId, type Service } from './providers';

// ─── small form pieces ──────────────────────────────────────────────────────

export function Field({ label, hint, children, className }: { label: ReactNode; hint?: ReactNode; children: ReactNode; className?: string }) {
  return (
    <label className={clsx('block', className)}>
      <span className="mb-1.5 block text-[13px] font-medium text-fg">{label}</span>
      {children}
      {hint && <span className="mt-1.5 block text-[12.5px] leading-snug text-muted">{hint}</span>}
    </label>
  );
}

export function ErrorNote({ message, action }: { message: string; action?: ReactNode }) {
  return (
    <motion.div
      initial={{ opacity: 0, y: -4 }}
      animate={{ opacity: 1, y: 0 }}
      transition={spring}
      className="flex items-start gap-2 rounded-xl bg-warn/10 px-3 py-2.5 text-[13px] text-warn"
      role="alert"
    >
      <TriangleAlert size={15} className="mt-px shrink-0" />
      <span className="min-w-0 flex-1 break-words">{message}</span>
      {action}
    </motion.div>
  );
}

export function ProfileSelect({ value, onChange, label = 'Profile' }: { value: string; onChange: (v: string) => void; label?: string }) {
  const profiles = useDot((s) => s.profiles);
  if (profiles.length < 2) return null;
  return (
    <Field label={label}>
      <Select value={value} onChange={(e) => onChange(e.target.value)}>
        {profiles.map((p) => (
          <option key={p.id} value={p.id}>
            {p.name}
          </option>
        ))}
      </Select>
    </Field>
  );
}

function Check2({ checked, onChange, children, radio }: { checked: boolean; onChange: (v: boolean) => void; children: ReactNode; radio?: boolean }) {
  return (
    <button
      type="button"
      role={radio ? 'radio' : 'checkbox'}
      aria-checked={checked}
      onClick={() => onChange(!checked)}
      className={clsx(
        'inline-flex h-9 items-center gap-2 rounded-full border px-3.5 text-[13.5px] transition-colors',
        checked ? 'border-line-strong bg-active text-fg' : 'border-line text-muted hover:bg-hover',
      )}
    >
      <span className={clsx('flex size-4 items-center justify-center rounded-full border', checked ? 'border-fg bg-fg text-canvas' : 'border-line-strong')}>
        {checked && <Check size={11} strokeWidth={3} />}
      </span>
      {children}
    </button>
  );
}

function EndpointRow({ label, value, onChange, tlsHint }: { label: string; value: ServerEndpoint; onChange: (v: ServerEndpoint) => void; tlsHint: string }) {
  return (
    <div>
      <div className="mb-1.5 text-[13px] font-medium">{label}</div>
      <div className="flex items-center gap-2">
        <Input aria-label={`${label} server`} placeholder="imap.example.com" value={value.host} onChange={(e) => onChange({ ...value, host: e.target.value.trim() })} />
        <Input
          aria-label={`${label} port`}
          className="w-[84px] shrink-0 font-mono text-[13px]"
          inputMode="numeric"
          value={String(value.port)}
          onChange={(e) => onChange({ ...value, port: Number(e.target.value.replace(/\D/g, '')) || 0 })}
        />
        <span className="flex shrink-0 items-center gap-1.5 text-[12.5px] text-muted" title={tlsHint}>
          <Toggle checked={value.secure} onChange={(v) => onChange({ ...value, secure: v })} label={`${label} SSL/TLS`} />
          SSL
        </span>
      </div>
    </div>
  );
}

const isAppleMail = (e: string) => /@(icloud|me|mac)\.com$/i.test(e.trim());

function canvasOrigin(raw: string): string | null {
  const t = raw.trim();
  if (!t) return null;
  try {
    const u = new URL(/^https?:\/\//i.test(t) ? t : `https://${t}`);
    return u.hostname.includes('.') ? u.origin : null;
  } catch {
    return null;
  }
}

/** A UniFi console's address on your network (an IP address or a name), always over HTTPS. */
function consoleOrigin(raw: string): string | null {
  const t = raw.trim();
  if (!t) return null;
  try {
    const u = new URL(/^https?:\/\//i.test(t) ? t : `https://${t}`);
    return u.hostname ? `https://${u.host}` : null;
  } catch {
    return null;
  }
}

const ext = (href: string, text: string) => (
  <a href={href} target="_blank" rel="noreferrer noopener" className="text-fg underline underline-offset-2 hover:opacity-80">
    {text}
  </a>
);

// ─── Google one-time client setup ───────────────────────────────────────────

function GoogleSetup() {
  const creds = useDot((s) => s.credentials);
  const idSet = creds.find((c) => c.key === 'GOOGLE_CLIENT_ID')?.set ?? false;
  const secretSet = creds.find((c) => c.key === 'GOOGLE_CLIENT_SECRET')?.set ?? false;
  const [id, setId] = useState('');
  const [secret, setSecret] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  const save = async () => {
    setBusy(true);
    setErr(null);
    try {
      for (const [key, value] of [
        ['GOOGLE_CLIENT_ID', id],
        ['GOOGLE_CLIENT_SECRET', secret],
      ] as const) {
        if (!value.trim()) continue;
        const r = await api<CredentialSaveResult>(`/api/credentials/${key}`, { method: 'PUT', body: { value: value.trim() } });
        store.setCredential(r.credential);
      }
    } catch (e) {
      setErr(e instanceof Error ? e.message : 'Not saved');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="rounded-xl border border-line bg-elevated/40 p-4">
      <div className="text-[14px] font-medium">One-time setup: give Clara its own Google key</div>
      <p className="mt-1 text-[12.5px] leading-snug text-muted">
        Google makes every app that reads Gmail use its own key. It takes about five minutes, once — after that, adding Google accounts is one click.
      </p>
      <ol className="mt-3 list-decimal space-y-1.5 pl-5 text-[13px] leading-snug text-fg/90 marker:text-muted">
        <li>{ext('https://console.cloud.google.com/projectcreate', 'Create a Google Cloud project')} (any name).</li>
        <li>
          Turn on the {ext('https://console.cloud.google.com/apis/library/gmail.googleapis.com', 'Gmail API')},{' '}
          {ext('https://console.cloud.google.com/apis/library/calendar-json.googleapis.com', 'Calendar API')},{' '}
          {ext('https://console.cloud.google.com/apis/library/drive.googleapis.com', 'Drive API')},{' '}
          {ext('https://console.cloud.google.com/apis/library/sheets.googleapis.com', 'Sheets API')} and{' '}
          {ext('https://console.cloud.google.com/apis/library/docs.googleapis.com', 'Docs API')}.
        </li>
        <li>
          {ext('https://console.cloud.google.com/auth/overview', 'Set up the consent screen')}: pick <b>External</b>, then add your address under Audience → Test users.
        </li>
        <li>
          {ext('https://console.cloud.google.com/auth/clients/create', 'Create an OAuth client')} of type <b>Desktop app</b> and paste its ID and secret below.
        </li>
      </ol>
      <div className="mt-3 grid gap-2">
        <Input
          aria-label="Google client ID"
          placeholder={idSet ? 'Client ID saved ✓ (paste to replace)' : 'Client ID — …apps.googleusercontent.com'}
          className="font-mono text-[12.5px]"
          value={id}
          onChange={(e) => setId(e.target.value)}
          autoComplete="off"
          spellCheck={false}
        />
        <Input
          aria-label="Google client secret"
          type="password"
          placeholder={secretSet ? 'Client secret saved ✓ (paste to replace)' : 'Client secret — GOCSPX-…'}
          className="font-mono text-[12.5px]"
          value={secret}
          onChange={(e) => setSecret(e.target.value)}
          autoComplete="off"
        />
        {err && <ErrorNote message={err} />}
        <div className="flex justify-end">
          <Button size="sm" variant="primary" disabled={busy || (!id.trim() && !secret.trim())} onClick={() => void save()} icon={busy ? <Loader2 size={13} className="animate-spin" /> : undefined}>
            Save Google key
          </Button>
        </div>
      </div>
    </div>
  );
}

// ─── Microsoft one-time app setup ───────────────────────────────────────────

function MicrosoftSetup() {
  const creds = useDot((s) => s.credentials);
  const idSet = creds.find((c) => c.key === 'MS_CLIENT_ID')?.set ?? false;
  const [id, setId] = useState('');
  const [secret, setSecret] = useState('');
  const [showSecret, setShowSecret] = useState(false);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const redirect = `${window.location.protocol}//127.0.0.1:${window.location.port || '7420'}/oauth/microsoft/callback`;

  const save = async () => {
    setBusy(true);
    setErr(null);
    try {
      for (const [key, value] of [
        ['MS_CLIENT_ID', id],
        ['MS_CLIENT_SECRET', secret],
      ] as const) {
        if (!value.trim()) continue;
        const r = await api<CredentialSaveResult>(`/api/credentials/${key}`, { method: 'PUT', body: { value: value.trim() } });
        store.setCredential(r.credential);
      }
    } catch (e) {
      setErr(e instanceof Error ? e.message : 'Not saved');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="rounded-xl border border-line bg-elevated/40 p-4">
      <div className="text-[14px] font-medium">One-time setup: register Clara with Microsoft</div>
      <p className="mt-1 text-[12.5px] leading-snug text-muted">
        Microsoft asks each app that reads Outlook to have its own registration. It takes about five minutes, once — after that, adding Outlook accounts is one click.
      </p>
      <ol className="mt-3 list-decimal space-y-1.5 pl-5 text-[13px] leading-snug text-fg/90 marker:text-muted">
        <li>
          Open {ext('https://entra.microsoft.com/#view/Microsoft_AAD_RegisteredApps/ApplicationsListBlade', 'Microsoft Entra → App registrations')} and choose <b>New registration</b> (any name).
        </li>
        <li>
          Under <b>Supported account types</b>, pick the option with <b>personal Microsoft accounts</b> (so Outlook.com and work accounts both work).
        </li>
        <li>
          Under <b>Redirect URI</b>, pick <b>Public client/native (mobile &amp; desktop)</b> and enter <code className="break-all rounded bg-elevated px-1 font-mono text-[12px]">{redirect}</code>
        </li>
        <li>Register, then copy the <b>Application (client) ID</b> from the Overview page and paste it below.</li>
      </ol>
      <div className="mt-3 grid gap-2">
        <Input
          aria-label="Microsoft app (client) ID"
          placeholder={idSet ? 'App (client) ID saved ✓ (paste to replace)' : 'Application (client) ID — 00000000-0000-…'}
          className="font-mono text-[12.5px]"
          value={id}
          onChange={(e) => setId(e.target.value)}
          autoComplete="off"
          spellCheck={false}
        />
        {showSecret ? (
          <Input
            aria-label="Microsoft client secret"
            type="password"
            placeholder="Client secret (only for apps registered as Web)"
            className="font-mono text-[12.5px]"
            value={secret}
            onChange={(e) => setSecret(e.target.value)}
            autoComplete="off"
          />
        ) : (
          <button type="button" className="justify-self-start text-[12px] text-muted underline underline-offset-2 hover:text-fg" onClick={() => setShowSecret(true)}>
            Registered it as a Web app instead? Add its client secret
          </button>
        )}
        {err && <ErrorNote message={err} />}
        <div className="flex justify-end">
          <Button size="sm" variant="primary" disabled={busy || (!id.trim() && !secret.trim())} onClick={() => void save()} icon={busy ? <Loader2 size={13} className="animate-spin" /> : undefined}>
            Save Microsoft app
          </Button>
        </div>
      </div>
    </div>
  );
}

// ─── eBay (app keys, not an account) ────────────────────────────────────────

const EBAY_KEYS = ['EBAY_CLIENT_ID', 'EBAY_CLIENT_SECRET'] as const;

export function EbaySetup({ onClose }: { onClose: () => void }) {
  const creds = useDot((s) => s.credentials);
  const idSet = creds.find((c) => c.key === 'EBAY_CLIENT_ID')?.set ?? false;
  const secretSet = creds.find((c) => c.key === 'EBAY_CLIENT_SECRET')?.set ?? false;
  const fromEnv = creds.some((c) => EBAY_KEYS.includes(c.key as (typeof EBAY_KEYS)[number]) && c.source === 'env');
  const [id, setId] = useState('');
  const [secret, setSecret] = useState('');
  const [busy, setBusy] = useState<null | 'save' | 'test' | 'remove'>(null);
  const [test, setTest] = useState<CredentialTest | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [confirmRemove, setConfirmRemove] = useState(false);

  const check = async () => {
    setBusy('test');
    try {
      setTest((await post<{ test: CredentialTest }>('/api/credentials/EBAY_CLIENT_ID/test')).test);
    } catch (e) {
      setTest({ ok: false, message: e instanceof Error ? e.message : 'Couldn’t check' });
    } finally {
      setBusy(null);
    }
  };

  // Already set up: show whether it works.
  useEffect(() => {
    if (idSet && secretSet) void check();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const save = async (e: FormEvent) => {
    e.preventDefault();
    setBusy('save');
    setErr(null);
    setTest(null);
    try {
      let last: CredentialSaveResult | null = null;
      for (const [key, value] of [
        ['EBAY_CLIENT_ID', id],
        ['EBAY_CLIENT_SECRET', secret],
      ] as const) {
        if (!value.trim()) continue;
        last = await api<CredentialSaveResult>(`/api/credentials/${key}`, { method: 'PUT', body: { value: value.trim() } });
        store.setCredential(last.credential);
      }
      setId('');
      setSecret('');
      if (last?.test) setTest(last.test);
    } catch (e2) {
      setErr(e2 instanceof Error ? e2.message : 'Not saved');
    } finally {
      setBusy(null);
    }
  };

  const remove = async () => {
    if (!confirmRemove) {
      setConfirmRemove(true);
      return;
    }
    setBusy('remove');
    try {
      for (const key of EBAY_KEYS) {
        const r = await del<CredentialSaveResult>(`/api/credentials/${key}`);
        store.setCredential(r.credential);
      }
      setTest(null);
      localNotice('info', 'eBay disconnected', fromEnv ? 'Keys set in .env still apply until you remove them there.' : null);
      onClose();
    } catch (e) {
      setErr(e instanceof Error ? e.message : 'Couldn’t remove');
    } finally {
      setBusy(null);
      setConfirmRemove(false);
    }
  };

  const both = idSet && secretSet;
  return (
    <form onSubmit={save} className="grid gap-4">
      {both && (
        <div className={clsx('flex items-start gap-2 rounded-xl px-3.5 py-2.5 text-[13px]', busy === 'test' ? 'bg-hover text-muted' : test?.ok ? 'bg-ok/10 text-ok' : 'bg-warn/10 text-warn')}>
          {busy === 'test' ? <Loader2 size={15} className="mt-px shrink-0 animate-spin" /> : test?.ok ? <Check size={15} className="mt-px shrink-0" /> : <TriangleAlert size={15} className="mt-px shrink-0" />}
          <span className="min-w-0 flex-1">{busy === 'test' ? 'Checking eBay…' : (test?.message ?? 'Keys saved')}</span>
          {busy !== 'test' && (
            <button type="button" className="shrink-0 font-medium underline underline-offset-2" onClick={() => void check()}>
              Check again
            </button>
          )}
        </div>
      )}
      {!both && test && !test.ok && <ErrorNote message={test.message} />}

      {!(both && test?.ok) && (
        <ol className="list-decimal space-y-1.5 pl-5 text-[13px] leading-snug text-fg/90 marker:text-muted">
          <li>
            Sign in at {ext('https://developer.ebay.com/my/keys', 'developer.ebay.com → Application Keys')} with your eBay account. Joining the developer program is free; eBay may take
            a little while to approve a new developer account.
          </li>
          <li>
            Give the app any name and create a <b>Production</b> keyset (not Sandbox).
          </li>
          <li>If eBay asks about marketplace account deletion notifications, choose the exemption: Clara doesn’t store anyone’s eBay data.</li>
          <li>
            Paste the Production <b>App ID (Client ID)</b> and <b>Cert ID (Client Secret)</b> below.
          </li>
        </ol>
      )}

      <div className="grid gap-2">
        <Input
          aria-label="eBay App ID (Client ID)"
          placeholder={idSet ? 'App ID saved ✓ (paste to replace)' : 'App ID — YourName-AppName-PRD-…'}
          className="font-mono text-[12.5px]"
          value={id}
          onChange={(e) => setId(e.target.value)}
          autoComplete="off"
          spellCheck={false}
          autoFocus={!both}
        />
        <Input
          aria-label="eBay Cert ID (Client Secret)"
          type="password"
          placeholder={secretSet ? 'Cert ID saved ✓ (paste to replace)' : 'Cert ID — PRD-…'}
          className="font-mono text-[12.5px]"
          value={secret}
          onChange={(e) => setSecret(e.target.value)}
          autoComplete="off"
        />
      </div>
      <p className="text-[12.5px] leading-snug text-muted">
        With these keys Clara can only search eBay and read listings. It can’t buy, bid or message sellers. Keys stay in your computer’s keychain.
      </p>
      {err && <ErrorNote message={err} />}

      <div className="flex items-center gap-2 pt-1">
        {(idSet || secretSet) && (
          <Button variant={confirmRemove ? 'danger' : 'ghost'} disabled={!!busy} onClick={() => void remove()}>
            {confirmRemove ? 'Click again to remove' : 'Remove'}
          </Button>
        )}
        <span className="flex-1" />
        <Button variant="ghost" onClick={onClose}>
          {both && test?.ok ? 'Done' : 'Cancel'}
        </Button>
        <Button type="submit" variant="primary" disabled={!!busy || (!id.trim() && !secret.trim())} icon={busy === 'save' ? <Loader2 size={14} className="animate-spin" /> : undefined}>
          {busy === 'save' ? 'Checking…' : both ? 'Save new keys' : 'Connect eBay'}
        </Button>
      </div>
    </form>
  );
}

// ─── Add a connection ───────────────────────────────────────────────────────

type Phase = 'form' | 'saving' | 'google' | 'done';

/** What to fill in when a connection is started from a suggestion (an invite's list of accounts). */
export interface ConnectStart {
  email?: string | null;
  profileId?: string | null;
  services?: Service[];
}

function ConnectFlow({ p, onClose, start }: { p: Provider; onClose: () => void; start?: ConnectStart }) {
  const profiles = useDot((s) => s.profiles);
  const accounts = useDot((s) => s.workspace.accounts);
  const googleReady = useDot((s) => ['GOOGLE_CLIENT_ID', 'GOOGLE_CLIENT_SECRET'].every((k) => s.credentials.find((c) => c.key === k)?.set));
  const msReady = useDot((s) => !!s.credentials.find((c) => c.key === 'MS_CLIENT_ID')?.set);
  const oauth = p.id === 'google' || p.id === 'microsoft';
  const [profileId, setProfileId] = useState(
    () => (start?.profileId && profiles.some((x) => x.id === start.profileId) ? start.profileId : null) ?? profiles.find((x) => x.isDefault)?.id ?? profiles[0]?.id ?? '',
  );
  const [email, setEmail] = useState(start?.email ?? '');
  const [mailAddress, setMailAddress] = useState('');
  const [secret, setSecret] = useState('');
  const [services, setServices] = useState<Service[]>(() => {
    const wanted = (start?.services ?? []).filter((s) => p.services.includes(s));
    return wanted.length ? wanted : p.services;
  });
  const [imap, setImap] = useState<ServerEndpoint>(p.imap ?? { host: '', port: 993, secure: true });
  const [smtp, setSmtp] = useState<ServerEndpoint>(p.smtp ?? { host: '', port: 587, secure: false });
  const [hostsTouched, setHostsTouched] = useState(false);
  const [serverUrl, setServerUrl] = useState(p.caldav ?? '');
  const [username, setUsername] = useState('');
  const [baseUrl, setBaseUrl] = useState('');
  /** UniFi: through unifi.ui.com, a console on this network with an API key, or a self-hosted server signed in to. */
  const [unifiMode, setUnifiMode] = useState<'cloud' | 'key' | 'login'>('cloud');
  const [phase, setPhase] = useState<Phase>('form');
  const [error, setError] = useState<{ message: string; canForce: boolean } | null>(null);
  const [created, setCreated] = useState<AccountSaveResult[]>([]);
  /** Another way in: a key or password typed for one must never be sent as the other, nor a check's "Save anyway" kept. */
  const pickUnifi = (m: 'cloud' | 'key' | 'login') => {
    if (m === unifiMode) return;
    setUnifiMode(m);
    setSecret('');
    setError(null);
  };

  const states = useDot((s) => created.map((r) => s.connectors[r.account.id]?.state ?? '').join(','));
  const authUrl = useDot((s) => created.map((r) => s.connectors[r.account.id]?.authUrl).find(Boolean) ?? null);
  // Done once Google sign-in has settled: something connected and nothing still syncing. A Drive connection whose API
  // is switched off (error) or whose box was unticked on Google's page (needs_auth) shows on the Done screen instead.
  useEffect(() => {
    if (phase !== 'google' || !created.length) return;
    const list = states.split(',');
    const settled = !list.includes('syncing') && !list.includes('') && (list.includes('connected') || list.every((x) => x === 'error'));
    if (settled) setPhase('done');
  }, [phase, states, created.length]);

  // "Other email": guess servers from the address until the user edits them.
  useEffect(() => {
    if (p.id !== 'email' || hostsTouched) return;
    const domain = email.split('@')[1]?.trim().toLowerCase();
    setImap((x) => ({ ...x, host: domain ? `imap.${domain}` : '' }));
    setSmtp((x) => ({ ...x, host: domain ? `smtp.${domain}` : '' }));
  }, [email, hostsTouched, p.id]);

  const icloudNeedsMailAddress = p.id === 'icloud' && services.includes('mail') && email.includes('@') && !isAppleMail(email);
  const origin = canvasOrigin(baseUrl);
  const consoleAt = consoleOrigin(baseUrl);

  const googleType = (s: Service): AccountType => (s === 'mail' ? 'gmail' : s === 'drive' ? 'gdrive' : 'gcal');
  const msType = (s: Service): AccountType => (s === 'mail' ? 'outlook' : 'outlookcal');
  const oauthType = p.id === 'microsoft' ? msType : googleType;
  /** Google services this address already has in this profile (adding Drive later must not trip over Gmail). */
  const alreadyConnected = accounts.filter((a) => a.profileId === profileId && (a.email ?? '').toLowerCase() === email.trim().toLowerCase()).map((a) => a.type);

  const inputs = (): AccountInput[] => {
    const base = { profileId };
    switch (p.id) {
      case 'google':
      case 'microsoft':
        return services
          .map(oauthType)
          .filter((type) => !alreadyConnected.includes(type))
          .map((type) => ({ ...base, type, email: email.trim() }));
      case 'canvas':
        return [{ ...base, type: 'canvas', baseUrl: origin ?? baseUrl, secret: secret || undefined }];
      case 'unifi':
        return [
          {
            ...base,
            type: 'unifi',
            baseUrl: unifiMode === 'cloud' ? null : (consoleAt ?? baseUrl),
            ...(unifiMode === 'login' ? { username: username.trim() } : {}),
            secret: secret.trim() || undefined,
          },
        ];
      case 'caldav':
        return [{ ...base, type: 'caldav', serverUrl, username: username.trim(), secret }];
      default: {
        const mailUser = (icloudNeedsMailAddress ? mailAddress : email).trim();
        return services.map((s) =>
          s === 'mail'
            ? { ...base, type: 'imap', email: mailUser, username: (p.id === 'email' && username.trim()) || mailUser, imap, smtp, secret }
            : { ...base, type: 'caldav', email: email.trim(), username: email.trim(), serverUrl: p.caldav ?? serverUrl, secret },
        );
      }
    }
  };

  const submit = async (force = false) => {
    setError(null);
    if (!created.length && !inputs().length) {
      setError({
        message: oauth && services.length ? `${email.trim()} already has ${services.map((s) => TYPE_LABEL[oauthType(s)]).join(' and ')} in this profile.` : 'Pick at least one service.',
        canForce: false,
      });
      return;
    }
    setPhase('saving');
    const results = [...created];
    const done = new Set(results.map((r) => r.account.type));
    try {
      for (const input of inputs()) {
        if (done.has(input.type)) continue;
        const r = await post<AccountSaveResult>('/api/accounts', { ...input, force });
        results.push(r);
        setCreated([...results]);
        if (r.connector) store.upsertConnector(r.connector);
      }
    } catch (e) {
      setPhase('form');
      setError({ message: e instanceof Error ? e.message : 'Couldn’t connect', canForce: e instanceof ApiError && e.status === 422 });
      return;
    }
    if (oauth) {
      const pending = results.find((r) => r.connector?.state === 'needs_auth' && r.connector.authUrl);
      if (pending) {
        window.open(pending.connector!.authUrl!, '_blank', 'noopener');
        setPhase('google');
        return;
      }
    }
    setPhase('done');
  };

  const onSubmit = (e: FormEvent) => {
    e.preventDefault();
    void submit(false);
  };

  const missing = (() => {
    if (p.id === 'google') return !googleReady || !email.includes('@') || !services.length;
    if (p.id === 'microsoft') return !msReady || !email.includes('@') || !services.length;
    if (p.id === 'canvas') return !origin || !secret.trim();
    if (p.id === 'unifi') return !secret.trim() || (unifiMode !== 'cloud' && !consoleAt) || (unifiMode === 'login' && !username.trim());
    if (p.id === 'caldav') return !serverUrl.trim() || !username.trim() || !secret;
    if (!services.length || !email.includes('@') || !secret) return true;
    if (icloudNeedsMailAddress && !mailAddress.includes('@')) return true;
    if (p.id === 'email' && (!imap.host || !smtp.host)) return true;
    return false;
  })();

  if (phase === 'google') {
    return (
      <div className="py-4 text-center">
        <Loader2 size={22} className="mx-auto animate-spin text-muted" />
        <div className="mt-3 text-[15px] font-medium">Finish signing in with {p.id === 'microsoft' ? 'Microsoft' : 'Google'}</div>
        <p className="mx-auto mt-1 max-w-sm text-[13px] text-muted">
          A {p.id === 'microsoft' ? 'Microsoft' : 'Google'} tab opened. Pick <b className="text-fg">{email}</b> and allow access — this window updates by itself.
        </p>
        <div className="mt-4 flex justify-center gap-2">
          {authUrl && (
            <Button size="sm" icon={<ExternalLink size={13} />} onClick={() => window.open(authUrl, '_blank', 'noopener')}>
              Open {p.id === 'microsoft' ? 'Microsoft' : 'Google'} sign-in again
            </Button>
          )}
          <Button size="sm" variant="ghost" onClick={onClose}>
            Finish later
          </Button>
        </div>
      </div>
    );
  }

  if (phase === 'done') return <Done results={created} onClose={onClose} />;

  const saving = phase === 'saving';
  return (
    <form onSubmit={onSubmit} className="grid gap-4">
      <ProfileSelect value={profileId} onChange={setProfileId} label="Add to profile" />

      {p.id === 'google' && (
        <>
          {!googleReady && <GoogleSetup />}
          <Field label="Google address">
            <Input type="email" autoFocus={googleReady} placeholder="you@gmail.com" value={email} onChange={(e) => setEmail(e.target.value)} autoComplete="email" />
          </Field>
          <div className="flex flex-wrap gap-2">
            <Check2 checked={services.includes('mail')} onChange={(v) => setServices(v ? [...new Set([...services, 'mail' as const])] : services.filter((s) => s !== 'mail'))}>
              Gmail
            </Check2>
            <Check2 checked={services.includes('calendar')} onChange={(v) => setServices(v ? [...new Set([...services, 'calendar' as const])] : services.filter((s) => s !== 'calendar'))}>
              Google Calendar
            </Check2>
            <Check2 checked={services.includes('drive')} onChange={(v) => setServices(v ? [...new Set([...services, 'drive' as const])] : services.filter((s) => s !== 'drive'))}>
              Google Drive
            </Check2>
          </div>
          <p className="text-[12.5px] leading-snug text-muted">
            You’ll approve access on Google’s own page. Clara never sees your Google password, and sending mail always asks you first.
            {services.includes('drive') && ' Drive: Clara can read your files, and only ever creates new ones in its own “Clara drafts” folder.'}
          </p>
          {googleReady && services.includes('drive') && !alreadyConnected.includes('gdrive') && (
            <p className="text-[12.5px] leading-snug text-muted">
              Set up your Google key before Drive existed in Clara? Turn on the {ext('https://console.cloud.google.com/apis/library/drive.googleapis.com', 'Google Drive API')} in the same
              Cloud project first.
            </p>
          )}
        </>
      )}

      {p.id === 'microsoft' && (
        <>
          {!msReady && <MicrosoftSetup />}
          <Field label="Microsoft address">
            <Input type="email" autoFocus={msReady} placeholder="you@outlook.com" value={email} onChange={(e) => setEmail(e.target.value)} autoComplete="email" />
          </Field>
          <div className="flex flex-wrap gap-2">
            <Check2 checked={services.includes('mail')} onChange={(v) => setServices(v ? [...new Set([...services, 'mail' as const])] : services.filter((s) => s !== 'mail'))}>
              Outlook mail
            </Check2>
            <Check2 checked={services.includes('calendar')} onChange={(v) => setServices(v ? [...new Set([...services, 'calendar' as const])] : services.filter((s) => s !== 'calendar'))}>
              Outlook Calendar
            </Check2>
          </div>
          <p className="text-[12.5px] leading-snug text-muted">
            You’ll approve access on Microsoft’s own page. Clara never sees your Microsoft password, and sending mail or changing your calendar always asks you first.
          </p>
        </>
      )}

      {p.id === 'canvas' && (
        <>
          <Field label="Your school’s Canvas address" hint="The site you log in to, e.g. myschool.instructure.com or canvas.myschool.edu">
            <Input autoFocus placeholder="myschool.instructure.com" value={baseUrl} onChange={(e) => setBaseUrl(e.target.value)} spellCheck={false} />
          </Field>
          <div className="rounded-xl border border-line px-3.5 py-3 text-[13px] leading-snug">
            <div className="flex items-center gap-3">
              <span className="min-w-0 flex-1 text-fg/90">
                In Canvas, open <b>Account → Settings</b>, click <b>+ New access token</b>, give it any name, and copy the token.
              </span>
              <Button size="sm" disabled={!origin} icon={<ExternalLink size={13} />} onClick={() => origin && window.open(`${origin}/profile/settings`, '_blank', 'noopener')}>
                Open Canvas
              </Button>
            </div>
          </div>
          <Field label="Access token">
            <Input type="password" placeholder="Paste the token" className="font-mono text-[13px]" value={secret} onChange={(e) => setSecret(e.target.value)} autoComplete="off" />
          </Field>
        </>
      )}

      {p.id === 'unifi' && (
        <>
          <div className="flex flex-wrap gap-2" role="radiogroup" aria-label="How to reach UniFi">
            <Check2 radio checked={unifiMode === 'cloud'} onChange={() => pickUnifi('cloud')}>
              Through unifi.ui.com
            </Check2>
            <Check2 radio checked={unifiMode === 'key'} onChange={() => pickUnifi('key')}>
              Console on this network
            </Check2>
            <Check2 radio checked={unifiMode === 'login'} onChange={() => pickUnifi('login')}>
              Self-hosted server
            </Check2>
          </div>
          {unifiMode === 'cloud' && (
            <div className="rounded-xl border border-line px-3.5 py-3 text-[13px] leading-snug">
              <div className="flex items-center gap-3">
                <span className="min-w-0 flex-1 text-fg/90">
                  At unifi.ui.com, open <b>API</b> (or <b>Settings → API Keys</b>), create a key, and copy it. One key reaches every UniFi OS console on your account (UniFi OS
                  5.0.3 or later), from anywhere. A self-hosted UniFi Network Server can’t be reached this way: choose “Self-hosted server”.
                </span>
                <Button size="sm" icon={<ExternalLink size={13} />} onClick={() => window.open('https://unifi.ui.com/', '_blank', 'noopener')}>
                  Open unifi.ui.com
                </Button>
              </div>
            </div>
          )}
          {unifiMode === 'key' && (
            <>
              <Field label="Console address" hint="Its address on your network, like 192.168.1.1. This computer has to be on that network.">
                <Input autoFocus placeholder="192.168.1.1" value={baseUrl} onChange={(e) => setBaseUrl(e.target.value)} spellCheck={false} />
              </Field>
              <div className="rounded-xl border border-line px-3.5 py-3 text-[13px] leading-snug">
                <div className="flex items-center gap-3">
                  <span className="min-w-0 flex-1 text-fg/90">
                    In UniFi Network, open <b>Settings → Control Plane → Integrations</b>, create an API key, and copy it. No Integrations there? Choose “Self-hosted server”
                    instead.
                  </span>
                  <Button size="sm" disabled={!consoleAt} icon={<ExternalLink size={13} />} onClick={() => consoleAt && window.open(consoleAt, '_blank', 'noopener')}>
                    Open console
                  </Button>
                </div>
              </div>
            </>
          )}
          {unifiMode === 'login' && (
            <>
              <Field label="Server address" hint="Its address on your network with the port, like 192.168.1.50:8443. This computer has to be able to reach it.">
                <Input autoFocus placeholder="192.168.1.50:8443" value={baseUrl} onChange={(e) => setBaseUrl(e.target.value)} spellCheck={false} />
              </Field>
              <div className="rounded-xl border border-line px-3.5 py-3 text-[13px] leading-snug">
                <div className="flex items-center gap-3">
                  <span className="min-w-0 flex-1 text-fg/90">
                    Make an admin just for Clara: in UniFi Network, open <b>Settings → Admins &amp; Users</b>, create a new admin and tick <b>Restrict to local access only</b>. A
                    view-only role lets Clara look; an admin role also lets her restart devices and manage guest Wi-Fi, always asking you first.
                  </span>
                  <Button size="sm" disabled={!consoleAt} icon={<ExternalLink size={13} />} onClick={() => consoleAt && window.open(consoleAt, '_blank', 'noopener')}>
                    Open server
                  </Button>
                </div>
              </div>
              <Field label="Username">
                <Input placeholder="clara" value={username} onChange={(e) => setUsername(e.target.value)} autoComplete="off" spellCheck={false} />
              </Field>
            </>
          )}
          <Field label={unifiMode === 'login' ? 'Password' : 'API key'}>
            <Input
              type="password"
              autoFocus={unifiMode === 'cloud'}
              placeholder={unifiMode === 'login' ? '' : 'Paste the key'}
              className="font-mono text-[13px]"
              value={secret}
              onChange={(e) => setSecret(e.target.value)}
              autoComplete={unifiMode === 'login' ? 'new-password' : 'off'}
            />
          </Field>
          <p className="text-[12.5px] leading-snug text-muted">
            Clara can see your devices and who’s connected. Restarting a device, power-cycling a port, guest access and new vouchers always ask you first; Wi-Fi, firewall and network
            settings are left alone.
            {unifiMode === 'login' && ' The password is kept in your computer’s credential store and never shown to the AI.'}
            {unifiMode !== 'cloud' &&
              ` Your server usually has a self-signed certificate: Clara remembers the one it sees now and won’t send the ${unifiMode === 'login' ? 'password' : 'key'} to a server showing a different one.`}
          </p>
        </>
      )}

      {(p.id === 'icloud' || p.id === 'yahoo' || p.id === 'fastmail' || p.id === 'email') && (
        <>
          <Field label={p.id === 'icloud' ? 'Apple ID' : 'Email address'}>
            <Input type="email" autoFocus placeholder={p.id === 'icloud' ? 'you@icloud.com' : 'you@example.com'} value={email} onChange={(e) => setEmail(e.target.value)} autoComplete="email" />
          </Field>
          {icloudNeedsMailAddress && (
            <Field label="iCloud Mail address" hint="Your Apple ID isn’t an iCloud address, so tell Clara which inbox to use.">
              <Input type="email" placeholder="you@icloud.com" value={mailAddress} onChange={(e) => setMailAddress(e.target.value)} />
            </Field>
          )}
          <Field label={p.secretLabel} hint={p.secretHelp}>
            <Input type="password" placeholder="xxxx-xxxx-xxxx-xxxx" className="font-mono text-[13px]" value={secret} onChange={(e) => setSecret(e.target.value)} autoComplete="off" />
          </Field>
          {p.services.length > 1 && (
            <div className="flex flex-wrap gap-2">
              <Check2 checked={services.includes('mail')} onChange={(v) => setServices(v ? [...new Set([...services, 'mail' as const])] : services.filter((s) => s !== 'mail'))}>
                Mail
              </Check2>
              <Check2 checked={services.includes('calendar')} onChange={(v) => setServices(v ? [...new Set([...services, 'calendar' as const])] : services.filter((s) => s !== 'calendar'))}>
                Calendar
              </Check2>
            </div>
          )}
          {p.id === 'email' && (
            <div className="grid gap-3 rounded-xl border border-line p-3.5" onChangeCapture={() => setHostsTouched(true)}>
              <EndpointRow label="Incoming (IMAP)" value={imap} onChange={setImap} tlsHint="Usually on, port 993" />
              <EndpointRow label="Outgoing (SMTP)" value={smtp} onChange={setSmtp} tlsHint="On for port 465; off (STARTTLS) for 587" />
              <Field label="Username" hint="Leave blank to use your email address.">
                <Input placeholder={email || 'you@example.com'} value={username} onChange={(e) => setUsername(e.target.value)} />
              </Field>
            </div>
          )}
        </>
      )}

      {p.id === 'caldav' && (
        <>
          <Field label="Calendar server" hint="The CalDAV address from your provider’s help page.">
            <Input autoFocus placeholder="https://caldav.example.com" value={serverUrl} onChange={(e) => setServerUrl(e.target.value)} spellCheck={false} />
          </Field>
          <Field label="Username">
            <Input placeholder="you@example.com" value={username} onChange={(e) => setUsername(e.target.value)} />
          </Field>
          <Field label={p.secretLabel} hint={p.secretHelp}>
            <Input type="password" value={secret} onChange={(e) => setSecret(e.target.value)} autoComplete="off" />
          </Field>
        </>
      )}

      {error && (
        <ErrorNote
          message={error.message}
          action={
            error.canForce ? (
              <button type="button" className="shrink-0 font-medium underline underline-offset-2" onClick={() => void submit(true)}>
                Save anyway
              </button>
            ) : undefined
          }
        />
      )}

      <div className="flex items-center justify-end gap-2 pt-1">
        <Button variant="ghost" onClick={onClose}>
          Cancel
        </Button>
        <Button type="submit" variant="primary" disabled={missing || saving} icon={saving ? <Loader2 size={14} className="animate-spin" /> : undefined}>
          {saving ? 'Checking…' : p.id === 'google' ? 'Continue with Google' : `Connect ${p.name}`}
        </Button>
      </div>
    </form>
  );
}

function Done({ results, onClose }: { results: AccountSaveResult[]; onClose: () => void }) {
  const connectors = useDot((s) => s.connectors);
  const broken = results.some((r) => ['error', 'needs_auth'].includes((connectors[r.account.id] ?? r.connector)?.state ?? ''));
  return (
    <div className="py-2">
      <div className="flex flex-col items-center text-center">
        <motion.span
          initial={{ scale: 0.6, opacity: 0 }}
          animate={{ scale: 1, opacity: 1 }}
          transition={spring}
          className={clsx('flex size-11 items-center justify-center rounded-full', broken ? 'bg-warn/15 text-warn' : 'bg-ok/15 text-ok')}
        >
          {broken ? <TriangleAlert size={20} /> : <Check size={22} strokeWidth={2.5} />}
        </motion.span>
        <div className="mt-3 text-[16px] font-semibold">{broken ? 'Saved, but it isn’t working yet' : 'You’re connected'}</div>
        <p className="mt-1 text-[13px] text-muted">
          {broken ? 'Open it from Your connections to fix the details.' : 'Clara will start reading these on its next check-in.'}
        </p>
      </div>
      <div className="mt-4 rounded-xl border border-line">
        {results.map((r) => {
          const c = connectors[r.account.id] ?? r.connector;
          return (
            <div key={r.account.id} className="flex items-center gap-3 border-b border-line px-3.5 py-2.5 last:border-b-0">
              <ProviderMark id={providerOf(r.account)} size={26} />
              <div className="min-w-0 flex-1">
                <div className="truncate text-[13.5px]">{TYPE_LABEL[r.account.type]}</div>
                <div className="truncate text-[12px] text-muted">{c?.detail ?? r.account.email ?? r.account.baseUrl}</div>
              </div>
              {c?.state === 'connected' ? <Check size={15} className="text-ok" /> : <span className="text-[12px] text-warn">{c?.state === 'error' ? 'Check settings' : 'Pending'}</span>}
            </div>
          );
        })}
      </div>
      <div className="mt-4 flex justify-end">
        <Button variant="primary" onClick={onClose}>
          Done
        </Button>
      </div>
    </div>
  );
}

export function ConnectModal({ provider, onClose, start }: { provider: ProviderId | null; onClose: () => void; start?: ConnectStart }) {
  const p = provider ? providerById(provider) : null;
  return (
    <Modal open={!!p} onClose={onClose} title={p ? `Connect ${p.name}` : ''} width={540}>
      {p && (
        <>
          <div className="-mt-1 mb-4 flex items-center gap-3">
            <ProviderMark id={p.id} size={40} />
            <div className="text-[13px] text-muted">
              {p.tagline} · about {p.minutes} minute{p.minutes === 1 ? '' : 's'}
            </div>
          </div>
          {p.id === 'ebay' ? <EbaySetup onClose={onClose} /> : <ConnectFlow key={`${p.id}:${start?.email ?? ''}`} p={p} onClose={onClose} start={start} />}
        </>
      )}
    </Modal>
  );
}

// ─── Edit an existing connection ────────────────────────────────────────────

function EditForm({ a, onClose }: { a: AccountInfo; onClose: () => void }) {
  const [label, setLabel] = useState(a.label ?? '');
  const [profileId, setProfileId] = useState(a.profileId);
  const [enabled, setEnabled] = useState(a.enabled);
  const [email, setEmail] = useState(a.email ?? '');
  const [username, setUsername] = useState(a.username ?? '');
  const [imap, setImap] = useState<ServerEndpoint>(a.imap ?? { host: '', port: 993, secure: true });
  const [smtp, setSmtp] = useState<ServerEndpoint>(a.smtp ?? { host: '', port: 587, secure: false });
  const [serverUrl, setServerUrl] = useState(a.serverUrl ?? '');
  const [baseUrl, setBaseUrl] = useState(a.baseUrl ?? '');
  const [calendars, setCalendars] = useState(a.calendars.join(', '));
  const [signature, setSignature] = useState(a.signature ?? '');
  const [tone, setTone] = useState(a.tone ?? '');
  const [secret, setSecret] = useState('');
  const [busy, setBusy] = useState<null | 'save' | 'remove'>(null);
  const [error, setError] = useState<{ message: string; canForce: boolean } | null>(null);

  const isMail = a.type === 'imap' || a.type === 'gmail' || a.type === 'outlook';
  const isGoogle = a.type === 'gmail' || a.type === 'gcal' || a.type === 'gdrive';
  const isMicrosoft = a.type === 'outlook' || a.type === 'outlookcal';
  const unifiLogin = a.type === 'unifi' && !!a.username;
  const secretLabel = a.type === 'canvas' ? 'Access token' : a.type === 'unifi' && !unifiLogin ? 'API key' : 'Password';

  const save = async (force = false) => {
    setBusy('save');
    setError(null);
    const body: Partial<AccountInput> & { force?: boolean } = { label: label || null, profileId, enabled, force };
    if (isGoogle || isMicrosoft || a.type === 'imap' || a.type === 'caldav') body.email = email || null;
    if (a.type === 'outlookcal' || a.type === 'gcal') body.calendars = calendars.split(',').map((s) => s.trim()).filter(Boolean);
    if (a.type === 'imap') Object.assign(body, { username: username || null, imap, smtp });
    if (a.type === 'caldav') Object.assign(body, { username, serverUrl, calendars: calendars.split(',').map((s) => s.trim()).filter(Boolean) });
    if (a.type === 'canvas') body.baseUrl = baseUrl;
    if (a.type === 'unifi') body.baseUrl = baseUrl.trim() ? (consoleOrigin(baseUrl) ?? baseUrl) : null;
    if (unifiLogin) body.username = username;
    if (isMail) Object.assign(body, { signature: signature || null, tone: tone || null });
    if (secret) body.secret = secret;
    try {
      const r = await patch<AccountSaveResult>(`/api/accounts/${a.id}`, body);
      if (r.connector) store.upsertConnector(r.connector);
      onClose();
    } catch (e) {
      setError({ message: e instanceof Error ? e.message : 'Not saved', canForce: e instanceof ApiError && e.status === 422 });
    } finally {
      setBusy(null);
    }
  };

  const remove = async () => {
    const what = a.email ?? a.baseUrl ?? a.label ?? a.id;
    const extra = isGoogle
      ? ' Clara will also sign out of this Google account if nothing else uses it.'
      : isMicrosoft
        ? ' Clara will also forget this Microsoft sign-in if nothing else uses it.'
        : ` Its saved ${secretLabel === 'API key' ? secretLabel : secretLabel.toLowerCase()} is deleted too.`;
    if (!window.confirm(`Remove ${TYPE_LABEL[a.type]} (${what})?${extra}`)) return;
    setBusy('remove');
    try {
      await del(`/api/accounts/${a.id}`);
      onClose();
    } catch (e) {
      localNotice('warning', 'Not removed', e instanceof Error ? e.message : null);
      setBusy(null);
    }
  };

  return (
    <form
      className="grid gap-4"
      onSubmit={(e) => {
        e.preventDefault();
        void save(false);
      }}
    >
      <div className="flex items-center justify-between gap-3 rounded-xl border border-line px-3.5 py-2.5">
        <div>
          <div className="text-[13.5px] font-medium">Use this connection</div>
          <div className="text-[12px] text-muted">Turn off to pause it without deleting anything.</div>
        </div>
        <Toggle checked={enabled} onChange={setEnabled} label="Enabled" />
      </div>
      <Field label="Name" hint="Optional — shown in Clara instead of the address.">
        <Input value={label} placeholder={a.email ?? a.baseUrl ?? (a.type === 'unifi' ? 'UniFi (cloud)' : '')} onChange={(e) => setLabel(e.target.value)} />
      </Field>
      <ProfileSelect value={profileId} onChange={setProfileId} />

      {isGoogle && (
        <Field label="Google address" hint="Changing it means signing in with Google again.">
          <Input type="email" value={email} onChange={(e) => setEmail(e.target.value)} />
        </Field>
      )}
      {isMicrosoft && (
        <Field label="Microsoft address" hint="Changing it means signing in with Microsoft again.">
          <Input type="email" value={email} onChange={(e) => setEmail(e.target.value)} />
        </Field>
      )}
      {a.type === 'outlookcal' && (
        <Field label="Only these calendars" hint="Comma-separated names. Leave blank for your main calendar.">
          <Input value={calendars} placeholder="Calendar, Work" onChange={(e) => setCalendars(e.target.value)} />
        </Field>
      )}
      {a.type === 'gcal' && (
        <Field
          label="Calendars"
          hint="Leave blank for your main calendar. To add one shared with you (like a business calendar), list primary and its Calendar ID (Google Calendar → the calendar’s settings → Integrate calendar), separated by commas."
        >
          <Input value={calendars} placeholder="primary, abc123@group.calendar.google.com" onChange={(e) => setCalendars(e.target.value)} />
        </Field>
      )}
      {a.type === 'imap' && (
        <>
          <Field label="Email address">
            <Input type="email" value={email} onChange={(e) => setEmail(e.target.value)} />
          </Field>
          <div className="grid gap-3 rounded-xl border border-line p-3.5">
            <EndpointRow label="Incoming (IMAP)" value={imap} onChange={setImap} tlsHint="Usually on, port 993" />
            <EndpointRow label="Outgoing (SMTP)" value={smtp} onChange={setSmtp} tlsHint="On for port 465; off (STARTTLS) for 587" />
            <Field label="Username">
              <Input value={username} placeholder={email} onChange={(e) => setUsername(e.target.value)} />
            </Field>
          </div>
        </>
      )}
      {a.type === 'caldav' && (
        <>
          <Field label="Calendar server">
            <Input value={serverUrl} onChange={(e) => setServerUrl(e.target.value)} spellCheck={false} />
          </Field>
          <Field label="Username">
            <Input value={username} onChange={(e) => setUsername(e.target.value)} />
          </Field>
          <Field label="Only these calendars" hint="Comma-separated names. Leave blank for all.">
            <Input value={calendars} placeholder="Home, Work" onChange={(e) => setCalendars(e.target.value)} />
          </Field>
        </>
      )}
      {a.type === 'canvas' && (
        <Field label="Canvas address">
          <Input value={baseUrl} onChange={(e) => setBaseUrl(e.target.value)} spellCheck={false} />
        </Field>
      )}
      {a.type === 'unifi' && !unifiLogin && (
        <Field label="Console address" hint="Blank: through unifi.ui.com. Saving checks the connection again, and trusts the certificate the console shows now (it makes a new one after some updates).">
          <Input value={baseUrl} placeholder="Through unifi.ui.com" onChange={(e) => setBaseUrl(e.target.value)} spellCheck={false} />
        </Field>
      )}
      {unifiLogin && (
        <>
          <Field label="Server address" hint="Saving checks the connection again, and trusts the certificate the server shows now (it can make a new one after an update).">
            <Input value={baseUrl} onChange={(e) => setBaseUrl(e.target.value)} spellCheck={false} />
          </Field>
          <Field label="Username">
            <Input value={username} onChange={(e) => setUsername(e.target.value)} autoComplete="off" spellCheck={false} />
          </Field>
        </>
      )}
      {(a.type === 'imap' || a.type === 'caldav' || a.type === 'canvas' || a.type === 'unifi') && (
        <Field label={secretLabel} hint={a.secret.set ? `Saved${a.secret.source === '1password' ? ' (1Password)' : ''} — leave blank to keep it.` : 'Not saved yet.'}>
          <Input type="password" value={secret} placeholder={a.secret.set ? '••••••••••' : ''} onChange={(e) => setSecret(e.target.value)} autoComplete="off" className="font-mono text-[13px]" />
        </Field>
      )}
      {isMail && (
        <>
          <Field label="Signature" hint="Added to emails Clara drafts from this account.">
            <Textarea rows={2} value={signature} onChange={(e) => setSignature(e.target.value)} />
          </Field>
          <Field label="Tone">
            <Input value={tone} placeholder="e.g. friendly but brief" onChange={(e) => setTone(e.target.value)} />
          </Field>
        </>
      )}

      {error && (
        <ErrorNote
          message={error.message}
          action={
            error.canForce ? (
              <button type="button" className="shrink-0 font-medium underline underline-offset-2" onClick={() => void save(true)}>
                Save anyway
              </button>
            ) : undefined
          }
        />
      )}

      <div className="flex items-center gap-2 pt-1">
        <Button variant="danger" disabled={!!busy} onClick={() => void remove()} icon={busy === 'remove' ? <Loader2 size={14} className="animate-spin" /> : undefined}>
          Remove
        </Button>
        <div className="ml-auto flex gap-2">
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button type="submit" variant="primary" disabled={!!busy} icon={busy === 'save' ? <Loader2 size={14} className="animate-spin" /> : undefined}>
            {busy === 'save' ? 'Checking…' : 'Save'}
          </Button>
        </div>
      </div>
    </form>
  );
}

export function EditConnectionModal({ account, onClose }: { account: AccountInfo | null; onClose: () => void }) {
  return (
    <Modal open={!!account} onClose={onClose} title={account ? `${TYPE_LABEL[account.type]} settings` : ''} width={540}>
      {account && <EditForm key={account.id} a={account} onClose={onClose} />}
    </Modal>
  );
}
