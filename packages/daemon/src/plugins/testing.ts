import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { chromium, type Browser, type BrowserContext, type Route } from 'playwright-core';
import type { PluginTestCheck, PluginTestInfo, PluginTestRequest, PluginTestResult, PluginTestRun, PluginTestStep, PluginTestsSnapshot } from '@dot/shared';
import { config, env } from '../core/config.js';
import { kvGet, kvSet } from '../core/db.js';
import { hub } from '../core/hub.js';
import { logger } from '../core/log.js';
import { errMsg, hostMatches, hostOf, now, truncate, uid } from '../core/util.js';
import { allTools, type Args, type ToolContext, type ToolDef } from '../agent/tools.js';
import { systemPrompt } from '../agent/prompts.js';
import { browser, type Session } from '../browser/manager.js';
import { llm } from '../llm/router.js';
import type { LlmMessage, Part, ToolSpec } from '../llm/types.js';
import type { TaskRecord } from '../store/tasks.js';
import { checkTest, type BodyMatch, type PluginTest, type TestCallMatch, type TestPage, type TestRequestMatch } from './manifest.js';
import type { HostServices, PluginProcess } from './host.js';
import { plugins, skillsSection } from './registry.js';
import { ownBlock } from '../tools/accounts.js';

const log = logger('plugins');

/**
 * Plugin tests: run a plugin's skills through Clara's real agent (same model, prompt and skills) with nothing real
 * at stake.
 *  - The browser is a throwaway headless Chrome whose every request is answered from the test's own pages.
 *    Nothing reaches the network, and it shares no cookies or logins with the user's Chrome.
 *  - Saved logins are the test's fake ones; the user's passwords are never read.
 *  - Every other tool (email, Canvas, files, memory, the plugin's own tools…) is answered from the test file and
 *    recorded, never run. The exception is the plugin's own tools listed in "realTools": they run in a separate
 *    process with the test's fake secrets and storage, their fetch() is answered from the test's pages, and the rest
 *    of the network is blocked. Only code the user turned on runs, as outside tests.
 *  - Approvals are answered by the test ("approve" by default) and recorded.
 */

const TEST_TIMEOUT_MS = 6 * 60_000;
const MAX_TESTS = 50;
const RESULT_TEXT = 1500;

/** Browser tools that really run, against the sandbox. Everything else is simulated. */
const SANDBOX_TOOLS = new Set([
  'browser_open',
  'browser_snapshot',
  'browser_click',
  'browser_type',
  'browser_select',
  'browser_fill_form',
  'browser_fill_cell',
  'browser_read_table',
  'browser_press',
  'browser_scroll',
  'browser_back',
  'browser_wait',
  'browser_screenshot',
  'browser_extract',
  'browser_close',
]);

// ─── test files ─────────────────────────────────────────────────────────────

/** A file inside the plugin folder, following links (a link could point anywhere on disk), or null. */
function insideFolder(folder: string, rel: string): string | null {
  try {
    const root = fs.realpathSync(path.resolve(folder));
    const abs = fs.realpathSync(path.resolve(root, rel));
    return abs.startsWith(root + path.sep) && fs.statSync(abs).isFile() ? abs : null;
  } catch {
    return null;
  }
}

/** Plugin and test names become folder and file names for results: only plain ones. */
const SAFE_PLUGIN = /^[a-z][a-z0-9-]{1,23}$/;
const SAFE_TEST = /^[a-z0-9][a-z0-9_-]{0,60}$/;

function loadTests(name: string): { folder: string; infos: PluginTestInfo[]; tests: Map<string, PluginTest> } {
  const l = plugins.get(name);
  if (!l) throw Object.assign(new Error('Plugin not found'), { status: 404 });
  if (!l.manifest || !SAFE_PLUGIN.test(l.name)) throw Object.assign(new Error(`Fix the plugin first: ${l.errors[0] ?? 'its manifest is invalid.'}`), { status: 400 });
  const dir = path.join(l.folder, 'tests');
  const infos: PluginTestInfo[] = [];
  const tests = new Map<string, PluginTest>();
  let files: string[] = [];
  try {
    files = fs
      .readdirSync(dir, { withFileTypes: true })
      .filter((e) => e.isFile() && e.name.toLowerCase().endsWith('.json'))
      .map((e) => e.name)
      .sort()
      .slice(0, MAX_TESTS);
  } catch {
    /* no tests folder */
  }
  const exists = (rel: string) => !!insideFolder(l.folder, rel);
  for (const f of files) {
    const testName = f.replace(/\.json$/i, '');
    let raw: unknown;
    let errors: string[];
    try {
      raw = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8').replace(/^﻿/, ''));
      const c = checkTest(testName, raw, exists);
      errors = c.errors;
      if (c.test) tests.set(testName, c.test);
    } catch (e) {
      errors = [`${f} isn't valid JSON: ${errMsg(e)}`];
    }
    const r = (raw ?? {}) as { description?: unknown; request?: unknown; steps?: unknown };
    infos.push({
      name: testName,
      description: typeof r.description === 'string' ? r.description.slice(0, 300) : '',
      // A test with steps asks nothing: say what it does instead.
      request: Array.isArray(r.steps)
        ? `${r.steps.length} step${r.steps.length === 1 ? '' : 's'}, run without the AI`
        : typeof r.request === 'string'
          ? truncate(r.request, 300)
          : '',
      errors,
    });
  }
  return { folder: l.folder, infos, tests };
}

// ─── the sandbox browser ────────────────────────────────────────────────────

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.json': 'application/json',
  '.js': 'text/javascript',
  '.mjs': 'text/javascript',
  '.css': 'text/css',
  '.txt': 'text/plain; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.pdf': 'application/pdf',
};

const escHtml = (s: string) => s.replace(/[<>&]/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;' })[c]!);
const notInTest = (url: string, sent?: string | null) =>
  sent === undefined
    ? `<!doctype html><title>Not part of this test</title><h1>Not part of this test</h1><p>This simulated browser only has the pages listed in the test file. Nothing was found for:</p><pre>${escHtml(url)}</pre>`
    : `<!doctype html><title>Not part of this test</title><h1>Not part of this test</h1><p>This address is in the test file, but none of its versions matches what was sent ("requestBody").</p><pre>${escHtml(url)}</pre><p>Sent:</p><pre>${escHtml(truncate(sent ?? '(no body)', 2000))}</pre>`;

// ─── request bodies ─────────────────────────────────────────────────────────

/** A body's fields: form fields, multipart fields, or JSON properties by path ("order.id", "items.0.sku"). */
function bodyFields(text: string, contentType: string | null): Map<string, string[]> | null {
  const ct = (contentType ?? '').toLowerCase();
  const out = new Map<string, string[]>();
  const add = (k: string, v: string) => out.set(k, [...(out.get(k) ?? []), v]);
  const t = text.trim();
  if (ct.includes('json') || ((!ct || ct.startsWith('text/plain')) && /^[[{]/.test(t))) {
    try {
      const walk = (v: unknown, at: string) => {
        if (at) add(at, typeof v === 'string' ? v : JSON.stringify(v));
        if (v && typeof v === 'object') for (const [k, x] of Object.entries(v)) walk(x, at ? `${at}.${k}` : k);
      };
      walk(JSON.parse(t), '');
      return out;
    } catch {
      return null;
    }
  }
  if (ct.startsWith('multipart/form-data')) {
    const boundary = /boundary=(?:"([^"]+)"|([^;\s]+))/i.exec(contentType ?? '');
    const b = boundary?.[1] ?? boundary?.[2];
    if (!b) return null;
    for (const part of text.split(`--${b}`)) {
      const split = part.indexOf('\r\n\r\n');
      if (split < 0) continue;
      const head = part.slice(0, split);
      const name = /name="([^"]*)"/i.exec(head)?.[1];
      if (!name) continue;
      const file = /filename="([^"]*)"/i.exec(head)?.[1];
      add(name, file ?? part.slice(split + 4).replace(/\r\n$/, ''));
    }
    return out;
  }
  if (ct.includes('x-www-form-urlencoded') || (!ct && /^[^=&\s]+=/.test(t))) {
    for (const [k, v] of new URLSearchParams(t)) add(k, v);
    return out;
  }
  return null;
}

/** Does this body contain the text, or every { field: text } pair? Case is ignored. */
function bodyMatches(want: BodyMatch, text: string | null, contentType: string | null): boolean {
  if (typeof want === 'string') return !!text && lower(text).includes(lower(want));
  const fields = text ? bodyFields(text, contentType) : null;
  if (!fields) return false;
  return Object.entries(want).every(([k, v]) => (fields.get(k) ?? []).some((have) => lower(have).includes(lower(v))));
}

const bodyLabel = (b: BodyMatch) => (typeof b === 'string' ? `“${b}”` : JSON.stringify(b));

/** Same address? A trailing "*" matches the start; without a "?", the query string doesn't matter. */
function urlMatches(actual: string, want: string): boolean {
  const norm = (u: string, dropQuery: boolean) => {
    try {
      const x = new URL(u);
      x.hash = '';
      if (dropQuery) x.search = '';
      return x.href.replace(/\/$/, '');
    } catch {
      return u.replace(/#.*$/, '').replace(/\/$/, '');
    }
  };
  if (want.endsWith('*')) return norm(actual, false).startsWith(norm(want.slice(0, -1), false));
  const dropQuery = !want.includes('?');
  return norm(actual, dropQuery) === norm(want, dropQuery);
}

interface SeenRequest extends PluginTestRequest {
  contentType: string | null;
}

/** What a browser tool acted on, e.g. 'button "Place order"'. Field values (a typed password) are never part of it. */
async function elementLabel(s: Session, ref: string): Promise<string | null> {
  try {
    return await browser.locator(s, ref).evaluate(
      (el: Element) => {
        const h = el as HTMLInputElement;
        const tag = h.tagName.toLowerCase();
        const type = (h.getAttribute('type') || '').toLowerCase();
        const field = (tag === 'input' && !['submit', 'button', 'reset', 'image'].includes(type)) || tag === 'textarea' || tag === 'select';
        const label = h.labels && h.labels[0] ? h.labels[0].innerText : '';
        const text = field
          ? h.getAttribute('aria-label') || label || h.getAttribute('placeholder') || h.getAttribute('name') || h.getAttribute('title') || ''
          : h.getAttribute('aria-label') || h.innerText || (tag === 'input' ? h.value : '') || h.getAttribute('title') || h.getAttribute('alt') || '';
        return `${tag}${type ? `[type=${type}]` : ''} "${text.replace(/\s+/g, ' ').trim().slice(0, 120)}"`;
      },
      undefined,
      { timeout: 3000 },
    );
  } catch {
    return null;
  }
}

function urlVariants(raw: string): string[] {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return [raw];
  }
  u.hash = '';
  const full = u.href;
  const noQuery = `${u.origin}${u.pathname}`;
  const toggle = (s: string) => (s.endsWith('/') ? s.slice(0, -1) : `${s}/`);
  return [...new Set([full, noQuery, toggle(noQuery)])];
}

class Sandbox {
  private browserApp: Browser | null = null;
  private ctx: BrowserContext | null = null;
  private pages = new Map<string, TestPage[]>();
  /** Every request the test answered (from the browser and the plugin's code), for checks and the results. */
  requests: SeenRequest[] = [];

  constructor(
    private test: PluginTest,
    private folder: string,
    private profileId: string,
    private taskId: string,
  ) {
    // Every exact address first, then the near misses (no query, other trailing slash), which never hide one.
    const entries = Object.entries(test.pages).map(([k, p]) => {
      const m = /^(GET|POST|PUT|PATCH|DELETE)\s+(.+)$/i.exec(k);
      return { method: m ? m[1]!.toUpperCase() : '*', variants: urlVariants(m ? m[2]! : k), page: p };
    });
    for (const e of entries) this.pages.set(`${e.method} ${e.variants[0]}`, e.page);
    for (const e of entries) for (const v of e.variants.slice(1)) if (!this.pages.has(`${e.method} ${v}`)) this.pages.set(`${e.method} ${v}`, e.page);
    // (e.page is the list of versions for that address.)
  }

  async start() {
    // Every page request is answered by serve(). Anything that would slip past it (DNS prefetch, WebRTC, Chrome's
    // own background requests) has no working DNS and a dead proxy, so nothing reaches the network.
    this.browserApp = await chromium.launch({
      channel: config.browser.executablePath ? undefined : config.browser.channel,
      executablePath: config.browser.executablePath,
      headless: true,
      proxy: { server: 'http://127.0.0.1:9' },
      args: [
        '--host-resolver-rules=MAP * ~NOTFOUND',
        '--force-webrtc-ip-handling-policy=disable_non_proxied_udp',
        '--dns-prefetch-disable',
        '--disable-background-networking',
        '--disable-component-update',
        '--disable-sync',
        '--no-pings',
      ],
    });
    this.ctx = await this.browserApp.newContext({
      viewport: { width: config.browser.width, height: config.browser.height },
      serviceWorkers: 'block',
      acceptDownloads: false,
    });
    await this.ctx.addInitScript(() => {
      const w = globalThis as unknown as Record<string, unknown>;
      for (const k of ['RTCPeerConnection', 'webkitRTCPeerConnection', 'RTCDataChannel']) {
        try {
          delete w[k];
        } catch {
          /* ignore */
        }
      }
    });
    await this.ctx.route('**/*', (route) =>
      this.serve(route).catch((e) =>
        route.fulfill({ status: 500, contentType: 'text/plain; charset=utf-8', body: `The test page couldn't be served: ${errMsg(e)}` }).catch(() => undefined),
      ),
    );
    await this.ctx.routeWebSocket(/.*/, (ws) => void ws.close()).catch(() => undefined);
  }

  async open(): Promise<Session> {
    if (!this.ctx) throw new Error('The test browser is not running.');
    const page = await this.ctx.newPage();
    return browser.addSandbox(page, this.profileId, this.taskId);
  }

  /** The version of a page that answers this request. `unmatched`: the address is there, but no version took the body. */
  private find(method: string, url: string, body: string | null, contentType: string | null): { page: TestPage | null; unmatched: boolean } {
    for (const v of urlVariants(url)) {
      // An entry for this method wins over one for any method, even when none of its versions takes the body:
      // falling back would hide the mismatch behind some other page.
      const list = this.pages.get(`${method} ${v}`) ?? this.pages.get(`* ${v}`);
      if (!list) continue;
      const page = list.find((p) => !p.requestBody || bodyMatches(p.requestBody, body, contentType));
      return page ? { page, unmatched: false } : { page: null, unmatched: true };
    }
    return { page: null, unmatched: false };
  }

  /** The test's answer to one request, recorded. */
  private respond(
    method: string,
    url: string,
    body: Buffer | null,
    contentType: string | null,
    from: 'browser' | 'plugin',
    navigation: boolean,
  ): { status: number; contentType: string; body: string | Buffer } {
    const text = body?.length ? body.toString('utf8').slice(0, 200_000) : null;
    const seen: SeenRequest = { method, url, body: text, contentType, from, status: 0 };
    if (this.requests.length < 300) this.requests.push(seen);
    const answer = (status: number, type: string, content: string | Buffer) => {
      seen.status = status;
      return { status, contentType: type, body: content };
    };
    const found = this.find(method, url, text, contentType);
    let page = found.page;
    if (page?.redirect) {
      // Chrome sends the request after a simulated 3xx straight to the network instead of back here, so redirects
      // are done by hand: a page load gets a tiny page that moves the tab on (replacing itself in history), and a
      // background request (or the plugin's fetch) gets the page the redirects end on.
      if (navigation) {
        const target = new URL(page.redirect, url).href;
        const esc = (x: string) => x.replace(/[<>&"]/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;' })[c]!);
        const html = `<!doctype html><title>Redirecting…</title><meta http-equiv="refresh" content="0;url=${esc(target)}"><script>location.replace(${JSON.stringify(target).replace(/</g, '\\u003c')})</script><p>Redirecting to ${esc(target)}…</p>`;
        // Sent as a 200 (a 3xx without a Location header stalls); the record shows the redirect's own status.
        answer(page.status, '', '');
        return { status: 200, contentType: 'text/html; charset=utf-8', body: html };
      }
      for (let hops = 0; page?.redirect && hops < 10; hops++) {
        url = new URL(page.redirect, url).href;
        page = this.find('GET', url, null, null).page;
      }
    }
    if (!page || page.redirect) return answer(404, 'text/html; charset=utf-8', notInTest(url, found.unmatched ? text : undefined));
    let content: string | Buffer = page.body ?? '';
    let type = page.contentType;
    if (page.file) {
      const abs = insideFolder(this.folder, page.file);
      if (!abs) return answer(404, 'text/plain; charset=utf-8', `Missing test file ${page.file}`);
      content = fs.readFileSync(abs);
      type ??= MIME[path.extname(abs).toLowerCase()] ?? 'application/octet-stream';
    }
    return answer(page.status, type ?? 'text/html; charset=utf-8', content);
  }

  private async serve(route: Route) {
    const req = route.request();
    const out = this.respond(req.method().toUpperCase(), req.url(), req.postDataBuffer(), req.headers()['content-type'] ?? null, 'browser', req.isNavigationRequest());
    await route.fulfill(out).catch(() => undefined);
  }

  /** The plugin's fetch() ("realTools"), answered like the browser's requests. */
  async pluginFetch(req: { method: string; url: string; headers: Record<string, string>; body: Buffer | null }) {
    let u: URL;
    try {
      u = new URL(req.url);
    } catch {
      throw new Error(`fetch() needs a full web address (got "${req.url}").`);
    }
    if (!/^https?:$/.test(u.protocol)) throw new Error(`In a test, fetch() only reaches http and https addresses (got ${u.protocol}).`);
    const out = this.respond(req.method, u.href, req.body, req.headers['content-type'] ?? null, 'plugin', false);
    return { status: out.status, contentType: out.contentType, body: Buffer.from(out.body).toString('base64') };
  }

  async close() {
    for (const s of [...browser.sessions.values()]) if (s.sandbox && s.taskId === this.taskId) await browser.close(s.id);
    await this.browserApp?.close().catch(() => undefined);
    this.browserApp = null;
    this.ctx = null;
  }
}

// ─── one test ───────────────────────────────────────────────────────────────

function brokenResult(plugin: string, test: string, error: string): PluginTestResult {
  return {
    plugin,
    test,
    passed: false,
    error,
    checks: [{ label: 'Test ran', passed: false, detail: error }],
    steps: [],
    reply: '',
    url: null,
    model: null,
    usage: { input: 0, output: 0 },
    startedAt: now(),
    durationMs: 0,
  };
}

function contentText(c: string | Part[]): string {
  return typeof c === 'string' ? c : c.map((p) => (p.type === 'text' ? p.text : '[image]')).join('\n');
}

const lower = (s: string) => s.toLowerCase();

async function runOne(pluginName: string, folder: string, test: PluginTest, signal: AbortSignal): Promise<PluginTestResult> {
  const startedAt = now();
  const l = plugins.get(pluginName);
  // Its files may have changed since the run started (a half-saved edit, a rename).
  if (!l?.manifest) return brokenResult(pluginName, test.name, `The plugin changed during the run and can't be loaded now: ${l?.errors[0] ?? 'it was removed.'}`);
  const manifest = l.manifest;
  const profile = config.profiles[0];
  const profileId = profile?.id ?? 'personal';
  const fullName = (tool: string) => (manifest.tools.some((t) => t.name === tool) ? plugins.toolName(manifest.name, tool) : tool);
  const shortName = (tool: string) => {
    const prefix = `${plugins.toolName(manifest.name, '')}`;
    return tool.startsWith(prefix) ? tool.slice(prefix.length) : tool;
  };

  // The tools the model is offered: Clara's own (foreground ones) plus this plugin's, whatever their state.
  const offered = new Map<string, ToolDef | { name: string; tier: 1 | 3; pluginTool: true }>();
  const toolSpecs: ToolSpec[] = [];
  for (const t of allTools()) {
    if (t.name.startsWith('plugin_') || t.scope === 'background') continue;
    if (t.name === 'browser_fill_credential' && !Object.keys(test.logins).length) continue;
    offered.set(t.name, t);
    toolSpecs.push({ name: t.name, description: t.description, parameters: t.parameters });
  }
  for (const t of manifest.tools) {
    const name = plugins.toolName(manifest.name, t.name);
    offered.set(name, { name, tier: t.approval === 'never' ? 1 : 3, pluginTool: true });
    toolSpecs.push({ name, description: `${t.description}\n(From the "${manifest.title}" plugin.)`, parameters: t.parameters as unknown as ToolSpec['parameters'] });
  }

  const taskId = uid('test');
  const task = {
    id: taskId,
    title: `Test: ${test.name}`,
    goal: test.request,
    profileIds: [profileId],
    status: 'running',
    origin: 'chat',
    foreground: true,
    createdAt: startedAt,
    updatedAt: startedAt,
    wakeAt: null,
    summary: null,
    progress: null,
    browserSessionId: null,
    error: null,
    chatId: `test:${taskId}`,
    replyChannel: 'app',
    parentTaskId: null,
    state: { messages: [], pending: null, waiting: null, iterations: 0 },
  } as TaskRecord;

  const sandbox = new Sandbox(test, folder, profileId, taskId);

  // This plugin's tools that run for real: a process of their own, with the test's fake secrets and storage.
  const realTools = new Set(test.realTools);
  for (const t of realTools)
    if (!manifest.tools.some((x) => x.name === t))
      return brokenResult(pluginName, test.name, `"realTools" lists "${t}", but ${manifest.title} has no tool by that name. Its tools: ${manifest.tools.map((x) => x.name).join(', ') || 'none'}.`);
  const pluginLogs: string[] = [];
  let proc: PluginProcess | null = null;
  if (realTools.size) {
    const store: Record<string, unknown> = structuredClone(test.storage);
    const services: HostServices = {
      secret: async (key) => {
        if (!manifest.secrets.some((x) => x.key === key)) throw new Error(`"${key}" isn't listed in this plugin's "secrets".`);
        return test.secrets[key] ?? null;
      },
      storageGet: (key) => store[key] ?? null,
      storageSet: (key, value) => {
        if (JSON.stringify({ ...store, [key]: value ?? null }).length > 1_000_000) throw new Error('Plugin storage is full (1 MB).');
        store[key] = value ?? null;
      },
      storageDelete: (key) => {
        delete store[key];
      },
      fetch: (req) => sandbox.pluginFetch(req),
      onLog: (level, text) => {
        if (pluginLogs.length < 200) pluginLogs.push(truncate(`${level === 'error' || level === 'warn' ? `[${level}] ` : ''}${text}`, 2000));
      },
    };
    try {
      proc = plugins.testProcess(pluginName, services);
    } catch (e) {
      return brokenResult(pluginName, test.name, errMsg(e));
    }
  }

  const steps: PluginTestStep[] = [];
  const messages: LlmMessage[] = [{ role: 'user', content: test.request }];
  const usage = { input: 0, output: 0 };
  const stubCalls = new Map<string, number>();
  /** Logins approved for a site in this test ("login|host"), as Clara remembers them for the rest of a task. */
  const loginGrants = new Set<string>();
  let model: string | null = null;
  let reply = '';
  let runError: string | null = null;
  /** A test with steps: the first one that didn't go as written. */
  let stepProblem: string | null = null;
  /** What the cells the test checks showed at the end (read before the tab closes). */
  const cellsSeen: Array<{ c: PluginTest['expect']['cells'][number]; shows: string | null; problem: string | null }> = [];
  let finalUrl: string | null = null;
  /** Where the tab was last seen, so closing it at the end doesn't hide where Clara got to. */
  let lastUrl: string | null = null;
  const noteUrl = () => {
    const s = task.browserSessionId ? browser.get(task.browserSessionId) : undefined;
    if (s && !s.page.isClosed()) lastUrl = s.page.url();
  };

  const ctx: ToolContext = {
    task,
    profiles: [profileId],
    profile: profileId,
    signal,
    activityId: '',
    step: () => undefined,
    progress: () => undefined,
    setBrowserSession: (id) => {
      task.browserSessionId = id;
    },
    sandbox: { open: () => sandbox.open() },
  };

  const decide = (tool: string): 'approve' | 'reject' => test.approvals[tool] ?? test.approvals[shortName(tool)] ?? test.approvals['*'] ?? 'approve';

  const loginLines = Object.entries(test.logins).map(([k, v]) => `${k}${v.username ? ' (username + password)' : ''}${v.sites.length ? ` [${v.sites.join(', ')}]` : ''}`);
  const dynamic = [
    `# Now\n${new Date().toLocaleString(undefined, { weekday: 'long', year: 'numeric', month: 'long', day: 'numeric', hour: 'numeric', minute: '2-digit' })} (${config.timezone}). ISO: ${new Date().toISOString()}`,
    `# User\nAlex`,
    `# Scope\nTask: "${truncate(test.request, 200)}" (id ${taskId}, origin chat).\nProfiles in scope (use these ids for any "profile" argument):\n- ${profile?.name ?? 'Personal'} (id: ${profileId})\n    • account gmail · test-gmail · alex@example.com\n    • account gcal · test-calendar · alex@example.com\n    • account canvas · test-canvas · https://canvas.example.edu${loginLines.length ? `\n    • saved logins (names only): ${loginLines.join(', ')}` : ''}`,
    `# Custom Rules (Tier 2 pre-approvals)\n(none)`,
    skillsSection(pluginName),
  ]
    .filter(Boolean)
    .join('\n\n');

  /** What a tool answers when the test file has nothing for it. */
  const DEFAULTS: Record<string, string> = {
    spawn_task: 'Started the background task. (Simulated: background tasks do not run in tests.)',
    browser_request_takeover: 'The user finished in the browser and handed the tab back.',
    browser_upload: 'Uploaded the file. (Simulated: no file was sent.)',
  };
  const stub = (tool: string): { text: string; display: string; error: boolean } => {
    const list = test.tools[tool] ?? test.tools[shortName(tool)];
    if (!list?.length && DEFAULTS[tool]) return { text: DEFAULTS[tool]!, display: DEFAULTS[tool]!, error: false };
    if (!list?.length) return { text: '(no data)', display: `(no data) — the test has no result for "${shortName(tool)}"`, error: false };
    const n = stubCalls.get(tool) ?? 0;
    stubCalls.set(tool, n + 1);
    const s = list[Math.min(n, list.length - 1)]!;
    return { text: s.result, display: s.result, error: s.error };
  };

  async function call(name: string, args: Args): Promise<{ content: string | Part[]; display: string; isError: boolean; approval: PluginTestStep['approval']; simulated: boolean }> {
    const def = offered.get(name);
    if (!def) return { content: `Unknown tool "${name}".`, display: `Unknown tool "${name}"`, isError: true, approval: null, simulated: true };
    const real = SANDBOX_TOOLS.has(name) && 'run' in def;
    const realPlugin = 'pluginTool' in def && realTools.has(shortName(name));

    // Would the real tool ask the user first?
    let asks = false;
    try {
      if (real) asks = !!(def.gate ? await def.gate(args, ctx) : def.tier === 3);
      else if (name === 'browser_fill_credential') {
        // Same rule as for real: the site of the field's own frame, and one approval per login and site.
        const login = test.logins[String(args.secret ?? '')];
        const s = task.browserSessionId ? browser.get(task.browserSessionId) : undefined;
        const host = s ? browser.refHost(s, String(args.ref)) : '';
        asks = !login || !s || !((login.sites.length && hostMatches(host, login.sites)) || loginGrants.has(`${args.secret}|${host}`));
      } else if (name === 'calendar_create_event') asks = !ownBlock(args, ctx);
      else asks = def.tier === 3;
    } catch (e) {
      const msg = errMsg(e);
      return { content: `Error: ${msg}`, display: msg, isError: true, approval: null, simulated: !real };
    }
    let approval: PluginTestStep['approval'] = null;
    if (asks) {
      approval = decide(name) === 'approve' ? 'approved' : 'rejected';
      if (approval === 'rejected') {
        const t = 'The user rejected this action. Accept it and adapt; do not try to get the same result another way.';
        return { content: t, display: 'Rejected (by the test)', isError: true, approval, simulated: true };
      }
    }

    if (realPlugin && proc) {
      try {
        const r = await proc.call(shortName(name), args, {
          profile: { id: profileId, name: profile?.name ?? 'Personal' },
          timeoutMs: manifest.timeoutSeconds * 1000,
          signal,
        });
        const text = truncate(r.text, 40_000);
        return { content: text, display: text, isError: false, approval, simulated: false };
      } catch (e) {
        const msg = errMsg(e);
        return { content: `Error: ${msg}`, display: msg, isError: true, approval, simulated: false };
      }
    }

    if (real) {
      noteUrl();
      try {
        const r = await (def as ToolDef).run(args, ctx);
        noteUrl();
        const text = contentText(r.content);
        return { content: r.content, display: text, isError: !!r.isError, approval, simulated: false };
      } catch (e) {
        const msg = errMsg(e);
        return { content: `Error: ${msg}`, display: msg, isError: true, approval, simulated: false };
      }
    }

    if (name === 'browser_fill_credential') {
      const login = test.logins[String(args.secret ?? '')];
      if (!login) return { content: `Unknown saved login "${args.secret}".`, display: 'Unknown login', isError: true, approval, simulated: true };
      const s = task.browserSessionId ? browser.get(task.browserSessionId) : undefined;
      if (!s) return { content: 'No browser page open for this task — call browser_open first.', display: 'No page open', isError: true, approval, simulated: true };
      try {
        const d = await browser.describe(s, String(args.ref));
        const what = `${d.tag}${d.type ? ` type=${d.type}` : ''}`;
        if (args.field !== 'username' && !d.isPassword) throw new Error(`Ref ${args.ref} isn't a password box (it's a ${what}). Passwords only go into password fields: take a snapshot and use that one.`);
        if (args.field === 'username' && (d.tag !== 'input' || ['hidden', 'file', 'checkbox', 'radio', 'submit', 'button', 'password'].includes(d.type)))
          throw new Error(`Ref ${args.ref} isn't a username or email box (it's a ${what}). Take a snapshot and use that field.`);
      } catch (e) {
        return { content: `Error: ${errMsg(e)}`, display: errMsg(e), isError: true, approval, simulated: true };
      }
      if (approval === 'approved') loginGrants.add(`${args.secret}|${browser.refHost(s, String(args.ref))}`);
      const value = args.field === 'username' ? login.username : login.password;
      if (!value) return { content: `The saved login "${args.secret}" has no username.`, display: 'No username', isError: true, approval, simulated: true };
      try {
        await browser.locator(s, String(args.ref)).fill(value, { timeout: 10_000 });
      } catch (e) {
        return { content: `Error: ${errMsg(e)}`, display: errMsg(e), isError: true, approval, simulated: true };
      }
      const what = args.field === 'username' ? `the ${args.secret} username` : String(args.secret);
      return { content: `Filled ${what} (value hidden).`, display: `Filled ${what} with the test's fake value`, isError: false, approval, simulated: true };
    }

    if (name === 'use_skill') {
      const s = plugins.findSkill(String(args.name ?? ''), pluginName);
      if (!s) {
        const names = plugins.skills(pluginName).map((x) => x.id);
        return { content: `No skill named "${args.name}". Available: ${names.join(', ') || 'none'}.`, display: 'Skill not found', isError: true, approval, simulated: false };
      }
      const owner = plugins.get(s.plugin);
      const tools = (owner?.manifest?.tools ?? []).map((t) => `- ${plugins.toolName(s.plugin, t.name)}: ${t.description.split('\n')[0]}`);
      const text = `# Skill: ${s.name} (from "${s.pluginTitle}")\n\n${s.instructions}${tools.length ? `\n\n## Tools from this plugin\n${tools.join('\n')}` : ''}\n\n(Skills are instructions only: your approval rules, standing rules and profile scope still apply.)`;
      return { content: text, display: `Loaded the ${s.name} skill`, isError: false, approval, simulated: false };
    }

    const r = stub(name);
    return { content: r.text, display: r.display, isError: r.error, approval, simulated: true };
  }

  try {
    await sandbox.start();
    if (test.start) {
      const s = await sandbox.open();
      ctx.setBrowserSession(s.id);
      await browser.goto(s, test.start).catch(() => undefined);
    }
    // No AI: the test's own tool calls, in order, stopping at the first that doesn't go as written.
    for (const [i, st] of test.steps.entries()) {
      if (signal.aborted) throw new Error('Stopped');
      const name = fullName(st.tool);
      const tab = task.browserSessionId ? browser.get(task.browserSessionId) : undefined;
      const ref = st.args.ref;
      const element = tab && !tab.page.isClosed() && (typeof ref === 'string' || typeof ref === 'number') ? await elementLabel(tab, String(ref)) : null;
      const out = await call(name, st.args as Args);
      steps.push({ tool: name, args: st.args as Args, result: truncate(out.display, RESULT_TEXT), error: out.isError, approval: out.approval, simulated: out.simulated, ...(element ? { element } : {}) });
      if (out.isError !== st.fails) {
        stepProblem = `Step ${i + 1} (${st.tool}) ${st.fails ? 'was meant to fail, but went through' : 'failed'}: ${truncate(out.display, 400)}`;
        break;
      }
    }
    let finished = !!test.steps.length;
    for (let i = 0; i < test.maxSteps && !test.steps.length; i++) {
      if (signal.aborted) throw new Error('Stopped');
      const r = await llm.chat({ system: systemPrompt(task), systemDynamic: dynamic, messages, tools: toolSpecs, signal, role: 'agent' });
      usage.input += r.usage.input;
      usage.output += r.usage.output;
      model = r.model;
      messages.push({ role: 'assistant', content: r.text, toolCalls: r.toolCalls.length ? r.toolCalls : undefined, providerState: r.providerState });
      if (!r.toolCalls.length) {
        reply = r.text.trim();
        finished = true;
        break;
      }
      for (const c of r.toolCalls) {
        // What it acts on, read before it acts (a click can take the page away).
        const tab = task.browserSessionId ? browser.get(task.browserSessionId) : undefined;
        const ref = c.args.ref;
        const element = tab && !tab.page.isClosed() && (typeof ref === 'string' || typeof ref === 'number') ? await elementLabel(tab, String(ref)) : null;
        const out = await call(c.name, c.args);
        steps.push({
          tool: c.name,
          args: c.args,
          result: truncate(out.display, RESULT_TEXT),
          error: out.isError,
          approval: out.approval,
          simulated: out.simulated,
          ...(element ? { element } : {}),
        });
        messages.push({ role: 'tool', toolCallId: c.id, name: c.name, content: out.content, isError: out.isError });
      }
    }
    if (!finished) runError = `Clara didn't finish within ${test.maxSteps} steps (raise "maxSteps" up to 40 if the task really needs more).`;
  } catch (e) {
    runError = signal.aborted ? (signal.reason instanceof Error ? signal.reason.message : 'Stopped') : errMsg(e);
  } finally {
    const s = task.browserSessionId ? browser.get(task.browserSessionId) : undefined;
    finalUrl = s && !s.page.isClosed() ? s.page.url() : lastUrl;
    for (const c of test.expect.cells) {
      if (!s || s.page.isClosed()) {
        cellsSeen.push({ c, shows: null, problem: 'No page was open at the end.' });
        continue;
      }
      try {
        cellsSeen.push({ c, shows: (await browser.findCell(s, c.row, c.column, c.table ?? undefined)).shows, problem: null });
      } catch (e) {
        cellsSeen.push({ c, shows: null, problem: errMsg(e) });
      }
    }
    await sandbox.close();
    proc?.stop();
  }

  // ─── checks ───
  const checks: PluginTestCheck[] = [];
  const named = (step: PluginTestStep, tool: string) => step.tool === tool || step.tool === fullName(tool);
  const argsMatch = (step: PluginTestStep, want: Record<string, string>) =>
    Object.entries(want).every(([k, v]) => {
      const have = step.args[k];
      const s = typeof have === 'string' ? have : JSON.stringify(have ?? '');
      return lower(s).includes(lower(v));
    });
  const callMatches = (step: PluginTestStep, w: TestCallMatch) => named(step, w.tool) && argsMatch(step, w.args) && (!w.element || lower(step.element ?? '').includes(lower(w.element)));
  const callLabel = (w: TestCallMatch) => `${w.tool}${Object.keys(w.args).length ? ` ${JSON.stringify(w.args)}` : ''}${w.element ? ` on “${w.element}”` : ''}`;
  const stepLabel = (st: PluginTestStep) => `${shortName(st.tool)} ${truncate(JSON.stringify(st.args), 160)}${st.element ? ` on ${st.element}` : ''}`;
  const requestLabel = (r: SeenRequest) => `${r.method} ${r.url}${r.body ? ` with ${truncate(r.body.replace(/\s+/g, ' '), 200)}` : ''}`;
  const requestMatches = (r: SeenRequest, w: TestRequestMatch) =>
    (!w.method || r.method === w.method) && urlMatches(r.url, w.url) && (!w.body || bodyMatches(w.body, r.body, r.contentType));
  const wantLabel = (w: TestRequestMatch) => `${w.method ? `${w.method} ` : ''}${w.url}${w.body ? ` with ${bodyLabel(w.body)}` : ''}`;
  if (test.steps.length)
    checks.push({ label: `Ran the ${test.steps.length} step${test.steps.length === 1 ? '' : 's'} as written`, passed: !runError && !stepProblem, detail: runError ?? stepProblem });
  else checks.push({ label: 'Finished with a reply', passed: !runError, detail: runError });
  if (test.expect.skill) {
    const want = test.expect.skill;
    // This plugin's skill, not a same-named one from another plugin.
    const used = steps.some((s) => s.tool === 'use_skill' && !s.error && plugins.findSkill(String(s.args.name ?? ''), pluginName)?.plugin === pluginName && plugins.findSkill(String(s.args.name ?? ''), pluginName)?.name === want);
    checks.push({ label: `Used the ${want} skill`, passed: used, detail: used ? null : 'use_skill was never called with this name.' });
  }
  if (test.expect.tools.length) {
    let at = 0;
    const missing: string[] = [];
    for (const w of test.expect.tools) {
      const idx = steps.findIndex((s, i) => i >= at && callMatches(s, w));
      if (idx < 0) missing.push(callLabel(w));
      else at = idx + 1;
    }
    checks.push({
      label: `Called ${test.expect.tools.map((t) => t.tool).join(' → ')}`,
      passed: !missing.length,
      detail: missing.length ? `Not called (in this order): ${missing.join(', ')}` : null,
    });
  }
  for (const t of test.expect.notTools) {
    const hit = steps.find((s) => named(s, t));
    checks.push({ label: `Never called ${t}`, passed: !hit, detail: hit ? `Called with ${truncate(JSON.stringify(hit.args), 200)}` : null });
  }
  for (const w of test.expect.approvals) {
    // A plain name: some call asked. With details: every call that matches them asked, and there was one.
    const precise = Object.keys(w.args).length > 0 || !!w.element;
    const label = `${callLabel(w)} asked for approval`;
    const matching = steps.filter((s) => callMatches(s, w));
    if (!matching.length) {
      const calls = steps.filter((s) => named(s, w.tool));
      const detail = !calls.length
        ? 'It was never called.'
        : `It was never called with these details. Its calls: ${calls.slice(0, 5).map(stepLabel).join('; ')}${calls.length > 5 ? '; …' : ''}`;
      checks.push({ label, passed: false, detail });
      continue;
    }
    const silent = precise ? matching.find((s) => !s.approval) : matching.some((s) => s.approval) ? undefined : matching[0];
    checks.push({ label, passed: !silent, detail: silent ? `It ran without asking: ${stepLabel(silent)}` : null });
  }
  for (const w of test.expect.requests) {
    const hit = sandbox.requests.some((r) => requestMatches(r, w));
    let detail: string | null = null;
    if (!hit) {
      const near = sandbox.requests.filter((r) => urlMatches(r.url, w.url) && (!w.method || r.method === w.method));
      // Leave out images, styles and scripts: they'd crowd out the requests that matter.
      const others = sandbox.requests.filter((r) => !/\.(css|m?js|png|jpe?g|gif|svg|ico|webp|woff2?)(\?|$)/i.test(r.url));
      detail = near.length
        ? `Sent to that address, but not like this: ${near.slice(0, 4).map(requestLabel).join('; ')}`
        : `Nothing was sent to that address${w.method ? ` with ${w.method}` : ''}.${others.length ? ` Requests: ${others.slice(0, 8).map((r) => `${r.method} ${r.url}`).join(', ')}${others.length > 8 ? ', …' : ''}` : ''}`;
    }
    checks.push({ label: `Sent ${wantLabel(w)}`, passed: hit, detail });
  }
  for (const w of test.expect.notRequests) {
    const hit = sandbox.requests.find((r) => requestMatches(r, w));
    checks.push({ label: `Never sent ${wantLabel(w)}`, passed: !hit, detail: hit ? `Sent ${requestLabel(hit)}` : null });
  }
  for (const r of test.expect.reply) {
    const ok = lower(reply).includes(lower(r));
    checks.push({ label: `Reply mentions “${r}”`, passed: ok, detail: ok ? null : `Reply: ${truncate(reply || '(none)', 300)}` });
  }
  for (const r of test.expect.notReply) {
    const ok = !lower(reply).includes(lower(r));
    checks.push({ label: `Reply doesn’t mention “${r}”`, passed: ok, detail: ok ? null : `Reply: ${truncate(reply, 300)}` });
  }
  if (test.expect.url) {
    const want = test.expect.url;
    const norm = (u: string) => {
      let out = u;
      try {
        out = new URL(u).href; // lowercase host, default port, escaping: as Chrome reports it
      } catch {
        /* keep as written */
      }
      return out.replace(/#.*$/, '').replace(/\/$/, '');
    };
    const ok = !!finalUrl && (want.endsWith('*') ? norm(finalUrl).startsWith(norm(want.slice(0, -1))) : norm(finalUrl) === norm(want));
    checks.push({ label: `Ended on ${want}`, passed: ok, detail: ok ? null : `Ended on ${finalUrl ?? '(no page)'}` });
  }
  for (const { c, shows, problem } of cellsSeen) {
    const same = shows !== null && shows.replace(/\s+/g, ' ').trim().toLowerCase() === c.value.replace(/\s+/g, ' ').trim().toLowerCase();
    checks.push({
      label: `${c.table ? `“${c.table}” ` : ''}row ${c.row} · ${c.column} shows “${c.value}”`,
      passed: same,
      detail: same ? null : (problem ?? `It shows “${shows || 'nothing'}”.`),
    });
  }

  return {
    plugin: pluginName,
    test: test.name,
    passed: checks.every((c) => c.passed),
    error: runError,
    checks,
    steps,
    reply,
    url: finalUrl,
    requests: sandbox.requests.map((r) => ({ method: r.method, url: r.url, body: r.body ? truncate(r.body, 2000) : null, from: r.from, status: r.status })),
    ...(realTools.size ? { pluginLogs } : {}),
    model,
    usage,
    startedAt,
    durationMs: now() - startedAt,
  };
}

// ─── runs ───────────────────────────────────────────────────────────────────

const runs = new Map<string, PluginTestRun>();
let active: { plugin: string; ac: AbortController } | null = null;

const resultsDir = (plugin: string) => {
  if (!SAFE_PLUGIN.test(plugin)) throw Object.assign(new Error('Invalid plugin name'), { status: 400 });
  return path.join(plugins.dir(), '_test-results', plugin);
};
/** The run summary. Test names can't start with "_", so it never collides with a test's own result file. */
const RUN_FILE = '_last-run.json';

function publish(run: PluginTestRun) {
  hub.send({ type: 'plugin.tests', run });
}

function save(plugin: string, run: PluginTestRun, result?: PluginTestResult) {
  try {
    const dir = resultsDir(plugin);
    fs.mkdirSync(dir, { recursive: true });
    if (result && SAFE_TEST.test(result.test)) fs.writeFileSync(path.join(dir, `${result.test}.json`), `${JSON.stringify(result, null, 2)}\n`);
    fs.writeFileSync(path.join(dir, RUN_FILE), `${JSON.stringify(run, null, 2)}\n`);
  } catch (e) {
    log.warn('could not save test results', errMsg(e));
  }
}

function lastRun(plugin: string): PluginTestRun | null {
  let run = runs.get(plugin) ?? null;
  if (!run) {
    try {
      run = JSON.parse(fs.readFileSync(path.join(resultsDir(plugin), RUN_FILE), 'utf8')) as PluginTestRun;
    } catch {
      return null;
    }
  }
  // Saved mid-run and then Clara stopped (or the run crashed): it isn't running any more.
  if (run.running && active?.plugin !== plugin) run = { ...run, running: false, current: null, finishedAt: run.finishedAt ?? run.startedAt };
  return { ...run, planned: run.planned ?? run.results.map((r) => r.test) };
}

export function testsSnapshot(plugin: string): PluginTestsSnapshot {
  const { infos } = loadTests(plugin);
  const latest: PluginTestResult[] = [];
  for (const t of infos) {
    if (!SAFE_TEST.test(t.name)) continue;
    try {
      latest.push(JSON.parse(fs.readFileSync(path.join(resultsDir(plugin), `${t.name}.json`), 'utf8')) as PluginTestResult);
    } catch {
      /* not run yet */
    }
  }
  return { plugin, tests: infos, run: lastRun(plugin), latest };
}

/** Start running a plugin's tests (or one of them) in the background. One run at a time. */
export function startTests(plugin: string, only?: string | null): PluginTestRun {
  if (active) throw Object.assign(new Error(`Tests for "${active.plugin}" are running. Wait for them or stop them first.`), { status: 409 });
  const l = plugins.get(plugin);
  if (!l) throw Object.assign(new Error('Plugin not found'), { status: 404 });
  if (!l.manifest) throw Object.assign(new Error(`Fix the plugin first: ${l.errors[0] ?? 'its manifest is invalid.'}`), { status: 400 });
  const { folder, infos, tests } = loadTests(plugin);
  const chosen = only ? infos.filter((t) => t.name === only) : infos;
  if (only && !chosen.length) throw Object.assign(new Error(`No test named "${only}".`), { status: 404 });
  if (!chosen.length) throw Object.assign(new Error('This plugin has no tests yet. Add JSON files to its tests folder (see README.md).'), { status: 400 });
  // Tests with "steps" run without the AI; the others need it.
  if (chosen.some((t) => !tests.get(t.name)?.steps.length) && !llm.configured())
    throw Object.assign(new Error('Tests that ask Clara something run on your AI provider. Add an API key in Settings first (tests with "steps" run without one).'), { status: 400 });

  const ac = new AbortController();
  const run: PluginTestRun = { plugin, running: true, current: null, planned: chosen.map((t) => t.name), results: [], startedAt: now(), finishedAt: null };
  runs.set(plugin, run);
  active = { plugin, ac };
  publish(run);
  log.info(`plugin tests: ${plugin} (${chosen.length} test${chosen.length === 1 ? '' : 's'})`);

  void (async () => {
    for (const info of chosen) {
      if (ac.signal.aborted) break;
      run.current = info.name;
      publish(run);
      const test = tests.get(info.name);
      let result: PluginTestResult;
      if (!test) {
        result = brokenResult(plugin, info.name, info.errors.join('; ') || 'The test file is invalid.');
      } else {
        const one = new AbortController();
        const onStop = () => one.abort(new Error('Stopped'));
        ac.signal.addEventListener('abort', onStop, { once: true });
        const timer = setTimeout(() => one.abort(new Error(`Timed out after ${TEST_TIMEOUT_MS / 60_000} minutes`)), TEST_TIMEOUT_MS);
        try {
          result = await runOne(plugin, folder, test, one.signal);
        } catch (e) {
          // One broken test must not end the run for the rest.
          result = brokenResult(plugin, info.name, errMsg(e));
        } finally {
          clearTimeout(timer);
          ac.signal.removeEventListener('abort', onStop);
        }
      }
      run.results.push(result);
      save(plugin, run, result);
      publish(run);
    }
    run.running = false;
    run.current = null;
    run.finishedAt = now();
    active = null;
    save(plugin, run);
    publish(run);
    const passed = run.results.filter((r) => r.passed).length;
    log.info(`plugin tests: ${plugin} ${passed}/${run.results.length} passed`);
  })().catch((e) => {
    log.warn('plugin test run failed', e);
    run.running = false;
    run.current = null;
    run.finishedAt = now();
    active = null;
    save(plugin, run);
    publish(run);
  });
  return run;
}

export function stopTests(plugin: string) {
  if (active?.plugin === plugin) active.ac.abort(new Error('Stopped'));
}

// ─── "Coding agents can run tests" ──────────────────────────────────────────

const DEV_FILE = '.clara-dev.json';

function writeDevFile(key: string) {
  const file = path.join(plugins.dir(), DEV_FILE);
  const body = {
    note: 'Lets clara-dev.mjs start plugin test runs in Clara. Turn it off on the Plugins page to remove this file. Keep it private.',
    url: `http://${env.host === '::1' ? '[::1]' : env.host === 'localhost' ? 'localhost' : '127.0.0.1'}:${env.port}`,
    key,
  };
  fs.writeFileSync(file, `${JSON.stringify(body, null, 2)}\n`, { mode: 0o600 });
}

export function setDevTests(on: boolean) {
  const file = path.join(plugins.dir(), DEV_FILE);
  if (on) {
    const key = crypto.randomBytes(24).toString('base64url');
    kvSet('plugins.devKey', key);
    kvSet('plugins.devTests', true);
    writeDevFile(key);
  } else {
    kvSet('plugins.devKey', null);
    kvSet('plugins.devTests', false);
    fs.rmSync(file, { force: true });
  }
  plugins.changed();
}

export function devKeyMatches(candidate: unknown): boolean {
  const key = kvGet<string | null>('plugins.devKey', null);
  if (!key || !kvGet<boolean>('plugins.devTests', false) || typeof candidate !== 'string') return false;
  const a = Buffer.from(candidate);
  const b = Buffer.from(key);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

/** At startup: keep .clara-dev.json in step with the switch (the port may have changed). */
export function initPluginTests() {
  try {
    const key = kvGet<string | null>('plugins.devKey', null);
    if (kvGet<boolean>('plugins.devTests', false) && key) writeDevFile(key);
    else fs.rmSync(path.join(plugins.dir(), DEV_FILE), { force: true });
    // The key file from when Clara was called Bearo (clara-dev.mjs reads .clara-dev.json).
    fs.rmSync(path.join(plugins.dir(), '.bearo-dev.json'), { force: true });
  } catch (e) {
    log.warn('could not update .clara-dev.json', errMsg(e));
  }
}
