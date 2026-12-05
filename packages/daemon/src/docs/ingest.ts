import fs from 'node:fs';
import path from 'node:path';
import { watch } from 'chokidar';
import type { DocumentRecord, ExtractedDate } from '@dot/shared';
import { config, getProfile, paths, profileName } from '../core/config.js';
import { hub } from '../core/hub.js';
import { logger } from '../core/log.js';
import { getSettings } from '../core/settings.js';
import { errMsg, mimeFor, safeFileName, sha256, stripHtml, truncate, uid } from '../core/util.js';
import { redact } from '../core/vault.js';
import { llm } from '../llm/router.js';
import { createNote, deleteNotesFromDocument, indexOwner, removeOwner } from '../store/memory.js';
import { startActivity, updateActivity } from '../store/messages.js';
import { addObservation, docs, type DocFull } from '../store/misc.js';

const log = logger('documents');

async function extractText(file: string, mime: string): Promise<{ text: string; images: Array<{ mime: string; data: string }> }> {
  return extractFromBuffer(fs.readFileSync(file), mime);
}

/** Readable text from a file's bytes (PDF, Word, HTML, email, plain text); images come back as base64 for vision. */
export async function extractFromBuffer(buf: Buffer, mime: string): Promise<{ text: string; images: Array<{ mime: string; data: string }> }> {
  if (mime === 'application/pdf') {
    const { extractText: pdfText, getDocumentProxy } = await import('unpdf');
    const pdf = await getDocumentProxy(new Uint8Array(buf));
    const { text } = await pdfText(pdf, { mergePages: true });
    return { text: text.replace(/[ \t]+\n/g, '\n').trim(), images: [] };
  }
  if (mime.startsWith('image/')) {
    if (mime === 'image/heic') return { text: '', images: [] };
    return { text: '', images: [{ mime, data: buf.toString('base64') }] };
  }
  if (mime === 'application/vnd.openxmlformats-officedocument.wordprocessingml.document') {
    const mammoth = await import('mammoth');
    const r = await mammoth.extractRawText({ buffer: buf });
    return { text: r.value, images: [] };
  }
  if (mime === 'text/html') return { text: stripHtml(buf.toString('utf8')), images: [] };
  if (mime === 'message/rfc822') {
    const { simpleParser } = await import('mailparser');
    const p = await simpleParser(buf);
    return { text: `From: ${p.from?.text ?? ''}\nSubject: ${p.subject ?? ''}\nDate: ${p.date?.toISOString() ?? ''}\n\n${p.text ?? ''}`, images: [] };
  }
  if (mime.startsWith('text/') || mime === 'application/json') return { text: buf.toString('utf8'), images: [] };
  return { text: '', images: [] };
}

interface Analysis {
  title: string;
  docType: string;
  summary: string;
  facts: Array<{ label: string; value: string }>;
  dates: ExtractedDate[];
  profileId?: string;
  transcription?: string;
}

const ANALYZE = `You index personal documents for an assistant (receipts, invoices, syllabi, contracts, letters, screenshots, tickets, statements).
Return JSON: {
 "title": short human title,
 "docType": one of receipt|invoice|syllabus|contract|statement|letter|ticket|screenshot|form|id_document|schedule|notes|other,
 "summary": 2-4 sentences: what it is and why it matters,
 "facts": [{"label","value"}] — key references only: merchant, order/confirmation/case numbers, amounts, account (last 4 digits only), course, instructor, policy, deadlines, contact channels. Max 15.
 "dates": [{"title","date":"YYYY-MM-DD","time":"HH:mm"|null,"kind":"due|exam|appointment|event|payment|other"}] — every actionable date (assignment due dates, exams, appointments, payment due, return windows). Use the document's own year; resolve relative dates against today.
 "profileId": which profile this belongs to (only if asked),
 "transcription": for images only — all legible text, verbatim
}
Never include full card numbers, SSNs or passwords in facts.`;

async function analyze(name: string, text: string, images: Array<{ mime: string; data: string }>, askProfile: boolean): Promise<Analysis | null> {
  if (!llm.configured()) return null;
  const profiles = askProfile
    ? `\nProfiles to choose from for "profileId":\n${config.profiles.map((p) => `- ${p.id}: ${p.name}${p.description ? ` — ${p.description}` : ''}`).join('\n')}`
    : '';
  const intro = `Today is ${new Date().toDateString()}. File name: ${name}.${profiles}`;
  const content = images.length
    ? [{ type: 'text' as const, text: `${intro}\nThe document is the attached image.` }, ...images.map((i) => ({ type: 'image' as const, mime: i.mime, data: i.data }))]
    : `${intro}\n\nDocument text:\n${truncate(redact(text), 60_000)}`;
  return llm.json<Analysis>(ANALYZE, content, { role: images.length ? 'agent' : 'fast', maxTokens: 3000 });
}

export async function ingestBuffer(input: {
  buffer: Buffer;
  name: string;
  profileId: string | null;
  source: DocumentRecord['source'];
  mime?: string;
}): Promise<DocFull> {
  const mime = input.mime && input.mime !== 'application/octet-stream' ? input.mime : mimeFor(input.name);
  const sha = sha256(input.buffer);
  const tentativeProfile = input.profileId && getProfile(input.profileId) ? input.profileId : getSettings().defaultProfileId;
  const dupe = docs.bySha(sha, tentativeProfile);
  if (dupe) return dupe;

  const id = uid('doc');
  const dir = path.join(paths.files, tentativeProfile);
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${id}__${safeFileName(input.name)}`);
  fs.writeFileSync(file, input.buffer);
  const rec = docs.insert({
    id,
    profileId: tentativeProfile,
    name: input.name,
    mime,
    size: input.buffer.length,
    sha256: sha,
    path: file,
    source: input.source,
    status: 'processing',
    title: null,
    docType: null,
    summary: null,
    facts: [],
    dates: [],
    text: null,
    error: null,
  });
  void process(rec, !input.profileId && config.profiles.length > 1);
  return rec;
}

async function process(rec: DocFull, classifyProfile: boolean) {
  const act = startActivity({
    tool: 'document_ingest',
    title: `Indexing ${rec.name}`,
    profileId: rec.profileId,
    inChat: rec.source !== 'chat',
  });
  try {
    const { text, images } = await extractText(rec.path, rec.mime);
    if (!text.trim() && !images.length) throw new Error(rec.mime === 'image/heic' ? 'HEIC images are not supported yet — export as JPEG/PNG.' : 'No readable text (scanned PDF or unsupported type).');
    const a = await analyze(rec.name, text, images, classifyProfile);
    // Deleted while it was being read: don't bring it back as notes, an index entry or a moved file.
    if (!docs.get(rec.id)) {
      updateActivity(act.id, { status: 'done', summary: 'Deleted before indexing finished' });
      return;
    }
    let profileId = rec.profileId;
    if (classifyProfile && a?.profileId && getProfile(a.profileId) && a.profileId !== rec.profileId) {
      profileId = a.profileId;
      const dir = path.join(paths.files, profileId);
      fs.mkdirSync(dir, { recursive: true });
      const moved = path.join(dir, path.basename(rec.path));
      fs.renameSync(rec.path, moved);
      rec.path = moved;
    }
    const fullText = text || a?.transcription || '';
    const dates = (a?.dates ?? []).filter((d) => /^\d{4}-\d{2}-\d{2}$/.test(d.date)).map((d) => ({ ...d, time: d.time || null }));
    docs.update(rec.id, {
      profileId,
      path: rec.path,
      status: 'ready',
      title: a?.title ?? rec.name,
      docType: a?.docType ?? null,
      summary: a?.summary ?? (llm.configured() ? null : 'Indexed (no LLM configured for summaries).'),
      facts: (a?.facts ?? []).slice(0, 20),
      dates,
      text: fullText,
    });
    indexOwner('document', rec.id, profileId, `${a?.title ?? rec.name}\n${a?.summary ?? ''}\n${fullText}`);
    if (a) {
      createNote({
        profileId,
        kind: 'document',
        title: a.title || rec.name,
        body: `${a.summary}\n${a.facts.map((f) => `- ${f.label}: ${f.value}`).join('\n')}${
          dates.length ? `\nDates:\n${dates.map((d) => `- ${d.date}${d.time ? ` ${d.time}` : ''} ${d.title} (${d.kind})`).join('\n')}` : ''
        }\n(document id ${rec.id})`,
        tags: [a.docType, 'document'].filter(Boolean),
        sourceDocumentId: rec.id,
      });
    }
    const future = dates.filter((d) => Date.parse(d.date) >= Date.now() - 86400_000);
    if (future.length) {
      addObservation({
        profileId,
        source: 'documents',
        kind: 'document_dates',
        title: `${a?.title ?? rec.name}: ${future.length} upcoming date${future.length === 1 ? '' : 's'}`,
        body: future.map((d) => `${d.date}${d.time ? ` ${d.time}` : ''} — ${d.title} (${d.kind})`).join('\n'),
        data: { documentId: rec.id, dates: future },
        urgency: 'normal',
      });
    }
    updateActivity(act.id, {
      status: 'done',
      title: `Indexed ${a?.title ?? rec.name}`,
      summary: [profileName(profileId), a?.docType, future.length ? `${future.length} date${future.length === 1 ? '' : 's'} found` : null].filter(Boolean).join(' • '),
      profileId,
      output: { documentId: rec.id, docType: a?.docType, dates: future },
    });
    hub.emit('document.ready', docs.get(rec.id));
  } catch (e) {
    log.warn(`ingest ${rec.name} failed`, errMsg(e));
    docs.update(rec.id, { status: 'error', error: errMsg(e) });
    updateActivity(act.id, { status: 'error', summary: truncate(errMsg(e), 100) });
  }
}

export function deleteDocument(id: string) {
  const d = docs.remove(id);
  if (!d) return false;
  removeOwner('document', id);
  deleteNotesFromDocument(id);
  try {
    fs.unlinkSync(d.path);
  } catch {
    /* already gone */
  }
  return true;
}

// ─── Dropzone watcher ───────────────────────────────────────────────────────

export function startDropzone() {
  const root = config.dropzone;
  const processed = path.join(root, '.processed');
  fs.mkdirSync(processed, { recursive: true });
  const watcher = watch(root, {
    ignoreInitial: false,
    depth: 1,
    awaitWriteFinish: { stabilityThreshold: 1500, pollInterval: 200 },
    ignored: (p: string) => p.includes(`${path.sep}.processed`) || /(^|[\\/])\.|~\$|\.tmp$|\.crdownload$|\.part$/i.test(path.basename(p)),
  });
  watcher.on('add', async (file: string) => {
    const rel = path.relative(root, file);
    const parts = rel.split(path.sep);
    const profileId = parts.length > 1 && getProfile(parts[0]!) ? parts[0]! : null;
    try {
      const buffer = fs.readFileSync(file);
      if (!buffer.length) return;
      log.info(`dropzone: ${rel}`);
      await ingestBuffer({ buffer, name: path.basename(file), profileId, source: 'dropzone' });
      const destDir = path.join(processed, profileId ?? '_inbox');
      fs.mkdirSync(destDir, { recursive: true });
      fs.renameSync(file, path.join(destDir, `${Date.now()}-${path.basename(file)}`));
    } catch (e) {
      log.warn(`dropzone ${rel}`, errMsg(e));
    }
  });
  log.info(`watching dropzone ${root}`);
  return watcher;
}
