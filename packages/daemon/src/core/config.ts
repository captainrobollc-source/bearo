import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import YAML from 'yaml';

/** Repo root (works from src/ under tsx and from dist/ after build). */
export const ROOT = path.resolve(fileURLToPath(new URL('../../../../', import.meta.url)));
export const VERSION = '0.1.0';

const envFile = process.env.DOT_ENV_FILE || path.join(ROOT, '.env');
if (fs.existsSync(envFile)) {
  try {
    process.loadEnvFile(envFile);
  } catch (e) {
    console.error(`Could not load ${envFile}:`, e);
  }
}

export function expandHome(p: string): string {
  if (!p) return p;
  if (p === '~') return os.homedir();
  if (p.startsWith('~/') || p.startsWith('~\\')) return path.join(os.homedir(), p.slice(2));
  return p;
}

const resolvePath = (p: string, base = ROOT) => path.resolve(base, expandHome(p));

// ─── Config shapes (dot.config.yaml) ────────────────────────────────────────

export type AccountType = 'gmail' | 'imap' | 'gcal' | 'caldav' | 'canvas' | 'gdrive' | 'outlook' | 'outlookcal' | 'unifi';

export interface AccountConfig {
  id: string;
  type: AccountType;
  label?: string;
  /** gmail/gcal/gdrive: the Google account; outlook/outlookcal: the Microsoft account; imap: From address. */
  email?: string;
  /** Mail tone/signature used when drafting from this account. */
  signature?: string;
  tone?: string;
  /** imap/smtp */
  imap?: { host: string; port?: number; secure?: boolean };
  smtp?: { host: string; port?: number; secure?: boolean };
  username?: string;
  /** Secret reference: env:NAME | keychain:service/account | op://vault/item/field */
  password?: string;
  /** gcal: calendar ids to watch (default ["primary"]); caldav: calendar display names (default all). */
  calendars?: string[];
  /** caldav server, e.g. https://caldav.icloud.com */
  serverUrl?: string;
  /** canvas: the school's Canvas address; unifi: the console's address on your network (none = through unifi.ui.com) */
  baseUrl?: string;
  /** canvas: access token; unifi: API key (secret references, like password) */
  token?: string;
  enabled?: boolean;
}

/**
 * The account a tool call names. Models often give a near miss ("canvas" for "canvas-ilearn", an address or a label),
 * so after the exact id this accepts the id, label or address in any case, then the account type or the start of the
 * id, each only when exactly one account fits. Only accounts in the list (already scoped to the task) can match.
 */
export function findAccountByName<T extends { cfg: AccountConfig }>(list: T[], name: string): T | undefined {
  const exact = list.find((x) => x.cfg.id === name);
  if (exact) return exact;
  const n = name.trim().toLowerCase();
  if (!n) return undefined;
  const same = list.filter((x) => [x.cfg.id, x.cfg.label, x.cfg.email].some((v) => v?.trim().toLowerCase() === n));
  if (same.length === 1) return same[0];
  if (same.length > 1) return undefined;
  const near = list.filter((x) => x.cfg.type === n || x.cfg.id.toLowerCase().startsWith(`${n}-`));
  return near.length === 1 ? near[0] : undefined;
}

export interface SecretConfig {
  /** env:NAME | keychain:service/account | op://vault/item/field */
  ref: string;
  /** Username or email that goes with this password (plain text, or an op:// reference). */
  username?: string;
  /** Hostnames where the browser may auto-fill this secret without approval. */
  domains?: string[];
}

export interface ProfileConfig {
  id: string;
  name: string;
  color?: string;
  description?: string;
  accounts?: AccountConfig[];
  /** Secret name -> reference. Names are shown to the agent; values never are. */
  secrets?: Record<string, string | SecretConfig>;
  browser?: { userDataDir?: string; startUrl?: string };
}

export interface McpServerConfig {
  name: string;
  /** stdio transport */
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  /** streamable HTTP transport */
  url?: string;
  headers?: Record<string, string>;
  /** Restrict to these profiles (omit = all). */
  profiles?: string[];
  /** Tier for tools without readOnlyHint (default 3). */
  defaultTier?: 1 | 3;
  /** Per-tool overrides. */
  toolTiers?: Record<string, 1 | 3>;
  /** Tools a custom rule may never pre-approve ("*" = all of them). */
  alwaysAsk?: string[];
  /** The one-click catalog entry it was added from. */
  catalog?: string;
  enabled?: boolean;
}

export interface DotConfig {
  defaultProfile: string;
  dataDir: string;
  dropzone: string;
  profiles: ProfileConfig[];
  mcp: { servers: McpServerConfig[] };
  machine: { allowedRoots: string[]; shell: boolean };
  browser: {
    channel: 'chrome' | 'msedge' | 'chromium';
    executablePath?: string;
    width: number;
    height: number;
  };
  userName: string;
  timezone: string;
}

export const PALETTE = ['#10A37F', '#3B82F6', '#A855F7', '#F59E0B', '#EC4899', '#14B8A6'];

/**
 * Profiles, accounts, saved logins and MCP servers are managed from the Control Center and
 * stored in data/workspace.json (secrets themselves live in the OS keychain). On first run
 * anything defined in dot.config.yaml is imported once; after that the app is the source of truth.
 */
interface WorkspaceFile {
  version: 1;
  defaultProfile: string;
  profiles: ProfileConfig[];
  mcpServers: McpServerConfig[];
}

function normalizeProfiles(profiles: ProfileConfig[]) {
  profiles.forEach((p, i) => {
    if (!/^[a-z0-9][a-z0-9_-]*$/i.test(p.id)) throw new Error(`Invalid profile id "${p.id}"`);
    p.color ??= PALETTE[i % PALETTE.length];
    p.accounts ??= [];
    p.secrets ??= {};
  });
  const ids = new Set<string>();
  for (const p of profiles)
    for (const a of p.accounts ?? []) {
      if (ids.has(a.id)) throw new Error(`Duplicate account id "${a.id}"`);
      ids.add(a.id);
    }
}

function loadConfig(): { config: DotConfig; path: string; exists: boolean; workspacePath: string; imported: boolean; recovered: string | null } {
  const cfgPath = resolvePath(process.env.DOT_CONFIG || 'dot.config.yaml');
  let raw: Partial<DotConfig> & { profiles?: ProfileConfig[] } = {};
  const exists = fs.existsSync(cfgPath);
  if (exists) {
    raw = (YAML.parse(fs.readFileSync(cfgPath, 'utf8')) ?? {}) as typeof raw;
  }
  const dataDir = resolvePath(process.env.DOT_DATA_DIR || raw.dataDir || 'data');
  fs.mkdirSync(dataDir, { recursive: true });

  const workspacePath = path.join(dataDir, 'workspace.json');
  let ws: WorkspaceFile | null = null;
  let recovered: string | null = null;
  const read = (p: string) => {
    const v = JSON.parse(fs.readFileSync(p, 'utf8').replace(/^﻿/, '')) as WorkspaceFile;
    if (!v || typeof v !== 'object' || !Array.isArray(v.profiles)) throw new Error('not a workspace file');
    return v;
  };
  if (fs.existsSync(workspacePath)) {
    try {
      ws = read(workspacePath);
    } catch (e) {
      // A damaged file (edited by hand, a disk error) would stop Clara from starting at all: keep it aside, and
      // carry on from the last good copy if there is one.
      const aside = `${workspacePath}.damaged-${Date.now()}`;
      try {
        fs.renameSync(workspacePath, aside);
      } catch {
        /* leave it */
      }
      try {
        ws = read(`${workspacePath}.bak`);
        recovered = `workspace.json couldn't be read (${e instanceof Error ? e.message : e}); restored the last good copy. The damaged file is ${aside}.`;
      } catch {
        recovered = `workspace.json couldn't be read (${e instanceof Error ? e.message : e}) and there was no good copy, so profiles and connections start fresh. The damaged file is ${aside}.`;
      }
    }
  }
  const imported = !ws || !!recovered;
  if (!ws) {
    const profiles: ProfileConfig[] =
      raw.profiles && raw.profiles.length ? raw.profiles : [{ id: 'personal', name: 'Personal', accounts: [], secrets: {} }];
    ws = {
      version: 1,
      defaultProfile: raw.defaultProfile && profiles.some((p) => p.id === raw.defaultProfile) ? raw.defaultProfile : profiles[0]!.id,
      profiles,
      mcpServers: raw.mcp?.servers ?? [],
    };
  }
  if (!ws.profiles?.length) ws.profiles = [{ id: 'personal', name: 'Personal', accounts: [], secrets: {} }];
  normalizeProfiles(ws.profiles);

  const config: DotConfig = {
    defaultProfile: ws.profiles.some((p) => p.id === ws.defaultProfile) ? ws.defaultProfile : ws.profiles[0]!.id,
    dataDir,
    dropzone: resolvePath(process.env.DOT_DROPZONE || raw.dropzone || path.join(os.homedir(), 'DotDropzone')),
    profiles: ws.profiles,
    mcp: { servers: ws.mcpServers ?? [] },
    machine: {
      allowedRoots: (raw.machine?.allowedRoots ?? ['~/Documents', '~/Downloads', '~/Desktop']).map((r) => resolvePath(r)),
      shell: raw.machine?.shell ?? true,
    },
    browser: {
      channel: raw.browser?.channel ?? 'chrome',
      executablePath: raw.browser?.executablePath,
      width: raw.browser?.width ?? 1280,
      height: raw.browser?.height ?? 820,
    },
    userName: raw.userName ?? process.env.DOT_USER_NAME ?? os.userInfo().username,
    timezone: raw.timezone ?? Intl.DateTimeFormat().resolvedOptions().timeZone,
  };
  return { config, path: cfgPath, exists, workspacePath, imported, recovered };
}

const loaded = loadConfig();
export const config = loaded.config;
export const configPath = loaded.path;
export const configExists = loaded.exists;
export const workspacePath = loaded.workspacePath;
/** True when this boot created data/workspace.json (from dot.config.yaml or defaults). */
export const workspaceImported = loaded.imported;
/** Set when workspace.json was damaged at startup: what happened, for a notice. */
export const workspaceRecovered = loaded.recovered;

/** Persist profiles / accounts / logins / MCP servers (atomic write; the previous copy is kept as .bak). */
export function saveWorkspace() {
  const out: WorkspaceFile = {
    version: 1,
    defaultProfile: config.defaultProfile,
    profiles: config.profiles,
    mcpServers: config.mcp.servers,
  };
  const tmp = `${workspacePath}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(out, null, 2), { mode: 0o600 });
  try {
    if (fs.existsSync(workspacePath)) fs.copyFileSync(workspacePath, `${workspacePath}.bak`);
  } catch {
    /* a backup is a nice-to-have */
  }
  fs.renameSync(tmp, workspacePath);
}
if (workspaceImported) saveWorkspace();

export const paths = {
  data: config.dataDir,
  db: path.join(config.dataDir, 'dot.db'),
  files: path.join(config.dataDir, 'files'),
  logs: path.join(config.dataDir, 'logs'),
  browserProfiles: path.join(config.dataDir, 'browser-profiles'),
  tmp: path.join(config.dataDir, 'tmp'),
  token: path.join(config.dataDir, 'session.token'),
  webDist: path.join(ROOT, 'packages', 'web', 'dist'),
};

for (const d of [paths.data, paths.files, paths.logs, paths.browserProfiles, paths.tmp, config.dropzone]) {
  fs.mkdirSync(d, { recursive: true });
}
for (const p of config.profiles) fs.mkdirSync(path.join(config.dropzone, p.id), { recursive: true });

/**
 * Environment-backed settings. Credential fields are getters so keys saved from the
 * Control Center (applied to process.env at runtime) take effect without a restart.
 */
const e = (name: string, fallback = '') => process.env[name] || fallback;
export const env = {
  port: Number(process.env.DOT_PORT || 7420),
  host: process.env.DOT_HOST || '127.0.0.1',
  publicUrl: () => `http://127.0.0.1:${env.port}`,
  get anthropicKey() { return e('ANTHROPIC_API_KEY'); },
  get openaiKey() { return e('OPENAI_API_KEY'); },
  get openaiBaseUrl() { return e('OPENAI_BASE_URL', 'https://api.openai.com/v1'); },
  get geminiKey() { return e('GEMINI_API_KEY') || e('GOOGLE_API_KEY'); },
  get localBaseUrl() { return e('LOCAL_LLM_BASE_URL'); },
  get localKey() { return e('LOCAL_LLM_API_KEY', 'local'); },
  get localModel() { return e('LOCAL_LLM_MODEL', 'llama3.1'); },
  get localEmbedModel() { return e('LOCAL_EMBED_MODEL'); },
  get llmProvider() { return e('DOT_LLM_PROVIDER', 'auto'); },
  get llmModel() { return e('DOT_LLM_MODEL'); },
  get fastModel() { return e('DOT_FAST_MODEL'); },
  get embedProvider() { return e('DOT_EMBED_PROVIDER', 'auto'); },
  get googleClientId() { return e('GOOGLE_CLIENT_ID'); },
  get googleClientSecret() { return e('GOOGLE_CLIENT_SECRET'); },
  get msClientId() { return e('MS_CLIENT_ID'); },
  get msClientSecret() { return e('MS_CLIENT_SECRET'); },
  get msTenant() { return e('MS_TENANT', 'common'); },
  get telegramToken() { return e('TELEGRAM_BOT_TOKEN'); },
  get telegramChatId() { return e('TELEGRAM_ALLOWED_CHAT_ID'); },
};

export function getProfile(id: string): ProfileConfig | undefined {
  return config.profiles.find((p) => p.id === id);
}

export function profileName(id: string | null | undefined): string {
  if (!id) return 'Global';
  return getProfile(id)?.name ?? id;
}

export function accountsOf(profileIds: string[], type?: AccountType | AccountType[]): Array<AccountConfig & { profileId: string }> {
  const types = type ? (Array.isArray(type) ? type : [type]) : null;
  return config.profiles
    .filter((p) => profileIds.includes(p.id))
    .flatMap((p) => (p.accounts ?? []).map((a) => ({ ...a, profileId: p.id })))
    .filter((a) => a.enabled !== false && (!types || types.includes(a.type)));
}

export function findAccount(id: string): (AccountConfig & { profileId: string }) | undefined {
  for (const p of config.profiles) {
    const a = p.accounts?.find((x) => x.id === id);
    if (a) return { ...a, profileId: p.id };
  }
  return undefined;
}

export function secretConfigs(profileId: string): Record<string, SecretConfig> {
  const raw = getProfile(profileId)?.secrets ?? {};
  const out: Record<string, SecretConfig> = {};
  for (const [k, v] of Object.entries(raw)) out[k] = typeof v === 'string' ? { ref: v } : v;
  return out;
}

/**
 * Profiles a piece of user text explicitly references (by id or display name).
 * This is the only way a single task may span more than one profile.
 */
export function mentionedProfiles(text: string): string[] {
  const t = text.toLowerCase();
  // Names like "Personal" or "Business" are everyday words ("business hours", "a personal day"), so a bare word
  // doesn't count: it takes #name / @name, or the name used for an account ("business inbox", "personal profile").
  const NOUN = '(profile|account|accounts|email|emails|e-mail|mail|inbox|calendar|cal|canvas|drive|docs|contacts|side|stuff)';
  return config.profiles
    .filter((p) => {
      const names = new Set([p.id.toLowerCase(), p.name.toLowerCase()]);
      return [...names].some((n) => {
        const e = n.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        return (
          new RegExp(`(^|[^a-z0-9])[@#]${e}([^a-z0-9]|$)`, 'i').test(t) ||
          new RegExp(`(^|[^a-z0-9])${e}('s)?\\s+${NOUN}([^a-z0-9]|$)`, 'i').test(t)
        );
      });
    })
    .map((p) => p.id);
}
