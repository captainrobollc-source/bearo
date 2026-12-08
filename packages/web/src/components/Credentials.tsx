import { useState, type ReactNode } from 'react';
import { Check, ExternalLink, KeyRound, Loader2, Search, TriangleAlert } from 'lucide-react';
import type { CredentialSaveResult, CredentialStatus, CredentialTest } from '@dot/shared';
import { api, post } from '../lib/api';
import { localNotice, store, useDot } from '../store';
import { OllamaCard } from './Ollama';
import { Button, Chip, Input } from './ui';

const GROUPS: Array<{ id: CredentialStatus['group']; title: string; blurb: ReactNode }> = [
  {
    id: 'llm',
    title: 'Language models',
    blurb: 'Add at least one. Clara uses Anthropic → OpenAI → Gemini → local, falling back down the list. Keys are stored in your OS keychain, never in the database, and never shown to the model.',
  },
  {
    id: 'google',
    title: 'Google sign-in',
    blurb: 'Needed for Gmail, Google Calendar and Drive accounts. After saving, connect each account from Accounts.',
  },
  {
    id: 'microsoft',
    title: 'Microsoft sign-in',
    blurb: 'Needed for Outlook mail and calendar accounts (Outlook.com, Hotmail, Microsoft 365). After saving, connect each account from Accounts.',
  },
  {
    id: 'telegram',
    title: 'Telegram',
    blurb: 'Chat with Clara and approve actions from your phone. The bot answers only your chat ID.',
  },
  {
    id: 'ebay',
    title: 'eBay',
    blurb: 'Lets Clara search eBay listings and prices through eBay’s official API (read-only). Use the Production keyset; Connections → eBay walks you through it.',
  },
];

function TestLine({ test }: { test: CredentialTest }) {
  return (
    <div className={`mt-1.5 flex items-start gap-1.5 text-[12.5px] leading-snug ${test.ok ? 'text-ok' : 'text-warn'}`}>
      {test.ok ? <Check size={13} className="mt-px shrink-0" /> : <TriangleAlert size={13} className="mt-px shrink-0" />}
      <span>{test.message}</span>
    </div>
  );
}

function FindChatId({ onPick }: { onPick: (id: string) => void }) {
  const [busy, setBusy] = useState(false);
  const [chats, setChats] = useState<Array<{ id: string; name: string }> | null>(null);
  const find = async () => {
    setBusy(true);
    try {
      const res = await api<{ chats: Array<{ id: string; name: string }> }>('/api/telegram/recent-chats');
      setChats(res.chats);
    } catch (err) {
      localNotice('warning', 'Couldn’t look up chats', err instanceof Error ? err.message : null);
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="mt-2">
      <Button size="sm" variant="ghost" disabled={busy} icon={busy ? <Loader2 size={13} className="animate-spin" /> : <Search size={13} />} onClick={() => void find()}>
        Find my chat ID
      </Button>
      {chats && (
        <div className="mt-1.5 text-[12.5px] text-muted">
          {chats.length === 0 ? (
            'No messages yet. Send your bot any message in Telegram, then try again.'
          ) : (
            <div className="flex flex-wrap items-center gap-1.5">
              <span>Recent chats:</span>
              {chats.map((c) => (
                <button
                  key={c.id}
                  type="button"
                  className="rounded-full border border-line px-2 py-0.5 font-mono text-[12px] text-fg hover:bg-hover"
                  onClick={() => onPick(c.id)}
                  title={`Use ${c.id}`}
                >
                  {c.id} <span className="font-sans text-muted">{c.name}</span>
                </button>
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

export function CredentialRow({ c }: { c: CredentialStatus }) {
  const [editing, setEditing] = useState(false);
  const [value, setValue] = useState('');
  const [busy, setBusy] = useState<null | 'save' | 'test' | 'remove'>(null);
  const [test, setTest] = useState<CredentialTest | null>(null);
  const telegramToken = useDot((s) => s.credentials.find((x) => x.key === 'TELEGRAM_BOT_TOKEN')?.set ?? false);
  const telegramConnected = useDot((s) => s.telegram.connected);

  const apply = (res: CredentialSaveResult) => {
    store.setCredential(res.credential);
    store.setProviders(res.providers);
    setTest(res.test);
  };

  const save = async (v = value) => {
    if (!v.trim()) return;
    setBusy('save');
    try {
      apply(await api<CredentialSaveResult>(`/api/credentials/${c.key}`, { method: 'PUT', body: { value: v } }));
      setEditing(false);
      setValue('');
    } catch (err) {
      setTest({ ok: false, message: err instanceof Error ? err.message : 'Not saved' });
    } finally {
      setBusy(null);
    }
  };

  const remove = async () => {
    if (!window.confirm(`Remove the ${c.label.toLowerCase()} saved in Clara?`)) return;
    setBusy('remove');
    try {
      apply(await api<CredentialSaveResult>(`/api/credentials/${c.key}`, { method: 'DELETE' }));
    } catch (err) {
      localNotice('warning', 'Not removed', err instanceof Error ? err.message : null);
    } finally {
      setBusy(null);
    }
  };

  const runTest = async () => {
    setBusy('test');
    try {
      setTest((await post<{ test: CredentialTest }>(`/api/credentials/${c.key}/test`)).test);
    } catch (err) {
      setTest({ ok: false, message: err instanceof Error ? err.message : 'Test failed' });
    } finally {
      setBusy(null);
    }
  };

  const showEditor = editing || !c.set;

  return (
    <div className="border-b border-line px-4 py-3.5 last:border-b-0">
      <div className="flex flex-wrap items-start gap-x-6 gap-y-2">
        <div className="min-w-[200px] flex-1">
          <div className="flex items-center gap-2 text-[14px]">
            {c.label}
            {c.set && (
              <Chip tone="ok" className="gap-1">
                <Check size={11} /> {c.source === 'app' ? 'Saved' : 'From .env'}
              </Chip>
            )}
          </div>
          {(c.help || c.helpUrl) && (
            <div className="text-[12.5px] leading-snug text-muted">
              {c.help}
              {c.helpUrl && (
                <>
                  {c.help ? ' ' : ''}
                  <a href={c.helpUrl} target="_blank" rel="noreferrer noopener" className="inline-flex items-center gap-0.5 text-fg/80 underline underline-offset-2 hover:text-fg">
                    {c.group === 'llm' ? 'Get a key' : 'Open'} <ExternalLink size={11} />
                  </a>
                </>
              )}
            </div>
          )}
        </div>

        {!showEditor && (
          <div className="flex items-center gap-1.5">
            <span className="max-w-[220px] truncate font-mono text-[12.5px] text-muted" title={c.secret ? undefined : (c.display ?? undefined)}>
              {c.display}
            </span>
            <Button size="sm" variant="ghost" disabled={!!busy} onClick={() => void runTest()} icon={busy === 'test' ? <Loader2 size={13} className="animate-spin" /> : undefined}>
              Test
            </Button>
            <Button size="sm" onClick={() => { setEditing(true); setTest(null); }} disabled={!!busy}>
              Replace
            </Button>
            {c.source === 'app' && (
              <Button size="sm" variant="danger" disabled={!!busy} onClick={() => void remove()}>
                Remove
              </Button>
            )}
          </div>
        )}
      </div>

      {showEditor && (
        <form
          className="mt-2.5 flex items-center gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            void save();
          }}
        >
          <div className="relative flex-1">
            <KeyRound size={14} className="pointer-events-none absolute top-1/2 left-3 -translate-y-1/2 text-muted" />
            <Input
              aria-label={c.label}
              className="pl-8 font-mono text-[13px]"
              type={c.secret ? 'password' : 'text'}
              autoComplete="off"
              spellCheck={false}
              placeholder={c.placeholder}
              value={value}
              onChange={(e) => setValue(e.target.value)}
            />
          </div>
          <Button size="sm" variant="primary" type="submit" disabled={!value.trim() || !!busy} icon={busy === 'save' ? <Loader2 size={13} className="animate-spin" /> : undefined}>
            {busy === 'save' ? 'Checking…' : 'Save'}
          </Button>
          {c.set && (
            <Button size="sm" variant="ghost" onClick={() => { setEditing(false); setValue(''); setTest(null); }}>
              Cancel
            </Button>
          )}
        </form>
      )}

      {c.key === 'TELEGRAM_ALLOWED_CHAT_ID' && !c.set && telegramToken && !telegramConnected && (
        <FindChatId onPick={(id) => void save(id)} />
      )}
      {test && <TestLine test={test} />}
    </div>
  );
}

export function CredentialsSettings() {
  const credentials = useDot((s) => s.credentials);
  if (!credentials.length) return null;
  return (
    <>
      {GROUPS.map((g) => {
        // The local server's fields live in the Ollama card ("Another local server").
        const rows = credentials.filter((c) => c.group === g.id && !c.key.startsWith('LOCAL_'));
        if (!rows.length) return null;
        return (
          <section key={g.id} className="mb-8">
            <h2 className="mb-1 px-1 text-[15px] font-semibold">{g.title}</h2>
            <p className="mb-2.5 px-1 text-[12.5px] leading-snug text-muted">{g.blurb}</p>
            <div className="rounded-2xl border border-line">
              {rows.map((c) => (
                <CredentialRow key={c.key} c={c} />
              ))}
            </div>
            {g.id === 'llm' && <OllamaCard localRows={(local) => local.map((c) => <CredentialRow key={c.key} c={c} />)} />}
          </section>
        );
      })}
    </>
  );
}
