/**
 * dot CLI — `npm run dot -- <command>`
 *
 *   doctor                              check config, providers, Chrome, vault, Telegram, Google
 *   secret set <name> [--profile p]     store a secret in the OS keychain (prompted, hidden)
 *   secret set --ref keychain:svc/acct  store under an explicit keychain reference
 *   secret test <ref>                   check a reference resolves (never prints the value)
 *   secret delete <keychain:svc/acct>   remove a keychain entry
 *   telegram whoami                     show chat ids that recently messaged your bot
 *   service install|uninstall|status|start|stop
 *   open                                open the Control Center in your browser
 */
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { accountsOf, config, configExists, configPath, env, paths, secretConfigs, workspacePath } from './core/config.js';
import { keychainAvailable, keychainDelete, keychainSet, opAvailable, resolveRef } from './core/vault.js';
import { llm } from './llm/router.js';
import { googleConfigured, hasGoogleToken } from './connectors/google.js';
import { hasMicrosoftToken, microsoftConfigured } from './connectors/microsoft.js';
import { installService, serviceStatus, startService, stopService, uninstallService } from './service/install.js';

const [, , cmd, ...rest] = process.argv;

const c = {
  ok: (s: string) => console.log(`  \x1b[32m✓\x1b[0m ${s}`),
  warn: (s: string) => console.log(`  \x1b[33m!\x1b[0m ${s}`),
  bad: (s: string) => console.log(`  \x1b[31m✗\x1b[0m ${s}`),
  head: (s: string) => console.log(`\n\x1b[1m${s}\x1b[0m`),
};

function flag(name: string): string | undefined {
  const i = rest.indexOf(`--${name}`);
  return i >= 0 ? rest[i + 1] : undefined;
}
const positional = () => rest.filter((a, i) => !a.startsWith('--') && !(i > 0 && rest[i - 1]!.startsWith('--')));

/** Read a line without echoing it (falls back to piped stdin). */
function readHidden(prompt: string): Promise<string> {
  const stdin = process.stdin;
  if (!stdin.isTTY) {
    return new Promise((resolve) => {
      let buf = '';
      stdin.setEncoding('utf8');
      stdin.on('data', (d) => (buf += d));
      stdin.on('end', () => resolve(buf.replace(/\r?\n$/, '')));
    });
  }
  return new Promise((resolve, reject) => {
    process.stdout.write(prompt);
    let value = '';
    stdin.setRawMode(true);
    stdin.resume();
    stdin.setEncoding('utf8');
    const onData = (ch: string) => {
      for (const k of ch) {
        if (k === '\r' || k === '\n') {
          stdin.setRawMode(false);
          stdin.pause();
          stdin.off('data', onData);
          process.stdout.write('\n');
          return resolve(value);
        }
        if (k === '\u0003') {
          stdin.setRawMode(false);
          process.stdout.write('\n');
          return reject(new Error('cancelled'));
        }
        if (k === '\u007f' || k === '\b') value = value.slice(0, -1);
        else value += k;
      }
    };
    stdin.on('data', onData);
  });
}

function chromeCandidates(): string[] {
  if (config.browser.executablePath) return [config.browser.executablePath];
  const ch = config.browser.channel;
  if (process.platform === 'win32') {
    const roots = [process.env.PROGRAMFILES, process.env['PROGRAMFILES(X86)'], process.env.LOCALAPPDATA].filter(Boolean) as string[];
    const rel = ch === 'msedge' ? ['Microsoft', 'Edge', 'Application', 'msedge.exe'] : ['Google', 'Chrome', 'Application', 'chrome.exe'];
    return roots.map((r) => path.join(r, ...rel));
  }
  if (process.platform === 'darwin') {
    return ch === 'msedge' ? ['/Applications/Microsoft Edge.app'] : ['/Applications/Google Chrome.app', path.join(os.homedir(), 'Applications', 'Google Chrome.app')];
  }
  return ch === 'msedge' ? ['/opt/microsoft/msedge/msedge'] : ['/opt/google/chrome/chrome', '/usr/bin/google-chrome', '/usr/bin/google-chrome-stable'];
}

async function telegramCall<T>(method: string, body: Record<string, unknown> = {}): Promise<T> {
  const res = await fetch(`https://api.telegram.org/bot${env.telegramToken}/${method}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(15_000),
  });
  const j = (await res.json()) as { ok: boolean; result: T; description?: string };
  if (!j.ok) throw new Error(j.description ?? `Telegram ${method} failed`);
  return j.result;
}

async function doctor() {
  console.log(`Bearo doctor — ${os.platform()} ${os.release()}, Node ${process.versions.node}`);

  c.head('Runtime');
  const [maj, min] = process.versions.node.split('.').map(Number) as [number, number];
  if (maj > 20 || (maj === 20 && min >= 12)) c.ok(`Node ${process.versions.node}`);
  else c.bad(`Node ${process.versions.node} — need 20.12 or newer`);
  fs.existsSync(path.join(paths.webDist, 'index.html')) ? c.ok('Control Center built') : c.warn('Control Center not built — run "npm run build" (or use "npm run dev")');
  try {
    const r = await fetch(`http://127.0.0.1:${env.port}/api/session`, { signal: AbortSignal.timeout(2000) });
    r.ok ? c.ok(`Daemon answering on http://localhost:${env.port}`) : c.warn(`Port ${env.port} answered ${r.status}`);
  } catch {
    c.warn(`Daemon not running on port ${env.port} (start it with "npm start" or install the service)`);
  }

  c.head('Connections');
  c.ok(`managed in the Control Center → Connections (${workspacePath})`);
  if (configExists) c.ok(`advanced settings from ${configPath}`);
  for (const p of config.profiles) {
    const accts = (p.accounts ?? []).map((a) => `${a.type}:${a.id}${a.enabled === false ? ' (disabled)' : ''}`);
    c.ok(`profile ${p.id} (${p.name}) — ${accts.length ? accts.join(', ') : 'no accounts'}`);
  }
  c.ok(`dropzone ${config.dropzone}`);

  c.head('Language models');
  for (const p of llm.info()) {
    if (p.configured) c.ok(`${p.label}: ${p.defaultModel}${p.vision ? ' · vision' : ''}${p.embeddings ? ' · embeddings' : ''}${p.transcription ? ' · whisper' : ''}`);
    else c.warn(`${p.label}: not configured`);
  }
  if (!llm.configured()) c.bad('No provider configured — add an API key in Settings → API keys & services');

  c.head('Browser');
  const found = chromeCandidates().find((p) => fs.existsSync(p));
  found ? c.ok(`${config.browser.channel} at ${found}`) : c.bad(`Could not find ${config.browser.channel}. Install Google Chrome or set browser.executablePath in dot.config.yaml.`);

  c.head('Secrets');
  (await keychainAvailable()) ? c.ok('OS keychain available') : c.warn('OS keychain unavailable — secrets fall back to data/secrets.json');
  (await opAvailable()) ? c.ok('1Password CLI (op) found') : c.warn('1Password CLI not found (only needed for op:// references)');
  for (const p of config.profiles) {
    for (const [name, s] of Object.entries(secretConfigs(p.id))) {
      const v = await resolveRef(s.ref);
      v ? c.ok(`${p.id}.${name} resolves (${s.ref.split(':')[0]}${s.domains?.length ? ` → ${s.domains.join(', ')}` : ''})`) : c.bad(`${p.id}.${name} does not resolve (${s.ref})`);
    }
  }
  for (const a of accountsOf(config.profiles.map((p) => p.id))) {
    for (const [field, ref] of [
      ['password', a.password],
      ['token', a.token],
    ] as const) {
      if (!ref) continue;
      (await resolveRef(ref)) ? c.ok(`${a.id}.${field} resolves`) : c.bad(`${a.id}.${field} does not resolve (${ref})`);
    }
  }

  c.head('Google');
  const google = accountsOf(config.profiles.map((p) => p.id), ['gmail', 'gcal', 'gdrive']);
  if (!google.length) c.ok('No Google accounts configured');
  else if (!googleConfigured()) c.bad('Google client ID / secret missing — add them in Settings → Google sign-in');
  else
    for (const a of google) {
      (await hasGoogleToken(a.email)) ? c.ok(`${a.id} (${a.email}) authorized`) : c.warn(`${a.id} (${a.email}) not authorized — Connect it from Connections in the Control Center`);
    }

  c.head('Microsoft');
  const microsoft = accountsOf(config.profiles.map((p) => p.id), ['outlook', 'outlookcal']);
  if (!microsoft.length) c.ok('No Outlook accounts configured');
  else if (!microsoftConfigured()) c.bad('Microsoft app (client) ID missing — add it in Settings → Microsoft sign-in');
  else
    for (const a of microsoft) {
      (await hasMicrosoftToken(a.email)) ? c.ok(`${a.id} (${a.email}) authorized`) : c.warn(`${a.id} (${a.email}) not authorized — Connect it from Connections in the Control Center`);
    }

  c.head('Telegram');
  if (!env.telegramToken) c.warn('TELEGRAM_BOT_TOKEN not set (optional)');
  else {
    try {
      const me = await telegramCall<{ username: string }>('getMe');
      c.ok(`Bot @${me.username}`);
    } catch (e) {
      c.bad(`Bot token rejected: ${(e as Error).message}`);
    }
    env.telegramChatId ? c.ok(`Locked to chat id ${env.telegramChatId}`) : c.bad('TELEGRAM_ALLOWED_CHAT_ID not set — the bot stays off until it is (run "npm run dot -- telegram whoami")');
  }
  console.log('');
}

async function secret() {
  const sub = positional()[0];
  if (sub === 'set') {
    const name = positional()[1];
    const explicit = flag('ref');
    const profile = flag('profile') ?? config.defaultProfile;
    let spec: string;
    if (explicit) {
      if (!explicit.startsWith('keychain:')) throw new Error('--ref must be a keychain:service/account reference');
      spec = explicit.slice(9);
    } else {
      if (!name || !/^[a-z0-9_.-]+$/i.test(name)) throw new Error('Usage: secret set <name> [--profile <id>]   (name: letters, digits, _ . -)');
      if (!config.profiles.some((p) => p.id === profile)) throw new Error(`Unknown profile ${profile}`);
      spec = `dot-clone/${profile}.${name}`;
    }
    const value = await readHidden(`Value for keychain:${spec} (hidden): `);
    if (!value) throw new Error('Empty value — nothing stored');
    const where = await keychainSet(spec, value);
    console.log(`Stored in ${where === 'keychain' ? 'the OS keychain' : 'data/secrets.json (keychain unavailable)'} as keychain:${spec}`);
    if (!explicit) {
      console.log('\nTip: saved logins are easier to add in the Control Center → Connections.');
    }
    return;
  }
  if (sub === 'test') {
    const ref = positional()[1];
    if (!ref) throw new Error('Usage: secret test <ref>');
    const v = await resolveRef(ref);
    console.log(v ? `OK — resolves to a ${v.length}-character value` : 'Does not resolve');
    process.exitCode = v ? 0 : 1;
    return;
  }
  if (sub === 'delete') {
    const ref = positional()[1];
    if (!ref?.startsWith('keychain:')) throw new Error('Usage: secret delete keychain:service/account');
    console.log((await keychainDelete(ref.slice(9))) ? 'Deleted' : 'Not found');
    return;
  }
  throw new Error('Usage: secret set|test|delete …');
}

async function telegramWhoami() {
  if (!env.telegramToken) throw new Error('Set TELEGRAM_BOT_TOKEN in .env first.');
  const updates = await telegramCall<Array<{ message?: { chat: { id: number; type: string; username?: string; first_name?: string }; text?: string } }>>('getUpdates', {
    timeout: 0,
    limit: 50,
  }).catch((e: Error) => {
    if (/conflict/i.test(e.message)) throw new Error('The daemon is polling this bot right now. Stop it, send your bot a message, then run this again.');
    throw e;
  });
  const chats = new Map<number, string>();
  for (const u of updates) if (u.message) chats.set(u.message.chat.id, `${u.message.chat.type} ${u.message.chat.username ? `@${u.message.chat.username}` : u.message.chat.first_name ?? ''}`);
  if (!chats.size) {
    console.log('No recent messages. Send your bot any message in Telegram, then run this again.');
    return;
  }
  console.log('Chats that messaged your bot recently:');
  for (const [id, who] of chats) console.log(`  ${id}  (${who.trim()})`);
  console.log('\nPut your own id in .env as TELEGRAM_ALLOWED_CHAT_ID=<id>.');
}

function openUi() {
  const url = `http://localhost:${env.port}`;
  const [bin, args] =
    process.platform === 'win32' ? ['cmd', ['/c', 'start', '', url]] : process.platform === 'darwin' ? ['open', [url]] : ['xdg-open', [url]];
  execFile(bin as string, args as string[], { windowsHide: true });
  console.log(url);
}

async function main() {
  switch (cmd) {
    case 'doctor':
      return doctor();
    case 'secret':
      return secret();
    case 'telegram':
      if (positional()[0] === 'whoami') return telegramWhoami();
      throw new Error('Usage: telegram whoami');
    case 'service': {
      const sub = positional()[0];
      const fn = { install: installService, uninstall: uninstallService, status: serviceStatus, start: startService, stop: stopService }[sub ?? ''];
      if (!fn) throw new Error('Usage: service install|uninstall|status|start|stop');
      console.log(fn());
      return;
    }
    case 'open':
      return openUi();
    default:
      console.log(fs.readFileSync(new URL(import.meta.url), 'utf8').split('*/')[0]!.replace(/^\/\*\*\n?/, '').replace(/^ \* ?/gm, ''));
  }
}

main().catch((e) => {
  console.error(`\x1b[31m${(e as Error).message}\x1b[0m`);
  process.exit(1);
});
