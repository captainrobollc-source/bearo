import { useEffect, useRef, useState, type ReactNode } from 'react';
import { AnimatePresence, motion } from 'framer-motion';
import { ArrowLeft, ArrowRight, Check, CircleAlert, ExternalLink, FileUp, LoaderCircle, Plus, Send, Sparkles, Trash2 } from 'lucide-react';
import type { Bootstrap, CredentialSaveResult, CredentialTest, InvitePreview, InviteResult, InviteSuggestions, McpCatalogEntry, ReportsStatus } from '@dot/shared';
import { api, post } from '../lib/api';
import { hydrate, localNotice, store, useDot } from '../store';
import { CredentialRow } from './Credentials';
import { accountTypeLabel } from './Invite';
import { OllamaCard } from './Ollama';
import { Orb } from './Orb';
import { useUpdates } from './Team';
import { ConnectModal, type ConnectStart } from './connections/ConnectFlow';
import { InstallModal } from './connections/McpCatalog';
import { ProviderMark, type ProviderId, type Service } from './connections/providers';
import { Button, Input, quick } from './ui';

/**
 * First-run setup, shown on a new install until it's finished (an install that already had a model skips it). With an
 * invite from a partner (found in Downloads, or opened here) most of it is done in one click. Every step can be
 * skipped; all of it can be changed later in Settings and Connections.
 */

const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));
const refresh = async () => hydrate(await api<Bootstrap>('/api/bootstrap'));

function Box({ children }: { children: ReactNode }) {
  return <div className="rounded-2xl border border-line">{children}</div>;
}

function Done({ children }: { children: ReactNode }) {
  return (
    <p className="flex items-start gap-2 text-ok">
      <Check size={16} className="mt-[3px] shrink-0" />
      <span>{children}</span>
    </p>
  );
}

function Num({ n, children }: { n: number; children: ReactNode }) {
  return (
    <div className="flex gap-3">
      <span className="mt-0.5 flex size-6 shrink-0 items-center justify-center rounded-full bg-hover text-[12.5px] font-semibold text-fg">{n}</span>
      <div className="min-w-0 flex-1 space-y-2">{children}</div>
    </div>
  );
}

// ─── Welcome / invite ───────────────────────────────────────────────────────

function InviteCard({ preview, onApply }: { preview: InvitePreview; onApply: (enablePlugins: boolean) => Promise<void> }) {
  const [busy, setBusy] = useState(false);
  const codePlugins = preview.items.filter((i) => i.kind === 'plugin');
  const [plugOn, setPlugOn] = useState(true);
  const lines: ReactNode[] = [];
  if (preview.ai) lines.push(preview.aiKept ? `An ${preview.ai} key (you already have one, so yours is kept)` : `My brain: an ${preview.ai} key`);
  if (preview.google) lines.push('Sign in with Google, ready to use');
  if (preview.microsoft) lines.push('Sign in with Microsoft, ready to use');
  if (preview.reports) lines.push(`Error reports to ${preview.reports}`);
  if (preview.profiles.length) lines.push(`Profiles: ${preview.profiles.join(', ')}`);
  if (preview.notes) lines.push('Notes about the business, for my memory');
  const skills = preview.items.filter((i) => i.kind === 'skill').map((i) => i.title);
  if (skills.length) lines.push(`Skills: ${skills.join(', ')}`);
  if (codePlugins.length) lines.push(`Plugins: ${codePlugins.map((i) => i.title).join(', ')}`);
  const conns = preview.items.filter((i) => i.kind === 'connector').map((i) => i.title);
  if (conns.length) lines.push(`Connectors: ${conns.join(', ')} (you add your own keys)`);
  if (preview.accounts.length) lines.push(`The accounts ${preview.from} uses, to connect next`);
  return (
    <div className="rounded-2xl border border-[#F59E0B]/50 bg-[#F59E0B]/6 px-5 py-4">
      <div className="mb-2 flex items-center gap-2 text-[15px] font-semibold text-fg">
        <Sparkles size={16} className="text-[#F59E0B]" /> {preview.from} sent you an invite
      </div>
      <p className="mb-2 text-[13.5px]">It sets me up the way {preview.from} uses me:</p>
      <ul className="space-y-1 text-[13.5px] text-fg/90">
        {lines.map((l, i) => (
          <li key={i} className="flex items-start gap-2">
            <Check size={14} className="mt-[3px] shrink-0 text-ok" /> {l}
          </li>
        ))}
      </ul>
      {codePlugins.length > 0 && (
        <label className="mt-3 flex cursor-pointer items-start gap-2 text-[13px]">
          <input type="checkbox" className="mt-[3px] size-4 shrink-0" checked={plugOn} onChange={(e) => setPlugOn(e.target.checked)} />
          <span>
            Turn on the plugin{codePlugins.length === 1 ? '' : 's'} now. {codePlugins.length === 1 ? 'It runs' : 'They run'} code on this computer, in my sandbox:{' '}
            {codePlugins.flatMap((p) => p.tools.map((t) => t.description)).slice(0, 3).join(' · ') || 'no tools'}
          </span>
        </label>
      )}
      <Button
        className="mt-4"
        variant="primary"
        disabled={busy}
        icon={busy ? <LoaderCircle size={14} className="animate-spin" /> : <Check size={14} />}
        onClick={() => {
          setBusy(true);
          void onApply(codePlugins.length > 0 && plugOn).finally(() => setBusy(false));
        }}
      >
        Set me up
      </Button>
    </div>
  );
}

function Welcome() {
  const [found, setFound] = useState<InvitePreview | null | undefined>(undefined);
  const [opened, setOpened] = useState<{ text: string; preview: InvitePreview } | null>(null);
  const [result, setResult] = useState<InviteResult | null>(null);
  const input = useRef<HTMLInputElement>(null);

  useEffect(() => {
    api<{ preview: InvitePreview | null }>('/api/invite/found')
      .then((r) => setFound(r.preview))
      .catch(() => setFound(null));
  }, []);

  const pick = async (file: File | undefined) => {
    if (!file) return;
    try {
      const text = await file.text();
      setOpened({ text, preview: (await post<{ preview: InvitePreview }>('/api/invite/preview', { text })).preview });
    } catch (e) {
      localNotice('warning', 'Can’t open that file', errText(e));
    } finally {
      if (input.current) input.current.value = '';
    }
  };

  const apply = async (enablePlugins: boolean) => {
    try {
      // A found invite is applied only if it's still the one shown here.
      const r = await post<InviteResult>(
        '/api/invite/apply',
        opened ? { text: opened.text, enablePlugins } : { found: true, expect: found ? { file: found.file, createdAt: found.createdAt } : null, enablePlugins },
      );
      await refresh();
      setResult(r);
    } catch (e) {
      localNotice('warning', 'The invite didn’t work', errText(e));
    }
  };

  const preview = opened?.preview ?? found;
  return (
    <>
      <p>I run on this computer, around the clock. I keep an eye on your email, calendars and accounts, handle documents, and do things on the web for you.</p>
      <p>Anything that sends, signs, spends or deletes waits for your OK first.</p>
      {result ? (
        <div className="space-y-2 rounded-2xl border border-line px-5 py-4">
          <Done>All set from the invite.</Done>
          <ul className="space-y-0.5 pl-6 text-[13.5px]">
            {result.done.map((d) => (
              <li key={d}>{d}</li>
            ))}
          </ul>
          {result.warnings.map((w) => (
            <p key={w} className="flex items-start gap-2 text-[13px] text-warn">
              <CircleAlert size={14} className="mt-[3px] shrink-0" /> {w}
            </p>
          ))}
          <p className="text-[13.5px]">A couple of quick things left. Press Next.</p>
        </div>
      ) : found === undefined ? (
        <p className="flex items-center gap-2">
          <LoaderCircle size={14} className="animate-spin" /> Looking for an invite…
        </p>
      ) : preview ? (
        <InviteCard preview={preview} onApply={apply} />
      ) : (
        <>
          <p>Setup takes a few minutes, and you can skip anything.</p>
          <div className="flex flex-wrap items-center gap-2 rounded-2xl border border-dashed border-line px-4 py-3">
            <span className="flex-1 text-[13.5px]">Did your partner send you an invite file?</span>
            <input ref={input} type="file" accept=".clara,application/json" className="hidden" onChange={(e) => void pick(e.target.files?.[0])} />
            <Button size="sm" icon={<FileUp size={13} />} onClick={() => input.current?.click()}>
              Open it
            </Button>
          </div>
        </>
      )}
    </>
  );
}

// ─── Brain ──────────────────────────────────────────────────────────────────

/** A failed key check that means the service said the key is wrong (not offline, busy or rate-limited). */
const turnedDown = (t: CredentialTest) => t.rejected === true;

const keyFor = (k: string) => (/^sk-ant-/.test(k) ? 'ANTHROPIC_API_KEY' : /^AIza/.test(k) ? 'GEMINI_API_KEY' : /^sk-/.test(k) ? 'OPENAI_API_KEY' : null);

function Brain() {
  const credentials = useDot((s) => s.credentials);
  const providers = useDot((s) => s.providers);
  const ready = providers.filter((p) => p.configured);
  const [value, setValue] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [more, setMore] = useState(false);

  const save = async () => {
    const v = value.trim();
    const key = keyFor(v);
    if (!key) return setErr('That doesn’t look like an Anthropic (sk-ant-…), OpenAI (sk-…) or Gemini (AIza…) key.');
    setBusy(true);
    setErr(null);
    try {
      const r = await api<CredentialSaveResult>(`/api/credentials/${key}`, { method: 'PUT', body: { value: v } });
      if (r.test && !r.test.ok && turnedDown(r.test)) {
        // Not kept: setup would look done with a key that doesn't work. (One that couldn't be checked, offline, is.)
        const d = await api<CredentialSaveResult>(`/api/credentials/${key}`, { method: 'DELETE' });
        store.setCredential(d.credential);
        store.setProviders(d.providers);
        setErr(`That key didn’t work: ${r.test.message}`);
        return;
      }
      store.setCredential(r.credential);
      store.setProviders(r.providers);
      if (r.test && !r.test.ok) setErr(r.test.message);
      else setValue('');
    } catch (e) {
      setErr(errText(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      {ready.length > 0 ? (
        <Done>
          I have a model to think with: {ready.map((p) => p.label).join(', ')}. Nothing to do here.
        </Done>
      ) : (
        <>
          <p>I think with an AI model. Paste an API key and I’ll work out which kind it is.</p>
          <div className="flex gap-2">
            <Input
              autoFocus
              type="password"
              autoComplete="off"
              aria-label="AI API key"
              value={value}
              placeholder="Paste your key: sk-ant-…"
              onChange={(e) => setValue(e.target.value)}
              onKeyDown={(e) => e.key === 'Enter' && void save()}
            />
            <Button variant="primary" disabled={busy || !value.trim()} icon={busy ? <LoaderCircle size={14} className="animate-spin" /> : undefined} onClick={() => void save()}>
              Save
            </Button>
          </div>
          <p className="text-[13px]">
            No key yet? Get one from{' '}
            <a className="underline" href="https://console.anthropic.com/settings/keys" target="_blank" rel="noreferrer">
              Anthropic (best results)
            </a>
            : sign up, add a payment method, then <b>Create Key</b>. Or ask your partner to send you an invite with one in it.
          </p>
        </>
      )}
      {err && <p className="text-[13px] text-danger">{err}</p>}
      <button type="button" className="text-[13px] underline" onClick={() => setMore(!more)}>
        {more ? 'Hide other options' : 'Other options: free models on this computer, or each key separately'}
      </button>
      {more && (
        <>
          <OllamaCard localRows={(local) => local.map((c) => <CredentialRow key={c.key} c={c} />)} />
          <Box>
            {credentials
              .filter((c) => c.group === 'llm' && !c.key.startsWith('LOCAL_'))
              .map((c) => (
                <CredentialRow key={c.key} c={c} />
              ))}
          </Box>
        </>
      )}
    </>
  );
}

// ─── Phone ──────────────────────────────────────────────────────────────────

function Phone() {
  const token = useDot((s) => s.credentials.find((c) => c.key === 'TELEGRAM_BOT_TOKEN'));
  const chat = useDot((s) => s.credentials.find((c) => c.key === 'TELEGRAM_ALLOWED_CHAT_ID'));
  const telegram = useDot((s) => s.telegram);
  const [value, setValue] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [link, setLink] = useState<{ bot: string; code: string; url: string } | null>(null);
  const [linked, setLinked] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);

  /** Forget a token Telegram turned down, so the box to paste another comes back. */
  const dropToken = async (why: string) => {
    try {
      const d = await api<CredentialSaveResult>('/api/credentials/TELEGRAM_BOT_TOKEN', { method: 'DELETE' });
      store.setCredential(d.credential);
    } catch {
      // Still shown as saved: Settings can replace it.
    }
    setLink(null);
    setErr(why);
  };

  const saveToken = async () => {
    setBusy(true);
    setErr(null);
    try {
      const r = await api<CredentialSaveResult>('/api/credentials/TELEGRAM_BOT_TOKEN', { method: 'PUT', body: { value: value.trim() } });
      setValue('');
      if (r.test && !r.test.ok && turnedDown(r.test)) return await dropToken(`Telegram didn’t accept that token (${r.test.message}). Copy it again from @BotFather.`);
      store.setCredential(r.credential);
      if (r.test && !r.test.ok) setErr(r.test.message);
    } catch (e) {
      setErr(errText(e));
    } finally {
      setBusy(false);
    }
  };

  // With a token and no chat yet: get a code, then watch for it.
  useEffect(() => {
    if (!token?.set || chat?.set || link) return;
    let gone = false;
    post<{ bot: string; code: string; url: string }>('/api/telegram/link')
      .then((l) => {
        if (gone) return;
        setErr(null);
        setLink(l);
      })
      .catch((e) => {
        if (gone) return;
        const why = errText(e);
        if (/accept that bot token/i.test(why)) void dropToken(`${why} Copy it again from @BotFather.`);
        else setErr(why);
      });
    return () => {
      gone = true;
    };
  }, [token?.set, chat?.set, link, attempt]);
  useEffect(() => {
    if (!link || chat?.set) return;
    let stop = false;
    let wait = 2500;
    const tick = async () => {
      if (stop) return;
      try {
        const r = await post<{ linked: boolean; name: string | null }>('/api/telegram/link/check');
        if (stop) return;
        setErr(null);
        wait = 2500;
        if (r.linked) {
          setLinked(r.name ?? 'you');
          await refresh();
          return;
        }
      } catch (e) {
        if (stop) return;
        const why = errText(e);
        // The code ran out: a new one is fetched. Anything else (a network blip, Telegram slow): keep checking, slower.
        if (/ran out/.test(why)) return setLink(null);
        setErr(`${why} Still checking…`);
        wait = Math.min(wait * 2, 20_000);
      }
      setTimeout(() => void tick(), wait);
    };
    void tick();
    return () => {
      stop = true;
    };
  }, [link, chat?.set]);

  if (chat?.set && token?.set)
    return (
      <>
        <Done>
          Linked{linked ? ` to ${linked}` : ''}{telegram.botUsername ? ` through @${telegram.botUsername}` : ''}. Message me any time; I only answer your chat.
        </Done>
        <p>
          Want my picture on the bot? In @BotFather send <span className="font-mono">/setuserpic</span> and send{' '}
          <a className="underline" href="/clara-512.png" target="_blank" rel="noreferrer">
            this image
          </a>
          .
        </p>
      </>
    );

  return (
    <>
      <p>Optional, about 2 minutes: talk to me and approve things from your phone, with Telegram.</p>
      <Num n={1}>
        <p>
          In Telegram, open{' '}
          <a className="font-medium text-fg underline" href="https://t.me/BotFather" target="_blank" rel="noreferrer">
            @BotFather
          </a>{' '}
          and send <span className="font-mono text-fg">/newbot</span>. Give it a name (like Clara) and a username ending in “bot”. It sends back a token.
        </p>
      </Num>
      <Num n={2}>
        {token?.set ? (
          <Done>Bot token saved.</Done>
        ) : (
          <>
            <p>Paste the token here:</p>
            <div className="flex gap-2">
              <Input type="password" autoComplete="off" aria-label="Telegram bot token" value={value} placeholder="123456789:AA…" onChange={(e) => setValue(e.target.value)} onKeyDown={(e) => e.key === 'Enter' && value.trim() && void saveToken()} />
              <Button variant="primary" disabled={busy || !value.trim()} onClick={() => void saveToken()}>
                Save
              </Button>
            </div>
          </>
        )}
      </Num>
      <Num n={3}>
        {link ? (
          <>
            <p>
              Send this code to <b>@{link.bot}</b> from your phone:
            </p>
            <div className="flex flex-wrap items-center gap-3">
              <span className="rounded-xl border border-line px-4 py-2 font-mono text-[26px] font-semibold tracking-[0.2em] text-fg">{link.code}</span>
              <a href={link.url} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1 text-[13px] underline">
                <Send size={13} /> or open @{link.bot} on this computer
              </a>
            </div>
            <p className="flex items-center gap-2 text-[13px]">
              <LoaderCircle size={13} className="animate-spin" /> Waiting for it…
            </p>
          </>
        ) : token?.set && err ? (
          <Button size="sm" onClick={() => setAttempt((n) => n + 1)}>
            Try again
          </Button>
        ) : (
          <p>Then you send your bot a code I give you, so it only ever answers you.</p>
        )}
      </Num>
      {err && <p className="text-[13px] text-danger">{err}</p>}
    </>
  );
}

// ─── Accounts ───────────────────────────────────────────────────────────────

const providerFor = (type: string, email: string | null): ProviderId => {
  if (/^(gmail|gcal|gdrive)$/.test(type)) return 'google';
  if (/^outlook/.test(type)) return 'microsoft';
  if (type === 'caldav') return 'caldav';
  if (type === 'canvas') return 'canvas';
  if (type === 'ebay') return 'ebay';
  if (type === 'unifi') return 'unifi';
  const d = (email ?? '').split('@')[1] ?? '';
  if (/icloud|me\.com|mac\.com/.test(d)) return 'icloud';
  if (/yahoo/.test(d)) return 'yahoo';
  if (/fastmail/.test(d)) return 'fastmail';
  return 'email';
};

const serviceFor = (type: string): Service => (/^(gcal|outlookcal|caldav)$/.test(type) ? 'calendar' : type === 'gdrive' ? 'drive' : 'mail');

interface Suggestion {
  provider: ProviderId;
  email: string | null;
  profile: string | null;
  types: string[];
}

/** Gmail and Google Calendar for the same address in the same profile are one sign-in, so one row and one button. */
function groupSuggestions(list: InviteSuggestions['accounts']): Suggestion[] {
  const out: Suggestion[] = [];
  for (const a of list) {
    const provider = providerFor(a.type, a.email);
    const same = out.find((s) => s.provider === provider && (s.email ?? '').toLowerCase() === (a.email ?? '').toLowerCase() && s.profile === a.profile);
    if (same && provider !== 'email' && provider !== 'caldav' && provider !== 'canvas' && provider !== 'ebay') same.types.push(a.type);
    else out.push({ provider, email: a.email, profile: a.profile, types: [a.type] });
  }
  return out;
}

function Accounts() {
  const accounts = useDot((s) => s.workspace.accounts);
  const servers = useDot((s) => s.workspace.mcpServers);
  const profiles = useDot((s) => s.profiles);
  const [sugg, setSugg] = useState<InviteSuggestions | null>(null);
  const [catalog, setCatalog] = useState<McpCatalogEntry[]>([]);
  const [connect, setConnect] = useState<{ id: ProviderId; start?: ConnectStart } | null>(null);
  const [install, setInstall] = useState<McpCatalogEntry | null>(null);

  useEffect(() => {
    api<InviteSuggestions>('/api/invite/suggestions').then(setSugg).catch(() => setSugg(null));
    api<{ catalog: McpCatalogEntry[] }>('/api/mcp/catalog')
      .then((r) => setCatalog(r.catalog))
      .catch(() => setCatalog([]));
  }, [accounts.length, servers.length]);

  const suggested = groupSuggestions(sugg?.accounts ?? []);
  const connectSuggestion = (s: Suggestion) =>
    setConnect({
      id: s.provider,
      start: {
        email: s.email,
        profileId: profiles.find((p) => p.name.toLowerCase() === (s.profile ?? '').toLowerCase())?.id ?? null,
        services: s.types.map(serviceFor),
      },
    });
  const suggestedTools = (sugg?.catalog ?? []).map((id) => catalog.find((c) => c.id === id)).filter((c): c is McpCatalogEntry => !!c);
  const vapi = catalog.find((c) => c.id === 'vapi');
  const tools = suggestedTools.length ? suggestedTools : vapi && !servers.some((s) => s.catalog === 'vapi') ? [vapi] : [];
  const business = profiles.find((p) => /business|work|company/i.test(p.name));

  const addBusiness = async () => {
    try {
      await post('/api/profiles', { name: 'Business', description: 'Our company: customers, the shared inbox, the receptionist and business tools.' });
    } catch (e) {
      localNotice('warning', 'Couldn’t add the profile', errText(e));
    }
  };

  return (
    <>
      <p>Connect your email and calendar so I can keep an eye on them. I only read until you approve something that sends, books or changes things.</p>

      {suggested.length > 0 && (
        <div>
          <p className="mb-2 font-medium text-fg">{sugg?.from ?? 'Your partner'} uses these. Connect the ones you use too:</p>
          <Box>
            {suggested.map((s, i) => (
              <div key={i} className="flex items-center gap-3 border-b border-line px-4 py-2.5 last:border-b-0">
                <ProviderMark id={s.provider} size={28} />
                <div className="min-w-0 flex-1 text-[13.5px]">
                  <div className="text-fg">
                    {s.types.map(accountTypeLabel).join(' + ')}
                    {s.email ? ` · ${s.email}` : ''}
                  </div>
                  {s.profile && <div className="text-[12px]">{s.profile} profile</div>}
                </div>
                <Button size="sm" onClick={() => connectSuggestion(s)}>
                  Connect
                </Button>
              </div>
            ))}
          </Box>
        </div>
      )}

      {accounts.length > 0 && (
        <div className="space-y-1">
          {accounts.map((a) => (
            <Done key={a.id}>
              {accountTypeLabel(a.type)}
              {a.email ? ` · ${a.email}` : ''}
            </Done>
          ))}
        </div>
      )}

      <div className="flex flex-wrap gap-2">
        {(['google', 'microsoft', 'icloud', 'email'] as ProviderId[]).map((id) => (
          <Button key={id} icon={<ProviderMark id={id} size={18} />} onClick={() => setConnect({ id })}>
            {id === 'google' ? 'Google' : id === 'microsoft' ? 'Outlook / Microsoft 365' : id === 'icloud' ? 'iCloud' : 'Other email'}
          </Button>
        ))}
      </div>

      {tools.length > 0 && (
        <div>
          <p className="mb-2 font-medium text-fg">Business tools</p>
          <Box>
            {tools.map((t) => (
              <div key={t.id} className="flex items-center gap-3 px-4 py-2.5">
                <div className="min-w-0 flex-1 text-[13.5px]">
                  <div className="text-fg">{t.name}</div>
                  <div className="text-[12px]">{t.id === 'vapi' ? 'The AI receptionist: calls, assistants and numbers. Ask your partner to add you to the Vapi organization, then make your own API key there.' : t.tagline}</div>
                </div>
                <Button size="sm" icon={<Plus size={13} />} onClick={() => setInstall(t)}>
                  Add
                </Button>
              </div>
            ))}
          </Box>
        </div>
      )}

      <p className="text-[13px]">
        Profiles keep things apart: {profiles.map((p) => p.name).join(', ')}.{' '}
        {!business && (
          <button type="button" className="underline" onClick={() => void addBusiness()}>
            Add a Business profile
          </button>
        )}
      </p>

      <ConnectModal provider={connect?.id ?? null} start={connect?.start} onClose={() => setConnect(null)} />
      {install && <InstallModal entry={install} onClose={() => setInstall(null)} />}
    </>
  );
}

// ─── All set ────────────────────────────────────────────────────────────────

function AllSet({ go }: { go: (id: StepId) => void }) {
  const providers = useDot((s) => s.providers);
  const chat = useDot((s) => s.credentials.find((c) => c.key === 'TELEGRAM_ALLOWED_CHAT_ID')?.set);
  const telegram = useDot((s) => s.telegram);
  const accounts = useDot((s) => s.workspace.accounts);
  const updates = useUpdates().u;
  const [reports, setReports] = useState<ReportsStatus | null>(null);
  const [fileLeft, setFileLeft] = useState(false);

  useEffect(() => {
    api<ReportsStatus>('/api/reports').then(setReports).catch(() => setReports(null));
    api<InviteSuggestions>('/api/invite/suggestions')
      .then((s) => setFileLeft(s.fileLeft))
      .catch(() => setFileLeft(false));
  }, []);

  const brain = providers.filter((p) => p.configured).map((p) => p.label);
  const row = (ok: boolean, text: ReactNode, fix?: ReactNode) => (
    <li className="flex items-start gap-2">
      {ok ? <Check size={15} className="mt-[3px] shrink-0 text-ok" /> : <span className="mt-[9px] h-1.5 w-1.5 shrink-0 rounded-full bg-muted" />}
      <span className={ok ? 'text-fg' : undefined}>
        {text} {fix}
      </span>
    </li>
  );

  return (
    <>
      <ul className="space-y-1.5">
        {row(
          brain.length > 0,
          brain.length ? `Thinking with ${brain.join(', ')}` : 'No AI model yet: I can’t do anything without one.',
          !brain.length && (
            <button type="button" className="underline" onClick={() => go('brain')}>
              Add a key
            </button>
          ),
        )}
        {row(!!chat, chat ? `Telegram${telegram.botUsername ? ` (@${telegram.botUsername})` : ''}` : 'Telegram: not now (Settings → API keys & services)')}
        {row(accounts.length > 0, accounts.length ? `${accounts.length} account${accounts.length === 1 ? '' : 's'} connected` : 'No accounts yet (Connections, any time)')}
        {updates?.available && row(updates.auto, updates.auto ? 'Keeps herself up to date from GitHub' : 'Automatic updates are off')}
        {row(!!reports?.enabled, reports?.enabled ? `Sends error reports to ${reports.repo}` : 'Error reports: off (Settings → Error reports)')}
      </ul>
      {fileLeft && (
        <div className="flex flex-wrap items-center gap-3 rounded-xl bg-warn/10 px-4 py-3 text-[13px] text-warn">
          <span className="flex-1">The invite file is still on this computer, and it has keys in it. You don’t need it any more.</span>
          <Button
            size="sm"
            icon={<Trash2 size={13} />}
            onClick={() =>
              void post<{ ok: boolean }>('/api/invite/delete-file')
                .then((r) => (r.ok ? setFileLeft(false) : localNotice('warning', 'It wasn’t there any more', null)))
                .catch((e) => localNotice('warning', 'Couldn’t delete it', errText(e)))
            }
          >
            Delete it
          </Button>
        </div>
      )}
      <p>Talk to me in the chat here or on Telegram. Try: “What’s on my calendar this week?” or “Watch this page and tell me when the price drops.”</p>
    </>
  );
}

// ─── Steps ──────────────────────────────────────────────────────────────────

type StepId = 'welcome' | 'brain' | 'phone' | 'accounts' | 'done';
const STEPS: { id: StepId; title: string }[] = [
  { id: 'welcome', title: 'Hi, I’m Clara' },
  { id: 'brain', title: 'My brain' },
  { id: 'phone', title: 'Your phone' },
  { id: 'accounts', title: 'Your accounts' },
  { id: 'done', title: 'All set' },
];

export function Setup() {
  const [step, setStep] = useState(0);
  const [busy, setBusy] = useState(false);
  const thinking = useDot((s) => s.providers.some((p) => p.configured));
  const last = step === STEPS.length - 1;
  const s = STEPS[step]!;

  // A step with nothing to do (a model is already set up) is passed over.
  const move = (dir: 1 | -1) => {
    let i = step + dir;
    while (STEPS[i]?.id === 'brain' && thinking && i > 0 && i < STEPS.length - 1) i += dir;
    setStep(Math.max(0, Math.min(STEPS.length - 1, i)));
  };
  const go = (id: StepId) => setStep(STEPS.findIndex((x) => x.id === id));

  const finish = async () => {
    setBusy(true);
    try {
      await post('/api/setup/done');
      store.setSetupDone(true);
    } catch (e) {
      localNotice('warning', 'Couldn’t finish setup', e instanceof Error ? e.message : null);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="fixed inset-0 z-40 overflow-y-auto bg-canvas">
      <div className="mx-auto flex min-h-full max-w-[640px] flex-col px-6 py-10">
        <div className="mb-6 flex items-center gap-4">
          <Orb state={step === 0 ? 'waiting' : last ? 'idle' : 'working'} size={step === 0 ? 30 : 18} />
          <div>
            <div className="text-[12px] tracking-wide text-muted uppercase">
              Setup · {step + 1} of {STEPS.length}
            </div>
            <h1 className="text-[24px] font-semibold tracking-[-0.01em]">{s.title}</h1>
          </div>
        </div>
        <AnimatePresence mode="wait" initial={false}>
          <motion.div
            key={step}
            className="flex-1 space-y-4 text-[14.5px] leading-relaxed text-muted [&_b]:text-fg"
            initial={{ opacity: 0, x: 12 }}
            animate={{ opacity: 1, x: 0 }}
            exit={{ opacity: 0, x: -12 }}
            transition={quick}
          >
            {s.id === 'welcome' && <Welcome />}
            {s.id === 'brain' && <Brain />}
            {s.id === 'phone' && <Phone />}
            {s.id === 'accounts' && <Accounts />}
            {s.id === 'done' && <AllSet go={go} />}
          </motion.div>
        </AnimatePresence>
        <div className="mt-8 flex items-center gap-2 border-t border-line pt-5">
          {step > 0 && (
            <Button icon={<ArrowLeft size={14} />} disabled={busy} onClick={() => move(-1)}>
              Back
            </Button>
          )}
          <div className="flex flex-1 justify-center gap-1.5">
            {STEPS.map((x, i) => (
              <span key={x.id} className={`h-1.5 w-1.5 rounded-full ${i === step ? 'bg-fg' : 'bg-line'}`} />
            ))}
          </div>
          {!last && step > 0 && (
            <Button variant="ghost" disabled={busy} onClick={() => move(1)}>
              Skip
            </Button>
          )}
          {last ? (
            <Button variant="primary" icon={<Check size={14} />} disabled={busy} onClick={() => void finish()}>
              Start using Clara
            </Button>
          ) : (
            <Button variant="primary" icon={<ArrowRight size={14} />} disabled={busy} onClick={() => move(1)}>
              Next
            </Button>
          )}
        </div>
        {step === 0 && (
          <button type="button" className="mt-3 self-center text-[12.5px] text-muted underline" disabled={busy} onClick={() => void finish()}>
            Skip setup; I’ll do it in Settings
          </button>
        )}
        <a className="mt-2 inline-flex items-center gap-1 self-center text-[12px] text-muted/80 underline" href="https://github.com/captainrobollc-source/clara#sharing-clara-with-a-partner" target="_blank" rel="noreferrer">
          Help <ExternalLink size={11} />
        </a>
      </div>
    </div>
  );
}
