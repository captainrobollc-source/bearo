import { useEffect, useMemo, useRef, useState, type DragEvent, type ReactNode } from 'react';
import { AnimatePresence, motion } from 'framer-motion';
import { CalendarClock, ExternalLink, FileText, FolderOpen, Image, Search, Trash, Upload } from 'lucide-react';
import type { DocumentRecord, ExtractedDate } from '@dot/shared';
import clsx from 'clsx';
import { del, fetchBlob, uploadDocument } from '../lib/api';
import { bytes, relativeTime } from '../lib/format';
import { useLocalStorage } from '../lib/hooks';
import type { Route } from '../lib/router';
import { localNotice, store, useDot } from '../store';
import { ProfileDot, ProfilePill } from '../components/pills';
import { Button, Chip, EmptyState, IconButton, Input, Select, Skeleton, ViewHeader, quick } from '../components/ui';

interface Uploading {
  key: string;
  name: string;
  progress: number;
}

const DATE_TONE: Record<ExtractedDate['kind'], 'warn' | 'neutral' | 'info'> = {
  due: 'warn',
  exam: 'warn',
  payment: 'warn',
  appointment: 'info',
  event: 'neutral',
  other: 'neutral',
};

function formatExtractedDate(d: ExtractedDate) {
  const dt = new Date(`${d.date}T${d.time ?? '00:00'}`);
  if (Number.isNaN(dt.getTime())) return d.date;
  const day = dt.toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric' });
  return d.time ? `${day}, ${dt.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' })}` : day;
}

async function openDocument(doc: DocumentRecord) {
  try {
    const blob = await fetchBlob(`/api/documents/${doc.id}/file`);
    const url = URL.createObjectURL(blob);
    window.open(url, '_blank', 'noopener');
    window.setTimeout(() => URL.revokeObjectURL(url), 60_000);
  } catch (err) {
    localNotice('warning', 'Could not open file', err instanceof Error ? err.message : null);
  }
}

function DocumentCard({ doc, focused }: { doc: DocumentRecord; focused: boolean }) {
  const ref = useRef<HTMLDivElement>(null);
  const [confirming, setConfirming] = useState(false);
  useEffect(() => {
    if (focused) ref.current?.scrollIntoView({ behavior: 'smooth', block: 'center' });
  }, [focused]);

  const remove = async () => {
    const prev = doc;
    store.removeDocument(doc.id);
    try {
      await del(`/api/documents/${doc.id}`);
    } catch (err) {
      store.upsertDocument(prev);
      localNotice('warning', 'Could not delete', err instanceof Error ? err.message : null);
    }
  };

  const isImage = doc.mime.startsWith('image/');
  return (
    <motion.div
      ref={ref}
      layout
      initial={{ opacity: 0, y: 8 }}
      animate={{ opacity: 1, y: 0 }}
      exit={{ opacity: 0, scale: 0.98 }}
      transition={quick}
      className={clsx('group rounded-2xl border p-5', focused ? 'border-line-strong' : 'border-line')}
    >
      <div className="flex items-start gap-3">
        <span className="flex size-9 shrink-0 items-center justify-center rounded-xl bg-hover text-muted">
          {isImage ? <Image size={16} /> : <FileText size={16} />}
        </span>
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <h3 className="truncate text-[15px] font-medium">{doc.title || doc.name}</h3>
            {doc.docType && <Chip>{doc.docType}</Chip>}
          </div>
          <div className="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-1 text-[12.5px] text-muted">
            <ProfilePill id={doc.profileId} size="xs" />
            {doc.title && <span className="truncate">{doc.name}</span>}
            <span>{bytes(doc.size)}</span>
            <span>·</span>
            <span>
              {doc.source === 'telegram' ? 'via Telegram' : doc.source === 'dropzone' ? 'from dropzone' : doc.source === 'chat' ? 'from chat' : doc.source === 'draft' ? 'draft by Clara' : 'uploaded'}{' '}
              {relativeTime(doc.createdAt)}
            </span>
          </div>
        </div>
        <div className="flex items-center gap-0.5 opacity-60 transition-opacity group-hover:opacity-100">
          <IconButton label="Open file" size="sm" onClick={() => void openDocument(doc)}>
            <ExternalLink size={15} />
          </IconButton>
          {confirming ? (
            <Button size="sm" variant="danger" onClick={() => void remove()} onBlur={() => setConfirming(false)} autoFocus>
              Delete?
            </Button>
          ) : (
            <IconButton label="Delete document" size="sm" onClick={() => setConfirming(true)}>
              <Trash size={15} />
            </IconButton>
          )}
        </div>
      </div>

      {doc.status === 'processing' && (
        <div className="mt-4 space-y-2" aria-label="Processing">
          <Skeleton className="h-3.5 w-11/12" />
          <Skeleton className="h-3.5 w-4/5" />
          <Skeleton className="h-3.5 w-2/5" />
          <div className="pt-1 text-[12.5px] text-muted">Reading and indexing…</div>
        </div>
      )}
      {doc.status === 'error' && <p className="mt-3 text-[13.5px] text-danger/90">{doc.error ?? 'Could not process this file.'}</p>}
      {doc.status === 'ready' && (
        <>
          {doc.summary && <p className="mt-3 text-[14px] leading-relaxed text-fg/85">{doc.summary}</p>}
          {doc.facts.length > 0 && (
            <dl className="mt-3 grid grid-cols-1 gap-x-6 gap-y-1 sm:grid-cols-2">
              {doc.facts.map((f, i) => (
                <div key={`${f.label}-${i}`} className="flex min-w-0 gap-2 border-b border-line py-1.5 text-[13.5px]">
                  <dt className="shrink-0 text-muted">{f.label}</dt>
                  <dd className="ml-auto min-w-0 truncate text-right font-medium" title={f.value}>
                    {f.value}
                  </dd>
                </div>
              ))}
            </dl>
          )}
          {doc.dates.length > 0 && (
            <div className="mt-4">
              <div className="mb-1.5 flex items-center gap-1.5 text-[12px] font-medium tracking-wide text-muted uppercase">
                <CalendarClock size={13} /> Dates found
              </div>
              <div className="flex flex-col gap-1">
                {doc.dates.map((d, i) => (
                  <div key={`${d.date}-${i}`} className="flex items-center gap-2 text-[13.5px]">
                    <Chip tone={DATE_TONE[d.kind]}>{d.kind}</Chip>
                    <span className="min-w-0 flex-1 truncate">{d.title}</span>
                    <span className="shrink-0 text-muted tabular-nums">{formatExtractedDate(d)}</span>
                  </div>
                ))}
              </div>
            </div>
          )}
        </>
      )}
    </motion.div>
  );
}

export function DocumentsView({ route }: { route: Route }) {
  const docsDict = useDot((s) => s.documents);
  const profiles = useDot((s) => s.profiles);
  const dropzonePath = useDot((s) => s.dropzonePath);
  const ready = useDot((s) => s.ready);
  const defaultProfile = useDot((s) => s.settings?.defaultProfileId ?? s.profiles[0]?.id ?? '');
  const [uploadProfile, setUploadProfile] = useLocalStorage<string>('dot.uploadProfile', '');
  const [filter, setFilter] = useState<string>('all');
  const [q, setQ] = useState('');
  const [uploads, setUploads] = useState<Uploading[]>([]);
  const [over, setOver] = useState(false);
  const fileRef = useRef<HTMLInputElement>(null);
  const focus = route.params.get('focus');

  const targetProfile = profiles.some((p) => p.id === uploadProfile) ? uploadProfile : defaultProfile;

  const docs = useMemo(() => {
    const needle = q.trim().toLowerCase();
    return Object.values(docsDict)
      .filter((d) => filter === 'all' || d.profileId === filter)
      .filter((d) => {
        if (!needle) return true;
        const hay = [d.name, d.title, d.docType, d.summary, ...d.facts.map((f) => `${f.label} ${f.value}`), ...d.dates.map((x) => x.title)]
          .filter(Boolean)
          .join(' ')
          .toLowerCase();
        return hay.includes(needle);
      })
      .sort((a, b) => b.createdAt - a.createdAt);
  }, [docsDict, filter, q]);

  const upload = (files: File[]) => {
    for (const file of files) {
      const key = `${file.name}-${Math.random().toString(36).slice(2)}`;
      setUploads((u) => [...u, { key, name: file.name, progress: 0 }]);
      uploadDocument(file, { profileId: targetProfile || null, source: 'upload' }, (p) =>
        setUploads((u) => u.map((x) => (x.key === key ? { ...x, progress: p } : x))),
      )
        .then((doc) => store.upsertDocument(doc))
        .catch((err: unknown) => localNotice('warning', `Upload failed: ${file.name}`, err instanceof Error ? err.message : null))
        .finally(() => setUploads((u) => u.filter((x) => x.key !== key)));
    }
  };

  const onDrop = (e: DragEvent) => {
    e.preventDefault();
    setOver(false);
    upload(Array.from(e.dataTransfer.files));
  };

  const hintPath = dropzonePath ? `${dropzonePath.replace(/[\\/]+$/, '')}${dropzonePath.includes('\\') ? '\\' : '/'}${targetProfile || '<profile>'}` : '';

  return (
    <div className="h-full overflow-y-auto">
      <div className="mx-auto max-w-[900px] px-6 py-8">
        <ViewHeader
          title="Documents"
          subtitle="Everything you drop is parsed, summarized into the right profile's memory, and ready for Clara to use in forms and support chats."
        />

        <div
          role="button"
          tabIndex={0}
          aria-label="Upload documents"
          onClick={() => fileRef.current?.click()}
          onKeyDown={(e) => {
            if (e.key === 'Enter' || e.key === ' ') {
              e.preventDefault();
              fileRef.current?.click();
            }
          }}
          onDragOver={(e) => {
            e.preventDefault();
            setOver(true);
          }}
          onDragLeave={() => setOver(false)}
          onDrop={onDrop}
          className={clsx(
            'flex cursor-pointer flex-col items-center justify-center rounded-2xl border border-dashed px-6 py-10 text-center transition-colors duration-150',
            over ? 'border-line-strong bg-hover' : 'border-line hover:bg-hover/60',
          )}
        >
          <Upload size={22} className="text-muted" />
          <div className="mt-3 text-[15px] font-medium">Drop receipts, syllabi, screenshots or contracts</div>
          <div className="mt-1 text-[13.5px] text-muted">or click to browse · PDFs, images, documents</div>
          <div className="mt-4 flex items-center gap-2" onClick={(e) => e.stopPropagation()}>
            <span className="text-[13px] text-muted">File into</span>
            <Select
              aria-label="Profile for uploads"
              value={targetProfile}
              onChange={(e) => setUploadProfile(e.target.value)}
              className="h-8 w-auto rounded-full text-[13px]"
            >
              {profiles.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name}
                </option>
              ))}
            </Select>
          </div>
          {hintPath && (
            <div className="mt-3 flex items-center gap-1.5 text-[12.5px] text-muted">
              <FolderOpen size={13} />
              …or drop files into <span className="font-mono text-[12px] text-fg/75">{hintPath}</span>
            </div>
          )}
          <input
            ref={fileRef}
            type="file"
            multiple
            hidden
            onChange={(e) => {
              upload(Array.from(e.target.files ?? []));
              e.target.value = '';
            }}
          />
        </div>

        <AnimatePresence>
          {uploads.length > 0 && (
            <motion.div initial={{ opacity: 0, height: 0 }} animate={{ opacity: 1, height: 'auto' }} exit={{ opacity: 0, height: 0 }} transition={quick} className="overflow-hidden">
              <div className="mt-3 flex flex-col gap-1.5">
                {uploads.map((u) => (
                  <div key={u.key} className="flex items-center gap-3 rounded-xl border border-line px-3.5 py-2 text-[13.5px]">
                    <FileText size={14} className="text-muted" />
                    <span className="min-w-0 flex-1 truncate">{u.name}</span>
                    <span className="h-1 w-28 overflow-hidden rounded-full bg-hover">
                      <span className="block h-full bg-fg/50 transition-[width]" style={{ width: `${Math.round(u.progress * 100)}%` }} />
                    </span>
                  </div>
                ))}
              </div>
            </motion.div>
          )}
        </AnimatePresence>

        <div className="mt-8 mb-4 flex flex-wrap items-center gap-2">
          <div className="relative min-w-[220px] flex-1">
            <Search size={14} className="pointer-events-none absolute top-1/2 left-3 -translate-y-1/2 text-muted" />
            <Input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search documents, facts, order numbers…" className="pl-8" aria-label="Search documents" />
          </div>
          <div className="flex flex-wrap items-center gap-1">
            <FilterPill active={filter === 'all'} onClick={() => setFilter('all')}>
              All
            </FilterPill>
            {profiles.map((p) => (
              <FilterPill key={p.id} active={filter === p.id} onClick={() => setFilter(p.id)}>
                <ProfileDot color={p.color} /> {p.name}
              </FilterPill>
            ))}
          </div>
        </div>

        {!ready ? (
          <div className="space-y-3">
            <Skeleton className="h-28 w-full rounded-2xl" />
            <Skeleton className="h-28 w-full rounded-2xl" />
          </div>
        ) : docs.length === 0 ? (
          <EmptyState icon={<FileText size={26} />} title={q || filter !== 'all' ? 'No matching documents' : 'No documents yet'} body="Drop a file above, send one to the Telegram bot, or attach it in chat." />
        ) : (
          <div className="flex flex-col gap-3">
            <AnimatePresence initial={false}>
              {docs.map((d) => (
                <DocumentCard key={d.id} doc={d} focused={focus === d.id} />
              ))}
            </AnimatePresence>
          </div>
        )}
      </div>
    </div>
  );
}

function FilterPill({ active, onClick, children }: { active: boolean; onClick: () => void; children: ReactNode }) {
  return (
    <button
      type="button"
      aria-pressed={active}
      onClick={onClick}
      className={clsx(
        'inline-flex h-8 items-center gap-1.5 rounded-full px-3 text-[13px] transition-colors',
        active ? 'bg-active text-fg' : 'text-muted hover:bg-hover hover:text-fg',
      )}
    >
      {children}
    </button>
  );
}
