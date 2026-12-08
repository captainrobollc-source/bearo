import type { AccountConfig } from '../core/config.js';
import { pageText } from '../core/net.js';
import { resolveRef } from '../core/vault.js';
import { mimeFor, stripHtml, truncate } from '../core/util.js';
import { extractFromBuffer } from '../docs/ingest.js';

export interface RubricCriterion {
  description: string;
  longDescription: string | null;
  points: number;
  ratings: Array<{ description: string; longDescription: string | null; points: number }>;
}

export interface CanvasFileInfo {
  id: number;
  name: string;
  mime: string;
  size: number;
  url: string;
  updatedAt: string | null;
}

export interface CanvasModule {
  id: number;
  name: string;
  items: Array<{ title: string; type: string; contentId: number | null; pageUrl: string | null; externalUrl: string | null; url: string | null }>;
}

/** Wording that is about AI on its own. ("LLM" alone is also a law degree, so only the plural or a compound counts.) */
const AI_WORDS =
  /\b(artificial intelligence|generative ai|gen[- ]?ai|chat ?gpt|openai|large language models?|llms|llm[- ](?:tools?|generated|based|assisted|use|usage|outputs?)|ai[- ](?:tools?|use|usage|generated|assist(?:ed|ance|ants?)?|writing|policy|detection|content|chatbots?)|use of ai|ai[- ]?powered|grammarly go)\b/i;
/** Product names that are also ordinary words or names ("Claude Monet", "pilot and copilot duties"): they count only with AI context nearby. */
const AI_NAMES = /\b(claude|copilot|gemini)\b/gi;
const AI_CONTEXT = /\b(ai|assistants?|anthropic|github|microsoft|google|chatbots?|language models?)\b/i;

function mentionsAi(line: string): boolean {
  if (AI_WORDS.test(line)) return true;
  for (const m of line.matchAll(AI_NAMES)) {
    if (AI_CONTEXT.test(line.slice(Math.max(0, m.index - 60), m.index + m[0].length + 60))) return true;
  }
  return false;
}

/** The paragraph(s) of a course text that set the rules on AI tools, verbatim (or null). */
export function findAiPolicy(text: string): string | null {
  const lines = text.split('\n').map((l) => l.trim()).filter(Boolean);
  const hits: string[] = [];
  for (let i = 0; i < lines.length && hits.join(' ').length < 900; i++) {
    if (!mentionsAi(lines[i]!)) continue;
    // A short heading ("AI Policy") means the rule is in the next line.
    const chunk = lines[i]!.length < 60 && lines[i + 1] ? `${lines[i]} — ${lines[i + 1]}` : lines[i]!;
    if (!hits.includes(chunk)) hits.push(chunk);
    if (chunk !== lines[i]) i++;
  }
  return hits.length ? truncate(hits.join('\n'), 1200) : null;
}

export interface CanvasAssignment {
  id: number;
  courseId: number;
  course: string;
  name: string;
  dueAt: string | null;
  pointsPossible: number | null;
  submitted: boolean;
  missing: boolean;
  url: string;
  submissionTypes: string[];
}

export interface CanvasAnnouncement {
  id: number;
  course: string;
  title: string;
  postedAt: string;
  message: string;
  url: string;
}

export interface CanvasGrade {
  assignmentId: number;
  course: string;
  assignment: string;
  score: number | null;
  grade: string | null;
  pointsPossible: number | null;
  gradedAt: string;
}

interface RawCourse {
  id: number;
  name: string;
  course_code?: string;
  enrollments?: Array<{ computed_current_score?: number | null; computed_current_grade?: string | null }>;
}

interface RawFile {
  id: number;
  display_name?: string;
  filename?: string;
  'content-type'?: string;
  size?: number;
  url?: string;
  updated_at?: string;
}

/** decodeURIComponent that leaves a malformed escape ("100%") as it is instead of throwing. */
const safeDecode = (s: string) => {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
};

/** The entities that show up in href attributes (&amp; and numeric ones). */
const decodeAttr = (s: string) =>
  s.replace(/&(amp|quot|apos|lt|gt|#\d{1,7}|#x[0-9a-f]{1,6});/gi, (all, e: string) => {
    const named: Record<string, string> = { amp: '&', quot: '"', apos: "'", lt: '<', gt: '>' };
    if (named[e.toLowerCase()]) return named[e.toLowerCase()]!;
    const cp = e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
    return cp > 0 && cp <= 0x10ffff && (cp < 0xd800 || cp > 0xdfff) ? String.fromCodePoint(cp) : all;
  });

const toFileInfo = (f: RawFile): CanvasFileInfo => ({
  id: f.id,
  name: f.display_name ?? f.filename ?? `file ${f.id}`,
  mime: f['content-type'] ?? '',
  size: f.size ?? 0,
  url: f.url ?? '',
  updatedAt: f.updated_at ?? null,
});

export class CanvasAccount {
  private courseCache: { at: number; courses: RawCourse[] } | null = null;
  constructor(readonly cfg: AccountConfig & { profileId: string }) {}

  get base() {
    return (this.cfg.baseUrl ?? '').replace(/\/+$/, '');
  }

  async ready(): Promise<{ ok: boolean; detail: string | null }> {
    if (!this.base) return { ok: false, detail: 'Add your school’s Canvas address in Connections' };
    const token = await resolveRef(this.cfg.token);
    if (!token) return { ok: false, detail: 'No access token — add one in Connections. (Clara can still use Canvas through Chrome if you are signed in.)' };
    try {
      const me = await this.api<{ name: string }>('/api/v1/users/self');
      return { ok: true, detail: me.name };
    } catch (e) {
      return { ok: false, detail: e instanceof Error ? e.message : String(e) };
    }
  }

  async hasToken() {
    return !!(await resolveRef(this.cfg.token));
  }

  /** The Canvas site's origin (scheme + host + port); the token is only ever sent there. */
  private get origin(): string | null {
    try {
      return new URL(this.base).origin;
    } catch {
      return null;
    }
  }

  /** An API path ("/api/v1/…") or a URL; relative ones resolve against the Canvas address. */
  private resolve(path: string): URL {
    if (/^https?:\/\//i.test(path)) return new URL(path);
    if (path.startsWith('/') && !path.startsWith('//')) return new URL(`${this.base}${path}`);
    return new URL(path, `${this.base}/`);
  }

  private onCanvas(url: URL | string): boolean {
    try {
      return !!this.origin && new URL(url).origin === this.origin;
    } catch {
      return false;
    }
  }

  private async request(path: string, init: RequestInit = {}): Promise<Response> {
    const token = await resolveRef(this.cfg.token);
    if (!token) throw new Error('Canvas API token not configured');
    const url = this.resolve(path);
    // Pagination links and upload confirmations can name other hosts: those get no token.
    // (fetch drops the Authorization header itself if Canvas redirects to another origin.)
    const mine = this.onCanvas(url);
    const res = await fetch(url, {
      // Its own time limit, so a stalled Canvas server can't hang a task (or the heartbeat) forever.
      signal: AbortSignal.timeout(60_000),
      ...init,
      headers: { ...(mine ? { authorization: `Bearer ${token}` } : {}), accept: 'application/json', ...(init.headers ?? {}) },
    });
    if (!res.ok) {
      const body = (await res.text()).slice(0, 2000);
      if (res.status === 401 && mine) throw new Error('Canvas didn’t accept the access token — make a new one in Canvas → Account → Settings and paste it again.');
      if (res.status === 404 && /domain not found/i.test(body)) throw new Error('That Canvas address wasn’t found — use the address you log in to, like myschool.instructure.com.');
      if (/^\s*</.test(body)) throw new Error(`Canvas answered with a web page instead of data (HTTP ${res.status}) — check the address.`);
      throw new Error(`Canvas ${res.status}: ${body.slice(0, 200)}`);
    }
    return res;
  }

  async api<T>(path: string, init: RequestInit = {}): Promise<T> {
    return (await (await this.request(path, init)).json()) as T;
  }

  /** Follows Link: rel="next" pagination (up to `pages`). */
  async paged<T>(path: string, pages = 4): Promise<T[]> {
    const out: T[] = [];
    let next: string | null = path.includes('per_page') ? path : `${path}${path.includes('?') ? '&' : '?'}per_page=100`;
    for (let i = 0; next && i < pages; i++) {
      const res = await this.request(next);
      out.push(...((await res.json()) as T[]));
      const link = res.headers.get('link') ?? '';
      next = link.match(/<([^>]+)>;\s*rel="next"/)?.[1] ?? null;
    }
    return out;
  }

  async courses(): Promise<RawCourse[]> {
    if (this.courseCache && Date.now() - this.courseCache.at < 30 * 60_000) return this.courseCache.courses;
    const courses = await this.paged<RawCourse>('/api/v1/courses?enrollment_state=active&include[]=total_scores');
    this.courseCache = { at: Date.now(), courses };
    return courses;
  }

  async upcoming(days = 14): Promise<CanvasAssignment[]> {
    const courses = await this.courses();
    const horizon = Date.now() + days * 86400_000;
    const out: CanvasAssignment[] = [];
    for (const c of courses) {
      const items = await this.paged<{
        id: number;
        name: string;
        due_at: string | null;
        points_possible: number | null;
        html_url: string;
        submission_types: string[];
        submission?: { submitted_at: string | null; workflow_state: string; missing?: boolean };
      }>(`/api/v1/courses/${c.id}/assignments?bucket=future&order_by=due_at&include[]=submission`, 2).catch(() => []);
      const overdue = await this.paged<(typeof items)[number]>(`/api/v1/courses/${c.id}/assignments?bucket=overdue&include[]=submission`, 1).catch(() => []);
      for (const a of [...overdue, ...items]) {
        if (a.due_at && Date.parse(a.due_at) > horizon) continue;
        out.push({
          id: a.id,
          courseId: c.id,
          course: c.name,
          name: a.name,
          dueAt: a.due_at,
          pointsPossible: a.points_possible,
          submitted: !!a.submission?.submitted_at,
          missing: !!a.submission?.missing,
          url: a.html_url,
          submissionTypes: a.submission_types,
        });
      }
    }
    return out.sort((a, b) => (a.dueAt ?? '9').localeCompare(b.dueAt ?? '9'));
  }

  async assignment(courseId: number, assignmentId: number) {
    const a = await this.api<{
      id: number;
      name: string;
      description: string | null;
      due_at: string | null;
      points_possible: number | null;
      html_url: string;
      submission_types: string[];
      rubric?: Array<{ description: string; points: number }>;
      submission?: { submitted_at: string | null; score: number | null; grade: string | null };
    }>(`/api/v1/courses/${courseId}/assignments/${assignmentId}?include[]=submission`);
    return { ...a, description: stripHtml(a.description ?? '') };
  }

  /** Everything about an assignment, with the links in its description (files, pages, outside sites). */
  async assignmentFull(courseId: number, assignmentId: number) {
    const a = await this.api<{
      id: number;
      name: string;
      description: string | null;
      due_at: string | null;
      lock_at: string | null;
      points_possible: number | null;
      html_url: string;
      submission_types: string[];
      allowed_extensions?: string[];
      rubric?: Array<{ description: string; long_description?: string | null; points: number; ratings?: Array<{ description: string; long_description?: string | null; points: number }> }>;
      submission?: { submitted_at: string | null; score: number | null; grade: string | null; workflow_state: string };
    }>(`/api/v1/courses/${courseId}/assignments/${assignmentId}?include[]=submission`);
    const html = a.description ?? '';
    const rubric: RubricCriterion[] = (a.rubric ?? []).map((r) => ({
      description: r.description,
      longDescription: r.long_description ? stripHtml(r.long_description) : null,
      points: r.points,
      ratings: (r.ratings ?? []).map((x) => ({ description: x.description, longDescription: x.long_description ? stripHtml(x.long_description) : null, points: x.points })),
    }));
    return { ...a, text: pageText(html), rubric, links: this.linksIn(html) };
  }

  /** Canvas files, pages and outside links referenced from a piece of course HTML. */
  linksIn(html: string): { files: number[]; pages: string[]; urls: string[] } {
    const files = new Set<number>();
    const pages = new Set<string>();
    const urls = new Set<string>();
    const origin = this.origin;
    for (const m of html.matchAll(/\b(href|src)\s*=\s*(?:"([^"]*)"|'([^']*)')/gi)) {
      try {
        const raw = decodeAttr((m[2] ?? m[3] ?? '').trim());
        if (!raw || raw.startsWith('#')) continue;
        const scheme = raw.match(/^([a-z][a-z0-9+.-]*):/i)?.[1]?.toLowerCase();
        if (scheme && scheme !== 'http' && scheme !== 'https') continue; // mailto:, javascript:, data:…
        const relative = !scheme && !raw.startsWith('//');
        const u = new URL(raw, `${origin ?? 'https://canvas.invalid'}/`);
        // Canvas ids only from links into this Canvas (relative, or on its host): gutenberg.org/files/1342 is not a Canvas file.
        if (relative || (origin && u.origin === origin)) this.collectIds(u.pathname, files, pages);
        else if (m[1]!.toLowerCase() === 'href' && !/(^|\.)instructure\.com$/i.test(u.hostname)) urls.add(scheme ? raw : u.href);
      } catch {
        /* one malformed link doesn't spoil the rest */
      }
    }
    return { files: [...files].slice(0, 10), pages: [...pages].slice(0, 10), urls: [...urls].slice(0, 15) };
  }

  private collectIds(pathname: string, files: Set<number>, pages: Set<string>) {
    const f = pathname.match(/\/files\/(\d+)(?:\/|$)/);
    if (f) files.add(Number(f[1]));
    const p = pathname.match(/\/courses\/\d+\/(?:pages|wiki)\/([^/]+)/);
    if (p) pages.add(safeDecode(p[1]!));
  }

  async course(courseId: number): Promise<{ id: number; name: string; code: string | null; syllabusHtml: string }> {
    const c = await this.api<{ id: number; name: string; course_code?: string; syllabus_body?: string | null }>(`/api/v1/courses/${courseId}?include[]=syllabus_body`);
    return { id: c.id, name: c.name, code: c.course_code ?? null, syllabusHtml: c.syllabus_body ?? '' };
  }

  async modules(courseId: number): Promise<CanvasModule[]> {
    const rows = await this.paged<{
      id: number;
      name: string;
      items?: Array<{ title: string; type: string; content_id?: number; page_url?: string; external_url?: string; html_url?: string }>;
    }>(`/api/v1/courses/${courseId}/modules?include[]=items`, 3);
    return rows.map((m) => ({
      id: m.id,
      name: m.name,
      items: (m.items ?? []).map((i) => ({ title: i.title, type: i.type, contentId: i.content_id ?? null, pageUrl: i.page_url ?? null, externalUrl: i.external_url ?? null, url: i.html_url ?? null })),
    }));
  }

  /** Course files (newest first); null when students can't list files in this course. */
  async files(courseId: number, search?: string): Promise<CanvasFileInfo[] | null> {
    const q = search && search.trim().length >= 2 ? `&search_term=${encodeURIComponent(search.trim())}` : '';
    try {
      const rows = await this.paged<RawFile>(`/api/v1/courses/${courseId}/files?sort=updated_at&order=desc${q}`, 2);
      return rows.map(toFileInfo);
    } catch (e) {
      if (/Canvas (401|403|404)|access token/i.test(String(e))) return null;
      throw e;
    }
  }

  async fileInfo(fileId: number): Promise<CanvasFileInfo> {
    return toFileInfo(await this.api<RawFile>(`/api/v1/files/${fileId}`));
  }

  /** A course file's readable text (PDF, Word, slides exported as PDF, text). */
  async fileText(fileId: number): Promise<{ file: CanvasFileInfo; text: string }> {
    const file = await this.fileInfo(fileId);
    if (!file.url) throw new Error(`${file.name} is locked or not available to download yet.`);
    if (file.size > 30 * 1024 * 1024) throw new Error(`${file.name} is too large to read (${Math.round(file.size / 1048576)} MB).`);
    // Ask the API (with the token) for a short-lived download address; it carries its own verifier, so the download
    // itself goes out without the token. Older or locked-down sites may refuse: then try the file's own link.
    const pub = await this.api<{ public_url?: string }>(`/api/v1/files/${fileId}/public_url`).catch(() => null);
    const res = await fetch(pub?.public_url || file.url, { redirect: 'follow', signal: AbortSignal.timeout(60_000) });
    if (!res.ok) throw new Error(`Couldn’t download ${file.name} (HTTP ${res.status}).`);
    const mime = file.mime || mimeFor(file.name);
    if (this.isLoginPage(res.url)) throw new Error(`Canvas asked for a sign-in instead of sending ${file.name}, so Clara couldn’t read it. Open it in Canvas and download it yourself.`);
    const buf = Buffer.from(await res.arrayBuffer());
    if (!/html/i.test(mime)) {
      const served = (res.headers.get('content-type') ?? '').toLowerCase();
      const head = mime.startsWith('text/') ? '' : buf.subarray(0, 512).toString('utf8');
      if (served.includes('text/html') || /^\s*<(!doctype\s+html|html|head|body)\b/i.test(head))
        throw new Error(`Canvas sent a web page (probably its sign-in page) instead of ${file.name}, so Clara couldn’t read it. Open it in Canvas and download it yourself.`);
    }
    const { text } = await extractFromBuffer(buf, mime);
    if (!text.trim()) throw new Error(`${file.name} has no readable text (it may be a scan, an image or a slide deck Clara can’t read).`);
    return { file, text };
  }

  /** Did a download end on this Canvas site's sign-in page (/login, /login/saml, …)? */
  private isLoginPage(url: string): boolean {
    try {
      const u = new URL(url);
      return this.onCanvas(u) && /^\/login(\/|$)/i.test(u.pathname);
    } catch {
      return false;
    }
  }

  async page(courseId: number, pageUrl: string): Promise<{ title: string; text: string; html: string }> {
    const p = await this.api<{ title: string; body?: string | null }>(`/api/v1/courses/${courseId}/pages/${encodeURIComponent(pageUrl)}`);
    return { title: p.title, html: p.body ?? '', text: pageText(p.body ?? '') };
  }

  /** Upload a file and submit it (Canvas's three-step upload, then the submission). */
  async submitFile(courseId: number, assignmentId: number, file: { name: string; mime: string; data: Buffer }) {
    const pre = await this.api<{ upload_url: string; upload_params: Record<string, string> }>(
      `/api/v1/courses/${courseId}/assignments/${assignmentId}/submissions/self/files`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ name: file.name, size: String(file.data.length), content_type: file.mime }),
      },
    );
    const form = new FormData();
    for (const [k, v] of Object.entries(pre.upload_params ?? {})) form.append(k, v);
    form.append('file', new Blob([new Uint8Array(file.data)], { type: file.mime }), file.name);
    // Step 2 goes to the upload host without the token (upload_params authorize it).
    const up = await fetch(this.resolve(pre.upload_url), { method: 'POST', body: form, redirect: 'manual', signal: AbortSignal.timeout(120_000) });
    let fileId: number | null = null;
    // Step 3 (confirm) goes through request(), which resolves a relative Location against the Canvas address and
    // sends the token only when the Location is on Canvas itself; any other host is followed without it.
    const loc = up.headers.get('location');
    if (up.status >= 300 && up.status < 400 && loc) fileId = (await this.api<{ id: number }>(loc)).id;
    else if (up.ok) {
      const j = (await up.json().catch(() => null)) as { id?: number } | null;
      fileId = j?.id ?? (loc ? (await this.api<{ id: number }>(loc)).id : null);
    } else throw new Error(`Canvas didn’t accept the file upload (HTTP ${up.status}).`);
    if (!fileId) throw new Error('Canvas didn’t confirm the uploaded file.');
    return this.api<{ id: number; submitted_at: string; workflow_state: string }>(`/api/v1/courses/${courseId}/assignments/${assignmentId}/submissions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ submission: { submission_type: 'online_upload', file_ids: [fileId] } }),
    });
  }

  async announcements(sinceDays = 7): Promise<CanvasAnnouncement[]> {
    const courses = await this.courses();
    if (!courses.length) return [];
    const q = courses.map((c) => `context_codes[]=course_${c.id}`).join('&');
    const start = new Date(Date.now() - sinceDays * 86400_000).toISOString();
    const rows = await this.paged<{ id: number; title: string; posted_at: string; message: string; html_url: string; context_code: string }>(
      `/api/v1/announcements?${q}&start_date=${start}`,
      2,
    );
    const byId = new Map(courses.map((c) => [`course_${c.id}`, c.name]));
    return rows.map((r) => ({
      id: r.id,
      course: byId.get(r.context_code) ?? r.context_code,
      title: r.title,
      postedAt: r.posted_at,
      message: truncate(stripHtml(r.message ?? ''), 2000),
      url: r.html_url,
    }));
  }

  async recentGrades(sinceDays = 14): Promise<CanvasGrade[]> {
    const courses = await this.courses();
    const since = new Date(Date.now() - sinceDays * 86400_000).toISOString();
    const out: CanvasGrade[] = [];
    for (const c of courses) {
      const subs = await this.paged<{
        assignment_id: number;
        score: number | null;
        grade: string | null;
        graded_at: string | null;
        assignment?: { name: string; points_possible: number | null };
      }>(`/api/v1/courses/${c.id}/students/submissions?student_ids[]=self&graded_since=${since}&include[]=assignment`, 1).catch(() => []);
      for (const s of subs) {
        if (!s.graded_at) continue;
        out.push({
          assignmentId: s.assignment_id,
          course: c.name,
          assignment: s.assignment?.name ?? `Assignment ${s.assignment_id}`,
          score: s.score,
          grade: s.grade,
          pointsPossible: s.assignment?.points_possible ?? null,
          gradedAt: s.graded_at,
        });
      }
    }
    return out.sort((a, b) => b.gradedAt.localeCompare(a.gradedAt));
  }

  async courseGrades() {
    const courses = await this.courses();
    return courses.map((c) => ({
      course: c.name,
      score: c.enrollments?.[0]?.computed_current_score ?? null,
      grade: c.enrollments?.[0]?.computed_current_grade ?? null,
    }));
  }

  async submit(courseId: number, assignmentId: number, sub: { type: 'online_text_entry'; body: string } | { type: 'online_url'; url: string }) {
    const submission: Record<string, string> = { submission_type: sub.type };
    if (sub.type === 'online_text_entry') submission.body = sub.body;
    else submission.url = sub.url;
    return this.api<{ id: number; submitted_at: string; workflow_state: string }>(`/api/v1/courses/${courseId}/assignments/${assignmentId}/submissions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ submission }),
    });
  }
}
