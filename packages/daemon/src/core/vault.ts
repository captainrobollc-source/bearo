import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { secretConfigs, paths, type SecretConfig } from './config.js';
import { addLogRedactor, logger } from './log.js';

const run = promisify(execFile);
const log = logger('vault');
// Tests use their own (DOT_KEYCHAIN_SERVICE), so they never touch keys saved on this computer.
const SERVICE = process.env.DOT_KEYCHAIN_SERVICE || 'dot-clone';

/**
 * Secret resolution. References:
 *   env:NAME                   -> process.env.NAME
 *   keychain:service/account   -> OS keychain (macOS Keychain / Windows Credential Manager / libsecret)
 *   keychain:account           -> service "dot-clone"
 *   op://vault/item/field      -> 1Password CLI (`op read`)
 * Plain strings are accepted (discouraged) for non-sensitive values.
 *
 * Every resolved value is registered for redaction: it is scrubbed from tool
 * results, logs and anything persisted, so it never reaches an LLM prompt.
 */

const known = new Set<string>();
const cache = new Map<string, { value: string; at: number }>();
const CACHE_MS = 10 * 60 * 1000;

let longestFirst: string[] | null = null;
function remember(value: string) {
  if (value && value.length >= 4 && !known.has(value)) {
    known.add(value);
    longestFirst = null;
    // "Bearer abc…" is stored whole, but a server or page may echo just the key.
    const bare = /^(?:bearer|token|basic)\s+(\S{8,})$/i.exec(value)?.[1];
    if (bare) known.add(bare);
  }
}

/** Register a value (e.g. an API key) so it is scrubbed from logs, tool output and storage. */
export const registerSecret = remember;

export function redact(text: string): string {
  if (!text || known.size === 0) return text;
  // Longest first: a short secret inside a longer one would otherwise leave the rest of the longer one showing.
  longestFirst ??= [...known].sort((a, b) => b.length - a.length);
  let out = text;
  for (const v of longestFirst) if (out.includes(v)) out = out.split(v).join('[REDACTED]');
  return out;
}

export function redactDeep<T>(v: T): T {
  if (known.size === 0 || v == null) return v;
  if (typeof v === 'string') return redact(v) as T;
  if (Array.isArray(v)) return v.map((x) => redactDeep(x)) as T;
  if (typeof v === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, x] of Object.entries(v as Record<string, unknown>)) out[k] = redactDeep(x);
    return out as T;
  }
  return v;
}

addLogRedactor(redact);

// ─── Keychain (lazy-loaded native module) ───────────────────────────────────

type KeyringEntry = { getPassword(): string | null; setPassword(p: string): void; deletePassword(): boolean };
let keyringMod: { Entry: new (service: string, account: string) => KeyringEntry } | null | undefined;

async function keyring() {
  if (keyringMod !== undefined) return keyringMod;
  try {
    keyringMod = (await import('@napi-rs/keyring')) as unknown as typeof keyringMod;
  } catch (e) {
    log.warn('OS keychain unavailable; falling back to data/secrets.json (plaintext, user-only)', e);
    keyringMod = null;
  }
  return keyringMod;
}

const fallbackFile = path.join(paths.data, 'secrets.json');
function readFallback(): Record<string, string> {
  try {
    return JSON.parse(fs.readFileSync(fallbackFile, 'utf8')) as Record<string, string>;
  } catch {
    return {};
  }
}
function writeFallback(obj: Record<string, string>) {
  fs.writeFileSync(fallbackFile, JSON.stringify(obj, null, 2), { mode: 0o600 });
}

function splitKeychain(spec: string): [string, string] {
  const i = spec.indexOf('/');
  if (i <= 0) return [SERVICE, spec];
  // Clara's own keys are written "dot-clone/…" in many places (and in saved references): they follow SERVICE too, so
  // a test or a second copy with DOT_KEYCHAIN_SERVICE set never reads or overwrites the keys saved on this computer.
  const service = spec.slice(0, i);
  return [service === 'dot-clone' ? SERVICE : service, spec.slice(i + 1)];
}

/**
 * Windows Credential Manager holds at most 2,560 bytes (1,280 UTF-16 characters) per entry, and sign-in tokens
 * (Microsoft's especially) are longer. Long values are split across "account#1", "account#2"…, with the main entry
 * holding a marker that says how many pieces there are and a hash of the whole, so a half-written set is never used.
 */
const CHUNK = 1000;
// Named when Clara was called Bearo; it is in secrets already saved, so it stays.
const CHUNK_MARK = '__bearo_chunks__:';
const MAX_CHUNKS = 64;

function chunkMarker(v: string | null): { n: number; hash: string } | null {
  const m = v?.startsWith(CHUNK_MARK) ? /^__bearo_chunks__:(\d{1,3}):([0-9a-f]{16})$/.exec(v) : null;
  return m && Number(m[1]) <= MAX_CHUNKS ? { n: Number(m[1]), hash: m[2]! } : null;
}

const shortHash = (v: string) => createHash('sha256').update(v).digest('hex').slice(0, 16);

function readEntry(k: NonNullable<typeof keyringMod>, service: string, account: string): string | null {
  const main = new k.Entry(service, account).getPassword();
  const mark = chunkMarker(main);
  if (!mark) return main;
  let whole = '';
  for (let i = 1; i <= mark.n; i++) {
    const part = new k.Entry(service, `${account}#${i}`).getPassword();
    if (part == null) return null;
    whole += part;
  }
  if (shortHash(whole) !== mark.hash) {
    log.warn(`keychain value for ${service}/${account} is incomplete (pieces don't match)`);
    return null;
  }
  return whole;
}

function deleteChunks(k: NonNullable<typeof keyringMod>, service: string, account: string, from: number, to: number) {
  for (let i = from; i <= to; i++) {
    try {
      new k.Entry(service, `${account}#${i}`).deletePassword();
    } catch {
      /* already gone */
    }
  }
}

export async function keychainGet(spec: string): Promise<string | null> {
  const [service, account] = splitKeychain(spec);
  const k = await keyring();
  if (k) {
    try {
      const v = readEntry(k, service, account);
      if (v != null) return v;
    } catch (e) {
      log.warn(`keychain read failed for ${service}/${account}`, e);
    }
  }
  // Not in the keychain (or it couldn't take it): a value that fell back to the file is still found.
  return readFallback()[`${service}/${account}`] ?? null;
}

export async function keychainSet(spec: string, value: string): Promise<'keychain' | 'file'> {
  const [service, account] = splitKeychain(spec);
  const k = await keyring();
  if (k) {
    try {
      let before = 0;
      try {
        before = chunkMarker(new k.Entry(service, account).getPassword())?.n ?? 0;
      } catch {
        /* nothing there yet */
      }
      if (value.length <= CHUNK) {
        new k.Entry(service, account).setPassword(value);
        deleteChunks(k, service, account, 1, before);
      } else {
        const parts: string[] = [];
        for (let i = 0; i < value.length; i += CHUNK) parts.push(value.slice(i, i + CHUNK));
        if (parts.length > MAX_CHUNKS) throw new Error('value too long for the keychain');
        parts.forEach((p, i) => new k.Entry(service, `${account}#${i + 1}`).setPassword(p));
        new k.Entry(service, account).setPassword(`${CHUNK_MARK}${parts.length}:${shortHash(value)}`);
        deleteChunks(k, service, account, parts.length + 1, before);
      }
      dropFallback(`${service}/${account}`);
      cache.delete(`keychain:${spec}`);
      return 'keychain';
    } catch (e) {
      log.warn('keychain write failed; using file fallback', e);
      // Don't leave an older keychain value in front of the file's newer one.
      try {
        const n = chunkMarker(new k.Entry(service, account).getPassword())?.n ?? 0;
        new k.Entry(service, account).deletePassword();
        deleteChunks(k, service, account, 1, n);
      } catch {
        /* nothing there */
      }
    }
  }
  const f = readFallback();
  f[`${service}/${account}`] = value;
  writeFallback(f);
  cache.delete(`keychain:${spec}`);
  return 'file';
}

function dropFallback(key: string) {
  const f = readFallback();
  if (key in f) {
    delete f[key];
    writeFallback(f);
  }
}

export async function keychainDelete(spec: string): Promise<boolean> {
  const [service, account] = splitKeychain(spec);
  const k = await keyring();
  let ok = false;
  if (k) {
    try {
      const n = chunkMarker(new k.Entry(service, account).getPassword())?.n ?? 0;
      deleteChunks(k, service, account, 1, n);
    } catch {
      /* ignore */
    }
    try {
      ok = new k.Entry(service, account).deletePassword();
    } catch {
      /* ignore */
    }
  }
  const f = readFallback();
  if (`${service}/${account}` in f) {
    delete f[`${service}/${account}`];
    writeFallback(f);
    ok = true;
  }
  // Otherwise the deleted value keeps "working" from the cache for a while.
  cache.delete(`keychain:${spec}`);
  return ok;
}

async function opRead(ref: string): Promise<string> {
  const { stdout } = await run('op', ['read', '--no-newline', ref], { timeout: 20_000, windowsHide: true });
  return stdout;
}

/** Resolve a secret reference to its value. Never pass the result to an LLM. */
export async function resolveRef(ref: string | undefined | null): Promise<string | null> {
  if (!ref) return null;
  const hit = cache.get(ref);
  if (hit && Date.now() - hit.at < CACHE_MS) return hit.value;
  let value: string | null = null;
  try {
    if (ref.startsWith('env:')) value = process.env[ref.slice(4)] ?? null;
    else if (ref.startsWith('keychain:')) value = await keychainGet(ref.slice(9));
    else if (ref.startsWith('op://')) value = await opRead(ref);
    else value = ref;
  } catch (e) {
    log.warn(`Could not resolve secret reference ${ref.split('/')[0]}…`, e instanceof Error ? e.message : e);
    value = null;
  }
  if (value != null) {
    remember(value);
    cache.set(ref, { value, at: Date.now() });
  }
  return value;
}

export function secretNames(profileId: string): string[] {
  return Object.keys(secretConfigs(profileId));
}

export function secretConfig(profileId: string, name: string): SecretConfig | undefined {
  return secretConfigs(profileId)[name];
}

/**
 * Read every saved login's password once at startup so it is redacted from the start, not only after its first use
 * (an email or page could show it before then). 1Password references are left until used: reading one can prompt.
 */
export async function preloadProfileSecrets(profileIds: string[]) {
  for (const pid of profileIds) {
    for (const cfg of Object.values(secretConfigs(pid))) {
      if (!cfg.ref || cfg.ref.startsWith('op://')) continue;
      await resolveRef(cfg.ref).catch(() => null);
    }
  }
}

/** Resolve a named profile secret (a saved login from Connections). */
export async function resolveProfileSecret(profileId: string, name: string): Promise<string | null> {
  const cfg = secretConfig(profileId, name);
  if (!cfg) return null;
  return resolveRef(cfg.ref);
}

/** The username or email saved with a login: plain text, or read from 1Password for an op:// reference. */
export async function resolveProfileUsername(profileId: string, name: string): Promise<string | null> {
  const u = secretConfig(profileId, name)?.username;
  if (!u) return null;
  if (!u.startsWith('op://')) return u;
  // Read directly, not through resolveRef: a username isn't a secret, and registering it (often your email address)
  // for redaction would blank it out of every email, calendar and chat result.
  try {
    return await opRead(u);
  } catch (e) {
    log.warn('Could not read a username from 1Password', e instanceof Error ? e.message : e);
    return null;
  }
}

export async function opAvailable(): Promise<boolean> {
  try {
    await run('op', ['--version'], { timeout: 5000, windowsHide: true });
    return true;
  } catch {
    return false;
  }
}

export async function keychainAvailable(): Promise<boolean> {
  return (await keyring()) !== null;
}
