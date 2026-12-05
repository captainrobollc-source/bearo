/**
 * Supervisor: keeps the daemon alive 24/7. Started by the OS service
 * (Task Scheduler / launchd / systemd). Restarts the daemon with backoff,
 * enforces a single instance, and shuts it down gracefully.
 */
import { fork, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { paths } from './core/config.js';
import { askSupervisor, supervisorPipe } from './core/instance.js';

process.title = 'dot-supervisor';
const here = path.dirname(fileURLToPath(import.meta.url));
const entry = path.join(here, 'index.js');
const oldLockFile = path.join(paths.data, 'supervisor.pid');
const logFile = path.join(paths.logs, 'supervisor.log');

function log(msg: string) {
  const line = `${new Date().toISOString()} [supervisor] ${msg}`;
  console.log(line);
  try {
    fs.appendFileSync(logFile, `${line}\n`);
  } catch {
    /* ignore */
  }
}

// ─── single instance ────────────────────────────────────────────────────────
// A pipe only a live supervisor can hold; it answers with our pid (the service commands use that to stop us).
const pipe = supervisorPipe();
const lock = net.createServer((sock) => {
  sock.on('error', () => {});
  sock.end(String(process.pid));
});

function listen(): Promise<NodeJS.ErrnoException | null> {
  return new Promise((resolve) => {
    const onError = (e: NodeJS.ErrnoException) => resolve(e);
    lock.once('error', onError);
    lock.listen(pipe, () => {
      lock.off('error', onError);
      resolve(null);
    });
  });
}

let lockErr = await listen();
if (lockErr?.code === 'EADDRINUSE' && process.platform !== 'win32' && !(await askSupervisor())) {
  // A socket file left behind by a supervisor that died: nobody answers on it.
  try {
    fs.unlinkSync(pipe);
  } catch {
    /* gone already */
  }
  lockErr = await listen();
}
if (lockErr?.code === 'EADDRINUSE') {
  const other = await askSupervisor();
  log(`already running${other ? ` (pid ${other})` : ''}; exiting`);
  process.exit(0);
}
if (lockErr) log(`couldn't take the single-instance lock (${lockErr.message}); starting anyway`);
lock.on('error', (e) => log(`lock: ${e.message}`));
// The old pid-file lock could name an unrelated process after a reboot; the pipe replaces it.
fs.rmSync(oldLockFile, { force: true });
const releaseLock = () => {
  lock.close();
};

// ─── run loop ───────────────────────────────────────────────────────────────
let child: ChildProcess | null = null;
let stopping = false;
let failures = 0;
/** Quick crashes in a row before the supervisor stops hammering and waits longer. */
const MAX_FAST_FAILURES = 8;
const LONG_WAIT = 10 * 60_000;

function start() {
  const startedAt = Date.now();
  log(`starting daemon (${entry})`);
  child = fork(entry, [], { stdio: 'inherit', env: { ...process.env, DOT_SUPERVISED: '1' } });
  child.on('exit', (code, signal) => {
    child = null;
    if (stopping) return finish();
    const ranFor = Date.now() - startedAt;
    failures = ranFor > 60_000 ? 0 : failures + 1;
    // Exit code 3 = port in use (another copy outside the supervisor); back off longer.
    // After many quick crashes in a row, wait ten minutes between tries instead of restarting every minute forever.
    const giveUp = failures >= MAX_FAST_FAILURES;
    const delay = giveUp ? LONG_WAIT : code === 3 ? 30_000 : Math.min(60_000, 1000 * 2 ** Math.min(failures, 6));
    log(`daemon exited (code ${code ?? '–'}${signal ? `, ${signal}` : ''}) after ${Math.round(ranFor / 1000)}s; restarting in ${Math.round(delay / 1000)}s`);
    if (giveUp)
      log(`the daemon crashed ${failures} times in a row within a minute of starting; check ${path.join(paths.logs, 'daemon.log')} — retrying every 10 minutes`);
    setTimeout(() => !stopping && start(), delay);
  });
}

function finish() {
  releaseLock();
  log('stopped');
  process.exit(0);
}

function stop(why: string) {
  if (stopping) return;
  stopping = true;
  log(`stopping (${why})`);
  if (!child) return finish();
  try {
    child.send('shutdown');
  } catch {
    child.kill();
  }
  setTimeout(() => {
    child?.kill('SIGKILL');
    finish();
  }, 10_000).unref();
}

process.on('SIGINT', () => stop('SIGINT'));
process.on('SIGTERM', () => stop('SIGTERM'));
process.on('SIGHUP', () => stop('SIGHUP'));
process.on('exit', releaseLock);

start();
