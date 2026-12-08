// Feeds the Telegram bridge replies, alerts and approval updates with a fake token and a stubbed fetch, so nothing
// reaches Telegram, and prints what it would send. Usage: node test/suites/telegram.test.mjs <dist>
import path from 'node:path';
import { pathToFileURL } from 'node:url';

process.env.TELEGRAM_BOT_TOKEN = '000:fake-token-for-tests';
process.env.TELEGRAM_ALLOWED_CHAT_ID = '1';
const sent = [];
globalThis.fetch = async (url, init) => {
  const body = JSON.parse(init.body);
  sent.push({ method: String(url).split('/').pop(), text: body.text });
  return new Response(JSON.stringify({ ok: true, result: { message_id: sent.length } }), { headers: { 'content-type': 'application/json' } });
};
const dist = process.argv[2];
// Two profiles, as these checks are about telling them apart.
(await import('../fixtures/workspace.mjs')).twoProfiles();
const imp = (p) => import(pathToFileURL(path.join(dist, p)).href);
const { config } = await imp('core/config.js');
const { updateSettings } = await imp('core/settings.js');
const { telegram, withProfile, profileLabel } = await imp('telegram/bot.js');
updateSettings({ telegramAlerts: 'all', quietHours: { enabled: false, start: '22:30', end: '07:30' } });
const [a, b] = config.profiles.map((p) => p.id);
console.log('profiles:', config.profiles.map((p) => `${p.id}=${p.name}`).join(', '));

let fails = 0;
async function check(label, fn, want) {
  sent.length = 0;
  await fn();
  const text = sent.map((s) => s.text).join(' ⏎ ');
  const ok = want.every((w) => (w instanceof RegExp ? w.test(text) : text.includes(w)));
  if (!ok) fails++;
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${label}\n     ${text.replace(/\n/g, '\\n').slice(0, 220)}`);
}
const A = profileLabel([a]);
const B = profileLabel([b]);

await check('reply in a Telegram chat', () => telegram.mirror({ role: 'assistant', text: 'Your order shipped today.', source: 'telegram', profileIds: [b], taskId: null }), [`<b>[${B}]</b> Your order shipped`]);
await check('reply that starts with a heading', () => telegram.mirror({ role: 'assistant', text: '# Brief\n- one', source: 'telegram', profileIds: [a], taskId: null }), [`<b>[${A}]</b>\n<b>Brief</b>`]);
await check('reply that spans two profiles', () => telegram.mirror({ role: 'assistant', text: 'Both calendars are free.', source: 'telegram', profileIds: [a, b], taskId: null }), [`[${A} + ${B}]`]);
await check('alert from a profile', () => telegram.alert({ id: 'n1', level: 'urgent', title: 'Bill due tomorrow', body: 'Electric, $84', taskId: null, profileId: b, createdAt: Date.now() }), [`🔴 [${B}] <b>Bill due tomorrow</b>`]);
await check('alert whose title already names it', () => telegram.alert({ id: 'n2', level: 'urgent', title: `Take over the browser (${A})`, body: 'x', taskId: null, profileId: a, createdAt: Date.now() }), [new RegExp(`^🔴 <b>Take over the browser \\(${A}\\)</b>`)]);
await check('alert about the whole app', () => telegram.alert({ id: 'n3', level: 'warning', title: 'Clara is paused', body: null, taskId: null, profileId: null, createdAt: Date.now() }), [/^🟠 <b>Clara is paused<\/b>$/]);
console.log('\nwithProfile on a list:', JSON.stringify(withProfile(A, '- item')));
console.log(fails ? `\n${fails} FAILED` : '\nall passed');
process.exit(fails ? 1 : 0);
