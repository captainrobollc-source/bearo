/**
 * Clara daemon entrypoint: boots storage, connectors, the agent runner, heartbeat,
 * Telegram bridge, MCP servers, the dropzone watcher and the local HTTP/WS server.
 */
import http from 'node:http';
import { config, configExists, configPath, env, accountsOf, paths, VERSION, workspaceImported, workspacePath, workspaceRecovered } from './core/config.js';
import { db, dbRecovered, kvGet, kvSet } from './core/db.js';
import { hub } from './core/hub.js';
import { addLogRedactor, initLogFile, logger } from './core/log.js';
import { loadCredentials } from './core/credentials.js';
import { getSettings } from './core/settings.js';
import { errMsg } from './core/util.js';
import { preloadProfileSecrets, redact } from './core/vault.js';
import { warmOllama } from './llm/ollama.js';
import { llm, localModelInUse } from './llm/router.js';

// Tool modules register themselves on import.
import './tools/control.js';
import './tools/outreach.js';
import './tools/memory.js';
import './tools/accounts.js';
import './tools/browser.js';
import './tools/machine.js';
import './tools/trackers.js';
import './tools/drive.js';
import './tools/unifi.js';
import './tools/workspace.js';
import './tools/ebay.js';
import './tools/files.js';
import './tools/code.js';
import './skills/assignment.js';

import { runner } from './agent/runner.js';
import { heartbeat } from './agent/heartbeat.js';
import { trackers } from './trackers/index.js';
import { browser } from './browser/manager.js';
import { getTask } from './store/tasks.js';
import { connectors, vaultStatus } from './connectors/registry.js';
import { startDropzone } from './docs/ingest.js';
import { startMcp, stopMcp } from './mcp/client.js';
import { plugins } from './plugins/registry.js';
import { initPluginTests } from './plugins/testing.js';
import { moveOldFolders } from './docs/drafts.js';
import { renameOldFreshStarts } from './store/chats.js';
import { startUpdates } from './core/updates.js';
import { startReports } from './core/reports.js';
import { backfillEmbeddings } from './store/memory.js';
import { closeOrphanActivities } from './store/messages.js';
import { rules } from './store/misc.js';
import { telegram } from './telegram/bot.js';
import { allConnectors, createApp } from './server/http.js';
import { sessionToken } from './server/security.js';
import { startStatusService } from './server/status.js';
import { attachWebSocket } from './server/ws.js';
import type { ConnectorStatus } from '@dot/shared';

process.title = 'dot-daemon';
initLogFile(paths.logs);
addLogRedactor(redact);
const log = logger('dot');

process.on('unhandledRejection', (e) => log.error('unhandled rejection', e instanceof Error ? e : errMsg(e)));
process.on('uncaughtException', (e) => log.error('uncaught exception', e));

/** Disabled examples so the Memory & Rules page shows what a Tier 2 rule looks like. */
function seedRuleTemplates() {
  if (kvGet<boolean>('rules.seeded', false)) return;
  const own = [...new Set(accountsOf(config.profiles.map((p) => p.id)).map((a) => a.email).filter((e): e is string => !!e))];
  if (own.length) {
    rules.create({
      profileId: null,
      name: 'Email my own addresses',
      description: 'Send emails without asking when every recipient is one of my own configured addresses.',
      enabled: false,
      tools: ['email_send'],
      conditions: [
        { field: 'to', op: 'in', value: own },
        { field: 'cc', op: 'empty' },
        { field: 'bcc', op: 'empty' },
      ],
    });
  }
  rules.create({
    profileId: null,
    name: 'Accept invites from my school',
    description: 'Add calendar events without asking when every attendee is on my school’s domain (edit the domain first).',
    enabled: false,
    tools: ['calendar_create_event'],
    conditions: [{ field: 'attendees', op: 'domain_in', value: ['school.edu'] }],
  });
  kvSet('rules.seeded', true);
}

function registerStatusConnectors(vault: ConnectorStatus) {
  connectors.registerExtra('browser', () => {
    const sessions = browser.list();
    return {
      id: 'browser',
      kind: 'browser',
      profileId: null,
      label: `Browser (${config.browser.channel})`,
      state: 'connected',
      detail: `${sessions.length} open session${sessions.length === 1 ? '' : 's'} · window ${getSettings().browserWindowMode} · one Chrome profile per account profile`,
      lastSyncAt: null,
      authUrl: null,
      tools: [],
    };
  });
  connectors.registerExtra('dropzone', () => ({
    id: 'dropzone',
    kind: 'dropzone',
    profileId: null,
    label: 'Document dropzone',
    state: 'connected',
    detail: config.dropzone,
    lastSyncAt: null,
    authUrl: null,
    tools: [],
  }));
  connectors.registerExtra('telegram', () => telegram.status());
  connectors.registerExtra('vault', () => vault);
}

async function main() {
  log.info(`Clara ${VERSION} starting (pid ${process.pid})`);
  // Clara used to be called Bearo: its Documents folders and saved fresh-start lines take the new name.
  moveOldFolders();
  const fresh = renameOldFreshStarts();
  if (fresh) log.info(`renamed ${fresh} fresh-start line(s) from before Clara's rename`);
  await loadCredentials();
  // An install that already had a model before first-run setup existed doesn't need it. Decided before the server
  // listens, so a page that reconnects after an update never sees setup. One where setup was shown and isn't
  // finished (a key saved, then a restart) carries on with it.
  if (!kvGet<boolean>('setup.done', false) && !kvGet<boolean>('setup.started', false) && llm.configured()) kvSet('setup.done', true);
  // Learn whether the local model server is Ollama, and what its model can do (images?), before the first chat.
  void warmOllama(env.localBaseUrl, () => [localModelInUse()]).then(() => hub.send({ type: 'providers', providers: llm.info() }));
  await preloadProfileSecrets(config.profiles.map((p) => p.id));
  if (workspaceImported) log.info(configExists ? `imported profiles and accounts from ${configPath} into ${workspacePath}` : `created ${workspacePath} with a "Personal" profile`);
  else if (configExists) log.info(`connections are managed in the app (${workspacePath}); profiles/accounts/mcp in ${configPath} are no longer read`);
  if (!llm.configured()) log.warn('no LLM provider configured — add an API key in Settings');
  for (const msg of [workspaceRecovered, dbRecovered]) {
    if (!msg) continue;
    log.error(msg);
    hub.notice({ level: 'warning', title: 'Clara recovered from a damaged file', body: msg });
  }

  closeOrphanActivities();
  seedRuleTemplates();
  connectors.init();
  registerStatusConnectors(await vaultStatus().catch(() => ({
    id: 'vault',
    kind: 'vault' as const,
    profileId: null,
    label: 'Secrets vault',
    state: 'error' as const,
    detail: 'Could not probe keychain / 1Password',
    lastSyncAt: null,
    authUrl: null,
    tools: [],
  })));

  hub.on('takeover.released', (e: { sessionId: string; url: string; title: string; closed?: boolean }) =>
    runner.takeoverReleased(e.sessionId, { url: e.url, title: e.title, closed: e.closed }),
  );
  hub.on('google.connected', (email: string) => {
    for (const a of accountsOf(config.profiles.map((p) => p.id), ['gmail', 'gcal', 'gdrive'])) {
      if (a.email?.toLowerCase() === email.toLowerCase()) void connectors.check(a.id);
    }
    hub.notice({ level: 'success', title: 'Google account connected', body: email });
  });
  hub.on('microsoft.connected', (email: string) => {
    for (const a of accountsOf(config.profiles.map((p) => p.id), ['outlook', 'outlookcal'])) {
      if (a.email?.toLowerCase() === email.toLowerCase()) void connectors.check(a.id);
    }
    hub.notice({ level: 'success', title: 'Microsoft account connected', body: email });
  });
  // API keys / bot token changed in Settings: everything reads them live; just refresh what depends on them.
  hub.on('credentials.changed', (key: string) => {
    if (key.startsWith('TELEGRAM_')) telegram.restart();
    hub.send({ type: 'providers', providers: llm.info() });
    if (key.startsWith('LOCAL_')) void warmOllama(env.localBaseUrl, () => [localModelInUse()]).then(() => hub.send({ type: 'providers', providers: llm.info() }));
    for (const c of allConnectors()) if (c.id === 'llm' || c.id === 'google-oauth' || c.kind === 'gmail' || c.kind === 'gcal' || c.kind === 'gdrive' || c.kind === 'outlook' || c.kind === 'outlookcal') hub.send({ type: 'connector', connector: c });
    hub.emit('status.dirty');
  });
  hub.on('event', (e: { type: string }) => {
    if (e.type === 'browser.session' || e.type === 'browser.closed') connectors.refreshExtra('browser');
  });

  // HTTP + WebSocket (loopback only).
  sessionToken();
  const host = ['127.0.0.1', 'localhost', '::1'].includes(env.host) ? env.host : '127.0.0.1';
  if (host !== env.host) log.warn(`DOT_HOST=${env.host} ignored — Clara only listens on loopback`);
  const server = http.createServer(createApp());
  const sockets = attachWebSocket(server);
  await new Promise<void>((resolve, reject) => {
    server.once('error', (e: NodeJS.ErrnoException) => {
      if (e.code === 'EADDRINUSE') reject(new Error(`Port ${env.port} is already in use — is Clara already running? (set DOT_PORT to change it)`));
      else reject(e);
    });
    server.listen(env.port, host, () => resolve());
  });
  log.info(`Control Center: http://localhost:${env.port}`);

  // Plugins first, so tasks resumed by the runner find their tools.
  await plugins.start().catch((e) => log.warn('plugins failed to start', e));
  initPluginTests();
  startStatusService();
  runner.start();
  heartbeat.start();
  trackers.start();
  telegram.start();
  startUpdates();
  await startReports().catch((e) => log.warn('error reports failed to start', e));
  startDropzone();
  void startMcp().catch((e) => log.warn('MCP start failed', e));
  void connectors.checkAll();
  const embedTimer = setInterval(() => void backfillEmbeddings().catch(() => undefined), 10 * 60_000);
  embedTimer.unref();
  // A background task's tab closes half an hour after it ends; a chat's stays for six hours, so "keep going" can
  // carry on where it left off.
  const tabTimer = setInterval(
    () =>
      browser.sweep((id) => {
        const t = getTask(id);
        if (!t) return true;
        if (t.status !== 'done' && t.status !== 'failed' && t.status !== 'cancelled') return false;
        return !t.foreground || Date.now() - t.updatedAt > 6 * 3600_000;
      }),
    10 * 60_000,
  );
  tabTimer.unref();
  setTimeout(() => void backfillEmbeddings().catch(() => undefined), 30_000).unref();

  let stopping = false;
  const shutdown = async (why: string) => {
    if (stopping) return;
    stopping = true;
    log.info(`shutting down (${why})`);
    const force = setTimeout(() => process.exit(0), 8000);
    force.unref();
    try {
      heartbeat.stop();
      trackers.stop();
      telegram.stop();
      sockets.close();
      server.close();
      await stopMcp().catch(() => undefined);
      await plugins.stop().catch(() => undefined);
      await browser.shutdown();
      db.close();
    } catch (e) {
      log.warn('shutdown error', e);
    }
    process.exit(0);
  };
  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
  process.on('message', (m) => m === 'shutdown' && void shutdown('supervisor'));
  // Started by the supervisor: if it goes away (service stopped, task killed), follow it.
  if (process.send) process.on('disconnect', () => void shutdown('supervisor gone'));
}

main().catch((e) => {
  log.error(`failed to start: ${errMsg(e)}`);
  process.exit(e instanceof Error && /already in use/.test(e.message) ? 3 : 1);
});
