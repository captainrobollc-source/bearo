/**
 * Inviting a partner: one file that sets up their Clara the way yours is (keys, sign-in apps, error reports, profiles,
 * skills and plugins, which accounts you use). Their setup finds it in Downloads and applies it with one click.
 */
import { useEffect, useState, type ReactNode } from 'react';
import { Check, Copy, KeyRound, LoaderCircle, UserPlus } from 'lucide-react';
import type { InviteOptions, InviteRequest } from '@dot/shared';
import { api, post } from '../lib/api';
import { copyText } from '../lib/hooks';
import { downloadText } from './Share';
import { TeamRow } from './Team';
import { Button, Input, Modal, Textarea } from './ui';

const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));
const TYPE: Record<string, string> = {
  gmail: 'Gmail',
  gcal: 'Google Calendar',
  gdrive: 'Google Drive',
  outlook: 'Outlook mail',
  outlookcal: 'Outlook calendar',
  imap: 'Email',
  caldav: 'Calendar',
  canvas: 'Canvas',
  ebay: 'eBay',
};
export const accountTypeLabel = (t: string) => TYPE[t] ?? t;

function Tick({ checked, onChange, disabled, children, hint, radio }: { checked: boolean; onChange: (v: boolean) => void; disabled?: boolean; children: ReactNode; hint?: ReactNode; radio?: boolean }) {
  return (
    <label className={`flex items-start gap-2.5 py-1 ${disabled ? 'opacity-55' : 'cursor-pointer'}`}>
      <input type={radio ? 'radio' : 'checkbox'} className="mt-[3px] size-4 shrink-0 accent-[var(--dot-accent,#F59E0B)]" checked={checked} disabled={disabled} onChange={(e) => onChange(e.target.checked)} />
      <span className="min-w-0 text-[13.5px]">
        <span className="text-fg">{children}</span>
        {hint && <span className="block text-[12.5px] leading-snug text-muted">{hint}</span>}
      </span>
    </label>
  );
}

function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <div>
      <div className="mb-1 text-[12px] font-medium tracking-wide text-muted uppercase">{title}</div>
      {children}
    </div>
  );
}

function InviteModal({ open, onClose }: { open: boolean; onClose: () => void }) {
  const [opts, setOpts] = useState<InviteOptions | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState<{ fileName: string; message: string } | null>(null);
  const [copied, setCopied] = useState(false);

  const [to, setTo] = useState('');
  const [from, setFrom] = useState('');
  const [aiMode, setAiMode] = useState<'new' | 'mine' | 'none'>('new');
  const [aiKey, setAiKey] = useState('');
  const [google, setGoogle] = useState(true);
  const [microsoft, setMicrosoft] = useState(true);
  const [reports, setReports] = useState(true);
  const [profiles, setProfiles] = useState<string[]>([]);
  const [notes, setNotes] = useState('');
  const [notesProfile, setNotesProfile] = useState<string | null>(null);
  const [items, setItems] = useState<string[]>([]);
  const [accounts, setAccounts] = useState<string[]>([]);

  useEffect(() => {
    if (!open) return;
    setDone(null);
    setErr(null);
    setCopied(false);
    // Each invite is for one person: nothing typed for the last one (above all a key made for them) carries over.
    setTo('');
    setAiMode('new');
    setAiKey('');
    setNotes('');
    api<InviteOptions>('/api/invite/options')
      .then((o) => {
        setOpts(o);
        setFrom(o.from ?? '');
        setProfiles(o.profiles.map((p) => p.id));
        setItems(o.items.map((i) => `${i.kind}:${i.name}`));
        const biz = o.profiles.find((p) => /business|work|company/i.test(p.name));
        setNotesProfile(biz?.id ?? null);
        setAccounts(o.accounts.filter((a) => biz && a.profile === biz.name).map((a) => a.id));
        setGoogle(o.google);
        setMicrosoft(o.microsoft);
        setReports(o.reports.usable);
      })
      .catch((e) => setErr(errText(e)));
  }, [open]);

  const toggle = (list: string[], set: (v: string[]) => void, id: string, on: boolean) => set(on ? [...list, id] : list.filter((x) => x !== id));
  const mineSet = opts?.ai.find((a) => a.set) ?? null;

  const make = async () => {
    if (!opts) return;
    setBusy(true);
    setErr(null);
    try {
      const body: InviteRequest = {
        to: to.trim(),
        from: from.trim(),
        ai: aiMode === 'new' ? { mode: 'new', key: aiKey.trim() } : aiMode === 'mine' ? { mode: 'mine', which: mineSet?.key } : { mode: 'none' },
        google: opts.google && google,
        microsoft: opts.microsoft && microsoft,
        reports: opts.reports.usable && reports,
        profiles,
        notes: notes.trim() || null,
        notesProfile,
        items: opts.items.filter((i) => items.includes(`${i.kind}:${i.name}`)).map((i) => ({ kind: i.kind, name: i.name, plugin: i.plugin })),
        accounts,
      };
      const r = await post<{ fileName: string; text: string; message: string }>('/api/invite', body);
      downloadText(r.fileName, r.text);
      setDone({ fileName: r.fileName, message: r.message });
    } catch (e) {
      setErr(errText(e));
    } finally {
      setBusy(false);
    }
  };

  const ready = !!opts && to.trim() && from.trim() && (aiMode !== 'new' || aiKey.trim());

  return (
    <Modal
      open={open}
      onClose={onClose}
      title={done ? 'Invite ready' : 'Invite your partner'}
      width={620}
      footer={
        done ? (
          <Button variant="primary" onClick={onClose}>
            Done
          </Button>
        ) : (
          <>
            <Button onClick={onClose}>Cancel</Button>
            <Button variant="primary" disabled={!ready || busy} icon={busy ? <LoaderCircle size={14} className="animate-spin" /> : <UserPlus size={14} />} onClick={() => void make()}>
              Make invite
            </Button>
          </>
        )
      }
    >
      {done ? (
        <div className="space-y-4 text-[14px]">
          <p className="text-muted">
            <b className="text-fg">{done.fileName}</b> is in your Downloads. Send it to them with this message:
          </p>
          <div className="relative">
            <pre className="max-h-72 overflow-auto rounded-xl border border-line bg-hover/40 px-3 py-2.5 pr-20 font-sans text-[13px] leading-relaxed whitespace-pre-wrap">{done.message}</pre>
            <Button
              size="sm"
              className="absolute top-2 right-2"
              icon={copied ? <Check size={13} /> : <Copy size={13} />}
              onClick={() => void copyText(done.message).then((ok) => setCopied(ok))}
            >
              {copied ? 'Copied' : 'Copy'}
            </Button>
          </div>
          <p className="flex items-start gap-2 rounded-xl bg-warn/10 px-3 py-2 text-[13px] text-warn">
            <KeyRound size={14} className="mt-0.5 shrink-0" />
            The file has keys in it. Send it straight to them (email or text), not to a group. Their setup offers to delete it once it’s used.
          </p>
        </div>
      ) : !opts ? (
        <div className="flex items-center gap-2 py-6 text-[13.5px] text-muted">{err ?? <><LoaderCircle size={14} className="animate-spin" /> Looking at what you have…</>}</div>
      ) : (
        <div className="space-y-5 text-[14px]">
          <p className="-mt-1 text-[13.5px] text-muted">
            Makes one file that sets up their Clara like yours. They save it in Downloads and run the installer; setup finds it and does the rest. Your chats,
            memory, saved logins and account passwords are never in it.
          </p>
          <div className="grid grid-cols-2 gap-3">
            <label className="text-[13px]">
              <span className="mb-1 block font-medium">Their name</span>
              <Input autoFocus aria-label="Their name" value={to} placeholder="Sam" onChange={(e) => setTo(e.target.value)} />
            </label>
            <label className="text-[13px]">
              <span className="mb-1 block font-medium">Your name</span>
              <Input aria-label="Your name" value={from} placeholder="Your name" onChange={(e) => setFrom(e.target.value)} />
            </label>
          </div>

          <Section title="Her brain (AI key)">
            <Tick radio checked={aiMode === 'new'} onChange={() => setAiMode('new')} hint={<>Make one at <a className="underline" href="https://console.anthropic.com/settings/keys" target="_blank" rel="noreferrer">console.anthropic.com → API keys</a> named after them, so you can turn it off on its own.</>}>
              A key made for them (recommended)
            </Tick>
            {aiMode === 'new' && (
              <div className="mb-1 pl-6.5">
                <Input type="password" aria-label="AI key made for them" value={aiKey} placeholder="sk-ant-…" onChange={(e) => setAiKey(e.target.value)} autoComplete="off" />
              </div>
            )}
            {mineSet && (
              <Tick radio checked={aiMode === 'mine'} onChange={() => setAiMode('mine')} hint="Their use is billed to you, and you can’t turn off just theirs.">
                A copy of my {mineSet.label} key
              </Tick>
            )}
            <Tick radio checked={aiMode === 'none'} onChange={() => setAiMode('none')}>
              None: they add their own
            </Tick>
          </Section>

          {(opts.google || opts.microsoft || opts.reports.repo) && (
            <Section title="So they don’t have to set these up">
              {opts.google && (
                <Tick
                  checked={google}
                  onChange={setGoogle}
                  hint="Lets them sign in with Google without making their own app. If yours is still in Testing, add their Google address as a test user (Google Cloud → Google Auth Platform → Audience)."
                >
                  Google sign-in app
                </Tick>
              )}
              {opts.microsoft && (
                <Tick checked={microsoft} onChange={setMicrosoft}>
                  Microsoft sign-in app
                </Tick>
              )}
              <Tick checked={opts.reports.usable && reports} disabled={!opts.reports.usable} onChange={setReports} hint={opts.reports.why ?? 'Their errors are filed in the same repo, signed with their name.'}>
                Error reports{opts.reports.repo ? ` to ${opts.reports.repo}` : ''}
              </Tick>
            </Section>
          )}

          {opts.profiles.length > 0 && (
            <Section title="Profiles (names only)">
              <div className="flex flex-wrap gap-x-5">
                {opts.profiles.map((p) => (
                  <Tick key={p.id} checked={profiles.includes(p.id)} onChange={(on) => toggle(profiles, setProfiles, p.id, on)}>
                    {p.name}
                  </Tick>
                ))}
              </div>
            </Section>
          )}

          <Section title="About the business (optional)">
            <Textarea
              rows={3}
              aria-label="About the business"
              value={notes}
              placeholder="What we do, our hours, the shared inbox, how we price jobs… Saved in their Clara’s memory."
              onChange={(e) => setNotes(e.target.value)}
            />
          </Section>

          {opts.items.length > 0 && (
            <Section title="Skills, plugins and connectors">
              <div className="max-h-40 overflow-auto">
                {opts.items.map((i) => {
                  const id = `${i.kind}:${i.name}`;
                  return (
                    <Tick
                      key={id}
                      checked={items.includes(id)}
                      onChange={(on) => toggle(items, setItems, id, on)}
                      hint={i.kind === 'connector' ? 'Without your keys: they add their own.' : i.kind === 'plugin' ? 'They choose whether to turn it on.' : undefined}
                    >
                      {i.title} <span className="text-muted">· {i.kind}</span>
                    </Tick>
                  );
                })}
              </div>
            </Section>
          )}

          {opts.accounts.length > 0 && (
            <Section title="Accounts to suggest they connect">
              <div className="max-h-40 overflow-auto">
                {opts.accounts.map((a) => (
                  <Tick key={a.id} checked={accounts.includes(a.id)} onChange={(on) => toggle(accounts, setAccounts, a.id, on)}>
                    {accountTypeLabel(a.type)}
                    {a.email ? ` · ${a.email}` : ''} <span className="text-muted">· {a.profile}</span>
                  </Tick>
                ))}
              </div>
              <p className="mt-1 text-[12.5px] text-muted">Only the address goes in. They sign in themselves.</p>
            </Section>
          )}

          {err && <p className="rounded-xl bg-danger/10 px-3 py-2 text-[13px] text-danger">{err}</p>}
        </div>
      )}
    </Modal>
  );
}

export function InviteRow() {
  const [open, setOpen] = useState(false);
  return (
    <>
      <TeamRow label="Invite your partner" hint="One file that sets up their Clara like yours: they save it, paste one line to install, and setup does the rest.">
        <Button size="sm" variant="primary" icon={<UserPlus size={14} />} onClick={() => setOpen(true)}>
          Make an invite
        </Button>
      </TeamRow>
      <InviteModal open={open} onClose={() => setOpen(false)} />
    </>
  );
}
