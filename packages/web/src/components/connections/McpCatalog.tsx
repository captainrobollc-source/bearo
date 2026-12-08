import { useEffect, useState, type ReactNode } from 'react';
import { BookOpen, Check, CheckSquare, Clock, CloudSun, Code, Coins, ExternalLink, FileText, Globe, House, LayoutGrid, Library, Loader2, MapPin, Search, ShieldAlert, Video, Zap } from 'lucide-react';
import type { McpCatalogEntry, McpCatalogInstall } from '@dot/shared';
import clsx from 'clsx';
import { api, post } from '../../lib/api';
import { useDot } from '../../store';
import { ProfileDot } from '../pills';
import { Button, Chip, Input, Modal, Toggle } from '../ui';
import { ErrorNote, Field } from './ConnectFlow';

const ICON: Record<string, (s: number) => ReactNode> = {
  github: (s) => <Code size={s} />,
  notion: (s) => <FileText size={s} />,
  todoist: (s) => <CheckSquare size={s} />,
  'google-maps': (s) => <MapPin size={s} />,
  'brave-search': (s) => <Search size={s} />,
  exa: (s) => <Globe size={s} />,
  'home-assistant': (s) => <House size={s} />,
  obsidian: (s) => <BookOpen size={s} />,
  'youtube-transcript': (s) => <Video size={s} />,
  time: (s) => <Clock size={s} />,
  weather: (s) => <CloudSun size={s} />,
  context7: (s) => <Library size={s} />,
  zapier: (s) => <Zap size={s} />,
  trello: (s) => <LayoutGrid size={s} />,
};

function Mark({ id, size = 34 }: { id: string; size?: number }) {
  return (
    <span aria-hidden className="inline-flex shrink-0 items-center justify-center rounded-[28%] border border-line bg-elevated text-fg" style={{ width: size, height: size }}>
      {(ICON[id] ?? ((s: number) => <Globe size={s} />))(Math.round(size * 0.5))}
    </span>
  );
}

const errText = (e: unknown) => (e instanceof Error ? e.message : 'Something went wrong');

export function InstallModal({ entry, onClose }: { entry: McpCatalogEntry; onClose: () => void }) {
  const profiles = useDot((s) => s.profiles);
  const keyed = entry.fields.some((f) => f.secret);
  // A server holding one of your keys starts in one profile only (the one it belongs in, e.g. Business, else your main
  // one); keyless ones are everyone's.
  const hint = entry.profileHint?.toLowerCase();
  const hinted = hint ? profiles.find((p) => p.id.toLowerCase() === hint || p.name.toLowerCase() === hint) : undefined;
  const [scope, setScope] = useState<string[]>(() => (keyed ? [hinted?.id ?? profiles.find((p) => p.isDefault)?.id ?? profiles[0]?.id ?? ''].filter(Boolean) : []));
  const [values, setValues] = useState<Record<string, string>>(() => Object.fromEntries(entry.fields.map((f) => [f.key, f.defaultValue ?? ''])));
  const [readOnly, setReadOnly] = useState(false);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const missing = entry.fields.some((f) => f.required && !values[f.key]?.trim());

  const add = async () => {
    setBusy(true);
    setErr(null);
    try {
      const body: McpCatalogInstall = { values, readOnly, profiles: scope };
      await post(`/api/mcp/catalog/${encodeURIComponent(entry.id)}`, body);
      onClose();
    } catch (e) {
      setErr(errText(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal open onClose={onClose} title={`Add ${entry.name}`} width={540}>
      <form
        className="grid gap-4"
        onSubmit={(e) => {
          e.preventDefault();
          void add();
        }}
      >
        <div className="-mt-1 flex items-center gap-3">
          <Mark id={entry.id} size={40} />
          <div className="min-w-0 flex-1 text-[13px] text-muted">
            {entry.tagline} · {entry.transport === 'stdio' ? 'runs on this computer' : 'remote server'}
            {entry.docsUrl && (
              <>
                {' · '}
                <a href={entry.docsUrl} target="_blank" rel="noreferrer noopener" className="inline-flex items-center gap-1 text-fg underline underline-offset-2 hover:opacity-80">
                  About it <ExternalLink size={11} />
                </a>
              </>
            )}
          </div>
        </div>
        {entry.fields.length === 0 && <p className="text-[13px] text-muted">Nothing to fill in — it needs no account or key.</p>}
        {entry.fields.map((f) => (
          <Field
            key={f.key}
            label={f.label}
            hint={
              f.help || f.helpUrl ? (
                <>
                  {f.help}
                  {f.helpUrl && (
                    <>
                      {f.help ? ' ' : ''}
                      <a href={f.helpUrl} target="_blank" rel="noreferrer noopener" className="inline-flex items-center gap-1 text-fg underline underline-offset-2 hover:opacity-80">
                        Get it here <ExternalLink size={11} />
                      </a>
                    </>
                  )}
                </>
              ) : undefined
            }
          >
            <Input
              type={f.secret ? 'password' : 'text'}
              value={values[f.key] ?? ''}
              placeholder={f.placeholder ?? ''}
              onChange={(e) => setValues({ ...values, [f.key]: e.target.value })}
              autoComplete="off"
              spellCheck={false}
              className={f.secret || f.kind !== 'arg' ? 'font-mono text-[12.5px]' : undefined}
            />
          </Field>
        ))}
        {entry.readOnlyLabel && (
          <div className="flex items-center justify-between gap-3 rounded-xl border border-line px-3.5 py-2.5">
            <span className="text-[13.5px]">{entry.readOnlyLabel}</span>
            <Toggle checked={readOnly} onChange={setReadOnly} label="Read-only" />
          </div>
        )}
        {profiles.length > 1 && (
          <Field label="Available in" hint={keyed ? 'Keys stay with the profiles you pick. None selected = every profile.' : 'None selected = every profile.'}>
            <div className="flex flex-wrap gap-1.5">
              {profiles.map((p) => {
                const on = scope.includes(p.id);
                return (
                  <button
                    key={p.id}
                    type="button"
                    onClick={() => setScope(on ? scope.filter((x) => x !== p.id) : [...scope, p.id])}
                    className={clsx('inline-flex h-8 items-center gap-1.5 rounded-full border px-3 text-[13px]', on ? 'border-line-strong bg-active' : 'border-line text-muted hover:bg-hover')}
                  >
                    <ProfileDot color={p.color} /> {p.name}
                  </button>
                );
              })}
            </div>
          </Field>
        )}
        {(entry.risk || entry.cost) && (
          <div className="grid gap-1.5 rounded-xl bg-hover/60 px-3.5 py-2.5 text-[12.5px] leading-snug text-muted">
            {entry.risk && (
              <div className="flex items-start gap-2">
                <ShieldAlert size={14} className="mt-px shrink-0" /> <span>{entry.risk}</span>
              </div>
            )}
            {entry.cost && (
              <div className="flex items-start gap-2">
                <Coins size={14} className="mt-px shrink-0" /> <span>{entry.cost}</span>
              </div>
            )}
          </div>
        )}
        <p className="text-[12.5px] leading-snug text-muted">Tools that only read run on their own; anything that changes something asks you first. Keys are stored in your OS keychain.</p>
        {err && <ErrorNote message={err} />}
        <div className="flex justify-end gap-2">
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button type="submit" variant="primary" disabled={busy || missing} icon={busy ? <Loader2 size={14} className="animate-spin" /> : undefined}>
            {busy ? 'Adding…' : `Add ${entry.name}`}
          </Button>
        </div>
      </form>
    </Modal>
  );
}

/** One-click servers: pick one, paste its key, done. */
export function McpCatalog() {
  const servers = useDot((s) => s.workspace.mcpServers);
  const [catalog, setCatalog] = useState<McpCatalogEntry[] | null>(null);
  const [picked, setPicked] = useState<McpCatalogEntry | null>(null);
  const installed = new Set(servers.map((s) => s.catalog).filter(Boolean));

  useEffect(() => {
    let live = true;
    api<{ catalog: McpCatalogEntry[] }>('/api/mcp/catalog')
      .then((r) => live && setCatalog(r.catalog))
      .catch(() => live && setCatalog([]));
    return () => {
      live = false;
    };
  }, []);

  if (!catalog?.length) return null;
  return (
    <div className="mb-3">
      <div className="mb-2 px-1 text-[12.5px] font-medium text-muted">Add in one click</div>
      <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
        {catalog.map((e) => {
          const on = installed.has(e.id);
          return (
            <button
              key={e.id}
              type="button"
              onClick={() => setPicked(e)}
              className="flex items-center gap-3 rounded-xl border border-line px-3 py-2.5 text-left hover:bg-hover"
            >
              <Mark id={e.id} size={30} />
              <span className="min-w-0 flex-1">
                <span className="block truncate text-[13.5px] font-medium">{e.name}</span>
                <span className="block truncate text-[12px] text-muted">{e.tagline}</span>
              </span>
              {on ? (
                <Chip tone="ok">
                  <Check size={11} /> Added
                </Chip>
              ) : e.fields.some((f) => f.required) ? null : (
                <Chip>No key</Chip>
              )}
            </button>
          );
        })}
      </div>
      {picked && <InstallModal key={picked.id} entry={picked} onClose={() => setPicked(null)} />}
    </div>
  );
}
