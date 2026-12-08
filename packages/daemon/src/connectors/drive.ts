import { env, type AccountConfig } from '../core/config.js';
import { kvGet, kvSet } from '../core/db.js';
import { truncate } from '../core/util.js';
import { extractFromBuffer } from '../docs/ingest.js';
import { accessToken, DRIVE_SCOPES, EDIT_SCOPES, friendlyGoogleError, gfetch, gfetchRaw, GoogleAuthError, grantedScopes, hasGoogleToken } from './google.js';

/** Clara's folder in the user's Drive, and what it was called before the rename. */
const DRAFTS_FOLDER = 'Clara drafts';
const OLD_DRAFTS_FOLDER = 'Bearo drafts';

/** In-flight folder lookups, per OAuth client + address. */
const folderLookups = new Map<string, Promise<string>>();

const API = 'https://www.googleapis.com/drive/v3';
const UPLOAD = 'https://www.googleapis.com/upload/drive/v3';
const FOLDER = 'application/vnd.google-apps.folder';
const FIELDS = 'id,name,mimeType,modifiedTime,webViewLink,size,owners(displayName,emailAddress)';

export interface DriveFile {
  id: string;
  name: string;
  mimeType: string;
  modifiedTime: string;
  webViewLink: string | null;
  size: number | null;
  owner: string | null;
}

interface RawFile {
  id: string;
  name: string;
  mimeType: string;
  modifiedTime?: string;
  webViewLink?: string;
  size?: string;
  owners?: Array<{ displayName?: string; emailAddress?: string }>;
}

const toFile = (f: RawFile): DriveFile => ({
  id: f.id,
  name: f.name,
  mimeType: f.mimeType,
  modifiedTime: f.modifiedTime ?? '',
  webViewLink: f.webViewLink ?? null,
  size: f.size ? Number(f.size) : null,
  owner: f.owners?.[0]?.displayName ?? f.owners?.[0]?.emailAddress ?? null,
});

/** Google-native formats and what to export them as. */
const EXPORT: Record<string, { mime: string; label: string }> = {
  'application/vnd.google-apps.document': { mime: 'text/plain', label: 'Google Doc' },
  'application/vnd.google-apps.spreadsheet': { mime: 'text/csv', label: 'Google Sheet (first tab)' },
  'application/vnd.google-apps.presentation': { mime: 'text/plain', label: 'Google Slides' },
};

const q = (s: string) => s.replace(/\\/g, '\\\\').replace(/'/g, "\\'");

export function kindLabel(mime: string): string {
  if (EXPORT[mime]) return EXPORT[mime]!.label;
  if (mime === FOLDER) return 'Folder';
  if (mime === 'application/pdf') return 'PDF';
  if (mime.includes('wordprocessingml')) return 'Word';
  if (mime.startsWith('image/')) return 'Image';
  return mime.split('/').pop() ?? mime;
}

export class DriveAccount {
  constructor(readonly cfg: AccountConfig & { profileId: string }) {}

  get address() {
    return this.cfg.email ?? '';
  }

  async ready(): Promise<{ ok: boolean; detail: string | null; needsAuth?: boolean }> {
    if (!this.cfg.email) return { ok: false, detail: 'Add the Google address for this account in Connections' };
    if (!(await hasGoogleToken(this.cfg.email))) return { ok: false, detail: 'Waiting for Google sign-in', needsAuth: true };
    const scopes = await grantedScopes(this.cfg.email);
    if (!DRIVE_SCOPES.every((s) => scopes.includes(s))) return { ok: false, detail: 'Sign in with Google again to allow Drive access', needsAuth: true };
    // Reading works without these; the sign-in button is how the user grants them.
    if (!EDIT_SCOPES.every((s) => scopes.includes(s))) return { ok: false, detail: 'Sign in with Google again to let Clara edit Sheets and Docs (reading works)', needsAuth: true };
    try {
      const about = await gfetch<{ user?: { emailAddress?: string } }>(this.address, `${API}/about?fields=user(emailAddress)`);
      return { ok: true, detail: about.user?.emailAddress ?? this.address };
    } catch (e) {
      return { ok: false, detail: e instanceof Error ? e.message : String(e) };
    }
  }

  /** Name and full-text search, newest first when there is no text query. */
  async search(opts: { query?: string; type?: 'doc' | 'sheet' | 'slides' | 'pdf' | 'folder'; folderId?: string; limit?: number }): Promise<DriveFile[]> {
    const terms = ['trashed = false'];
    if (opts.query?.trim()) terms.push(`(name contains '${q(opts.query.trim())}' or fullText contains '${q(opts.query.trim())}')`);
    if (opts.folderId) terms.push(`'${q(opts.folderId)}' in parents`);
    const typeMime = { doc: 'application/vnd.google-apps.document', sheet: 'application/vnd.google-apps.spreadsheet', slides: 'application/vnd.google-apps.presentation', pdf: 'application/pdf', folder: FOLDER };
    if (opts.type) terms.push(`mimeType = '${typeMime[opts.type]}'`);
    // 1–50; anything else (missing, NaN, zero, negative) means the default 20.
    const limit = typeof opts.limit === 'number' && Number.isFinite(opts.limit) && opts.limit >= 1 ? Math.min(50, Math.floor(opts.limit)) : 20;
    const p = new URLSearchParams({
      q: terms.join(' and '),
      pageSize: String(limit),
      fields: `files(${FIELDS})`,
      supportsAllDrives: 'true',
      includeItemsFromAllDrives: 'true',
    });
    // Drive refuses a sort order on full-text queries (they come back by relevance).
    if (!opts.query?.trim()) p.set('orderBy', 'modifiedTime desc');
    const r = await gfetch<{ files?: RawFile[] }>(this.address, `${API}/files?${p}`);
    return (r.files ?? []).map(toFile);
  }

  async meta(id: string): Promise<DriveFile> {
    return toFile(await gfetch<RawFile>(this.address, `${API}/files/${encodeURIComponent(id)}?fields=${FIELDS}&supportsAllDrives=true`));
  }

  /** The file's readable text: Google formats are exported, PDFs and Word files are parsed. */
  async readText(id: string): Promise<{ file: DriveFile; text: string }> {
    const file = await this.meta(id);
    if (file.mimeType === FOLDER) {
      const kids = await this.search({ folderId: id, limit: 50 });
      return { file, text: kids.map((k) => `- ${k.name} (${kindLabel(k.mimeType)}) id=${k.id}`).join('\n') || '(empty folder)' };
    }
    const exp = EXPORT[file.mimeType];
    if (exp) {
      const res = await gfetchRaw(this.address, `${API}/files/${encodeURIComponent(id)}/export?mimeType=${encodeURIComponent(exp.mime)}`);
      return { file, text: await res.text() };
    }
    if (file.mimeType.startsWith('application/vnd.google-apps')) throw new Error(`${file.name} is a ${kindLabel(file.mimeType)}, which Clara can’t read as text.`);
    if (file.size && file.size > 25 * 1024 * 1024) throw new Error(`${file.name} is too large to read (${Math.round(file.size / 1048576)} MB).`);
    const res = await gfetchRaw(this.address, `${API}/files/${encodeURIComponent(id)}?alt=media&supportsAllDrives=true`);
    const buf = Buffer.from(await res.arrayBuffer());
    const { text } = await extractFromBuffer(buf, file.mimeType);
    if (!text.trim()) throw new Error(`${file.name} has no readable text (it may be a scan or an image).`);
    return { file, text };
  }

  /**
   * The kv key for Clara's folder id. It includes the OAuth client: Drive only lets an app write to folders that same
   * client made (drive.file), so a folder made under another client id is readable but not writable.
   */
  private get folderKey() {
    return `drive.folder.${env.googleClientId}.${this.address.toLowerCase()}`;
  }

  /** Clara's own folder ("Clara drafts"), created on first use. One lookup at a time per address, so two first saves don't make two folders. */
  private folder(): Promise<string> {
    const key = this.folderKey;
    let p = folderLookups.get(key);
    if (!p) {
      p = this.findOrMakeFolder(key).finally(() => folderLookups.delete(key));
      folderLookups.set(key, p);
    }
    return p;
  }

  private async findOrMakeFolder(key: string): Promise<string> {
    type Folder = { id: string; name?: string; trashed?: boolean; capabilities?: { canAddChildren?: boolean } };
    // Readable isn't enough: the folder has to take new files.
    const writable = (f: Omit<Folder, 'id'>) => !f.trashed && f.capabilities?.canAddChildren !== false;
    const cached = kvGet<string | null>(key, null);
    if (cached) {
      const f = await gfetch<Omit<Folder, 'id'>>(
        this.address,
        `${API}/files/${encodeURIComponent(cached)}?fields=name,trashed,capabilities(canAddChildren)&supportsAllDrives=true`,
      ).catch(() => null);
      if (f && writable(f)) {
        await this.renameOldFolder(cached, f.name);
        return cached;
      }
      kvSet(key, null);
    }
    const found = await gfetch<{ files?: Folder[] }>(
      this.address,
      `${API}/files?${new URLSearchParams({
        q: `mimeType = '${FOLDER}' and trashed = false and appProperties has { key='dot' and value='drafts' }`,
        fields: 'files(id,name,capabilities(canAddChildren))',
      })}`,
    );
    const hit = found.files?.find(writable);
    let id = hit?.id;
    if (hit) await this.renameOldFolder(hit.id, hit.name);
    if (!id) {
      const made = await gfetch<{ id: string }>(this.address, `${API}/files?fields=id`, {
        method: 'POST',
        body: JSON.stringify({ name: DRAFTS_FOLDER, mimeType: FOLDER, appProperties: { dot: 'drafts' } }),
      });
      id = made.id;
    }
    kvSet(key, id);
    return id;
  }

  /** The folder made before the rename to Clara is renamed to match, once, unless the user gave it a name of their own. */
  private async renameOldFolder(id: string, name: string | undefined): Promise<void> {
    if (name !== OLD_DRAFTS_FOLDER) return;
    await gfetch(this.address, `${API}/files/${encodeURIComponent(id)}?fields=id&supportsAllDrives=true`, {
      method: 'PATCH',
      body: JSON.stringify({ name: DRAFTS_FOLDER }),
    }).catch(() => {
      /* it still works under the old name */
    });
  }

  /** Create a new Google Doc from HTML inside Clara's folder. Never touches existing files. */
  createDoc(name: string, html: string): Promise<DriveFile> {
    return this.createConverted(name, 'application/vnd.google-apps.document', 'text/html; charset=UTF-8', Buffer.from(html, 'utf8'));
  }

  /** Create a new Google Sheet from an Excel workbook inside Clara's folder (formulas and formatting carry over). */
  createSheet(name: string, xlsx: Buffer): Promise<DriveFile> {
    return this.createConverted(name, 'application/vnd.google-apps.spreadsheet', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', xlsx);
  }

  /** Upload a file into Clara's folder, converted to a Google format. Never touches existing files. */
  private async createConverted(name: string, googleMime: string, contentType: string, data: Buffer): Promise<DriveFile> {
    for (let attempt = 1; ; attempt++) {
      const parent = await this.folder();
      const boundary = `dot${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
      const meta = { name: truncate(name, 200), mimeType: googleMime, parents: [parent] };
      const body = Buffer.concat([
        Buffer.from(`--${boundary}\r\ncontent-type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify(meta)}\r\n--${boundary}\r\ncontent-type: ${contentType}\r\n\r\n`, 'utf8'),
        data,
        Buffer.from(`\r\n--${boundary}--`, 'utf8'),
      ]);
      const res = await fetch(`${UPLOAD}/files?uploadType=multipart&fields=${FIELDS}&supportsAllDrives=true`, {
        method: 'POST',
        headers: { authorization: `Bearer ${await accessToken(this.address)}`, 'content-type': `multipart/related; boundary=${boundary}` },
        body,
      });
      if (res.ok) return toFile((await res.json()) as RawFile);
      if (res.status === 401) throw new GoogleAuthError(`Google rejected the token for ${this.address}; reconnect it in Connections.`);
      const detail = (await res.text()).slice(0, 600);
      // 403 on the parent: the cached folder can't take new files after all. Forget it and try once more.
      if (res.status === 403 && attempt === 1) {
        if (kvGet<string | null>(this.folderKey, null) === parent) kvSet(this.folderKey, null);
        continue;
      }
      throw new Error(friendlyGoogleError(res.status, detail));
    }
  }
}
