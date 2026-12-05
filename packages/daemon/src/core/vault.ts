import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { secretConfigs, paths, type SecretConfig } from './config.js';
import { addLogRedactor, logger } from './log.js';

const run = promisify(execFile);
const log = logger('vault');
const SERVICE = 'dot-clone';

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

function remember(value: string) {
  if (value && value.length >= 4) known.add(value);
}

/** Register a value (e.g. an API key) so it is scrubbed from logs, tool output and storage. */
export const registerSecret = remember;

export function redact(text: string): string {
  if (!text || known.size === 0) return text;
  let out = text;
  for (const v of known) if (out.includes(v)) out = out.split(v).join('[REDACTED]');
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
  return i > 0 ? [spec.slice(0, i), spec.slice(i + 1)] : [SERVICE, spec];
}

export async function keychainGet(spec: string): Promise<string | null> {
  const [service, account] = splitKeychain(spec);
  const k = await keyring();
  if (k) {
    try {
      return new k.Entry(service, account).getPassword();
    } catch (e) {
      log.warn(`keychain read failed for ${service}/${account}`, e);
    }
  }
  return readFallback()[`${service}/${account}`] ?? null;
}

export async function keychainSet(spec: string, value: string): Promise<'keychain' | 'file'> {
  const [service, account] = splitKeychain(spec);
  const k = await keyring();
  if (k) {
    try {
      new k.Entry(service, account).setPassword(value);
      cache.delete(`keychain:${spec}`);
      return 'keychain';
    } catch (e) {
      log.warn('keychain write failed; using file fallback', e);
    }
  }
  const f = readFallback();
  f[`${service}/${account}`] = value;
  writeFallback(f);
  cache.delete(`keychain:${spec}`);
  return 'file';
}

export async function keychainDelete(spec: string): Promise<boolean> {
  const [service, account] = splitKeychain(spec);
  const k = await keyring();
  let ok = false;
  if (k) {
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
