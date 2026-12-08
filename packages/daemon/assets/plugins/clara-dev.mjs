#!/usr/bin/env node
// clara-dev.mjs: check and try Clara plugins without Clara running. Written by Clara; changes are overwritten.
//
//   node clara-dev.mjs check <plugin-folder>
//   node clara-dev.mjs run <plugin-folder> <tool_name> ['{"json": "arguments"}']
//   node clara-dev.mjs test <plugin-folder> [test-name]
//
// "run" uses the same limits as Clara: the plugin can read only its own folder, can't write files or start programs.
// Secrets come from environment variables named CLARA_SECRET_<KEY> (e.g. CLARA_SECRET_API_TOKEN; BEARO_SECRET_<KEY>,
// from when Clara was called Bearo, works too).
// clara.storage works but isn't kept between runs here.
// "test" asks the running Clara to run the plugin's tests/*.json (simulated: nothing real is sent or changed). It needs
// "Let coding agents run tests" turned on in Clara → Plugins → Make one with AI.

import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __name = (f) => f;
/*__CHECKS__*/

const SCRIPT = fileURLToPath(import.meta.url);
const HERE = path.dirname(SCRIPT);
const [, , cmd, ...rest] = process.argv;

// A plugin's manifest: clara-plugin.json, or bearo-plugin.json (its name when Clara was called Bearo).
const manifestOf = (folder) => {
  const now = path.join(folder, 'clara-plugin.json');
  const old = path.join(folder, 'bearo-plugin.json');
  return !fs.existsSync(now) && fs.existsSync(old) ? old : now;
};
const SECRET_ENV = /^(CLARA|BEARO)_SECRET_/;

const red = (s) => (process.stdout.isTTY ? `\x1b[31m${s}\x1b[0m` : s);
const green = (s) => (process.stdout.isTTY ? `\x1b[32m${s}\x1b[0m` : s);
const yellow = (s) => (process.stdout.isTTY ? `\x1b[33m${s}\x1b[0m` : s);

function usage(code = 1) {
  console.log(
    'Usage:\n  node clara-dev.mjs check <plugin-folder>\n  node clara-dev.mjs run <plugin-folder> <tool_name> [\'{"json": "arguments"}\']\n  node clara-dev.mjs test <plugin-folder> [test-name]',
  );
  process.exit(code);
}

function resolveFolder(arg) {
  if (!arg) usage();
  for (const base of [process.cwd(), HERE]) {
    const p = path.resolve(base, arg);
    if (fs.existsSync(manifestOf(p))) return p;
  }
  const p = path.resolve(process.cwd(), arg);
  if (!fs.existsSync(p)) {
    console.log(red(`✗ No folder "${arg}".`));
    process.exit(1);
  }
  return p;
}

function findLinks(dir, rel = '') {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const abs = path.join(dir, e.name);
    const r = rel ? `${rel}/${e.name}` : e.name;
    const st = fs.lstatSync(abs);
    if (st.isSymbolicLink()) return r;
    if (st.isDirectory()) {
      const found = findLinks(abs, r);
      if (found) return found;
    }
  }
  return null;
}

/** Run the plugin's main file in a child process with Clara's limits. */
function sandboxed(folder, main, mode, fn = '', args = '{}') {
  const allow = (p, dir) => `--allow-fs-read=${path.resolve(p).replace(/\\/g, '/')}${dir ? '/' : ''}`;
  const env = {};
  for (const k of ['SYSTEMROOT', 'SystemRoot', 'TZ']) if (process.env[k]) env[k] = process.env[k];
  for (const [k, v] of Object.entries(process.env)) if (SECRET_ENV.test(k)) env[k] = v;
  const r = spawnSync(
    process.execPath,
    ['--permission', allow(folder, true), allow(SCRIPT, false), '--max-old-space-size=256', SCRIPT, '__child', mode, path.join(folder, main), fn, args],
    { cwd: folder, env, encoding: 'utf8', timeout: 900_000, maxBuffer: 64 * 1024 * 1024 },
  );
  const out = r.stdout ?? '';
  const i = out.lastIndexOf('\n@@CLARA@@');
  const logs = (i >= 0 ? out.slice(0, i) : out).trim();
  let result = null;
  if (i >= 0) {
    try {
      result = JSON.parse(out.slice(i + 10));
    } catch {
      /* fall through */
    }
  }
  return { result, logs, stderr: (r.stderr ?? '').trim(), status: r.status, error: r.error };
}

async function child(mode, mainPath, fn, argsJson) {
  const secrets = {};
  for (const k of Object.keys(process.env)) {
    if (SECRET_ENV.test(k)) {
      secrets[k.replace(SECRET_ENV, '')] = process.env[k];
      delete process.env[k];
    }
  }
  const done = (value) => process.stdout.write(`\n@@CLARA@@${JSON.stringify(value)}`);
  let mod;
  try {
    const m = await import(pathToFileURL(mainPath).href);
    mod = m.default && typeof m.default === 'object' ? { ...m.default, ...m } : { ...m };
  } catch (e) {
    return done({ ok: false, error: `The main file failed to load: ${e?.stack || e}` });
  }
  const exportsList = Object.keys(mod).filter((k) => typeof mod[k] === 'function');
  if (mode === 'exports') return done({ ok: true, exports: exportsList });
  if (typeof mod[fn] !== 'function') return done({ ok: false, error: `The main file has no exported function "${fn}". It exports: ${exportsList.join(', ') || 'nothing'}.` });
  let args;
  try {
    args = JSON.parse(argsJson || '{}');
  } catch (e) {
    return done({ ok: false, error: `The arguments aren't valid JSON: ${e.message}` });
  }
  const store = new Map();
  const clara = {
    profile: { id: 'personal', name: 'Personal' },
    signal: new AbortController().signal,
    secret: async (key) => secrets[key] ?? null,
    progress: (t) => console.log(`[progress] ${t}`),
    log: (...a) => console.log(...a),
    storage: {
      get: async (k) => (store.has(k) ? store.get(k) : null),
      set: async (k, v) => void store.set(k, v),
      delete: async (k) => void store.delete(k),
    },
  };
  try {
    const r = await mod[fn](args, clara);
    done({ ok: true, result: r === undefined || r === null ? { text: 'Done.' } : typeof r === 'string' ? { text: r } : r });
  } catch (e) {
    done({ ok: false, error: e?.message ?? String(e), stack: e?.stack ?? null });
  }
}

function check(arg) {
  const folder = resolveFolder(arg);
  let failed = false;
  const bad = (m) => {
    failed = true;
    console.log(red(`✗ ${m}`));
  };
  const warn = (m) => console.log(yellow(`! ${m}`));
  const good = (m) => console.log(green(`✓ ${m}`));
  console.log(`Checking ${folder}\n`);

  const mPath = manifestOf(folder);
  if (!fs.existsSync(mPath)) {
    bad('No clara-plugin.json in this folder.');
    process.exit(1);
  }
  let raw;
  try {
    raw = JSON.parse(fs.readFileSync(mPath, 'utf8').replace(/^﻿/, ''));
  } catch (e) {
    bad(`clara-plugin.json isn't valid JSON: ${e.message}`);
    process.exit(1);
  }
  const res = checkManifest(raw, (rel) => fs.existsSync(path.join(folder, rel)));
  for (const e of res.errors) bad(e);
  for (const w of res.warnings) warn(w);
  const m = res.manifest;
  if (m) good(`clara-plugin.json: "${m.title}" with ${m.tools.length} tool${m.tools.length === 1 ? '' : 's'}`);

  const skillsDir = path.join(folder, 'skills');
  if (fs.existsSync(skillsDir)) {
    const names = new Set();
    for (const f of fs.readdirSync(skillsDir).filter((x) => x.toLowerCase().endsWith('.md'))) {
      const r = parseSkill(`skills/${f}`, fs.readFileSync(path.join(skillsDir, f), 'utf8'));
      for (const e of r.errors) bad(e);
      if (r.skill) {
        if (names.has(r.skill.name)) bad(`skills/${f}: the skill name "${r.skill.name}" is used twice.`);
        else good(`skill "${r.skill.name}"`);
        names.add(r.skill.name);
      }
    }
  }

  const testsDir = path.join(folder, 'tests');
  if (fs.existsSync(testsDir)) {
    // Follows links, like Clara: a file that is really somewhere else on disk doesn't count.
    const inside = (rel) => {
      try {
        const root = fs.realpathSync(folder);
        const abs = fs.realpathSync(path.resolve(root, rel));
        return abs.startsWith(root + path.sep) && fs.statSync(abs).isFile();
      } catch {
        return false;
      }
    };
    const files = fs.readdirSync(testsDir).filter((x) => x.toLowerCase().endsWith('.json')).sort();
    if (files.length > 50) bad(`tests/ has ${files.length} test files; Clara runs at most 50.`);
    for (const f of files.slice(0, 50)) {
      let rawTest;
      try {
        rawTest = JSON.parse(fs.readFileSync(path.join(testsDir, f), 'utf8').replace(/^\uFEFF/, ''));
      } catch (e) {
        bad(`tests/${f} isn't valid JSON: ${e.message}`);
        continue;
      }
      const t = checkTest(f.replace(/\.json$/i, ''), rawTest, inside);
      for (const e of t.errors) bad(`tests/${f}: ${e}`);
      for (const w of t.warnings) warn(`tests/${f}: ${w}`);
      if (t.test) {
        const known = new Set(m?.tools.map((x) => x.name) ?? []);
        const prefix = m ? `plugin_${m.name.replace(/-/g, '_')}__` : null;
        for (const x of [...t.test.steps.map((y) => y.tool), ...t.test.expect.tools.map((y) => y.tool), ...t.test.expect.notTools, ...t.test.expect.approvals.map((y) => y.tool), ...Object.keys(t.test.tools)])
          if (prefix && x.startsWith(prefix) && !known.has(x.slice(prefix.length))) warn(`tests/${f}: "${x}" isn't one of this plugin's tools.`);
        for (const x of t.test.realTools) if (m && !known.has(x)) bad(`tests/${f}: "realTools" lists "${x}", which isn't one of this plugin's tools.`);
        if (t.test.realTools.length && m && !m.main) bad(`tests/${f}: "realTools" needs code to run, but plugin.json has no "main".`);
        for (const k of Object.keys(t.test.secrets)) if (m && !m.secrets.some((x) => x.key === k)) warn(`tests/${f}: "secrets" → "${k}" isn't one of this plugin's "secrets".`);
        good(`test "${t.test.name}"`);
      }
    }
  }

  const link = findLinks(folder);
  if (link) bad(`"${link}" is a link (shortcut). Clara refuses plugins with links; copy the files in instead.`);

  if (m?.main) {
    const r = sandboxed(folder, m.main, 'exports');
    if (r.logs) console.log(r.logs);
    if (!r.result) bad(`Couldn't load ${m.main}: ${r.stderr || r.error?.message || 'no output'}`);
    else if (!r.result.ok) bad(r.result.error);
    else {
      const missing = m.tools.filter((t) => !r.result.exports.includes(t.name)).map((t) => t.name);
      if (missing.length) bad(`${m.main} doesn't export: ${missing.join(', ')}. Export one async function per tool, with the tool's exact name.`);
      else good(`${m.main} loads with Clara's limits and exports every tool`);
      if (r.result.exports.includes('check')) good('has a check() for the Test button');
    }
  }

  console.log(failed ? red('\nFix the problems above, then run the check again.') : green('\nAll good. Open Clara → Plugins to review and turn it on.'));
  process.exit(failed ? 1 : 0);
}

function run(arg, fn, args) {
  const folder = resolveFolder(arg);
  if (!fn) usage();
  let raw;
  try {
    raw = JSON.parse(fs.readFileSync(manifestOf(folder), 'utf8').replace(/^﻿/, ''));
  } catch (e) {
    console.log(red(`✗ Can't read clara-plugin.json: ${e.message}`));
    process.exit(1);
  }
  const res = checkManifest(raw, (rel) => fs.existsSync(path.join(folder, rel)));
  if (!res.manifest) {
    for (const e of res.errors) console.log(red(`✗ ${e}`));
    process.exit(1);
  }
  const m = res.manifest;
  if (fn !== 'check' && !m.tools.some((t) => t.name === fn)) {
    console.log(red(`✗ No tool "${fn}" in clara-plugin.json. Tools: ${m.tools.map((t) => t.name).join(', ') || 'none'}.`));
    process.exit(1);
  }
  for (const s of m.secrets) if (!s.optional && !process.env[`CLARA_SECRET_${s.key}`] && !process.env[`BEARO_SECRET_${s.key}`]) console.log(yellow(`! CLARA_SECRET_${s.key} isn't set, so clara.secret('${s.key}') returns null.`));
  const r = sandboxed(folder, m.main, 'run', fn, args || '{}');
  if (r.logs) console.log(r.logs);
  if (!r.result) {
    console.log(red(`✗ The tool didn't finish: ${r.stderr || r.error?.message || 'no output'}`));
    process.exit(1);
  }
  if (!r.result.ok) {
    console.log(red(`✗ Error: ${r.result.error}`));
    if (r.result.stack) console.log(r.result.stack);
    process.exit(1);
  }
  const out = r.result.result;
  console.log(green('✓ Result') + (out.summary ? ` (${out.summary})` : '') + ':\n');
  console.log(typeof out.text === 'string' ? out.text : JSON.stringify(out, null, 2));
  if (out.data !== undefined) console.log(`\ndata: ${JSON.stringify(out.data, null, 2).slice(0, 4000)}`);
}

// ─── test: run tests/*.json in the running Clara ────────────────────────────

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const secs = (ms) => (ms < 60_000 ? `${Math.max(1, Math.round(ms / 1000))}s` : `${Math.floor(ms / 60_000)}m ${Math.round((ms % 60_000) / 1000)}s`);
const clip = (s, n) => {
  const t = String(s ?? '').replace(/\s+/g, ' ').trim();
  return t.length > n ? `${t.slice(0, n)}…` : t;
};

async function test(arg, only) {
  const folder = resolveFolder(arg);
  let manifest;
  try {
    manifest = JSON.parse(fs.readFileSync(manifestOf(folder), 'utf8').replace(/^\uFEFF/, ''));
  } catch (e) {
    console.log(red(`✗ Can't read clara-plugin.json: ${e.message}`));
    process.exit(1);
  }
  const name = manifest?.name;
  if (path.resolve(path.dirname(folder)) !== path.resolve(HERE)) {
    console.log(red(`✗ Clara only runs tests for plugins in its plugins folder (${HERE}). Move the plugin folder there first.`));
    process.exit(1);
  }
  const devFile = path.join(HERE, '.clara-dev.json');
  let dev;
  try {
    dev = JSON.parse(fs.readFileSync(devFile, 'utf8'));
  } catch {
    console.log(
      red('✗ Clara isn\'t letting coding agents run tests yet.') +
        '\n  Ask the user to open Clara → Plugins → "Make one with AI" and turn on "Let coding agents run tests".' +
        '\n  Or they can run the tests themselves: Clara → Plugins → the plugin\'s Tests button.',
    );
    process.exit(2);
  }
  const call = async (method, p, body) => {
    let res;
    try {
      res = await fetch(`${dev.url}/dev/plugins/${encodeURIComponent(name)}${p}`, {
        method,
        headers: { 'x-clara-dev-key': dev.key, ...(body ? { 'content-type': 'application/json' } : {}) },
        body: body ? JSON.stringify(body) : undefined,
      });
    } catch (e) {
      console.log(red(`✗ Couldn't reach Clara at ${dev.url}. Is it running? (${e.cause?.code ?? e.message})`));
      process.exit(2);
    }
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      console.log(red(`✗ ${data.error ?? `Clara answered ${res.status}`}`));
      process.exit(res.status === 401 ? 2 : 1);
    }
    return data;
  };

  const { run } = await call('POST', '/tests/run', only ? { test: only } : {});
  console.log(`Running ${only ? `"${only}"` : 'the tests'} for ${name} in Clara (simulated: nothing real is sent or changed)…\n`);
  const shown = new Set();
  let last = run;
  for (;;) {
    await sleep(2000);
    const snap = await call('GET', '/tests');
    if (!snap.run || snap.run.startedAt !== run.startedAt) {
      console.log(red('✗ The run was replaced by another one.'));
      process.exit(1);
    }
    last = snap.run;
    for (const r of last.results) {
      if (shown.has(r.test)) continue;
      shown.add(r.test);
      printResult(r, name);
    }
    if (!last.running) break;
  }
  const passed = last.results.filter((r) => r.passed).length;
  const planned = last.planned?.length ? last.planned : last.results.map((r) => r.test);
  const total = planned.length;
  const notRun = planned.filter((t) => !shown.has(t));
  if (notRun.length) console.log(red(`✗ Didn't run (the run was stopped): ${notRun.join(', ')}`));
  console.log(passed === total && total ? green(`\n${passed} of ${total} passed.`) : red(`\n${passed} of ${total} passed.`));
  console.log(`Full results (every step and tool result): ${path.join(HERE, '_test-results', name)}`);
  process.exit(passed === total && total ? 0 : 1);
}

function printResult(r, plugin) {
  const prefix = `plugin_${plugin.replace(/-/g, '_')}__`;
  const short = (t) => (t.startsWith(prefix) ? t.slice(prefix.length) : t);
  console.log(`${r.passed ? green('✓') : red('✗')} ${r.test} ${yellow(`(${secs(r.durationMs)}${r.model ? `, ${r.model}` : ''})`)}`);
  if (r.passed) return;
  for (const c of r.checks) {
    if (c.passed) continue;
    console.log(red(`    ✗ ${c.label}`));
    if (c.detail) console.log(`      ${clip(c.detail, 400)}`);
  }
  if (r.steps.length) {
    console.log('    What Clara did:');
    r.steps.forEach((s, i) => {
      const args = Object.keys(s.args).length ? ` ${clip(JSON.stringify(s.args), 160)}` : '';
      const tags = [s.approval ? `approval: ${s.approval}` : null, s.error ? 'error' : null, !s.simulated && s.tool.startsWith('plugin_') ? 'ran your code' : null]
        .filter(Boolean)
        .join(', ');
      console.log(`      ${i + 1}. ${short(s.tool)}${args}${s.element ? ` on ${s.element}` : ''}${tags ? ` [${tags}]` : ''}`);
      console.log(`         → ${clip(s.result, 200)}`);
    });
  }
  const requests = (r.requests ?? []).filter((q) => !/\.(css|m?js|png|jpe?g|gif|svg|ico|webp|woff2?)(\?|$)/i.test(q.url));
  if (requests.length) {
    console.log('    Requests the test answered:');
    for (const q of requests.slice(0, 15)) {
      console.log(`      ${q.method} ${q.url} → ${q.status}${q.from === 'plugin' ? ' (your code)' : ''}`);
      if (q.body) console.log(`         body: ${clip(q.body.replace(/\s+/g, ' '), 200)}`);
    }
    if (requests.length > 15) console.log(`      … ${requests.length - 15} more in the results file`);
  }
  if (r.pluginLogs?.length) {
    console.log('    Your plugin logged:');
    for (const l of r.pluginLogs.slice(-15)) console.log(`      ${clip(l.replace(/\s+/g, ' '), 300)}`);
  }
  if (r.reply) console.log(`    Reply: ${clip(r.reply, 500)}`);
  console.log('');
}

if (cmd === '__child') await child(...rest);
else if (cmd === 'check') check(rest[0]);
else if (cmd === 'run') run(rest[0], rest[1], rest[2]);
else if (cmd === 'test') await test(rest[0], rest[1]);
else usage(cmd === undefined || cmd === 'help' || cmd === '--help' ? 0 : 1);
