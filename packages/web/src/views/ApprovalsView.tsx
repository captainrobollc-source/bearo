import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { motion } from 'framer-motion';
import {
  Calendar,
  Check,
  FileText,
  Globe,
  Inbox,
  KeyRound,
  Mail,
  MapPin,
  MessagesSquare,
  Paperclip,
  Pencil,
  Plug,
  Send,
  ShieldCheck,
  SquareTerminal,
  Users,
  X,
} from 'lucide-react';
import type {
  Approval,
  ApprovalDecision,
  ApprovalKind,
  BrowserActionPayload,
  CalendarPayload,
  EmailPayload,
  SupportChatPayload,
} from '@dot/shared';
import clsx from 'clsx';
import { post } from '../lib/api';
import { dateTime, isoToLocalInput, localInputToIso, parseWhen, relativeTime } from '../lib/format';
import { useNow } from '../lib/hooks';
import type { Route } from '../lib/router';
import { localNotice, store, useDot } from '../store';
import { JsonView } from '../components/Markdown';
import { ProfilePill } from '../components/pills';
import { Button, Chip, EmptyState, Input, Textarea, ViewHeader, quick } from '../components/ui';

const KIND_ICON: Record<ApprovalKind, ReactNode> = {
  email: <Mail size={16} />,
  calendar: <Calendar size={16} />,
  support_chat: <MessagesSquare size={16} />,
  browser_action: <Globe size={16} />,
  credential: <KeyRound size={16} />,
  file: <FileText size={16} />,
  shell: <SquareTerminal size={16} />,
  canvas_submission: <Send size={16} />,
  mcp: <Plug size={16} />,
  generic: <ShieldCheck size={16} />,
};

type Draft = Record<string, unknown>;

// ─── Field editors ──────────────────────────────────────────────────────────

function asText(v: unknown): string {
  if (v === undefined || v === null) return '';
  if (Array.isArray(v)) return v.join(', ');
  if (typeof v === 'object') return JSON.stringify(v, null, 2);
  return String(v);
}

/** A comma-separated list you can type freely: the text is kept as typed, the list is parsed from it. */
function ListInput({ name, value, onChange }: { name: string; value: unknown; onChange: (v: unknown) => void }) {
  const [text, setText] = useState(() => asText(value));
  return (
    <Input
      aria-label={name}
      value={text}
      onChange={(e) => {
        setText(e.target.value);
        onChange(
          e.target.value
            .split(',')
            .map((s) => s.trim())
            .filter(Boolean),
        );
      }}
      placeholder="Comma-separated"
    />
  );
}

function FieldEditor({
  name,
  value,
  original,
  onChange,
  multiline,
  datetime,
}: {
  name: string;
  value: unknown;
  original: unknown;
  onChange: (v: unknown) => void;
  multiline?: boolean;
  datetime?: boolean;
}) {
  const isArray = Array.isArray(original);
  const isObject = !isArray && typeof original === 'object' && original !== null;
  const isNumber = typeof original === 'number';
  const isBool = typeof original === 'boolean';
  const [jsonText, setJsonText] = useState(() => asText(value));

  if (isBool)
    return (
      <label className="inline-flex items-center gap-2 text-[14px]">
        <input type="checkbox" checked={Boolean(value)} onChange={(e) => onChange(e.target.checked)} />
        {name}
      </label>
    );
  if (datetime && typeof value === 'string')
    return (
      <Input
        type="datetime-local"
        aria-label={name}
        value={isoToLocalInput(value)}
        onChange={(e) => onChange(localInputToIso(e.target.value))}
      />
    );
  if (isObject)
    return (
      <Textarea
        aria-label={name}
        rows={5}
        className="font-mono text-[12.5px]"
        value={jsonText}
        onChange={(e) => {
          setJsonText(e.target.value);
          try {
            onChange(JSON.parse(e.target.value));
          } catch {
            /* keep last valid */
          }
        }}
      />
    );
  if (isArray) return <ListInput name={name} value={value} onChange={onChange} />;
  // Decided by the original value, so the box doesn't swap (and lose the cursor) while typing past 80 characters.
  if (multiline || (typeof original === 'string' && original.length > 80) || (typeof value === 'string' && value.includes('\n')))
    return (
      <Textarea
        aria-label={name}
        rows={Math.min(14, Math.max(4, asText(value).split('\n').length + 1))}
        value={asText(value)}
        onChange={(e) => onChange(e.target.value)}
      />
    );
  return (
    <Input
      aria-label={name}
      type={isNumber ? 'number' : 'text'}
      value={asText(value)}
      onChange={(e) => onChange(isNumber ? Number(e.target.value) : e.target.value)}
    />
  );
}

/** Renders a value, or its editor when `editing` and the field is editable. */
function Editable({
  field,
  draft,
  approval,
  editing,
  setDraft,
  children,
  multiline,
  datetime,
}: {
  field: string;
  draft: Draft;
  approval: Approval;
  editing: boolean;
  setDraft: (d: Draft) => void;
  children: ReactNode;
  multiline?: boolean;
  datetime?: boolean;
}) {
  if (editing && approval.editableFields.includes(field))
    return (
      <FieldEditor
        name={field}
        value={draft[field]}
        original={approval.payload[field]}
        onChange={(v) => setDraft({ ...draft, [field]: v })}
        multiline={multiline}
        datetime={datetime}
      />
    );
  return <>{children}</>;
}

// ─── Artifact previews ──────────────────────────────────────────────────────

interface PreviewProps {
  approval: Approval;
  draft: Draft;
  editing: boolean;
  setDraft: (d: Draft) => void;
}

function Row({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="grid grid-cols-[72px_1fr] items-baseline gap-3 py-1.5">
      <div className="text-[12.5px] text-muted">{label}</div>
      <div className="min-w-0 text-[14px] break-words">{children}</div>
    </div>
  );
}

function EmailPreview({ approval, draft, editing, setDraft }: PreviewProps) {
  const p = draft as unknown as EmailPayload;
  const e = { draft, approval, editing, setDraft };
  return (
    <div className="rounded-xl border border-line bg-canvas">
      <div className="border-b border-line px-4 py-2">
        <Row label="From">{p.from || p.account}</Row>
        <Row label="To">
          <Editable field="to" {...e}>
            {(p.to ?? []).join(', ')}
          </Editable>
        </Row>
        {((p.cc && p.cc.length > 0) || (editing && approval.editableFields.includes('cc'))) && (
          <Row label="Cc">
            <Editable field="cc" {...e}>
              {(p.cc ?? []).join(', ')}
            </Editable>
          </Row>
        )}
        {((p.bcc && p.bcc.length > 0) || (editing && approval.editableFields.includes('bcc'))) && (
          <Row label="Bcc">
            <Editable field="bcc" {...e}>
              <span className="font-medium text-warn">{(p.bcc ?? []).join(', ')}</span>
            </Editable>
          </Row>
        )}
        <Row label="Subject">
          <Editable field="subject" {...e}>
            <span className="font-medium">{p.subject}</span>
          </Editable>
        </Row>
      </div>
      <div className="px-4 py-3">
        <Editable field="body" multiline {...e}>
          <div className="text-[14.5px] leading-[1.65] whitespace-pre-wrap">{p.body}</div>
        </Editable>
      </div>
    </div>
  );
}

function CalendarPreview({ approval, draft, editing, setDraft }: PreviewProps) {
  const p = draft as unknown as CalendarPayload;
  const e = { draft, approval, editing, setDraft };
  const start = parseWhen(p.start);
  const valid = !Number.isNaN(start.getTime());
  return (
    <div className="flex gap-4 rounded-xl border border-line bg-canvas p-4">
      <div className="flex w-14 shrink-0 flex-col items-center overflow-hidden rounded-xl border border-line">
        <div className={clsx('w-full py-0.5 text-center text-[10.5px] font-semibold tracking-wider uppercase', p.action === 'delete' ? 'bg-danger/15 text-danger' : 'bg-hover text-muted')}>
          {valid ? start.toLocaleDateString(undefined, { month: 'short' }) : '—'}
        </div>
        <div className="py-1 text-[22px] leading-none font-semibold">{valid ? start.getDate() : '?'}</div>
        <div className="pb-1 text-[10.5px] text-muted">{valid ? start.toLocaleDateString(undefined, { weekday: 'short' }) : ''}</div>
      </div>
      <div className="min-w-0 flex-1 space-y-2">
        <div className="flex items-center gap-2">
          <Chip tone={p.action === 'delete' ? 'danger' : 'neutral'}>
            {p.action === 'create' ? 'New event' : p.action === 'update' ? 'Update' : 'Delete'}
          </Chip>
          <span className="truncate text-[12.5px] text-muted">
            {p.account}
            {p.calendar ? ` · ${p.calendar}` : ''}
          </span>
        </div>
        <Editable field="title" {...e}>
          <div className="text-[15px] font-medium">{p.title}</div>
        </Editable>
        {editing && (approval.editableFields.includes('start') || approval.editableFields.includes('end')) ? (
          <div className="grid grid-cols-2 gap-2">
            <Editable field="start" datetime {...e}>
              {dateTime(p.start)}
            </Editable>
            <Editable field="end" datetime {...e}>
              {dateTime(p.end)}
            </Editable>
          </div>
        ) : (
          <div className="text-[13.5px] text-fg/85">
            {p.allDay ? `${dateTime(p.start).split(',').slice(0, 2).join(',')} · All day` : `${dateTime(p.start)} – ${new Date(p.end).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' })}`}
          </div>
        )}
        {(p.location || (editing && approval.editableFields.includes('location'))) && (
          <div className="flex items-center gap-1.5 text-[13.5px] text-muted">
            <MapPin size={13} />
            <Editable field="location" {...e}>
              {p.location}
            </Editable>
          </div>
        )}
        {((p.attendees && p.attendees.length > 0) || (editing && approval.editableFields.includes('attendees'))) && (
          <div className="flex flex-wrap items-center gap-1.5">
            <Users size={13} className="text-muted" />
            <Editable field="attendees" {...e}>
              {(p.attendees ?? []).map((a) => (
                <Chip key={a}>{a}</Chip>
              ))}
            </Editable>
          </div>
        )}
        {(p.description || (editing && approval.editableFields.includes('description'))) && (
          <Editable field="description" multiline {...e}>
            <div className="text-[13.5px] whitespace-pre-wrap text-muted">{p.description}</div>
          </Editable>
        )}
      </div>
    </div>
  );
}

function SupportChatPreview({ approval, draft, editing, setDraft }: PreviewProps) {
  const p = draft as unknown as SupportChatPayload;
  const e = { draft, approval, editing, setDraft };
  return (
    <div className="rounded-xl border border-line bg-canvas">
      <div className="flex items-center gap-2 border-b border-line px-4 py-2 text-[13px]">
        <Globe size={13} className="text-muted" />
        <span className="font-medium">{p.site}</span>
        {p.chatHost && p.chatHost !== p.site && <span className="text-[12px] text-muted">chat via {p.chatHost}</span>}
        <span className="truncate font-mono text-[11.5px] text-muted">{p.url}</span>
      </div>
      <div className="flex flex-col gap-2 px-4 py-3">
        {(p.transcriptTail ?? []).map((t, i) =>
          t.author === 'system' ? (
            <div key={i} className="text-center text-[12px] text-muted">
              {t.text}
            </div>
          ) : (
            <div key={i} className={clsx('flex', t.author === 'me' ? 'justify-end' : 'justify-start')}>
              <div
                className={clsx(
                  'max-w-[80%] rounded-2xl px-3.5 py-2 text-[13.5px] leading-snug whitespace-pre-wrap',
                  t.author === 'me' ? 'bg-fg/10' : 'bg-elevated',
                )}
              >
                {t.text}
              </div>
            </div>
          ),
        )}
        <div className="flex justify-end">
          <div className="w-full max-w-[85%]">
            <div className="mb-1 text-right text-[11.5px] text-warn">Proposed reply</div>
            {editing && approval.editableFields.includes('message') ? (
              <Editable field="message" multiline {...e}>
                {null}
              </Editable>
            ) : (
              <div className="rounded-2xl border border-dashed border-warn/50 bg-warn/5 px-3.5 py-2 text-[14px] leading-snug whitespace-pre-wrap">
                {p.message}
              </div>
            )}
          </div>
        </div>
        {p.attachment && (
          <div className="flex justify-end">
            <span className="inline-flex items-center gap-1.5 rounded-xl border border-line px-2.5 py-1.5 text-[13px]">
              <Paperclip size={13} className="text-muted" /> {p.attachment.name}
            </span>
          </div>
        )}
      </div>
      {p.flags && p.flags.length > 0 && (
        <div className="flex flex-wrap gap-1.5 border-t border-line px-4 py-2.5">
          {p.flags.map((f) => (
            <Chip key={f} tone="warn">
              {f.replace(/[_:]/g, ' ')}
            </Chip>
          ))}
        </div>
      )}
    </div>
  );
}

function BrowserActionPreview({ approval, draft, editing, setDraft }: PreviewProps) {
  const p = draft as unknown as BrowserActionPayload;
  const e = { draft, approval, editing, setDraft };
  return (
    <div className="overflow-hidden rounded-xl border border-line bg-canvas">
      <div className="px-4 py-2">
        <Row label="Site">
          <span className="font-mono text-[12.5px]">{p.url}</span>
        </Row>
        <Row label="Action">
          <Editable field="action" {...e}>
            {p.action}
          </Editable>
        </Row>
        <Row label="Target">
          <Editable field="target" {...e}>
            {p.target}
          </Editable>
        </Row>
        {(p.text != null || (editing && approval.editableFields.includes('text'))) && (
          <Row label="Text">
            <Editable field="text" multiline {...e}>
              <span className="whitespace-pre-wrap">{p.text}</span>
            </Editable>
          </Row>
        )}
        {p.reason && <Row label="Why">{p.reason}</Row>}
      </div>
      {p.screenshot && (
        <img
          alt="Page at the time of the request"
          src={`data:image/jpeg;base64,${p.screenshot}`}
          className="block w-full border-t border-line"
        />
      )}
    </div>
  );
}

interface CanvasSubmissionPayload {
  account?: string;
  courseId?: number;
  assignmentId?: number;
  assignment?: string | null;
  type?: string;
  file?: string | null;
  draftTitle?: string | null;
  draftProfileId?: string | null;
  draftProfile?: string | null;
  words?: number | null;
  body?: string | null;
  url?: string | null;
}

const SUBMISSION_TYPE: Record<string, string> = { online_upload: 'File upload', online_text_entry: 'Text entry', online_url: 'Link' };

/** Everything that will be handed in, in full: the text scrolls inside the card instead of being cut. */
function CanvasSubmissionPreview({ approval, draft, editing, setDraft }: PreviewProps) {
  const p = draft as CanvasSubmissionPayload;
  const e = { draft, approval, editing, setDraft };
  const editingBody = editing && approval.editableFields.includes('body');
  return (
    <div className="rounded-xl border border-line bg-canvas">
      <div className="border-b border-line px-4 py-2">
        <Row label="Assignment">
          <span className="font-medium">{p.assignment || `#${p.assignmentId ?? '?'}`}</span>
          <span className="text-[12.5px] text-muted">
            {' '}
            · course {p.courseId ?? '?'}
            {p.account ? ` · ${p.account}` : ''}
          </span>
        </Row>
        <Row label="Type">{SUBMISSION_TYPE[p.type ?? ''] ?? p.type}</Row>
        {p.file && (
          <Row label="File">
            <span className="inline-flex items-center gap-1.5">
              <Paperclip size={13} className="text-muted" /> {p.file}
            </span>
          </Row>
        )}
        {p.draftTitle && (
          <Row label="Draft">
            <span className="inline-flex flex-wrap items-center gap-2">
              “{p.draftTitle}”{p.draftProfileId ? <ProfilePill id={p.draftProfileId} size="xs" /> : p.draftProfile ? <span className="text-muted">· {p.draftProfile}</span> : null}
            </span>
          </Row>
        )}
        {p.words != null && <Row label="Words">{p.words.toLocaleString()}</Row>}
        {(p.url || (editing && approval.editableFields.includes('url'))) && (
          <Row label="Link">
            <Editable field="url" {...e}>
              <span className="font-mono text-[12.5px] break-all">{p.url}</span>
            </Editable>
          </Row>
        )}
      </div>
      {(p.body != null || editingBody) && (
        <div className="px-4 py-3">
          <div className="mb-1.5 text-[12px] text-muted">
            {p.type === 'online_upload' ? 'Text of the file — exactly what will be handed in' : 'Exactly what will be submitted'}
            {p.words != null ? ` (${p.words.toLocaleString()} words, shown in full)` : ''}
          </div>
          <Editable field="body" multiline {...e}>
            <div
              tabIndex={0}
              role="region"
              aria-label="Full submission text"
              className="max-h-[440px] overflow-y-auto rounded-lg border border-line px-3.5 py-3 text-[14px] leading-[1.65] break-words whitespace-pre-wrap"
            >
              {p.body}
            </div>
          </Editable>
        </div>
      )}
    </div>
  );
}

function GenericPreview({ approval, draft, editing, setDraft }: PreviewProps) {
  const editable = approval.editableFields;
  if (!editing || editable.length === 0) return <JsonView value={draft} maxHeight={360} />;
  const rest = Object.fromEntries(Object.entries(draft).filter(([k]) => !editable.includes(k)));
  return (
    <div className="space-y-3">
      {editable.map((f) => (
        <div key={f}>
          <div className="mb-1 font-mono text-[12px] text-muted">{f}</div>
          <FieldEditor
            name={f}
            value={draft[f]}
            original={approval.payload[f]}
            onChange={(v) => setDraft({ ...draft, [f]: v })}
            multiline={typeof draft[f] === 'string' && (draft[f] as string).includes('\n')}
          />
        </div>
      ))}
      {Object.keys(rest).length > 0 && <JsonView value={rest} />}
    </div>
  );
}

function Preview(props: PreviewProps) {
  switch (props.approval.kind) {
    case 'email':
      return <EmailPreview {...props} />;
    case 'calendar':
      return <CalendarPreview {...props} />;
    case 'support_chat':
      return <SupportChatPreview {...props} />;
    case 'browser_action':
    case 'credential':
      return <BrowserActionPreview {...props} />;
    case 'canvas_submission':
      return <CanvasSubmissionPreview {...props} />;
    default:
      return <GenericPreview {...props} />;
  }
}

// ─── Card ───────────────────────────────────────────────────────────────────

function ApprovalCard({ approval, focused }: { approval: Approval; focused: boolean }) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState<Draft>(approval.payload);
  const [rejecting, setRejecting] = useState(false);
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  const pending = approval.status === 'pending';
  const now = useNow(false);

  useEffect(() => {
    if (!editing) setDraft(approval.payload);
  }, [approval.payload, editing]);

  useEffect(() => {
    if (focused) ref.current?.scrollIntoView({ behavior: 'smooth', block: 'center' });
  }, [focused]);

  const decide = async (decision: ApprovalDecision['decision']) => {
    setBusy(true);
    const prev = approval;
    const body: ApprovalDecision = { decision };
    if (decision === 'approve' && editing) {
      // Only what was actually changed: untouched fields keep the action's own values.
      const changed = approval.editableFields.filter((f) => JSON.stringify(draft[f]) !== JSON.stringify(approval.payload[f]));
      if (changed.length) body.payload = Object.fromEntries(changed.map((f) => [f, draft[f]]));
    }
    if (note.trim()) body.note = note.trim();
    // Optimistic
    store.upsertApproval({
      ...approval,
      status: decision === 'approve' ? 'approved' : 'rejected',
      decidedAt: Date.now(),
      decidedVia: 'app',
      payload: body.payload ? { ...approval.payload, ...body.payload } : approval.payload,
      note: body.note ?? null,
    });
    try {
      const res = await post<{ approval: Approval }>(`/api/approvals/${approval.id}`, body);
      store.upsertApproval(res.approval);
      setEditing(false);
      setRejecting(false);
    } catch (err) {
      store.upsertApproval(prev);
      localNotice('warning', 'Decision not saved', err instanceof Error ? err.message : null);
    } finally {
      setBusy(false);
    }
  };

  return (
    <motion.div
      ref={ref}
      layout
      initial={{ opacity: 0, y: 8 }}
      animate={{ opacity: 1, y: 0 }}
      transition={quick}
      className={clsx(
        'rounded-2xl border p-5 transition-shadow',
        focused && pending ? 'border-warn/50 shadow-[0_0_0_4px_rgba(245,158,11,0.12)]' : 'border-line',
        !pending && 'opacity-80',
      )}
    >
      <div className="flex flex-wrap items-start gap-3">
        <span className={clsx('mt-0.5 flex size-8 shrink-0 items-center justify-center rounded-xl', pending ? 'bg-warn/12 text-warn' : 'bg-hover text-muted')}>
          {KIND_ICON[approval.kind]}
        </span>
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <h3 className="text-[15px] font-medium">{approval.title}</h3>
            {approval.profileId && <ProfilePill id={approval.profileId} size="xs" />}
          </div>
          <div className="mt-0.5 flex flex-wrap items-center gap-x-2 text-[12.5px] text-muted">
            <span className="font-mono text-[11.5px]">{approval.tool}</span>
            <span>·</span>
            <span>{relativeTime(approval.createdAt, now)}</span>
          </div>
        </div>
        {!pending && (
          <Chip tone={approval.status === 'approved' ? 'ok' : approval.status === 'rejected' ? 'danger' : 'neutral'}>
            {approval.status === 'approved' ? <Check size={12} /> : approval.status === 'rejected' ? <X size={12} /> : null}
            {approval.status[0]!.toUpperCase() + approval.status.slice(1)}
            {approval.decidedVia === 'telegram' ? ' via Telegram' : ''}
            {approval.decidedAt ? ` · ${relativeTime(approval.decidedAt, now)}` : ''}
          </Chip>
        )}
      </div>

      {pending && (
        <>
          {approval.summary && <p className="mt-3 text-[14px] text-fg/85">{approval.summary}</p>}
          <div className="mt-2 flex items-center gap-1.5 text-[12.5px] text-warn">
            <ShieldCheck size={13} /> {approval.reason || 'Needs your approval'}
          </div>
          <div className="mt-4">
            <Preview approval={approval} draft={draft} editing={editing} setDraft={setDraft} />
          </div>

          {rejecting && (
            <div className="mt-3">
              <Input
                autoFocus
                placeholder="Optional note for Bearo (why, or what to do instead)"
                value={note}
                onChange={(e) => setNote(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') void decide('reject');
                  if (e.key === 'Escape') setRejecting(false);
                }}
              />
            </div>
          )}

          <div className="mt-4 flex flex-wrap items-center gap-2">
            <Button variant="primary" disabled={busy} icon={<Check size={15} />} onClick={() => void decide('approve')}>
              {editing ? 'Approve edited' : 'Approve'}
            </Button>
            {approval.editableFields.length > 0 && (
              <Button
                variant="ghost"
                disabled={busy}
                icon={<Pencil size={14} />}
                onClick={() => {
                  if (editing) setDraft(approval.payload);
                  setEditing(!editing);
                }}
              >
                {editing ? 'Cancel edit' : 'Edit'}
              </Button>
            )}
            <Button
              variant="danger"
              disabled={busy}
              icon={<X size={15} />}
              className="ml-auto"
              onClick={() => (rejecting ? void decide('reject') : setRejecting(true))}
            >
              {rejecting ? 'Confirm reject' : 'Reject'}
            </Button>
          </div>
        </>
      )}
      {!pending && approval.note && <p className="mt-2 text-[13px] text-muted">Note: {approval.note}</p>}
    </motion.div>
  );
}

export function ApprovalsView({ route }: { route: Route }) {
  const dict = useDot((s) => s.approvals);
  const ready = useDot((s) => s.ready);
  const focus = route.params.get('focus');

  const { pending, decided } = useMemo(() => {
    const all = Object.values(dict);
    return {
      pending: all.filter((a) => a.status === 'pending').sort((a, b) => b.createdAt - a.createdAt),
      decided: all
        .filter((a) => a.status !== 'pending')
        .sort((a, b) => (b.decidedAt ?? b.createdAt) - (a.decidedAt ?? a.createdAt))
        .slice(0, 30),
    };
  }, [dict]);

  return (
    <div className="h-full overflow-y-auto">
      <div className="mx-auto max-w-[820px] px-6 py-8">
        <ViewHeader
          title="Approvals"
          subtitle="Tier 3 actions wait here — and on Telegram — until you decide. Nothing is sent without you."
        />
        {ready && pending.length === 0 && (
          <div className="mb-8 rounded-2xl border border-line">
            <EmptyState icon={<Inbox size={26} />} title="You're all caught up" body="When Bearo needs a yes before sending, booking, submitting or sharing, it'll show up here." />
          </div>
        )}
        <div className="flex flex-col gap-4">
          {pending.map((a) => (
            <ApprovalCard key={a.id} approval={a} focused={focus === a.id} />
          ))}
        </div>
        {decided.length > 0 && (
          <>
            <div className="mt-10 mb-3 text-[12px] font-medium tracking-wide text-muted uppercase">Recent decisions</div>
            <div className="flex flex-col gap-2.5">
              {decided.map((a) => (
                <ApprovalCard key={a.id} approval={a} focused={focus === a.id} />
              ))}
            </div>
          </>
        )}
      </div>
    </div>
  );
}
