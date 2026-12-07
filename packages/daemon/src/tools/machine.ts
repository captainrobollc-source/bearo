import { exec } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { ROOT, config, configPath, paths } from '../core/config.js';
import { mimeFor, stripHtml, truncate } from '../core/util.js';
import { extractFromBuffer } from '../docs/ingest.js';
import { llm } from '../llm/router.js';
import type { Part } from '../llm/types.js';
import { publicFetch, UA } from '../core/net.js';
import { register, S, ok, fail, type ToolDef } from '../agent/tools.js';
import type { TaskRecord } from '../store/tasks.js';

// ─── Local filesystem (gated, limited to allowed roots) ────────────────────

/**
 * The real, long form of a path: the native resolver expands Windows short names (PROJEC~2) and drops stream
 * suffixes (::$DATA), which the JS one keeps, and either would get past the checks below. For a path that doesn't
 * exist yet, its nearest existing folder is resolved and the rest added back.
 */
function realPath(abs: string): string {
  let head = abs;
  const rest: string[] = [];
  for (;;) {
    try {
      return path.join(fs.realpathSync.native(head), ...rest);
    } catch {
      const up = path.dirname(head);
      if (up === head) return abs;
      rest.unshift(path.basename(head));
      head = up;
    }
  }
}

export function resolveAllowed(p: string): string {
  const abs = path.resolve(p.replace(/^~(?=$|[\/])/, process.env.USERPROFILE || process.env.HOME || '~'));
  // A colon past the drive letter names an alternate data stream on Windows.
  if (process.platform === 'win32' && abs.slice(2).includes(':')) throw new Error(`"${abs}" isn't a valid file path.`);
  const real = realPath(abs);
  const norm = (x: string) => (process.platform === 'win32' ? x.toLowerCase() : x);
  const inside = (t: string, r: string) => t === r || t.startsWith(r.endsWith(path.sep) ? r : r + path.sep);
  const t = norm(real);
  const ok = config.machine.allowedRoots.some((root) => inside(t, norm(realPath(path.resolve(root)))));
  if (!ok) throw new Error(`"${abs}" is outside the allowed folders (${config.machine.allowedRoots.join(', ')}). Ask the user to add it to machine.allowedRoots.`);
  // Bearo's own install (its code, dot.config.yaml, .env, git), its data (session token, workspace, keychain fallback)
  // and its config file are never reachable by the agent: it could read secrets or rewrite its own rules.
  const denied = [ROOT, paths.data, configPath].map((d) => norm(realPath(path.resolve(d))));
  if (denied.some((d) => inside(t, d))) throw new Error(`"${abs}" is Bearo's private data and can't be accessed.`);
  return real;
}

const fsList: ToolDef = {
  name: 'fs_list',
  group: 'machine',
  tier: 1,
  inChat: 'foreground',
  description: `List a local folder (only inside allowed roots: ${config.machine.allowedRoots.join(', ')}).`,
  parameters: S.obj({ path: S.str('Folder path') }, ['path']),
  title: (a) => `Listed ${path.basename(String(a.path ?? ''))}`,
  async run(a) {
    const p = resolveAllowed(a.path);
    const entries = fs.readdirSync(p, { withFileTypes: true }).slice(0, 300);
    const lines = entries.map((e) => {
      let size = '';
      try {
        if (e.isFile()) size = ` (${Math.round(fs.statSync(path.join(p, e.name)).size / 1024)} KB)`;
      } catch {
        /* ignore */
      }
      return `${e.isDirectory() ? '[dir] ' : ''}${e.name}${size}`;
    });
    return ok(lines.join('\n') || '(empty)', `${entries.length} items`);
  },
};

/** Files fs_read turns into text (or page images) instead of reading as plain text. */
const DOCUMENT_TYPES = /^(application\/pdf|image\/|audio\/|video\/(mp4|webm)$|application\/vnd\.openxmlformats|application\/vnd\.ms-excel|application\/vnd\.oasis\.opendocument\.spreadsheet|message\/rfc822)/;

const fsRead: ToolDef = {
  name: 'fs_read',
  group: 'machine',
  tier: 1,
  inChat: 'foreground',
  description:
    'Read a local file (inside allowed roots). Text files come back as text; PDFs (scans too), Word, Excel, PowerPoint, photos (iPhone HEIC too) and audio recordings (transcribed) are read for you. offset pages through long text.',
  parameters: S.obj({ path: S.str('File path'), offset: S.num('Character offset') }, ['path']),
  title: (a) => `Read ${path.basename(String(a.path ?? ''))}`,
  async run(a) {
    const p = resolveAllowed(a.path);
    const st = fs.statSync(p);
    if (!st.isFile()) return fail(`${p} is a folder; use fs_list.`);
    const mime = mimeFor(p);
    const off = Math.max(0, a.offset ?? 0);
    if (DOCUMENT_TYPES.test(mime)) {
      if (st.size > 30 * 1024 * 1024) return fail('File too large to read (over 30 MB).');
      const { text, images } = await extractFromBuffer(fs.readFileSync(p), mime);
      const body = truncate(text.slice(off), 30_000);
      if (!images.length) return ok(body || '(no readable text)', `${Math.round(st.size / 1024)} KB`);
      const parts: Part[] = [{ type: 'text', text: `${path.basename(p)}${images.length > 1 ? ` (${images.length} pages shown as images)` : ''}${body ? `\n${body}` : ''}` }];
      for (const i of images) parts.push({ type: 'image', mime: i.mime, data: i.data });
      return { content: parts, summary: `${Math.round(st.size / 1024)} KB` };
    }
    if (st.size > 5 * 1024 * 1024) return fail('File too large (>5 MB).');
    const text = fs.readFileSync(p, 'utf8');
    return ok(truncate(text.slice(off), 30_000), `${Math.round(st.size / 1024)} KB`);
  },
};

/** The most one approval card shows whole: the card must show everything that will be written. */
const MAX_WRITE = 100_000;

const fsWrite: ToolDef = {
  name: 'fs_write',
  group: 'machine',
  tier: 3,
  inChat: true,
  description: 'Create or overwrite a local text file (inside allowed roots). Requires approval unless a rule allows that folder.',
  parameters: S.obj({ path: S.str('File path'), content: S.str('Full file content'), append: S.bool('Append instead of overwrite') }, ['path', 'content']),
  title: (a) => `Write ${path.basename(String(a.path ?? ''))}`,
  gate(a, ctx) {
    const p = resolveAllowed(a.path);
    if (String(a.content ?? '').length > MAX_WRITE)
      throw new Error(`That's more than ${MAX_WRITE / 1000}k characters, too long to show the user whole on one approval card. Write the file in parts: the first with fs_write, the rest with append: true.`);
    const exists = fs.existsSync(p);
    return {
      kind: 'file',
      title: `${a.append ? 'Append to' : exists ? 'Overwrite' : 'Create'} ${path.basename(p)}`,
      summary: p,
      reason: exists && !a.append ? 'Overwrites an existing file.' : 'Writes to your disk.',
      payload: { path: p, append: !!a.append, exists, content: String(a.content ?? '') },
      editable: ['content'],
      whitelistable: !(exists && !a.append),
      profileId: ctx.profile,
    };
  },
  async run(a) {
    const p = resolveAllowed(a.path);
    if (String(a.content ?? '').length > MAX_WRITE) return fail(`More than ${MAX_WRITE / 1000}k characters: write the file in parts.`);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    if (a.append) fs.appendFileSync(p, a.content);
    else fs.writeFileSync(p, a.content);
    return ok(`Wrote ${p}.`, path.basename(p));
  },
};

const fsDelete: ToolDef = {
  name: 'fs_delete',
  group: 'machine',
  tier: 3,
  whitelistable: false,
  inChat: true,
  description: 'Move a local file to a .dot-trash folder next to it (recoverable). Always requires approval.',
  parameters: S.obj({ path: S.str('File path') }, ['path']),
  title: (a) => `Delete ${path.basename(String(a.path ?? ''))}`,
  gate(a, ctx) {
    const p = resolveAllowed(a.path);
    return {
      kind: 'file',
      title: `Delete ${path.basename(p)}`,
      summary: p,
      reason: 'Removes a file (moved to .dot-trash, recoverable).',
      payload: { path: p },
      editable: [],
      whitelistable: false,
      profileId: ctx.profile,
    };
  },
  async run(a) {
    const p = resolveAllowed(a.path);
    const trash = path.join(path.dirname(p), '.dot-trash');
    fs.mkdirSync(trash, { recursive: true });
    const dest = path.join(trash, `${Date.now()}-${path.basename(p)}`);
    fs.renameSync(p, dest);
    return ok(`Moved to ${dest}.`, 'Moved to .dot-trash');
  },
};

const shellRun: ToolDef = {
  name: 'shell_run',
  group: 'machine',
  tier: 3,
  inChat: true,
  description:
    'Run a terminal command on this computer (PowerShell on Windows, sh elsewhere). Always shown to the user for approval (no rule can pre-approve a command). 2-minute limit.',
  parameters: S.obj({ command: S.str('Command line'), cwd: S.str('Working directory (inside allowed roots)'), why: S.str('Why it is needed') }, ['command']),
  title: (a) => `Run \`${truncate(String(a.command ?? ''), 40)}\``,
  available: () => config.machine.shell,
  // One command line can chain anything (deletes, downloads), so a pattern can't make it safe.
  whitelistable: false,
  gate(a, ctx) {
    if (a.cwd) resolveAllowed(a.cwd);
    return {
      kind: 'shell',
      title: `Run a command`,
      summary: truncate(String(a.command), 200),
      reason: a.why ? String(a.why) : 'Executes a command on your computer.',
      payload: { command: a.command, cwd: a.cwd ?? null, why: a.why ?? null },
      editable: ['command'],
      whitelistable: false,
      profileId: ctx.profile,
    };
  },
  async run(a, ctx) {
    const cwd = a.cwd ? resolveAllowed(a.cwd) : config.machine.allowedRoots[0];
    const shell = process.platform === 'win32' ? 'powershell.exe' : '/bin/sh';
    const out = await new Promise<{ code: number; stdout: string; stderr: string }>((resolve) => {
      const child = exec(a.command, { cwd, shell, timeout: 120_000, maxBuffer: 4 * 1024 * 1024, windowsHide: true }, (err, stdout, stderr) =>
        resolve({ code: err ? ((err as NodeJS.ErrnoException & { code?: number }).code as unknown as number) || 1 : 0, stdout, stderr }),
      );
      ctx.signal.addEventListener('abort', () => child.kill(), { once: true });
    });
    return {
      content: `exit ${out.code}\n--- stdout ---\n${truncate(out.stdout, 12_000)}\n--- stderr ---\n${truncate(out.stderr, 4000)}`,
      summary: `exit ${out.code}`,
      isError: out.code !== 0,
    };
  },
};

// ─── Web research ───────────────────────────────────────────────────────────


const webFetch: ToolDef = {
  name: 'web_fetch',
  group: 'web',
  tier: 1,
  inChat: 'foreground',
  description: 'Fetch a public web page and return its readable text (no login; use the browser for logged-in pages).',
  parameters: S.obj({ url: S.str('URL') }, ['url']),
  title: (a) => {
    try {
      return `Read ${new URL(a.url).hostname}`;
    } catch {
      return 'Read a web page';
    }
  },
  async run(a, ctx) {
    // Checks every redirect hop and connection against private addresses, and caps the size.
    const res = await publicFetch(a.url, { headers: { accept: 'text/html,application/json,text/plain;q=0.9' }, signal: ctx.signal, maxBytes: 5_000_000 });
    const body = res.body;
    const text = res.contentType.includes('html') ? stripHtml(body) : body;
    const title = body.match(/<title[^>]*>([^<]*)<\/title>/i)?.[1]?.trim();
    return ok(`HTTP ${res.status} ${res.url}\n${title ? `Title: ${title}\n` : ''}\n${truncate(text, 20_000)}`, title ? truncate(title, 60) : `HTTP ${res.status}`);
  },
};

const webSearch: ToolDef = {
  name: 'web_search',
  group: 'web',
  tier: 1,
  inChat: 'foreground',
  description:
    'Search the web. Returns the best results with their URLs and the facts each page gives (prices, offers, phone numbers, addresses, hours). Make the query specific (the thing, the place, the details); several searches can run at once. Open a promising page with web_fetch or the browser.',
  parameters: S.obj({ query: S.str('Search query') }, ['query']),
  title: (a) => `Searched “${truncate(a.query ?? '', 40)}”`,
  async run(a, ctx) {
    const query = String(a.query ?? '').trim();
    if (!query) return fail('Give a search query.');
    let note = '';
    if (llm.canSearch()) {
      try {
        const r = await llm.search(query, { signal: ctx.signal });
        if (r) {
          const listed = new Set((r.text.match(/https?:\/\/[^\s)\]>]+/g) ?? []).map((u) => u.replace(/[.,;]+$/, '')));
          const more = r.sources.filter((s) => !listed.has(s.url)).slice(0, 12);
          const body = `${r.text || '(no write-up)'}${more.length ? `\n\nOther pages the search found:\n${more.map((s) => (s.title && s.title !== s.url ? `- ${s.title} — ${s.url}` : `- ${s.url}`)).join('\n')}` : ''}`;
          return ok(truncate(body, 12_000) + searchRepeatNote(ctx.task, [...listed, ...r.sources.map((x) => x.url)]), `${Math.max(listed.size, r.sources.length)} results`, { provider: r.provider, model: r.model, sources: r.sources });
        }
      } catch (e) {
        if (ctx.signal.aborted) throw e;
        note = `The search service failed (${truncate(e instanceof Error ? e.message : String(e), 160)}). `;
      }
    }
    // No provider search: DuckDuckGo's plain HTML page, which often answers automated requests with a bot check.
    const results = await duckDuckGo(query, ctx.signal).catch(() => []);
    if (!results.length) {
      const url = `https://www.google.com/search?q=${encodeURIComponent(query)}`;
      return ok(`${note}No results came back. Search in the browser instead: browser_open ${url}`, 'No results');
    }
    return ok(results.map((r, i) => `${i + 1}. ${r.title}\n   ${r.url}\n   ${r.snippet}`).join('\n') + searchRepeatNote(ctx.task, results.map((r) => r.url)), `${results.length} results`, results);
  },
};

const SEARCH_HOST_SKIP = /(^|\.)(google|bing|duckduckgo|youtube|facebook|instagram|x|twitter|reddit|pinterest|tiktok)\.com$/;

/**
 * Models tend to keep searching for one more option long after the results stopped changing. Each task remembers
 * the sites its searches found; when a search turns up none it hadn't seen, the result says so, so the agent opens
 * the sites instead of searching again.
 */
export function searchRepeatNote(task: TaskRecord, urls: string[]): string {
  const hosts = new Set<string>();
  for (const u of urls) {
    try {
      const h = new URL(u).hostname.replace(/^www\./, '').toLowerCase();
      if (!SEARCH_HOST_SKIP.test(h)) hosts.add(h);
    } catch {
      /* not a URL */
    }
  }
  const seen = task.state.searches ?? { n: 0, hosts: [] };
  const fresh = [...hosts].filter((h) => !seen.hosts.includes(h));
  task.state.searches = { n: seen.n + 1, hosts: [...seen.hosts, ...fresh].slice(-300) };
  if (seen.n < 2 || !hosts.size || fresh.length) return '';
  return `\n\n(Every site in these results already came up in this task's earlier searches, so searching again is unlikely to find new ones. Work with the sites you have: open them.)`;
}

async function duckDuckGo(query: string, signal: AbortSignal): Promise<Array<{ title: string; url: string; snippet: string }>> {
  const res = await fetch('https://html.duckduckgo.com/html/', {
    method: 'POST',
    headers: { 'user-agent': UA, 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ q: query }),
    signal,
  });
  const html = await res.text();
  const results: Array<{ title: string; url: string; snippet: string }> = [];
  const re = /<a[^>]+class="result__a"[^>]+href="([^"]+)"[^>]*>([\s\S]*?)<\/a>[\s\S]*?class="result__snippet"[^>]*>([\s\S]*?)<\/a>/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(html)) && results.length < 10) {
    let url = m[1]!;
    const uddg = url.match(/[?&]uddg=([^&]+)/);
    if (uddg) url = decodeURIComponent(uddg[1]!);
    results.push({ title: stripHtml(m[2]!), url, snippet: stripHtml(m[3]!) });
  }
  return results;
}

register(fsList, fsRead, fsWrite, fsDelete, shellRun, webFetch, webSearch);
