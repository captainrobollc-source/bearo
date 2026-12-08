import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type {
  AccountInfo,
  AccountInput,
  AccountSaveResult,
  AccountType,
  McpCatalogInstall,
  McpServerInfo,
  McpServerInput,
  Profile,
  ProfileInput,
  SavedLogin,
  SavedLoginInput,
  SecretSource,
  ServerEndpoint,
  Settings,
  Workspace,
} from '@dot/shared';
import {
  PALETTE,
  config,
  getProfile,
  saveWorkspace,
  type AccountConfig,
  type McpServerConfig,
  type ProfileConfig,
  type SecretConfig,
} from '../core/config.js';
import { kvGet, kvSet } from '../core/db.js';
import { hub } from '../core/hub.js';
import { logger } from '../core/log.js';
import { getSettings, updateSettings } from '../core/settings.js';
import { errMsg } from '../core/util.js';
import { keychainDelete, keychainSet, registerSecret } from '../core/vault.js';
import { connectors } from '../connectors/registry.js';
import { forgetGoogleToken, isGoogleType } from '../connectors/google.js';
import { forgetMicrosoftToken, isMicrosoftType } from '../connectors/microsoft.js';
import { forgetUnifiCert } from '../connectors/unifi.js';
import { forgetUnifiSignIn } from '../connectors/unifi-login.js';
import { dropProfileTrackers } from '../store/trackers.js';
import { applyMcpServer, removeMcpServer } from '../mcp/client.js';
import { catalogEntries, catalogFixedArgs, planInstall } from '../mcp/catalog.js';
import { replaceCalendarCache, rules } from '../store/misc.js';

/**
 * Everything the Connections page edits: profiles, accounts (Gmail, Calendar, IMAP, CalDAV,
 * Canvas), saved logins for the browser and MCP servers. Changes apply live and persist to
 * data/workspace.json; passwords and tokens go to the OS keychain and are never sent back.
 */

const log = logger('workspace');

const fail = (status: number, message: string, extra: Record<string, unknown> = {}) => Object.assign(new Error(message), { status, ...extra });
const bad = (message: string) => fail(400, message);

const RESERVED_PROFILE_IDS = new Set(['auto', 'all', 'global', 'none']);
const ACCOUNT_TYPES: AccountType[] = ['gmail', 'gcal', 'gdrive', 'outlook', 'outlookcal', 'imap', 'caldav', 'canvas', 'unifi'];
const APP_KEYCHAIN = 'keychain:dot-clone/';

// ─── helpers ────────────────────────────────────────────────────────────────

function slug(s: string, max = 32): string {
  return s
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, max)
    .replace(/-+$/g, '');
}

function uniqueId(base: string, taken: Set<string>): string {
  let id = base;
  for (let i = 2; taken.has(id); i++) id = `${base}-${i}`;
  return id;
}

function text(v: unknown, field: string, opts: { required?: boolean; max?: number } = {}): string | undefined {
  if (v === undefined || v === null || (typeof v === 'string' && v.trim() === '')) {
    if (opts.required) throw bad(`${field} is required`);
    return undefined;
  }
  if (typeof v !== 'string') throw bad(`${field} must be text`);
  const t = v.trim();
  if (opts.max && t.length > opts.max) throw bad(`${field} is too long`);
  return t;
}

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
function email(v: unknown, field = 'Email', required = false): string | undefined {
  const t = text(v, field, { required, max: 254 });
  if (t && !EMAIL.test(t)) throw bad(`${field} doesn’t look like an email address`);
  return t;
}

function hostName(v: unknown, field: string): string {
  const t = text(v, field, { required: true, max: 253 })!.replace(/^[a-z]+:\/\//i, '').replace(/\/.*$/, '');
  if (!/^[a-z0-9.-]+$/i.test(t) || t.startsWith('.') || t.endsWith('.')) throw bad(`${field} should be a server name like imap.example.com`);
  return t.toLowerCase();
}

function endpoint(v: unknown, field: string, defaults: { port: number; secure: boolean }): ServerEndpoint | undefined {
  if (v === undefined || v === null) return undefined;
  if (typeof v !== 'object') throw bad(`${field} is invalid`);
  const o = v as Partial<ServerEndpoint>;
  const port = o.port === undefined || o.port === null ? defaults.port : Number(o.port);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw bad(`${field} port must be 1–65535`);
  return { host: hostName(o.host, `${field} server`), port, secure: o.secure === undefined ? defaults.secure : !!o.secure };
}

function webUrl(v: unknown, field: string, opts: { originOnly?: boolean } = {}): string | undefined {
  const t = text(v, field, { max: 500 });
  if (!t) return undefined;
  let u: URL;
  try {
    u = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(t) ? t : `https://${t}`);
  } catch {
    throw bad(`${field} isn’t a valid web address`);
  }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') throw bad(`${field} must start with https://`);
  if (u.username || u.password) throw bad(`Don’t put a password in the ${field.toLowerCase()}`);
  return opts.originOnly ? u.origin : u.toString().replace(/\/$/, '');
}

function secretValue(v: unknown, field: string): string | undefined {
  if (v === undefined || v === null || v === '') return undefined;
  if (typeof v !== 'string') throw bad(`${field} must be text`);
  if (v.length > 4000 || /[\r\n]/.test(v)) throw bad(`${field} doesn’t look right`);
  if (!v.trim()) return undefined;
  return v.trim();
}

function sourceOf(ref: string | undefined): SecretSource | null {
  if (!ref) return null;
  if (ref.startsWith(APP_KEYCHAIN)) return 'app';
  if (ref.startsWith('keychain:')) return 'keychain';
  if (ref.startsWith('op://')) return '1password';
  if (ref.startsWith('env:')) return 'env';
  return 'inline';
}

/** Store a secret entered in the UI and return the reference to keep in workspace.json. */
async function storeSecret(account: string, value: string): Promise<string> {
  if (value.startsWith('op://')) {
    if (!/^op:\/\/[^/]+\/[^/]+\/.+/.test(value)) throw bad('1Password references look like op://vault/item/field');
    return value;
  }
  const where = await keychainSet(`dot-clone/${account}`, value);
  if (where === 'file') log.warn(`${account} saved to data/secrets.json (OS keychain unavailable)`);
  registerSecret(value);
  return `${APP_KEYCHAIN}${account}`;
}

async function forgetSecret(ref: string | undefined) {
  if (ref?.startsWith(APP_KEYCHAIN)) await keychainDelete(ref.slice('keychain:'.length)).catch(() => undefined);
}

/**
 * Save a new value, then drop the old one if it lived elsewhere. In this order a value that's refused (a malformed
 * 1Password reference) leaves the old one working; the same keychain entry is simply overwritten.
 */
async function replaceSecret(oldRef: string | undefined, account: string, value: string): Promise<string> {
  const ref = await storeSecret(account, value);
  if (oldRef && oldRef !== ref) await forgetSecret(oldRef);
  return ref;
}

// ─── views ──────────────────────────────────────────────────────────────────

/** Where an account's secret is kept. A UniFi server signed in to with a username keeps a password, not an API key. */
const secretField = (t: AccountType, username?: string | null): 'password' | 'token' | null =>
  t === 'canvas' || (t === 'unifi' && !username) ? 'token' : t === 'imap' || t === 'caldav' || t === 'unifi' ? 'password' : null;
/** What the account's secret is called, in messages. */
const secretName = (t: AccountType, username?: string | null) => (t === 'canvas' ? 'Access token' : t === 'unifi' && !username ? 'API key' : 'Password');
/** The same, mid-sentence ("API key" stays as it is). */
const secretWords = (t: AccountType, username?: string | null) => {
  const s = secretName(t, username);
  return s === 'API key' ? s : s.toLowerCase();
};

/**
 * A UniFi key or password goes only to the address it was saved for: one made on a console is no use at unifi.ui.com
 * (and an account-wide unifi.ui.com key must never reach a device on the network), so a new address needs it typed again.
 */
function unifiMoved(n: { type: AccountType; baseUrl?: string | null }, saved: AccountConfig): boolean {
  if (n.type !== 'unifi') return false;
  const at = (u?: string | null) => {
    if (!u) return 'unifi.ui.com';
    try {
      return new URL(u).origin;
    } catch {
      return u;
    }
  };
  return at(n.baseUrl) !== at(saved.baseUrl);
}
const retypeSecret = (n: { type: AccountType; username?: string | null }) =>
  `Enter the ${secretWords(n.type, n.username)} again for the new address: Clara only sends it to the address it was saved for.`;

export function accountInfo(a: AccountConfig, profileId: string): AccountInfo {
  const f = secretField(a.type, a.username);
  const ref = f ? a[f] : undefined;
  return {
    id: a.id,
    profileId,
    type: a.type,
    label: a.label ?? null,
    email: a.email ?? null,
    username: a.username ?? null,
    imap: a.imap ? { host: a.imap.host, port: a.imap.port ?? 993, secure: a.imap.secure ?? true } : null,
    smtp: a.smtp ? { host: a.smtp.host, port: a.smtp.port ?? 587, secure: a.smtp.secure ?? false } : null,
    serverUrl: a.serverUrl ?? null,
    baseUrl: a.baseUrl ?? null,
    calendars: a.calendars ?? [],
    signature: a.signature ?? null,
    tone: a.tone ?? null,
    enabled: a.enabled !== false,
    secret: { set: !!ref, source: sourceOf(ref) },
  };
}

export function profileList(): Profile[] {
  const def = getSettings().defaultProfileId;
  return config.profiles.map((p) => ({
    id: p.id,
    name: p.name,
    color: p.color ?? PALETTE[0]!,
    description: p.description ?? null,
    isDefault: p.id === def,
  }));
}

function loginsOf(p: ProfileConfig): SavedLogin[] {
  return Object.entries(p.secrets ?? {}).map(([name, v]) => {
    const cfg: SecretConfig = typeof v === 'string' ? { ref: v } : v;
    return { name, username: cfg.username ?? null, domains: cfg.domains ?? [], source: sourceOf(cfg.ref) ?? 'inline' };
  });
}

function mcpInfo(s: McpServerConfig): McpServerInfo {
  return {
    name: s.name,
    transport: s.url ? 'http' : 'stdio',
    command: s.command ?? null,
    args: s.args ?? [],
    url: s.url ?? null,
    envKeys: Object.keys(s.env ?? {}),
    headerKeys: Object.keys(s.headers ?? {}),
    profiles: s.profiles ?? [],
    enabled: s.enabled !== false,
    catalog: s.catalog ?? null,
  };
}

export function workspace(): Workspace {
  return {
    profiles: profileList(),
    accounts: config.profiles.flatMap((p) => (p.accounts ?? []).map((a) => accountInfo(a, p.id))),
    logins: Object.fromEntries(config.profiles.map((p) => [p.id, loginsOf(p)])),
    mcpServers: config.mcp.servers.map(mcpInfo),
  };
}

function publish() {
  const ws = workspace();
  hub.send({ type: 'workspace', workspace: ws });
  hub.send({ type: 'profiles', profiles: ws.profiles });
}

function commit() {
  saveWorkspace();
  publish();
}

let lastDefault = getSettings().defaultProfileId;
hub.on('settings', (s: Settings) => {
  if (s.defaultProfileId === lastDefault) return;
  lastDefault = s.defaultProfileId;
  if (getProfile(s.defaultProfileId)) {
    config.defaultProfile = s.defaultProfileId;
    commit();
  }
});

// ─── profiles ───────────────────────────────────────────────────────────────

function color(v: unknown): string | undefined {
  if (v === undefined || v === null || v === '') return undefined;
  if (typeof v !== 'string' || !/^#[0-9a-f]{6}$/i.test(v)) throw bad('Color must look like #10A37F');
  return v;
}

function profileName(v: unknown, exceptId?: string): string {
  const name = text(v, 'Name', { required: true, max: 40 })!;
  if (config.profiles.some((p) => p.id !== exceptId && p.name.toLowerCase() === name.toLowerCase())) throw bad(`There is already a profile called ${name}`);
  return name;
}

export function createProfile(input: ProfileInput): Profile {
  const name = profileName(input?.name);
  // A deleted profile's id is never given out again: its chats, notes and documents are still stored under it.
  const taken = new Set([...config.profiles.map((p) => p.id), ...RESERVED_PROFILE_IDS, ...kvGet<string[]>('profiles.retired', [])]);
  const id = uniqueId(slug(name, 24) || 'profile', taken);
  const used = new Set(config.profiles.map((p) => p.color));
  const p: ProfileConfig = {
    id,
    name,
    color: color(input.color) ?? PALETTE.find((c) => !used.has(c)) ?? PALETTE[config.profiles.length % PALETTE.length],
    description: text(input.description, 'Description', { max: 300 }),
    accounts: [],
    secrets: {},
  };
  config.profiles.push(p);
  fs.mkdirSync(path.join(config.dropzone, id), { recursive: true });
  commit();
  log.info(`profile ${id} created`);
  return profileList().find((x) => x.id === id)!;
}

export function updateProfile(id: string, patch: Partial<ProfileInput>): Profile {
  const p = getProfile(id);
  if (!p) throw fail(404, 'Unknown profile');
  if (patch.name !== undefined) p.name = profileName(patch.name, id);
  if (patch.color !== undefined) p.color = color(patch.color) ?? p.color;
  if (patch.description !== undefined) p.description = text(patch.description, 'Description', { max: 300 });
  commit();
  return profileList().find((x) => x.id === id)!;
}

export async function deleteProfile(id: string): Promise<void> {
  const p = getProfile(id);
  if (!p) throw fail(404, 'Unknown profile');
  if (config.profiles.length === 1) throw bad('Keep at least one profile.');
  for (const a of [...(p.accounts ?? [])]) await deleteAccount(a.id, { quiet: true });
  for (const v of Object.values(p.secrets ?? {})) await forgetSecret(typeof v === 'string' ? v : v.ref);
  config.profiles.splice(config.profiles.indexOf(p), 1);
  kvSet('profiles.retired', [...new Set([...kvGet<string[]>('profiles.retired', []), id])]);
  // Rules scoped to this profile are removed (never widened to "all profiles").
  for (const r of rules.list()) if (r.profileId === id) rules.remove(r.id);
  dropProfileTrackers(id);
  // MCP servers limited to this profile: drop it; if none remain, turn the server off rather than making it global.
  for (const s of config.mcp.servers) {
    if (!s.profiles?.includes(id)) continue;
    s.profiles = s.profiles.filter((x) => x !== id);
    if (!s.profiles.length) {
      s.enabled = false;
      void applyMcpServer(s);
    }
  }
  if (config.defaultProfile === id) config.defaultProfile = config.profiles[0]!.id;
  saveWorkspace();
  if (getSettings().defaultProfileId === id) updateSettings({ defaultProfileId: config.defaultProfile });
  publish();
  log.info(`profile ${id} deleted`);
}

// ─── accounts ───────────────────────────────────────────────────────────────

function findAccountEntry(id: string): { profile: ProfileConfig; account: AccountConfig } | null {
  for (const profile of config.profiles) {
    const account = profile.accounts?.find((a) => a.id === id);
    if (account) return { profile, account };
  }
  return null;
}

const ID_PREFIX: Record<AccountType, string> = { gmail: 'gmail', gcal: 'gcal', gdrive: 'drive', outlook: 'outlook', outlookcal: 'outlookcal', imap: 'mail', caldav: 'calendar', canvas: 'canvas', unifi: 'unifi' };

function newAccountId(a: AccountConfig): string {
  const who =
    a.email?.split('@')[0] ??
    a.username?.split('@')[0] ??
    // An IP address (a console on your network) keeps all its parts: "unifi-192-168-1-1", not "unifi-192".
    (a.baseUrl ? ((h) => (/^[\d.]+$|:/.test(h) ? h : h.split('.')[0]))(new URL(a.baseUrl).hostname) : undefined) ??
    a.label ??
    '';
  const base = slug(`${ID_PREFIX[a.type]}-${who}`, 40) || ID_PREFIX[a.type];
  const taken = new Set(config.profiles.flatMap((p) => (p.accounts ?? []).map((x) => x.id)));
  return uniqueId(base, taken);
}

/** Validate input into the stored shape (secrets excluded). `prev` supplies values for a partial edit. */
function normalizeAccount(input: Partial<AccountInput>, prev?: AccountInfo): Omit<AccountConfig, 'id'> & { profileId: string } {
  const merged = { ...(prev ?? {}), ...Object.fromEntries(Object.entries(input).filter(([, v]) => v !== undefined)) } as Partial<AccountInput>;
  const type = merged.type as AccountType;
  if (!ACCOUNT_TYPES.includes(type)) throw bad('Pick a connection type');
  if (prev && input.type && input.type !== prev.type) throw bad('The connection type can’t be changed — add a new connection instead.');
  const profileId = text(merged.profileId, 'Profile', { required: true })!;
  if (!getProfile(profileId)) throw bad('Unknown profile');

  const out: Omit<AccountConfig, 'id'> & { profileId: string } = { profileId, type };
  out.label = text(merged.label, 'Name', { max: 80 });
  out.enabled = merged.enabled !== false;
  out.signature = text(merged.signature, 'Signature', { max: 2000 });
  out.tone = text(merged.tone, 'Tone', { max: 200 });

  if (isGoogleType(type) || isMicrosoftType(type)) {
    out.email = email(merged.email, isGoogleType(type) ? 'Google address' : 'Microsoft address', true)!.toLowerCase();
    if ((type === 'gcal' || type === 'outlookcal') && merged.calendars?.length) out.calendars = calendars(merged.calendars);
  } else if (type === 'imap') {
    out.email = email(merged.email, 'Email address', true);
    out.username = text(merged.username, 'Username', { max: 254 });
    out.imap = endpoint(merged.imap, 'Incoming (IMAP)', { port: 993, secure: true });
    out.smtp = endpoint(merged.smtp, 'Outgoing (SMTP)', { port: 587, secure: false });
    if (!out.imap) throw bad('Incoming (IMAP) server is required');
    if (!out.smtp) throw bad('Outgoing (SMTP) server is required');
  } else if (type === 'caldav') {
    out.serverUrl = webUrl(merged.serverUrl, 'Calendar server');
    if (!out.serverUrl) throw bad('Calendar server is required');
    out.email = email(merged.email, 'Email');
    out.username = text(merged.username, 'Username', { max: 254 }) ?? out.email;
    if (!out.username) throw bad('Username is required');
    if (merged.calendars?.length) out.calendars = calendars(merged.calendars);
  } else if (type === 'canvas') {
    out.baseUrl = webUrl(merged.baseUrl, 'Canvas address', { originOnly: true });
    if (!out.baseUrl) throw bad('Your school’s Canvas address is required');
  } else if (type === 'unifi') {
    // No address: through unifi.ui.com. An address: the console itself, always over HTTPS (that's where its API is).
    // A username: a self-hosted server signed in to with a username and password (its address is then required).
    const at = webUrl(merged.baseUrl, 'Server address', { originOnly: true });
    const cloud = !at || /^https?:\/\/(api|unifi)\.ui\.com$/i.test(at);
    out.username = text(merged.username, 'Username', { max: 254 });
    if (prev && !!prev.username !== !!out.username) throw bad('To switch between an API key and a username and password, add a new UniFi connection.');
    if (out.username && cloud) throw bad('Enter the server’s address on your network (a self-hosted server usually ends in :8443)');
    out.baseUrl = cloud ? undefined : at.replace(/^http:/i, 'https:');
  }
  for (const k of Object.keys(out) as Array<keyof typeof out>) if (out[k] === undefined) delete out[k];
  return out;
}

function calendars(v: unknown): string[] {
  if (!Array.isArray(v)) throw bad('Calendars must be a list');
  return v
    .map((x) => String(x).trim())
    .filter(Boolean)
    .slice(0, 30)
    .map((x) => x.slice(0, 120));
}

/** The fields that affect whether the connection works; changing any of them re-runs the check. */
const CONNECTION_FIELDS = ['email', 'username', 'imap', 'smtp', 'serverUrl', 'baseUrl', 'calendars'] as const;

function connectionChanged(a: Omit<AccountConfig, 'id'>, b: AccountConfig) {
  return CONNECTION_FIELDS.some((k) => JSON.stringify(a[k] ?? null) !== JSON.stringify(b[k] ?? null));
}

function testMessage(type: AccountType, r: { ok: boolean; detail: string | null; needsAuth?: boolean }): string {
  if (r.ok) {
    if (type === 'canvas') return `Connected as ${r.detail ?? 'you'}`;
    if (type === 'unifi') return `Connected — ${r.detail ?? 'UniFi Network'}`;
    if (type === 'caldav') return `Connected — ${r.detail ?? 'calendars found'}`;
    return `Connected${r.detail ? ` — ${r.detail}` : ''}`;
  }
  if (r.needsAuth) return isMicrosoftType(type) ? 'Saved — now sign in with Microsoft' : 'Saved — now sign in with Google';
  return r.detail ?? 'Couldn’t connect';
}

async function probe(cfg: AccountConfig & { profileId: string }) {
  try {
    return await connectors.probe(cfg);
  } catch (e) {
    return { ok: false, detail: errMsg(e) };
  }
}

export async function testAccount(input: AccountInput & { id?: string }): Promise<{ ok: boolean; message: string }> {
  const existing = input.id ? findAccountEntry(input.id) : null;
  const prev = existing ? accountInfo(existing.account, existing.profile.id) : undefined;
  const n = normalizeAccount(input, prev);
  const f = secretField(n.type, n.username);
  const secret = secretValue(input.secret, secretName(n.type, n.username));
  const cfg: AccountConfig & { profileId: string } = { ...n, id: input.id ?? '__test__' };
  if (f && !secret && existing && unifiMoved(n, existing.account)) return { ok: false, message: retypeSecret(n) };
  if (f) cfg[f] = secret ?? existing?.account[f];
  if (f && !cfg[f] && n.type !== 'canvas') return { ok: false, message: `Enter the ${secretWords(n.type, n.username)} first` };
  const r = await probe(cfg);
  return { ok: r.ok, message: testMessage(n.type, r) };
}

export async function createAccount(input: AccountInput & { force?: boolean }): Promise<AccountSaveResult> {
  const n = normalizeAccount(input);
  const f = secretField(n.type, n.username);
  const secret = secretValue(input.secret, secretName(n.type, n.username));
  if (f && !secret && n.type !== 'canvas')
    throw bad(
      n.type === 'unifi'
        ? n.username
          ? 'Enter the password'
          : 'Enter the UniFi API key'
        : n.type === 'caldav'
          ? 'Enter the app-specific password'
          : 'Enter the password (an app password for most providers)',
    );
  if ((isGoogleType(n.type) || isMicrosoftType(n.type)) && findDuplicate(n))
    throw bad(`${n.email} is already connected for ${n.type === 'gmail' || n.type === 'outlook' ? 'mail' : n.type === 'gdrive' ? 'Drive' : 'calendar'} in this profile`);

  const { profileId, ...fields } = n;
  const account: AccountConfig = { id: newAccountId({ id: '', ...fields }), ...fields };
  const draft = { ...account, profileId, ...(f && secret ? { [f]: secret } : {}) };
  const r = await probe(draft);
  if (!r.ok && !('needsAuth' in r && r.needsAuth) && !input.force) {
    throw fail(422, testMessage(n.type, r), { test: { ok: false, message: testMessage(n.type, r) } });
  }
  if (f && secret) account[f] = await storeSecret(`account:${account.id}`, secret);

  getProfile(profileId)!.accounts!.push(account);
  saveWorkspace();
  connectors.add({ ...account, profileId });
  const connector = await connectors.check(account.id);
  if (isGoogleType(n.type)) connectors.refreshGoogleClient();
  publish();
  log.info(`connection ${account.id} added to ${profileId}`);
  return { account: accountInfo(account, profileId), connector, test: { ok: r.ok, message: testMessage(n.type, r) } };
}

function findDuplicate(n: { profileId: string; type: AccountType; email?: string }) {
  return getProfile(n.profileId)?.accounts?.some((a) => a.type === n.type && a.email?.toLowerCase() === n.email?.toLowerCase());
}

export async function updateAccount(id: string, patch: Partial<AccountInput> & { force?: boolean }): Promise<AccountSaveResult> {
  const entry = findAccountEntry(id);
  if (!entry) throw fail(404, 'Unknown connection');
  const { profile, account } = entry;
  const prev = accountInfo(account, profile.id);
  const n = normalizeAccount(patch, prev);
  const f = secretField(n.type, n.username);
  const secret = secretValue(patch.secret, secretName(n.type, n.username));
  const changed = connectionChanged(n, account) || !!secret || (n.enabled && account.enabled === false);
  // Saving a UniFi connection always checks it again: that's how a console's new certificate (after an update) is
  // trusted. Nothing else changed, so a failed check is reported but doesn't stop the save.
  const recheck = changed || n.type === 'unifi';
  if (f && !secret && unifiMoved(n, account)) throw bad(retypeSecret(n));

  let test: AccountSaveResult['test'] = null;
  if (recheck && n.enabled) {
    const draft: AccountConfig & { profileId: string } = { ...account, ...n, id };
    for (const k of CONNECTION_FIELDS) if (!(k in n)) delete draft[k];
    if (f) draft[f] = secret ?? account[f];
    const r = await probe(draft);
    test = { ok: r.ok, message: testMessage(n.type, r) };
    if (!r.ok && changed && !('needsAuth' in r && r.needsAuth) && !patch.force) throw fail(422, test.message, { test });
  }

  const oldEmail = account.email;
  const { profileId, ...fields } = n;
  const keep = f ? account[f] : undefined;
  for (const k of Object.keys(account) as Array<keyof AccountConfig>) if (k !== 'id') delete account[k];
  Object.assign(account, fields);
  if (f) {
    if (secret) {
      account[f] = await replaceSecret(keep, `account:${id}`, secret);
    } else if (keep) account[f] = keep;
  }
  if (profileId !== profile.id) {
    profile.accounts!.splice(profile.accounts!.indexOf(account), 1);
    getProfile(profileId)!.accounts!.push(account);
  }
  saveWorkspace();
  connectors.add({ ...account, profileId });
  const connector = await connectors.check(id);
  if (isGoogleType(n.type) && oldEmail && oldEmail !== account.email) await forgetGoogleIfUnused(oldEmail);
  if (isMicrosoftType(n.type) && oldEmail && oldEmail !== account.email) await forgetMicrosoftIfUnused(oldEmail);
  publish();
  return { account: accountInfo(account, profileId), connector, test };
}

async function forgetGoogleIfUnused(addr: string) {
  const stillUsed = config.profiles.some((p) => p.accounts?.some((a) => isGoogleType(a.type) && a.email?.toLowerCase() === addr.toLowerCase()));
  if (!stillUsed) await forgetGoogleToken(addr).catch((e) => log.warn('could not forget Google sign-in', errMsg(e)));
}

async function forgetMicrosoftIfUnused(addr: string) {
  const stillUsed = config.profiles.some((p) => p.accounts?.some((a) => isMicrosoftType(a.type) && a.email?.toLowerCase() === addr.toLowerCase()));
  if (!stillUsed) await forgetMicrosoftToken(addr).catch((e) => log.warn('could not forget Microsoft sign-in', errMsg(e)));
}

export async function deleteAccount(id: string, opts: { quiet?: boolean } = {}): Promise<void> {
  const entry = findAccountEntry(id);
  if (!entry) throw fail(404, 'Unknown connection');
  const { profile, account } = entry;
  profile.accounts!.splice(profile.accounts!.indexOf(account), 1);
  saveWorkspace();
  connectors.remove(id);
  await forgetSecret(account.password);
  await forgetSecret(account.token);
  if (account.type === 'unifi' && account.baseUrl) forgetUnifiCert(account.baseUrl, config.profiles.flatMap((p) => p.accounts ?? []));
  if (account.type === 'unifi') forgetUnifiSignIn(id);
  if (isGoogleType(account.type) && account.email) await forgetGoogleIfUnused(account.email);
  if (isMicrosoftType(account.type) && account.email) await forgetMicrosoftIfUnused(account.email);
  if (account.type === 'gcal' || account.type === 'caldav' || account.type === 'outlookcal') replaceCalendarCache(id, profile.id, []);
  if (!opts.quiet) publish();
  log.info(`connection ${id} removed`);
}

// ─── saved logins (browser autofill) ────────────────────────────────────────

const LOGIN_NAME = /^[A-Za-z0-9][A-Za-z0-9 ._@-]{0,59}$/;

function domains(v: unknown): string[] {
  if (v === undefined || v === null) return [];
  if (!Array.isArray(v)) throw bad('Sites must be a list');
  const out = new Set<string>();
  for (const raw of v) {
    const d = String(raw)
      .trim()
      .toLowerCase()
      .replace(/^[a-z]+:\/\//, '')
      .replace(/[/?#].*$/, '')
      .replace(/:\d+$/, '');
    if (!d) continue;
    if (!/^(\*\.)?[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(d)) throw bad(`“${raw}” isn’t a site name like example.com`);
    out.add(d);
  }
  return [...out].slice(0, 20);
}

export async function setLogin(profileId: string, name: string, input: SavedLoginInput): Promise<SavedLogin> {
  const p = getProfile(profileId);
  if (!p) throw fail(404, 'Unknown profile');
  if (!LOGIN_NAME.test(name)) throw bad('Use letters, numbers, dots or dashes for the name (e.g. amazon or school-portal)');
  p.secrets ??= {};
  const prev = p.secrets[name];
  if (prev && input?.create) throw fail(409, `There’s already a saved login called “${name}” for ${p.name}. Edit that one, or pick another name.`);
  const prevCfg: SecretConfig | undefined = typeof prev === 'string' ? { ref: prev } : prev;
  const value = secretValue(input?.value, 'Password');
  if (!prevCfg && !value) throw bad('Enter the password or value to save');
  const ds = domains(input?.domains);
  if (!ds.length) throw bad('Add at least one site where Clara may use it (e.g. amazon.com)');
  let username = prevCfg?.username;
  if (input?.username !== undefined) {
    const u = input.username ?? '';
    if (typeof u !== 'string') throw bad('Username must be text');
    if (u.length > 320 || /[\r\n]/.test(u)) throw bad('That username doesn’t look right');
    username = u.trim() || undefined;
  }
  let ref = prevCfg?.ref;
  if (value) ref = await replaceSecret(ref, `login:${profileId}:${name}`, value);
  p.secrets[name] = { ref: ref!, ...(username ? { username } : {}), domains: ds };
  commit();
  return { name, username: username ?? null, domains: ds, source: sourceOf(ref) ?? 'inline' };
}

export async function deleteLogin(profileId: string, name: string): Promise<void> {
  const p = getProfile(profileId);
  if (!p) throw fail(404, 'Unknown profile');
  const v = p.secrets?.[name];
  if (!v) throw fail(404, 'Unknown login');
  await forgetSecret(typeof v === 'string' ? v : v.ref);
  delete p.secrets![name];
  commit();
}

// ─── MCP servers ────────────────────────────────────────────────────────────

const MCP_NAME = /^[A-Za-z0-9][A-Za-z0-9 _.-]{0,39}$/;
/** The form a server's name takes in its tool names ("My Server" and "My.Server" would both be mcp__My_Server__…). */
const mcpToolKey = (n: string) => n.replace(/[^a-zA-Z0-9_-]/g, '_').toLowerCase();
const VAR_NAME = /^[A-Za-z_][A-Za-z0-9_-]{0,63}$/;

async function mergeVars(
  server: string,
  kind: 'env' | 'header',
  prev: Record<string, string> | undefined,
  next: Record<string, string | null> | undefined,
): Promise<Record<string, string> | undefined> {
  if (next === undefined) return prev;
  if (typeof next !== 'object' || next === null) throw bad(`${kind} must be an object`);
  const out: Record<string, string> = { ...(prev ?? {}) };
  for (const [k, v] of Object.entries(next)) {
    if (!VAR_NAME.test(k)) throw bad(`“${k}” isn’t a valid ${kind === 'env' ? 'variable' : 'header'} name`);
    if (v === null) {
      await forgetSecret(out[k]);
      delete out[k];
      continue;
    }
    const value = secretValue(v, k);
    if (value === undefined) continue;
    // A fresh entry name each time: Windows treats credential names case-insensitively, so API_KEY and api_key (or
    // a server renamed to another's old name) would otherwise share one entry and overwrite or delete each other.
    out[k] = await replaceSecret(out[k], `mcp:${server}:${kind}:${k}:${randomBytes(4).toString('hex')}`, value);
  }
  return Object.keys(out).length ? out : undefined;
}

/**
 * `fixed` carries what only the catalog decides (tool tiers, tools that always ask, where it came from); a hand edit
 * keeps the stored ones.
 */
export async function saveMcpServer(
  input: McpServerInput,
  originalName?: string,
  fixed?: Pick<McpServerConfig, 'toolTiers' | 'alwaysAsk' | 'catalog'>,
): Promise<McpServerInfo> {
  const prev = originalName ? config.mcp.servers.find((s) => s.name === originalName) : undefined;
  if (originalName && !prev) throw fail(404, 'Unknown MCP server');
  const merged = { ...(prev ? mcpInfo(prev) : {}), ...Object.fromEntries(Object.entries(input).filter(([, v]) => v !== undefined)) } as McpServerInput;
  const name = text(merged.name, 'Name', { required: true })!;
  if (!MCP_NAME.test(name)) throw bad('Use letters, numbers, spaces, dots or dashes for the name');
  if (config.mcp.servers.some((s) => s !== prev && s.name.toLowerCase() === name.toLowerCase())) throw bad(`There is already a server called ${name}`);
  const clash = config.mcp.servers.find((s) => s !== prev && mcpToolKey(s.name) === mcpToolKey(name));
  if (clash) throw bad(`“${name}” is too close to the existing server “${clash.name}” (their tools would share names). Pick another name.`);
  const transport = merged.transport === 'http' ? 'http' : 'stdio';

  const cfg: McpServerConfig = { name, enabled: merged.enabled !== false };
  if (transport === 'http') {
    cfg.url = webUrl(merged.url, 'Server URL');
    if (!cfg.url) throw bad('Server URL is required');
    cfg.headers = await mergeVars(name, 'header', prev?.headers, input.headers);
  } else {
    cfg.command = text(merged.command, 'Command', { required: true, max: 500 });
    const args = merged.args ?? [];
    if (!Array.isArray(args) || args.length > 60 || args.some((a) => typeof a !== 'string' || a.length > 1000)) throw bad('Arguments are invalid');
    cfg.args = args;
    cfg.env = await mergeVars(name, 'env', prev?.env, input.env);
  }
  const ps = merged.profiles ?? [];
  if (!Array.isArray(ps) || ps.some((p) => !getProfile(p))) throw bad('Unknown profile in the server’s profile list');
  if (ps.length) cfg.profiles = [...new Set(ps)];
  if (prev?.defaultTier) cfg.defaultTier = prev.defaultTier;
  // The catalog's list of read-only tools describes the program it installed. A hand edit that points the server at
  // something else (another address, command or package) leaves that list behind; tools that always ask stay.
  const sameProgram =
    !!prev &&
    (transport === 'http'
      ? !!prev.url && prev.url === cfg.url
      : !!prev.command && prev.command === cfg.command && catalogArgsKept(prev.catalog, prev.args ?? [], cfg.args ?? []));
  const keepCatalog = !!fixed || sameProgram;
  const toolTiers = fixed?.toolTiers ?? (keepCatalog ? prev?.toolTiers : undefined);
  if (toolTiers && Object.keys(toolTiers).length) cfg.toolTiers = toolTiers;
  const alwaysAsk = fixed?.alwaysAsk ?? prev?.alwaysAsk;
  if (alwaysAsk?.length) cfg.alwaysAsk = alwaysAsk;
  const catalog = fixed?.catalog ?? (keepCatalog ? prev?.catalog : undefined);
  if (catalog) cfg.catalog = catalog;
  else if (prev?.catalog) log.info(`MCP server ${name} no longer matches its catalog entry; its tools now ask unless the server marks them read-only`);
  // Switching transport: drop the other side's stored values.
  if (prev && transport === 'http') for (const v of Object.values(prev.env ?? {})) await forgetSecret(v);
  if (prev && transport === 'stdio') for (const v of Object.values(prev.headers ?? {})) await forgetSecret(v);

  if (prev) config.mcp.servers[config.mcp.servers.indexOf(prev)] = cfg;
  else config.mcp.servers.push(cfg);
  commit();
  void applyMcpServer(cfg, originalName).then(() => publish());
  log.info(`MCP server ${name} ${prev ? 'updated' : 'added'}`);
  return mcpInfo(cfg);
}

/** A hand edit of a catalog server's arguments keeps the catalog's own ones (the package and its version) in front. */
function catalogArgsKept(catalog: string | undefined, before: string[], after: string[]): boolean {
  const fixedArgs = catalog ? catalogFixedArgs(catalog) : null;
  if (fixedArgs) return fixedArgs.every((a, i) => after[i] === a);
  return before.length === after.length && before.every((a, i) => after[i] === a);
}

/** Add a server from the one-click catalog: only its keys are asked for; command, version and tool tiers come from the catalog. */
export async function installCatalogServer(id: string, input: McpCatalogInstall): Promise<McpServerInfo> {
  const plan = planInstall(id, input ?? { values: {} });
  const want = text(input?.name, 'Name') ?? plan.def.name;
  const taken = new Set(config.mcp.servers.map((s) => mcpToolKey(s.name)));
  let name = want;
  for (let n = 2; taken.has(mcpToolKey(name)); n++) name = `${want} ${n}`;
  const body: McpServerInput = {
    name,
    transport: plan.transport,
    enabled: true,
    profiles: input?.profiles ?? [],
    ...(plan.transport === 'stdio' ? { command: plan.command, args: plan.args, env: plan.env } : { url: plan.url, headers: plan.headers }),
  };
  return saveMcpServer(body, undefined, { toolTiers: plan.toolTiers, alwaysAsk: plan.alwaysAsk, catalog: plan.def.id });
}

export function mcpCatalog() {
  return catalogEntries(config.mcp.servers.map(mcpInfo));
}

export async function deleteMcpServer(name: string): Promise<void> {
  const s = config.mcp.servers.find((x) => x.name === name);
  if (!s) throw fail(404, 'Unknown MCP server');
  config.mcp.servers.splice(config.mcp.servers.indexOf(s), 1);
  await removeMcpServer(name);
  for (const v of [...Object.values(s.env ?? {}), ...Object.values(s.headers ?? {})]) await forgetSecret(v);
  commit();
}
