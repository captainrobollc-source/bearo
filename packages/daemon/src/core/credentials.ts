import type { CredentialKey, CredentialStatus, CredentialTest } from '@dot/shared';
import { randomInt } from 'node:crypto';
import { hub } from './hub.js';
import { logger } from './log.js';
import { errMsg } from './util.js';
import { keychainDelete, keychainGet, keychainSet, registerSecret } from './vault.js';
import { ebayCheck, isSandboxKey } from '../connectors/ebay.js';
import { isOllama, ollamaModels, serverRoot } from '../llm/ollama.js';

/**
 * API keys and service credentials the user can enter in the Control Center.
 *
 * Values are stored in the OS keychain (service "dot-clone", account "env:<KEY>"),
 * applied to process.env at boot and on change (they take precedence over .env),
 * registered for redaction, and never sent back to the UI or to a model.
 */

const log = logger('credentials');

interface Def {
  key: CredentialKey;
  label: string;
  group: CredentialStatus['group'];
  secret: boolean;
  placeholder: string;
  help: string | null;
  helpUrl: string | null;
  validate?: (v: string) => string | null;
  /** Tidies what was typed before it's checked and saved. */
  normalize?: (v: string) => Promise<string>;
}

const DEFS: Def[] = [
  {
    key: 'ANTHROPIC_API_KEY',
    label: 'Anthropic API key',
    group: 'llm',
    secret: true,
    placeholder: 'sk-ant-…',
    help: 'Claude models. Used first when set.',
    helpUrl: 'https://console.anthropic.com/settings/keys',
  },
  {
    key: 'OPENAI_API_KEY',
    label: 'OpenAI API key',
    group: 'llm',
    secret: true,
    placeholder: 'sk-…',
    help: 'GPT models, embeddings for memory search, and Whisper voice transcription.',
    helpUrl: 'https://platform.openai.com/api-keys',
  },
  {
    key: 'GEMINI_API_KEY',
    label: 'Google Gemini API key',
    group: 'llm',
    secret: true,
    placeholder: 'AIza…',
    help: 'Gemini models and embeddings.',
    helpUrl: 'https://aistudio.google.com/apikey',
  },
  {
    key: 'LOCAL_LLM_BASE_URL',
    label: 'Local model server',
    group: 'llm',
    secret: false,
    placeholder: 'http://127.0.0.1:1234/v1',
    help: 'Any OpenAI-compatible server: LM Studio, vLLM, llama.cpp, or Ollama on another computer.',
    helpUrl: null,
    validate: (v) => (/^https?:\/\/[^\s]+$/i.test(v) ? null : 'Enter an http(s) URL, e.g. http://127.0.0.1:1234/v1'),
    normalize: async (v) => {
      let u = v.replace(/\/+$/, '');
      if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(u)) u = `http://${u}`;
      // Ollama's own address (as its docs and app show it) has no /v1: Clara uses its root plus /v1.
      return (await isOllama(u, true)) ? `${serverRoot(u)}/v1` : u;
    },
  },
  {
    key: 'LOCAL_LLM_MODEL',
    label: 'Local model name',
    group: 'llm',
    secret: false,
    placeholder: 'qwen3.5:9b',
    help: 'Model id served by the local server.',
    helpUrl: null,
  },
  {
    key: 'GOOGLE_CLIENT_ID',
    label: 'Google OAuth client ID',
    group: 'google',
    secret: false,
    placeholder: '1234…apps.googleusercontent.com',
    help: 'A "Desktop app" OAuth client with the Gmail and Calendar APIs enabled (see README → Google).',
    helpUrl: 'https://console.cloud.google.com/apis/credentials',
    validate: (v) => (/\.apps\.googleusercontent\.com$/.test(v) ? null : 'Client IDs end in .apps.googleusercontent.com'),
  },
  {
    key: 'GOOGLE_CLIENT_SECRET',
    label: 'Google OAuth client secret',
    group: 'google',
    secret: true,
    placeholder: 'GOCSPX-…',
    help: null,
    helpUrl: null,
  },
  {
    key: 'MS_CLIENT_ID',
    label: 'Microsoft app (client) ID',
    group: 'microsoft',
    secret: false,
    placeholder: '00000000-0000-0000-0000-000000000000',
    help: 'From your app in Microsoft Entra → App registrations, with the redirect URI http://127.0.0.1:7420/oauth/microsoft/callback under "Mobile and desktop applications" (see README → Outlook).',
    helpUrl: 'https://entra.microsoft.com/#view/Microsoft_AAD_RegisteredApps/ApplicationsListBlade',
    validate: (v) => (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v) ? null : 'An app (client) ID looks like 00000000-0000-0000-0000-000000000000'),
  },
  {
    key: 'MS_CLIENT_SECRET',
    label: 'Microsoft client secret (optional)',
    group: 'microsoft',
    secret: true,
    placeholder: 'Only for apps registered as "Web"',
    help: 'Leave empty for a "Mobile and desktop" app, which needs no secret.',
    helpUrl: null,
  },
  {
    key: 'TELEGRAM_BOT_TOKEN',
    label: 'Telegram bot token',
    group: 'telegram',
    secret: true,
    placeholder: '123456789:AA…',
    help: 'Create a bot with @BotFather and paste its token.',
    helpUrl: 'https://t.me/BotFather',
    validate: (v) => (/^\d+:[A-Za-z0-9_-]{20,}$/.test(v) ? null : 'Bot tokens look like 123456789:AA…'),
  },
  {
    key: 'TELEGRAM_ALLOWED_CHAT_ID',
    label: 'Your Telegram chat ID',
    group: 'telegram',
    secret: false,
    placeholder: '123456789',
    help: 'The only chat the bot will answer; everyone else is silently ignored. Message your bot, then use "Find my chat ID".',
    helpUrl: null,
    validate: (v) => (/^-?\d{3,20}$/.test(v) ? null : 'Chat IDs are numbers'),
  },
  {
    key: 'EBAY_CLIENT_ID',
    label: 'eBay App ID (Client ID)',
    group: 'ebay',
    secret: false,
    placeholder: 'YourName-AppName-PRD-…',
    help: 'From your Production keyset at developer.ebay.com → Application Keys. Lets Clara search eBay listings and prices (read-only).',
    helpUrl: 'https://developer.ebay.com/my/keys',
    validate: (v) => (isSandboxKey(v) ? SANDBOX : /\s/.test(v) || v.length < 10 ? 'App IDs look like YourName-AppName-PRD-1a2b3c4d5-6e7f8a9b' : null),
  },
  {
    key: 'EBAY_CLIENT_SECRET',
    label: 'eBay Cert ID (Client Secret)',
    group: 'ebay',
    secret: true,
    placeholder: 'PRD-…',
    help: null,
    helpUrl: null,
    validate: (v) => (isSandboxKey(v) ? SANDBOX : /\s/.test(v) || v.length < 10 ? 'Cert IDs look like PRD-1a2b3c4d5e6f-…' : null),
  },
];

const SANDBOX = 'That’s a Sandbox key, which only sees eBay’s test listings. Use the Production keyset instead.';

const account = (key: string) => `dot-clone/env:${key}`;
/** Values that came from .env / the environment before anything was saved in the app. */
const fromEnv = new Map<string, string>();
const fromApp = new Set<string>();

function def(key: string): Def {
  const d = DEFS.find((x) => x.key === key);
  if (!d) throw Object.assign(new Error(`Unknown credential ${key}`), { status: 404 });
  return d;
}

/** Boot: overlay keychain-saved credentials on top of .env. */
export async function loadCredentials() {
  for (const d of DEFS) {
    const envValue = process.env[d.key];
    if (envValue) fromEnv.set(d.key, envValue);
    try {
      const saved = await keychainGet(account(d.key));
      if (saved) {
        process.env[d.key] = saved;
        fromApp.add(d.key);
      }
    } catch (e) {
      log.warn(`could not read ${d.key} from the keychain`, errMsg(e));
    }
    const v = process.env[d.key];
    if (d.secret && v) registerSecret(v);
  }
  if (fromApp.size) log.info(`loaded ${fromApp.size} credential${fromApp.size === 1 ? '' : 's'} saved in the app`);
}

function mask(v: string) {
  return v.length <= 8 ? '••••' : `••••${v.slice(-4)}`;
}

export function credentialStatus(key: CredentialKey): CredentialStatus {
  const d = def(key);
  const v = process.env[d.key] ?? '';
  return {
    key: d.key,
    label: d.label,
    group: d.group,
    secret: d.secret,
    set: !!v,
    source: !v ? null : fromApp.has(d.key) ? 'app' : 'env',
    display: !v ? null : d.secret ? mask(v) : v,
    placeholder: d.placeholder,
    help: d.help,
    helpUrl: d.helpUrl,
  };
}

export function listCredentials(): CredentialStatus[] {
  return DEFS.map((d) => credentialStatus(d.key));
}

/** Is a value set for this key (saved in the app or from .env)? */
export const hasCredential = (key: string) => !!process.env[def(key).key];

/** The current value, for packing into a partner invite. It reaches the page only inside the invite file you asked for. */
export const credentialValue = (key: string): string | null => process.env[def(key).key] || null;

/** Tidy and check a value the way saving it would, without saving it. */
export async function checkCredentialValue(key: string, raw: string): Promise<string> {
  const d = def(key);
  let value = raw.trim();
  if (!value || value.length > 4000 || /[\r\n]/.test(value)) throw Object.assign(new Error('That value doesn’t look right.'), { status: 400 });
  if (d.normalize) value = await d.normalize(value);
  const problem = d.validate?.(value);
  if (problem) throw Object.assign(new Error(problem), { status: 400 });
  return value;
}

export async function saveCredential(key: string, raw: string): Promise<CredentialStatus> {
  const d = def(key);
  let value = raw.trim();
  if (!value) throw Object.assign(new Error('Enter a value (or use Remove to clear it).'), { status: 400 });
  if (value.length > 4000 || /[\r\n]/.test(value)) throw Object.assign(new Error('That value doesn’t look right.'), { status: 400 });
  if (d.normalize) value = await d.normalize(value);
  const problem = d.validate?.(value);
  if (problem) throw Object.assign(new Error(problem), { status: 400 });
  const where = await keychainSet(account(d.key), value);
  if (where === 'file') log.warn(`${d.key} saved to data/secrets.json (OS keychain unavailable)`);
  if (d.secret) registerSecret(value);
  process.env[d.key] = value;
  fromApp.add(d.key);
  log.info(`${d.key} updated from the Control Center`);
  hub.emit('credentials.changed', d.key);
  const st = credentialStatus(d.key);
  hub.send({ type: 'credential', credential: st });
  return st;
}

export async function clearCredential(key: string): Promise<CredentialStatus> {
  const d = def(key);
  await keychainDelete(account(d.key));
  fromApp.delete(d.key);
  const envValue = fromEnv.get(d.key);
  if (envValue) process.env[d.key] = envValue;
  else delete process.env[d.key];
  log.info(`${d.key} removed from the app${envValue ? ' (falling back to .env)' : ''}`);
  hub.emit('credentials.changed', d.key);
  const st = credentialStatus(d.key);
  hub.send({ type: 'credential', credential: st });
  return st;
}

// ─── live checks (free endpoints: model lists / getMe) ──────────────────────

async function probe(url: string, init: RequestInit, describe: (j: unknown) => string): Promise<CredentialTest> {
  try {
    const res = await fetch(url, { ...init, signal: AbortSignal.timeout(12_000) });
    if (res.ok) return { ok: true, message: describe(await res.json().catch(() => null)) };
    const body = await res.text().catch(() => '');
    let detail = '';
    try {
      const j = JSON.parse(body) as { error?: { message?: string } | string; description?: string };
      detail = typeof j.error === 'string' ? j.error : (j.error?.message ?? j.description ?? '');
    } catch {
      /* not json */
    }
    const why = res.status === 401 || res.status === 403 ? 'Key was rejected' : `HTTP ${res.status}`;
    // A 4xx is about the request (Gemini answers a bad key with 400, Telegram with 404); timeouts, rate limits and
    // server trouble say nothing about the key.
    const rejected = res.status >= 400 && res.status < 500 && res.status !== 408 && res.status !== 429;
    return { ok: false, message: `${why}${detail ? `: ${detail.slice(0, 160)}` : ''}`, rejected };
  } catch (e) {
    return { ok: false, message: `Couldn’t reach the service: ${errMsg(e).slice(0, 160)}` };
  }
}

const count = (j: unknown) => {
  const arr = (j as { data?: unknown[]; models?: unknown[] } | null)?.data ?? (j as { models?: unknown[] } | null)?.models;
  return Array.isArray(arr) ? `Key works — ${arr.length} models available` : 'Key works';
};

export async function testCredential(key: string): Promise<CredentialTest> {
  const d = def(key);
  const v = process.env[d.key] ?? '';
  if (!v) return { ok: false, message: 'Not set' };
  switch (d.key) {
    case 'ANTHROPIC_API_KEY':
      return probe(`${process.env.ANTHROPIC_BASE_URL || 'https://api.anthropic.com'}/v1/models?limit=100`, { headers: { 'x-api-key': v, 'anthropic-version': '2023-06-01' } }, count);
    case 'OPENAI_API_KEY':
      return probe(`${(process.env.OPENAI_BASE_URL || 'https://api.openai.com/v1').replace(/\/+$/, '')}/models`, { headers: { authorization: `Bearer ${v}` } }, count);
    case 'GEMINI_API_KEY':
      return probe('https://generativelanguage.googleapis.com/v1beta/models?pageSize=200', { headers: { 'x-goog-api-key': v } }, count);
    case 'LOCAL_LLM_BASE_URL':
      if (await isOllama(v, true)) {
        const models = await ollamaModels(serverRoot(v)).catch(() => []);
        const tools = models.filter((m) => m.tools && !m.embeddingOnly).length;
        return { ok: true, message: `Ollama is running: ${models.length} model${models.length === 1 ? '' : 's'}, ${tools} of them can use tools` };
      }
      return probe(`${v.replace(/\/+$/, '')}/models`, { headers: { authorization: `Bearer ${process.env.LOCAL_LLM_API_KEY || 'local'}` } }, (j) =>
        count(j).replace('Key works', 'Server reachable'),
      );
    case 'LOCAL_LLM_MODEL': {
      const base = process.env.LOCAL_LLM_BASE_URL ?? '';
      if (!base || !(await isOllama(base, true))) return { ok: true, message: 'Saved' };
      const m = (await ollamaModels(serverRoot(base)).catch(() => [])).find((x) => x.name === v || x.name === `${v}:latest`);
      if (!m) return { ok: false, message: `Ollama has no model “${v}”. Download it from the Ollama card, or run: ollama pull ${v}` };
      return m.tools ? { ok: true, message: 'Ollama has this model' } : { ok: false, message: 'Ollama has this model, but it can’t use tools, so Clara’s agent can’t work with it. Pick one that can.' };
    }
    case 'TELEGRAM_BOT_TOKEN':
      return probe(`https://api.telegram.org/bot${v}/getMe`, {}, (j) => {
        const u = (j as { result?: { username?: string } } | null)?.result?.username;
        return u ? `Connected to @${u}` : 'Token works';
      });
    case 'GOOGLE_CLIENT_ID':
      return { ok: true, message: process.env.GOOGLE_CLIENT_SECRET ? 'Ready — add Google accounts in Connections' : 'Now add the client secret' };
    case 'GOOGLE_CLIENT_SECRET':
      return { ok: true, message: process.env.GOOGLE_CLIENT_ID ? 'Ready — add Google accounts in Connections' : 'Now add the client ID' };
    case 'MS_CLIENT_ID':
      return { ok: true, message: 'Ready — add Outlook accounts in Connections' };
    case 'MS_CLIENT_SECRET':
      return { ok: true, message: process.env.MS_CLIENT_ID ? 'Saved' : 'Now add the app (client) ID' };
    case 'TELEGRAM_ALLOWED_CHAT_ID':
      return { ok: true, message: process.env.TELEGRAM_BOT_TOKEN ? 'Bot is locked to this chat' : 'Now add the bot token' };
    case 'EBAY_CLIENT_ID':
    case 'EBAY_CLIENT_SECRET':
      return ebayCheck();
    default:
      return { ok: true, message: 'Saved' };
  }
}

// ─── linking your Telegram chat with a code (setup) ─────────────────────────

let link: { code: string; bot: string; at: number } | null = null;
const LINK_FOR = 30 * 60_000;

async function telegramCall<T>(method: string, body: Record<string, unknown>): Promise<T> {
  const token = process.env.TELEGRAM_BOT_TOKEN;
  if (!token) throw Object.assign(new Error('Add the bot token first.'), { status: 400 });
  const res = await fetch(`https://api.telegram.org/bot${token}/${method}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(12_000),
  });
  const j = (await res.json().catch(() => ({ ok: false, description: `HTTP ${res.status}` }))) as { ok: boolean; description?: string; result?: T };
  if (!j.ok) throw Object.assign(new Error(res.status === 401 ? 'Telegram didn’t accept that bot token.' : (j.description ?? 'Telegram error')), { status: 502 });
  return j.result as T;
}

/**
 * Start linking: a 6-digit code to send to the bot. Whoever sends it is the person looking at this screen, so their
 * chat becomes the only one the bot answers. Only while the bot isn't running yet (it needs no chat ID to link).
 */
export async function startTelegramLink(): Promise<{ bot: string; code: string; url: string }> {
  if (process.env.TELEGRAM_ALLOWED_CHAT_ID) throw Object.assign(new Error('Your chat is already linked. Remove the chat ID in Settings to link another.'), { status: 409 });
  const me = await telegramCall<{ username: string }>('getMe', {});
  if (!link || link.bot !== me.username || Date.now() - link.at > LINK_FOR) link = { code: String(randomInt(100000, 1000000)), bot: me.username, at: Date.now() };
  return { bot: link.bot, code: link.code, url: `https://t.me/${link.bot}?start=${link.code}` };
}

/** Has the code arrived? If so, lock the bot to that chat and say hello there. */
export async function checkTelegramLink(): Promise<{ linked: boolean; name: string | null }> {
  if (process.env.TELEGRAM_ALLOWED_CHAT_ID) return { linked: true, name: null };
  const l = link;
  if (!l || Date.now() - l.at > LINK_FOR) throw Object.assign(new Error('The code ran out. Start again.'), { status: 410 });
  const updates = await telegramCall<Array<{ update_id: number; message?: { text?: string; chat: { id: number; type: string; first_name?: string; last_name?: string; username?: string } } }>>(
    'getUpdates',
    { timeout: 0, limit: 100, allowed_updates: ['message'] },
  );
  // Everything fetched is marked read: messages from before the link are dropped anyway, and a bot with a backlog of
  // over 100 (or someone flooding it) can't bury the code. Marking read also keeps the code out of Clara's chat.
  const markRead = () =>
    updates.length ? telegramCall('getUpdates', { offset: updates[updates.length - 1]!.update_id + 1, timeout: 0, limit: 1 }).catch(() => {}) : Promise.resolve();
  const hit = updates.find((u) => u.message?.chat.type === 'private' && (u.message.text ?? '').replace(/^\/start\s*/, '').trim() === l.code);
  if (!hit) {
    await markRead();
    return { linked: false, name: null };
  }
  // Two checks at once: only the first links.
  if (link !== l) return { linked: !!process.env.TELEGRAM_ALLOWED_CHAT_ID, name: null };
  link = null;
  const chat = hit.message!.chat;
  // Marked read first: saving the chat starts the bot, which would otherwise read the code as a message to Clara.
  await markRead();
  try {
    await saveCredential('TELEGRAM_ALLOWED_CHAT_ID', String(chat.id));
  } catch (e) {
    link = l;
    throw e;
  }
  await telegramCall('sendMessage', { chat_id: chat.id, text: 'Linked! This chat is the only one I answer. Say hi any time.' }).catch(() => {});
  return { linked: true, name: [chat.first_name, chat.last_name].filter(Boolean).join(' ') || (chat.username ? `@${chat.username}` : null) };
}

/** Recent chats that messaged the bot (to find your chat id). Only works while the bot isn't polling. */
export async function telegramRecentChats(): Promise<Array<{ id: string; name: string }>> {
  const token = process.env.TELEGRAM_BOT_TOKEN;
  if (!token) throw Object.assign(new Error('Add the bot token first.'), { status: 400 });
  const res = await fetch(`https://api.telegram.org/bot${token}/getUpdates`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ timeout: 0, limit: 50, allowed_updates: ['message'] }),
    signal: AbortSignal.timeout(12_000),
  });
  const j = (await res.json()) as {
    ok: boolean;
    description?: string;
    result?: Array<{ message?: { chat: { id: number; type: string; username?: string; first_name?: string; last_name?: string; title?: string } } }>;
  };
  if (!j.ok) throw Object.assign(new Error(j.description ?? 'Telegram error'), { status: 502 });
  const chats = new Map<string, string>();
  for (const u of j.result ?? []) {
    const c = u.message?.chat;
    if (c) chats.set(String(c.id), [c.title, c.first_name, c.last_name, c.username ? `@${c.username}` : null].filter(Boolean).join(' ') || c.type);
  }
  return [...chats].map(([id, name]) => ({ id, name }));
}
