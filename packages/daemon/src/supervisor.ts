/**
 * Supervisor: keeps the daemon alive 24/7. Started by the OS service
 * (Task Scheduler / launchd / systemd). Restarts the daemon with backoff,
 * enforces a single instance, and shuts it down gracefully.
 */
import { fork, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { paths } from './core/config.js';

process.title = 'dot-supervisor';
const here = path.dirname(fileURLToPath(import.meta.url));
const entry = path.join(here, 'index.js');
const lockFile = path.join(paths.data, 'supervisor.pid');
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

function alive(pid: number) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM';
  }
}

// ─── single instance ────────────────────────────────────────────────────────
try {
  const other = Number(fs.readFileSync(lockFile, 'utf8').trim());
  if (other && other !== process.pid && alive(other)) {
    log(`already running (pid ${other}); exiting`);
    process.exit(0);
  }
} catch {
  /* no lock */
}
fs.writeFileSync(lockFile, String(process.pid));
const releaseLock = () => {
  try {
    if (fs.readFileSync(lockFile, 'utf8').trim() === String(process.pid)) fs.unlinkSync(lockFile);
  } catch {
    /* ignore */
  }
};

// ─── run loop ───────────────────────────────────────────────────────────────
let child: ChildProcess | null = null;
let stopping = false;
let failures = 0;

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
    const delay = code === 3 ? 30_000 : Math.min(60_000, 1000 * 2 ** Math.min(failures, 6));
    log(`daemon exited (code ${code ?? '–'}${signal ? `, ${signal}` : ''}) after ${Math.round(ranFor / 1000)}s; restarting in ${Math.round(delay / 1000)}s`);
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
