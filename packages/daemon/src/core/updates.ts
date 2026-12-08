/**
 * Updates from GitHub. A Clara installed with git (the installer clones the repo) checks GitHub's main branch every few
 * hours and, when there is something new and she is idle, installs it: a separate program (assets/update-apply.mjs)
 * stops her, fast-forwards to the new commit, reinstalls packages if they changed, builds, starts her again and checks
 * she answers. If any of that fails it goes back to the commit it came from, and that commit isn't tried again.
 *
 * Only a fast-forward of main with no local changes is installed, so a copy someone is developing in is never touched.
 * Whatever is pushed to main runs on every computer that updates from it.
 */
import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { UpdateStatus } from '@dot/shared';
import { ROOT, env, paths } from './config.js';
import { db, kvGet, kvSet } from './db.js';
import { hub } from './hub.js';
import { logger } from './log.js';
import { errMsg, truncate } from './util.js';
import { LIVE_STATUSES } from '../store/tasks.js';

const log = logger('updates');
const BRANCH = 'main';
const CHECK_EVERY = 3 * 3600_000;
/** How long since the last chat message before an update may restart her. */
const QUIET_FOR = 10 * 60_000;

/** The checkout to update (tests point it at a scratch clone). */
const root = () => (process.env.DOT_UPDATE_ROOT ? path.resolve(process.env.DOT_UPDATE_ROOT) : ROOT);
const pendingFile = () => path.join(paths.data, 'update-pending.json');
const resultFile = () => path.join(paths.data, 'update-result.json');

function git(args: string[], timeout = 30_000): Promise<string> {
  return new Promise((resolve, reject) =>
    execFile('git', args, { cwd: root(), timeout, windowsHide: true, maxBuffer: 4 << 20 }, (e, out, err) =>
      e ? reject(new Error(truncate(String(err || e.message).trim(), 300))) : resolve(String(out).trim()),
    ),
  );
}

interface GitState {
  available: boolean;
  branch: string | null;
  head: string | null;
  target: string | null;
  dirty: boolean;
  behind: number;
  ahead: number;
  version: string | null;
}

let info: GitState = { available: false, branch: null, head: null, target: null, dirty: false, behind: 0, ahead: 0, version: null };
let state: UpdateStatus['state'] = 'idle';
let installingSince = 0;
let lastError: string | null = null;

/** Read where this copy stands (after fetching GitHub's main, when `fetch`). */
export async function inspect(fetch: boolean): Promise<GitState> {
  const none: GitState = { available: false, branch: null, head: null, target: null, dirty: false, behind: 0, ahead: 0, version: null };
  if (!fs.existsSync(path.join(root(), '.git'))) return (info = none);
  const remote = await git(['remote', 'get-url', 'origin']).catch(() => '');
  if (!remote) return (info = none);
  if (fetch) await git(['fetch', '--quiet', 'origin', BRANCH], 120_000);
  const target = await git(['rev-parse', '--verify', '--quiet', `origin/${BRANCH}`]).catch(() => '');
  const count = async (range: string) => (target ? Number(await git(['rev-list', '--count', range])) || 0 : 0);
  info = {
    available: true,
    branch: await git(['rev-parse', '--abbrev-ref', 'HEAD']).catch(() => null),
    head: await git(['rev-parse', 'HEAD']).catch(() => null),
    target: target || null,
    dirty: (await git(['status', '--porcelain', '--untracked-files=no'])).length > 0,
    behind: await count(`HEAD..origin/${BRANCH}`),
    ahead: await count(`origin/${BRANCH}..HEAD`),
    version: await git(['log', '-1', '--format=%h · %cs']).catch(() => null),
  };
  return info;
}

/** Why this copy can't update itself at all, or null. */
function blockedReason(): string | null {
  if (!info.available) return 'Clara wasn’t installed from GitHub with git, so she can’t update herself.';
  if (info.branch !== BRANCH) return `This copy is on the branch “${info.branch}”, not ${BRANCH}.`;
  if (info.dirty) return 'This copy has changes of its own that aren’t committed, so it isn’t updated.';
  if (info.ahead > 0) return 'This copy has commits that aren’t on GitHub, so it isn’t updated.';
  if (process.env.DOT_SUPERVISED !== '1' && !process.env.DOT_UPDATE_ROOT)
    return 'Clara isn’t running as a background service here (started with npm run dev?), so she can’t restart herself.';
  if (info.target && kvGet<string | null>('updates.skip', null) === info.target) return 'The newest version didn’t start last time; waiting for the next one.';
  // The last update's result isn't in yet (it's written a minute after the new version starts, or after a rollback):
  // starting another now would stop this one while it's being checked, and try a broken version twice.
  if (fs.existsSync(pendingFile())) return 'Finishing the last update.';
  return null;
}

/** Why now is a bad time to restart her, or null. */
function busyReason(): string | null {
  // Sleeping tasks wake on their own and pick up where they were, so they don't hold an update; anything else live
  // (waiting on you, a tab you took over, paused) would lose its place.
  const live = LIVE_STATUSES.filter((s) => s !== 'sleeping');
  const running = (db.prepare(`SELECT COUNT(*) AS n FROM tasks WHERE status IN (${live.map(() => '?').join(', ')})`).get(...live) as { n: number }).n;
  if (running) return 'A task is running or waiting on you; the update waits until it’s done.';
  const last = (db.prepare('SELECT MAX(created_at) AS t FROM messages').get() as { t: number | null }).t ?? 0;
  if (Date.now() - last < QUIET_FOR) return 'You were chatting a moment ago; the update waits until it’s quiet.';
  return null;
}

export const autoUpdates = () => kvGet<boolean>('updates.auto', true);
export function setAutoUpdates(on: boolean) {
  kvSet('updates.auto', on);
}

export function updateStatus(): UpdateStatus {
  return {
    available: info.available,
    auto: autoUpdates(),
    version: info.version,
    branch: info.branch,
    checkedAt: kvGet<number | null>('updates.checkedAt', null),
    behind: info.behind,
    blocked: blockedReason() ?? (info.behind ? busyReason() : null),
    state,
    lastError,
    lastUpdate: kvGet<UpdateStatus['lastUpdate']>('updates.last', null),
  };
}

/** Check GitHub now. */
export async function checkForUpdates(): Promise<UpdateStatus> {
  // A check never changes "installing" back: that would let a second install start.
  if (state === 'installing') return updateStatus();
  state = 'checking';
  try {
    await inspect(true);
    kvSet('updates.checkedAt', Date.now());
    lastError = null;
  } catch (e) {
    lastError = errMsg(e);
    throw e;
  } finally {
    if (state === 'checking') state = 'idle';
  }
  return updateStatus();
}

/**
 * Start a separate program that stops Clara, installs the update and starts her again (or goes back). Detached from
 * her (on Windows started through Explorer, outside the service's process tree), since she is stopped while it runs.
 */
function launch(script: string, argsFile: string) {
  if (process.platform === 'win32' && !process.env.DOT_UPDATE_DIRECT) {
    const vbs = path.join(path.dirname(script), 'run.vbs');
    const q = (s: string) => `""${s}""`;
    // UTF-16 with a BOM: Windows Script Host reads anything else in the system code page, so a user folder with an
    // accented letter would break the path.
    fs.writeFileSync(vbs, `\uFEFFCreateObject("WScript.Shell").Run "${q(process.execPath)} ${q(script)} ${q(argsFile)}", 0, False\r\n`, 'utf16le');
    spawn('explorer.exe', [vbs], { detached: true, stdio: 'ignore', windowsHide: true }).unref();
  } else spawn(process.execPath, [script, argsFile], { detached: true, stdio: 'ignore', windowsHide: true }).unref();
}

export async function installUpdate(): Promise<UpdateStatus> {
  if (state === 'installing' || preparing) throw new Error('An update is already being installed.');
  // Claimed before the first await, so the timer and the Install button can't both start one.
  preparing = true;
  try {
    return await prepareAndLaunch();
  } finally {
    preparing = false;
  }
}

let preparing = false;

async function prepareAndLaunch(): Promise<UpdateStatus> {
  await inspect(false);
  const blocked = blockedReason();
  if (blocked) throw new Error(blocked);
  if (!info.behind || !info.head || !info.target) throw new Error('Clara is up to date.');
  // Copied now: a "Check now" while this runs replaces info, and the update must be the one checked here.
  const head = info.head;
  const target = info.target;
  const behind = info.behind;
  const busy = busyReason();
  if (busy && !process.env.DOT_UPDATE_ROOT) throw new Error(busy);
  const lockChanged = (await git(['diff', '--name-only', 'HEAD', target, '--', 'package-lock.json'])).length > 0;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'clara-update-'));
  const script = path.join(dir, 'update-apply.mjs');
  fs.copyFileSync(path.join(ROOT, 'packages', 'daemon', 'assets', 'update-apply.mjs'), script);
  const args = {
    root: root(),
    from: head,
    to: target,
    lockChanged,
    host: '127.0.0.1',
    port: env.port,
    resultFile: resultFile(),
    logFile: path.join(paths.logs, 'update.log'),
    ...(process.env.DOT_UPDATE_COMMANDS ? { commands: JSON.parse(process.env.DOT_UPDATE_COMMANDS) as Record<string, string>, waitMs: 5000, settleMs: 200 } : {}),
  };
  const argsFile = path.join(dir, 'args.json');
  fs.writeFileSync(argsFile, JSON.stringify(args));
  fs.writeFileSync(pendingFile(), JSON.stringify({ from: args.from, to: args.to, at: Date.now() }));
  state = 'installing';
  installingSince = Date.now();
  log.info(`installing update ${args.from.slice(0, 7)} → ${args.to.slice(0, 7)} (${behind} commit${behind === 1 ? '' : 's'})`);
  hub.notice({ level: 'info', title: 'Updating Clara', body: `Installing ${behind} new change${behind === 1 ? '' : 's'} from GitHub. Clara will be back in a minute or two.` });
  launch(script, argsFile);
  return updateStatus();
}

/** After a restart: what the update program reported. */
async function takeResult(): Promise<boolean> {
  if (!fs.existsSync(resultFile())) return false;
  let r: { ok: boolean; from: string; to: string; at: number; error: string | null; rolledBack: boolean };
  try {
    r = JSON.parse(fs.readFileSync(resultFile(), 'utf8'));
  } catch (e) {
    log.warn('unreadable update result', errMsg(e));
    fs.rmSync(resultFile(), { force: true });
    return true;
  }
  fs.rmSync(resultFile(), { force: true });
  fs.rmSync(pendingFile(), { force: true });
  state = 'idle';
  const changes = r.ok ? (await git(['log', '--format=%s', `${r.from}..${r.to}`]).catch(() => '')).split('\n').filter(Boolean).slice(0, 12) : [];
  kvSet('updates.last', { from: r.from.slice(0, 7), to: r.to.slice(0, 7), at: r.at, ok: r.ok, changes, error: r.error });
  if (r.ok) {
    kvSet('updates.skip', null);
    log.info(`updated ${r.from.slice(0, 7)} → ${r.to.slice(0, 7)}`);
    hub.notice({ level: 'success', title: 'Clara was updated', body: changes.length ? changes.map((c) => `• ${c}`).join('\n') : 'She’s on the newest version from GitHub.' });
  } else {
    kvSet('updates.skip', r.to);
    log.error(`update to ${r.to.slice(0, 7)} failed${r.rolledBack ? ', went back to the previous version' : ''}: ${r.error}`);
    hub.notice({
      level: 'warning',
      title: 'An update didn’t work',
      body: `${r.rolledBack ? 'Clara went back to the version she had. ' : ''}${truncate(r.error ?? '', 300)} (details in data/logs/update.log)`,
    });
  }
  return true;
}

async function tick() {
  // The update program stops this process when it runs: still here long after starting it means it never ran.
  if (state === 'installing' && Date.now() - installingSince > 15 * 60_000) {
    state = 'idle';
    fs.rmSync(pendingFile(), { force: true });
    lastError = 'The update program didn’t run (see data/logs/update.log).';
    log.warn(lastError);
    // Not tried again for this version (that would mean a new "Updating Clara" every 15 minutes): the next one is.
    if (info.target) kvSet('updates.skip', info.target);
  }
  if (state !== 'idle') return;
  try {
    const due = Date.now() - kvGet<number>('updates.checkedAt', 0) > CHECK_EVERY;
    if (due && autoUpdates()) await checkForUpdates();
    else await inspect(false);
    if (autoUpdates() && info.behind && !blockedReason() && !busyReason()) await installUpdate();
  } catch (e) {
    lastError = errMsg(e);
    log.warn('update check failed', lastError);
  }
}

export function startUpdates() {
  void inspect(false).catch((e) => log.warn('could not read the git checkout', errMsg(e)));
  // The update program starts Clara before it writes its result: look for it for a few minutes.
  if (fs.existsSync(pendingFile()) || fs.existsSync(resultFile())) {
    const t0 = Date.now();
    const poll = setInterval(() => {
      void takeResult().then((done) => {
        if (done || Date.now() - t0 > 10 * 60_000) {
          clearInterval(poll);
          if (!done) fs.rmSync(pendingFile(), { force: true });
        }
      });
    }, 5000);
    poll.unref();
  }
  // Soon after starting: a version that crashes within minutes can still update itself to a fix.
  setTimeout(() => void tick(), 45_000).unref();
  setInterval(() => void tick(), 15 * 60_000).unref();
}
