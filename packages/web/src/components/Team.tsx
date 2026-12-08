import { useCallback, useEffect, useState, type ReactNode } from 'react';
import { Bug, Download, ExternalLink, RefreshCw, Send } from 'lucide-react';
import type { ReportsInput, ReportsStatus, UpdateStatus } from '@dot/shared';
import { api, patch, post } from '../lib/api';
import { relativeTime } from '../lib/format';
import { useNow } from '../lib/hooks';
import { localNotice } from '../store';
import { Button, Input, Textarea, Toggle } from './ui';

const errText = (e: unknown) => (e instanceof Error ? e.message : 'Something went wrong');

export function TeamRow({ label, hint, children }: { label: string; hint?: ReactNode; children?: ReactNode }) {
  return (
    <div className="flex flex-wrap items-center gap-x-6 gap-y-2 border-b border-line px-4 py-3.5 last:border-b-0">
      <div className="min-w-[200px] flex-1">
        <div className="text-[14px]">{label}</div>
        {hint && <div className="text-[12.5px] leading-snug text-muted">{hint}</div>}
      </div>
      {children && <div className="flex items-center gap-2">{children}</div>}
    </div>
  );
}

// ─── Updates ────────────────────────────────────────────────────────────────

export function useUpdates() {
  const [u, setU] = useState<UpdateStatus | null>(null);
  const load = useCallback(() => api<UpdateStatus>('/api/updates').then(setU).catch(() => undefined), []);
  useEffect(() => {
    void load();
    const t = window.setInterval(() => void load(), 15_000);
    return () => window.clearInterval(t);
  }, [load]);
  return { u, setU, load };
}

export function UpdatesRows() {
  const { u, setU } = useUpdates();
  const now = useNow(true);
  const [busy, setBusy] = useState(false);
  const run = async (fn: () => Promise<UpdateStatus>, done?: (r: UpdateStatus) => string | null) => {
    setBusy(true);
    try {
      const r = await fn();
      setU(r);
      const msg = done?.(r);
      if (msg) localNotice('info', msg);
    } catch (e) {
      localNotice('warning', 'Update', errText(e));
    } finally {
      setBusy(false);
    }
  };
  if (!u) return <TeamRow label="Updates" hint="Checking…" />;
  if (!u.available)
    return <TeamRow label="Updates" hint="This copy wasn’t installed from GitHub with git, so Clara can’t update herself. The installer in the README sets that up." />;
  const last = u.lastUpdate;
  return (
    <>
      <TeamRow
        label="Update automatically"
        hint="Checks GitHub every few hours and installs new versions when Clara is idle. If a new version doesn’t start, she goes back to the one she had."
      >
        <Toggle checked={u.auto} label="Update automatically" disabled={busy} onChange={(auto) => void run(() => patch<UpdateStatus>('/api/updates', { auto }))} />
      </TeamRow>
      <TeamRow
        label={u.behind ? `${u.behind} new change${u.behind === 1 ? '' : 's'} on GitHub` : 'Up to date'}
        hint={
          <>
            This copy: <span className="font-mono">{u.version ?? '?'}</span>
            {u.checkedAt ? ` · checked ${relativeTime(u.checkedAt, now)}` : ''}
            {u.state === 'installing' && ' · installing now'}
            {u.blocked && (
              <>
                <br />
                {u.blocked}
              </>
            )}
            {u.lastError && (
              <>
                <br />
                Last check: {u.lastError}
              </>
            )}
          </>
        }
      >
        <Button
          size="sm"
          disabled={busy || u.state !== 'idle'}
          icon={<RefreshCw size={14} className={busy ? 'animate-spin' : undefined} />}
          onClick={() => void run(() => post<UpdateStatus>('/api/updates/check'), (r) => (r.behind ? null : 'Clara is up to date'))}
        >
          Check now
        </Button>
        {u.behind > 0 && (
          <Button
            size="sm"
            variant="primary"
            disabled={busy || u.state !== 'idle'}
            icon={<Download size={14} />}
            onClick={() => void run(() => post<UpdateStatus>('/api/updates/install'), () => 'Installing the update; Clara will restart')}
          >
            Install now
          </Button>
        )}
      </TeamRow>
      {last && (
        <TeamRow
          label={last.ok ? `Last update ${relativeTime(last.at, now)}` : `Last update failed ${relativeTime(last.at, now)}`}
          hint={
            last.ok
              ? last.changes.length
                ? last.changes.slice(0, 6).map((c, i) => <div key={i}>• {c}</div>)
                : `${last.from} → ${last.to}`
              : last.error
          }
        />
      )}
    </>
  );
}

// ─── Error reports ──────────────────────────────────────────────────────────

export function ReportsRows({ compact = false }: { compact?: boolean }) {
  const [r, setR] = useState<ReportsStatus | null>(null);
  const [name, setName] = useState('');
  const [repo, setRepo] = useState('');
  const [token, setToken] = useState('');
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);
  const now = useNow(true);

  useEffect(() => {
    void api<ReportsStatus>('/api/reports')
      .then((x) => {
        setR(x);
        setName(x.name ?? '');
        setRepo(x.repo ?? '');
      })
      .catch(() => undefined);
  }, []);

  const save = async (body: ReportsInput, ok?: string) => {
    setBusy(true);
    try {
      const x = await api<ReportsStatus>('/api/reports', { method: 'PUT', body });
      setR(x);
      setToken('');
      if (ok) localNotice('success', ok);
    } catch (e) {
      localNotice('warning', 'Error reports', errText(e));
    } finally {
      setBusy(false);
    }
  };
  const send = async (withNote: boolean) => {
    setBusy(true);
    try {
      const res = await post<{ url: string | null }>('/api/reports/send', withNote ? { note } : {});
      localNotice('success', withNote ? 'Report sent' : 'Test report sent', res.url);
      if (withNote) setNote('');
      setR(await api<ReportsStatus>('/api/reports'));
    } catch (e) {
      localNotice('warning', 'Couldn’t send the report', errText(e));
    } finally {
      setBusy(false);
    }
  };

  if (!r) return <TeamRow label="Error reports" hint="Loading…" />;
  const changed = name !== (r.name ?? '') || repo !== (r.repo ?? '') || token !== '';
  return (
    <>
      <TeamRow
        label="Send error reports to the team"
        hint="Each new kind of error is filed as an issue in your team’s private GitHub repo, so you both see problems on either computer. Only the error and Clara’s version are sent, cleaned first: never chats, emails, page text, files or keys."
      >
        <Toggle checked={r.enabled} label="Send error reports" disabled={busy || (!r.enabled && (!r.repo || !r.tokenSet || changed))} onChange={(enabled) => void save({ enabled }, enabled ? 'Error reports are on' : 'Error reports are off')} />
      </TeamRow>
      <div className="space-y-2.5 border-b border-line px-4 py-3.5 last:border-b-0">
        <label className="block text-[12.5px] text-muted">
          Your name (on the reports)
          <Input className="mt-1" value={name} maxLength={60} placeholder="e.g. Sam" onChange={(e) => setName(e.target.value)} />
        </label>
        <label className="block text-[12.5px] text-muted">
          Private repo (owner/name)
          <Input className="mt-1 font-mono" value={repo} placeholder="yourname/clara-reports" onChange={(e) => setRepo(e.target.value)} />
        </label>
        <label className="block text-[12.5px] text-muted">
          GitHub token{r.tokenSet ? ' (saved; type a new one to replace it)' : ''}
          <Input className="mt-1 font-mono" type="password" autoComplete="off" value={token} placeholder={r.tokenSet ? '••••••••' : 'github_pat_…'} onChange={(e) => setToken(e.target.value)} />
        </label>
        {!compact && (
          <p className="text-[12px] leading-snug text-muted">
            Make the token at{' '}
            <a className="underline" href="https://github.com/settings/personal-access-tokens/new" target="_blank" rel="noreferrer">
              GitHub → Fine-grained tokens <ExternalLink size={11} className="inline" />
            </a>
            : only that repo, with Issues set to Read and write. Clara keeps it in Windows’ credential store.
          </p>
        )}
        <div className="flex flex-wrap gap-2 pt-1">
          <Button size="sm" variant="primary" disabled={busy || !changed} onClick={() => void save({ name, repo, ...(token ? { token } : {}) }, 'Saved')}>
            Save
          </Button>
          <Button size="sm" disabled={busy || changed || !r.repo || !r.tokenSet} icon={<Send size={14} />} onClick={() => void send(false)}>
            Send a test report
          </Button>
        </div>
        {r.lastError && <p className="text-[12.5px] text-warn">Last try: {r.lastError}</p>}
      </div>
      {!compact && r.repo && r.tokenSet && (
        <div className="space-y-2 border-b border-line px-4 py-3.5 last:border-b-0">
          <div className="text-[14px]">Report a problem</div>
          <Textarea rows={3} aria-label="What went wrong" value={note} maxLength={2000} placeholder="What went wrong? Recent warnings and errors (cleaned) go along with it." onChange={(e) => setNote(e.target.value)} />
          <Button size="sm" disabled={busy || !note.trim()} icon={<Bug size={14} />} onClick={() => void send(true)}>
            Send report
          </Button>
        </div>
      )}
      {!compact && r.recent.length > 0 && (
        <TeamRow
          label="Sent lately"
          hint={
            <span className="block space-y-0.5">
              {r.recent.slice(0, 5).map((x) => (
                <span key={`${x.at}-${x.title}`} className="block">
                  {relativeTime(x.at, now)} ·{' '}
                  {x.url ? (
                    <a className="underline" href={x.url} target="_blank" rel="noreferrer">
                      {x.title}
                    </a>
                  ) : (
                    x.title
                  )}
                </span>
              ))}
            </span>
          }
        />
      )}
    </>
  );
}
