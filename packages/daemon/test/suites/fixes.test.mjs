// Tests for the "fix all but design" round. Usage: node test/suites/fixes.test.mjs <daemon dist dir>
// Runs against the scratch data dir (DOT_DATA_DIR) and a temporary plugins folder; no network except DNS for
// "localhost", and no real keychain entries are created.
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const dist = process.argv[2];
const pluginsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'clara-plugins-'));
process.env.DOT_PLUGINS_DIR = pluginsDir;
const imp = (p) => import(pathToFileURL(path.join(dist, p)).href);
let fails = 0;
const report = (ok, name, extra = '') => {
  if (!ok) fails++;
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${extra ? ` — ${extra}` : ''}`);
};
const throws = async (fn) => {
  try {
    await fn();
    return null;
  } catch (e) {
    return e;
  }
};

const { ROOT, configPath, paths } = await imp('core/config.js');

// ─── file tools can't reach Clara's own folder ──────────────────────────────
{
  const { resolveAllowed } = await imp('tools/machine.js');
  for (const p of [path.join(ROOT, 'dot.config.yaml'), path.join(ROOT, 'packages', 'daemon', 'dist', 'agent', 'permissions.js'), path.join(ROOT, '.git', 'config'), ROOT, configPath, path.join(paths.data, 'session.token')]) {
    const e = await throws(() => resolveAllowed(p));
    report(!!e && /private data|outside the allowed/.test(e.message), `resolveAllowed refuses ${path.relative(path.dirname(ROOT), p) || p}`, e?.message.slice(0, 60));
  }
  const desk = path.join(os.homedir(), 'Desktop', 'some-file.txt');
  const e = await throws(() => resolveAllowed(desk));
  report(!e, 'resolveAllowed still allows the Desktop', e?.message);
}

// ─── fs_write card shows the whole file; too long is refused ────────────────
{
  await imp('tools/machine.js');
  const { getTool } = await imp('agent/tools.js');
  const ctx = { profile: 'personal', profiles: ['personal'], task: { id: 't', origin: 'chat' } };
  const file = path.join(os.homedir(), 'Desktop', `clara-fix-test-${process.pid}.txt`);
  const body = 'x'.repeat(50_000);
  const g = await getTool('fs_write').gate({ path: file, content: body }, ctx);
  report(g.payload.content.length === 50_000 && g.editable.includes('content'), 'fs_write card holds all 50k characters and stays editable');
  const e = await throws(() => getTool('fs_write').gate({ path: file, content: 'y'.repeat(100_001) }, ctx));
  report(!!e && /in parts/.test(e.message), 'fs_write over 100k characters is refused at the gate', e?.message.slice(0, 60));
  report(!fs.existsSync(file), 'nothing was written by the gate');
}

// ─── browser: Control Center, local addresses ───────────────────────────────
{
  const { isControlCenter } = await imp('browser/manager.js');
  const { env } = await imp('core/config.js');
  const cc = ['http://localhost:PORT/', 'http://127.0.0.1:PORT/api/session', 'http://[::1]:PORT/', 'http://LOCALHOST.:PORT/', 'http://app.localhost:PORT/', 'http://0.0.0.0:PORT/', 'http://[::ffff:127.0.0.1]:PORT/'];
  for (const u of cc) report(isControlCenter(new URL(u.replace('PORT', env.port))), `isControlCenter: ${u}`);
  report(!isControlCenter(new URL('https://example.com/')) && !isControlCenter(new URL(`http://localhost:${Number(env.port) + 1}/`)), 'isControlCenter: other sites and ports are not');

  const { isLocalHost } = await imp('core/net.js');
  const cases = [['192.168.1.1', true], ['localhost', true], ['router.local', true], ['printer', true], ['10.0.0.5', true], ['8.8.8.8', false], ['93.184.215.14', false]];
  for (const [h, want] of cases) report((await isLocalHost(h)) === want, `isLocalHost(${h}) = ${want}`);

  await imp('tools/browser.js');
  const { getTool } = await imp('agent/tools.js');
  const ctx = { profile: 'personal', profiles: ['personal'], task: { id: 't', origin: 'chat' } };
  const local = await getTool('browser_open').gate({ url: 'http://192.168.1.1/admin' }, ctx);
  report(local?.kind === 'browser_action' && local.args.url === 'http://192.168.1.1/admin', 'browser_open asks before opening a home-network address');
  const pub = await getTool('browser_open').gate({ url: '8.8.8.8' }, ctx);
  report(pub === null, 'browser_open opens a public address without asking');
}

// ─── keychain: secrets are registered longest first; tokens after "Bearer" ──
{
  const { registerSecret, redact } = await imp('core/vault.js');
  registerSecret('abcd1234');
  registerSecret('abcd1234-longer-secret');
  report(redact('x abcd1234-longer-secret y') === 'x [REDACTED] y', 'redact replaces the longer of two overlapping secrets whole', redact('x abcd1234-longer-secret y'));
}

// ─── user messages and approval arguments are stored redacted ───────────────
{
  const { registerSecret } = await imp('core/vault.js');
  const SECRET = `pw-${process.pid}-hunter2-zz`;
  registerSecret(SECRET);
  const { addMessage, getMessage } = await imp('store/messages.js');
  const m = addMessage({ role: 'user', text: `my password is ${SECRET}`, profileIds: ['personal'], source: 'app' });
  const saved = getMessage(m.id);
  report(!saved.text.includes(SECRET) && saved.text.includes('[REDACTED]'), 'a saved secret typed in chat is stored redacted');
  const { createApproval, getApproval } = await imp('store/approvals.js');
  const a = createApproval({ taskId: null, profileId: 'personal', tool: 'email_send', kind: 'email', title: 't', summary: 's', reason: 'r', payload: { body: SECRET }, editableFields: [], toolCallId: 'c1', args: { body: `x ${SECRET}` }, activityId: null });
  const back = getApproval(a.id);
  report(!JSON.stringify(back.args).includes(SECRET) && !JSON.stringify(back.payload).includes(SECRET), 'approval payload and args are stored redacted');
}

// ─── documents: the limit applies after the profile filter ──────────────────
{
  const { docs } = await imp('store/misc.js');
  const mk = (id, profileId) => ({ id, profileId, name: `${id}.txt`, mime: 'text/plain', size: 1, sha256: id, path: '', source: 'upload', status: 'ready', title: id, docType: null, summary: null, facts: [], dates: [], text: '', error: null });
  const tag = `fx${process.pid}`;
  docs.insert(mk(`${tag}-b`, `prof-b-${tag}`));
  for (let i = 0; i < 3; i++) docs.insert(mk(`${tag}-a${i}`, `prof-a-${tag}`));
  const got = docs.list([`prof-b-${tag}`], 2);
  report(got.length === 1 && got[0].id === `${tag}-b`, 'docs.list finds an older document of this profile past newer ones of another');
  for (const id of [`${tag}-b`, `${tag}-a0`, `${tag}-a1`, `${tag}-a2`]) docs.remove(id);
}

// ─── LLM: a stream that ends early is a retryable error ─────────────────────
{
  const { anthropicProvider } = await imp('llm/anthropic.js');
  const { openAICompatProvider } = await imp('llm/openai.js');
  const realFetch = globalThis.fetch;
  const sse = (events, named = true) =>
    new Response(
      new ReadableStream({
        start(c) {
          for (const e of events) c.enqueue(new TextEncoder().encode(`${named && typeof e === 'object' ? `event: ${e.type}\n` : ''}data: ${typeof e === 'string' ? e : JSON.stringify(e)}\n\n`));
          c.close();
        },
      }),
      { status: 200, headers: { 'content-type': 'text/event-stream' } },
    );
  const start = [{ type: 'message_start', message: { usage: { input_tokens: 5 } } }, { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 't1', name: 'email_send' } }, { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: '{"to":["a@b.c"],"bo' } }];
  const params = { system: 's', messages: [{ role: 'user', content: 'hi' }], model: 'm' };
  globalThis.fetch = async () => sse(start);
  let e = await throws(() => anthropicProvider().chat(params));
  report(!!e && e.retryable === true && /ended before/.test(e.message), 'Anthropic: a stream cut mid tool call is a retryable error', e?.message);
  globalThis.fetch = async () => sse([...start, { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: 'dy":"x"}' } }, { type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 3 } }, { type: 'message_stop' }]);
  const r = await anthropicProvider().chat(params).catch((x) => x);
  report(r?.toolCalls?.[0]?.args?.body === 'x', 'Anthropic: a complete stream still returns the tool call');

  const compat = openAICompatProvider({ id: 'local', label: 'Local', baseUrl: () => 'http://127.0.0.1:9/v1', apiKey: () => 'k', configured: () => true, defaultModel: () => 'm', fastModel: () => 'm', style: 'compat', vision: false });
  globalThis.fetch = async () => sse([{ choices: [{ delta: { content: 'Half a sen' } }] }], false);
  e = await throws(() => compat.chat(params));
  report(!!e && e.retryable === true && /ended before/.test(e.message), 'Chat completions: a stream with no finish is a retryable error', e?.message);
  globalThis.fetch = async () => sse([{ choices: [{ delta: { content: 'Done.' } }] }, { choices: [{ delta: {}, finish_reason: 'stop' }] }, '[DONE]'], false);
  const r2 = await compat.chat(params).catch((x) => x);
  report(r2?.text === 'Done.', 'Chat completions: a finished stream returns its text', r2?.message);
  globalThis.fetch = realFetch;
}

// ─── calendars ──────────────────────────────────────────────────────────────
{
  const { expandIcs, editIcs, icsOccurrence, allDayEnd } = await imp('connectors/calendar.js');
  const ics = ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//t//t//EN', 'BEGIN:VEVENT', 'UID:standup-1', 'DTSTAMP:20261101T000000Z', 'DTSTART:20261201T150000Z', 'DTEND:20261201T153000Z', 'RRULE:FREQ=DAILY;COUNT=5', 'SUMMARY:Standup', 'END:VEVENT', 'END:VCALENDAR', ''].join('\r\n');
  const url = '/cal/standup.ics';
  const from = new Date('2026-11-30T00:00:00Z');
  const to = new Date('2026-12-10T00:00:00Z');
  const evs = expandIcs(ics, url, 'Work', from, to);
  report(evs.length === 5 && evs.every((x) => x.seriesId === `${url}#`), 'expandIcs: five daily occurrences, each tied to its series', `${evs.length}`);
  const third = evs[2];
  report(icsOccurrence(ics, third.id)?.start === third.start, 'icsOccurrence reads one occurrence by its id');
  const moved = editIcs(ics, third.id, { title: 'Standup (moved)' });
  const after = expandIcs(moved.data, url, 'Work', from, to);
  report(after.length === 5 && after[2].title === 'Standup (moved)' && after[1].title === 'Standup' && after[3].title === 'Standup', 'editIcs changes one occurrence and leaves the rest');
  const dropped = editIcs(moved.data, evs[1].id, null);
  const left = expandIcs(dropped.data, url, 'Work', from, to);
  report(left.length === 4 && !left.some((x) => x.start === evs[1].start) && /EXDATE/.test(dropped.data), 'editIcs deletes one occurrence with an EXDATE');
  const whole = editIcs(ics, `${url}#`, null);
  report(whole.data === null, 'editIcs on the series id deletes the whole event');
  report(allDayEnd('2026-12-05', '2026-12-05') === '2026-12-06' && allDayEnd('2026-12-05', undefined) === '2026-12-06' && allDayEnd('2026-12-05', '2026-12-08') === '2026-12-08', 'allDayEnd: a same-day or missing end becomes the next day');
}

// ─── mail ───────────────────────────────────────────────────────────────────
{
  const { outlookQuery, signBody } = await imp('connectors/mail.js');
  const q = outlookQuery('is:unread from:bob newer_than:2w older_than:1d after:2026/12/01 in:inbox');
  const dec1 = new Date(2026, 11, 1).getTime();
  report(q.unread && q.sinceDays === 14 && q.after === dec1 && q.before !== null && q.search === 'from:bob', 'outlookQuery reads unread, newer/older_than and after:, drops in:inbox', JSON.stringify(q));
  report(signBody('Hi', '— Sam') === 'Hi\n\n— Sam' && signBody('Hi\n\n— Sam', '— Sam') === 'Hi\n\n— Sam' && signBody('Hi', undefined) === 'Hi', 'signBody adds the signature once');
}

// ─── Sheets / Docs ──────────────────────────────────────────────────────────
{
  const { splitRange, isFormula, markdownParagraphs } = await imp('connectors/workspace.js');
  report(JSON.stringify(splitRange('Budget', ['Budget'])) === '{"tab":"Budget","cells":""}', 'splitRange: a bare tab name is a tab');
  report(JSON.stringify(splitRange('AB', [])) === '{"tab":"AB","cells":""}' && splitRange('A1:C3').cells === 'A1:C3' && splitRange("'My Tab'!B2").tab === 'My Tab', 'splitRange: letters alone are a tab, cells and quoted tabs parse');
  const f = ['=SUM(A1)', '+1+2', '@x', '-A1', '-2+3'];
  const nf = ['-5', '-$1,200.50', '-12%', 'hello', '- 3'];
  report(f.every(isFormula) && !nf.some(isFormula), 'isFormula: formulas yes, negative amounts no', `${f.filter((x) => !isFormula(x))} / ${nf.filter(isFormula)}`);
  const p = markdownParagraphs('***Both*** and **bold**\n\n- \nNext paragraph');
  const first = p[0];
  report(first.text === 'Both and bold' && first.marks.some((m) => m.bold && m.italic && m.start === 0 && m.end === 4), 'Markdown: ***x*** is bold italic with no stray asterisks', JSON.stringify(first));
  report(p.length === 2 && p[1].text === 'Next paragraph', 'Markdown: an empty "- " item does not join the next paragraph', JSON.stringify(p.map((x) => x.text)));
}

// ─── zip limits ─────────────────────────────────────────────────────────────
{
  const { checkedZip } = await imp('docs/formats.js');
  const { createRequire } = await import('node:module');
  const JSZip = createRequire(path.join(dist, 'index.js'))('jszip');
  const small = new JSZip();
  small.file('word/document.xml', '<w:document/>');
  const ok = await throws(async () => checkedZip(await small.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' }), 'document'));
  report(!ok, 'checkedZip accepts a normal file', ok?.message);
  const bomb = new JSZip();
  bomb.file('xl/sharedStrings.xml', Buffer.alloc(130 * 1024 * 1024));
  const buf = await bomb.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' });
  const e = await throws(() => checkedZip(buf, 'spreadsheet'));
  report(!!e, `checkedZip refuses a ${Math.round(buf.length / 1024)} KB file that unpacks to 130 MB`, e?.message);
}

// ─── memory: notes for every profile ask first ──────────────────────────────
{
  await imp('tools/memory.js');
  const { getTool } = await imp('agent/tools.js');
  const chat = { profile: 'personal', profiles: ['personal'], task: { id: 't', origin: 'chat' } };
  const bg = { ...chat, task: { id: 't', origin: 'heartbeat' } };
  const g = await getTool('memory_write').gate({ kind: 'preference', title: 'Prefers mornings', body: 'x', global: true }, chat);
  report(g?.kind === 'generic' && g.whitelistable === false && g.payload.body === 'x', 'memory_write global from chat shows a card first');
  report((await getTool('memory_write').gate({ kind: 'preference', title: 't', body: 'x' }, chat)) === null, 'memory_write for this profile needs no card');
  report((await getTool('memory_write').gate({ kind: 'preference', title: 't', body: 'x', global: true }, bg)) === null, 'memory_write global from background: no card (refused when it runs)');
  const r = await getTool('memory_write').run({ kind: 'preference', title: 't', body: 'x', global: true }, bg);
  report(r.isError, 'memory_write global from background is refused');
}

// ─── plugins: name claims, manifest limits, removal clean-up ────────────────
{
  const { checkManifest } = await imp('plugins/manifest.js');
  const tool = (i) => ({ name: `t${i}`, description: 'Does a thing for the test.', approval: 'never', parameters: { type: 'object', properties: {} } });
  const many = checkManifest({ name: 'many', title: 'Many', description: 'x', main: 'tools.mjs', tools: Array.from({ length: 65 }, (_, i) => tool(i)) }, () => true);
  report(many.errors.some((x) => /at most 64 tools/.test(x)), 'manifest: more than 64 tools is refused');
  const big = checkManifest({ name: 'big', title: 'Big', description: 'x', main: 'tools.mjs', tools: [{ ...tool(1), parameters: { type: 'object', properties: { a: { type: 'string', description: 'z'.repeat(20_000) } } } }] }, () => true);
  report(big.errors.some((x) => /too big/.test(x)), 'manifest: a 20 KB tool schema is refused');

  const { plugins } = await imp('plugins/registry.js');
  const { kvGet } = await imp('core/db.js');
  const write = (dir, m) => {
    fs.mkdirSync(path.join(pluginsDir, dir), { recursive: true });
    fs.writeFileSync(path.join(pluginsDir, dir, 'clara-plugin.json'), typeof m === 'string' ? m : JSON.stringify(m));
  };
  const name = `fixtest${process.pid}`;
  write('a-broken', { name, title: 'Broken', description: 'x', tools: 'nope' });
  write('b-real', { name, title: 'Real', description: 'A real plugin for the test.', secrets: [{ key: 'API_TOKEN', label: 'Token' }] });
  await plugins.rescan();
  const real = plugins.get(name);
  report(real?.dirName === 'b-real' && !!real.manifest, 'a broken folder can’t take a working plugin’s name', real ? `${real.dirName}: ${real.errors.join('; ')}` : 'missing');
  report(kvGet('plugins.known', {})[name]?.secrets?.includes('API_TOKEN'), 'the registry remembers the plugin’s secret keys');
  fs.rmSync(path.join(pluginsDir, 'b-real'), { recursive: true, force: true });
  fs.rmSync(path.join(pluginsDir, 'a-broken'), { recursive: true, force: true });
  await plugins.rescan();
  report(!kvGet('plugins.known', {})[name], 'a removed plugin’s secrets and data are forgotten');
}

// ─── supervisor lock ────────────────────────────────────────────────────────
{
  const { supervisorPipe, askSupervisor, askSupervisorSync } = await imp('core/instance.js');
  const pipe = supervisorPipe();
  report(process.platform !== 'win32' || pipe.startsWith('\\\\.\\pipe\\bearo-supervisor-'), 'the lock is a named pipe', pipe);
  report((await askSupervisor()) === null, 'no supervisor answers before one listens');
  const srv = net.createServer((s) => s.end('424242'));
  await new Promise((r) => srv.listen(pipe, r));
  report((await askSupervisor()) === 424242, 'the pipe answers with the supervisor’s pid');
  await new Promise((r) => srv.close(r));
  // The sync form blocks its own process while it waits, so the "supervisor" here is another process, as in real use.
  const { spawn } = await import('node:child_process');
  const child = spawn(process.execPath, ['-e', "const s=require('net').createServer(c=>c.end(String(process.pid)));s.listen(process.argv[1],()=>console.log('ready'))", pipe], { stdio: ['ignore', 'pipe', 'inherit'] });
  await new Promise((r) => child.stdout.once('data', r));
  report(askSupervisorSync() === child.pid, 'the service commands read the pid synchronously', String(child.pid));
  child.kill();
  await new Promise((r) => child.once('exit', r));
  await new Promise((r) => srv.listen(pipe, r));
  const second = net.createServer();
  const err = await new Promise((r) => {
    second.once('error', (e) => r(e));
    second.listen(pipe, () => r(null));
  });
  report(err?.code === 'EADDRINUSE', 'a second supervisor can’t take the pipe', err?.code ?? 'listened!');
  if (!err) second.close();
  await new Promise((r) => srv.close(r));
  report((await askSupervisor()) === null, 'after the supervisor exits nothing answers');
}

fs.rmSync(pluginsDir, { recursive: true, force: true });
console.log(fails ? `\n${fails} FAILED` : '\nall passed');
process.exit(fails ? 1 : 0);
