import { useEffect, useState, type ReactNode } from 'react';
import { CirclePause, CirclePlay, Monitor, Moon, OctagonX, RefreshCw, Sun } from 'lucide-react';
import type { DaemonStatus, LlmProviderInfo, ModelList, ModelOption, Settings } from '@dot/shared';
import { api, patch, post } from '../lib/api';
import { countdown, relativeTime } from '../lib/format';
import { useNow } from '../lib/hooks';
import { webSpeechAvailable } from '../lib/voice';
import { localNotice, store, useDot } from '../store';
import { Button, IconButton, Input, Segmented, Select, Skeleton, Toggle, ViewHeader } from '../components/ui';
import { CredentialsSettings } from '../components/Credentials';
import { ReportsRows, UpdatesRows } from '../components/Team';
import { InviteRow } from '../components/Invite';

async function saveSettings(partial: Partial<Settings>) {
  const prev = useDot.getState().settings;
  if (!prev) return;
  store.setSettings({ ...prev, ...partial });
  try {
    const res = await patch<{ settings: Settings }>('/api/settings', partial);
    store.setSettings(res.settings);
  } catch (err) {
    store.setSettings(prev);
    localNotice('warning', 'Setting not saved', err instanceof Error ? err.message : null);
  }
}

function Group({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="mb-8">
      <h2 className="mb-2.5 px-1 text-[15px] font-semibold">{title}</h2>
      <div className="rounded-2xl border border-line">{children}</div>
    </section>
  );
}

function Row({ label, hint, children }: { label: string; hint?: ReactNode; children: ReactNode }) {
  return (
    <div className="flex flex-wrap items-center gap-x-6 gap-y-2 border-b border-line px-4 py-3.5 last:border-b-0">
      <div className="min-w-[200px] flex-1">
        <div className="text-[14px]">{label}</div>
        {hint && <div className="text-[12.5px] leading-snug text-muted">{hint}</div>}
      </div>
      <div className="flex items-center gap-2">{children}</div>
    </div>
  );
}

/** Text/number input that commits on blur or Enter. */
function CommitInput({
  value,
  onCommit,
  type = 'text',
  width = 'w-48',
  placeholder,
  min,
  max,
  label,
}: {
  value: string | number;
  onCommit: (v: string) => void;
  type?: 'text' | 'number' | 'time';
  width?: string;
  placeholder?: string;
  min?: number;
  max?: number;
  label: string;
}) {
  const [v, setV] = useState(String(value));
  useEffect(() => setV(String(value)), [value]);
  const commit = () => {
    if (v !== String(value)) onCommit(v);
  };
  return (
    <Input
      aria-label={label}
      className={width}
      type={type}
      min={min}
      max={max}
      placeholder={placeholder}
      value={v}
      onChange={(e) => setV(e.target.value)}
      onBlur={commit}
      onKeyDown={(e) => {
        if (e.key === 'Enter') (e.target as HTMLInputElement).blur();
      }}
    />
  );
}

/** The active provider's live model list. Refetches when keys change (any providers event). */
function useModelList(provider: LlmProviderInfo | undefined, providers: LlmProviderInfo[]) {
  const [list, setList] = useState<ModelList | null>(null);
  const [loading, setLoading] = useState(false);
  const [nonce, setNonce] = useState(0);
  const id = provider?.configured ? provider.id : null;
  useEffect(() => {
    if (!id) {
      setList(null);
      return;
    }
    let live = true;
    setLoading(true);
    api<ModelList>(`/api/models/${id}${nonce ? '?refresh=1' : ''}`)
      .then((r) => live && setList(r))
      .catch((e) => live && setList({ provider: id, models: [], error: e instanceof Error ? e.message : 'Couldn’t load the model list' }))
      .finally(() => live && setLoading(false));
    return () => {
      live = false;
    };
  }, [id, nonce, providers]);
  const current = list?.provider === id ? list : null;
  return { models: current?.models ?? [], error: current?.error ?? null, loading, refresh: () => setNonce((n) => n + 1) };
}

const CUSTOM_MODEL = '__custom__';

/** A model dropdown filled from the provider, with "Other model id…" for anything not listed. */
function ModelPicker({
  label,
  value,
  fallback,
  models,
  loading,
  onChange,
}: {
  label: string;
  value: string;
  fallback: string | undefined;
  models: ModelOption[];
  loading: boolean;
  onChange: (v: string) => void;
}) {
  const [custom, setCustom] = useState(false);
  const name = (id: string) => {
    const m = models.find((x) => x.id === id);
    return m && m.label !== m.id ? m.label : id;
  };
  if (custom)
    return (
      <>
        <CommitInput label={label} width="w-64 font-mono text-[13px]" placeholder={fallback ?? 'provider default'} value={value} onCommit={(v) => onChange(v.trim())} />
        <Button size="sm" variant="ghost" onClick={() => setCustom(false)}>
          List
        </Button>
      </>
    );
  return (
    <Select aria-label={label} className="w-64" value={value} onChange={(e) => (e.target.value === CUSTOM_MODEL ? setCustom(true) : onChange(e.target.value))}>
      <option value="">Default{fallback ? ` (${name(fallback)})` : ''}</option>
      {value && !models.some((m) => m.id === value) && <option value={value}>{value}</option>}
      {models.map((m) => (
        <option key={m.id} value={m.id}>
          {m.label === m.id ? m.id : `${m.label} · ${m.id}`}
          {m.note ? ` — ${m.note}` : ''}
        </option>
      ))}
      {loading && !models.length && <option disabled>Loading models…</option>}
      <option value={CUSTOM_MODEL}>Other model id…</option>
    </Select>
  );
}

export function SettingsView() {
  const s = useDot((st) => st.settings);
  const providers = useDot((st) => st.providers);
  const llmProvider = useDot((st) => st.settings?.llmProvider ?? 'auto');
  const effectiveProvider = (choice: Settings['llmProvider']) =>
    choice === 'auto' ? providers.find((p) => p.configured) : providers.find((p) => p.id === choice);
  const modelList = useModelList(effectiveProvider(llmProvider), providers);
  const profiles = useDot((st) => st.profiles);
  const status = useDot((st) => st.status);
  const connection = useDot((st) => st.connection);
  const now = useNow(true);
  const [busy, setBusy] = useState(false);

  const daemon = async (path: string, label: string) => {
    setBusy(true);
    try {
      const res = await post<{ status?: DaemonStatus }>(path);
      if (res?.status) store.setStatus(res.status);
      else localNotice('info', label);
    } catch (err) {
      localNotice('warning', 'Action failed', err instanceof Error ? err.message : null);
    } finally {
      setBusy(false);
    }
  };

  if (!s)
    return (
      <div className="mx-auto max-w-[760px] space-y-4 px-6 py-8">
        <Skeleton className="h-8 w-40" />
        <Skeleton className="h-40 w-full rounded-2xl" />
        <Skeleton className="h-40 w-full rounded-2xl" />
      </div>
    );

  const activeProvider = effectiveProvider(s.llmProvider);
  // Models picked for another provider (Auto has since moved on) don't apply: show that provider's defaults.
  const modelsApply = !s.modelProvider || s.modelProvider === activeProvider?.id;

  return (
    <div className="h-full overflow-y-auto">
      <div className="mx-auto max-w-[760px] px-6 py-8">
        <ViewHeader title="Settings" />

        <div id="api-keys" className="mb-1 px-1 text-[12px] font-medium tracking-wide text-muted uppercase">API keys &amp; services</div>
        <CredentialsSettings />

        <Group title="Appearance">
          <Row label="Theme">
            <Segmented
              label="Theme"
              value={s.theme}
              onChange={(theme) => void saveSettings({ theme })}
              options={[
                { value: 'dark', label: <><Moon size={13} /> Dark</> },
                { value: 'light', label: <><Sun size={13} /> Light</> },
                { value: 'system', label: <><Monitor size={13} /> System</> },
              ]}
            />
          </Row>
        </Group>

        <Group title="Autonomy">
          <Row label="Proactive heartbeat" hint="Wake up on its own to check accounts, follow up and evaluate goals. Chat works either way.">
            <Toggle checked={s.proactive} onChange={(proactive) => void saveSettings({ proactive })} label="Proactive heartbeat" />
          </Row>
          <Row label="Heartbeat interval" hint="Minutes between autonomous check-ins. Tasks can still wake themselves sooner.">
            <CommitInput
              label="Heartbeat minutes"
              type="number"
              min={1}
              max={1440}
              width="w-24"
              value={s.heartbeatMinutes}
              onCommit={(v) => {
                const n = Math.max(1, Math.min(1440, Math.round(Number(v) || s.heartbeatMinutes)));
                void saveSettings({ heartbeatMinutes: n });
              }}
            />
            <span className="text-[13px] text-muted">min</span>
          </Row>
          <Row label="Quiet hours" hint="Only urgent alerts reach your phone during this window.">
            <Toggle checked={s.quietHours.enabled} onChange={(enabled) => void saveSettings({ quietHours: { ...s.quietHours, enabled } })} label="Quiet hours" />
            <CommitInput label="Quiet hours start" type="time" width="w-28" value={s.quietHours.start} onCommit={(start) => void saveSettings({ quietHours: { ...s.quietHours, start } })} />
            <span className="text-muted">–</span>
            <CommitInput label="Quiet hours end" type="time" width="w-28" value={s.quietHours.end} onCommit={(end) => void saveSettings({ quietHours: { ...s.quietHours, end } })} />
          </Row>
          <Row label="Max concurrent tasks">
            <CommitInput
              label="Max concurrent tasks"
              type="number"
              min={1}
              max={10}
              width="w-24"
              value={s.maxConcurrentTasks}
              onCommit={(v) => void saveSettings({ maxConcurrentTasks: Math.max(1, Math.min(10, Math.round(Number(v) || 1))) })}
            />
          </Row>
          <Row label="Default profile" hint="Used when a message or file doesn't clearly belong anywhere.">
            <Select aria-label="Default profile" className="w-48" value={s.defaultProfileId} onChange={(e) => void saveSettings({ defaultProfileId: e.target.value })}>
              {profiles.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name}
                </option>
              ))}
            </Select>
          </Row>
          <Row label="Cross-profile conflicts" hint="Alert when events on different profiles' calendars overlap (shows only times, never details).">
            <Toggle checked={s.crossProfileConflicts} onChange={(crossProfileConflicts) => void saveSettings({ crossProfileConflicts })} label="Cross-profile conflicts" />
          </Row>
        </Group>

        <Group title="Notifications">
          <Row label="Telegram alerts" hint="Approvals and takeover requests are always sent.">
            <Segmented
              label="Telegram alerts"
              value={s.telegramAlerts}
              onChange={(telegramAlerts) => void saveSettings({ telegramAlerts })}
              options={[
                { value: 'all', label: 'All' },
                { value: 'urgent', label: 'Urgent' },
                { value: 'off', label: 'Off' },
              ]}
            />
          </Row>
        </Group>

        <Group title="Browser">
          <Row label="Chrome window" hint="Headed Chrome keeps logins and fingerprints natural. Off-screen keeps it out of your way while the live view streams here.">
            <Segmented
              label="Chrome window"
              value={s.browserWindowMode}
              onChange={(browserWindowMode) => void saveSettings({ browserWindowMode })}
              options={[
                { value: 'offscreen', label: 'Off-screen' },
                { value: 'minimized', label: 'Minimized' },
                { value: 'visible', label: 'Visible' },
              ]}
            />
          </Row>
          <Row
            label="Sign in by hand"
            hint="For sites that won’t sign in inside Clara’s browser (Google: “This browser or app may not be secure”). Opens the profile’s browser as a normal Chrome window Clara doesn’t control. Sign in, close the window, and Clara keeps the sign-in."
          >
            <div className="flex flex-wrap justify-end gap-2">
              {profiles.map((p) => {
                const open = status?.signingInByHand?.includes(p.id);
                return (
                  <Button
                    key={p.id}
                    variant="secondary"
                    size="sm"
                    disabled={open}
                    title={open ? 'Open now: close that Chrome window when you’re signed in' : `Open ${p.name}’s browser at accounts.google.com`}
                    onClick={() =>
                      void post('/api/browser/sign-in-by-hand', { profileId: p.id }).catch((err: unknown) =>
                        localNotice('warning', 'Couldn’t open Chrome', err instanceof Error ? err.message : null),
                      )
                    }
                  >
                    {open ? `${p.name}: open` : p.name}
                  </Button>
                );
              })}
            </div>
          </Row>
        </Group>

        <Group title="Models">
          <Row label="Provider" hint={activeProvider ? `Using ${activeProvider.label}` : 'No provider configured — add an API key above'}>
            <Select
              aria-label="Provider"
              className="w-48"
              value={s.llmProvider}
              onChange={(e) => {
                const llmProvider = e.target.value as Settings['llmProvider'];
                // Model ids belong to one provider: switching providers goes back to its defaults.
                const switched = effectiveProvider(llmProvider)?.id !== activeProvider?.id;
                void saveSettings(switched ? { llmProvider, llmModel: '', fastModel: '' } : { llmProvider });
              }}
            >
              <option value="auto">Auto (first configured)</option>
              {providers.map((p) => (
                <option key={p.id} value={p.id} disabled={!p.configured}>
                  {p.label}
                  {p.configured ? '' : ' — not configured'}
                </option>
              ))}
            </Select>
          </Row>
          <Row
            label="Agent model"
            hint={
              modelList.error ? (
                <span className="text-warn">{modelList.error}. Choose “Other model id…” to type one.</span>
              ) : activeProvider?.configured ? (
                `Chat and tasks.${modelList.models.length ? ` ${modelList.models.length} models from ${activeProvider.label}.` : ''}`
              ) : (
                'Add an API key above to see the models you can use.'
              )
            }
          >
            <ModelPicker
              label="Agent model"
              value={modelsApply ? s.llmModel : ''}
              fallback={activeProvider?.defaultModel}
              models={modelList.models}
              loading={modelList.loading}
              onChange={(llmModel) => void saveSettings({ llmModel })}
            />
            <IconButton size="sm" label="Reload the model list" disabled={!activeProvider?.configured || modelList.loading} onClick={modelList.refresh}>
              <RefreshCw size={14} className={modelList.loading ? 'animate-spin' : undefined} />
            </IconButton>
          </Row>
          <Row label="Fast model" hint="Cheaper model for triage, summaries and document extraction.">
            <ModelPicker
              label="Fast model"
              value={modelsApply ? s.fastModel : ''}
              fallback={activeProvider?.fastModel}
              models={modelList.models}
              loading={modelList.loading}
              onChange={(fastModel) => void saveSettings({ fastModel })}
            />
          </Row>
          <Row
            label="Thinking"
            hint={
              activeProvider?.id === 'openai'
                ? 'How hard the agent model thinks before it acts. More is smarter and slower, and uses more tokens. Quick jobs use Low at most.'
                : activeProvider?.id === 'local'
                  ? 'Ollama’s thinking models think first only at High, which is smarter on hard tasks but much slower on a home graphics card.'
                  : 'For OpenAI reasoning models, and Ollama’s thinking models at High. Other providers ignore it.'
            }
          >
            <Segmented
              label="Thinking"
              value={s.reasoningEffort ?? 'medium'}
              onChange={(reasoningEffort) => void saveSettings({ reasoningEffort })}
              options={[
                { value: 'none', label: 'Off' },
                { value: 'low', label: 'Low' },
                { value: 'medium', label: 'Medium' },
                { value: 'high', label: 'High' },
              ]}
            />
          </Row>
        </Group>

        <Group title="Voice">
          <Row
            label="Speech recognition"
            hint={
              s.voiceEngine === 'webspeech' && !webSpeechAvailable()
                ? 'This browser has no Web Speech API — Whisper will be used.'
                : 'Hold the mic to talk and send; click it to dictate.'
            }
          >
            <Segmented
              label="Speech recognition"
              value={s.voiceEngine}
              onChange={(voiceEngine) => void saveSettings({ voiceEngine })}
              options={[
                { value: 'webspeech', label: 'Web Speech' },
                { value: 'whisper', label: 'Whisper' },
              ]}
            />
          </Row>
        </Group>

        <Group title="Controls">
          <Row label={status?.paused ? 'Daemon is paused' : 'Pause daemon'} hint="Instant kill switch: tools stop executing and the heartbeat sleeps until you resume.">
            {status?.paused ? (
              <Button size="sm" variant="primary" disabled={busy} icon={<CirclePlay size={14} />} onClick={() => void daemon('/api/daemon/resume', 'Resumed')}>
                Resume
              </Button>
            ) : (
              <Button size="sm" disabled={busy} icon={<CirclePause size={14} />} onClick={() => void daemon('/api/daemon/pause', 'Paused')}>
                Pause
              </Button>
            )}
          </Row>
          <Row label="Stop all tasks" hint="Cancels every running, sleeping and waiting task.">
            <Button
              size="sm"
              variant="danger"
              disabled={busy}
              icon={<OctagonX size={14} />}
              onClick={() => {
                if (window.confirm('Stop every task now?')) void daemon('/api/daemon/stop-all', 'Stopped all tasks');
              }}
            >
              Stop all
            </Button>
          </Row>
          <Row label="Run heartbeat now" hint={status?.nextHeartbeatAt ? `Next scheduled ${countdown(status.nextHeartbeatAt, now)}` : undefined}>
            <Button size="sm" disabled={busy} icon={<RefreshCw size={14} />} onClick={() => void daemon('/api/heartbeat/run', 'Heartbeat started')}>
              Run now
            </Button>
          </Row>
        </Group>

        <Group title="Your partner">
          <InviteRow />
        </Group>

        <Group title="Updates">
          <UpdatesRows />
        </Group>

        <Group title="Error reports">
          <ReportsRows />
        </Group>

        <Group title="About">
          <Row label="Daemon">
            <span className="font-mono text-[12.5px] text-muted">
              v{status?.version ?? '?'} · {connection === 'open' ? 'connected' : 'reconnecting'}
            </span>
          </Row>
          <Row label="Up since">
            <span className="text-[13px] text-muted">{status ? relativeTime(status.startedAt, now) : '—'}</span>
          </Row>
          <Row label="Last heartbeat">
            <span className="text-[13px] text-muted">{status?.lastHeartbeatAt ? relativeTime(status.lastHeartbeatAt, now) : 'not yet'}</span>
          </Row>
          <Row label="Model in use">
            <span className="font-mono text-[12.5px] text-muted">
              {status?.llm.configured ? `${status.llm.provider} · ${status.llm.model}` : 'none'}
            </span>
          </Row>
        </Group>
      </div>
    </div>
  );
}
