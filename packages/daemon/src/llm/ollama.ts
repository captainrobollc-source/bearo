import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { OllamaModel, OllamaPull, OllamaStatus } from '@dot/shared';
import { env } from '../core/config.js';
import { logger } from '../core/log.js';
import { errMsg, sleep, uid } from '../core/util.js';
import { LlmHttpError, type ChatParams, type ChatResult, type LlmMessage, type Part, type ToolCall } from './types.js';

/**
 * Ollama: find it on this computer, start it, list and download its models, and chat through its own API.
 *
 * Chats go to /api/chat rather than the OpenAI-compatible /v1: only the native API takes a context size, and Ollama's
 * default (4096 tokens on an 8 GB graphics card) is far smaller than Bearo's instructions and tools, which it would cut
 * without saying so. Any other local server keeps using /v1 as before.
 */

const log = logger('ollama');

export const OLLAMA_DEFAULT_URL = 'http://127.0.0.1:11434';

const err = (status: number, message: string) => Object.assign(new Error(message), { status });

/** "localhost:11434", "http://0.0.0.0:11434/", "http://localhost:11434/v1" → "http://127.0.0.1:11434". */
export function serverRoot(u: string): string {
  let s = u.trim().replace(/\/+$/, '');
  if (!/^https?:\/\//i.test(s)) s = `http://${s}`;
  try {
    const url = new URL(s);
    // Ollama listens on IPv4 by default, and "localhost" can resolve to ::1 first.
    if (url.hostname === 'localhost' || url.hostname === '0.0.0.0' || url.hostname === '[::]') url.hostname = '127.0.0.1';
    s = url.toString().replace(/\/+$/, '');
  } catch {
    /* left as typed; the request will say what's wrong */
  }
  return s.replace(/\/v1$/, '');
}

/** Where Ollama listens when Bearo isn't pointed at it: OLLAMA_HOST (as Ollama reads it) or its default. */
function defaultRoot(): string {
  const h = process.env.OLLAMA_HOST?.trim();
  if (!h) return OLLAMA_DEFAULT_URL;
  const r = serverRoot(h);
  return /:\d+$/.test(r) ? r : `${r}:11434`;
}

const isLocalHost = (root: string) => {
  try {
    return ['127.0.0.1', 'localhost', '[::1]', '::1'].includes(new URL(root).hostname);
  } catch {
    return false;
  }
};

// ─── is it Ollama, and is it up ─────────────────────────────────────────────

const probes = new Map<string, { at: number; version: string | null }>();

/** Ollama's version at `root`, or null when nothing answers there or it isn't Ollama. Cached briefly. */
async function versionAt(root: string, fresh = false): Promise<string | null> {
  const hit = probes.get(root);
  if (!fresh && hit && Date.now() - hit.at < (hit.version ? 5 * 60_000 : 15_000)) return hit.version;
  let version: string | null = null;
  try {
    const r = await fetch(`${root}/api/version`, { signal: AbortSignal.timeout(2500) });
    if (r.ok) {
      const v = ((await r.json()) as { version?: unknown }).version;
      version = typeof v === 'string' && v ? v : null;
    }
  } catch {
    /* not running, or not Ollama */
  }
  probes.set(root, { at: Date.now(), version });
  return version;
}

/** Is the server at this base URL (with or without /v1) Ollama? */
export async function isOllama(baseUrl: string, fresh = false): Promise<boolean> {
  return !!baseUrl && !!(await versionAt(serverRoot(baseUrl), fresh));
}

/** Known to be Ollama from an earlier check (no request). */
export function knownOllama(baseUrl: string): boolean {
  return !!baseUrl && !!probes.get(serverRoot(baseUrl))?.version;
}

// ─── installed? ─────────────────────────────────────────────────────────────

const whichCache = new Map<string, { at: number; path: string | null }>();

/**
 * A program on the PATH. Looking blocks for up to 3 s, so a miss is remembered for 5 minutes (the status is asked for
 * every second while a model downloads).
 */
function which(cmd: string): string | null {
  const hit = whichCache.get(cmd);
  if (hit && Date.now() - hit.at < (hit.path ? 30_000 : 5 * 60_000)) return hit.path;
  const found = whereIs(cmd);
  whichCache.set(cmd, { at: Date.now(), path: found });
  return found;
}

function whereIs(cmd: string): string | null {
  const r = spawnSync(process.platform === 'win32' ? 'where' : 'which', [cmd], { encoding: 'utf8', windowsHide: true, timeout: 3000 });
  return r.status === 0 ? (r.stdout.split(/\r?\n/)[0]?.trim() ?? '') || null : null;
}

let installCache: { at: number; app: string | null; cli: string | null } | null = null;

/** The Ollama app (tray app on Windows, Ollama.app on a Mac) and its command-line program, where found. */
function findInstall(): { app: string | null; cli: string | null } {
  if (installCache && Date.now() - installCache.at < 30_000) return installCache;
  const found = (p: string) => (fs.existsSync(p) ? p : null);
  let app: string | null = null;
  let cli: string | null = null;
  if (process.platform === 'win32') {
    const dir = path.join(process.env.LOCALAPPDATA ?? path.join(os.homedir(), 'AppData', 'Local'), 'Programs', 'Ollama');
    app = found(path.join(dir, 'ollama app.exe'));
    cli = found(path.join(dir, 'ollama.exe')) ?? which('ollama');
  } else if (process.platform === 'darwin') {
    app = ['/Applications/Ollama.app', path.join(os.homedir(), 'Applications', 'Ollama.app')].find((p) => fs.existsSync(p)) ?? null;
    cli = which('ollama') ?? (app ? found(path.join(app, 'Contents', 'Resources', 'ollama')) : null);
  } else {
    cli = which('ollama');
  }
  installCache = { at: Date.now(), app, cli };
  return installCache;
}

// ─── models ─────────────────────────────────────────────────────────────────

interface Info {
  capabilities: string[];
  /** The most context the model takes. */
  contextLength: number | null;
}
const infos = new Map<string, { at: number; info: Info }>();
/** Bumped when the model list changes (a download finished), so cached lists elsewhere are refetched. */
export let ollamaListVersion = 0;

/** "llama3.1" and "llama3.1:latest" are the same model to Ollama. */
const tagged = (name: string) => (name.includes(':') ? name : `${name}:latest`);
const infoKey = (root: string, model: string) => `${root}|${tagged(model)}`;

/** A model's capabilities and context size, from /api/show (cached). */
async function modelInfo(root: string, model: string): Promise<Info | null> {
  const hit = infos.get(infoKey(root, model));
  if (hit && Date.now() - hit.at < 10 * 60_000) return hit.info;
  const r = await fetch(`${root}/api/show`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model }),
    signal: AbortSignal.timeout(10_000),
  });
  if (!r.ok) return null;
  const j = (await r.json()) as { capabilities?: string[]; model_info?: Record<string, unknown> };
  const ctx = Object.entries(j.model_info ?? {}).find(([k]) => k.endsWith('.context_length'))?.[1];
  const info: Info = { capabilities: j.capabilities ?? [], contextLength: typeof ctx === 'number' && ctx > 0 ? ctx : null };
  infos.set(infoKey(root, model), { at: Date.now(), info });
  return info;
}

/** Does the model have this capability ("vision", "tools", "thinking")? From what's cached; no request. */
export function ollamaCan(baseUrl: string, model: string, capability: string): boolean {
  return !!baseUrl && !!infos.get(infoKey(serverRoot(baseUrl), model))?.info.capabilities.includes(capability);
}

/** Look up the server and its models ahead of time, so ollamaCan() and ollamaDefault() know the answers when asked. */
export async function warmOllama(baseUrl: string, models: () => string[]): Promise<void> {
  if (!baseUrl || !(await isOllama(baseUrl, true))) return;
  const root = serverRoot(baseUrl);
  await Promise.all([ollamaModels(root).catch(() => null), recommended(root)]);
  await Promise.all([...new Set(models().filter(Boolean))].map((m) => modelInfo(root, m).catch(() => null)));
}

interface Tag {
  name?: string;
  model?: string;
  size?: number;
  remote_host?: string;
  details?: { parameter_size?: string; context_length?: number };
  capabilities?: string[];
}

const lastLists = new Map<string, OllamaModel[]>();

/** The model to use when none is named (LOCAL_LLM_MODEL unset): the suggested one, from the last list. No request. */
export function ollamaDefault(baseUrl: string): string | null {
  return baseUrl ? suggestModel(lastLists.get(serverRoot(baseUrl)) ?? []) : null;
}

/** Everything Ollama has, newest first (its own order). */
export async function ollamaModels(root: string): Promise<OllamaModel[]> {
  const r = await fetch(`${root}/api/tags`, { signal: AbortSignal.timeout(10_000) });
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  const tags = ((await r.json()) as { models?: Tag[] }).models ?? [];
  const list = await Promise.all(
    tags.map(async (t): Promise<OllamaModel> => {
      const name = t.name ?? t.model ?? '';
      let caps = t.capabilities;
      if (caps) {
        // Newer Ollama lists capabilities here; keep them for ollamaCan() and the chat request.
        const contextLength = t.details?.context_length ?? infos.get(infoKey(root, name))?.info.contextLength ?? null;
        infos.set(infoKey(root, name), { at: Date.now(), info: { capabilities: caps, contextLength } });
      } else {
        // Older Ollama: ask about each model.
        caps = (await modelInfo(root, name).catch(() => null))?.capabilities ?? [];
      }
      return {
        name,
        size: t.size ?? 0,
        params: t.details?.parameter_size || null,
        tools: caps.includes('tools'),
        vision: caps.includes('vision'),
        thinking: caps.includes('thinking'),
        embeddingOnly: caps.includes('embedding') && !caps.includes('completion'),
        cloud: !!t.remote_host || /[:-]cloud$/.test(name),
        fits: t.remote_host || /[:-]cloud$/.test(name) ? null : fitsGpu(t.size ?? 0),
      };
    }),
  );
  lastLists.set(root, list);
  return list;
}

// ─── will it fit on the graphics card? ──────────────────────────────────────

let gpuCache: { bytes: number | null } | null = null;

/**
 * The graphics card's memory (the biggest card's), or null when it can't be told: NVIDIA cards through nvidia-smi;
 * on a Mac with Apple silicon, the share of memory the graphics side may use (about two thirds).
 */
export function gpuMemory(): number | null {
  if (gpuCache) return gpuCache.bytes;
  let bytes: number | null = null;
  if (process.platform === 'darwin' && process.arch === 'arm64') bytes = Math.round(os.totalmem() * 0.66);
  else {
    const r = spawnSync('nvidia-smi', ['--query-gpu=memory.total', '--format=csv,noheader,nounits'], { encoding: 'utf8', windowsHide: true, timeout: 5000 });
    const mib = r.status === 0 ? Math.max(0, ...r.stdout.split(/\r?\n/).map((l) => Number(l.trim())).filter((n) => n > 0)) : 0;
    if (mib > 0) bytes = mib * 1024 * 1024;
  }
  gpuCache = { bytes };
  return bytes;
}

/**
 * Whether a model of this download size runs entirely on the graphics card with the context Bearo needs (16-32K),
 * leaving room for what else is on screen. Measured on an 8 GB card: qwen3.5:4b (3.3 GB) fits with 32K; qwen3.5:9b
 * (6.6 GB) doesn't, even with 16K. Null when the card's memory isn't known.
 */
export function fitsGpu(size: number, vram = gpuMemory()): boolean | null {
  return vram ? size + 0.9e9 <= vram * 0.75 : null;
}

let recCache: { at: number; names: Set<string> } | null = null;

/** Models Ollama itself recommends (an experimental endpoint: an empty set when it isn't there). */
async function recommended(root: string): Promise<Set<string>> {
  if (recCache && Date.now() - recCache.at < 60 * 60_000) return recCache.names;
  const names = new Set<string>();
  try {
    const r = await fetch(`${root}/api/experimental/model-recommendations`, { signal: AbortSignal.timeout(3000) });
    if (r.ok) for (const x of ((await r.json()) as { recommendations?: Array<{ model?: string }> }).recommendations ?? []) if (x.model) names.add(tagged(x.model));
  } catch {
    /* not offered by this Ollama */
  }
  recCache = { at: Date.now(), names };
  return names;
}

/**
 * The model to start with. It must use tools (Bearo's agent needs them) and run on this computer; then one that fits on
 * the graphics card, since one that doesn't runs several times slower; among those, one Ollama recommends, else the
 * biggest. With the card's memory unknown, the biggest up to 10 GB.
 */
export function suggestModel(models: OllamaModel[], recs: Set<string> = recCache?.names ?? new Set()): string | null {
  const usable = models.filter((m) => m.tools && !m.embeddingOnly);
  const here = usable.filter((m) => !m.cloud);
  const bySize = (a: OllamaModel, b: OllamaModel) => b.size - a.size;
  const fitting = here.filter((m) => m.fits ?? m.size <= 10e9).sort(bySize);
  // Never one that runs on ollama.com: with only those, there is no default and the user picks.
  const pick = fitting.find((m) => recs.has(tagged(m.name))) ?? fitting[0] ?? [...here].sort((a, b) => a.size - b.size)[0];
  return pick?.name ?? null;
}

const fitWarned = new Set<string>();

/** After a reply: is the model running partly on the processor? Logged once per model and context size. */
async function checkFit(root: string, model: string): Promise<void> {
  const m = (await runningModels(root).catch(() => [])).find((x) => tagged(x.name) === tagged(model));
  if (!m || m.gpuShare >= 0.97) return;
  const k = `${model}|${m.contextLength}`;
  if (fitWarned.has(k)) return;
  fitWarned.add(k);
  log.warn(`${model} doesn't fit on the graphics card with a ${m.contextLength}-token context: ${Math.round(m.gpuShare * 100)}% runs there, the rest on the processor, which is several times slower`);
}

/** The models Ollama has loaded now, with how much of each is on the graphics card. */
export async function runningModels(root: string): Promise<Array<{ name: string; contextLength: number; gpuShare: number; size: number }>> {
  const r = await fetch(`${root}/api/ps`, { signal: AbortSignal.timeout(3000) });
  if (!r.ok) return [];
  const list = ((await r.json()) as { models?: Array<{ name?: string; size?: number; size_vram?: number; context_length?: number }> }).models ?? [];
  return list.map((m) => ({ name: m.name ?? '', contextLength: m.context_length ?? 0, size: m.size ?? 0, gpuShare: m.size ? (m.size_vram ?? 0) / m.size : 1 }));
}

// ─── status, start, download ────────────────────────────────────────────────

let pull: OllamaPull | null = null;

/** The Ollama Bearo uses (when its local server is Ollama), else the one on this computer. */
async function activeRoot(): Promise<{ root: string; version: string | null; configured: string | null }> {
  const configured = env.localBaseUrl ? serverRoot(env.localBaseUrl) : null;
  const configuredVersion = configured ? await versionAt(configured, true) : null;
  if (configured && configuredVersion) return { root: configured, version: configuredVersion, configured };
  const root = defaultRoot();
  return { root, version: root === configured ? null : await versionAt(root, true), configured };
}

export async function ollamaStatus(): Promise<OllamaStatus> {
  const { root, version, configured } = await activeRoot();
  const local = isLocalHost(root);
  const inst = local ? findInstall() : { app: null, cli: null };
  let models: OllamaModel[] = [];
  let loaded: OllamaStatus['loaded'] = [];
  let recs = new Set<string>();
  let error: string | null = null;
  if (version) {
    try {
      [models, loaded, recs] = await Promise.all([ollamaModels(root), runningModels(root).catch(() => []), recommended(root)]);
    } catch (e) {
      error = `Couldn’t list Ollama’s models: ${errMsg(e)}`;
    }
  }
  const connected = !!configured && configured === root;
  return {
    url: root,
    local,
    installed: !!(inst.app || inst.cli) || !!version,
    running: !!version,
    version,
    connected,
    otherServer: !!configured && !connected,
    model: connected ? process.env.LOCAL_LLM_MODEL || suggestModel(models, recs) : null,
    suggested: suggestModel(models, recs),
    vram: local ? gpuMemory() : null,
    loaded: loaded.map((m) => ({ name: m.name, contextLength: m.contextLength, gpuShare: Math.round(m.gpuShare * 100) / 100 })),
    models,
    pull,
    error,
  };
}

/** Open Ollama on this computer (its own app when there is one) and wait until it answers. */
export async function startOllama(): Promise<OllamaStatus> {
  const root = defaultRoot();
  if (await versionAt(root, true)) return ollamaStatus();
  if (!isLocalHost(root)) throw err(400, `Ollama is set to run at ${root}, which isn’t this computer. Start it there.`);
  installCache = null;
  const { app, cli } = findInstall();
  if (!app && !cli) throw err(404, 'Ollama isn’t installed on this computer. Download it from ollama.com first.');
  const opts = { detached: true, stdio: 'ignore' as const, windowsHide: true };
  const child =
    process.platform === 'darwin' && app ? spawn('open', ['-a', app], opts) : app ? spawn(app, [], { ...opts, windowsHide: false }) : spawn(cli!, ['serve'], opts);
  child.on('error', (e) => log.warn('could not start Ollama', errMsg(e)));
  child.unref();
  log.info(`starting Ollama (${app ?? `${cli} serve`})`);
  for (let i = 0; i < 60; i++) {
    await sleep(500);
    if (await versionAt(root, true)) return ollamaStatus();
  }
  throw err(504, 'Ollama didn’t start within 30 seconds. Try opening it yourself.');
}

/** Ollama's NDJSON stream, one parsed line at a time. */
async function* ndjson<T>(res: Response, signal?: AbortSignal): AsyncGenerator<T> {
  if (!res.body) return;
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buf = '';
  try {
    while (true) {
      if (signal?.aborted) throw new Error('Aborted');
      const { value, done } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
      let idx: number;
      while ((idx = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, idx).trim();
        buf = buf.slice(idx + 1);
        if (!line) continue;
        try {
          yield JSON.parse(line) as T;
        } catch {
          /* a broken line: skip it */
        }
      }
    }
    if (buf.trim()) {
      try {
        yield JSON.parse(buf) as T;
      } catch {
        /* ignore */
      }
    }
  } finally {
    reader.releaseLock();
  }
}

const MODEL_NAME = /^[\w][\w.\-/:]{0,199}$/;

/** Download a model in the background. Progress is in ollamaStatus().pull. */
export async function pullOllamaModel(name: string): Promise<OllamaStatus> {
  const model = name.trim();
  if (!MODEL_NAME.test(model)) throw err(400, 'Enter a model name from ollama.com/library, e.g. qwen3.5:9b');
  if (pull && !pull.done) throw err(409, `Already downloading ${pull.model}.`);
  // Taken before the wait below, so a second click can't start a second download.
  const before = pull;
  const p: OllamaPull = { model, status: 'starting', completed: 0, total: 0, done: false, error: null };
  pull = p;
  let root: string;
  try {
    const a = await activeRoot();
    if (!a.version) throw err(409, 'Start Ollama first.');
    root = a.root;
  } catch (e) {
    if (pull === p) pull = before;
    throw e;
  }
  void (async () => {
    const layers = new Map<string, { total: number; completed: number }>();
    try {
      const res = await fetch(`${root}/api/pull`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ model, stream: true }) });
      if (!res.ok) throw new Error(ollamaError(await res.text()));
      for await (const line of ndjson<{ status?: string; digest?: string; total?: number; completed?: number; error?: string }>(res)) {
        if (line.error) throw new Error(line.error);
        if (line.digest && line.total) layers.set(line.digest, { total: line.total, completed: line.completed ?? 0 });
        p.total = [...layers.values()].reduce((n, l) => n + l.total, 0);
        p.completed = [...layers.values()].reduce((n, l) => n + l.completed, 0);
        if (line.status) p.status = line.digest ? 'downloading' : line.status;
      }
      if (p.status !== 'success') throw new Error('the download stopped before it finished');
      log.info(`downloaded ${model}`);
    } catch (e) {
      p.error = errMsg(e).slice(0, 300);
      log.warn(`download of ${model} failed`, p.error);
    } finally {
      p.done = true;
      ollamaListVersion++;
    }
  })();
  return ollamaStatus();
}

/** {"error":"model 'x' not found"} → "model 'x' not found". */
function ollamaError(body: string): string {
  try {
    const e = (JSON.parse(body) as { error?: unknown }).error;
    if (typeof e === 'string' && e) return e;
  } catch {
    /* not json */
  }
  return body.slice(0, 300) || 'no details';
}

// ─── chat ───────────────────────────────────────────────────────────────────

interface OMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string;
  images?: string[];
  tool_calls?: Array<{ id?: string; function: { name: string; arguments: Record<string, unknown> } }>;
  tool_name?: string;
  tool_call_id?: string;
}

const textOf = (c: Part[]) => c.filter((p) => p.type === 'text').map((p) => (p as { text: string }).text).join('\n');
const imagesOf = (c: Part[]) => c.filter((p) => p.type === 'image').map((p) => (p as { data: string }).data);

export function toOllamaMessages(system: string, messages: LlmMessage[]): OMessage[] {
  const out: OMessage[] = [{ role: 'system', content: system }];
  let pending: string[] = [];
  const flush = () => {
    if (pending.length) {
      out.push({ role: 'user', content: '(Images returned by the tool calls above.)', images: pending });
      pending = [];
    }
  };
  for (const m of messages) {
    if (m.role !== 'tool') flush();
    if (m.role === 'user') {
      if (typeof m.content === 'string') out.push({ role: 'user', content: m.content });
      else {
        const images = imagesOf(m.content);
        out.push({ role: 'user', content: textOf(m.content), ...(images.length ? { images } : {}) });
      }
    } else if (m.role === 'assistant') {
      out.push({
        role: 'assistant',
        content: m.content ?? '',
        ...(m.toolCalls?.length ? { tool_calls: m.toolCalls.map((t) => ({ id: t.id, function: { name: t.name, arguments: t.args ?? {} } })) } : {}),
      });
    } else {
      // Tool messages carry text; their images follow in a user turn after the tool run.
      const text = (typeof m.content === 'string' ? m.content : textOf(m.content)) || (m.isError ? 'Error' : 'OK');
      out.push({ role: 'tool', tool_name: m.name, tool_call_id: m.toolCallId, content: m.isError ? `ERROR: ${text}` : text });
      if (typeof m.content !== 'string') pending.push(...imagesOf(m.content));
    }
  }
  flush();
  return out;
}

/** The context each model was last loaded with. A different size makes Ollama load the model again. */
const contextInUse = new Map<string, number>();
/** Characters per token, learned from what Ollama counted last time (JSON-heavy prompts run about 3.9). */
const charsPerToken = new Map<string, number>();

/**
 * Just enough context for the request: the prompt (measured from Ollama's own counts once there are some), its images
 * and room for the reply, in steps of 4K. Every token of context costs graphics memory, and a model that no longer fits
 * there runs partly on the processor, several times slower (64K instead of 16K made qwen3.5:9b go from 44 to 12 tokens
 * a second on an 8 GB card). A loaded size that's a little bigger than needed is kept, so the model isn't reloaded for
 * every step; one that has to grow gets some room to spare for the steps after.
 */
export function contextFor(key: string, prompt: { chars: number; images: number; reply: number }, modelMax: number | null): number {
  const fixed = Number(process.env.LOCAL_LLM_NUM_CTX);
  if (fixed > 0) return fixed;
  const needed = Math.ceil(prompt.chars / (charsPerToken.get(key) ?? 3.3)) + prompt.images * 800 + prompt.reply;
  const round = (n: number) => Math.max(8192, Math.ceil(n / 4096) * 4096);
  const target = round(needed);
  const prev = contextInUse.get(key);
  let n = prev && prev >= target && prev - target <= 8192 ? prev : prev && prev < target ? round(needed + 4096) : target;
  if (modelMax) n = Math.min(n, modelMax);
  contextInUse.set(key, n);
  return n;
}

/** What Ollama counted for a prompt of this many characters: sharpens the next estimate. */
export function learnTokens(key: string, chars: number, tokens: number): void {
  if (tokens > 500 && chars > 0) charsPerToken.set(key, Math.min(6, Math.max(2.5, chars / tokens)));
}

interface OChunk {
  message?: {
    content?: string;
    tool_calls?: Array<{ id?: string; function?: { name?: string; arguments?: Record<string, unknown> | string } }>;
  };
  done?: boolean;
  done_reason?: string;
  prompt_eval_count?: number;
  eval_count?: number;
  error?: string;
}

/**
 * Chat through Ollama's own API. Returns null when the server isn't Ollama (or doesn't answer as Ollama), so the
 * caller goes through the OpenAI-compatible API as before.
 */
export async function ollamaChat(baseUrl: string, apiKey: string, label: string, p: ChatParams & { model: string }): Promise<ChatResult | null> {
  if (!baseUrl || process.env.LOCAL_LLM_API === 'openai') return null;
  const root = serverRoot(baseUrl);
  if (!(await versionAt(root))) return null;
  const info = await modelInfo(root, p.model).catch(() => null);
  const system = p.systemDynamic ? `${p.system}\n\n${p.systemDynamic}` : p.system;
  const messages = toOllamaMessages(system, p.messages);
  const tools = p.tools?.length
    ? p.tools.map((t) => ({ type: 'function', function: { name: t.name, description: t.description, parameters: t.parameters } }))
    : undefined;
  const predict = p.maxTokens ?? 8192;
  // Thinking models think only at High: at Medium (the default) and below they answer straight away, which on a home
  // graphics card is the difference between seconds and minutes. Other models refuse the parameter.
  const think = info?.capabilities.includes('thinking') ? p.reasoning === 'high' : undefined;
  const chars = messages.reduce((n, m) => n + m.content.length + (m.tool_calls ? JSON.stringify(m.tool_calls).length : 0), 0) + (tools ? JSON.stringify(tools).length : 0);
  const images = messages.reduce((n, m) => n + (m.images?.length ?? 0), 0);
  const key = `${root}|${tagged(p.model)}`;
  const numCtx = contextFor(key, { chars, images, reply: Math.min(predict, think ? 8192 : 2048) }, info?.contextLength ?? null);
  const body: Record<string, unknown> = {
    model: p.model,
    messages,
    stream: true,
    options: { num_ctx: numCtx, num_predict: predict, ...(p.temperature != null ? { temperature: p.temperature } : {}) },
  };
  if (tools) body.tools = tools;
  if (think !== undefined) body.think = think;
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (apiKey && apiKey !== 'local') headers.authorization = `Bearer ${apiKey}`;
  const res = await fetch(`${root}/api/chat`, { method: 'POST', headers, body: JSON.stringify(body), signal: p.signal });
  if (!res.ok) {
    const why = ollamaError(await res.text());
    throw new LlmHttpError(res.status, label, res.status === 404 && /not found/i.test(why) ? `${why} (download it in Settings → Ollama, or run: ollama pull ${p.model})` : why);
  }

  let text = '';
  const toolCalls: ToolCall[] = [];
  let finished: OChunk | null = null;
  for await (const c of ndjson<OChunk>(res, p.signal)) {
    if (c.error) throw new LlmHttpError(500, label, c.error);
    const m = c.message;
    if (m?.content) {
      text += m.content;
      p.onText?.(m.content);
    }
    for (const tc of m?.tool_calls ?? []) {
      const name = tc.function?.name;
      if (!name) continue;
      let args = tc.function?.arguments ?? {};
      if (typeof args === 'string') {
        try {
          args = JSON.parse(args) as Record<string, unknown>;
        } catch {
          args = { _raw: args };
        }
      }
      toolCalls.push({ id: tc.id || uid('call'), name, args });
    }
    if (c.done) finished = c;
  }
  // The connection dropped mid-reply: half a text is not a finished turn.
  if (!finished && !p.signal?.aborted) throw new LlmHttpError(502, label, 'the reply stream ended before the model finished');
  const input = finished?.prompt_eval_count ?? 0;
  const output = finished?.eval_count ?? 0;
  if (!images) learnTokens(key, chars, input);
  void checkFit(root, p.model);
  if (input + output >= numCtx - 16) log.warn(`${p.model}: the request filled its ${numCtx}-token context, so Ollama may have cut the start of it`);
  const reason = finished?.done_reason ?? 'stop';
  return {
    text,
    toolCalls,
    stopReason: toolCalls.length ? 'tool_calls' : reason === 'length' ? 'length' : reason,
    usage: { input, output },
    provider: 'local',
    model: p.model,
  };
}
