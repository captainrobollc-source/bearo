#!/usr/bin/env node
// npm test: Clara's own tests. None calls an AI provider or touches a real account: browser tests drive Chrome against
// made-up pages, and Telegram, Google and Microsoft are stubbed. Two need the internet: mcp installs a small package
// with npx, and the Python sandbox downloads its libraries once (kept in the system temp folder, hash-checked).
//
// The daemon is compiled into packages/daemon/.test-build, and each suite in test/suites runs with its own empty data
// and drafts folders, an empty .env and no API keys or tokens in its environment, so nothing touches Clara's real data.
//
//   npm test                         every suite
//   npm test -- clicks downloads     only these (file names without .test.mjs)
//   npm test -- --jobs 1             one at a time (default: 3 at once)
//   npm test -- --no-build           reuse the last build
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DAEMON = path.resolve(HERE, '..');
const BUILD = path.join(DAEMON, '.test-build');
const SUITES = path.join(HERE, 'suites');
const SANDBOX_CACHE = path.join(os.tmpdir(), 'clara-test-sandbox');
const TIMEOUT_MS = 10 * 60_000;

const args = process.argv.slice(2);
let jobs = 3;
let build = true;
const only = [];
for (let i = 0; i < args.length; i++) {
  if (args[i] === '--jobs') jobs = Math.max(1, Number(args[++i]) || 1);
  else if (args[i] === '--no-build') build = false;
  else only.push(args[i].replace(/\.test\.mjs$/, ''));
}
const all = fs
  .readdirSync(SUITES)
  .filter((f) => f.endsWith('.test.mjs'))
  .map((f) => f.slice(0, -'.test.mjs'.length))
  .sort();
const unknown = only.filter((n) => !all.includes(n));
if (unknown.length) {
  console.error(`No suite named ${unknown.join(', ')}. Suites: ${all.join(', ')}`);
  process.exit(2);
}
const picked = only.length ? all.filter((n) => only.includes(n)) : all;

if (build || !fs.existsSync(BUILD)) {
  console.log('Building the daemon for testing…');
  fs.rmSync(BUILD, { recursive: true, force: true });
  const tsc = createRequire(path.join(DAEMON, 'package.json')).resolve('typescript/bin/tsc');
  const b = spawnSync(process.execPath, [tsc, '-p', path.join(DAEMON, 'tsconfig.json'), '--outDir', BUILD], { stdio: 'inherit' });
  if (b.status !== 0) {
    console.error('The build failed.');
    process.exit(1);
  }
}

const WORK = fs.mkdtempSync(path.join(os.tmpdir(), 'clara-test-'));
const EMPTY_ENV = path.join(WORK, 'empty.env');
fs.writeFileSync(EMPTY_ENV, '');
fs.mkdirSync(SANDBOX_CACHE, { recursive: true });

// Keys, tokens and passwords never reach a suite, wherever they come from.
const SECRET_NAME = /(KEY|TOKEN|SECRET|PASSWORD|PASS|CHAT_ID|CLIENT_ID|CLARA_SECRET_|BEARO_SECRET_)/i;
const baseEnv = Object.fromEntries(Object.entries(process.env).filter(([k]) => !SECRET_NAME.test(k)));

function runSuite(name) {
  const dir = path.join(WORK, name);
  for (const d of ['data', 'drafts', 'plugins', 'scratch']) fs.mkdirSync(path.join(dir, d), { recursive: true });
  const env = {
    ...baseEnv,
    DOT_DATA_DIR: path.join(dir, 'data'),
    DOT_DRAFTS_DIR: path.join(dir, 'drafts'),
    DOT_PLUGINS_DIR: path.join(dir, 'plugins'),
    DOT_SANDBOX_DIR: SANDBOX_CACHE,
    DOT_ENV_FILE: EMPTY_ENV,
    DOT_CONFIG: path.join(dir, 'no-config.yaml'),
    DOT_LOG_LEVEL: 'error',
    // Keys a suite saves go to a keychain area of their own, never next to the real ones.
    DOT_KEYCHAIN_SERVICE: 'dot-clone-test',
  };
  const t0 = Date.now();
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [path.join(SUITES, `${name}.test.mjs`), BUILD, path.join(dir, 'scratch')], { cwd: dir, env, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    child.stdout.on('data', (d) => (out += d));
    child.stderr.on('data', (d) => (out += d));
    const timer = setTimeout(() => {
      out += `\n(stopped: still running after ${TIMEOUT_MS / 60_000} minutes)`;
      child.kill();
    }, TIMEOUT_MS);
    child.on('close', (code) => {
      clearTimeout(timer);
      fs.writeFileSync(path.join(dir, 'output.txt'), out);
      const failed = out.split('\n').filter((l) => l.startsWith('FAIL'));
      resolve({ name, passed: code === 0 && !failed.length, code, failed, out, secs: Math.round((Date.now() - t0) / 1000) });
    });
  });
}

const results = [];
const queue = [...picked];
console.log(`Running ${picked.length} suite${picked.length === 1 ? '' : 's'}, ${Math.min(jobs, picked.length)} at a time…\n`);
await Promise.all(
  Array.from({ length: Math.min(jobs, queue.length) }, async () => {
    for (let name = queue.shift(); name; name = queue.shift()) {
      const r = await runSuite(name);
      results.push(r);
      const passes = (r.out.match(/^ok\b/gm) ?? []).length;
      console.log(`${r.passed ? 'ok  ' : 'FAIL'} ${name} (${passes} checks, ${r.secs}s)`);
      if (!r.passed) {
        for (const l of r.failed.slice(0, 8)) console.log(`       ${l.slice(0, 200)}`);
        if (!r.failed.length) console.log(`       exit ${r.code}: ${r.out.trim().split('\n').slice(-3).join(' / ').slice(0, 300)}`);
      }
    }
  }),
);

const bad = results.filter((r) => !r.passed);
if (bad.length) {
  console.log(`\n${bad.length} of ${results.length} suites failed. Full output: ${WORK}\\<suite>\\output.txt`);
  process.exit(1);
}
fs.rmSync(WORK, { recursive: true, force: true });
console.log(`\nAll ${results.length} suites passed.`);
