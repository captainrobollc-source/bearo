import { useEffect, useState, type ReactNode } from 'react';
import { AnimatePresence, motion } from 'framer-motion';
import {
  Bot,
  Check,
  ChevronRight,
  CircleAlert,
  CircleCheck,
  CircleDashed,
  CircleX,
  Copy,
  ExternalLink,
  FlaskConical,
  FolderOpen,
  Globe,
  KeyRound,
  LoaderCircle,
  Pencil,
  Play,
  Plus,
  Puzzle,
  RefreshCw,
  ShieldCheck,
  Sparkles,
  Square,
  Trash2,
  Wrench,
} from 'lucide-react';
import type {
  PluginApproval,
  PluginInfo,
  PluginSecretInfo,
  PluginsSnapshot,
  PluginTestResult,
  PluginTestsSnapshot,
  PluginTestStep,
  SkillInput,
  SkillSource,
} from '@dot/shared';
import clsx from 'clsx';
import { api, del, post } from '../lib/api';
import { copyText } from '../lib/hooks';
import { localNotice, useDot } from '../store';
import { Button, Chip, Collapse, EmptyState, Input, Label, Modal, Skeleton, Textarea, Toggle, ViewHeader, quick } from '../components/ui';
import { ImportShareButton, ShareButton } from '../components/Share';

const setPlugins = (p: PluginsSnapshot) => useDot.setState({ plugins: p });
const upsertPlugin = (p: PluginInfo) =>
  useDot.setState((s) => (s.plugins ? { plugins: { ...s.plugins, plugins: s.plugins.plugins.map((x) => (x.name === p.name ? p : x)) } } : {}));

const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));

const APPROVAL: Record<PluginApproval, { label: string; hint: string; tone: 'ok' | 'info' | 'warn' }> = {
  never: { label: 'Runs on its own', hint: 'Reads or looks things up without asking.', tone: 'ok' },
  ask: { label: 'Asks first', hint: 'Shows you what it will do and waits for your OK. A custom rule can pre-approve it.', tone: 'info' },
  always: { label: 'Always asks', hint: 'Asks every time; rules can’t pre-approve it.', tone: 'warn' },
};

function StatusChip({ p }: { p: PluginInfo }) {
  if (p.status === 'on') return <Chip tone="ok">On</Chip>;
  if (p.status === 'changed') return <Chip tone="warn">Changed: review again</Chip>;
  if (p.status === 'invalid') return <Chip tone="danger">Needs fixing</Chip>;
  return <Chip>Off</Chip>;
}

// ─── Review before turning on ───────────────────────────────────────────────

function ReviewModal({ plugin, onClose }: { plugin: PluginInfo | null; onClose: () => void }) {
  const [busy, setBusy] = useState(false);
  const p = plugin;
  const turnOn = async () => {
    if (!p) return;
    setBusy(true);
    try {
      const res = await post<{ plugin: PluginInfo }>(`/api/plugins/${encodeURIComponent(p.name)}/enable`, { on: true });
      upsertPlugin(res.plugin);
      localNotice('success', `${p.title} is on`, res.plugin.missingSecrets.length ? 'Add its keys to start using its tools.' : null);
      onClose();
    } catch (e) {
      localNotice('warning', 'Couldn’t turn it on', errText(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Modal
      open={!!p}
      onClose={onClose}
      title={p ? `Turn on ${p.title}?` : ''}
      width={560}
      footer={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button variant="primary" disabled={busy} onClick={() => void turnOn()}>
            Turn on
          </Button>
        </>
      }
    >
      {p && (
        <div className="space-y-4 text-[14px]">
          {p.status === 'changed' && (
            <p className="rounded-xl bg-warn/10 px-3 py-2 text-[13.5px] text-warn">Its files changed since you turned it on. Check that the changes are ones you expect.</p>
          )}
          <p className="text-muted">
            {p.description}
            {p.author ? ` By ${p.author}.` : ''}
          </p>
          {p.tools.length > 0 && (
            <div>
              <div className="mb-1.5 text-[13px] font-medium">What Clara can do with it</div>
              <ul className="space-y-1.5">
                {p.tools.map((t) => (
                  <li key={t.name} className="flex items-start gap-2">
                    <Chip tone={APPROVAL[t.approval].tone}>{APPROVAL[t.approval].label}</Chip>
                    <span className="min-w-0 text-[13.5px] text-fg/85">{t.description}</span>
                  </li>
                ))}
              </ul>
            </div>
          )}
          {p.skills.length > 0 && (
            <div>
              <div className="mb-1.5 text-[13px] font-medium">Skills</div>
              <ul className="space-y-1 text-[13.5px] text-fg/85">
                {p.skills.map((s) => (
                  <li key={s.name}>
                    <span className="font-medium">{s.name}</span>: {s.description}
                  </li>
                ))}
              </ul>
            </div>
          )}
          {p.hasCode && (
            <div className="rounded-xl border border-line px-3 py-2.5 text-[13px] text-muted">
              <div className="mb-1 flex items-center gap-1.5 font-medium text-fg">
                <ShieldCheck size={14} /> Runs in a sandbox
              </div>
              Its code can read only its own folder. It can’t open your other files, run programs or see your other keys. It can use the
              internet{p.network.length ? `, and says it talks to ${p.network.join(', ')}` : ', and doesn’t say which sites it talks to'}.
            </div>
          )}
          {p.secrets.length > 0 && (
            <p className="text-[13px] text-muted">
              It needs {p.secrets.map((s) => s.label).join(', ')}. You’ll add {p.secrets.length === 1 ? 'it' : 'them'} after turning it on.
            </p>
          )}
          <p className="text-[12.5px] text-muted">If its files change later, it turns off until you review it again.</p>
        </div>
      )}
    </Modal>
  );
}

// ─── Keys ───────────────────────────────────────────────────────────────────

function SecretRow({ plugin, s }: { plugin: PluginInfo; s: PluginSecretInfo }) {
  const [value, setValue] = useState('');
  const [busy, setBusy] = useState(false);
  const base = `/api/plugins/${encodeURIComponent(plugin.name)}/secrets/${encodeURIComponent(s.key)}`;
  const save = async () => {
    if (!value.trim()) return;
    setBusy(true);
    try {
      const res = await api<{ plugin: PluginInfo }>(base, { method: 'PUT', body: { value: value.trim() } });
      upsertPlugin(res.plugin);
      setValue('');
    } catch (e) {
      localNotice('warning', 'Couldn’t save the key', errText(e));
    } finally {
      setBusy(false);
    }
  };
  const remove = async () => {
    setBusy(true);
    try {
      upsertPlugin((await del<{ plugin: PluginInfo }>(base)).plugin);
    } catch (e) {
      localNotice('warning', 'Couldn’t remove the key', errText(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="space-y-1.5">
      <div className="flex flex-wrap items-center gap-2 text-[13.5px]">
        <KeyRound size={14} className="text-muted" />
        <span className="font-medium">{s.label}</span>
        {s.optional && <span className="text-[12px] text-muted">optional</span>}
        {s.set && (
          <Chip tone="ok">
            <Check size={12} /> Saved
          </Chip>
        )}
        {s.url && (
          <a href={s.url} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1 text-[12.5px] text-info hover:underline">
            Get it <ExternalLink size={12} />
          </a>
        )}
      </div>
      {s.help && <p className="text-[12.5px] text-muted">{s.help}</p>}
      <div className="flex gap-2">
        <Input
          type="password"
          autoComplete="off"
          spellCheck={false}
          className="h-9"
          placeholder={s.set ? 'Enter a new value to replace it' : 'Paste it here'}
          aria-label={s.label}
          value={value}
          onChange={(e) => setValue(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter') void save();
          }}
        />
        <Button size="sm" variant="primary" className="h-9" disabled={busy || !value.trim()} onClick={() => void save()}>
          Save
        </Button>
        {s.set && (
          <Button size="sm" variant="danger" className="h-9" disabled={busy} onClick={() => void remove()}>
            Remove
          </Button>
        )}
      </div>
    </div>
  );
}

// ─── Skills ─────────────────────────────────────────────────────────────────

function SkillEditor({ open, initial, onClose }: { open: boolean; initial: (SkillInput & { previous?: string }) | null; onClose: () => void }) {
  const [d, setD] = useState<SkillInput>({ name: '', description: '', instructions: '' });
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    if (open) setD(initial ? { name: initial.name, description: initial.description, instructions: initial.instructions } : { name: '', description: '', instructions: '' });
  }, [open, initial]);
  const save = async () => {
    setBusy(true);
    try {
      const res = initial?.previous
        ? await api<{ plugin: PluginInfo }>(`/api/skills/${encodeURIComponent(initial.previous)}`, { method: 'PUT', body: d })
        : await post<{ plugin: PluginInfo }>('/api/skills', d);
      const s = useDot.getState().plugins;
      if (s && !s.plugins.some((x) => x.name === res.plugin.name)) setPlugins({ ...s, plugins: [res.plugin, ...s.plugins] });
      else upsertPlugin(res.plugin);
      localNotice('success', initial?.previous ? 'Skill saved' : 'Skill added', 'Clara will use it when a request matches.');
      onClose();
    } catch (e) {
      localNotice('warning', 'Couldn’t save the skill', errText(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Modal
      open={open}
      onClose={onClose}
      title={initial?.previous ? 'Edit skill' : 'New skill'}
      width={640}
      footer={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button variant="primary" disabled={busy || !d.name.trim() || !d.description.trim() || !d.instructions.trim()} onClick={() => void save()}>
            Save skill
          </Button>
        </>
      }
    >
      <div className="space-y-4">
        <p className="text-[13.5px] text-muted">A skill is a set of steps Clara follows for one kind of request, like how you want a weekly review done.</p>
        <div>
          <Label hint="Short, with dashes, e.g. weekly-review">Name</Label>
          <Input value={d.name} maxLength={41} onChange={(e) => setD({ ...d, name: e.target.value })} placeholder="weekly-review" className="h-10" />
        </div>
        <div>
          <Label hint="Clara reads this to decide when to use the skill">When should Clara use it?</Label>
          <Input
            value={d.description}
            maxLength={300}
            onChange={(e) => setD({ ...d, description: e.target.value })}
            placeholder="When I ask for a weekly review or what's on my plate"
            className="h-10"
          />
        </div>
        <div>
          <Label hint="Plain language works: what to check, in what order, and how the answer should look">Steps</Label>
          <Textarea
            rows={10}
            value={d.instructions}
            onChange={(e) => setD({ ...d, instructions: e.target.value })}
            placeholder={'1. Look at my calendars for the next 7 days.\n2. Check Canvas for anything due.\n3. List emails that need a reply.\nKeep each item to one line.'}
          />
        </div>
      </div>
    </Modal>
  );
}

function SkillViewer({ src, onClose }: { src: SkillSource | null; onClose: () => void }) {
  return (
    <Modal open={!!src} onClose={onClose} title={src ? `Skill: ${src.name}` : ''} width={640}>
      {src && (
        <div className="space-y-3">
          <p className="text-[13.5px] text-muted">{src.description}</p>
          <pre className="max-h-[50vh] overflow-auto rounded-xl border border-line bg-elevated p-3 text-[12.5px] leading-relaxed whitespace-pre-wrap">{src.instructions}</pre>
        </div>
      )}
    </Modal>
  );
}

// ─── Make one with an AI agent ──────────────────────────────────────────────

function AgentPromptModal({ open, onClose, dir, devTests }: { open: boolean; onClose: () => void; dir: string; devTests: boolean }) {
  const [what, setWhat] = useState('');
  const [copied, setCopied] = useState(false);
  const [saving, setSaving] = useState(false);
  const prompt = `Make me a Clara plugin that ${what.trim() || '<describe what it should do>'}.

Everything you need is in this folder: ${dir}
Read README.md there first and follow it. Put the plugin in its own new folder inside that folder, and run \`node clara-dev.mjs check <plugin-folder>\` there until it passes. Try each tool with \`node clara-dev.mjs run\`. ${
    devTests
      ? 'Write tests for its skills in the plugin\'s tests folder (see "Testing skills" in README.md) and run them with `node clara-dev.mjs test <plugin-folder>` until they pass. Each test run uses my AI provider, so run one test at a time while you fix things.'
      : 'Write tests for its skills in the plugin\'s tests folder (see "Testing skills" in README.md); I\'ll run them from the Plugins page.'
  } Don't change anything else in that folder, and don't write any API keys into files.`;
  const setDev = async (on: boolean) => {
    setSaving(true);
    try {
      setPlugins(await api<PluginsSnapshot>('/api/plugins/dev-tests', { method: 'PUT', body: { on } }));
    } catch (e) {
      localNotice('warning', 'Couldn’t change that', errText(e));
    } finally {
      setSaving(false);
    }
  };
  return (
    <Modal open={open} onClose={onClose} title="Make a plugin with an AI agent" width={640}>
      <div className="space-y-4 text-[14px]">
        <p className="text-muted">
          Give this to Codex, Claude Code or another coding agent. It only needs the plugins folder, which has the guide, examples and a checker. When it’s done,
          the plugin shows up here for you to review.
        </p>
        <div>
          <Label>What should the plugin do?</Label>
          <Input value={what} onChange={(e) => setWhat(e.target.value)} placeholder="adds tasks to my Todoist and lists what's due today" className="h-10" />
        </div>
        <div className="flex items-start gap-3 rounded-xl border border-line px-3.5 py-3">
          <div className="min-w-0 flex-1">
            <div className="text-[13.5px] font-medium">Let coding agents run tests</div>
            <p className="text-[12.5px] text-muted">
              The agent can start simulated test runs with <span className="font-mono text-[12px]">clara-dev.mjs test</span>. Clara puts a key in the plugins folder while
              this is on. Tests can’t send, buy or change anything, but each run uses your AI provider.
            </p>
          </div>
          <Toggle checked={devTests} disabled={saving} label="Let coding agents run tests" onChange={(on) => void setDev(on)} />
        </div>
        <pre className="max-h-[40vh] overflow-auto rounded-xl border border-line bg-elevated p-3 text-[12.5px] leading-relaxed whitespace-pre-wrap">{prompt}</pre>
        <div className="flex justify-end">
          <Button
            variant="primary"
            icon={copied ? <Check size={14} /> : <Copy size={14} />}
            onClick={async () => {
              if (await copyText(prompt)) {
                setCopied(true);
                window.setTimeout(() => setCopied(false), 1500);
              }
            }}
          >
            {copied ? 'Copied' : 'Copy'}
          </Button>
        </div>
      </div>
    </Modal>
  );
}

// ─── Tests ──────────────────────────────────────────────────────────────────

const shortTool = (plugin: string, tool: string) => {
  const prefix = `plugin_${plugin.replace(/-/g, '_')}__`;
  return tool.startsWith(prefix) ? tool.slice(prefix.length) : tool;
};

const seconds = (ms: number) => (ms < 60_000 ? `${Math.max(1, Math.round(ms / 1000))}s` : `${Math.floor(ms / 60_000)}m ${Math.round((ms % 60_000) / 1000)}s`);

function argsText(args: Record<string, unknown>) {
  const s = Object.entries(args)
    .map(([k, v]) => `${k}: ${typeof v === 'string' ? v : JSON.stringify(v)}`)
    .join(' · ');
  return s.length > 220 ? `${s.slice(0, 220)}…` : s;
}

function StepRow({ plugin, s, i }: { plugin: string; s: PluginTestStep; i: number }) {
  const [open, setOpen] = useState(false);
  return (
    <li className="rounded-lg border border-line/70 px-2.5 py-1.5">
      <button type="button" onClick={() => setOpen(!open)} className="flex w-full items-start gap-2 text-left">
        <ChevronRight size={13} className={clsx('mt-[3px] shrink-0 text-muted transition-transform', open && 'rotate-90')} />
        <span className="w-5 shrink-0 text-right font-mono text-[11.5px] text-muted">{i + 1}</span>
        <span className="min-w-0 flex-1">
          <span className={clsx('font-mono text-[12.5px]', s.error && 'text-danger')}>{shortTool(plugin, s.tool)}</span>
          {Object.keys(s.args).length > 0 && <span className="ml-2 text-[12px] break-words text-muted">{argsText(s.args)}</span>}
          {s.element && <span className="block text-[12px] break-words text-muted">on {s.element}</span>}
        </span>
        <span className="flex shrink-0 gap-1">
          {s.approval && <Chip tone={s.approval === 'approved' ? 'info' : 'warn'}>{s.approval === 'approved' ? 'Approval: yes' : 'Approval: no'}</Chip>}
          {s.simulated ? (
            <Chip>Simulated</Chip>
          ) : s.tool.startsWith('browser_') ? (
            <Chip tone="ok">Test browser</Chip>
          ) : s.tool.startsWith('plugin_') ? (
            <Chip tone="ok">Plugin code</Chip>
          ) : null}
        </span>
      </button>
      <Collapse open={open}>
        <pre className="mt-1.5 max-h-60 overflow-auto rounded-md bg-elevated p-2 text-[11.5px] leading-relaxed whitespace-pre-wrap">{s.result || '(empty)'}</pre>
      </Collapse>
    </li>
  );
}

/** A list that starts folded: requests and plugin logs are for digging into a failure. */
function Folded({ title, children }: { title: string; children: ReactNode }) {
  const [open, setOpen] = useState(false);
  return (
    <div>
      <button type="button" onClick={() => setOpen(!open)} className="mb-1 flex items-center gap-1 text-[12px] font-medium tracking-wide text-muted uppercase hover:text-fg">
        <ChevronRight size={13} className={clsx('transition-transform', open && 'rotate-90')} />
        {title}
      </button>
      <Collapse open={open}>{children}</Collapse>
    </div>
  );
}

function TestResultView({ r }: { r: PluginTestResult }) {
  // Images, styles and scripts would bury the requests that matter.
  const requests = (r.requests ?? []).filter((q) => !/\.(css|m?js|png|jpe?g|gif|svg|ico|webp|woff2?)(\?|$)/i.test(q.url));
  return (
    <div className="mt-2 space-y-3 border-t border-line/70 pt-3">
      <ul className="space-y-1">
        {r.checks.map((c, i) => (
          <li key={i} className="flex items-start gap-2 text-[13px]">
            {c.passed ? <CircleCheck size={15} className="mt-0.5 shrink-0 text-ok" /> : <CircleX size={15} className="mt-0.5 shrink-0 text-danger" />}
            <span className="min-w-0">
              {c.label}
              {c.detail && <span className="block text-[12.5px] whitespace-pre-wrap text-muted">{c.detail}</span>}
            </span>
          </li>
        ))}
      </ul>
      {r.reply && (
        <div>
          <div className="mb-1 text-[12px] font-medium tracking-wide text-muted uppercase">Clara’s reply</div>
          <p className="max-h-48 overflow-auto rounded-lg bg-elevated px-3 py-2 text-[13px] whitespace-pre-wrap">{r.reply}</p>
        </div>
      )}
      {r.steps.length > 0 && (
        <div>
          <div className="mb-1 text-[12px] font-medium tracking-wide text-muted uppercase">What it did</div>
          <ol className="space-y-1">
            {r.steps.map((s, i) => (
              <StepRow key={i} plugin={r.plugin} s={s} i={i} />
            ))}
          </ol>
        </div>
      )}
      {requests.length > 0 && (
        <Folded title={`Requests (${requests.length})`}>
          <ol className="space-y-1">
            {requests.map((q, i) => (
              <li key={i} className="rounded-lg border border-line/70 px-2.5 py-1.5 text-[12px]">
                <div className="flex items-start gap-2">
                  <span className={clsx('min-w-0 flex-1 font-mono break-all', q.status >= 400 && 'text-danger')}>
                    {q.method} {q.url}
                  </span>
                  <span className="flex shrink-0 gap-1">
                    {q.from === 'plugin' && <Chip>Plugin code</Chip>}
                    <Chip tone={q.status >= 400 ? 'danger' : 'neutral'}>{q.status}</Chip>
                  </span>
                </div>
                {q.body && <pre className="mt-1 max-h-32 overflow-auto rounded-md bg-elevated p-1.5 text-[11.5px] whitespace-pre-wrap">{q.body}</pre>}
              </li>
            ))}
          </ol>
        </Folded>
      )}
      {r.pluginLogs && r.pluginLogs.length > 0 && (
        <Folded title={`Plugin log (${r.pluginLogs.length})`}>
          <pre className="max-h-60 overflow-auto rounded-md bg-elevated p-2 text-[11.5px] leading-relaxed whitespace-pre-wrap">{r.pluginLogs.join('\n')}</pre>
        </Folded>
      )}
      <p className="text-[12px] text-muted">
        {[r.model, seconds(r.durationMs), r.usage.input + r.usage.output > 0 ? `${(r.usage.input + r.usage.output).toLocaleString()} tokens` : null, r.url ? `ended on ${r.url}` : null]
          .filter(Boolean)
          .join(' · ')}
      </p>
    </div>
  );
}

function TestsModal({ plugin, onClose }: { plugin: PluginInfo | null; onClose: () => void }) {
  const [snap, setSnap] = useState<PluginTestsSnapshot | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [known, setKnown] = useState<Record<string, PluginTestResult>>({});
  const [expanded, setExpanded] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const live = useDot((s) => (plugin ? s.pluginTests[plugin.name] : undefined));
  const name = plugin?.name ?? '';
  const base = `/api/plugins/${encodeURIComponent(name)}/tests`;

  useEffect(() => {
    setSnap(null);
    setExpanded(null);
  }, [name]);

  // Re-read whenever the plugin's files change (a test added or edited gives the plugin a new snapshot).
  useEffect(() => {
    if (!plugin) return;
    let current = true;
    setLoadError(null);
    api<PluginTestsSnapshot>(base)
      .then((s) => {
        if (!current) return;
        setSnap(s);
        // Each test's own latest result is the freshest.
        setKnown(Object.fromEntries([...(s.run?.results ?? []), ...(s.latest ?? [])].map((r) => [r.test, r])));
      })
      .catch((e) => current && setLoadError(errText(e)));
    return () => {
      current = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [plugin]);

  useEffect(() => {
    if (live) setKnown((k) => ({ ...k, ...Object.fromEntries(live.results.map((r) => [r.test, r])) }));
  }, [live]);

  const run = live ?? snap?.run ?? null;
  const running = !!run?.running;
  const start = async (test?: string) => {
    setBusy(true);
    try {
      await post(`${base}/run`, test ? { test } : {});
    } catch (e) {
      localNotice('warning', 'Couldn’t start the tests', errText(e));
    } finally {
      setBusy(false);
    }
  };
  const stop = () => void post(`${base}/stop`).catch((e) => localNotice('warning', 'Couldn’t stop the tests', errText(e)));

  const tests = snap?.tests ?? [];
  const results = tests.map((t) => known[t.name]).filter(Boolean) as PluginTestResult[];
  const passed = results.filter((r) => r.passed).length;

  return (
    <Modal
      open={!!plugin}
      onClose={onClose}
      title={plugin ? `Tests: ${plugin.title}` : ''}
      width={760}
      footer={
        <>
          <span className="mr-auto self-center text-[12.5px] text-muted">
            {running ? `Running ${run?.current ?? ''}…` : results.length ? `${passed} of ${results.length} passed` : ''}
          </span>
          {running ? (
            <Button variant="danger" icon={<Square size={13} />} onClick={stop}>
              Stop
            </Button>
          ) : (
            <Button variant="primary" icon={<Play size={14} />} disabled={busy || !tests.some((t) => !t.errors.length)} onClick={() => void start()}>
              Run all
            </Button>
          )}
        </>
      }
    >
      <div className="space-y-4 text-[14px]">
        <p className="text-[13px] text-muted">
          Each test is a request Clara handles with its real model, prompt and skills. The browser is a private one that only loads the test’s own pages, saved logins are
          the test’s fake ones, and every other tool answers from the test file, so nothing is sent, bought or changed. Runs use your AI provider.
        </p>
        {loadError && <p className="rounded-xl bg-danger/10 px-3 py-2 text-[13px] text-danger">{loadError}</p>}
        {!snap && !loadError ? (
          <Skeleton className="h-24 w-full rounded-xl" />
        ) : snap && tests.length === 0 ? (
          <p className="rounded-xl border border-dashed border-line px-4 py-6 text-center text-[13.5px] text-muted">
            No tests yet. Add JSON files to the plugin’s <span className="font-mono text-[12.5px]">tests</span> folder; README.md in the plugins folder shows how.
          </p>
        ) : (
          <ul className="space-y-2">
            {tests.map((t) => {
              const r = known[t.name];
              const now = running && run?.current === t.name;
              const queued = running && !now && !!run?.planned?.includes(t.name) && !run.results.some((x) => x.test === t.name);
              return (
                <li key={t.name} className="rounded-xl border border-line px-3.5 py-2.5">
                  <div className="flex items-start gap-2.5">
                    <span className="mt-0.5 shrink-0">
                      {now ? (
                        <LoaderCircle size={17} className="animate-spin text-info" />
                      ) : t.errors.length ? (
                        <CircleAlert size={17} className="text-danger" />
                      ) : r ? (
                        r.passed ? (
                          <CircleCheck size={17} className="text-ok" />
                        ) : (
                          <CircleX size={17} className="text-danger" />
                        )
                      ) : (
                        <CircleDashed size={17} className="text-muted" />
                      )}
                    </span>
                    <button
                      type="button"
                      className="min-w-0 flex-1 text-left"
                      disabled={!r}
                      onClick={() => setExpanded(expanded === t.name ? null : t.name)}
                      title={r ? 'Show what happened' : undefined}
                    >
                      <span className="font-medium">{t.name}</span>
                      {queued && <span className="ml-2 text-[12px] text-muted">waiting</span>}
                      <span className="block text-[13px] text-muted">{t.description || t.request}</span>
                    </button>
                    {!running && !t.errors.length && (
                      <Button size="sm" variant="ghost" icon={<Play size={12} />} disabled={busy} onClick={() => void start(t.name)}>
                        Run
                      </Button>
                    )}
                  </div>
                  {t.errors.length > 0 && (
                    <ul className="mt-2 list-disc space-y-0.5 pl-9 text-[12.5px] text-danger">
                      {t.errors.map((e) => (
                        <li key={e}>{e}</li>
                      ))}
                    </ul>
                  )}
                  <Collapse open={!!r && expanded === t.name}>{r && <TestResultView r={r} />}</Collapse>
                </li>
              );
            })}
          </ul>
        )}
      </div>
    </Modal>
  );
}

// ─── A plugin ───────────────────────────────────────────────────────────────

function PluginCard({
  p,
  onReview,
  onEditSkill,
  onViewSkill,
  onTests,
}: {
  p: PluginInfo;
  onReview: () => void;
  onEditSkill: (name: string) => void;
  onViewSkill: (name: string) => void;
  onTests: () => void;
}) {
  const testRun = useDot((s) => s.pluginTests[p.name]);
  const [busy, setBusy] = useState(false);
  const [test, setTest] = useState<{ ok: boolean; message: string } | null>(null);
  const turnOff = async () => {
    setBusy(true);
    try {
      upsertPlugin((await post<{ plugin: PluginInfo }>(`/api/plugins/${encodeURIComponent(p.name)}/enable`, { on: false })).plugin);
      setTest(null);
    } catch (e) {
      localNotice('warning', 'Couldn’t turn it off', errText(e));
    } finally {
      setBusy(false);
    }
  };
  const runTest = async () => {
    setBusy(true);
    setTest(null);
    try {
      setTest(await post<{ ok: boolean; message: string }>(`/api/plugins/${encodeURIComponent(p.name)}/test`));
    } catch (e) {
      setTest({ ok: false, message: errText(e) });
    } finally {
      setBusy(false);
    }
  };
  const removeSkill = async (name: string) => {
    if (!window.confirm(`Delete the skill "${name}"?`)) return;
    try {
      upsertPlugin((await del<{ plugin: PluginInfo }>(`/api/skills/${encodeURIComponent(name)}`)).plugin);
    } catch (e) {
      localNotice('warning', 'Couldn’t delete the skill', errText(e));
    }
  };

  return (
    <motion.div layout initial={{ opacity: 0, y: 6 }} animate={{ opacity: 1, y: 0 }} transition={quick} className="rounded-2xl border border-line px-5 py-4">
      <div className="flex flex-wrap items-start gap-3">
        <span className="mt-0.5 flex size-9 shrink-0 items-center justify-center rounded-xl bg-hover text-muted">{p.editable ? <Sparkles size={17} /> : <Puzzle size={17} />}</span>
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-[15px] font-semibold">{p.title}</span>
            {p.version && <span className="text-[12px] text-muted">v{p.version}</span>}
            <StatusChip p={p} />
          </div>
          <p className="mt-0.5 text-[13.5px] text-muted">
            {p.description || 'No description.'}
            {p.author ? ` By ${p.author}.` : ''}
          </p>
        </div>
        <div className="flex shrink-0 items-center gap-1.5">
          {p.tests > 0 && p.status !== 'invalid' && (
            <Button
              size="sm"
              variant="ghost"
              icon={testRun?.running ? <LoaderCircle size={13} className="animate-spin" /> : <FlaskConical size={13} />}
              onClick={onTests}
              title="Try its skills in a simulated run"
            >
              Tests
            </Button>
          )}
          {p.status === 'on' && (p.hasCode || p.skills.length > 0) && (
            <Button size="sm" disabled={busy} icon={<RefreshCw size={13} className={busy ? 'animate-spin' : undefined} />} onClick={() => void runTest()}>
              Test
            </Button>
          )}
          {!p.editable && p.status !== 'invalid' && <ShareButton kind="plugin" name={p.name} />}
          {p.status === 'on' ? (
            <Button size="sm" variant="ghost" disabled={busy} onClick={() => void turnOff()}>
              Turn off
            </Button>
          ) : p.status !== 'invalid' ? (
            <Button size="sm" variant="primary" onClick={onReview}>
              {p.status === 'changed' ? 'Review again' : 'Review & turn on'}
            </Button>
          ) : null}
        </div>
      </div>

      <AnimatePresence>
        {test && (
          <motion.p
            initial={{ opacity: 0, height: 0 }}
            animate={{ opacity: 1, height: 'auto' }}
            exit={{ opacity: 0, height: 0 }}
            className={clsx('mt-3 rounded-xl px-3 py-2 text-[13px] whitespace-pre-wrap', test.ok ? 'bg-ok/10 text-ok' : 'bg-danger/10 text-danger')}
          >
            {test.message}
          </motion.p>
        )}
      </AnimatePresence>

      {p.errors.length > 0 && (
        <div className="mt-3 rounded-xl bg-danger/8 px-3 py-2.5 text-[13px] text-danger">
          <div className="mb-1 flex items-center gap-1.5 font-medium">
            <CircleAlert size={14} /> Fix these in the plugin’s files
          </div>
          <ul className="list-disc space-y-0.5 pl-5">
            {p.errors.map((e) => (
              <li key={e} className="whitespace-pre-wrap">
                {e}
              </li>
            ))}
          </ul>
        </div>
      )}
      {p.lastError && p.status === 'on' && !test && <p className="mt-3 rounded-xl bg-warn/10 px-3 py-2 text-[13px] text-warn">Last error: {p.lastError}</p>}

      {p.tools.length > 0 && (
        <div className="mt-4">
          <div className="mb-1.5 flex items-center gap-1.5 text-[12px] font-medium tracking-wide text-muted uppercase">
            <Wrench size={12} /> Tools
          </div>
          <ul className="space-y-1.5">
            {p.tools.map((t) => (
              <li key={t.name} className="flex flex-wrap items-start gap-2 text-[13.5px]">
                <span title={APPROVAL[t.approval].hint}>
                  <Chip tone={APPROVAL[t.approval].tone}>{APPROVAL[t.approval].label}</Chip>
                </span>
                <span className="min-w-0 flex-1 text-fg/85">{t.description}</span>
              </li>
            ))}
          </ul>
        </div>
      )}

      {p.skills.length > 0 && (
        <div className="mt-4">
          <div className="mb-1.5 flex items-center gap-1.5 text-[12px] font-medium tracking-wide text-muted uppercase">
            <Sparkles size={12} /> Skills
          </div>
          <ul className="space-y-1">
            {p.skills.map((s) => (
              <li key={s.name} className="group flex items-start gap-2 text-[13.5px]">
                <button type="button" onClick={() => onViewSkill(s.name)} className="min-w-0 flex-1 rounded-lg px-1 py-0.5 text-left hover:bg-hover" title="Show the steps">
                  <span className="font-medium">{s.name}</span>
                  <span className="text-muted">: {s.description}</span>
                </button>
                {p.editable && (
                  <span className="flex shrink-0 gap-0.5 opacity-60 group-hover:opacity-100">
                    <ShareButton small kind="skill" name={s.name} plugin={p.name} />
                    <button type="button" aria-label={`Edit ${s.name}`} title="Edit" onClick={() => onEditSkill(s.name)} className="rounded-md p-1 text-muted hover:bg-hover hover:text-fg">
                      <Pencil size={13} />
                    </button>
                    <button type="button" aria-label={`Delete ${s.name}`} title="Delete" onClick={() => void removeSkill(s.name)} className="rounded-md p-1 text-muted hover:bg-hover hover:text-danger">
                      <Trash2 size={13} />
                    </button>
                  </span>
                )}
              </li>
            ))}
          </ul>
        </div>
      )}

      {p.status === 'on' && p.secrets.length > 0 && (
        <div className="mt-4 space-y-3 rounded-xl border border-line px-4 py-3">
          {p.missingSecrets.length > 0 && <p className="text-[13px] text-warn">Its tools stay off until you add {p.missingSecrets.length === 1 ? 'this key' : 'these keys'}.</p>}
          {p.secrets.map((s) => (
            <SecretRow key={s.key} plugin={p} s={s} />
          ))}
          <p className="text-[12px] text-muted">Keys are kept in Windows Credential Manager. Only this plugin can read them.</p>
        </div>
      )}

      {(p.network.length > 0 || p.warnings.length > 0) && (
        <div className="mt-4 space-y-1 text-[12.5px] text-muted">
          {p.network.length > 0 && (
            <div className="flex items-start gap-1.5">
              <Globe size={13} className="mt-0.5 shrink-0" /> Talks to {p.network.join(', ')}
            </div>
          )}
          {p.warnings.map((w) => (
            <div key={w} className="flex items-start gap-1.5">
              <CircleAlert size={13} className="mt-0.5 shrink-0" /> {w}
            </div>
          ))}
        </div>
      )}
      <div className="mt-3 truncate font-mono text-[11.5px] text-muted/80" title={p.folder}>
        {p.folder}
      </div>
    </motion.div>
  );
}

// ─── Page ───────────────────────────────────────────────────────────────────

export function PluginsView() {
  const snap = useDot((s) => s.plugins);
  const [review, setReview] = useState<string | null>(null);
  const [editor, setEditor] = useState<{ open: boolean; initial: (SkillInput & { previous?: string }) | null }>({ open: false, initial: null });
  const [viewing, setViewing] = useState<SkillSource | null>(null);
  const [agent, setAgent] = useState(false);
  const [reloading, setReloading] = useState(false);
  const [testing, setTesting] = useState<string | null>(null);

  const reviewing = snap?.plugins.find((p) => p.name === review) ?? null;
  const testingPlugin = snap?.plugins.find((p) => p.name === testing) ?? null;

  const loadSkill = async (plugin: string, name: string) => (await api<{ skill: SkillSource }>(`/api/plugins/${encodeURIComponent(plugin)}/skills/${encodeURIComponent(name)}`)).skill;

  const reload = async () => {
    setReloading(true);
    try {
      setPlugins(await post<PluginsSnapshot>('/api/plugins/reload'));
    } catch (e) {
      localNotice('warning', 'Couldn’t read the plugins folder', errText(e));
    } finally {
      setReloading(false);
    }
  };

  const plugins = snap?.plugins ?? [];
  return (
    <div className="h-full overflow-y-auto">
      <div className="mx-auto max-w-[860px] px-6 py-8">
        <ViewHeader
          title="Plugins & skills"
          subtitle="Teach Clara new skills, or connect apps it doesn’t support yet."
          actions={
            <>
              <Button variant="primary" icon={<Plus size={15} />} onClick={() => setEditor({ open: true, initial: null })}>
                New skill
              </Button>
              <Button icon={<Bot size={15} />} onClick={() => setAgent(true)}>
                Make one with AI
              </Button>
              <ImportShareButton />
              <Button variant="ghost" icon={<FolderOpen size={15} />} onClick={() => void post('/api/plugins/open-folder').catch((e) => localNotice('warning', 'Couldn’t open the folder', errText(e)))}>
                Open folder
              </Button>
              <Button variant="ghost" aria-label="Check the folder again" title="Check the folder again" disabled={reloading} onClick={() => void reload()}>
                <RefreshCw size={15} className={reloading ? 'animate-spin' : undefined} />
              </Button>
            </>
          }
        />

        {!snap ? (
          <div className="space-y-3">
            <Skeleton className="h-28 w-full rounded-2xl" />
            <Skeleton className="h-28 w-full rounded-2xl" />
          </div>
        ) : plugins.length === 0 ? (
          <div className="rounded-2xl border border-dashed border-line">
            <EmptyState
              icon={<Puzzle size={22} />}
              title="No plugins yet"
              body={
                <>
                  Write a skill here, or have an AI coding agent build a plugin for you. Plugins live in{' '}
                  <span className="font-mono text-[12.5px] break-all">{snap.dir}</span>, which also has a guide and examples.
                </>
              }
            />
          </div>
        ) : (
          <div className="space-y-3">
            {plugins.map((p) => (
              <PluginCard
                key={`${p.name}@${p.dirName}`}
                p={p}
                onReview={() => setReview(p.name)}
                onTests={() => setTesting(p.name)}
                onViewSkill={(name) => void loadSkill(p.name, name).then(setViewing).catch((e) => localNotice('warning', 'Couldn’t open the skill', errText(e)))}
                onEditSkill={(name) =>
                  void loadSkill(p.name, name)
                    .then((s) => setEditor({ open: true, initial: { name: s.name, description: s.description, instructions: s.instructions, previous: s.name } }))
                    .catch((e) => localNotice('warning', 'Couldn’t open the skill', errText(e)))
                }
              />
            ))}
          </div>
        )}

        {snap && (
          <p className="mt-6 text-[12.5px] text-muted">
            New plugins in <span className="font-mono text-[12px] break-all">{snap.dir}</span> show up here by themselves. A plugin does nothing until you review it and
            turn it on, and it turns off again if its files change.
          </p>
        )}
      </div>

      <ReviewModal plugin={reviewing} onClose={() => setReview(null)} />
      <SkillEditor open={editor.open} initial={editor.initial} onClose={() => setEditor({ open: false, initial: null })} />
      <SkillViewer src={viewing} onClose={() => setViewing(null)} />
      <AgentPromptModal open={agent} onClose={() => setAgent(false)} dir={snap?.dir ?? ''} devTests={!!snap?.devTests} />
      <TestsModal plugin={testingPlugin} onClose={() => setTesting(null)} />
    </div>
  );
}
