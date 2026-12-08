import fs from 'node:fs';
import path from 'node:path';
import { watch } from 'chokidar';
import type { DocumentRecord, ExtractedDate } from '@dot/shared';
import { config, getProfile, paths, profileName } from '../core/config.js';
import { hub } from '../core/hub.js';
import { logger } from '../core/log.js';
import { getSettings } from '../core/settings.js';
import { errMsg, mimeFor, safeFileName, sha256, stripHtml, truncate, uid } from '../core/util.js';
import { canTranscribe, checkedZip, heicToJpeg, ODS_MIME, PPTX_MIME, readPdf, readPptx, readXlsx, transcribe, XLS_MIME, XLSM_MIME, XLSX_MIME } from './formats.js';
import { officeConvert } from './office.js';
import { redact } from '../core/vault.js';
import { llm } from '../llm/router.js';
import { createNote, deleteNotesFromDocument, indexOwner, removeOwner } from '../store/memory.js';
import { startActivity, updateActivity } from '../store/messages.js';
import { addObservation, docs, type DocFull } from '../store/misc.js';

const log = logger('documents');

/**
 * An old Excel (.xls) or OpenDocument (.ods) spreadsheet's text. Many ".xls" downloads (bank and school exports) are
 * really a web page or tab-separated text, read as such; real ones are turned into .xlsx by LibreOffice, when it's
 * installed, and read like any workbook.
 */
async function readOldSheet(buf: Buffer, mime: string): Promise<string> {
  const head = buf.subarray(0, 2048).toString('utf8').trimStart().toLowerCase();
  if (/^(<!doctype|<html|<\?xml[^>]*>\s*<html|<table|<meta)/.test(head)) return stripHtml(buf.toString('utf8'));
  const zip = buf[0] === 0x50 && buf[1] === 0x4b;
  const ole = buf.subarray(0, 4).toString('hex') === 'd0cf11e0';
  if (!zip && !ole && !buf.subarray(0, 4096).includes(0)) return buf.toString('utf8');
  const xlsx = await officeConvert({ data: buf, ext: mime === ODS_MIME ? 'ods' : 'xls' }, 'xlsx');
  if (xlsx) return readXlsx(xlsx);
  return `(This is an older ${mime === ODS_MIME ? 'OpenDocument' : 'Excel 97–2003'} spreadsheet, which needs LibreOffice installed to be read here. code_run can read it instead: pandas.read_excel.)`;
}

async function extractText(file: string, mime: string): Promise<{ text: string; images: Array<{ mime: string; data: string }> }> {
  return extractFromBuffer(fs.readFileSync(file), mime);
}

/**
 * Readable text from a file's bytes: PDF (scans come back as page images), Word, Excel, PowerPoint, HTML, email,
 * plain text and audio (transcribed). Images come back as base64 for vision.
 */
export async function extractFromBuffer(buf: Buffer, mime: string): Promise<{ text: string; images: Array<{ mime: string; data: string }> }> {
  if (mime === 'application/pdf') return readPdf(buf);
  if (mime === 'image/heic' || mime === 'image/heif') return { text: '', images: [{ mime: 'image/jpeg', data: (await heicToJpeg(buf)).toString('base64') }] };
  if (mime.startsWith('image/')) {
    // Vision models read photos and screenshots, not vector or icon formats.
    if (!/^image\/(png|jpeg|webp|gif)$/.test(mime)) return { text: '', images: [] };
    return { text: '', images: [{ mime, data: buf.toString('base64') }] };
  }
  if (mime === XLSX_MIME || mime === XLSM_MIME) return { text: await readXlsx(buf), images: [] };
  if (mime === XLS_MIME || mime === ODS_MIME) return { text: await readOldSheet(buf, mime), images: [] };
  if (mime === PPTX_MIME) return { text: await readPptx(buf), images: [] };
  if (canTranscribe(mime)) return { text: await transcribe(buf, mime), images: [] };
  if (mime === 'application/vnd.openxmlformats-officedocument.wordprocessingml.document') {
    await checkedZip(buf, 'document');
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
    ? [
        {
          type: 'text' as const,
          text: `${intro}\nThe document is the attached image${images.length > 1 ? 's, one per page' : ''}.${text.trim() ? `\nText found in it:\n${truncate(redact(text), 4000)}` : ''}`,
        },
        ...images.map((i) => ({ type: 'image' as const, mime: i.mime, data: i.data })),
      ]
    : `${intro}\n\nDocument text:\n${truncate(redact(text), 60_000)}`;
  return llm.json<Analysis>(ANALYZE, content, { role: images.length ? 'agent' : 'fast', maxTokens: Math.min(16_000, 3000 + 1500 * Math.max(0, images.length - 1)) });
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
    if (!text.trim() && !images.length) throw new Error(canTranscribe(rec.mime) ? 'No speech found in the recording.' : 'No readable text (an unsupported file type, or an empty file).');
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
    // A scan's words come from reading its pages; any text layer it had is only a page number or a note.
    const fullText = images.length && a?.transcription ? [a.transcription, text].filter((t) => t.trim()).join('\n\n') : text || a?.transcription || '';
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
    log.warn(`ingest “${rec.name}” failed`, errMsg(e));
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

const MAX_DROP = 80 * 1024 * 1024;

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
      // The same limit as uploading in the app: a huge file would be read whole into memory (and then copied).
      const size = fs.statSync(file).size;
      if (size > MAX_DROP) {
        const destDir = path.join(processed, '_too-big');
        fs.mkdirSync(destDir, { recursive: true });
        fs.renameSync(file, path.join(destDir, `${Date.now()}-${path.basename(file)}`));
        log.warn(`dropzone ${rel}: ${Math.round(size / 1048576)} MB is over the ${MAX_DROP / 1048576} MB limit; moved to .processed/_too-big`);
        hub.notice({
          level: 'warning',
          title: 'File too big for Clara',
          body: `${path.basename(file)} is over ${MAX_DROP / 1048576} MB, so it wasn't read. It was moved to the dropzone's .processed/_too-big folder.`,
        });
        return;
      }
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
