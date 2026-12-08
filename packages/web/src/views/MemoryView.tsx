import { useMemo, useState } from 'react';
import { AnimatePresence, motion } from 'framer-motion';
import { Brain, ChevronRight, Pencil, Pin, Plus, Search, Sparkles, Trash, Wand } from 'lucide-react';
import type { CustomRule, CustomRuleInput, MemoryKind, MemoryNote, MemoryNoteInput, RuleCondition, RuleOp, Tier } from '@dot/shared';
import clsx from 'clsx';
import { del, patch, post } from '../lib/api';
import { relativeTime } from '../lib/format';
import { useLocalStorage } from '../lib/hooks';
import { localNotice, store, useDot } from '../store';
import { ProfileDot, ProfilePill, TierBadge } from '../components/pills';
import { Button, Chip, Collapse, EmptyState, IconButton, Input, Label, Modal, Segmented, Select, Skeleton, Textarea, Toggle, ViewHeader, quick, spring } from '../components/ui';

const KIND_LABEL: Record<MemoryKind, string> = {
  preference: 'Preference',
  scratchpad: 'Scratchpad',
  document: 'Document ref',
  feedback: 'Feedback rule',
};

const KIND_HINT: Record<MemoryKind, string> = {
  preference: 'Tone, contact info, working style',
  scratchpad: 'Ongoing state across tasks',
  document: 'Facts extracted from files',
  feedback: 'Corrections Clara always follows',
};

// ─── Memory ─────────────────────────────────────────────────────────────────

function NoteEditor({
  initial,
  onDone,
  onCancel,
}: {
  initial: MemoryNoteInput & { id?: string };
  onDone: (n: MemoryNote) => void;
  onCancel: () => void;
}) {
  const profiles = useDot((s) => s.profiles);
  const [d, setD] = useState({ ...initial, tags: initial.tags ?? [], pinned: initial.pinned ?? false });
  const [tagText, setTagText] = useState((initial.tags ?? []).join(', '));
  const [busy, setBusy] = useState(false);

  const save = async () => {
    if (!d.title.trim() && !d.body.trim()) return;
    setBusy(true);
    const body: MemoryNoteInput = {
      profileId: d.profileId,
      kind: d.kind,
      title: d.title.trim() || d.body.trim().slice(0, 60),
      body: d.body,
      tags: tagText
        .split(',')
        .map((t) => t.trim())
        .filter(Boolean),
      pinned: d.pinned,
    };
    try {
      const res = initial.id
        ? await patch<{ note: MemoryNote }>(`/api/memory/${initial.id}`, body)
        : await post<{ note: MemoryNote }>('/api/memory', body);
      store.upsertMemory(res.note);
      onDone(res.note);
    } catch (err) {
      localNotice('warning', 'Could not save note', err instanceof Error ? err.message : null);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="space-y-3 rounded-2xl border border-line-strong p-4">
      <Input autoFocus placeholder="Title" value={d.title} onChange={(e) => setD({ ...d, title: e.target.value })} aria-label="Title" />
      <Textarea rows={5} placeholder="What should Clara remember?" value={d.body} onChange={(e) => setD({ ...d, body: e.target.value })} aria-label="Body" />
      <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
        <Select aria-label="Scope" value={d.profileId ?? ''} onChange={(e) => setD({ ...d, profileId: e.target.value || null })}>
          <option value="">Global</option>
          {profiles.map((p) => (
            <option key={p.id} value={p.id}>
              {p.name}
            </option>
          ))}
        </Select>
        <Select aria-label="Kind" value={d.kind} onChange={(e) => setD({ ...d, kind: e.target.value as MemoryKind })}>
          {(Object.keys(KIND_LABEL) as MemoryKind[]).map((k) => (
            <option key={k} value={k}>
              {KIND_LABEL[k]}
            </option>
          ))}
        </Select>
        <Input placeholder="Tags, comma-separated" value={tagText} onChange={(e) => setTagText(e.target.value)} aria-label="Tags" />
      </div>
      <div className="flex items-center gap-2">
        <Toggle checked={d.pinned} onChange={(v) => setD({ ...d, pinned: v })} label="Pinned" />
        <span className="text-[13px] text-muted">Pinned — always in Clara's context</span>
        <div className="ml-auto flex gap-2">
          <Button size="sm" variant="ghost" onClick={onCancel}>
            Cancel
          </Button>
          <Button size="sm" variant="primary" disabled={busy} onClick={() => void save()}>
            Save
          </Button>
        </div>
      </div>
    </div>
  );
}

function NoteCard({ note }: { note: MemoryNote }) {
  const [editing, setEditing] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const [confirm, setConfirm] = useState(false);
  const long = note.body.length > 320 || note.body.split('\n').length > 6;

  const remove = async () => {
    store.removeMemory(note.id);
    try {
      await del(`/api/memory/${note.id}`);
    } catch (err) {
      store.upsertMemory(note);
      localNotice('warning', 'Could not delete note', err instanceof Error ? err.message : null);
    }
  };
  const togglePin = async () => {
    const next = { ...note, pinned: !note.pinned };
    store.upsertMemory(next);
    try {
      const res = await patch<{ note: MemoryNote }>(`/api/memory/${note.id}`, { pinned: next.pinned });
      store.upsertMemory(res.note);
    } catch {
      store.upsertMemory(note);
    }
  };

  if (editing)
    return (
      <NoteEditor
        initial={{ id: note.id, profileId: note.profileId, kind: note.kind, title: note.title, body: note.body, tags: note.tags, pinned: note.pinned }}
        onDone={() => setEditing(false)}
        onCancel={() => setEditing(false)}
      />
    );

  return (
    <motion.div layout initial={{ opacity: 0, y: 6 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0 }} transition={quick} className="group rounded-2xl border border-line px-5 py-4">
      <div className="flex items-start gap-2">
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-1.5">
            <Chip tone={note.kind === 'feedback' ? 'info' : 'neutral'}>{KIND_LABEL[note.kind]}</Chip>
            {note.profileId ? <ProfilePill id={note.profileId} size="xs" /> : <Chip>Global</Chip>}
            {note.pinned && <Pin size={13} className="text-muted" />}
          </div>
          <h3 className="mt-2 text-[15px] font-medium">{note.title}</h3>
        </div>
        <div className="flex items-center opacity-0 transition-opacity group-focus-within:opacity-100 group-hover:opacity-100">
          <IconButton label={note.pinned ? 'Unpin' : 'Pin'} size="sm" onClick={() => void togglePin()}>
            <Pin size={14} />
          </IconButton>
          <IconButton label="Edit note" size="sm" onClick={() => setEditing(true)}>
            <Pencil size={14} />
          </IconButton>
          {confirm ? (
            <Button size="sm" variant="danger" autoFocus onBlur={() => setConfirm(false)} onClick={() => void remove()}>
              Delete?
            </Button>
          ) : (
            <IconButton label="Delete note" size="sm" onClick={() => setConfirm(true)}>
              <Trash size={14} />
            </IconButton>
          )}
        </div>
      </div>
      <p className={clsx('mt-1 text-[14px] leading-relaxed whitespace-pre-wrap text-fg/80', long && !expanded && 'line-clamp-5')}>{note.body}</p>
      {long && (
        <button type="button" onClick={() => setExpanded(!expanded)} className="mt-1 text-[12.5px] text-muted hover:text-fg">
          {expanded ? 'Show less' : 'Show more'}
        </button>
      )}
      <div className="mt-2 flex flex-wrap items-center gap-1.5 text-[12px] text-muted">
        {note.tags.map((t) => (
          <span key={t} className="rounded-full bg-hover px-2 py-0.5">
            #{t}
          </span>
        ))}
        <span className="ml-auto">Updated {relativeTime(note.updatedAt)}</span>
      </div>
    </motion.div>
  );
}

function MemoryPanel() {
  const notesDict = useDot((s) => s.memory);
  const profiles = useDot((s) => s.profiles);
  const ready = useDot((s) => s.ready);
  const [scope, setScope] = useState<string>('all');
  const [kind, setKind] = useState<'all' | MemoryKind>('all');
  const [q, setQ] = useState('');
  const [creating, setCreating] = useState(false);

  const notes = useMemo(() => {
    const needle = q.trim().toLowerCase();
    return Object.values(notesDict)
      .filter((n) => scope === 'all' || (scope === 'global' ? n.profileId === null : n.profileId === scope))
      .filter((n) => kind === 'all' || n.kind === kind)
      .filter((n) => !needle || `${n.title} ${n.body} ${n.tags.join(' ')}`.toLowerCase().includes(needle))
      .sort((a, b) => Number(b.pinned) - Number(a.pinned) || b.updatedAt - a.updatedAt);
  }, [notesDict, scope, kind, q]);

  return (
    <div>
      <div className="mb-4 flex flex-wrap items-center gap-2">
        <Segmented
          label="Memory kind"
          size="sm"
          value={kind}
          onChange={setKind}
          options={[
            { value: 'all', label: 'All' },
            { value: 'preference', label: 'Preferences' },
            { value: 'scratchpad', label: 'Scratchpads' },
            { value: 'document', label: 'Document refs' },
            { value: 'feedback', label: 'Feedback rules' },
          ]}
        />
        <Select aria-label="Scope" value={scope} onChange={(e) => setScope(e.target.value)} className="h-8 w-auto rounded-full text-[13px]">
          <option value="all">All scopes</option>
          <option value="global">Global</option>
          {profiles.map((p) => (
            <option key={p.id} value={p.id}>
              {p.name}
            </option>
          ))}
        </Select>
        <div className="relative min-w-[180px] flex-1">
          <Search size={14} className="pointer-events-none absolute top-1/2 left-3 -translate-y-1/2 text-muted" />
          <Input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search memory" className="h-8 pl-8" aria-label="Search memory" />
        </div>
        <Button size="sm" variant="primary" icon={<Plus size={14} />} onClick={() => setCreating(true)}>
          New note
        </Button>
      </div>
      {kind !== 'all' && <p className="-mt-2 mb-3 text-[13px] text-muted">{KIND_HINT[kind]}</p>}

      <AnimatePresence>
        {creating && (
          <motion.div initial={{ opacity: 0, height: 0 }} animate={{ opacity: 1, height: 'auto' }} exit={{ opacity: 0, height: 0 }} transition={spring} className="mb-3 overflow-hidden">
            <NoteEditor
              initial={{
                profileId: scope !== 'all' && scope !== 'global' ? scope : null,
                kind: kind === 'all' ? 'preference' : kind,
                title: '',
                body: '',
              }}
              onDone={() => setCreating(false)}
              onCancel={() => setCreating(false)}
            />
          </motion.div>
        )}
      </AnimatePresence>

      {!ready ? (
        <div className="space-y-3">
          <Skeleton className="h-24 w-full rounded-2xl" />
          <Skeleton className="h-24 w-full rounded-2xl" />
        </div>
      ) : notes.length === 0 ? (
        <EmptyState icon={<Brain size={26} />} title="Nothing here yet" body="Clara writes notes as it learns. You can add your own, or promote a correction from chat into a standing rule." />
      ) : (
        <div className="flex flex-col gap-2.5">
          <AnimatePresence initial={false}>
            {notes.map((n) => (
              <NoteCard key={n.id} note={n} />
            ))}
          </AnimatePresence>
        </div>
      )}
    </div>
  );
}

// ─── Rules ──────────────────────────────────────────────────────────────────

const OPS: { value: RuleOp; label: string; needsValue: boolean }[] = [
  { value: 'equals', label: 'equals', needsValue: true },
  { value: 'not_equals', label: 'does not equal', needsValue: true },
  { value: 'contains', label: 'contains', needsValue: true },
  { value: 'not_contains', label: 'does not contain', needsValue: true },
  { value: 'matches', label: 'matches regex', needsValue: true },
  { value: 'empty', label: 'is empty', needsValue: false },
  { value: 'not_empty', label: 'is not empty', needsValue: false },
  { value: 'lte', label: '≤', needsValue: true },
  { value: 'gte', label: '≥', needsValue: true },
  { value: 'in', label: 'is one of', needsValue: true },
  { value: 'domain_in', label: 'domain is one of', needsValue: true },
];

function describeCondition(c: RuleCondition): string {
  const op = OPS.find((o) => o.value === c.op);
  const v = Array.isArray(c.value) ? c.value.join(', ') : c.value;
  return op?.needsValue ? `${c.field} ${op.label} ${v ?? ''}`.trim() : `${c.field} ${op?.label ?? c.op}`;
}

const blankRule = (profileId: string | null): CustomRuleInput => ({
  profileId,
  name: '',
  description: '',
  enabled: true,
  tools: [],
  conditions: [],
});

const BLANK_RULE = blankRule(null);

function RuleEditor({ open, initial, ruleId, onClose }: { open: boolean; initial: CustomRuleInput; ruleId: string | null; onClose: () => void }) {
  const profiles = useDot((s) => s.profiles);
  const tools = useDot((s) => s.tools);
  const [d, setD] = useState<CustomRuleInput>(initial);
  const [toolQ, setToolQ] = useState('');
  const [busy, setBusy] = useState(false);
  const [lastInitial, setLastInitial] = useState(initial);
  if (initial !== lastInitial) {
    setLastInitial(initial);
    setD(initial);
  }

  const whitelistable = useMemo(
    () =>
      tools
        .filter((t) => t.whitelistable)
        .filter((t) => !toolQ || `${t.name} ${t.description} ${t.group}`.toLowerCase().includes(toolQ.toLowerCase()))
        .sort((a, b) => a.group.localeCompare(b.group) || a.name.localeCompare(b.name)),
    [tools, toolQ],
  );

  const setCond = (i: number, c: Partial<RuleCondition>) => setD({ ...d, conditions: d.conditions.map((x, j) => (j === i ? { ...x, ...c } : x)) });

  const save = async () => {
    if (!d.name.trim() || d.tools.length === 0) {
      localNotice('info', 'A rule needs a name and at least one tool');
      return;
    }
    setBusy(true);
    try {
      const res = ruleId ? await patch<{ rule: CustomRule }>(`/api/rules/${ruleId}`, d) : await post<{ rule: CustomRule }>('/api/rules', d);
      store.upsertRule(res.rule);
      onClose();
    } catch (err) {
      localNotice('warning', 'Could not save rule', err instanceof Error ? err.message : null);
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal
      open={open}
      onClose={onClose}
      title={ruleId ? 'Edit rule' : 'New Tier 2 rule'}
      width={640}
      footer={
        <>
          <Button size="sm" variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button size="sm" variant="primary" disabled={busy} onClick={() => void save()}>
            Save rule
          </Button>
        </>
      }
    >
      <div className="space-y-4">
        <div>
          <Label>Name</Label>
          <Input value={d.name} onChange={(e) => setD({ ...d, name: e.target.value })} placeholder="Auto-block study time for Canvas deadlines" />
        </div>
        <div>
          <Label hint="Shown to you and to Clara. Enforcement uses the tools and conditions below.">Description</Label>
          <Textarea rows={2} value={d.description} onChange={(e) => setD({ ...d, description: e.target.value })} />
        </div>
        <div className="flex flex-wrap items-center gap-4">
          <div className="min-w-[200px] flex-1">
            <Label>Applies to</Label>
            <Select value={d.profileId ?? ''} onChange={(e) => setD({ ...d, profileId: e.target.value || null })}>
              <option value="">All profiles</option>
              {profiles.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name}
                </option>
              ))}
            </Select>
          </div>
          <label className="mt-6 flex items-center gap-2 text-[14px]">
            <Toggle checked={d.enabled ?? true} onChange={(v) => setD({ ...d, enabled: v })} label="Enabled" />
            Enabled
          </label>
        </div>
        <div>
          <Label hint="Only tools that allow pre-approval are listed. Payments, deletions, sensitive data and agreeing to terms always ask.">Pre-approved tools</Label>
          <Input value={toolQ} onChange={(e) => setToolQ(e.target.value)} placeholder="Filter tools" className="mb-2 h-8" aria-label="Filter tools" />
          <div className="max-h-48 overflow-y-auto rounded-xl border border-line">
            {whitelistable.length === 0 ? (
              <div className="px-3 py-3 text-[13px] text-muted">No matching tools.</div>
            ) : (
              whitelistable.map((t) => {
                const checked = d.tools.includes(t.name);
                return (
                  <label key={t.name} className="flex cursor-pointer items-start gap-2.5 border-b border-line px-3 py-2 last:border-b-0 hover:bg-hover">
                    <input
                      type="checkbox"
                      className="mt-1"
                      checked={checked}
                      onChange={() => setD({ ...d, tools: checked ? d.tools.filter((x) => x !== t.name) : [...d.tools, t.name] })}
                    />
                    <span className="min-w-0 flex-1">
                      <span className="flex items-center gap-2">
                        <span className="font-mono text-[12.5px]">{t.name}</span>
                        <TierBadge tier={t.tier} />
                      </span>
                      <span className="block text-[12.5px] leading-snug text-muted">{t.description}</span>
                    </span>
                  </label>
                );
              })
            )}
          </div>
          {d.tools.some((t) => !tools.some((x) => x.name === t)) && (
            <div className="mt-2 flex flex-wrap gap-1">
              {d.tools
                .filter((t) => !tools.some((x) => x.name === t))
                .map((t) => (
                  <Chip key={t} mono>
                    {t}
                  </Chip>
                ))}
            </div>
          )}
        </div>
        <div>
          <Label hint="All conditions must hold. Fields are dot paths into the tool's arguments (e.g. attendees, to, url).">Conditions</Label>
          <div className="space-y-2">
            {d.conditions.map((c, i) => {
              const op = OPS.find((o) => o.value === c.op);
              return (
                <div key={i} className="flex flex-wrap items-center gap-2">
                  <Input className="w-36 font-mono text-[12.5px]" value={c.field} placeholder="field" aria-label="Field" onChange={(e) => setCond(i, { field: e.target.value })} />
                  <Select className="w-44" value={c.op} aria-label="Operator" onChange={(e) => setCond(i, { op: e.target.value as RuleOp })}>
                    {OPS.map((o) => (
                      <option key={o.value} value={o.value}>
                        {o.label}
                      </option>
                    ))}
                  </Select>
                  {op?.needsValue && (
                    <Input
                      className="min-w-[120px] flex-1"
                      aria-label="Value"
                      placeholder={c.op === 'in' || c.op === 'domain_in' ? 'a, b, c' : 'value'}
                      value={Array.isArray(c.value) ? c.value.join(', ') : (c.value ?? '').toString()}
                      onChange={(e) => {
                        const raw = e.target.value;
                        const value =
                          c.op === 'in' || c.op === 'domain_in'
                            ? raw.split(',').map((s) => s.trim()).filter(Boolean)
                            : c.op === 'lte' || c.op === 'gte'
                              ? raw === '' ? '' : Number(raw)
                              : raw;
                        setCond(i, { value });
                      }}
                    />
                  )}
                  <IconButton label="Remove condition" size="sm" onClick={() => setD({ ...d, conditions: d.conditions.filter((_, j) => j !== i) })}>
                    <Trash size={14} />
                  </IconButton>
                </div>
              );
            })}
            <Button size="sm" variant="ghost" icon={<Plus size={14} />} onClick={() => setD({ ...d, conditions: [...d.conditions, { field: '', op: 'empty' }] })}>
              Add condition
            </Button>
          </div>
        </div>
      </div>
    </Modal>
  );
}

function TierExplainer() {
  const tools = useDot((s) => s.tools);
  const [open, setOpen] = useLocalStorage('dot.tierExplainer', false);
  const groups = useMemo(() => {
    const g: Record<string, typeof tools> = {};
    for (const t of tools) (g[t.group] ??= []).push(t);
    return Object.entries(g).sort(([a], [b]) => a.localeCompare(b));
  }, [tools]);
  const tiers: { tier: Tier; title: string; body: string }[] = [
    { tier: 1, title: 'Auto-execute', body: 'Read-only work: checking email, calendars and Canvas, parsing documents, research, notes and drafts.' },
    { tier: 2, title: 'Rule-based', body: 'Routine actions you whitelist below. Enforced deterministically — the model cannot widen them.' },
    { tier: 3, title: 'Approval gate', body: 'Sending email, invites, submissions, payments, sensitive uploads, file changes. Pauses and asks you.' },
  ];
  return (
    <div className="mb-6 rounded-2xl border border-line">
      <button type="button" onClick={() => setOpen(!open)} aria-expanded={open} className="flex w-full items-center gap-2 px-4 py-3 text-left">
        <motion.span animate={{ rotate: open ? 90 : 0 }} transition={spring} className="text-muted">
          <ChevronRight size={15} />
        </motion.span>
        <span className="text-[14px] font-medium">How permissions work</span>
        <span className="text-[13px] text-muted">· 3 tiers, {tools.length} tools</span>
      </button>
      <Collapse open={open}>
        <div className="border-t border-line px-4 py-4">
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
            {tiers.map((t) => (
              <div key={t.tier} className="rounded-xl bg-hover/60 p-3">
                <TierBadge tier={t.tier} />
                <div className="mt-2 text-[14px] font-medium">{t.title}</div>
                <div className="mt-0.5 text-[13px] leading-snug text-muted">{t.body}</div>
              </div>
            ))}
          </div>
          <div className="mt-4 space-y-3">
            {groups.map(([group, list]) => (
              <div key={group}>
                <div className="mb-1 text-[12px] font-medium tracking-wide text-muted uppercase">{group}</div>
                <div className="flex flex-col">
                  {list.map((t) => (
                    <div key={t.name} className="flex items-center gap-2 py-1 text-[13px]">
                      <span className="w-56 shrink-0 truncate font-mono text-[12px]">{t.name}</span>
                      <span className="min-w-0 flex-1 truncate text-muted" title={t.description}>
                        {t.description}
                      </span>
                      {t.tier === 3 && !t.whitelistable && <span className="text-[11.5px] text-muted">always asks</span>}
                      <TierBadge tier={t.tier} />
                    </div>
                  ))}
                </div>
              </div>
            ))}
          </div>
        </div>
      </Collapse>
    </div>
  );
}

function RulesPanel() {
  const rulesDict = useDot((s) => s.rules);
  const ready = useDot((s) => s.ready);
  const [editor, setEditor] = useState<{ initial: CustomRuleInput; id: string | null } | null>(null);
  const [sentence, setSentence] = useState('');
  const [drafting, setDrafting] = useState(false);
  const [draftProfile, setDraftProfile] = useState<string>('');
  const profiles = useDot((s) => s.profiles);

  const rules = useMemo(() => Object.values(rulesDict).sort((a, b) => Number(b.enabled) - Number(a.enabled) || b.updatedAt - a.updatedAt), [rulesDict]);

  const toggle = async (r: CustomRule, enabled: boolean) => {
    store.upsertRule({ ...r, enabled });
    try {
      const res = await patch<{ rule: CustomRule }>(`/api/rules/${r.id}`, { enabled });
      store.upsertRule(res.rule);
    } catch (err) {
      store.upsertRule(r);
      localNotice('warning', 'Could not update rule', err instanceof Error ? err.message : null);
    }
  };
  const remove = async (r: CustomRule) => {
    if (!window.confirm(`Delete rule “${r.name}”?`)) return;
    store.removeRule(r.id);
    try {
      await del(`/api/rules/${r.id}`);
    } catch (err) {
      store.upsertRule(r);
      localNotice('warning', 'Could not delete rule', err instanceof Error ? err.message : null);
    }
  };
  const draft = async () => {
    if (!sentence.trim()) return;
    setDrafting(true);
    try {
      const res = await post<{ rule: CustomRuleInput }>('/api/rules/draft', { text: sentence.trim(), profileId: draftProfile || null });
      setEditor({ initial: res.rule, id: null });
      setSentence('');
    } catch (err) {
      localNotice('warning', 'Could not draft a rule', err instanceof Error ? err.message : null);
    } finally {
      setDrafting(false);
    }
  };

  return (
    <div>
      <TierExplainer />

      <div className="mb-5 rounded-2xl border border-line p-3">
        <div className="flex flex-wrap items-center gap-2">
          <Wand size={15} className="ml-1 text-muted" />
          <Input
            className="min-w-[240px] flex-1 border-transparent focus:border-transparent"
            placeholder="Describe a rule… e.g. “Always open support chat to ask for tracking updates”"
            value={sentence}
            onChange={(e) => setSentence(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') void draft();
            }}
            aria-label="Describe a rule"
          />
          <Select aria-label="Profile" value={draftProfile} onChange={(e) => setDraftProfile(e.target.value)} className="h-8 w-auto rounded-full text-[13px]">
            <option value="">All profiles</option>
            {profiles.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name}
              </option>
            ))}
          </Select>
          <Button size="sm" variant="secondary" disabled={drafting || !sentence.trim()} icon={<Sparkles size={14} />} onClick={() => void draft()}>
            {drafting ? 'Drafting…' : 'Draft'}
          </Button>
          <Button size="sm" variant="primary" icon={<Plus size={14} />} onClick={() => setEditor({ initial: blankRule(null), id: null })}>
            New rule
          </Button>
        </div>
        <p className="mt-1.5 ml-7 text-[12.5px] text-muted">Drafts are never saved until you review them.</p>
      </div>

      {!ready ? (
        <Skeleton className="h-24 w-full rounded-2xl" />
      ) : rules.length === 0 ? (
        <EmptyState icon={<Wand size={26} />} title="No Tier 2 rules" body="Without rules, anything beyond read-only work waits for your approval." />
      ) : (
        <div className="flex flex-col gap-2.5">
          <AnimatePresence initial={false}>
            {rules.map((r) => (
              <motion.div
                key={r.id}
                layout
                initial={{ opacity: 0, y: 6 }}
                animate={{ opacity: 1, y: 0 }}
                exit={{ opacity: 0 }}
                transition={quick}
                className={clsx('group rounded-2xl border border-line px-5 py-4 transition-opacity', !r.enabled && 'opacity-60')}
              >
                <div className="flex items-start gap-3">
                  <div className="pt-0.5">
                    <Toggle checked={r.enabled} onChange={(v) => void toggle(r, v)} label={`Enable ${r.name}`} />
                  </div>
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <h3 className="text-[15px] font-medium">{r.name}</h3>
                      {r.profileId ? <ProfilePill id={r.profileId} size="xs" /> : <Chip>All profiles</Chip>}
                    </div>
                    {r.description && <p className="mt-1 text-[14px] text-fg/80">{r.description}</p>}
                    <div className="mt-2 flex flex-wrap gap-1.5">
                      {r.tools.map((t) => (
                        <Chip key={t} mono>
                          {t}
                        </Chip>
                      ))}
                    </div>
                    {r.conditions.length > 0 && (
                      <ul className="mt-2 space-y-0.5 text-[13px] text-muted">
                        {r.conditions.map((c, i) => (
                          <li key={i} className="flex items-center gap-1.5">
                            <span className="text-muted/60">when</span> <span className="font-mono text-[12px] text-fg/75">{describeCondition(c)}</span>
                          </li>
                        ))}
                      </ul>
                    )}
                    <div className="mt-2 text-[12px] text-muted">
                      {r.useCount > 0 ? `Used ${r.useCount}× · last ${relativeTime(r.lastUsedAt)}` : 'Not used yet'}
                    </div>
                  </div>
                  <div className="flex items-center opacity-0 transition-opacity group-focus-within:opacity-100 group-hover:opacity-100">
                    <IconButton
                      label="Edit rule"
                      size="sm"
                      onClick={() =>
                        setEditor({
                          id: r.id,
                          initial: { profileId: r.profileId, name: r.name, description: r.description, enabled: r.enabled, tools: r.tools, conditions: r.conditions },
                        })
                      }
                    >
                      <Pencil size={14} />
                    </IconButton>
                    <IconButton label="Delete rule" size="sm" onClick={() => void remove(r)}>
                      <Trash size={14} />
                    </IconButton>
                  </div>
                </div>
              </motion.div>
            ))}
          </AnimatePresence>
        </div>
      )}

      <RuleEditor open={editor !== null} initial={editor?.initial ?? BLANK_RULE} ruleId={editor?.id ?? null} onClose={() => setEditor(null)} />
    </div>
  );
}

export function MemoryView() {
  const [tab, setTab] = useLocalStorage<'memory' | 'rules'>('dot.memoryTab', 'memory');
  const profiles = useDot((s) => s.profiles);
  return (
    <div className="h-full overflow-y-auto">
      <div className="mx-auto max-w-[860px] px-6 py-8">
        <ViewHeader
          title="Memory & Rules"
          subtitle={
            <span className="inline-flex flex-wrap items-center gap-1.5">
              Global notes are shared; profile notes stay inside
              {profiles.map((p) => (
                <span key={p.id} className="inline-flex items-center gap-1">
                  <ProfileDot color={p.color} /> {p.name}
                </span>
              ))}
            </span>
          }
          actions={
            <Segmented
              label="Section"
              value={tab}
              onChange={setTab}
              options={[
                { value: 'memory', label: 'Memory' },
                { value: 'rules', label: 'Rules' },
              ]}
            />
          }
        />
        {tab === 'memory' ? <MemoryPanel /> : <RulesPanel />}
      </div>
    </div>
  );
}
