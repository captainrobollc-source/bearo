// Partner invites and Telegram linking by code. One Clara makes an invite (keys only when chosen, fine-grained report
// tokens only); then, wiped as if it were the partner's new install, it finds the invite in "Downloads", applies it
// (keys, sign-in app, reports, profiles, memory, skill, plugin, catalog suggestions), keeps keys it already has, and
// deletes the file on request. All network calls are answered by a stub: nothing real is contacted.
// Usage: node test/suites/invite.test.mjs <daemon build dir> <scratch dir>   (DOT_PLUGINS_DIR set to an empty folder)
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const [dist, scratch] = process.argv.slice(2);
if (!process.env.DOT_PLUGINS_DIR) throw new Error('Set DOT_PLUGINS_DIR to an empty folder (npm test does).');
const downloads = path.join(scratch, 'Downloads');
fs.mkdirSync(downloads, { recursive: true });
process.env.DOT_INVITE_DIRS = downloads;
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
    ok(re.test(e.message), name, e.message.slice(0, 140));
  }
};

// ── the network: Anthropic, GitHub and Telegram are answered here ──
const calls = [];
let tgUpdates = [];
let aiStatus = 200;
globalThis.fetch = async (url, init = {}) => {
  const u = String(url);
  const body = init.body ? JSON.parse(String(init.body)) : null;
  calls.push({ url: u, body });
  const json = (status, data) => new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json' } });
  if (u.includes('api.anthropic.com/v1/models'))
    return aiStatus === 200 ? json(200, { data: [{ id: 'claude-x' }] }) : json(aiStatus, { error: { message: aiStatus === 401 ? 'invalid x-api-key' : 'Overloaded' } });
  if (/api\.github\.com\/repos\/team\/clara-reports$/.test(u)) return json(200, { private: true, has_issues: true });
  if (u.includes('api.telegram.org')) {
    const method = u.split('/').pop();
    if (method === 'getMe') return json(200, { ok: true, result: { username: 'SamClaraBot' } });
    if (method === 'getUpdates') return json(200, { ok: true, result: body?.offset ? [] : tgUpdates });
    if (method === 'sendMessage') return json(200, { ok: true, result: {} });
  }
  return json(404, { message: 'not stubbed' });
};

const { config } = await imp('core/config.js');
const creds = await imp('core/credentials.js');
const reports = await imp('core/reports.js');
const wsp = await imp('server/workspace.js');
const { plugins, MY_SKILLS } = await imp('plugins/registry.js');
const { writeGuide } = await imp('plugins/guide.js');
const { listNotes } = await imp('store/memory.js');
const inv = await imp('server/invite.js');

// ── the sender's Clara ──
process.env.ANTHROPIC_API_KEY = 'sk-ant-test-0123456789abcdef';
process.env.GOOGLE_CLIENT_ID = '1234-abc.apps.googleusercontent.com';
process.env.GOOGLE_CLIENT_SECRET = 'GOCSPX-fake-secret';
await reports.saveReports({ name: 'Alex', repo: 'team/clara-reports', token: 'ghp_classicFAKE0000000000000000' });
const biz = wsp.createProfile({ name: 'Business', description: 'The window cleaning company' });
writeGuide(process.env.DOT_PLUGINS_DIR);
fs.cpSync(path.join(process.env.DOT_PLUGINS_DIR, '_examples', 'weather'), path.join(process.env.DOT_PLUGINS_DIR, 'weather'), { recursive: true });
await plugins.rescan();
await plugins.setEnabled('weather', true);
await plugins.saveSkill({ name: 'quote-follow-up', description: 'Follow up on a quote we sent a customer.', instructions: 'Find the quote email, then draft a friendly two-line follow-up. Ask before sending.' });
await wsp.saveMcpServer({ name: 'Vapi', transport: 'stdio', command: 'npx', args: ['-y', '@vapi-ai/mcp-server@0.4.0'], env: { VAPI_TOKEN: 'vapi-secret-do-not-share' }, enabled: false }, undefined, { catalog: 'vapi' });

let o = await inv.inviteOptions();
ok(o.from === 'Alex' && o.ai.find((a) => a.key === 'ANTHROPIC_API_KEY').set && o.google && !o.microsoft, 'options show what this Clara has to share');
ok(!o.reports.usable && /classic token/.test(o.reports.why), 'a classic GitHub token is never offered', o.reports.why);
ok(o.items.some((i) => i.kind === 'plugin' && i.name === 'weather') && o.items.some((i) => i.kind === 'skill' && i.name === 'quote-follow-up') && o.items.some((i) => i.kind === 'connector' && i.name === 'Vapi'), 'and lists plugins, skills and connectors');
ok(/^powershell -NoExit -c "irm https:\/\/raw\.githubusercontent\.com\/[\w.-]+\/[\w.-]+\/main\/install\.ps1 \| iex"$/.test(o.installLine) && o.installLine.length < 200, 'the install line fits the Run box', o.installLine);
await refused(() => inv.makeInvite({ to: 'Sam', from: 'Alex', ai: { mode: 'none' }, reports: true, profiles: [], items: [], accounts: [] }), /classic token/, 'asking for reports with a classic token is refused');
await reports.saveReports({ token: 'github_pat_FAKE_fine_grained_000000000' });
o = await inv.inviteOptions();
ok(o.reports.usable && o.reports.repo === 'team/clara-reports', 'a fine-grained token can go in');
await refused(() => inv.makeInvite({ to: 'Sam', from: 'Alex', ai: { mode: 'new', key: 'hello' }, profiles: [], items: [], accounts: [] }), /doesn’t look like/, 'a made-up AI key is refused');
await refused(() => inv.makeInvite({ to: '', from: 'Alex', ai: { mode: 'none' }, profiles: [], items: [], accounts: [] }), /their name/, 'an invite needs a name');

const made = await inv.makeInvite({
  to: 'Sam',
  from: 'Alex',
  ai: { mode: 'mine' },
  google: true,
  microsoft: false,
  reports: true,
  profiles: [biz.id],
  notes: 'We clean windows in Austin. The shared inbox is info@example.com.',
  notesProfile: biz.id,
  items: o.items.filter((i) => ['weather', 'quote-follow-up', 'Vapi'].includes(i.name)).map(({ kind, name, plugin }) => ({ kind, name, plugin })),
  accounts: [],
});
const file = JSON.parse(made.text);
ok(made.fileName === 'Clara invite for Sam.clara' && file.format === 'clara-invite' && file.to === 'Sam', 'the invite is one file named for them');
ok(file.credentials.ANTHROPIC_API_KEY === process.env.ANTHROPIC_API_KEY && file.credentials.GOOGLE_CLIENT_SECRET === 'GOCSPX-fake-secret', 'it holds the keys that were chosen');
ok(!/vapi-secret-do-not-share|keychain:/.test(made.text) && !('MS_CLIENT_ID' in file.credentials), 'and nothing that wasn’t (connector keys, Microsoft)');
ok(made.message.includes(o.installLine) && made.message.includes('Clara invite for Sam.clara') && /Windows key \+ R/.test(made.message), 'the message to send has the file name and the install line');

// ── wipe: this is now Sam's new Clara ──
for (const k of ['ANTHROPIC_API_KEY', 'GOOGLE_CLIENT_ID', 'GOOGLE_CLIENT_SECRET']) delete process.env[k];
await reports.saveReports({ name: '', repo: '', token: '', enabled: false });
await wsp.deleteProfile(biz.id);
await wsp.deleteMcpServer('Vapi');
fs.rmSync(path.join(process.env.DOT_PLUGINS_DIR, 'weather'), { recursive: true, force: true });
fs.rmSync(path.join(process.env.DOT_PLUGINS_DIR, MY_SKILLS), { recursive: true, force: true });
await plugins.rescan();
fs.writeFileSync(path.join(downloads, 'notes.clara'), '{"format":"clara-share"}');
fs.writeFileSync(path.join(downloads, made.fileName), made.text);

const found = inv.findInvite();
ok(found?.file === 'Clara invite for Sam.clara' && found.from === 'Alex', 'setup finds the invite in Downloads', found?.file);
ok(found?.ai === 'Anthropic' && !found.aiKept && found.google && found.reports === 'team/clara-reports' && found.profiles.join() === 'Business' && found.notes, 'its preview says what it will set up');
ok(found?.items.map((i) => i.kind).sort().join() === 'connector,plugin,skill', 'including the shared items');

await refused(
  () => inv.applyInvite({ found: true, expect: { file: found.file, createdAt: found.createdAt + 1 }, enablePlugins: true }),
  /different invite/,
  'an invite other than the one shown isn’t applied',
);
const r = await inv.applyInvite({ found: true, expect: { file: found.file, createdAt: found.createdAt }, enablePlugins: true });
ok(r.warnings.length === 0, 'applying it works without warnings', r.warnings.join(' | '));
ok(process.env.ANTHROPIC_API_KEY === 'sk-ant-test-0123456789abcdef' && creds.hasCredential('GOOGLE_CLIENT_ID') && creds.hasCredential('GOOGLE_CLIENT_SECRET'), 'the AI key and Google sign-in app are saved');
const rs = reports.reportsStatus();
ok(rs.enabled && rs.repo === 'team/clara-reports' && rs.name === 'Sam', 'error reports are on, signed with their name', JSON.stringify(rs));
const sam = config.profiles.find((p) => p.name === 'Business');
ok(!!sam && sam.description === 'The window cleaning company', 'the Business profile is made');
const note = listNotes().find((n) => /Austin/.test(n.body));
ok(!!note && note.profileId === sam?.id && note.pinned, 'the business note is in memory, in that profile');
ok(!!plugins.skillSource(MY_SKILLS, 'quote-follow-up'), 'the skill is added');
ok(plugins.status(plugins.get('weather')) === 'on', 'the plugin is on, as ticked');
ok(r.done.some((d) => /AI: Anthropic/.test(d)) && r.done.some((d) => /Error reports/.test(d)), 'the result lists what was done', r.done.join(' | '));
ok(!config.mcp.servers.some((s) => s.catalog === 'vapi'), 'a catalog connector isn’t added from the file');
let sugg = inv.inviteSuggestions();
ok(sugg.from === 'Alex' && sugg.catalog.join() === 'vapi' && sugg.fileLeft, 'setup suggests adding Vapi, and knows the file is still there');
ok(inv.findInvite() === null, 'a used invite isn’t offered again');
ok(inv.deleteInviteFile().ok && !fs.existsSync(path.join(downloads, made.fileName)) && fs.existsSync(path.join(downloads, 'notes.clara')), 'deleting removes only the invite file');
sugg = inv.inviteSuggestions();
ok(!sugg.fileLeft, 'and then it’s gone');

// An invite opened by hand on a Clara that already has a key: theirs is kept.
process.env.ANTHROPIC_API_KEY = 'sk-ant-mine-9999999999999999';
ok(inv.previewInvite(made.text).aiKept, 'a key you already have is shown as kept');
await inv.applyInvite({ text: made.text, enablePlugins: false });
ok(process.env.ANTHROPIC_API_KEY === 'sk-ant-mine-9999999999999999', 'and isn’t replaced');
ok(listNotes().filter((n) => /Austin/.test(n.body)).length === 1, 'applying the same invite again doesn’t pin the note twice');

// The AI provider only busy (overloaded, rate-limited): the key is kept. Turned down: it isn't.
await creds.clearCredential('ANTHROPIC_API_KEY');
aiStatus = 529;
await inv.applyInvite({ text: made.text, enablePlugins: false });
ok(process.env.ANTHROPIC_API_KEY === 'sk-ant-test-0123456789abcdef', 'a key checked while the AI provider is overloaded is kept');
await creds.clearCredential('ANTHROPIC_API_KEY');
aiStatus = 401;
const turned = await inv.applyInvite({ text: made.text, enablePlugins: false });
ok(!process.env.ANTHROPIC_API_KEY && turned.warnings.some((w) => /didn’t work/.test(w)), 'one the provider turns down isn’t kept', JSON.stringify(turned.warnings));
aiStatus = 200;
process.env.ANTHROPIC_API_KEY = 'sk-ant-mine-9999999999999999';

// A sign-in app with one bad value is left out whole, not half saved.
for (const k of ['GOOGLE_CLIENT_ID', 'GOOGLE_CLIENT_SECRET']) await creds.clearCredential(k);
const half = JSON.parse(made.text);
half.credentials.GOOGLE_CLIENT_SECRET = 'GOCSPX-broken\nsecret';
const hr = await inv.applyInvite({ text: JSON.stringify(half), enablePlugins: false });
ok(!creds.hasCredential('GOOGLE_CLIENT_ID') && !creds.hasCredential('GOOGLE_CLIENT_SECRET') && hr.warnings.some((w) => /Google sign-in/.test(w)), 'a sign-in app with one bad value isn’t half saved', JSON.stringify(hr.warnings));
await refused(() => Promise.resolve(inv.previewInvite('{"format":"clara-share","version":1}')), /not an invite/, 'a shared file isn’t taken for an invite');
await refused(() => Promise.resolve(inv.previewInvite('nope')), /isn’t a Clara invite/, 'a file that isn’t JSON is refused');
await refused(() => Promise.resolve(inv.previewInvite(JSON.stringify({ ...file, version: 2 }))), /newer Clara/, 'an invite from a newer Clara asks for an update');

// ── Telegram: link the chat by sending the bot a code ──
for (const k of ['TELEGRAM_BOT_TOKEN', 'TELEGRAM_ALLOWED_CHAT_ID']) delete process.env[k];
await refused(() => creds.startTelegramLink(), /token first/, 'linking needs the bot token');
process.env.TELEGRAM_BOT_TOKEN = '123456:ABCDEFghijkl';
const link = await creds.startTelegramLink();
ok(/^\d{6}$/.test(link.code) && link.bot === 'SamClaraBot' && link.url === `https://t.me/SamClaraBot?start=${link.code}`, 'a 6-digit code and a link to the bot', link.url);
ok((await creds.startTelegramLink()).code === link.code, 'asking again gives the same code');
ok(!(await creds.checkTelegramLink()).linked, 'nothing sent yet: not linked');
const msg = (id, chat, text, type = 'private') => ({ update_id: id, message: { text, chat: { id: chat, type, first_name: 'Sam' } } });
tgUpdates = [msg(1, 111, 'hello'), msg(2, -500, link.code, 'group')];
ok(!(await creds.checkTelegramLink()).linked, 'another message, or the code in a group, doesn’t link');
ok(calls.some((c) => c.url.endsWith('/getUpdates') && c.body?.offset === 3), 'messages that aren’t the code are cleared, so a backlog can’t bury it');
tgUpdates = [msg(1, 111, 'hello'), msg(3, 222, `/start ${link.code}`)];
const linked = await creds.checkTelegramLink();
ok(linked.linked && linked.name === 'Sam' && process.env.TELEGRAM_ALLOWED_CHAT_ID === '222', 'the chat that sends the code is the one the bot answers', JSON.stringify(linked));
ok(calls.some((c) => c.url.endsWith('/getUpdates') && c.body?.offset === 4), 'the code is marked as read, so it isn’t handled as a message later');
ok(calls.some((c) => c.url.endsWith('/sendMessage') && c.body?.chat_id === 222), 'and the bot says hello there');
await refused(() => creds.startTelegramLink(), /already linked/, 'once linked, another code isn’t handed out');

for (const k of ['ANTHROPIC_API_KEY', 'GOOGLE_CLIENT_ID', 'GOOGLE_CLIENT_SECRET', 'TELEGRAM_BOT_TOKEN', 'TELEGRAM_ALLOWED_CHAT_ID']) await creds.clearCredential(k).catch(() => {});
await reports.saveReports({ token: '' }).catch(() => {});

console.log(fails ? `\n${fails} check(s) failed` : '\nAll invite checks passed');
process.exit(fails ? 1 : 0);
