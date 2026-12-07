/**
 * Plugin manifest (bearo-plugin.json) and skill file (skills/*.md) checks.
 *
 * Both functions are self-contained on purpose (no imports, no outside variables): their source is also embedded in
 * bearo-dev.mjs, the checker Bearo writes into the plugins folder for people and coding agents to run on their own.
 */

export type PluginApproval = 'never' | 'ask' | 'always';

export interface ManifestTool {
  name: string;
  title: string;
  description: string;
  parameters: Record<string, unknown>;
  approval: PluginApproval;
}

export interface ManifestSecret {
  key: string;
  label: string;
  help: string | null;
  url: string | null;
  optional: boolean;
}

export interface PluginManifest {
  name: string;
  title: string;
  version: string;
  description: string;
  author: string | null;
  main: string | null;
  tools: ManifestTool[];
  secrets: ManifestSecret[];
  network: string[];
  timeoutSeconds: number;
}

export interface ManifestCheck {
  manifest: PluginManifest | null;
  errors: string[];
  warnings: string[];
}

export interface SkillFile {
  name: string;
  description: string;
  instructions: string;
}

/** The biggest bearo-plugin.json Bearo reads (checked before parsing it). */
export const MAX_MANIFEST_BYTES = 256 * 1024;

/**
 * Validate a parsed bearo-plugin.json. `fileExists(rel)` says whether a path inside the plugin folder exists.
 * Returns the normalized manifest when there are no errors.
 */
export function checkManifest(raw: unknown, fileExists: (rel: string) => boolean): ManifestCheck {
  // Limits that keep a manifest from stalling the daemon (every tool's schema goes into every model call). They live
  // in here, not beside the function: its source is copied into bearo-dev.mjs, and anything outside it isn't.
  const MAX_TOOLS = 64;
  const MAX_SCHEMA = 16_000;
  const MAX_SECRETS = 20;
  const errors: string[] = [];
  const warnings: string[] = [];
  const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
  const str = (v: unknown) => (typeof v === 'string' ? v.trim() : '');
  if (!isObj(raw)) return { manifest: null, errors: ['bearo-plugin.json must be a JSON object.'], warnings };

  const known = ['name', 'title', 'version', 'description', 'author', 'main', 'tools', 'secrets', 'network', 'timeoutSeconds', '$schema'];
  for (const k of Object.keys(raw)) if (!known.includes(k)) warnings.push(`Unknown field "${k}" is ignored.`);

  const name = str(raw.name);
  if (!/^[a-z][a-z0-9-]{1,23}$/.test(name)) errors.push('"name" must be 2–24 characters: lowercase letters, digits and dashes, starting with a letter (e.g. "weather").');
  const title = str(raw.title) || name;
  if (title.length > 60) errors.push('"title" must be at most 60 characters.');
  const version = str(raw.version) || '0.1.0';
  const description = str(raw.description);
  if (description.length < 10) errors.push('"description" is required: one or two sentences saying what the plugin does (at least 10 characters).');
  if (description.length > 500) errors.push('"description" must be at most 500 characters.');
  const author = str(raw.author) || null;

  const toolsRaw = raw.tools === undefined ? [] : raw.tools;
  const tools: ManifestTool[] = [];
  if (!Array.isArray(toolsRaw)) errors.push('"tools" must be a list.');
  else if (toolsRaw.length > MAX_TOOLS) errors.push(`A plugin can have at most ${MAX_TOOLS} tools (this one lists ${toolsRaw.length}).`);
  else {
    const seen = new Set<string>();
    toolsRaw.forEach((t, i) => {
      const at = `tools[${i}]`;
      if (!isObj(t)) return void errors.push(`${at} must be an object.`);
      const tn = str(t.name);
      if (!/^[a-z][a-z0-9_]{0,29}$/.test(tn)) errors.push(`${at}.name must be 1–30 characters: lowercase letters, digits and underscores, starting with a letter (e.g. "get_forecast").`);
      else if (seen.has(tn)) errors.push(`${at}.name "${tn}" is used twice.`);
      seen.add(tn);
      const td = str(t.description);
      if (td.length < 10) errors.push(`${at}.description is required: tell the AI what the tool does and when to use it.`);
      if (td.length > 2000) errors.push(`${at}.description must be at most 2000 characters.`);
      const params = t.parameters === undefined ? { type: 'object', properties: {} } : t.parameters;
      if (!isObj(params) || params.type !== 'object') errors.push(`${at}.parameters must be a JSON Schema object: { "type": "object", "properties": { ... }, "required": [ ... ] }.`);
      else if (JSON.stringify(params).length > MAX_SCHEMA) errors.push(`${at}.parameters is too big (at most ${MAX_SCHEMA / 1000} KB of JSON).`);
      else if (params.properties !== undefined && !isObj(params.properties)) errors.push(`${at}.parameters.properties must be an object.`);
      else if (params.required !== undefined && (!Array.isArray(params.required) || params.required.some((r) => typeof r !== 'string' || !isObj(params.properties) || !(r in params.properties))))
        errors.push(`${at}.parameters.required must list names that are in "properties".`);
      const approval = t.approval === undefined ? 'ask' : t.approval;
      if (approval !== 'never' && approval !== 'ask' && approval !== 'always') errors.push(`${at}.approval must be "never", "ask" or "always".`);
      if (t.approval === undefined) warnings.push(`${at} ("${tn}") has no "approval"; it will ask before every run. Use "never" for tools that only read or look things up.`);
      const tt = str(t.title) || `Used ${title}: ${tn.replace(/_/g, ' ')}`;
      tools.push({ name: tn, title: tt.slice(0, 80), description: td, parameters: isObj(params) ? params : {}, approval: approval as PluginApproval });
    });
  }

  let main: string | null = str(raw.main) || null;
  if (tools.length && !main) {
    if (fileExists('tools.mjs')) main = 'tools.mjs';
    else errors.push('"main" is required when the plugin has tools: the JavaScript file (ending in .mjs) that exports one function per tool.');
  }
  if (main) {
    const norm = main.replace(/\\/g, '/').replace(/^\.\//, '');
    if (norm.startsWith('/') || /^[a-z]:/i.test(norm) || norm.split('/').includes('..')) errors.push('"main" must be a path inside the plugin folder.');
    else if (norm.split('/')[0]!.toLowerCase() === 'tests') errors.push(`"main" can't be in the tests folder.`);
    else if (norm.split('/').some((seg) => seg.toLowerCase() === '.git')) errors.push(`"main" can't be in the .git folder.`);
    else if (!/\.mjs$/.test(norm)) errors.push('"main" must end in .mjs (an ES module).');
    else if (!fileExists(norm)) errors.push(`"main" file "${norm}" was not found in the plugin folder.`);
    main = norm;
    if (!tools.length) warnings.push('"main" is set but no tools are listed, so it is never used.');
  }

  const secretsRaw = raw.secrets === undefined ? [] : raw.secrets;
  const secrets: ManifestSecret[] = [];
  if (!Array.isArray(secretsRaw)) errors.push('"secrets" must be a list.');
  else if (secretsRaw.length > MAX_SECRETS) errors.push(`A plugin can have at most ${MAX_SECRETS} secrets.`);
  else
    secretsRaw.forEach((s, i) => {
      const at = `secrets[${i}]`;
      if (!isObj(s)) return void errors.push(`${at} must be an object.`);
      const key = str(s.key);
      if (!/^[A-Z][A-Z0-9_]{1,40}$/.test(key)) errors.push(`${at}.key must be UPPER_SNAKE_CASE (e.g. "API_KEY").`);
      if (secrets.some((x) => x.key === key)) errors.push(`${at}.key "${key}" is used twice.`);
      const label = str(s.label) || key;
      const url = str(s.url) || null;
      if (url && !/^https:\/\//.test(url)) errors.push(`${at}.url must start with https://.`);
      secrets.push({ key, label: label.slice(0, 80), help: str(s.help).slice(0, 300) || null, url, optional: s.optional === true });
    });

  const networkRaw = raw.network === undefined ? [] : raw.network;
  const network: string[] = [];
  if (!Array.isArray(networkRaw)) errors.push('"network" must be a list of host names, e.g. ["api.example.com"].');
  else
    for (const h of networkRaw) {
      const host = str(h).toLowerCase();
      if (!/^(\*\.)?[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(host)) errors.push(`"network" entry "${String(h)}" must be a host name like "api.example.com" (no https://, no paths).`);
      else network.push(host);
    }
  if (tools.length && !network.length) warnings.push('"network" is empty. If the tools call any web service, list its host names so people can see where data goes.');

  let timeoutSeconds = 60;
  if (raw.timeoutSeconds !== undefined) {
    const n = Number(raw.timeoutSeconds);
    if (!Number.isFinite(n) || n < 5 || n > 900) errors.push('"timeoutSeconds" must be a number from 5 to 900.');
    else timeoutSeconds = Math.round(n);
  }

  if (!tools.length && !fileExists('skills')) warnings.push('This plugin has no tools and no skills folder, so it adds nothing yet.');

  return errors.length
    ? { manifest: null, errors, warnings }
    : { manifest: { name, title, version, description, author, main, tools, secrets, network, timeoutSeconds }, errors, warnings };
}

/** Parse a skill file: front matter with `name` and `description`, then the instructions. */
export function parseSkill(fileName: string, text: string): { skill: SkillFile | null; errors: string[] } {
  const errors: string[] = [];
  const src = text.replace(/^﻿/, '').replace(/\r\n/g, '\n');
  const m = /^---\n([\s\S]*?)\n---\n?([\s\S]*)$/.exec(src);
  if (!m) return { skill: null, errors: [`${fileName}: must start with front matter:\n---\nname: my-skill\ndescription: When to use it.\n---`] };
  const meta: Record<string, string> = {};
  for (const line of m[1]!.split('\n')) {
    const kv = /^([A-Za-z_]+)\s*:\s*(.*)$/.exec(line);
    if (kv) meta[kv[1]!.toLowerCase()] = kv[2]!.trim().replace(/^["']|["']$/g, '');
  }
  const name = (meta.name ?? '').trim();
  const description = (meta.description ?? '').trim();
  const instructions = m[2]!.trim();
  if (!/^[a-z][a-z0-9-]{1,40}$/.test(name)) errors.push(`${fileName}: "name" must be 2–41 characters: lowercase letters, digits and dashes (e.g. "weekly-review").`);
  if (description.length < 10) errors.push(`${fileName}: "description" is required: say when Bearo should use this skill (at least 10 characters).`);
  if (description.length > 300) errors.push(`${fileName}: "description" must be at most 300 characters.`);
  if (instructions.length < 20) errors.push(`${fileName}: write the instructions below the front matter.`);
  if (instructions.length > 20000) errors.push(`${fileName}: instructions must be at most 20,000 characters.`);
  return errors.length ? { skill: null, errors } : { skill: { name, description, instructions }, errors };
}

// ─── Tests (tests/*.json): simulated runs of the plugin's skills ────────────

/**
 * What a request body must contain: text anywhere in it, or { field: text } pairs, each field (a form field, or a
 * JSON property such as "order.id") containing that text. Case is ignored.
 */
export type BodyMatch = string | Record<string, string>;

/** A page the sandbox browser serves: a file in the plugin folder, or inline content. */
export interface TestPage {
  file: string | null;
  body: string | null;
  contentType: string | null;
  status: number;
  redirect: string | null;
  /** Only answers requests whose body matches (a URL can list several versions; the first match answers). */
  requestBody: BodyMatch | null;
}

/** A request the test expects (or forbids). */
export interface TestRequestMatch {
  /** null: any method. */
  method: string | null;
  /** Ends in "*" to match the start. Without a "?", the request's query string is ignored. */
  url: string;
  body: BodyMatch | null;
}

/** What a simulated tool returns. A list answers successive calls (the last one repeats). */
export interface TestStub {
  result: string;
  error: boolean;
}

export interface TestCallMatch {
  tool: string;
  /** Each value must appear in that argument (case-insensitive). */
  args: Record<string, string>;
  /** Text on the page element it acted on (browser tools with a ref), e.g. "Place order". */
  element: string | null;
}

/** A tool call a test makes itself, without the AI. Its result must not be an error, unless "fails" says it should. */
export interface TestStepCall {
  tool: string;
  args: Record<string, unknown>;
  fails: boolean;
}

/** A table cell a test checks at the end: what it shows (the value in its box, or its text). */
export interface TestCellMatch {
  table: string | null;
  row: string;
  column: string;
  value: string;
}

export interface PluginTest {
  name: string;
  description: string;
  /** What the user asks. Empty for a test that runs its own "steps". */
  request: string;
  /** Tool calls run in order without the AI (same pages, approvals and checks). Empty: the AI does the request. */
  steps: TestStepCall[];
  /** A page already open in the tab when the test starts. */
  start: string | null;
  /** "https://site/path" or "POST https://site/path" -> its versions (most have one). */
  pages: Record<string, TestPage[]>;
  tools: Record<string, TestStub[]>;
  /** This plugin's own tools that run for real (fake secrets and storage, fetch() answered from "pages"). */
  realTools: string[];
  /** Fake values for the plugin's secrets, for "realTools". */
  secrets: Record<string, string>;
  /** What the plugin's storage holds when the test starts, for "realTools". */
  storage: Record<string, unknown>;
  logins: Record<string, { username: string | null; password: string; sites: string[] }>;
  /** Tool name (or "*") -> what the simulated user answers when that tool asks for approval. */
  approvals: Record<string, 'approve' | 'reject'>;
  expect: {
    skill: string | null;
    tools: TestCallMatch[];
    notTools: string[];
    /** A plain tool name: at least one call asked. With "args" or "element": every matching call asked (and there was one). */
    approvals: TestCallMatch[];
    requests: TestRequestMatch[];
    notRequests: TestRequestMatch[];
    reply: string[];
    notReply: string[];
    url: string | null;
    cells: TestCellMatch[];
  };
  maxSteps: number;
}

/**
 * Validate a parsed tests/<name>.json. `fileExists(rel)` says whether a path inside the plugin folder exists.
 * Self-contained like checkManifest: bearo-dev.mjs embeds it.
 */
export function checkTest(name: string, raw: unknown, fileExists: (rel: string) => boolean): { test: PluginTest | null; errors: string[]; warnings: string[] } {
  const errors: string[] = [];
  const warnings: string[] = [];
  const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
  const str = (v: unknown) => (typeof v === 'string' ? v.trim() : '');
  const strList = (v: unknown, field: string): string[] => {
    if (v === undefined) return [];
    const arr = typeof v === 'string' ? [v] : v;
    if (!Array.isArray(arr) || arr.some((x) => typeof x !== 'string' || !x.trim())) {
      errors.push(`"${field}" must be a list of text values.`);
      return [];
    }
    return arr.map((x: string) => x.trim());
  };
  const isUrl = (u: string) => /^https?:\/\/[^\s/]+/i.test(u);
  const TOOL = /^[a-z][a-z0-9_]{0,80}$/;
  if (!/^[a-z0-9][a-z0-9_-]{0,60}$/.test(name)) errors.push(`Test file names must be lowercase letters, digits, dashes or underscores (got "${name}.json").`);
  if (!isObj(raw)) return { test: null, errors: [...errors, 'A test file must be a JSON object.'], warnings };

  const request = str(raw.request);
  // A test with "steps" makes those tool calls itself, without the AI, so it has no request.
  if (!request && raw.steps === undefined)
    errors.push('"request" is required: what the user asks Bearo, e.g. "What should I pack for Chicago this weekend?" (or give "steps" to run tool calls without the AI).');
  if (request.length > 4000) errors.push('"request" must be at most 4,000 characters.');
  const description = str(raw.description).slice(0, 300);

  const bodyMatch = (v: unknown, where: string): BodyMatch | null => {
    if (v === undefined || v === null) return null;
    if (typeof v === 'string' && v.trim()) return v;
    if (isObj(v) && Object.keys(v).length) {
      const out: Record<string, string> = {};
      for (const [k, x] of Object.entries(v)) out[k] = typeof x === 'string' ? x : JSON.stringify(x);
      return out;
    }
    errors.push(`${where} must be text the body contains, or { "field": "value" } pairs (form fields, or JSON properties like "order.id").`);
    return null;
  };

  const parsePage = (key: string, url: string, v: unknown, where: string): TestPage | null => {
    if (typeof v === 'string') {
      const file = v.trim().replace(/\\/g, '/');
      if (!file || file.startsWith('/') || file.split('/').includes('..')) errors.push(`${where}: "${v}" must be a path inside the plugin folder.`);
      else if (!fileExists(file)) errors.push(`${where}: file "${file}" doesn't exist.`);
      else return { file, body: null, contentType: null, status: 200, redirect: null, requestBody: null };
      return null;
    }
    if (!isObj(v)) {
      errors.push(`${where} must be a file path or an object with "html", "json", "text", "file" or "redirect".`);
      return null;
    }
    const before = errors.length;
    const status = v.status === undefined ? 200 : Number(v.status);
    if (!Number.isInteger(status) || status < 100 || status > 599) errors.push(`${where}: "status" must be an HTTP status like 200 or 404.`);
    const redirect = str(v.redirect) || null;
    if (redirect) {
      let ok = false;
      try {
        ok = /^https?:$/.test(new URL(redirect, url).protocol);
      } catch {
        /* not a URL */
      }
      if (!ok) errors.push(`${where}: "redirect" must be a web address ("https://…") or a path on the same site ("/login").`);
    }
    let body: string | null = null;
    let contentType = str(v.contentType) || null;
    let file: string | null = null;
    if (typeof v.html === 'string') {
      body = v.html;
      contentType ??= 'text/html; charset=utf-8';
    } else if (v.json !== undefined) {
      body = JSON.stringify(v.json);
      contentType ??= 'application/json';
    } else if (typeof v.text === 'string') {
      body = v.text;
      contentType ??= 'text/plain; charset=utf-8';
    } else if (typeof v.file === 'string') {
      file = v.file.trim().replace(/\\/g, '/');
      if (!file || file.startsWith('/') || file.split('/').includes('..')) errors.push(`${where}: "file" must be a path inside the plugin folder.`);
      else if (!fileExists(file)) errors.push(`${where}: file "${file}" doesn't exist.`);
    } else if (!redirect) errors.push(`${where} needs "html", "json", "text", "file" or "redirect".`);
    if (body !== null && body.length > 2_000_000) errors.push(`${where} is too big (2 MB at most).`);
    const requestBody = bodyMatch(v.requestBody, `${where} → "requestBody"`);
    if (requestBody && /^GET\s/i.test(key)) warnings.push(`${where} has "requestBody", but GET requests have no body, so it never answers.`);
    if (errors.length > before) return null;
    return { file, body, contentType, status: redirect && v.status === undefined ? 302 : status, redirect, requestBody };
  };

  const pages: Record<string, TestPage[]> = {};
  if (raw.pages !== undefined) {
    if (!isObj(raw.pages)) errors.push('"pages" must be an object: { "https://example.com/": "pages/home.html" }.');
    else {
      const entries = Object.entries(raw.pages);
      if (entries.length > 100) errors.push('"pages" can have at most 100 entries.');
      for (const [key, v] of entries.slice(0, 100)) {
        const k = key.trim();
        const url = k.replace(/^(GET|POST|PUT|PATCH|DELETE)\s+/i, '');
        if (!isUrl(url)) {
          errors.push(`"pages" key "${key}" must be a full URL like "https://shop.example.com/cart" (optionally starting with "POST ").`);
          continue;
        }
        // A list: versions of the page, picked by what the request sends ("requestBody"); the first match answers.
        const list = Array.isArray(v) ? v : [v];
        if (!list.length || list.length > 20) {
          errors.push(`"pages" → "${key}": a list needs 1 to 20 versions.`);
          continue;
        }
        const out: TestPage[] = [];
        list.forEach((item, i) => {
          const p = parsePage(k, url, item, Array.isArray(v) ? `"pages" → "${key}" #${i + 1}` : `"pages" → "${key}"`);
          if (p) out.push(p);
        });
        const catchAll = out.findIndex((p) => !p.requestBody);
        if (catchAll >= 0 && catchAll < out.length - 1)
          warnings.push(`"pages" → "${key}" #${catchAll + 1} has no "requestBody", so it answers every request and the versions after it never do. Put it last.`);
        if (out.length === list.length) pages[k] = out;
      }
    }
  }

  const start = str(raw.start) || null;
  if (start) {
    if (!isUrl(start)) errors.push('"start" must be a full URL.');
    else if (!Object.keys(pages).some((k) => k.replace(/^GET\s+/i, '') === start)) warnings.push(`"start" (${start}) isn't one of "pages", so the tab will start on a "not part of this test" page.`);
  }

  const tools: Record<string, TestStub[]> = {};
  if (raw.tools !== undefined) {
    if (!isObj(raw.tools)) errors.push('"tools" must be an object: { "tool_name": "what it returns" }.');
    else
      for (const [k, v] of Object.entries(raw.tools)) {
        if (!TOOL.test(k)) {
          errors.push(`"tools" key "${k}" must be a tool name like "get_forecast" or "gmail_search".`);
          continue;
        }
        const list = Array.isArray(v) ? v : [v];
        const stubs: TestStub[] = [];
        for (const item of list) {
          if (typeof item === 'string') stubs.push({ result: item, error: false });
          else if (isObj(item) && typeof item.result === 'string') stubs.push({ result: item.result, error: item.error === true });
          else if (isObj(item) && item.json !== undefined) stubs.push({ result: JSON.stringify(item.json, null, 2), error: item.error === true });
          else errors.push(`"tools" → "${k}" must be text, { "result": "…", "error": false }, or a list of those (one per call).`);
        }
        if (!stubs.length) errors.push(`"tools" → "${k}" needs at least one result.`);
        tools[k] = stubs;
      }
  }

  const logins: PluginTest['logins'] = {};
  if (raw.logins !== undefined) {
    if (!isObj(raw.logins)) errors.push('"logins" must be an object: { "shop": { "username": "test@example.com", "password": "test-pass", "sites": ["shop.example.com"] } }.');
    else
      for (const [k, v] of Object.entries(raw.logins)) {
        if (!/^[A-Za-z0-9][A-Za-z0-9 ._@-]{0,59}$/.test(k) || !isObj(v)) {
          errors.push(`"logins" → "${k}" must be an object with "username", "password" and "sites".`);
          continue;
        }
        const sites = strList(v.sites, `logins.${k}.sites`).map((s) => s.toLowerCase());
        logins[k] = { username: str(v.username) || null, password: str(v.password) || 'test-password', sites };
      }
  }

  const realTools = strList(raw.realTools, 'realTools').map((t) => t.replace(/^plugin_[a-z0-9_]+?__/, ''));
  for (const t of realTools) {
    if (!/^[a-z][a-z0-9_]{0,29}$/.test(t)) errors.push(`"realTools": "${t}" must be one of this plugin's own tool names, like "get_order".`);
    else if (tools[t]) warnings.push(`"${t}" is in both "realTools" and "tools". It runs for real, so its "tools" answers are never used.`);
  }
  const secrets: Record<string, string> = {};
  if (raw.secrets !== undefined) {
    if (!isObj(raw.secrets)) errors.push('"secrets" must be an object of fake values: { "API_KEY": "test-key" }.');
    else
      for (const [k, v] of Object.entries(raw.secrets)) {
        if (typeof v !== 'string') errors.push(`"secrets" → "${k}" must be text.`);
        else secrets[k] = v;
      }
  }
  let storage: Record<string, unknown> = {};
  if (raw.storage !== undefined) {
    if (!isObj(raw.storage)) errors.push('"storage" must be an object: what the plugin\'s storage holds when the test starts.');
    else if (JSON.stringify(raw.storage).length > 1_000_000) errors.push('"storage" is too big (1 MB at most).');
    else storage = raw.storage;
  }
  if (!realTools.length && (Object.keys(secrets).length || Object.keys(storage).length))
    warnings.push('"secrets" and "storage" are only used by tools in "realTools"; this test has none, so they do nothing.');

  const approvals: Record<string, 'approve' | 'reject'> = { '*': 'approve' };
  if (raw.approvals !== undefined) {
    if (raw.approvals === 'approve' || raw.approvals === 'reject') approvals['*'] = raw.approvals;
    else if (isObj(raw.approvals)) {
      for (const [k, v] of Object.entries(raw.approvals)) {
        if (v !== 'approve' && v !== 'reject') errors.push(`"approvals" → "${k}" must be "approve" or "reject".`);
        else approvals[k] = v;
      }
    } else errors.push('"approvals" must be "approve", "reject", or { "tool_name": "approve" | "reject", "*": … }.');
  }

  const steps: TestStepCall[] = [];
  if (raw.steps !== undefined) {
    if (!Array.isArray(raw.steps) || !raw.steps.length) errors.push('"steps" must be a list of tool calls: [{ "tool": "browser_fill_cell", "args": { "row": "1", "column": "Debit", "text": "100" } }].');
    else if (raw.steps.length > 60) errors.push('"steps" can have at most 60 tool calls.');
    else
      raw.steps.forEach((t: unknown, i: number) => {
        if (!isObj(t) || !TOOL.test(str(t.tool))) errors.push(`"steps" #${i + 1} must be { "tool": "tool_name", "args": { … } } (got ${JSON.stringify(t)}).`);
        else if (t.args !== undefined && !isObj(t.args)) errors.push(`"steps" #${i + 1} (${str(t.tool)}): "args" must be an object.`);
        else if (t.fails !== undefined && typeof t.fails !== 'boolean') errors.push(`"steps" #${i + 1} (${str(t.tool)}): "fails" must be true or false.`);
        else steps.push({ tool: str(t.tool), args: isObj(t.args) ? t.args : {}, fails: t.fails === true });
      });
    if (request) warnings.push('"request" is ignored in a test with "steps": the steps run as written, without the AI.');
  }

  const ex = raw.expect === undefined ? {} : raw.expect;
  const expect: PluginTest['expect'] = { skill: null, tools: [], notTools: [], approvals: [], requests: [], notRequests: [], reply: [], notReply: [], url: null, cells: [] };
  const callMatch = (t: unknown, field: string): TestCallMatch | null => {
    if (typeof t === 'string' && TOOL.test(t.trim())) return { tool: t.trim(), args: {}, element: null };
    if (isObj(t) && TOOL.test(str(t.tool))) {
      const args: Record<string, string> = {};
      if (t.args !== undefined) {
        if (!isObj(t.args)) errors.push(`"${field}" → ${str(t.tool)}: "args" must be an object of text values.`);
        else for (const [ak, av] of Object.entries(t.args)) args[ak] = typeof av === 'string' ? av : JSON.stringify(av);
      }
      const element = str(t.element) || null;
      if (t.element !== undefined && !element) errors.push(`"${field}" → ${str(t.tool)}: "element" must be text on the page element, like "Place order".`);
      return { tool: str(t.tool), args, element };
    }
    errors.push(`"${field}" entries must be tool names or { "tool": "name", "args": { … }, "element": "…" } (got ${JSON.stringify(t)}).`);
    return null;
  };
  const callList = (v: unknown, field: string): TestCallMatch[] => {
    if (v === undefined) return [];
    const arr = Array.isArray(v) ? v : [v];
    return arr.map((t) => callMatch(t, field)).filter((t): t is TestCallMatch => !!t);
  };
  const requestList = (v: unknown, field: string): TestRequestMatch[] => {
    if (v === undefined) return [];
    const out: TestRequestMatch[] = [];
    for (const t of Array.isArray(v) ? v : [v]) {
      const spec = typeof t === 'string' ? t : isObj(t) && typeof t.url === 'string' ? t.url : null;
      if (spec === null) {
        errors.push(`"${field}" entries must be addresses like "POST https://shop.example.com/api/cancel", or { "url": "…", "body": { … } } (got ${JSON.stringify(t)}).`);
        continue;
      }
      const m = /^(GET|POST|PUT|PATCH|DELETE)\s+(.+)$/i.exec(spec.trim());
      const url = (m ? m[2]! : spec).trim();
      if (!isUrl(url)) {
        errors.push(`"${field}": "${spec}" must be a full URL like "https://shop.example.com/api/cancel" (optionally starting with "POST ", and ending in * to match the start).`);
        continue;
      }
      const body = isObj(t) ? bodyMatch(t.body, `"${field}" → ${spec}: "body"`) : null;
      out.push({ method: m ? m[1]!.toUpperCase() : null, url, body });
    }
    return out;
  };
  if (!isObj(ex)) errors.push('"expect" must be an object.');
  else {
    expect.skill = str(ex.skill) || null;
    if (expect.skill && !/^[a-z][a-z0-9-]{1,40}$/.test(expect.skill)) errors.push('"expect.skill" must be a skill name like "trip-weather".');
    if (ex.tools !== undefined && !Array.isArray(ex.tools)) errors.push('"expect.tools" must be a list, in the order they should be called.');
    else expect.tools = callList(ex.tools, 'expect.tools');
    expect.notTools = strList(ex.notTools, 'expect.notTools');
    expect.approvals = callList(ex.approvals, 'expect.approvals');
    expect.requests = requestList(ex.requests, 'expect.requests');
    expect.notRequests = requestList(ex.notRequests, 'expect.notRequests');
    expect.reply = strList(ex.reply, 'expect.reply');
    expect.notReply = strList(ex.notReply, 'expect.notReply');
    expect.url = str(ex.url) || null;
    for (const t of expect.notTools) if (!TOOL.test(t)) errors.push(`"${t}" in "expect" isn't a tool name.`);
    if (ex.cells !== undefined) {
      if (!Array.isArray(ex.cells)) errors.push('"expect.cells" must be a list: [{ "row": "1", "column": "Debit", "value": "1,200.00" }].');
      else
        ex.cells.forEach((c: unknown, i: number) => {
          const text = (v: unknown) => (typeof v === 'string' || typeof v === 'number' ? String(v).trim() : '');
          if (!isObj(c) || !text(c.row) || !text(c.column) || (typeof c.value !== 'string' && typeof c.value !== 'number'))
            errors.push(`"expect.cells" #${i + 1} needs "row" (a number, or words in the row), "column" (its header or number) and "value" (what the cell shows; "" for empty), plus "table" when the page has several.`);
          else expect.cells.push({ table: text(c.table) || null, row: text(c.row), column: text(c.column), value: String(c.value) });
        });
    }
  }
  const e = expect;
  // A test with steps has no AI: nothing loads a skill or writes a reply.
  if (steps.length && (e.skill || e.reply.length || e.notReply.length))
    errors.push('"skill", "reply" and "notReply" check what the AI does and says, but a test with "steps" doesn\'t use the AI. Check "cells", "requests", "approvals" or "url" instead.');
  if (!e.skill && !e.tools.length && !e.notTools.length && !e.approvals.length && !e.requests.length && !e.notRequests.length && !e.reply.length && !e.notReply.length && !e.url && !e.cells.length)
    warnings.push(
      steps.length
        ? '"expect" checks nothing yet, so this test only checks that every step runs. Add "cells", "requests", "approvals" or "url".'
        : '"expect" checks nothing yet, so this test only shows what Bearo did. Add "skill", "tools", "approvals", "requests", "reply", "url" or "cells".',
    );

  let maxSteps = 20;
  if (raw.maxSteps !== undefined) {
    const n = Number(raw.maxSteps);
    if (!Number.isInteger(n) || n < 1 || n > 40) errors.push('"maxSteps" must be a whole number from 1 to 40.');
    else maxSteps = n;
  }

  return errors.length
    ? { test: null, errors, warnings }
    : { test: { name, description, request, steps, start, pages, tools, realTools, secrets, storage, logins, approvals, expect, maxSteps }, errors, warnings };
}
