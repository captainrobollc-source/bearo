import fs from 'node:fs';
import { spawn } from 'node:child_process';
import path from 'node:path';
import express, { type NextFunction, type Request, type Response } from 'express';
import type { InviteRequest,
  AccountInput,
  McpCatalogInstall,
  McpServerInput,
  ProfileInput,
  ProviderId,
  SavedLoginInput,
  ApprovalDecision,
  Bootstrap,
  ChatMode,
  ChatRequest,
  ConnectorStatus,
  CustomRuleInput,
  MemoryKind,
  MemoryNoteInput,
  SearchResult,
  Settings,
  SkillInput,
  SkillSource,
  ToolActivity,
} from '@dot/shared';
import { config, getProfile, paths } from '../core/config.js';
import { checkTelegramLink, clearCredential, listCredentials, saveCredential, startTelegramLink, telegramRecentChats, testCredential } from '../core/credentials.js';
import { ftsQuery, kvGet, kvSet } from '../core/db.js';
import { autoUpdates, checkForUpdates, installUpdate, setAutoUpdates, updateStatus } from '../core/updates.js';
import { reportsStatus, saveReports, sendReportNow } from '../core/reports.js';
import { exportShare, importShare, previewShare } from './share.js';
import { applyInvite, deleteInviteFile, findInvite, inviteOptions, inviteSuggestions, makeInvite, previewInvite } from './invite.js';
import { hub } from '../core/hub.js';
import { logger } from '../core/log.js';
import { getSettings, updateSettings } from '../core/settings.js';
import { errMsg, now, parseJson, truncate } from '../core/util.js';
import { redact, secretNames } from '../core/vault.js';
import { llm, NoProviderError } from '../llm/router.js';
import { listModels } from '../llm/models.js';
import { ollamaStatus, pullOllamaModel, startOllama } from '../llm/ollama.js';
import { runner } from '../agent/runner.js';
import { freshStart, handleUserMessage, rewindChat, stopForeground } from '../agent/conductor.js';
import { draftRule, validateRuleInput } from '../agent/rule-draft.js';
import { toolInfo } from '../agent/tools.js';
import { browser } from '../browser/manager.js';
import { connectors } from '../connectors/registry.js';
import { buildConsentUrl, handleCallback } from '../connectors/google.js';
import { buildMsConsentUrl, handleMsCallback } from '../connectors/microsoft.js';
import { deleteDocument, ingestBuffer } from '../docs/ingest.js';
import { mcpStatuses, reconnectMcp } from '../mcp/client.js';
import { listApprovals, publicApproval } from '../store/approvals.js';
import { plugins } from '../plugins/registry.js';
import { devKeyMatches, setDevTests, startTests, stopTests, testsSnapshot } from '../plugins/testing.js';
import { createNote, deleteNote, listNotes, search as searchMemory, updateNote } from '../store/memory.js';
import { chats, isChatMode, MAIN_CHAT } from '../store/chats.js';
import { activitiesBetween, activitiesForChat, activitiesForTasks, getMessage, recentMessages, searchMessages } from '../store/messages.js';
import { auditEntries, docs, publicDoc, rules } from '../store/misc.js';
import { isRunningNow, listTasks, liveTasks, publicTask, stepsFor } from '../store/tasks.js';
import { telegram } from '../telegram/bot.js';
import { isLoopbackHost, sameSiteRequest, sessionToken, tokenMatches } from './security.js';
import {
  createAccount,
  createProfile,
  deleteAccount,
  deleteLogin,
  deleteMcpServer,
  installCatalogServer,
  mcpCatalog,
  deleteProfile,
  profileList,
  saveMcpServer,
  setLogin,
  testAccount,
  updateAccount,
  updateProfile,
  workspace,
} from './workspace.js';
import { computeStatus } from './status.js';
import { mountTrackerRoutes } from './trackers.js';
import { trackersSnapshot } from '../store/trackers.js';

const log = logger('http');

export class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

const bad = (msg: string) => new HttpError(400, msg);
const notFound = (what: string) => new HttpError(404, `${what} not found`);

// ─── helpers ────────────────────────────────────────────────────────────────

export function allConnectors(): ConnectorStatus[] {
  return [...connectors.list(), ...mcpStatuses()];
}

function mergeActivities(...lists: ToolActivity[][]): ToolActivity[] {
  const m = new Map<string, ToolActivity>();
  for (const l of lists) for (const a of l) m.set(a.id, a);
  return [...m.values()].sort((a, b) => a.createdAt - b.createdAt);
}

export function bootstrap(): Bootstrap {
  const messages = recentMessages(MAIN_CHAT, 150);
  const since = messages[0]?.createdAt ?? now() - 3600_000;
  const live = liveTasks();
  const recent = listTasks({ limit: 120 });
  const tasks = new Map(recent.map((t) => [t.id, t]));
  for (const t of live) tasks.set(t.id, t);
  return {
    status: computeStatus(),
    profiles: profileList(),
    connectors: allConnectors(),
    settings: getSettings(),
    providers: llm.info(),
    messages,
    chats: chats.list(),
    mainChatId: MAIN_CHAT,
    activities: mergeActivities(activitiesForChat(MAIN_CHAT, since), activitiesForTasks(live.map((t) => t.id))),
    tasks: [...tasks.values()].map(publicTask).sort((a, b) => b.updatedAt - a.updatedAt),
    approvals: listApprovals(150).map(publicApproval),
    documents: docs.list().map(publicDoc),
    memory: listNotes(),
    rules: rules.list(),
    tools: toolInfo(),
    plugins: plugins.snapshot(),
    browserSessions: browser.list(),
    secretNames: Object.fromEntries(config.profiles.map((p) => [p.id, secretNames(p.id)])),
    dropzonePath: config.dropzone,
    credentials: listCredentials(),
    workspace: workspace(),
    trackers: trackersSnapshot(),
    telegram: telegram.info(),
    setupDone: setupShown(),
  };
}

/** Whether setup is finished; if not, the page shows it, and a restart before it's finished doesn't skip the rest. */
function setupShown(): boolean {
  const done = kvGet<boolean>('setup.done', false);
  if (!done && !kvGet<boolean>('setup.started', false)) kvSet('setup.started', true);
  return done;
}

function str(v: unknown, field: string, opts: { optional?: boolean; max?: number } = {}): string {
  if (v === undefined || v === null || v === '') {
    if (opts.optional) return '';
    throw bad(`${field} is required`);
  }
  if (typeof v !== 'string') throw bad(`${field} must be a string`);
  if (opts.max && v.length > opts.max) throw bad(`${field} is too long`);
  return v;
}

function chatModeArg(v: unknown): ChatMode {
  if (!isChatMode(v)) throw bad('mode must be "readonly", "ask", "normal" or "auto".');
  return v;
}

function profileOrNull(v: unknown): string | null {
  if (v === null || v === undefined || v === '') return null;
  if (typeof v !== 'string' || !getProfile(v)) throw bad(`Unknown profile ${String(v)}`);
  return v;
}

function httpUrl(v: unknown): string {
  const s = str(v, 'url');
  const withProto = /^[a-z][a-z0-9+.-]*:/i.test(s) ? s : `https://${s}`;
  let u: URL;
  try {
    u = new URL(withProto);
  } catch {
    throw bad('Invalid URL');
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') throw bad('Only http(s) URLs can be opened');
  return u.toString();
}

const MEMORY_KINDS: MemoryKind[] = ['preference', 'scratchpad', 'document', 'feedback'];

function memoryInput(b: Partial<MemoryNoteInput>, partial: boolean): Partial<MemoryNoteInput> {
  const out: Partial<MemoryNoteInput> = {};
  if (b.profileId !== undefined || !partial) out.profileId = profileOrNull(b.profileId);
  if (b.kind !== undefined || !partial) {
    if (!MEMORY_KINDS.includes(b.kind as MemoryKind)) throw bad('kind must be preference, scratchpad, document or feedback');
    out.kind = b.kind;
  }
  if (b.title !== undefined || !partial) out.title = str(b.title, 'title', { max: 300 });
  if (b.body !== undefined || !partial) out.body = str(b.body, 'body', { optional: true, max: 100_000 });
  if (b.tags !== undefined) {
    if (!Array.isArray(b.tags)) throw bad('tags must be a list');
    out.tags = b.tags.map(String).slice(0, 30);
  }
  if (b.pinned !== undefined) out.pinned = !!b.pinned;
  return out;
}

/** Serve stored files without letting active content run in the Control Center's origin. */

const SIGNIN_CANCELLED = 'Sign-in was cancelled or not allowed, so nothing changed. To try again, open Connections in Clara and reconnect the account.';

function htmlPage(title: string, body: string) {
  const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
  return `<!doctype html><meta charset="utf-8"><title>${esc(title)}</title>
<style>body{font:15px/1.5 Inter,system-ui,sans-serif;background:#0d0d0d;color:#ececec;display:grid;place-items:center;height:100vh;margin:0}
main{max-width:440px;padding:28px;border:1px solid #2f2f2f;border-radius:16px;background:#171717}h1{font-size:18px;margin:0 0 8px}p{color:#b4b4b4;margin:0}</style>
<main><h1>${esc(title)}</h1><p>${esc(body)}</p></main>`;
}

// ─── app ────────────────────────────────────────────────────────────────────

export function createApp() {
  const app = express();
  app.disable('x-powered-by');
  app.set('etag', false);

  // Every request: loopback Host only (DNS-rebinding guard) + hardening headers.
  app.use((req, res, next) => {
    if (!isLoopbackHost(req.headers.host)) {
      res.status(421).type('text/plain').send('Clara only answers on localhost.');
      return;
    }
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Content-Security-Policy', "frame-ancestors 'none'");
    res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
    next();
  });

  // ── Google OAuth (loopback redirect; state + PKCE + start nonce) ──────────
  app.get('/oauth/google/start', (req, res) => {
    try {
      res.redirect(buildConsentUrl(String(req.query.account ?? ''), String(req.query.n ?? '')));
    } catch (e) {
      res.status(400).type('html').send(htmlPage('Can’t start Google sign-in', errMsg(e)));
    }
  });
  app.get('/oauth/google/callback', async (req, res) => {
    if (req.query.error) {
      // Anyone can link here with any text in the address, so the page never repeats it.
      log.info('google sign-in cancelled', String(req.query.error).slice(0, 200));
      res.status(400).type('html').send(htmlPage('Google sign-in cancelled', SIGNIN_CANCELLED));
      return;
    }
    try {
      const { email } = await handleCallback(String(req.query.code ?? ''), String(req.query.state ?? ''));
      res.type('html').send(htmlPage('Connected', `${email} is connected to Clara. You can close this tab.`));
    } catch (e) {
      log.warn('oauth callback failed', errMsg(e));
      res.status(400).type('html').send(htmlPage('Google sign-in failed', errMsg(e)));
    }
  });

  // ── Microsoft OAuth (same shape: loopback redirect; state + PKCE + start nonce) ──
  app.get('/oauth/microsoft/start', (req, res) => {
    try {
      res.redirect(buildMsConsentUrl(String(req.query.account ?? ''), String(req.query.n ?? '')));
    } catch (e) {
      res.status(400).type('html').send(htmlPage('Can’t start Microsoft sign-in', errMsg(e)));
    }
  });
  app.get('/oauth/microsoft/callback', async (req, res) => {
    if (req.query.error) {
      log.info('microsoft sign-in cancelled', String(req.query.error_description ?? req.query.error).slice(0, 400));
      res.status(400).type('html').send(htmlPage('Microsoft sign-in cancelled', SIGNIN_CANCELLED));
      return;
    }
    try {
      const { email } = await handleMsCallback(String(req.query.code ?? ''), String(req.query.state ?? ''));
      res.type('html').send(htmlPage('Connected', `${email} is connected to Clara. You can close this tab.`));
    } catch (e) {
      log.warn('microsoft oauth callback failed', errMsg(e));
      res.status(400).type('html').send(htmlPage('Microsoft sign-in failed', errMsg(e)));
    }
  });

  // ── API ──────────────────────────────────────────────────────────────────
  const api = express.Router();

  api.use((req, res, next) => {
    res.setHeader('Cache-Control', 'no-store');
    if (!sameSiteRequest(req.headers)) {
      res.status(403).json({ error: 'Cross-site requests are not allowed' });
      return;
    }
    if (req.path === '/session' && req.method === 'GET') {
      res.json({ token: sessionToken() });
      return;
    }
    if (!tokenMatches(req.headers['x-dot-token'])) {
      res.status(401).json({ error: 'Missing or invalid token' });
      return;
    }
    next();
  });

  const json = express.json({ limit: '4mb' });
  const raw = express.raw({ type: () => true, limit: '80mb' });

  api.get('/bootstrap', (_req, res) => {
    res.json(bootstrap());
  });

  // chat
  api.get('/messages', (req, res) => {
    const limit = Math.min(300, Math.max(1, Number(req.query.limit) || 50));
    const before = req.query.before ? Number(req.query.before) : undefined;
    const chatId = req.query.chatId ? str(req.query.chatId, 'chatId', { max: 80 }) : MAIN_CHAT;
    if (!chats.exists(chatId)) throw notFound('Chat');
    const messages = recentMessages(chatId, limit, before);
    // A whole chat that fits in one page also gets the tool pills from before its first message.
    const from = before || messages.length >= limit ? (messages[0]?.createdAt ?? 0) : 0;
    const to = before ?? now() + 1;
    res.json({ messages, activities: messages.length || !before ? activitiesBetween(chatId, from, to) : [] });
  });

  api.get('/chats', (_req, res) => {
    res.json({ chats: chats.list() });
  });
  api.patch('/chats/:id', json, (req, res) => {
    const b = (req.body ?? {}) as { title?: unknown; mode?: unknown };
    if (b.title === undefined && b.mode === undefined) throw bad('Give a title or a mode.');
    if (b.mode !== undefined && !isChatMode(b.mode)) throw bad('mode must be "readonly", "ask", "normal" or "auto".');
    const id = req.params.id!;
    if (!chats.exists(id)) throw notFound('Chat');
    let chat = b.title !== undefined ? chats.rename(id, str(b.title, 'title', { max: 200 })) : chats.get(id);
    if (chat && isChatMode(b.mode) && b.mode !== chat.mode) {
      chat = chats.setMode(id, b.mode);
      log.info(`chat ${id} permission mode → ${b.mode}`);
    }
    if (!chat) throw notFound('Chat');
    res.json({ chat });
  });
  api.delete('/chats/:id', (req, res) => {
    const id = req.params.id!;
    if (id === MAIN_CHAT) throw bad('The main chat can’t be deleted. Use “Fresh start” or rewind instead.');
    if (!chats.exists(id)) throw notFound('Chat');
    // Stop a reply still being written there; background tasks it started carry on and report to the main chat.
    for (const t of liveTasks()) if (t.foreground && t.chatId === id) runner.cancel(t.id, 'Chat deleted');
    chats.remove(id);
    res.json({ ok: true });
  });
  api.post('/chats/:id/rewind', json, (req, res) => {
    res.json(rewindChat(req.params.id!, str((req.body as { messageId?: unknown }).messageId, 'messageId', { max: 80 })));
  });
  api.post('/chats/:id/fresh', (req, res) => {
    res.json({ message: freshStart(req.params.id!) });
  });

  api.post('/chat', json, async (req, res) => {
    const b = req.body as Partial<ChatRequest>;
    const text = str(b.text, 'text', { optional: true, max: 50_000 });
    const attachments = Array.isArray(b.attachments) ? b.attachments.filter((a): a is string => typeof a === 'string').slice(0, 20) : [];
    if (!text.trim() && !attachments.length) throw bad('Say something or attach a file');
    const chatId = b.chatId == null || b.chatId === '' ? null : str(b.chatId, 'chatId', { max: 80 });
    const out = await handleUserMessage({
      text,
      profileId: profileOrNull(b.profileId),
      attachments,
      source: b.source === 'voice' ? 'voice' : 'app',
      chatId,
      newChat: b.newChat === true,
      mode: b.newChat === true && b.mode !== undefined ? chatModeArg(b.mode) : undefined,
    });
    res.json(out);
  });

  api.post('/chat/stop', json, (req, res) => {
    const chatId = (req.body as { chatId?: unknown } | undefined)?.chatId;
    stopForeground(typeof chatId === 'string' && chatId ? chatId : null);
    res.json({ ok: true });
  });

  // tasks
  api.get('/tasks/:id/steps', (req, res) => {
    res.json({ steps: stepsFor(req.params.id!) });
  });
  for (const action of ['pause', 'resume', 'cancel'] as const) {
    api.post(`/tasks/:id/${action}`, (req, res) => {
      const id = req.params.id!;
      const t = action === 'pause' ? runner.pause(id) : action === 'resume' ? runner.resume(id) : runner.cancel(id, 'Cancelled by you');
      if (!t) throw notFound('Task');
      res.json({ task: publicTask(t) });
    });
  }

  // global kill switch
  api.post('/daemon/pause', (_req, res) => {
    runner.setGlobalPaused(true);
    res.json({ status: computeStatus() });
  });
  api.post('/daemon/resume', (_req, res) => {
    runner.setGlobalPaused(false);
    res.json({ status: computeStatus() });
  });
  api.post('/daemon/stop-all', (_req, res) => {
    runner.stopAll();
    for (const s of browser.list()) if (s.controller === 'human') void browser.setController(s.id, false).catch(() => undefined);
    hub.notice({ level: 'warning', title: 'Stopped all tasks' });
    res.json({ status: computeStatus() });
  });
  api.post('/heartbeat/run', (_req, res) => {
    hub.emit('heartbeat.run', 'app');
    res.json({ ok: true });
  });

  // approvals
  api.post('/approvals/:id', json, (req, res) => {
    const b = req.body as Partial<ApprovalDecision>;
    if (b.decision !== 'approve' && b.decision !== 'reject') throw bad('decision must be approve or reject');
    const payload = b.payload && typeof b.payload === 'object' && !Array.isArray(b.payload) ? b.payload : undefined;
    const note = typeof b.note === 'string' ? b.note.slice(0, 2000) : undefined;
    const a = runner.decideApproval(req.params.id!, b.decision, 'app', payload, note);
    if (!a) throw notFound('Approval');
    res.json({ approval: publicApproval(a) });
  });

  // documents
  api.post('/documents', raw, async (req, res) => {
    const buffer = req.body as Buffer;
    if (!Buffer.isBuffer(buffer) || !buffer.length) throw bad('Empty upload');
    const name = path.basename(str(req.query.name, 'name', { max: 300 }));
    const source = req.query.source === 'chat' ? 'chat' : 'upload';
    const rec = await ingestBuffer({
      buffer,
      name,
      profileId: profileOrNull(req.query.profileId),
      source,
      mime: typeof req.headers['content-type'] === 'string' ? req.headers['content-type'].split(';')[0]!.trim() : undefined,
    });
    res.json({ document: publicDoc(rec) });
  });
  api.get('/documents/:id/file', (req, res) => {
    const d = docs.get(req.params.id!);
    if (!d || !fs.existsSync(d.path)) throw notFound('Document');
    // Only types that can't run anything open in the browser; text shows as plain text, the rest downloads.
    const mime = String(d.mime ?? '').toLowerCase().split(';')[0]!.trim();
    const shown =
      mime === 'application/pdf' || (/^(image|audio|video)\/[a-z0-9.+-]+$/.test(mime) && !mime.includes('svg'))
        ? mime
        : mime.startsWith('text/') || mime === 'application/json'
          ? 'text/plain; charset=utf-8'
          : null;
    res.setHeader('Content-Type', shown ?? 'application/octet-stream');
    res.setHeader('Content-Disposition', `${shown ? 'inline' : 'attachment'}; filename*=UTF-8''${encodeURIComponent(d.name)}`);
    res.setHeader('Content-Security-Policy', "sandbox; default-src 'none'");
    fs.createReadStream(d.path).pipe(res);
  });
  api.delete('/documents/:id', (req, res) => {
    if (!deleteDocument(req.params.id!)) throw notFound('Document');
    res.json({ ok: true });
  });

  // memory
  api.get('/memory', (_req, res) => {
    res.json({ notes: listNotes() });
  });
  api.post('/memory', json, (req, res) => {
    const input = memoryInput(req.body as Partial<MemoryNoteInput>, false) as MemoryNoteInput;
    res.json({ note: createNote(input) });
  });
  api.patch('/memory/:id', json, (req, res) => {
    const note = updateNote(req.params.id!, memoryInput(req.body as Partial<MemoryNoteInput>, true));
    if (!note) throw notFound('Note');
    res.json({ note });
  });
  api.delete('/memory/:id', (req, res) => {
    if (!deleteNote(req.params.id!)) throw notFound('Note');
    res.json({ ok: true });
  });

  // rules
  api.get('/rules', (_req, res) => {
    res.json({ rules: rules.list() });
  });
  api.post('/rules/draft', json, async (req, res) => {
    const b = req.body as { text?: unknown; profileId?: unknown };
    const text = str(b.text, 'text', { max: 2000 });
    res.json({ rule: await draftRule(text, profileOrNull(b.profileId)) });
  });
  api.post('/rules', json, (req, res) => {
    let input: CustomRuleInput;
    try {
      input = validateRuleInput(req.body as Partial<CustomRuleInput>, false) as CustomRuleInput;
    } catch (e) {
      throw bad(errMsg(e));
    }
    res.json({ rule: rules.create(input) });
  });
  api.patch('/rules/:id', json, (req, res) => {
    let patch: Partial<CustomRuleInput>;
    try {
      patch = validateRuleInput(req.body as Partial<CustomRuleInput>, true);
    } catch (e) {
      throw bad(errMsg(e));
    }
    const rule = rules.update(req.params.id!, patch);
    if (!rule) throw notFound('Rule');
    res.json({ rule });
  });
  api.delete('/rules/:id', (req, res) => {
    if (!rules.remove(req.params.id!)) throw notFound('Rule');
    res.json({ ok: true });
  });

  // tools, connectors, settings
  api.get('/models/:provider', async (req, res) => {
    const id = req.params.provider as ProviderId;
    if (!(id in llm.providers)) throw notFound('Provider');
    res.json(await listModels(id, req.query.refresh === '1'));
  });

  // Ollama on this computer: find it, start it, download models, connect it as the local model server
  api.get('/ollama', async (_req, res) => {
    res.json({ ollama: await ollamaStatus() });
  });
  api.post('/ollama/start', async (_req, res) => {
    res.json({ ollama: await startOllama() });
  });
  api.post('/ollama/pull', json, async (req, res) => {
    res.json({ ollama: await pullOllamaModel(str((req.body as { model?: unknown }).model, 'model', { max: 200 })) });
  });
  api.post('/ollama/connect', json, async (req, res) => {
    const asked = str((req.body as { model?: unknown }).model, 'model', { optional: true, max: 200 });
    const st = await ollamaStatus();
    if (!st.running) throw new HttpError(409, 'Start Ollama first.');
    const model = asked || st.suggested;
    if (!model) throw new HttpError(409, 'Ollama has no model that can use tools yet. Download one first.');
    if (!st.models.some((m) => m.name === model)) throw bad(`Ollama has no model called “${model}”.`);
    await saveCredential('LOCAL_LLM_BASE_URL', `${st.url}/v1`);
    await saveCredential('LOCAL_LLM_MODEL', model);
    res.json({ ollama: await ollamaStatus(), providers: llm.info() });
  });

  api.get('/tools', (_req, res) => {
    res.json({ tools: toolInfo() });
  });

  // plugins and skills
  const skillInput = (b: Partial<SkillInput>): SkillInput => ({
    name: str(b.name, 'name', { max: 60 }),
    description: str(b.description, 'description', { max: 300 }),
    instructions: str(b.instructions, 'instructions', { max: 20_000 }),
  });
  api.get('/plugins', (_req, res) => {
    res.json(plugins.snapshot());
  });
  api.post('/plugins/reload', async (_req, res) => {
    await plugins.rescan();
    res.json(plugins.snapshot());
  });
  api.post('/plugins/open-folder', (_req, res) => {
    const dir = plugins.dir();
    fs.mkdirSync(dir, { recursive: true });
    const [cmd, args] = process.platform === 'win32' ? ['explorer.exe', [dir]] : process.platform === 'darwin' ? ['open', [dir]] : ['xdg-open', [dir]];
    spawn(cmd as string, args as string[], { detached: true, stdio: 'ignore' }).on('error', () => undefined).unref();
    res.json({ ok: true });
  });
  api.post('/plugins/:name/enable', json, async (req, res) => {
    const on = (req.body as { on?: unknown }).on;
    if (typeof on !== 'boolean') throw bad('on must be true or false');
    res.json({ plugin: await plugins.setEnabled(req.params.name!, on) });
  });
  api.put('/plugins/:name/secrets/:key', json, async (req, res) => {
    const value = str((req.body as { value?: unknown }).value, 'value', { max: 8000 }).trim();
    if (!value) throw bad('Enter a value, or remove it instead');
    res.json({ plugin: await plugins.setSecret(req.params.name!, req.params.key!, value) });
  });
  api.delete('/plugins/:name/secrets/:key', async (req, res) => {
    res.json({ plugin: await plugins.setSecret(req.params.name!, req.params.key!, null) });
  });
  api.post('/plugins/:name/test', async (req, res) => {
    res.json(await plugins.test(req.params.name!));
  });
  api.get('/plugins/:name/tests', (req, res) => {
    res.json(testsSnapshot(req.params.name!));
  });
  api.post('/plugins/:name/tests/run', json, async (req, res) => {
    const t = (req.body as { test?: unknown } | undefined)?.test;
    await plugins.rescan(); // pick up skill edits made a moment ago
    res.json({ run: startTests(req.params.name!, typeof t === 'string' && t ? t : null) });
  });
  api.post('/plugins/:name/tests/stop', (req, res) => {
    stopTests(req.params.name!);
    res.json({ ok: true });
  });
  api.put('/plugins/dev-tests', json, (req, res) => {
    const on = (req.body as { on?: unknown }).on;
    if (typeof on !== 'boolean') throw bad('on must be true or false');
    setDevTests(on);
    res.json(plugins.snapshot());
  });
  api.get('/plugins/:name/skills/:skill', (req, res) => {
    const s = plugins.skillSource(req.params.name!, req.params.skill!);
    if (!s) throw notFound('Skill');
    const skill: SkillSource = { ...s, plugin: req.params.name! };
    res.json({ skill });
  });
  api.post('/skills', json, async (req, res) => {
    res.json({ plugin: await plugins.saveSkill(skillInput(req.body as Partial<SkillInput>)) });
  });
  api.put('/skills/:name', json, async (req, res) => {
    res.json({ plugin: await plugins.saveSkill(skillInput(req.body as Partial<SkillInput>), req.params.name!) });
  });
  api.delete('/skills/:name', async (req, res) => {
    res.json({ plugin: await plugins.deleteSkill(req.params.name!) });
  });
  api.get('/connectors', (_req, res) => {
    res.json({ connectors: allConnectors() });
  });
  api.post('/connectors/:id/sync', async (req, res) => {
    const id = req.params.id!;
    if (id.startsWith('mcp:')) await reconnectMcp(id.slice(4));
    else if (!(await connectors.check(id))) connectors.refreshExtra(id);
    const connector = allConnectors().find((c) => c.id === id);
    if (!connector) throw notFound('Connector');
    if (['gmail', 'imap', 'gcal', 'caldav', 'canvas', 'outlook', 'outlookcal'].includes(connector.kind)) hub.emit('heartbeat.run', 'sync');
    res.json({ connector });
  });
  api.get('/settings', (_req, res) => {
    res.json({ settings: getSettings() });
  });
  api.patch('/settings', json, (req, res) => {
    const patch = req.body as Partial<Settings>;
    if (patch.defaultProfileId !== undefined && !getProfile(patch.defaultProfileId)) throw bad('Unknown default profile');
    delete patch.modelProvider;
    const before = getSettings().modelProvider;
    updateSettings(patch);
    // Remember which provider the models were picked for (after any provider change in the same patch). If that's a
    // different provider now, the model not being set here belonged to the old one, so it goes back to the default.
    if (patch.llmModel !== undefined || patch.fastModel !== undefined) {
      const owner = llm.primaryId();
      const moved = !!before && before !== owner;
      updateSettings({
        modelProvider: owner,
        ...(moved && patch.llmModel === undefined ? { llmModel: '' } : {}),
        ...(moved && patch.fastModel === undefined ? { fastModel: '' } : {}),
      });
    }
    res.json({ settings: getSettings() });
  });

  // credentials (API keys entered in the app; values are never returned)
  api.get('/credentials', (_req, res) => {
    res.json({ credentials: listCredentials() });
  });
  api.put('/credentials/:key', json, async (req, res) => {
    const credential = await saveCredential(req.params.key!, str((req.body as { value?: unknown }).value, 'value', { max: 4000 }));
    const test = await testCredential(credential.key);
    res.json({ credential, test, providers: llm.info() });
  });
  api.delete('/credentials/:key', async (req, res) => {
    const credential = await clearCredential(req.params.key!);
    res.json({ credential, test: null, providers: llm.info() });
  });
  api.post('/credentials/:key/test', async (req, res) => {
    res.json({ test: await testCredential(req.params.key!) });
  });

  // ── First-run setup, updates, error reports ──
  api.post('/setup/done', (_req, res) => {
    kvSet('setup.done', true);
    res.json({ ok: true });
  });
  api.get('/updates', (_req, res) => {
    res.json(updateStatus());
  });
  api.patch('/updates', json, (req, res) => {
    const auto = (req.body as { auto?: unknown }).auto;
    if (typeof auto !== 'boolean') throw bad('auto must be true or false');
    setAutoUpdates(auto);
    res.json({ ...updateStatus(), auto: autoUpdates() });
  });
  api.post('/updates/check', async (_req, res) => {
    res.json(await checkForUpdates().catch((e: Error) => { throw bad(`Couldn’t check GitHub: ${e.message}`); }));
  });
  api.post('/updates/install', async (_req, res) => {
    res.json(await installUpdate().catch((e: Error) => { throw bad(e.message); }));
  });
  api.get('/reports', (_req, res) => {
    res.json(reportsStatus());
  });
  api.put('/reports', json, async (req, res) => {
    const b = req.body as Record<string, unknown>;
    const opt = (k: string, max: number) => (b[k] === undefined ? undefined : str(b[k], k, { max, optional: true }));
    res.json(
      await saveReports({
        enabled: typeof b.enabled === 'boolean' ? b.enabled : undefined,
        repo: opt('repo', 200),
        name: opt('name', 60),
        token: opt('token', 400),
      }),
    );
  });
  api.post('/reports/send', json, async (req, res) => {
    const note = (req.body as { note?: unknown }).note;
    const text = typeof note === 'string' && note.trim() ? truncate(note.trim(), 2000) : null;
    // With a note: the last warnings and errors from the log go along (cleaned).
    let lines: string[] = [];
    if (text) {
      try {
        const all = fs.readFileSync(path.join(paths.logs, 'daemon.log'), 'utf8').split(/\r?\n/);
        lines = all.filter((l) => / (WARN|ERROR) /.test(l)).slice(-40).map((l) => l.replace(/^\S+ /, ''));
      } catch {
        /* no log yet */
      }
    }
    res.json(await sendReportNow(text, lines));
  });
  // sharing a plugin, skill or connector with someone else's Clara, as a file
  // A file of up to 16 MB of text, sent as JSON: escaping and UTF-8 can make the request somewhat bigger.
  const shareJson = express.json({ limit: '40mb' });
  api.post('/share/export', json, (req, res) => {
    const b = req.body as { kind?: unknown; name?: unknown; plugin?: unknown };
    res.json(exportShare(String(b.kind ?? ''), str(b.name, 'name', { max: 120 })!, typeof b.plugin === 'string' ? b.plugin : undefined));
  });
  api.post('/share/preview', shareJson, (req, res) => {
    res.json({ preview: previewShare((req.body as { text?: unknown }).text) });
  });
  api.post('/share/import', shareJson, async (req, res) => {
    res.json(await importShare((req.body as { text?: unknown }).text));
  });
  // partner invites: made here, found and used in setup on the other computer
  api.get('/invite/options', async (_req, res) => {
    res.json(await inviteOptions());
  });
  api.post('/invite', json, async (req, res) => {
    res.json(await makeInvite(req.body as InviteRequest));
  });
  api.get('/invite/found', (_req, res) => {
    res.json({ preview: findInvite() });
  });
  api.post('/invite/preview', shareJson, (req, res) => {
    res.json({ preview: previewInvite((req.body as { text?: unknown }).text) });
  });
  api.post('/invite/apply', shareJson, async (req, res) => {
    const b = req.body as { text?: unknown; found?: unknown; expect?: { file?: unknown; createdAt?: unknown } | null; enablePlugins?: unknown };
    const expect = b.expect && typeof b.expect === 'object' ? { file: typeof b.expect.file === 'string' ? b.expect.file : null, createdAt: Number(b.expect.createdAt) || 0 } : null;
    res.json(await applyInvite({ text: b.text, found: b.found === true, expect, enablePlugins: b.enablePlugins === true }));
  });
  api.get('/invite/suggestions', (_req, res) => {
    res.json(inviteSuggestions());
  });
  api.post('/invite/delete-file', (_req, res) => {
    res.json(deleteInviteFile());
  });
  // linking your Telegram chat by sending the bot a code
  api.post('/telegram/link', async (_req, res) => {
    res.json(await startTelegramLink());
  });
  api.post('/telegram/link/check', async (_req, res) => {
    res.json(await checkTelegramLink());
  });
  api.get('/telegram/recent-chats', async (_req, res) => {
    if (telegram.info().connected) throw new HttpError(409, 'The bot is already connected to your chat.');
    res.json({ chats: await telegramRecentChats() });
  });

  // connections: profiles, accounts, saved logins, MCP servers
  api.get('/workspace', (_req, res) => {
    res.json({ workspace: workspace() });
  });
  api.post('/profiles', json, (req, res) => {
    res.json({ profile: createProfile(req.body as ProfileInput) });
  });
  api.patch('/profiles/:id', json, (req, res) => {
    res.json({ profile: updateProfile(req.params.id!, req.body as Partial<ProfileInput>) });
  });
  api.delete('/profiles/:id', async (req, res) => {
    await deleteProfile(req.params.id!);
    res.json({ ok: true });
  });
  api.post('/accounts/test', json, async (req, res) => {
    res.json({ test: await testAccount(req.body as AccountInput & { id?: string }) });
  });
  api.post('/accounts', json, async (req, res) => {
    res.json(await createAccount(req.body as AccountInput & { force?: boolean }));
  });
  api.patch('/accounts/:id', json, async (req, res) => {
    res.json(await updateAccount(req.params.id!, req.body as Partial<AccountInput> & { force?: boolean }));
  });
  api.delete('/accounts/:id', async (req, res) => {
    await deleteAccount(req.params.id!);
    res.json({ ok: true });
  });
  api.put('/profiles/:id/logins/:name', json, async (req, res) => {
    res.json({ login: await setLogin(req.params.id!, req.params.name!, req.body as SavedLoginInput) });
  });
  api.delete('/profiles/:id/logins/:name', async (req, res) => {
    await deleteLogin(req.params.id!, req.params.name!);
    res.json({ ok: true });
  });
  api.post('/mcp', json, async (req, res) => {
    res.json({ server: await saveMcpServer(req.body as McpServerInput) });
  });
  api.get('/mcp/catalog', (_req, res) => {
    res.json({ catalog: mcpCatalog() });
  });
  api.post('/mcp/catalog/:id', json, async (req, res) => {
    res.json({ server: await installCatalogServer(req.params.id!, req.body as McpCatalogInstall) });
  });
  api.patch('/mcp/:name', json, async (req, res) => {
    res.json({ server: await saveMcpServer({ ...(req.body as McpServerInput) }, req.params.name!) });
  });
  api.delete('/mcp/:name', async (req, res) => {
    await deleteMcpServer(req.params.name!);
    res.json({ ok: true });
  });

  // browser
  api.post('/browser/open', json, async (req, res) => {
    const b = req.body as { profileId?: unknown; url?: unknown };
    const profileId = profileOrNull(b.profileId) ?? getSettings().defaultProfileId;
    const s = await browser.open(profileId, { url: b.url ? httpUrl(b.url) : undefined });
    res.json({ session: browser.publicSession(s) });
  });
  // A plain Chrome window on the profile's browser folder, for sites that refuse automated browsers (Google sign-in).
  api.post('/browser/sign-in-by-hand', json, async (req, res) => {
    const b = req.body as { profileId?: unknown; url?: unknown };
    const profileId = profileOrNull(b.profileId) ?? getSettings().defaultProfileId;
    try {
      await browser.openByHand(profileId, b.url ? httpUrl(b.url) : 'https://accounts.google.com/', isRunningNow);
    } catch (e) {
      throw bad(e instanceof Error ? e.message : String(e));
    }
    res.json({ ok: true });
  });
  const session = (id: string) => {
    const s = browser.get(id);
    if (!s) throw notFound('Browser session');
    return s;
  };
  api.post('/browser/:id/takeover', json, async (req, res) => {
    session(req.params.id!);
    const s = await browser.setController(req.params.id!, !!(req.body as { active?: boolean }).active);
    res.json({ session: browser.publicSession(s) });
  });
  api.post('/browser/:id/window', json, async (req, res) => {
    session(req.params.id!);
    const s = await browser.setWindowVisible(req.params.id!, !!(req.body as { visible?: boolean }).visible);
    res.json({ session: browser.publicSession(s) });
  });
  api.post('/browser/:id/navigate', json, async (req, res) => {
    const s = session(req.params.id!);
    if (s.controller === 'agent') throw new HttpError(409, 'Clara is driving this browser — Take Over first.');
    await browser.goto(s, httpUrl((req.body as { url?: unknown }).url));
    res.json({ session: browser.publicSession(s) });
  });
  api.post('/browser/:id/close', async (req, res) => {
    session(req.params.id!);
    await browser.close(req.params.id!);
    res.json({ ok: true });
  });

  // voice
  api.post('/transcribe', raw, async (req, res) => {
    const buffer = req.body as Buffer;
    if (!Buffer.isBuffer(buffer) || buffer.length < 200) throw bad('No audio received');
    if (!llm.canTranscribe()) throw new HttpError(503, 'Whisper needs OPENAI_API_KEY (or a local transcription model). Switch voice to Web Speech in Settings.');
    const mime = typeof req.headers['content-type'] === 'string' ? req.headers['content-type'].split(';')[0]! : 'audio/webm';
    res.json({ text: (await llm.transcribe(buffer, mime)).trim() });
  });

  // search & audit
  api.get('/search', async (req, res) => {
    const q = str(req.query.q, 'q', { max: 500 }).trim();
    const pid = profileOrNull(req.query.profileId);
    const profiles = pid ? [pid] : config.profiles.map((p) => p.id);
    const results: SearchResult[] = await searchMemory(q, profiles, 15);
    const fq = ftsQuery(q);
    if (fq) {
      for (const m of searchMessages(fq, 10)) {
        const pids = parseJson<string[]>(m.profile_ids, []);
        if (pid && pids.length && !pids.includes(pid)) continue;
        const chat = chats.get(getMessage(m.id)?.chatId ?? MAIN_CHAT);
        results.push({ kind: 'message', id: m.id, profileId: pids[0] ?? null, title: chat?.title ?? 'Chat message', snippet: truncate(m.snip, 280), score: -m.score });
      }
    }
    res.json({ results });
  });
  api.get('/audit', (req, res) => {
    const limit = Math.min(1000, Math.max(1, Number(req.query.limit) || 200));
    res.json({ entries: auditEntries(limit) });
  });

  mountTrackerRoutes(api, json);

  api.use((_req, _res, next) => next(notFound('Endpoint')));
  app.use('/api', api);

  // ── Plugin tests for coding agents (clara-dev.mjs) ───────────────────────
  // Only when "Coding agents can run tests" is on, and only with the key Clara wrote to .clara-dev.json.
  // These routes can run tests and read their results; nothing else.
  const dev = express.Router();
  dev.use((req, res, next) => {
    res.setHeader('Cache-Control', 'no-store');
    if (req.headers.origin || !devKeyMatches(req.headers['x-clara-dev-key'])) {
      res.status(401).json({ error: 'Turn on “Coding agents can run tests” on the Plugins page in Clara, then try again.' });
      return;
    }
    next();
  });
  dev.get('/plugins/:name/tests', (req, res) => {
    res.json(testsSnapshot(req.params.name!));
  });
  dev.post('/plugins/:name/tests/run', json, async (req, res) => {
    const t = (req.body as { test?: unknown } | undefined)?.test;
    await plugins.rescan();
    res.json({ run: startTests(req.params.name!, typeof t === 'string' && t ? t : null) });
  });
  dev.use((_req, _res, next) => next(notFound('Endpoint')));
  app.use('/dev', dev);

  // ── Control Center (built web UI) ────────────────────────────────────────
  const index = path.join(paths.webDist, 'index.html');
  app.use(express.static(paths.webDist, { index: false, maxAge: '1h', setHeaders: (res, p) => p.endsWith('.html') && res.setHeader('Cache-Control', 'no-cache') }));
  app.use((req, res, next) => {
    if (req.method !== 'GET' || req.path.startsWith('/api') || req.path === '/ws') return next();
    if (fs.existsSync(index)) {
      res.setHeader('Cache-Control', 'no-cache');
      res.sendFile(index);
    } else {
      res
        .type('html')
        .send(htmlPage('Clara daemon is running', 'The Control Center isn’t built yet. Run “npm run build” in the project folder, or “npm run dev” and open http://localhost:5173.'));
    }
  });

  // ── errors ───────────────────────────────────────────────────────────────
  app.use((err: unknown, req: Request, res: Response, _next: NextFunction) => {
    const status =
      err instanceof HttpError
        ? err.status
        : err instanceof NoProviderError
          ? 503
          : typeof (err as { status?: unknown })?.status === 'number'
            ? (err as { status: number }).status
            : 500;
    if (status >= 500) log.error(`${req.method} ${req.path}`, err instanceof Error ? err : errMsg(err));
    if (res.headersSent) return;
    const test = (err as { test?: unknown })?.test;
    res.status(status).json({ error: redact(errMsg(err)), ...(test ? { test } : {}) });
  });

  return app;
}
