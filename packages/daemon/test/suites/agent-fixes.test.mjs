// Phone notes, Telegram's outbox and Ollama's model choice (fake token, stubbed fetch, nothing leaves the computer):
// a note about no profile in particular reaches only a conversation that has every profile in scope; a message held
// back while Telegram was unreachable still routes a swipe-reply to its task once it goes out; a new bot or chat
// starts with no saved routing; the default local model never runs on ollama.com; two downloads can't start at once.
// Usage: node test/suites/agent-fixes.test.mjs <dist>
import path from 'node:path';
import { pathToFileURL } from 'node:url';

process.env.TELEGRAM_BOT_TOKEN = '000:fake-token-for-tests';
process.env.TELEGRAM_ALLOWED_CHAT_ID = '1';
// Telegram is "down" until `up` is set; then each message gets the next id.
let up = false;
let nextId = 100;
const sent = [];
const realFetch = globalThis.fetch;
let ollamaFetch = null;
globalThis.fetch = async (url, init) => {
  const u = String(url);
  if (ollamaFetch && !u.includes('api.telegram.org')) return ollamaFetch(u, init);
  if (!up) throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } });
  const body = typeof init?.body === 'string' ? JSON.parse(init.body) : {};
  sent.push({ method: u.split('/').pop(), text: body.text });
  return new Response(JSON.stringify({ ok: true, result: { message_id: nextId++ } }), { headers: { 'content-type': 'application/json' } });
};
void realFetch;

const dist = process.argv[2];
(await import('../fixtures/workspace.mjs')).twoProfiles();
const imp = (p) => import(pathToFileURL(path.join(dist, p)).href);
const { config } = await imp('core/config.js');
const { kvGet } = await imp('core/db.js');
const { notePhone, phoneLately } = await imp('store/phone.js');
const { telegram } = await imp('telegram/bot.js');
const { suggestModel, pullOllamaModel } = await imp('llm/ollama.js');

let fails = 0;
const ok = (cond, name, extra = '') => {
  if (!cond) fails++;
  console.log(`${cond ? 'ok  ' : 'FAIL'} ${name}${extra ? ` — ${extra}` : ''}`);
};

// ─── phone notes and profiles ───
const ids = config.profiles.map((p) => p.id);
ok(ids.length >= 2, 'two profiles to tell apart', ids.join(', '));
const [a, b] = ids;
notePhone({ text: `Alert: Calendar conflict — ${b}: “Board meeting” overlaps ${a}: “Dentist”`, profileIds: [] });
notePhone({ text: `Alert: package arriving (${a})`, profileIds: [a] });
const seenA = phoneLately([a]).map((x) => x.text);
const seenAll = phoneLately(ids).map((x) => x.text);
ok(!seenA.some((t) => /conflict/.test(t)) && seenA.some((t) => /package/.test(t)), 'a note about no profile in particular stays out of one profile’s conversation', seenA.join(' | '));
ok(seenAll.some((t) => /conflict/.test(t)), 'and reaches a conversation with every profile in scope', seenAll.join(' | '));

// ─── Telegram: held back while unreachable, routed once sent ───
const queued = await telegram.send('Which size did you mean?', {}, false, 'tsk_waiting');
ok(queued === null && telegram.outbox.length === 1 && telegram.outbox[0].taskId === 'tsk_waiting', 'a message sent while Telegram is unreachable is kept, with its task', JSON.stringify(telegram.outbox.map((m) => m.taskId)));
up = true;
await telegram.flushMissed();
const id = nextId - 1;
ok(sent.length === 1 && telegram.questionMap.get(id) === 'tsk_waiting', 'once it goes out, a swipe-reply to it goes to that task', `sent ${sent.length}, map ${JSON.stringify([...telegram.questionMap])}`);
const direct = await telegram.send('And the colour?', {}, false, 'tsk_other');
ok(direct !== null && telegram.questionMap.get(direct) === 'tsk_other', 'a message that goes out at once is routed too');

// A new bot or chat: the old message ids mean nothing there.
up = false;
await telegram.send('Queued for the old chat', {}, false, 'tsk_old');
telegram.restart();
telegram.stop();
const saved = kvGet('telegram.questions', null);
ok(Array.isArray(saved) && saved.length === 0 && telegram.questionMap.size === 0, 'changing the bot or chat forgets the saved reply routing', JSON.stringify(saved));
ok(telegram.outbox.length === 0, 'and drops what was queued for the old chat', `${telegram.outbox.length} left`);

// ─── Ollama: the default model runs on this computer ───
const model = (name, extra = {}) => ({ name, size: 5e9, params: '9B', tools: true, vision: false, thinking: false, embeddingOnly: false, cloud: false, fits: true, ...extra });
ok(suggestModel([model('gpt-oss:120b-cloud', { cloud: true })], new Set()) === null, 'with only a cloud model, there is no default (nothing goes to ollama.com unasked)');
ok(suggestModel([model('gpt-oss:120b-cloud', { cloud: true }), model('qwen3.5:9b')], new Set()) === 'qwen3.5:9b', 'a model on this computer is preferred over a cloud one');

// ─── Ollama: one download at a time, even when the second click comes during the first's check ───
let release;
const gate = new Promise((r) => (release = r));
ollamaFetch = async (u) => {
  if (u.endsWith('/api/version')) {
    await gate;
    return new Response('nope', { status: 503 });
  }
  return new Response('{}', { status: 404 });
};
const first = pullOllamaModel('qwen3.5:9b').then(
  () => 'started',
  (e) => e.message,
);
await new Promise((r) => setTimeout(r, 20));
const second = await pullOllamaModel('llama3.1').then(
  () => 'started',
  (e) => e.message,
);
release();
const firstResult = await first;
ok(/Already downloading/.test(second), 'a second download asked for meanwhile is refused', second);
ok(/Start Ollama first/.test(firstResult), 'the first one says Ollama isn’t running', firstResult);
const third = await pullOllamaModel('qwen3.5:9b').then(
  () => 'started',
  (e) => e.message,
);
ok(/Start Ollama first/.test(third), 'and a failed start doesn’t leave a download marked as running', third);

console.log(fails ? `\n${fails} FAILED` : '\nall passed');
process.exit(fails ? 1 : 0);
