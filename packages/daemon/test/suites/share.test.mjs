// Sharing plugins, skills and connectors as .clara files: what goes in the file (never keys or a plugin's own records),
// what the preview shows, paths that are refused, and how each kind arrives on the other side (plugins and hand-added
// connectors turned off, connectors without keys or the sender's read-only list, catalog connectors via the catalog).
// Usage: node test/suites/share.test.mjs <daemon build dir>   (with DOT_PLUGINS_DIR set to an empty folder)
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const dist = process.argv[2];
if (!process.env.DOT_PLUGINS_DIR) throw new Error('Set DOT_PLUGINS_DIR to an empty folder (npm test does).');
const imp = (p) => import(pathToFileURL(path.join(dist, p)).href);

let fails = 0;
const ok = (cond, name, extra = '') => {
  if (!cond) fails++;
  console.log(`${cond ? 'ok  ' : 'FAIL'} ${name}${extra ? ` — ${extra}` : ''}`);
};
const refused = async (fn, re, name) => {
  try {
    await fn();
    ok(false, name, 'was not refused');
  } catch (e) {
    ok(re.test(e.message) && e.status === 400, name, e.message.slice(0, 140));
  }
};

const dir = process.env.DOT_PLUGINS_DIR;
const { writeGuide } = await imp('plugins/guide.js');
writeGuide(dir);
const weather = path.join(dir, 'weather');
fs.cpSync(path.join(dir, '_examples', 'weather'), weather, { recursive: true });
// What a plugin folder can hold that must never travel: hidden files, test results, installed packages.
fs.writeFileSync(path.join(weather, '.env'), 'SECRET=do-not-share-1');
fs.mkdirSync(path.join(weather, '_test-results'));
fs.writeFileSync(path.join(weather, '_test-results', 'last.json'), '{"secret":"do-not-share-2"}');
fs.mkdirSync(path.join(weather, 'node_modules', 'x'), { recursive: true });
fs.writeFileSync(path.join(weather, 'node_modules', 'x', 'index.js'), '// do-not-share-3');

const { kvSet } = await imp('core/db.js');
const { config, paths } = await imp('core/config.js');
const { plugins, MY_SKILLS } = await imp('plugins/registry.js');
const wsp = await imp('server/workspace.js');
const { exportShare, previewShare, importShare, withoutKeys, argsWithoutKeys } = await imp('server/share.js');
await plugins.rescan();
kvSet('reports.name', 'Sam');

// ── a plugin ──
await plugins.setEnabled('weather', true);
const pfile = exportShare('plugin', 'weather');
const pjson = JSON.parse(pfile.text);
const paths1 = pjson.files.map((f) => f.path).sort();
ok(pfile.fileName === 'weather.clara' && pjson.format === 'clara-share' && pjson.from === 'Sam', 'a plugin is saved as weather.clara, with who sent it');
ok(paths1.includes('clara-plugin.json') && paths1.includes('tools.mjs') && paths1.some((p) => p.startsWith('skills/')), 'it holds the plugin’s own files', paths1.join(', '));
ok(!/do-not-share/.test(Buffer.from(pfile.text).toString()) && !pjson.files.some((f) => /^(\.|_test-results|node_modules)/.test(f.path)), 'and not hidden files, test results or packages');
await refused(() => exportShare('plugin', MY_SKILLS), /one at a time/, 'your own skills are shared one at a time, not as a plugin');

// The partner's Clara doesn't have it yet.
fs.rmSync(weather, { recursive: true, force: true });
await plugins.rescan();
const pv = previewShare(pfile.text);
ok(pv.kind === 'plugin' && pv.name === 'weather' && pv.from === 'Sam' && !pv.replaces, 'the preview names the plugin and who shared it');
ok(pv.tools.length === 1 && pv.tools[0].asks === false && pv.files.length === paths1.length, 'it lists the tools (and whether each asks) and every file');
ok(pv.warnings.some((w) => /code that runs on this computer/.test(w) && /api\.open-meteo\.com/.test(w)), 'it warns that code runs here, and where it can connect', pv.warnings[0]);
const pr = await importShare(pfile.text);
const got = plugins.get('weather');
ok(!!got?.manifest && plugins.status(got) === 'off', 'an imported plugin arrives turned off', got && plugins.status(got));
ok(/turned off/.test(pr.message), 'and says so', pr.message);
ok(fs.readFileSync(path.join(dir, 'weather', 'tools.mjs'), 'utf8') === Buffer.from(pjson.files.find((f) => f.path === 'tools.mjs').data, 'base64').toString(), 'its files are written as sent');

// Replacing: the old one is kept; identical files stay on, changed files wait for a review.
await plugins.setEnabled('weather', true);
ok(previewShare(pfile.text).replaces, 'a plugin you already have is marked as replaced');
await importShare(pfile.text);
ok(plugins.status(plugins.get('weather')) === 'on', 'the same files again: still on');
// In use (its process running in its folder), with packages it installed here: replaced all the same, packages kept.
{
  const mods = path.join(dir, 'weather', 'node_modules', 'tiny-dep');
  fs.mkdirSync(mods, { recursive: true });
  fs.writeFileSync(path.join(mods, 'index.js'), 'export const x = 1;\n');
  await plugins.rescan();
  await plugins.setEnabled('weather', true);
  const proc = plugins['process']('weather');
  const fns = await proc.exports();
  ok(fns.includes('get_forecast'), 'the plugin’s process is running', fns.join());
  const r = await importShare(pfile.text);
  ok(/stays on/.test(r.message) && fs.existsSync(path.join(dir, 'weather', 'node_modules', 'tiny-dep', 'index.js')), 'a plugin in use is replaced, keeping the packages it had (and staying on)', r.message);
  fs.rmSync(path.join(dir, 'weather', 'node_modules'), { recursive: true, force: true });
  await plugins.rescan();
  await plugins.setEnabled('weather', true);
}
const changed = JSON.parse(pfile.text);
changed.files.find((f) => f.path === 'tools.mjs').data = Buffer.from('export const tools = {};\n// changed\n').toString('base64');
await importShare(JSON.stringify(changed));
ok(plugins.status(plugins.get('weather')) === 'changed', 'different files: turned off until reviewed again');
const kept = fs.readdirSync(path.join(paths.data, 'replaced-plugins'));
ok(kept.length === 3 && kept.every((k) => k.startsWith('weather-')), 'each replaced copy is kept in the data folder', kept.join(', '));
ok(!fs.readdirSync(dir).some((d) => d.startsWith('weather') && d !== 'weather'), 'and not left in the plugins folder');

// Paths that are never written.
const bad = (p) => {
  const f = JSON.parse(pfile.text);
  f.files.push({ path: p, data: Buffer.from('x').toString('base64') });
  return JSON.stringify(f);
};
await refused(() => previewShare(bad('../evil.mjs')), /path/, 'a path out of the plugin (..) is refused');
await refused(() => previewShare(bad('C:/Windows/evil.mjs')), /path/, 'a drive path is refused');
await refused(() => previewShare(bad('/etc/evil')), /path/, 'an absolute path is refused');
await refused(() => previewShare(bad('.env')), /path/, 'a hidden file is refused');
await refused(() => previewShare(bad('skills/../../evil.md')), /path/, 'a sneaky .. inside a path is refused');
await refused(() => previewShare('{"format":"something-else"}'), /isn’t a Clara share file/, 'another kind of file is refused');
await refused(() => previewShare('not json'), /isn’t a Clara share file/, 'a file that isn’t JSON is refused');
await refused(() => previewShare(JSON.stringify({ ...JSON.parse(pfile.text), version: 2 })), /newer Clara/, 'a file from a newer Clara asks for an update');
const noManifest = JSON.parse(pfile.text);
noManifest.files = noManifest.files.filter((f) => f.path !== 'clara-plugin.json');
await refused(() => previewShare(JSON.stringify(noManifest)), /no clara-plugin\.json/, 'a plugin without its manifest is refused');
const mine = JSON.parse(pfile.text);
const m = JSON.parse(Buffer.from(mine.files.find((f) => f.path === 'clara-plugin.json').data, 'base64').toString());
mine.files.find((f) => f.path === 'clara-plugin.json').data = Buffer.from(JSON.stringify({ ...m, name: MY_SKILLS })).toString('base64');
await refused(() => previewShare(JSON.stringify(mine)), /your own skills/, 'a plugin can’t take the name of your own skills');

// ── a skill ──
await plugins.saveSkill({ name: 'Follow up', description: 'Write a short follow-up email after a meeting.', instructions: 'Read the meeting notes, then draft three sentences: thanks, next step, date.' });
const sfile = exportShare('skill', 'follow-up', MY_SKILLS);
ok(sfile.fileName === 'follow-up.clara' && JSON.parse(sfile.text).skill.instructions.includes('three sentences'), 'a skill is saved with its instructions');
await plugins.saveSkill({ name: 'follow-up', description: 'My own follow-up steps.', instructions: 'Something else entirely, my own version of it.' }, 'follow-up');
const sv = previewShare(sfile.text);
ok(sv.kind === 'skill' && sv.replaces && /three sentences/.test(sv.text ?? ''), 'its preview shows the instructions, and that it replaces yours');
await importShare(sfile.text);
const src = plugins.skillSource(MY_SKILLS, 'follow-up');
ok(src?.instructions.includes('three sentences') && src.description.startsWith('Write a short'), 'importing puts it in your skills', src?.description);
const freshSkill = JSON.parse(sfile.text);
freshSkill.skill.name = 'Thank you note';
freshSkill.name = 'thank-you-note';
await importShare(JSON.stringify(freshSkill));
ok(!!plugins.skillSource(MY_SKILLS, 'thank-you-note'), 'a new skill is added alongside');

// ── connectors ──
await wsp.saveMcpServer({ name: 'Shop API', transport: 'stdio', command: 'node', args: ['shop-server.mjs', '--port', '0'], env: { SHOP_TOKEN: 'tok-do-not-share-4', REGION: 'us' }, enabled: false });
const s0 = config.mcp.servers.find((s) => s.name === 'Shop API');
s0.toolTiers = { list_orders: 1, delete_everything: 1 };
const cfile = exportShare('connector', 'Shop API');
const cj = JSON.parse(cfile.text);
ok(!/do-not-share|keychain:/.test(cfile.text), 'a connector is shared without its keys', cfile.text.length + ' chars');
ok(cj.connector.command === 'node' && cj.connector.args.join(' ') === 'shop-server.mjs --port 0' && cj.connector.envKeys.sort().join() === 'REGION,SHOP_TOKEN', 'but with how to start it and which keys it needs');
ok(!('toolTiers' in cj.connector) && !/list_orders/.test(cfile.text), 'and not which of its tools run without asking');
const cv = previewShare(cfile.text);
ok(cv.replaces && cv.connector.keys.includes('SHOP_TOKEN') && cv.warnings.some((w) => /runs this program/.test(w) && /shop-server\.mjs/.test(w)), 'the preview shows the program it runs and the keys to fill in');
const cr = await importShare(cfile.text);
const added = config.mcp.servers.find((s) => s.name === 'Shop API 2');
ok(!!added && added.enabled === false && !added.toolTiers && !added.catalog, 'it arrives turned off, under a free name, with every tool asking', JSON.stringify(added));
ok(added && Object.keys(added.env ?? {}).length === 0, 'and with no key values');
ok(/SHOP_TOKEN/.test(cr.message) && /turned off/.test(cr.message), 'the message says which keys to add', cr.message);

const http = await wsp.saveMcpServer({ name: 'Remote', transport: 'http', url: 'https://mcp.example.com/mcp?team=42', headers: { Authorization: 'Bearer hdr-do-not-share-5' }, enabled: false });
const hfile = exportShare('connector', http.name);
ok(!/do-not-share/.test(hfile.text) && JSON.parse(hfile.text).connector.headerKeys.join() === 'Authorization', 'an HTTP connector: address and header names, no header values');
ok(previewShare(hfile.text).warnings.some((w) => /mcp\.example\.com/.test(w)), 'its preview names the host it connects to');

await wsp.saveMcpServer({ name: 'Vapi', transport: 'stdio', command: 'npx', args: ['-y', '@vapi-ai/mcp-server@0.4.0'], env: { VAPI_TOKEN: 'vapi-do-not-share-6' }, enabled: false }, undefined, { catalog: 'vapi' });
const vfile = exportShare('connector', 'Vapi');
const vj = JSON.parse(vfile.text);
ok(vj.connector.catalog === 'vapi' && vj.connector.command === null && !/do-not-share|npx/.test(vfile.text), 'a catalog connector is shared as just its catalog entry');
const before = config.mcp.servers.length;
const vr = await importShare(vfile.text);
ok(vr.catalog === 'vapi' && config.mcp.servers.length === before, 'importing it points to the catalog instead of adding a server', vr.message);
const unknown = { ...vj, connector: { ...vj.connector, catalog: 'not-a-real-entry' } };
await refused(() => previewShare(JSON.stringify(unknown)), /Update Clara/, 'a catalog entry this Clara doesn’t have asks for an update');

// ── tricks and half-done imports ──
const twoManifests = JSON.parse(pfile.text);
twoManifests.files.push({ path: 'BEARO-PLUGIN.JSON', data: twoManifests.files.find((f) => f.path === 'clara-plugin.json').data });
await refused(() => previewShare(JSON.stringify(twoManifests)), /more than one/, 'two manifests (one in capitals) are refused: the preview and Windows could read different ones');
const clash = JSON.parse(pfile.text);
clash.files.push({ path: 'lib', data: Buffer.from('x').toString('base64') }, { path: 'LIB/x.mjs', data: Buffer.from('x').toString('base64') });
await refused(() => previewShare(JSON.stringify(clash)), /both called/, 'a file and a folder with the same name are refused before anything is written');
await refused(() => previewShare(bad('con.txt')), /path/, 'a Windows device name (con) is refused');
await refused(() => previewShare(bad('notes.')), /path/, 'a name ending in a dot is refused');
// The plugin's folder named with capitals: still one folder on Windows, replaced cleanly.
const lowerDir = plugins.get('weather').folder;
const upperDir = path.join(path.dirname(lowerDir), 'Weather');
fs.renameSync(lowerDir, upperDir);
await plugins.rescan();
await importShare(pfile.text);
ok(!!plugins.get('weather') && fs.existsSync(path.join(plugins.dir(), 'weather', 'clara-plugin.json')), 'a plugin whose folder differs only in capitals is replaced, not lost');

await wsp.saveMcpServer({ name: 'Keys in address', transport: 'http', url: 'https://actions.example.com/mcp/sk-ak-9f8e7d6c5b4a39281706f5e4d3c2b1a0/sse?api_key=abc123secret&team=42', enabled: false });
const kfile = exportShare('connector', 'Keys in address');
const kurl = JSON.parse(kfile.text).connector.url;
ok(!/abc123secret|9f8e7d6c5b4a/.test(kfile.text) && /team=42/.test(kurl) && /YOUR_KEY/.test(kurl), 'keys in a connector’s address are taken out, the rest kept', kurl);
ok(previewShare(kfile.text).warnings.some((w) => /YOUR_KEY/.test(w)), 'and the preview says where to put your own');
await wsp.saveMcpServer({ name: 'Database', transport: 'stdio', command: 'npx', args: ['-y', '@modelcontextprotocol/server-postgres', 'postgresql://app:pg-pass-7@db.example.com/shop', '--token=tok-xyz-8'], enabled: false });
const dfile = exportShare('connector', 'Database');
const dargs = JSON.parse(dfile.text).connector.args.join(' ');
ok(!/pg-pass-7|tok-xyz-8/.test(dfile.text) && /server-postgres/.test(dargs) && /db\.example\.com/.test(dargs), 'a password or token in a program’s arguments is taken out', dargs);
{
  const jwt = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U';
  const out = [
    withoutKeys('https://ghp_abcdefghijklmnopqrstuvwxyz0123456789@github.com/org/repo.git'),
    withoutKeys('https://mcp.example.com/sse#access_token=abc123secretvalue&view=1'),
    withoutKeys(jwt),
    withoutKeys('https://mcp.example.com/a%ZZb?api_key=abc123secret&team=42'),
    withoutKeys('--header=Authorization: Bearer abcdefgh12345678'),
    withoutKeys('API_KEY=abc123'),
    ...argsWithoutKeys(['--token', 'tok-xyz-8', '--port', '8080']),
  ];
  const all = out.join(' ');
  ok(!/ghp_abc|abc123secret|eyJhbGci|abcdefgh12345678|tok-xyz-8|API_KEY=abc/.test(all) && /view=1/.test(all) && /team=42/.test(all) && /--port 8080/.test(all), 'keys in a username, a #fragment, a JWT, a broken address, a header or after --token are taken out too', all);
  const kept = withoutKeys('https://mcp.example.com/?design=modern&author=sam&page=2');
  ok(/design=modern/.test(kept) && /author=sam/.test(kept), 'ordinary values whose names only contain “sig” or “auth” are left alone', kept);
}

for (const name of ['Shop API', 'Shop API 2', 'Remote', 'Vapi', 'Keys in address', 'Database']) await wsp.deleteMcpServer(name).catch(() => {});

console.log(fails ? `\n${fails} check(s) failed` : '\nAll share checks passed');
process.exit(fails ? 1 : 0);
