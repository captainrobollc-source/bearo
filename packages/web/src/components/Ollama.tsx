import { useCallback, useEffect, useState, type ReactNode } from 'react';
import { ChevronDown, Download, ExternalLink, Loader2, Play, RefreshCw, TriangleAlert } from 'lucide-react';
import type { CredentialSaveResult, CredentialStatus, LlmProviderInfo, OllamaModel, OllamaStatus, Settings } from '@dot/shared';
import { api, del, patch, post } from '../lib/api';
import { store, useDot } from '../store';
import { Button, Chip, Collapse, Input, Select } from './ui';

/** Ollama's own size notation: 6.6 GB. */
const gb = (n: number) => (n >= 1e9 ? `${(n / 1e9).toFixed(1)} GB` : `${Math.max(1, Math.round(n / 1e6))} MB`);

/** Good first models when Ollama has none Clara can use. */
const STARTERS = [
  { name: 'qwen3.5:9b', size: '6.6 GB', why: 'Best results' },
  { name: 'qwen3.5:4b', size: '3.3 GB', why: 'Faster, for smaller graphics cards' },
];

function describe(m: OllamaModel): string {
  return [m.name, m.params, m.vision && 'vision', m.cloud ? 'runs on ollama.com' : gb(m.size), m.fits === false && 'too big for your graphics card'].filter(Boolean).join(' · ');
}

/**
 * The model in use is (or will be) partly on the processor: say so, and offer the suggested one when it fits.
 */
function FitWarning({ st, model, onSwitch, busy }: { st: OllamaStatus; model: string; onSwitch: (m: string) => void; busy: boolean }) {
  const loaded = st.loaded.find((l) => l.name === model || l.name === `${model}:latest`);
  const info = st.models.find((m) => m.name === model);
  const spills = loaded ? loaded.gpuShare < 0.97 : info?.fits === false;
  if (!spills) return null;
  const alt = st.suggested && st.suggested !== model && st.models.find((m) => m.name === st.suggested)?.fits ? st.suggested : null;
  const card = st.vram ? `your ${Math.round(st.vram / 1024 ** 3)} GB graphics card` : 'your graphics card';
  return (
    <div className="mt-2 flex flex-wrap items-center gap-2 rounded-xl bg-warn/8 px-3 py-2 text-[12.5px] leading-snug text-warn">
      <TriangleAlert size={13} className="shrink-0" />
      <span className="min-w-0 flex-1">
        {model} is too big for {card}
        {loaded ? `: ${Math.round(loaded.gpuShare * 100)}% of it runs there and the rest on the processor` : ''}, which makes it several times slower.
        {alt ? ` ${alt} fits entirely.` : ' A smaller model would fit.'}
      </span>
      {alt && (
        <Button size="sm" variant="secondary" disabled={busy} onClick={() => onSwitch(alt)}>
          Use {alt}
        </Button>
      )}
    </div>
  );
}

async function saveSettings(partial: Partial<Settings>) {
  const res = await patch<{ settings: Settings }>('/api/settings', partial);
  store.setSettings(res.settings);
}

function Line({ tone = 'muted', children }: { tone?: 'muted' | 'warn'; children: ReactNode }) {
  return (
    <div className={`mt-1.5 flex items-start gap-1.5 text-[12.5px] leading-snug ${tone === 'warn' ? 'text-warn' : 'text-muted'}`}>
      {tone === 'warn' && <TriangleAlert size={13} className="mt-px shrink-0" />}
      <span>{children}</span>
    </div>
  );
}

/** Download a model: the starter picks, or any name from ollama.com/library. */
function DownloadModels({ busy, onPull, starters }: { busy: boolean; onPull: (name: string) => void; starters: boolean }) {
  const [name, setName] = useState('');
  return (
    <div className="mt-2.5 space-y-2">
      {starters && (
        <div className="flex flex-wrap gap-2">
          {STARTERS.map((s) => (
            <Button key={s.name} size="sm" variant="secondary" disabled={busy} icon={<Download size={13} />} onClick={() => onPull(s.name)} title={s.why}>
              {s.name} <span className="font-normal text-muted">· {s.size}</span>
            </Button>
          ))}
        </div>
      )}
      <form
        className="flex items-center gap-2"
        onSubmit={(e) => {
          e.preventDefault();
          if (name.trim()) onPull(name.trim());
        }}
      >
        <Input
          aria-label="Model to download"
          className="flex-1 font-mono text-[13px]"
          placeholder={starters ? 'or any model from ollama.com/library' : 'Model name from ollama.com/library, e.g. qwen3.5:9b'}
          spellCheck={false}
          autoComplete="off"
          value={name}
          onChange={(e) => setName(e.target.value)}
        />
        <Button size="sm" type="submit" disabled={busy || !name.trim()} icon={<Download size={13} />}>
          Download
        </Button>
        <a
          href="https://ollama.com/library"
          target="_blank"
          rel="noreferrer noopener"
          className="inline-flex shrink-0 items-center gap-0.5 text-[12.5px] text-fg/80 underline underline-offset-2 hover:text-fg"
        >
          Browse <ExternalLink size={11} />
        </a>
      </form>
    </div>
  );
}

/**
 * Ollama, set up from here: download it, start it, get a model, connect it, and make it the main model. Other
 * local servers (LM Studio, vLLM…) keep the plain address and model fields, under "Another local server".
 */
export function OllamaCard({ localRows }: { localRows: (rows: CredentialStatus[]) => ReactNode }) {
  const [st, setSt] = useState<OllamaStatus | null>(null);
  const [busy, setBusy] = useState<null | 'check' | 'start' | 'connect' | 'pull' | 'model' | 'main' | 'disconnect'>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [pick, setPick] = useState('');
  const [more, setMore] = useState(false);
  const [other, setOther] = useState(false);
  const credentials = useDot((s) => s.credentials);
  const providers = useDot((s) => s.providers);
  const llmProvider = useDot((s) => s.settings?.llmProvider ?? 'auto');
  const local = credentials.filter((c) => c.key.startsWith('LOCAL_'));

  const load = useCallback(async () => {
    try {
      setSt((await api<{ ollama: OllamaStatus }>('/api/ollama')).ollama);
    } catch (e) {
      setProblem(e instanceof Error ? e.message : 'Couldn’t check for Ollama');
    }
  }, []);

  // Check again whenever the local server's settings change (saved here or in "Another local server").
  const localKey = local.map((c) => `${c.key}=${c.display ?? ''}`).join('|');
  useEffect(() => {
    void load();
  }, [load, localKey]);

  // While a model downloads, follow its progress; then the list has it.
  const pulling = !!st?.pull && !st.pull.done;
  useEffect(() => {
    if (!pulling) return;
    const t = setInterval(() => void load(), 1000);
    return () => clearInterval(t);
  }, [pulling, load]);

  const run = async (what: NonNullable<typeof busy>, fn: () => Promise<void>) => {
    setBusy(what);
    setProblem(null);
    try {
      await fn();
    } catch (e) {
      setProblem(e instanceof Error ? e.message : 'That didn’t work');
    } finally {
      setBusy(null);
    }
  };

  const start = () => run('start', async () => setSt((await post<{ ollama: OllamaStatus }>('/api/ollama/start')).ollama));
  const pull = (model: string) =>
    run('pull', async () => {
      setSt((await post<{ ollama: OllamaStatus }>('/api/ollama/pull', { model })).ollama);
      setMore(false);
    });
  const connect = (model: string) =>
    run('connect', async () => {
      const r = await post<{ ollama: OllamaStatus; providers: LlmProviderInfo[] }>('/api/ollama/connect', { model });
      setSt(r.ollama);
      store.setProviders(r.providers);
    });
  const changeModel = (model: string) =>
    run('model', async () => {
      const r = await api<CredentialSaveResult>('/api/credentials/LOCAL_LLM_MODEL', { method: 'PUT', body: { value: model } });
      store.setCredential(r.credential);
      store.setProviders(r.providers);
      if (r.test && !r.test.ok) setProblem(r.test.message);
      await load();
    });
  const makeMain = () => run('main', () => saveSettings({ llmProvider: 'local', llmModel: '', fastModel: '' }));
  const disconnect = () => {
    if (!window.confirm('Stop using Ollama in Clara? Ollama and its models stay on this computer.')) return;
    void run('disconnect', async () => {
      for (const key of ['LOCAL_LLM_MODEL', 'LOCAL_LLM_BASE_URL']) {
        if (credentials.find((c) => c.key === key)?.source !== 'app') continue;
        const r = await del<CredentialSaveResult>(`/api/credentials/${key}`);
        store.setCredential(r.credential);
        store.setProviders(r.providers);
      }
      if (llmProvider === 'local') await saveSettings({ llmProvider: 'auto', llmModel: '', fastModel: '' });
      await load();
    });
  };

  const usable = (st?.models ?? []).filter((m) => m.tools && !m.embeddingOnly);
  const choice = pick && usable.some((m) => m.name === pick) ? pick : (st?.suggested ?? usable[0]?.name ?? '');
  const isMain = llmProvider === 'local' || (llmProvider === 'auto' && providers.find((p) => p.configured)?.id === 'local');
  const fromEnv = local.some((c) => c.source === 'env');

  let chip: ReactNode = null;
  let body: ReactNode;
  if (!st) {
    body = (
      <Line>
        <Loader2 size={12} className="mr-1 inline animate-spin" />
        Looking for Ollama…
      </Line>
    );
  } else if (!st.running && !st.local) {
    chip = <Chip tone="warn">Not answering</Chip>;
    body = <Line tone="warn">Ollama at {st.url} isn’t answering. Start it on that computer, then check again.</Line>;
  } else if (!st.installed) {
    chip = <Chip>Not installed</Chip>;
    body = (
      <div className="mt-2.5 flex flex-wrap items-center gap-2">
        <Button size="sm" variant="primary" icon={<ExternalLink size={13} />} onClick={() => window.open('https://ollama.com/download', '_blank', 'noopener,noreferrer')}>
          Download Ollama
        </Button>
        <span className="text-[12.5px] text-muted">Install it, then come back here.</span>
      </div>
    );
  } else if (!st.running) {
    chip = <Chip tone="warn">Not running</Chip>;
    body = (
      <div className="mt-2.5 flex flex-wrap items-center gap-2">
        <Button size="sm" variant="primary" disabled={!!busy} icon={busy === 'start' ? <Loader2 size={13} className="animate-spin" /> : <Play size={13} />} onClick={() => void start()}>
          {busy === 'start' ? 'Starting…' : 'Start Ollama'}
        </Button>
        <span className="text-[12.5px] text-muted">{st.connected ? 'Clara is set to use it, but it isn’t running.' : 'It’s installed on this computer.'}</span>
      </div>
    );
  } else {
    chip = st.connected ? <Chip tone="ok">Connected</Chip> : <Chip tone="info">Running</Chip>;
    const select = (value: string, onChange: (v: string) => void, label: string) => (
      <Select aria-label={label} className="min-w-0 flex-1" value={value} disabled={!!busy} onChange={(e) => onChange(e.target.value)}>
        {value && !usable.some((m) => m.name === value) && <option value={value}>{value} (not in Ollama)</option>}
        {usable.map((m) => (
          <option key={m.name} value={m.name}>
            {describe(m)}
            {m.name === st.suggested ? ' (suggested)' : ''}
          </option>
        ))}
      </Select>
    );
    body = (
      <>
        {!usable.length ? (
          <>
            <Line>Ollama is running but has no model Clara can use yet (one that can use tools). Download one:</Line>
            {!pulling && <DownloadModels busy={!!busy} onPull={(n) => void pull(n)} starters />}
          </>
        ) : st.connected ? (
          <>
            <div className="mt-2.5 flex flex-wrap items-center gap-2">
              {select(st.model ?? '', (v) => void changeModel(v), 'Ollama model')}
              {isMain ? (
                <Chip tone="ok">Main model</Chip>
              ) : (
                <Button size="sm" variant="primary" disabled={!!busy} onClick={() => void makeMain()} title="Use Ollama for chat and tasks instead of the cloud models">
                  Use for chat
                </Button>
              )}
              {!fromEnv && (
                <Button size="sm" variant="danger" disabled={!!busy} onClick={disconnect}>
                  Disconnect
                </Button>
              )}
            </div>
            {st.model && <FitWarning st={st} model={st.model} busy={!!busy} onSwitch={(m) => void changeModel(m)} />}
            <Line>
              {isMain
                ? 'Clara chats and works with this model. Local models are private and free, but weaker than cloud ones at long, many-step tasks like filling in websites.'
                : 'A backup when the cloud models fail. “Use for chat” makes it the main model (change it back under Models).'}
            </Line>
          </>
        ) : (
          <>
            <div className="mt-2.5 flex flex-wrap items-center gap-2">
              {select(choice, setPick, 'Ollama model to use')}
              <Button
                size="sm"
                variant="primary"
                disabled={!!busy || !choice}
                icon={busy === 'connect' ? <Loader2 size={13} className="animate-spin" /> : undefined}
                onClick={() => void connect(choice)}
              >
                Connect
              </Button>
            </div>
            <Line>
              {usable.length} of Ollama’s {st.models.length} models can use tools, which Clara needs.
              {st.otherServer ? ' Connecting replaces the other local server Clara is set to.' : ''}
            </Line>
          </>
        )}
        {!!usable.length && !pulling && (
          <>
            <button type="button" className="mt-2 inline-flex items-center gap-1 text-[12.5px] text-muted hover:text-fg" onClick={() => setMore((v) => !v)}>
              <ChevronDown size={13} className={`transition-transform ${more ? 'rotate-180' : ''}`} /> Download another model
            </button>
            <Collapse open={more}>
              <DownloadModels busy={!!busy} onPull={(n) => void pull(n)} starters={false} />
            </Collapse>
          </>
        )}
      </>
    );
  }

  const p = st?.pull;
  return (
    <div className="mt-3 rounded-2xl border border-line">
      <div className="px-4 py-3.5">
        <div className="flex flex-wrap items-start gap-x-6 gap-y-1">
          <div className="min-w-[200px] flex-1">
            <div className="flex items-center gap-2 text-[14px]">
              Ollama {chip}
              {st?.version && <span className="font-mono text-[11.5px] text-muted">v{st.version}</span>}
            </div>
            <div className="text-[12.5px] leading-snug text-muted">Free, private models that run on this computer. No key needed.</div>
          </div>
          <Button size="sm" variant="ghost" disabled={!!busy} onClick={() => void run('check', load)} icon={<RefreshCw size={13} className={busy === 'check' ? 'animate-spin' : undefined} />}>
            Check again
          </Button>
        </div>
        {body}
        {p && !p.done && (
          <div className="mt-2.5">
            <div className="flex items-center justify-between text-[12.5px] text-muted">
              <span>
                <Loader2 size={12} className="mr-1 inline animate-spin" />
                Downloading <span className="font-mono text-fg">{p.model}</span>
                {p.status !== 'downloading' ? ` · ${p.status}` : ''}
              </span>
              {p.total > 0 && (
                <span>
                  {gb(p.completed)} of {gb(p.total)} ({Math.floor((p.completed / p.total) * 100)}%)
                </span>
              )}
            </div>
            <div className="mt-1 h-1.5 overflow-hidden rounded-full bg-hover">
              <div className="h-full rounded-full bg-fg/60 transition-[width]" style={{ width: `${p.total ? (p.completed / p.total) * 100 : 2}%` }} />
            </div>
          </div>
        )}
        {p?.done && p.error && <Line tone="warn">Couldn’t download {p.model}: {p.error}</Line>}
        {st?.error && <Line tone="warn">{st.error}</Line>}
        {problem && <Line tone="warn">{problem}</Line>}
      </div>
      <div className="border-t border-line">
        <button type="button" className="flex w-full items-center gap-1 px-4 py-2.5 text-left text-[12.5px] text-muted hover:text-fg" onClick={() => setOther((v) => !v)}>
          <ChevronDown size={13} className={`transition-transform ${other || st?.otherServer ? 'rotate-180' : ''}`} />
          Another local server (LM Studio, vLLM, llama.cpp)
        </button>
        <Collapse open={other || !!st?.otherServer}>
          <div className="border-t border-line">{localRows(local)}</div>
        </Collapse>
      </div>
    </div>
  );
}
