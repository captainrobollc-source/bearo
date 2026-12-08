import { fork, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { paths } from '../core/config.js';
import { logger } from '../core/log.js';
import { truncate } from '../core/util.js';
import { redact } from '../core/vault.js';

const log = logger('plugins');

/**
 * Plugin code runs in its own Node process with the permission model on:
 * it can read only its own folder (and this runner), and can't write files, start programs, use worker threads
 * or native addons. It gets no environment variables, so no API keys. It asks Clara for its own declared
 * secrets and storage over the IPC channel. (Node 24 can't restrict the network, so the manifest's "network"
 * list is shown to the user but not enforced.)
 */
const RUNNER = String.raw`// Written by Clara: runs one plugin's tools in a sandboxed process. Changes are overwritten.
import { pathToFileURL } from 'node:url';

let mod = null;
let loadError = null;

const waiting = new Map();
const aborts = new Map();
let seq = 0;
const send = (m) => { try { process.send(m); } catch { /* parent gone */ } };
const ask = (type, payload) => new Promise((resolve, reject) => {
  const id = ++seq;
  waiting.set(id, { resolve, reject });
  send({ kind: 'req', id, type, ...payload });
});
const text = (v) => (typeof v === 'string' ? v : v instanceof Error ? (v.stack || v.message) : (() => { try { return JSON.stringify(v); } catch { return String(v); } })());
for (const level of ['log', 'info', 'warn', 'error', 'debug']) {
  console[level] = (...a) => send({ kind: 'log', level, text: a.map(text).join(' ').slice(0, 4000) });
}

function context(callId, ctx) {
  const ac = new AbortController();
  aborts.set(callId, ac);
  return {
    profile: ctx.profile,
    signal: ac.signal,
    secret: (key) => ask('secret', { key: String(key) }),
    progress: (t) => send({ kind: 'progress', callId, text: String(t).slice(0, 200) }),
    log: (...a) => send({ kind: 'log', level: 'info', text: a.map(text).join(' ').slice(0, 4000) }),
    storage: {
      get: (key) => ask('storage.get', { key: String(key) }),
      set: (key, value) => ask('storage.set', { key: String(key), value }),
      delete: (key) => ask('storage.delete', { key: String(key) }),
    },
  };
}

function normalize(r) {
  if (r === undefined || r === null) return { text: 'Done.' };
  if (typeof r === 'string') return { text: r };
  if (typeof r === 'object' && typeof r.text === 'string') return { text: r.text, summary: typeof r.summary === 'string' ? r.summary : undefined, data: r.data };
  return { text: text(r) };
}

process.on('message', async (m) => {
  if (m.kind === 'res') {
    const w = waiting.get(m.id);
    if (!w) return;
    waiting.delete(m.id);
    if (m.error) w.reject(new Error(m.error));
    else w.resolve(m.value);
    return;
  }
  if (m.kind === 'abort') {
    aborts.get(m.callId)?.abort();
    return;
  }
  if (m.kind === 'call') {
    try {
      if (loadError) throw loadError;
      const f = mod[m.fn];
      if (typeof f !== 'function') throw new Error('The plugin\'s main file has no exported function "' + m.fn + '".');
      const r = await f(m.args ?? {}, context(m.callId, m.ctx ?? {}));
      send({ kind: 'result', callId: m.callId, ok: true, result: normalize(r) });
    } catch (e) {
      send({ kind: 'result', callId: m.callId, ok: false, error: e instanceof Error ? e.message : String(e), stack: e instanceof Error ? String(e.stack || '').slice(0, 2000) : null });
    } finally {
      aborts.delete(m.callId);
    }
  }
});

// In a Clara test, fetch() is answered from the test's "pages", and every other way to reach the network is blocked
// before the plugin's code loads.
if (process.argv[3] === '--clara-test') {
  const { createRequire, syncBuiltinESMExports } = await import('node:module');
  const load = createRequire(import.meta.url);
  const blocked = (what) => function () {
    throw new Error('Blocked in a Clara test: ' + what + '. In tests a plugin reaches the web only through fetch(), and the test\'s "pages" answer it.');
  };
  const swap = (obj, keys, what) => {
    for (const k of keys) {
      try {
        if (obj && typeof obj[k] === 'function') obj[k] = blocked(what);
      } catch { /* read-only */ }
    }
  };
  const names = (o) => (o ? Object.getOwnPropertyNames(o) : []);
  const net = load('node:net');
  swap(net.Socket.prototype, ['connect'], 'network connections');
  swap(net, ['connect', 'createConnection'], 'network connections');
  swap(net.Server.prototype, ['listen'], 'listening for connections');
  swap(load('node:tls'), ['connect'], 'network connections');
  const dgram = load('node:dgram');
  swap(dgram.Socket.prototype, ['bind', 'send', 'connect'], 'UDP');
  swap(dgram, ['createSocket'], 'UDP');
  for (const name of ['node:http', 'node:https']) swap(load(name), ['request', 'get'], 'http and https requests');
  swap(load('node:http2'), ['connect'], 'HTTP/2 connections');
  const dns = load('node:dns');
  for (const o of [dns, dns.promises, dns.Resolver && dns.Resolver.prototype, dns.promises.Resolver && dns.promises.Resolver.prototype])
    swap(o, names(o).filter((k) => /^(lookup|resolve|reverse)/.test(k)), 'DNS lookups');
  syncBuiltinESMExports();
  globalThis.WebSocket = function WebSocket() { throw new Error('Blocked in a Clara test: WebSockets.'); };
  const RealRequest = globalThis.Request;
  const RealResponse = globalThis.Response;
  globalThis.fetch = async function fetch(input, init) {
    const req = new RealRequest(input, init);
    if (req.signal && req.signal.aborted) throw req.signal.reason || new Error('The request was aborted.');
    const headers = {};
    req.headers.forEach((v, k) => { headers[k] = v; });
    const body = req.body ? Buffer.from(await req.arrayBuffer()).toString('base64') : null;
    const res = await ask('fetch', { method: req.method, url: req.url, headers, body });
    const empty = [204, 205, 304].includes(res.status);
    return new RealResponse(empty ? null : Buffer.from(res.body || '', 'base64'), { status: res.status, headers: { 'content-type': res.contentType || 'application/octet-stream' } });
  };
}

try {
  const m = await import(pathToFileURL(process.argv[2]).href);
  mod = m.default && typeof m.default === 'object' ? { ...m.default, ...m } : { ...m };
} catch (e) {
  loadError = e;
}

send({ kind: 'ready', exports: mod ? Object.keys(mod).filter((k) => typeof mod[k] === 'function') : [], loadError: loadError ? (loadError.stack || String(loadError)).slice(0, 2000) : null });
`;

const runnerDir = () => path.join(paths.data, 'plugin-host');
const runnerPath = () => path.join(runnerDir(), 'runner.mjs');

function ensureRunner() {
  fs.mkdirSync(runnerDir(), { recursive: true });
  const p = runnerPath();
  if (!fs.existsSync(p) || fs.readFileSync(p, 'utf8') !== RUNNER) fs.writeFileSync(p, RUNNER, 'utf8');
}

/** Requests the plugin makes of Clara while it runs. */
export interface HostServices {
  secret(key: string): Promise<string | null>;
  storageGet(key: string): unknown;
  storageSet(key: string, value: unknown): void;
  storageDelete(key: string): void;
  /** Test mode only: answers the plugin's fetch() calls. */
  fetch?(req: { method: string; url: string; headers: Record<string, string>; body: Buffer | null }): Promise<{ status: number; contentType: string | null; body: string }>;
  /** Also hands over what the plugin logs (it's always written to Clara's log too). */
  onLog?(level: string, text: string): void;
}

export interface CallResult {
  text: string;
  summary?: string;
  data?: unknown;
}

export class PluginError extends Error {}

interface Pending {
  resolve(r: CallResult): void;
  reject(e: Error): void;
  onProgress?: (t: string) => void;
}

const IDLE_MS = 10 * 60_000;

/** One plugin's sandboxed process: started on first use, stopped after 10 idle minutes or when the plugin is turned off. */
export class PluginProcess {
  private child: ChildProcess | null = null;
  private ready: Promise<string[]> | null = null;
  private calls = new Map<string, Pending>();
  private seq = 0;
  private idle: NodeJS.Timeout | null = null;

  constructor(
    readonly name: string,
    private readonly folder: string,
    private readonly main: string,
    private readonly services: HostServices,
    /** Called before each start: false refuses to start (e.g. the files changed since the plugin was turned on). */
    private readonly verify: () => boolean,
    /** A test run: fetch() goes to services.fetch and the rest of the network is blocked. */
    private readonly opts: { test?: boolean } = {},
  ) {}

  private start(): Promise<string[]> {
    if (this.ready) return this.ready;
    if (!this.verify()) return Promise.reject(new PluginError(`The ${this.name} plugin's files changed since it was turned on. Review it in Plugins and turn it on again.`));
    ensureRunner();
    const allow = (p: string) => `--allow-fs-read=${path.resolve(p).replace(/\\/g, '/').replace(/\/?$/, '/')}`;
    const env: Record<string, string> = {};
    for (const k of ['SYSTEMROOT', 'SystemRoot', 'TZ']) if (process.env[k]) env[k] = process.env[k]!;
    const child = fork(runnerPath(), [path.join(this.folder, this.main), ...(this.opts.test ? ['--clara-test'] : [])], {
      cwd: this.folder,
      execArgv: ['--permission', allow(runnerDir()), allow(this.folder), '--max-old-space-size=256'],
      env,
      stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
      windowsHide: true,
    });
    this.child = child;
    const out = (level: 'info' | 'warn') => (d: Buffer) => {
      const t = redact(d.toString('utf8')).trim();
      if (!t) return;
      log[level](`[${this.name}] ${truncate(t, 1000)}`);
      this.services.onLog?.(level === 'warn' ? 'error' : 'log', t);
    };
    child.stdout?.on('data', out('info'));
    child.stderr?.on('data', out('warn'));

    this.ready = new Promise<string[]>((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(new PluginError(`The ${this.name} plugin took more than 20 seconds to load.`));
        this.stop();
      }, 20_000);
      child.on('message', (m: Record<string, unknown>) => {
        if (m.kind === 'ready') {
          clearTimeout(timer);
          if (m.loadError) {
            log.warn(`[${this.name}] failed to load: ${redact(String(m.loadError))}`);
            reject(new PluginError(`The ${this.name} plugin failed to load: ${String(m.loadError).split('\n')[0]}`));
            this.stop();
          } else resolve((m.exports as string[]) ?? []);
          return;
        }
        void this.onMessage(m);
      });
      child.on('exit', (code, signal) => {
        clearTimeout(timer);
        if (this.child === child) {
          this.child = null;
          this.ready = null;
        }
        const why = new PluginError(`The ${this.name} plugin stopped${code !== null ? ` (exit code ${code})` : signal ? ` (${signal})` : ''}.`);
        reject(why);
        for (const [id, p] of this.calls) {
          p.reject(why);
          this.calls.delete(id);
        }
      });
      child.on('error', (e) => log.warn(`[${this.name}] process error`, e));
    });
    this.ready.catch(() => undefined);
    return this.ready;
  }

  private async onMessage(m: Record<string, unknown>) {
    const child = this.child;
    if (m.kind === 'result') {
      const p = this.calls.get(String(m.callId));
      if (!p) return;
      this.calls.delete(String(m.callId));
      if (m.ok) p.resolve(m.result as CallResult);
      else {
        if (m.stack) {
          log.warn(`[${this.name}] ${redact(String(m.stack))}`);
          this.services.onLog?.('error', redact(String(m.stack)));
        }
        p.reject(new PluginError(String(m.error ?? 'The plugin failed.')));
      }
      this.armIdle();
      return;
    }
    if (m.kind === 'progress') {
      this.calls.get(String(m.callId))?.onProgress?.(redact(String(m.text ?? '')));
      return;
    }
    if (m.kind === 'log') {
      const t = redact(String(m.text ?? ''));
      if (m.level === 'error' || m.level === 'warn') log.warn(`[${this.name}] ${truncate(t, 1000)}`);
      else log.info(`[${this.name}] ${truncate(t, 1000)}`);
      this.services.onLog?.(String(m.level ?? 'log'), t);
      return;
    }
    if (m.kind === 'req') {
      const reply = (value: unknown, error?: string) => {
        try {
          child?.send({ kind: 'res', id: m.id, value: value ?? null, error });
        } catch {
          /* process gone */
        }
      };
      try {
        const key = String(m.key ?? '');
        if (m.type === 'secret') reply(await this.services.secret(key));
        else if (m.type === 'storage.get') reply(this.services.storageGet(key));
        else if (m.type === 'storage.set') reply(this.services.storageSet(key, m.value));
        else if (m.type === 'storage.delete') reply(this.services.storageDelete(key));
        else if (m.type === 'fetch' && this.services.fetch) {
          const headers: Record<string, string> = {};
          if (m.headers && typeof m.headers === 'object') for (const [k, v] of Object.entries(m.headers)) headers[k.toLowerCase()] = String(v);
          reply(await this.services.fetch({ method: String(m.method ?? 'GET').toUpperCase(), url: String(m.url ?? ''), headers, body: typeof m.body === 'string' ? Buffer.from(m.body, 'base64') : null }));
        } else reply(null, `Unknown request "${String(m.type)}".`);
      } catch (e) {
        reply(null, e instanceof Error ? e.message : String(e));
      }
    }
  }

  private armIdle() {
    if (this.idle) clearTimeout(this.idle);
    this.idle = setTimeout(() => {
      if (!this.calls.size) this.stop();
    }, IDLE_MS);
    this.idle.unref();
  }

  /** Run one exported function. Rejects with PluginError on plugin failures and timeouts. */
  async call(fn: string, args: unknown, opts: { profile: { id: string; name: string }; timeoutMs: number; signal?: AbortSignal; onProgress?: (t: string) => void }): Promise<CallResult> {
    const exportsList = await this.start();
    if (!exportsList.includes(fn)) throw new PluginError(`The ${this.name} plugin's main file doesn't export a function named "${fn}".`);
    const child = this.child;
    if (!child) throw new PluginError(`The ${this.name} plugin isn't running.`);
    const callId = `c${++this.seq}`;
    return new Promise<CallResult>((resolve, reject) => {
      const done = () => {
        clearTimeout(timer);
        opts.signal?.removeEventListener('abort', onAbort);
      };
      const timer = setTimeout(() => {
        this.calls.delete(callId);
        done();
        reject(new PluginError(`The ${this.name} plugin didn't answer within ${Math.round(opts.timeoutMs / 1000)} seconds.`));
        this.stop(); // a stuck call may be in an endless loop
      }, opts.timeoutMs);
      const onAbort = () => {
        try {
          child.send({ kind: 'abort', callId });
        } catch {
          /* gone */
        }
      };
      opts.signal?.addEventListener('abort', onAbort, { once: true });
      this.calls.set(callId, {
        resolve: (r) => {
          done();
          resolve(r);
        },
        reject: (e) => {
          done();
          reject(e);
        },
        onProgress: opts.onProgress,
      });
      try {
        child.send({ kind: 'call', callId, fn, args, ctx: { profile: opts.profile } });
      } catch (e) {
        this.calls.delete(callId);
        done();
        reject(new PluginError(`Couldn't reach the ${this.name} plugin: ${e instanceof Error ? e.message : String(e)}`));
      }
    });
  }

  /** The functions the main file exports (starts the process). */
  async exports(): Promise<string[]> {
    return this.start();
  }

  /** Stop it, and wait until the process has really exited (at most 5 s): until then Windows won't move its folder. */
  async stopped(): Promise<void> {
    const c = this.child;
    this.stop();
    if (!c || c.exitCode !== null || c.signalCode !== null) return;
    await new Promise<void>((resolve) => {
      const t = setTimeout(resolve, 5000);
      c.once('exit', () => {
        clearTimeout(t);
        resolve();
      });
    });
  }

  stop() {
    if (this.idle) clearTimeout(this.idle);
    this.idle = null;
    const c = this.child;
    this.child = null;
    this.ready = null;
    if (c && c.exitCode === null) c.kill();
  }
}
