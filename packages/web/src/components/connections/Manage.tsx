import { useState } from 'react';
import { ChevronRight, KeyRound, Loader2, Pencil, Plus, RefreshCw, Share2, Star, Trash2, X } from 'lucide-react';
import { motion } from 'framer-motion';
import type { ConnectorStatus, McpServerInfo, McpServerInput, Profile, SavedLogin, Settings } from '@dot/shared';
import clsx from 'clsx';
import { api, del, patch, post } from '../../lib/api';
import { localNotice, store, useDot } from '../../store';
import { ProfileDot } from '../pills';
import { Button, Chip, Collapse, IconButton, Input, Modal, Segmented, Textarea, Toggle, spring } from '../ui';
import { ErrorNote, Field, ProfileSelect } from './ConnectFlow';
import { McpCatalog } from './McpCatalog';
import { ImportShareButton, shareItem } from '../Share';
import { ProviderMark } from './providers';

const errText = (e: unknown) => (e instanceof Error ? e.message : 'Something went wrong');

// ─── Saved logins ───────────────────────────────────────────────────────────

function LoginModal({ open, onClose, editing }: { open: boolean; onClose: () => void; editing: { profileId: string; login: SavedLogin } | null }) {
  const profiles = useDot((s) => s.profiles);
  const [profileId, setProfileId] = useState(editing?.profileId ?? profiles.find((p) => p.isDefault)?.id ?? profiles[0]?.id ?? '');
  const [name, setName] = useState(editing?.login.name ?? '');
  const [username, setUsername] = useState(editing?.login.username ?? '');
  const [value, setValue] = useState('');
  const [sites, setSites] = useState(editing?.login.domains.join(', ') ?? '');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  const save = async () => {
    setBusy(true);
    setErr(null);
    try {
      await api(`/api/profiles/${encodeURIComponent(profileId)}/logins/${encodeURIComponent(name.trim())}`, {
        method: 'PUT',
        body: { value: value || undefined, username: username.trim(), domains: sites.split(/[\s,]+/).filter(Boolean), create: !editing },
      });
      onClose();
    } catch (e) {
      setErr(errText(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal open={open} onClose={onClose} title={editing ? `Edit ${editing.login.name}` : 'Add a saved login'} width={500}>
      <form
        className="grid gap-4"
        onSubmit={(e) => {
          e.preventDefault();
          void save();
        }}
      >
        <p className="-mt-1 text-[13px] leading-snug text-muted">
          Clara can type these into a website’s sign-in form for you. The AI only sees the login’s name: your password goes straight from your keychain into the page.
        </p>
        {!editing && <ProfileSelect value={profileId} onChange={setProfileId} />}
        {!editing && (
          <Field label="Name" hint="What Clara calls it, e.g. amazon or school-portal">
            <Input autoFocus value={name} placeholder="amazon" onChange={(e) => setName(e.target.value)} spellCheck={false} />
          </Field>
        )}
        <Field label="Username or email" hint="Optional. Leave blank if the site only asks for a password.">
          <Input value={username} placeholder="you@gmail.com" onChange={(e) => setUsername(e.target.value)} autoComplete="off" spellCheck={false} />
        </Field>
        <Field label="Password" hint={editing ? 'Leave blank to keep the saved password.' : 'Or a 1Password reference like op://Private/Amazon/password'}>
          <Input type="password" value={value} placeholder={editing ? '••••••••••' : ''} onChange={(e) => setValue(e.target.value)} autoComplete="off" className="font-mono text-[13px]" />
        </Field>
        <Field label="Only on these sites" hint="Clara fills it here without asking; anywhere else it asks you first.">
          <Input value={sites} placeholder="amazon.com, *.amazon.com" onChange={(e) => setSites(e.target.value)} spellCheck={false} />
        </Field>
        {err && <ErrorNote message={err} />}
        <div className="flex justify-end gap-2">
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button type="submit" variant="primary" disabled={busy || !name.trim() || (!editing && !value) || !sites.trim()} icon={busy ? <Loader2 size={14} className="animate-spin" /> : undefined}>
            Save
          </Button>
        </div>
      </form>
    </Modal>
  );
}

export function SavedLogins() {
  const profiles = useDot((s) => s.profiles);
  const logins = useDot((s) => s.workspace.logins);
  const [modal, setModal] = useState<{ open: boolean; editing: { profileId: string; login: SavedLogin } | null; key: number }>({ open: false, editing: null, key: 0 });
  const rows = profiles.flatMap((p) => (logins[p.id] ?? []).map((l) => ({ p, l })));
  const open = (editing: { profileId: string; login: SavedLogin } | null) => setModal((m) => ({ open: true, editing, key: m.key + 1 }));

  const remove = async (p: Profile, l: SavedLogin) => {
    if (!window.confirm(`Forget the saved login “${l.name}”?`)) return;
    try {
      await del(`/api/profiles/${encodeURIComponent(p.id)}/logins/${encodeURIComponent(l.name)}`);
    } catch (e) {
      localNotice('warning', 'Not removed', errText(e));
    }
  };

  return (
    <>
      <div className="rounded-2xl border border-line">
        {rows.length === 0 ? (
          <div className="flex items-center gap-3 px-4 py-3.5 text-[13.5px] text-muted">
            <KeyRound size={16} className="shrink-0" />
            <span className="flex-1">No saved logins yet. Add one so Clara can sign in to sites like your school portal or Amazon.</span>
          </div>
        ) : (
          rows.map(({ p, l }) => (
            <div key={`${p.id}/${l.name}`} className="flex flex-wrap items-center gap-3 border-b border-line px-4 py-2.5 last:border-b-0">
              <span className="flex size-8 shrink-0 items-center justify-center rounded-xl bg-hover text-muted">
                <KeyRound size={15} />
              </span>
              <div className="min-w-0 flex-1">
                <div className="flex items-center gap-2">
                  <span className="truncate font-mono text-[13px]">{l.name}</span>
                  {profiles.length > 1 && (
                    <span className="inline-flex items-center gap-1 text-[12px] text-muted">
                      <ProfileDot color={p.color} /> {p.name}
                    </span>
                  )}
                </div>
                <div className="truncate text-[12.5px] text-muted">
                  {[
                    l.username ? (l.username.startsWith('op://') ? 'Username from 1Password' : l.username) : 'Password only',
                    l.domains.length ? `only on ${l.domains.join(', ')}` : 'any site (asks first)',
                  ].join(' · ')}
                </div>
              </div>
              {l.source === '1password' && <Chip>1Password</Chip>}
              <IconButton size="sm" label="Edit" onClick={() => open({ profileId: p.id, login: l })}>
                <Pencil size={14} />
              </IconButton>
              <IconButton size="sm" label="Remove" onClick={() => void remove(p, l)}>
                <Trash2 size={14} />
              </IconButton>
            </div>
          ))
        )}
      </div>
      <div className="mt-2.5 px-1">
        <Button size="sm" variant="ghost" icon={<Plus size={14} />} onClick={() => open(null)}>
          Add saved login
        </Button>
      </div>
      <LoginModal key={modal.key} open={modal.open} editing={modal.editing} onClose={() => setModal((m) => ({ ...m, open: false }))} />
    </>
  );
}

// ─── MCP servers ────────────────────────────────────────────────────────────

/** Split a command line into words, honoring quotes (no escape processing, so Windows paths survive). */
export function splitCommand(s: string): string[] {
  const out: string[] = [];
  let cur = '';
  let quote: string | null = null;
  let started = false;
  for (const ch of s) {
    if (quote) {
      if (ch === quote) quote = null;
      else cur += ch;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
      started = true;
    } else if (/\s/.test(ch)) {
      if (started || cur) out.push(cur);
      cur = '';
      started = false;
    } else cur += ch;
  }
  if (started || cur) out.push(cur);
  return out;
}

const joinCommand = (cmd: string | null, args: string[]) => [cmd ?? '', ...args].map((a) => (/\s/.test(a) || a === '' ? `"${a}"` : a)).join(' ');

function parseVars(text: string, sep: '=' | ':'): Record<string, string> | string {
  const out: Record<string, string> = {};
  for (const raw of text.split('\n')) {
    const line = raw.trim();
    if (!line) continue;
    const i = line.indexOf(sep);
    if (i <= 0) return `“${line}” should look like NAME${sep}${sep === ':' ? ' ' : ''}value`;
    out[line.slice(0, i).trim()] = line.slice(i + 1).trim();
  }
  return out;
}

function McpModal({ open, onClose, server }: { open: boolean; onClose: () => void; server: McpServerInfo | null }) {
  const profiles = useDot((s) => s.profiles);
  const [name, setName] = useState(server?.name ?? '');
  const [transport, setTransport] = useState<'stdio' | 'http'>(server?.transport ?? 'stdio');
  const [commandLine, setCommandLine] = useState(server?.command ? joinCommand(server.command, server.args) : '');
  const [url, setUrl] = useState(server?.url ?? '');
  const [vars, setVars] = useState('');
  const [removed, setRemoved] = useState<string[]>([]);
  const [scope, setScope] = useState<string[]>(server?.profiles ?? []);
  const [enabled, setEnabled] = useState(server?.enabled ?? true);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const existingKeys = (transport === 'stdio' ? server?.envKeys : server?.headerKeys) ?? [];

  const save = async () => {
    setErr(null);
    const parsed = parseVars(vars, transport === 'stdio' ? '=' : ':');
    if (typeof parsed === 'string') return setErr(parsed);
    const varPatch: Record<string, string | null> = { ...parsed };
    for (const k of removed) if (!(k in varPatch)) varPatch[k] = null;
    const words = splitCommand(commandLine);
    const body: McpServerInput = {
      name: name.trim(),
      transport,
      enabled,
      profiles: scope,
      ...(transport === 'stdio' ? { command: words[0] ?? '', args: words.slice(1), env: varPatch } : { url: url.trim(), headers: varPatch }),
    };
    setBusy(true);
    try {
      if (server) await patch(`/api/mcp/${encodeURIComponent(server.name)}`, body);
      else await post('/api/mcp', body);
      onClose();
    } catch (e) {
      setErr(errText(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal open={open} onClose={onClose} title={server ? `Edit ${server.name}` : 'Add an MCP server'} width={560}>
      <form
        className="grid gap-4"
        onSubmit={(e) => {
          e.preventDefault();
          void save();
        }}
      >
        <p className="-mt-1 text-[13px] leading-snug text-muted">
          MCP servers give Clara extra tools (Notion, Linear, files, databases…). Tools that might change things ask for your approval unless the server marks them read-only.
        </p>
        <Field label="Name">
          <Input autoFocus={!server} value={name} placeholder="notion" onChange={(e) => setName(e.target.value)} />
        </Field>
        <Segmented
          label="Server type"
          value={transport}
          onChange={setTransport}
          options={[
            { value: 'stdio', label: 'Runs on this computer' },
            { value: 'http', label: 'Remote URL' },
          ]}
        />
        {transport === 'stdio' ? (
          <Field label="Command" hint="Exactly what you’d type in a terminal, e.g. npx -y @notionhq/notion-mcp-server">
            <Input value={commandLine} placeholder="npx -y @modelcontextprotocol/server-filesystem C:\Users\me\Documents" onChange={(e) => setCommandLine(e.target.value)} className="font-mono text-[12.5px]" spellCheck={false} />
          </Field>
        ) : (
          <Field label="Server URL">
            <Input value={url} placeholder="https://mcp.example.com/mcp" onChange={(e) => setUrl(e.target.value)} spellCheck={false} />
          </Field>
        )}
        <Field
          label={transport === 'stdio' ? 'Environment variables' : 'Headers'}
          hint={`One per line, ${transport === 'stdio' ? 'NAME=value' : 'Name: value'}. Values are stored in your keychain${existingKeys.length ? '; saved ones are kept unless you replace or remove them' : ''}.`}
        >
          {existingKeys.length > 0 && (
            <div className="mb-2 flex flex-wrap gap-1.5">
              {existingKeys.map((k) => {
                const gone = removed.includes(k);
                return (
                  <button
                    key={k}
                    type="button"
                    title={gone ? 'Keep it' : 'Remove it'}
                    onClick={() => setRemoved(gone ? removed.filter((x) => x !== k) : [...removed, k])}
                    className={clsx('inline-flex h-[22px] items-center gap-1 rounded-full px-2 font-mono text-[11.5px]', gone ? 'bg-danger/10 text-danger line-through' : 'bg-hover text-muted hover:text-fg')}
                  >
                    {k} <X size={11} />
                  </button>
                );
              })}
            </div>
          )}
          <Textarea rows={3} value={vars} placeholder={transport === 'stdio' ? 'NOTION_TOKEN=secret_…' : 'Authorization: Bearer …'} onChange={(e) => setVars(e.target.value)} className="font-mono text-[12.5px]" spellCheck={false} />
        </Field>
        {profiles.length > 1 && (
          <Field label="Available in" hint="None selected = every profile.">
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
        <div className="flex items-center justify-between rounded-xl border border-line px-3.5 py-2.5">
          <span className="text-[13.5px]">Turned on</span>
          <Toggle checked={enabled} onChange={setEnabled} label="Enabled" />
        </div>
        {err && <ErrorNote message={err} />}
        <div className="flex justify-end gap-2">
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button
            type="submit"
            variant="primary"
            disabled={busy || !name.trim() || (transport === 'stdio' ? !commandLine.trim() : !url.trim())}
            icon={busy ? <Loader2 size={14} className="animate-spin" /> : undefined}
          >
            {server ? 'Save' : 'Add server'}
          </Button>
        </div>
      </form>
    </Modal>
  );
}

const STATE: Record<ConnectorStatus['state'], { label: string; tone: 'ok' | 'warn' | 'danger' | 'neutral' }> = {
  connected: { label: 'Connected', tone: 'ok' },
  syncing: { label: 'Connecting', tone: 'warn' },
  needs_auth: { label: 'Needs sign-in', tone: 'warn' },
  error: { label: 'Error', tone: 'danger' },
  disabled: { label: 'Off', tone: 'neutral' },
};

function McpRow({ s, onEdit }: { s: McpServerInfo; onEdit: () => void }) {
  const c = useDot((st) => st.connectors[`mcp:${s.name}`]);
  const profiles = useDot((st) => st.profiles);
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const st = STATE[c?.state ?? (s.enabled ? 'syncing' : 'disabled')];
  const reconnect = async () => {
    setBusy(true);
    try {
      const r = await post<{ connector: ConnectorStatus }>(`/api/connectors/${encodeURIComponent(`mcp:${s.name}`)}/sync`);
      store.upsertConnector(r.connector);
    } catch (e) {
      localNotice('warning', `Couldn’t reconnect ${s.name}`, errText(e));
    } finally {
      setBusy(false);
    }
  };
  const remove = async () => {
    if (!window.confirm(`Remove the MCP server “${s.name}”?`)) return;
    try {
      await del(`/api/mcp/${encodeURIComponent(s.name)}`);
    } catch (e) {
      localNotice('warning', 'Not removed', errText(e));
    }
  };
  const tools = c?.tools ?? [];
  return (
    <div className="border-b border-line last:border-b-0">
      <div className="flex flex-wrap items-center gap-3 px-4 py-3">
        <ProviderMark id="mcp" size={32} />
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2">
            <span className="truncate text-[14px] font-medium">{s.name}</span>
            {s.profiles.length > 0 &&
              s.profiles.map((pid) => {
                const p = profiles.find((x) => x.id === pid);
                return p ? (
                  <span key={pid} className="inline-flex items-center gap-1 text-[12px] text-muted">
                    <ProfileDot color={p.color} /> {p.name}
                  </span>
                ) : null;
              })}
          </div>
          <div className="truncate font-mono text-[12px] text-muted">{s.transport === 'http' ? s.url : joinCommand(s.command, s.args)}</div>
          {c?.detail && c.state === 'error' && <div className="truncate text-[12px] text-danger/90">{c.detail}</div>}
        </div>
        <Chip tone={st.tone}>{st.label}</Chip>
        {tools.length > 0 && (
          <button type="button" aria-expanded={open} onClick={() => setOpen(!open)} className="inline-flex h-8 items-center gap-1 rounded-full px-2.5 text-[12.5px] text-muted hover:bg-hover hover:text-fg">
            {tools.length} tools
            <motion.span animate={{ rotate: open ? 90 : 0 }} transition={spring}>
              <ChevronRight size={13} />
            </motion.span>
          </button>
        )}
        {s.enabled && (
          <IconButton size="sm" label="Reconnect" onClick={() => void reconnect()} disabled={busy}>
            <RefreshCw size={14} className={busy ? 'animate-spin' : undefined} />
          </IconButton>
        )}
        <IconButton size="sm" label="Share as a file" onClick={() => void shareItem('connector', s.name)}>
          <Share2 size={14} />
        </IconButton>
        <IconButton size="sm" label="Edit" onClick={onEdit}>
          <Pencil size={14} />
        </IconButton>
        <IconButton size="sm" label="Remove" onClick={() => void remove()}>
          <Trash2 size={14} />
        </IconButton>
      </div>
      <Collapse open={open}>
        <div className="flex flex-wrap gap-1.5 px-4 pb-3 pl-[60px]">
          {tools.map((t) => (
            <Chip key={t} mono>
              {t}
            </Chip>
          ))}
        </div>
      </Collapse>
    </div>
  );
}

export function McpServers() {
  const servers = useDot((s) => s.workspace.mcpServers);
  const [modal, setModal] = useState<{ open: boolean; server: McpServerInfo | null; key: number }>({ open: false, server: null, key: 0 });
  const open = (server: McpServerInfo | null) => setModal((m) => ({ open: true, server, key: m.key + 1 }));
  return (
    <>
      <McpCatalog />
      <div className="rounded-2xl border border-line">
        {servers.length === 0 ? (
          <div className="px-4 py-3.5 text-[13.5px] text-muted">No MCP servers yet. Add one above, or any other server by hand.</div>
        ) : (
          servers.map((s) => <McpRow key={s.name} s={s} onEdit={() => open(s)} />)
        )}
      </div>
      <div className="mt-2.5 flex flex-wrap gap-1 px-1">
        <Button size="sm" variant="ghost" icon={<Plus size={14} />} onClick={() => open(null)}>
          Add another server by hand
        </Button>
        <ImportShareButton size="sm" />
      </div>
      <McpModal key={modal.key} open={modal.open} server={modal.server} onClose={() => setModal((m) => ({ ...m, open: false }))} />
    </>
  );
}

// ─── Profiles ───────────────────────────────────────────────────────────────

const COLORS = ['#10A37F', '#3B82F6', '#A855F7', '#F59E0B', '#EC4899', '#14B8A6', '#EF4444', '#8B5A2B'];

function ProfileModal({ open, onClose, profile }: { open: boolean; onClose: () => void; profile: Profile | null }) {
  const profiles = useDot((s) => s.profiles);
  const used = new Set(profiles.map((p) => p.color));
  const [name, setName] = useState(profile?.name ?? '');
  const [description, setDescription] = useState(profile?.description ?? '');
  const [color, setColor] = useState(profile?.color ?? COLORS.find((c) => !used.has(c)) ?? COLORS[0]!);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const save = async () => {
    setBusy(true);
    setErr(null);
    try {
      const body = { name: name.trim(), description: description.trim() || null, color };
      if (profile) await patch(`/api/profiles/${encodeURIComponent(profile.id)}`, body);
      else await post('/api/profiles', body);
      onClose();
    } catch (e) {
      setErr(errText(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Modal open={open} onClose={onClose} title={profile ? `Edit ${profile.name}` : 'New profile'} width={460}>
      <form
        className="grid gap-4"
        onSubmit={(e) => {
          e.preventDefault();
          void save();
        }}
      >
        {!profile && (
          <p className="-mt-1 text-[13px] leading-snug text-muted">
            Profiles keep parts of your life apart — e.g. School, Work, Personal. Each has its own inboxes, calendars, Chrome and memory.
          </p>
        )}
        <Field label="Name">
          <Input autoFocus value={name} placeholder="School" onChange={(e) => setName(e.target.value)} />
        </Field>
        <Field label="What it’s for" hint="Helps Clara pick the right profile for a request.">
          <Input value={description} placeholder="Classes at State U, Canvas, my .edu email" onChange={(e) => setDescription(e.target.value)} />
        </Field>
        <div>
          <div className="mb-1.5 text-[13px] font-medium">Color</div>
          <div className="flex gap-2">
            {COLORS.map((c) => (
              <button
                key={c}
                type="button"
                aria-label={c}
                onClick={() => setColor(c)}
                className={clsx('size-7 rounded-full ring-offset-2 ring-offset-canvas transition', color === c ? 'ring-2 ring-fg' : 'hover:scale-110')}
                style={{ background: c }}
              />
            ))}
          </div>
        </div>
        {err && <ErrorNote message={err} />}
        <div className="flex justify-end gap-2">
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button type="submit" variant="primary" disabled={busy || !name.trim()} icon={busy ? <Loader2 size={14} className="animate-spin" /> : undefined}>
            {profile ? 'Save' : 'Create profile'}
          </Button>
        </div>
      </form>
    </Modal>
  );
}

export function Profiles() {
  const profiles = useDot((s) => s.profiles);
  const accounts = useDot((s) => s.workspace.accounts);
  const [modal, setModal] = useState<{ open: boolean; profile: Profile | null; key: number }>({ open: false, profile: null, key: 0 });
  const open = (profile: Profile | null) => setModal((m) => ({ open: true, profile, key: m.key + 1 }));

  const makeDefault = async (p: Profile) => {
    try {
      const r = await patch<{ settings: Settings }>('/api/settings', { defaultProfileId: p.id });
      store.setSettings(r.settings);
    } catch (e) {
      localNotice('warning', 'Not changed', errText(e));
    }
  };
  const remove = async (p: Profile) => {
    const n = accounts.filter((a) => a.profileId === p.id).length;
    const msg = `Delete the ${p.name} profile?${n ? ` Its ${n} connection${n === 1 ? '' : 's'} will be removed too.` : ''} Rules limited to it are deleted; its memories are kept but no longer used.`;
    if (!window.confirm(msg)) return;
    try {
      await del(`/api/profiles/${encodeURIComponent(p.id)}`);
    } catch (e) {
      localNotice('warning', 'Not deleted', errText(e));
    }
  };

  return (
    <>
      <div className="rounded-2xl border border-line">
        {profiles.map((p) => {
          const n = accounts.filter((a) => a.profileId === p.id).length;
          return (
            <div key={p.id} className="flex flex-wrap items-center gap-3 border-b border-line px-4 py-2.5 last:border-b-0">
              <ProfileDot color={p.color} className="size-3" />
              <div className="min-w-0 flex-1">
                <div className="flex items-center gap-2 text-[14px]">
                  <span className="truncate font-medium">{p.name}</span>
                  {p.isDefault && <Chip>Default</Chip>}
                </div>
                <div className="truncate text-[12.5px] text-muted">
                  {p.description ? `${p.description} · ` : ''}
                  {n} connection{n === 1 ? '' : 's'}
                </div>
              </div>
              {!p.isDefault && (
                <IconButton size="sm" label="Make default" onClick={() => void makeDefault(p)}>
                  <Star size={14} />
                </IconButton>
              )}
              <IconButton size="sm" label="Edit" onClick={() => open(p)}>
                <Pencil size={14} />
              </IconButton>
              {profiles.length > 1 && (
                <IconButton size="sm" label="Delete" onClick={() => void remove(p)}>
                  <Trash2 size={14} />
                </IconButton>
              )}
            </div>
          );
        })}
      </div>
      <div className="mt-2.5 px-1">
        <Button size="sm" variant="ghost" icon={<Plus size={14} />} onClick={() => open(null)}>
          New profile
        </Button>
      </div>
      <ProfileModal key={modal.key} open={modal.open} profile={modal.profile} onClose={() => setModal((m) => ({ ...m, open: false }))} />
    </>
  );
}
