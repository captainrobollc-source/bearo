// Clara used to be called Bearo. Its Documents folders (Bearo Drafts, Bearo Plugins) are renamed on start and the
// paths saved in tasks and chats follow; a plugin with the old manifest name still loads, and `node bearo-dev.mjs`
// still runs the checker.
// Usage: node test/suites/renamed.test.mjs <daemon build dir> <scratch dir>
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const [dist, scratch] = process.argv.slice(2);
const docs = path.join(scratch, 'Documents');
process.env.DOT_DOCUMENTS_DIR = docs;
delete process.env.DOT_DRAFTS_DIR;
delete process.env.DOT_PLUGINS_DIR;
const imp = (p) => import(pathToFileURL(path.join(dist, p)).href);

let fails = 0;
const ok = (cond, name, extra = '') => {
  if (!cond) fails++;
  console.log(`${cond ? 'ok  ' : 'FAIL'} ${name}${extra ? ` — ${extra}` : ''}`);
};

// An install from before the rename: a draft, and a plugin with the old manifest name.
const oldDrafts = path.join(docs, 'Bearo Drafts');
const oldPlugins = path.join(docs, 'Bearo Plugins');
fs.mkdirSync(path.join(oldDrafts, 'Code output'), { recursive: true });
fs.writeFileSync(path.join(oldDrafts, 'Code output', 'chart.png'), 'png');
const { writeGuide } = await imp('plugins/guide.js');
const examples = path.join(scratch, 'guide');
writeGuide(examples);
const oldPlugin = path.join(oldPlugins, 'old-weather');
fs.cpSync(path.join(examples, '_examples', 'weather'), oldPlugin, { recursive: true });
fs.renameSync(path.join(oldPlugin, 'clara-plugin.json'), path.join(oldPlugin, 'bearo-plugin.json'));

const { draftsRoot, namedFolder, moveOldFolders } = await imp('docs/drafts.js');
const { pluginsDir, manifestPath } = await imp('plugins/registry.js');
const { db } = await imp('core/db.js');

ok(draftsRoot() === oldDrafts && pluginsDir() === oldPlugins, 'until they are renamed, the old folders are used', `${draftsRoot()} | ${pluginsDir()}`);

const saved = path.join(oldDrafts, 'Code output', 'chart.png');
const now = Date.now();
db.prepare("INSERT INTO tasks (id, title, goal, profile_ids, status, origin, created_at, updated_at, state) VALUES ('tsk_old', 't', 'g', '[]', 'done', 'chat', ?, ?, ?)").run(now, now, JSON.stringify({ file: saved }));
db.prepare("INSERT INTO messages (id, role, text, profile_ids, source, created_at, attachments) VALUES ('msg_old', 'assistant', ?, '[]', 'web', ?, '[]')").run(`Saved to ${saved}`, now);

moveOldFolders();
const newDrafts = path.join(docs, 'Clara Drafts');
const newPlugins = path.join(docs, 'Clara Plugins');
ok(!fs.existsSync(oldDrafts) && fs.existsSync(path.join(newDrafts, 'Code output', 'chart.png')), 'Bearo Drafts becomes Clara Drafts, with what was in it');
ok(!fs.existsSync(oldPlugins) && fs.existsSync(path.join(newPlugins, 'old-weather', 'bearo-plugin.json')), 'Bearo Plugins becomes Clara Plugins, plugins untouched');
ok(draftsRoot() === newDrafts && pluginsDir() === newPlugins && namedFolder('Drafts') === newDrafts, 'and the new folders are used from then on');
const state = JSON.parse(db.prepare("SELECT state FROM tasks WHERE id = 'tsk_old'").get().state);
const text = db.prepare("SELECT text FROM messages WHERE id = 'msg_old'").get().text;
ok(state.file === path.join(newDrafts, 'Code output', 'chart.png') && fs.existsSync(state.file), 'a path a task saved points at the renamed folder', state.file);
ok(text.includes('Clara Drafts') && !text.includes('Bearo Drafts'), 'and so does one in the chat', text);

// Run again (the next start): nothing to do, nothing breaks; an old folder made again by hand is left alone.
fs.mkdirSync(oldDrafts);
moveOldFolders();
ok(fs.existsSync(oldDrafts) && fs.existsSync(newDrafts) && draftsRoot() === newDrafts, 'when both exist, neither is touched and the new one is used');

// The old manifest name still loads; the new one wins when both are there.
ok(path.basename(manifestPath(path.join(newPlugins, 'old-weather'))) === 'bearo-plugin.json', 'a plugin with only bearo-plugin.json is found');
ok(path.basename(manifestPath(path.join(examples, '_examples', 'weather'))) === 'clara-plugin.json', 'a plugin with clara-plugin.json uses it');

// The checker: by its new name, and by its old one.
writeGuide(newPlugins);
const run = (script, ...args) => {
  const r = spawnSync(process.execPath, [path.join(newPlugins, script), ...args], { cwd: newPlugins, encoding: 'utf8', timeout: 60_000 });
  return { code: r.status, out: `${r.stdout ?? ''}${r.stderr ?? ''}` };
};
const a = run('clara-dev.mjs', 'check', 'old-weather');
ok(a.code === 0 && /All good/.test(a.out), 'clara-dev.mjs checks a plugin with the old manifest name', a.out.trim().slice(-160));
const b = run('bearo-dev.mjs', 'check', 'old-weather');
ok(b.code === 0 && /All good/.test(b.out), 'node bearo-dev.mjs still runs the checker', b.out.trim().slice(-160));

// A later start after a version that didn't fix every place: paths saved under the old name (a made file's document
// and its source file) are fixed then.
fs.rmSync(oldDrafts, { recursive: true, force: true });
const { kvGet, kvSet } = await imp('core/db.js');
ok(kvGet('renamed.paths.drafts', false) === true, 'once saved paths are fixed, that’s remembered (no scan on every start)');
kvSet('renamed.paths.drafts', null);
const { paths } = await imp('core/config.js');
const oldFile = path.join(oldDrafts, 'Code output', 'chart.png');
db.prepare(
  "INSERT INTO documents (id, profile_id, name, mime, size, sha256, path, source, status, summary, facts, created_at) VALUES ('doc_old', 'personal', 'chart.png', 'image/png', 1, 'x', 'p', 'draft', 'ready', ?, ?, ?)",
).run(`Saved in ${oldFile}`, JSON.stringify([{ label: 'File', value: oldFile }]), now);
const lib = path.join(paths.files, 'personal');
fs.mkdirSync(lib, { recursive: true });
fs.writeFileSync(path.join(lib, 'doc_old.source.json'), JSON.stringify({ file: oldFile, folder: 'Code output' }));
moveOldFolders();
const doc = db.prepare("SELECT summary, facts FROM documents WHERE id = 'doc_old'").get();
const src = JSON.parse(fs.readFileSync(path.join(lib, 'doc_old.source.json'), 'utf8'));
ok(!/Bearo Drafts/.test(doc.summary + doc.facts) && /Clara Drafts/.test(doc.facts), 'a saved document’s path points at Clara Drafts on a later start', doc.facts);
ok(src.file === path.join(newDrafts, 'Code output', 'chart.png'), 'and so does the file it was made from', src.file);

// Fresh-start lines saved before the rename still start a chat over.
const { renameOldFreshStarts, FRESH_START } = await imp('store/chats.js');
db.prepare("INSERT INTO messages (id, role, text, profile_ids, source, created_at, attachments) VALUES ('msg_fresh', 'system', ?, '[]', 'system', ?, '[]')").run(
  'Fresh start — Bearo won’t use anything above this line.',
  now,
);
ok(renameOldFreshStarts() === 1 && db.prepare("SELECT text FROM messages WHERE id = 'msg_fresh'").get().text === FRESH_START, 'an old fresh-start line gets the new text');
ok(renameOldFreshStarts() === 0, 'and the next start has nothing to do');

console.log(fails ? `\n${fails} FAILED` : '\nall passed');
process.exit(fails ? 1 : 0);
