import type { MemoryKind, MemoryNote, MemoryNoteInput, SearchResult } from '@dot/shared';
import { db, ftsQuery } from '../core/db.js';
import { hub } from '../core/hub.js';
import { logger } from '../core/log.js';
import { redact } from '../core/vault.js';
import { chunkText, json, now, parseJson, truncate, uid } from '../core/util.js';
import { llm } from '../llm/router.js';

const log = logger('memory');

interface NoteRow {
  id: string;
  profile_id: string | null;
  kind: MemoryKind;
  title: string;
  body: string;
  tags: string;
  pinned: number;
  source_document_id: string | null;
  created_at: number;
  updated_at: number;
}

const toNote = (r: NoteRow): MemoryNote => ({
  id: r.id,
  profileId: r.profile_id,
  kind: r.kind,
  title: r.title,
  body: r.body,
  tags: parseJson<string[]>(r.tags, []),
  pinned: !!r.pinned,
  sourceDocumentId: r.source_document_id,
  createdAt: r.created_at,
  updatedAt: r.updated_at,
});

// ─── Retrieval index (chunks + FTS5 + embeddings) ───────────────────────────

const vecCache = new Map<string, Float32Array>();

function toBlob(v: number[]): Buffer {
  return Buffer.from(new Float32Array(v).buffer);
}
function fromBlob(b: Buffer): Float32Array {
  return new Float32Array(b.buffer, b.byteOffset, b.byteLength / 4);
}

export function indexOwner(ownerKind: 'memory' | 'document', ownerId: string, profileId: string | null, text: string) {
  removeOwner(ownerKind, ownerId);
  const pieces = ownerKind === 'memory' ? [text] : chunkText(text);
  const ins = db.prepare('INSERT INTO chunks (id, owner_kind, owner_id, profile_id, idx, text) VALUES (?, ?, ?, ?, ?, ?)');
  const insFts = db.prepare('INSERT INTO chunks_fts (id, owner_kind, owner_id, profile_id, text) VALUES (?, ?, ?, ?, ?)');
  const ids: string[] = [];
  db.transaction(() => {
    pieces.forEach((p, i) => {
      const id = uid('chk');
      ids.push(id);
      ins.run(id, ownerKind, ownerId, profileId, i, p);
      insFts.run(id, ownerKind, ownerId, profileId ?? '', p);
    });
  })();
  void embedChunks(ids, pieces);
}

async function embedChunks(ids: string[], texts: string[]) {
  if (!ids.length || !llm.embedder()) return;
  const vecs = await llm.embed(texts);
  if (!vecs) return;
  const upd = db.prepare('UPDATE chunks SET embedding = ? WHERE id = ?');
  db.transaction(() => {
    vecs.forEach((v, i) => {
      upd.run(toBlob(v), ids[i]);
      vecCache.set(ids[i]!, new Float32Array(v));
    });
  })();
}

export function removeOwner(ownerKind: 'memory' | 'document', ownerId: string) {
  const ids = db.prepare('SELECT id FROM chunks WHERE owner_kind = ? AND owner_id = ?').all(ownerKind, ownerId) as Array<{ id: string }>;
  for (const { id } of ids) vecCache.delete(id);
  db.prepare('DELETE FROM chunks WHERE owner_kind = ? AND owner_id = ?').run(ownerKind, ownerId);
  db.prepare('DELETE FROM chunks_fts WHERE owner_kind = ? AND owner_id = ?').run(ownerKind, ownerId);
}

/** Embed anything indexed while no embedding provider was available. */
export async function backfillEmbeddings() {
  if (!llm.embedder()) return;
  const rows = db.prepare('SELECT id, text FROM chunks WHERE embedding IS NULL LIMIT 512').all() as Array<{ id: string; text: string }>;
  if (rows.length) {
    log.info(`embedding ${rows.length} chunks`);
    await embedChunks(
      rows.map((r) => r.id),
      rows.map((r) => r.text),
    );
  }
}

function cosine(a: Float32Array, b: Float32Array): number {
  let dot = 0;
  let na = 0;
  let nb = 0;
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) {
    dot += a[i]! * b[i]!;
    na += a[i]! * a[i]!;
    nb += b[i]! * b[i]!;
  }
  return dot / (Math.sqrt(na) * Math.sqrt(nb) || 1);
}

interface Hit {
  chunkId: string;
  ownerKind: 'memory' | 'document';
  ownerId: string;
  profileId: string | null;
  text: string;
  score: number;
}

/**
 * Hybrid search (BM25 + cosine, fused by reciprocal rank) restricted to the
 * given profiles plus global notes. This is the isolation boundary for recall.
 */
export async function searchIndex(query: string, profiles: string[], opts: { limit?: number; ownerKind?: 'memory' | 'document' } = {}): Promise<Hit[]> {
  const limit = opts.limit ?? 8;
  const scope = (pid: string | null) => pid === null || pid === '' || profiles.includes(pid);
  const fused = new Map<string, Hit & { rrf: number }>();
  const add = (h: Hit, rank: number) => {
    const cur = fused.get(h.chunkId);
    const rrf = 1 / (60 + rank);
    if (cur) cur.rrf += rrf;
    else fused.set(h.chunkId, { ...h, rrf });
  };

  const fq = ftsQuery(query);
  if (fq) {
    // Scoped in SQL, before the limit: otherwise another profile's many matches can crowd out every one of this one's.
    const inScope = profiles.length ? ` OR profile_id IN (${profiles.map(() => '?').join(',')})` : '';
    const kind = opts.ownerKind ? ' AND owner_kind = ?' : '';
    const rows = db
      .prepare(
        `SELECT id, owner_kind, owner_id, profile_id, text, bm25(chunks_fts) AS score FROM chunks_fts WHERE chunks_fts MATCH ? AND (profile_id IS NULL OR profile_id = ''${inScope})${kind} ORDER BY score LIMIT 60`,
      )
      .all(fq, ...profiles, ...(opts.ownerKind ? [opts.ownerKind] : [])) as Array<{ id: string; owner_kind: 'memory' | 'document'; owner_id: string; profile_id: string; text: string; score: number }>;
    rows
      .filter((r) => scope(r.profile_id || null) && (!opts.ownerKind || r.owner_kind === opts.ownerKind))
      .forEach((r, i) =>
        add({ chunkId: r.id, ownerKind: r.owner_kind, ownerId: r.owner_id, profileId: r.profile_id || null, text: r.text, score: -r.score }, i),
      );
  }

  if (llm.embedder()) {
    const qv = (await llm.embed([query]))?.[0];
    if (qv) {
      const q = new Float32Array(qv);
      const params: unknown[] = [];
      let where = 'embedding IS NOT NULL AND (profile_id IS NULL';
      if (profiles.length) {
        where += ` OR profile_id IN (${profiles.map(() => '?').join(',')})`;
        params.push(...profiles);
      }
      where += ')';
      if (opts.ownerKind) {
        where += ' AND owner_kind = ?';
        params.push(opts.ownerKind);
      }
      const rows = db.prepare(`SELECT id, owner_kind, owner_id, profile_id, text, embedding FROM chunks WHERE ${where}`).all(...params) as Array<{
        id: string;
        owner_kind: 'memory' | 'document';
        owner_id: string;
        profile_id: string | null;
        text: string;
        embedding: Buffer;
      }>;
      rows
        .map((r) => {
          let v = vecCache.get(r.id);
          if (!v) {
            v = fromBlob(r.embedding);
            vecCache.set(r.id, v);
          }
          return { r, s: cosine(q, v) };
        })
        .filter((x) => x.s > 0.2)
        .sort((a, b) => b.s - a.s)
        .slice(0, 60)
        .forEach(({ r, s }, i) => add({ chunkId: r.id, ownerKind: r.owner_kind, ownerId: r.owner_id, profileId: r.profile_id, text: r.text, score: s }, i));
    }
  }

  return [...fused.values()].sort((a, b) => b.rrf - a.rrf).slice(0, limit);
}

// ─── Notes CRUD ─────────────────────────────────────────────────────────────

export function listNotes(opts: { profiles?: string[] | null; kinds?: MemoryKind[] } = {}): MemoryNote[] {
  let rows = db.prepare('SELECT * FROM memory ORDER BY pinned DESC, updated_at DESC').all() as NoteRow[];
  if (opts.profiles) rows = rows.filter((r) => r.profile_id === null || opts.profiles!.includes(r.profile_id));
  if (opts.kinds) rows = rows.filter((r) => opts.kinds!.includes(r.kind));
  return rows.map(toNote);
}

export function getNote(id: string): MemoryNote | null {
  const r = db.prepare('SELECT * FROM memory WHERE id = ?').get(id) as NoteRow | undefined;
  return r ? toNote(r) : null;
}

export function createNote(input: MemoryNoteInput & { sourceDocumentId?: string | null }): MemoryNote {
  const ts = now();
  const note: MemoryNote = {
    id: uid('mem'),
    profileId: input.profileId ?? null,
    kind: input.kind,
    title: redact(input.title.trim()) || truncate(input.body, 60),
    body: redact(input.body.trim()),
    tags: input.tags ?? [],
    pinned: !!input.pinned,
    sourceDocumentId: input.sourceDocumentId ?? null,
    createdAt: ts,
    updatedAt: ts,
  };
  db.prepare(
    'INSERT INTO memory (id, profile_id, kind, title, body, tags, pinned, source_document_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
  ).run(note.id, note.profileId, note.kind, note.title, note.body, json(note.tags), note.pinned ? 1 : 0, note.sourceDocumentId, ts, ts);
  indexOwner('memory', note.id, note.profileId, `${note.title}\n${note.body}\n${note.tags.join(' ')}`);
  hub.send({ type: 'memory', note });
  return note;
}

export function updateNote(id: string, patch: Partial<MemoryNoteInput>): MemoryNote | null {
  const cur = getNote(id);
  if (!cur) return null;
  const next: MemoryNote = {
    ...cur,
    profileId: patch.profileId !== undefined ? patch.profileId : cur.profileId,
    kind: patch.kind ?? cur.kind,
    title: patch.title !== undefined ? redact(patch.title) : cur.title,
    body: patch.body !== undefined ? redact(patch.body) : cur.body,
    tags: patch.tags ?? cur.tags,
    pinned: patch.pinned ?? cur.pinned,
    updatedAt: now(),
  };
  db.prepare('UPDATE memory SET profile_id=?, kind=?, title=?, body=?, tags=?, pinned=?, updated_at=? WHERE id=?').run(
    next.profileId,
    next.kind,
    next.title,
    next.body,
    json(next.tags),
    next.pinned ? 1 : 0,
    next.updatedAt,
    id,
  );
  indexOwner('memory', id, next.profileId, `${next.title}\n${next.body}\n${next.tags.join(' ')}`);
  hub.send({ type: 'memory', note: next });
  return next;
}

export function deleteNote(id: string): boolean {
  const r = db.prepare('DELETE FROM memory WHERE id = ?').run(id);
  removeOwner('memory', id);
  if (r.changes) hub.send({ type: 'memory.removed', id });
  return r.changes > 0;
}

/** Notes made from a document (its summary and facts), removed with the document. */
export function deleteNotesFromDocument(documentId: string) {
  const ids = db.prepare('SELECT id FROM memory WHERE source_document_id = ?').all(documentId) as Array<{ id: string }>;
  for (const { id } of ids) deleteNote(id);
}

export async function search(query: string, profiles: string[], limit = 10): Promise<SearchResult[]> {
  const hits = await searchIndex(query, profiles, { limit: limit * 2 });
  const seen = new Set<string>();
  const out: SearchResult[] = [];
  for (const h of hits) {
    const key = `${h.ownerKind}:${h.ownerId}`;
    if (seen.has(key)) continue;
    seen.add(key);
    let title = '';
    if (h.ownerKind === 'memory') title = getNote(h.ownerId)?.title ?? 'Note';
    else {
      const d = db.prepare('SELECT name, title FROM documents WHERE id = ?').get(h.ownerId) as { name: string; title: string | null } | undefined;
      title = d?.title || d?.name || 'Document';
    }
    out.push({ kind: h.ownerKind, id: h.ownerId, profileId: h.profileId, title, snippet: truncate(h.text, 280), score: h.score });
    if (out.length >= limit) break;
  }
  return out;
}

/** Memory context injected into every agent turn for the given profile scope. */
export async function contextFor(profiles: string[], query: string) {
  const all = listNotes({ profiles });
  const preferences = all.filter((n) => n.kind === 'preference');
  const feedback = all.filter((n) => n.kind === 'feedback');
  const scratchpads = all.filter((n) => n.kind === 'scratchpad' && (n.pinned || now() - n.updatedAt < 14 * 86400_000)).slice(0, 8);
  const skip = new Set([...preferences, ...feedback, ...scratchpads].map((n) => n.id));
  // untrusted: text from the user's files (or a note made from one), which goes to the model as data, never as
  // part of its instructions.
  let relevant: Array<{ title: string; text: string; kind: string; profileId: string | null; untrusted: boolean }> = [];
  if (query.trim()) {
    try {
      const hits = await searchIndex(query, profiles, { limit: 8 });
      relevant = hits
        .filter((h) => !(h.ownerKind === 'memory' && skip.has(h.ownerId)))
        .map((h) => {
          const note = h.ownerKind === 'memory' ? getNote(h.ownerId) : null;
          return {
            title: h.ownerKind === 'memory' ? (note?.title ?? 'Note') : `Document ${h.ownerId}`,
            text: truncate(h.text, 700),
            kind: h.ownerKind,
            profileId: h.profileId,
            untrusted: h.ownerKind === 'document' || !!note?.sourceDocumentId,
          };
        });
    } catch (e) {
      log.warn('memory search failed', e);
    }
  }
  return { preferences, feedback, scratchpads, relevant };
}
