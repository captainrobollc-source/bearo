// Installs a Clara update. Clara starts this from a temp folder and is stopped while it runs, so nothing it does to the
// checkout can change it mid-run. Steps: stop Clara, fast-forward to the new commit, reinstall packages if
// package-lock.json changed, build, start Clara and check she answers. If anything fails: back to the old commit,
// rebuild, start again. The result goes to resultFile for Clara to read; every step is logged to logFile.
// Usage: node update-apply.mjs <args.json>
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';

const a = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
const cmds = {
  stop: 'npm run -s dot -- service stop',
  start: 'npm run -s dot -- service start',
  install: 'npm ci --no-audit --no-fund',
  build: 'npm run build',
  ...(a.commands ?? {}),
};
const waitMs = a.waitMs ?? 150_000;
// How long the new version must keep answering before the update counts: one that crashes a little after starting
// is caught here, not left running.
const settleMs = a.settleMs ?? 60_000;

const log = (m) => {
  try {
    fs.appendFileSync(a.logFile, `${new Date().toISOString()} ${m}\n`);
  } catch {
    /* no log folder: carry on */
  }
};
const sh = (cmd) => {
  log(`$ ${cmd}`);
  const r = spawnSync(cmd, { cwd: a.root, shell: true, encoding: 'utf8', windowsHide: true, timeout: 20 * 60_000 });
  const out = `${r.stdout ?? ''}${r.stderr ?? ''}`.trim();
  if (out) log(out.slice(-4000));
  if (r.status !== 0) throw new Error(`“${cmd}” failed (${r.error?.message ?? `exit ${r.status}`})`);
};
const git = (...args) => {
  log(`$ git ${args.join(' ')}`);
  const r = spawnSync('git', args, { cwd: a.root, encoding: 'utf8', windowsHide: true });
  if (r.status !== 0) throw new Error(`git ${args[0]} failed: ${(r.stderr || r.error?.message || '').trim()}`);
  return (r.stdout ?? '').trim();
};
const answers = () =>
  new Promise((resolve) => {
    const req = http.get({ host: a.host, port: a.port, path: '/', timeout: 4000 }, (res) => {
      res.resume();
      resolve(res.statusCode === 200);
    });
    req.on('error', () => resolve(false));
    req.on('timeout', () => {
      req.destroy();
      resolve(false);
    });
  });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
/** Up, and answering every few seconds for a while after (a version that crashes and restarts misses a check). */
async function healthy() {
  const until = Date.now() + waitMs;
  while (Date.now() < until) {
    if (await answers()) {
      const settled = Date.now() + settleMs;
      while (Date.now() < settled) {
        await sleep(Math.min(2000, settleMs));
        if (!(await answers())) return false;
      }
      return true;
    }
    await sleep(1000);
  }
  return false;
}
/** How many of this checkout's Clara processes (supervisor, daemon) are still running. */
function claraProcesses() {
  const dist = path.join(a.root, 'packages', 'daemon', 'dist').toLowerCase();
  const r =
    process.platform === 'win32'
      ? spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', "Get-CimInstance Win32_Process -Filter \"Name='node.exe'\" | ForEach-Object { $_.CommandLine }"], {
          encoding: 'utf8',
          windowsHide: true,
          timeout: 30_000,
        })
      : spawnSync('ps', ['-eo', 'args'], { encoding: 'utf8' });
  return (r.stdout ?? '').split(/\r?\n/).filter((l) => l.toLowerCase().includes(dist)).length;
}
/**
 * Stopped for real: not answering, and the processes gone. A daemon closes its port first and then takes a few seconds
 * to shut down, still holding its native modules open; npm ci can't replace those until it has exited.
 */
async function stopped() {
  const until = Date.now() + 60_000;
  while (Date.now() < until) {
    if (!(await answers()) && claraProcesses() === 0) return true;
    await sleep(1000);
  }
  return false;
}
/** npm ci, again after a pause if Windows still had a file in use. */
async function install() {
  for (let i = 1; ; i++) {
    try {
      return sh(cmds.install);
    } catch (e) {
      if (i >= 3) throw e;
      log(`install failed (attempt ${i}); trying again in 10s`);
      await sleep(10_000);
    }
  }
}
// The packages Clara ran with, kept aside while new ones install: going back is moving them back, not downloading.
const modules = path.join(a.root, 'node_modules');
const keptModules = path.join(a.root, 'node_modules.before-update');

const result = { ok: false, from: a.from, to: a.to, at: Date.now(), error: null, rolledBack: false };
log(`update ${a.from.slice(0, 7)} → ${a.to.slice(0, 7)}`);
let changed = false;
let keptAside = false;
try {
  sh(cmds.stop);
  // Still running: nothing has been changed yet, so leave her as she is.
  if (!(await stopped())) throw Object.assign(new Error('Clara didn’t stop, so the update wasn’t installed'), { untouched: true });
  changed = true;
  git('merge', '--ff-only', a.to);
  if (a.lockChanged) {
    if (fs.existsSync(modules)) {
      fs.rmSync(keptModules, { recursive: true, force: true });
      fs.renameSync(modules, keptModules);
      keptAside = true;
    }
    await install();
  }
  sh(cmds.build);
  sh(cmds.start);
  if (!(await healthy())) throw new Error('Clara didn’t start after the update');
  result.ok = true;
  if (keptAside) fs.rmSync(keptModules, { recursive: true, force: true });
} catch (e) {
  result.error = String(e?.message ?? e);
  if (e?.untouched) {
    log(`failed: ${result.error}.`);
    try {
      sh(cmds.start);
    } catch {
      /* she's still running */
    }
    result.rolledBack = true;
  } else {
    log(`failed: ${result.error}. Going back to ${a.from.slice(0, 7)}.`);
    try {
      try {
        sh(cmds.stop);
        await stopped();
      } catch {
        /* already stopped */
      }
      git('reset', '--hard', a.from);
      if (keptAside) {
        fs.rmSync(modules, { recursive: true, force: true });
        fs.renameSync(keptModules, modules);
      } else if (a.lockChanged && changed) await install();
      sh(cmds.build);
      sh(cmds.start);
      result.rolledBack = await healthy();
      if (!result.rolledBack) result.error += '; the previous version didn’t start either';
    } catch (e2) {
      result.error += `; going back failed too: ${String(e2?.message ?? e2)}`;
    }
  }
}
result.at = Date.now();
fs.writeFileSync(a.resultFile, JSON.stringify(result));
log(result.ok ? `updated to ${a.to.slice(0, 7)}` : `not updated: ${result.error}`);
