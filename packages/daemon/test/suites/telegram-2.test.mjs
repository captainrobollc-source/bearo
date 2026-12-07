// The Telegram bridge with a stubbed fetch (nothing reaches Telegram): network retries and the resend queue, the
// outcome of a phone approval sent back to the phone, a stopped background task told to its chat, the "lately on
// your phone" context, swipe-reply quotes and recent-work hints for picking a profile. Usage: node test/suites/telegram-2.test.mjs <dist>
import path from 'node:path';
import { pathToFileURL } from 'node:url';

process.env.TELEGRAM_BOT_TOKEN = '000:fake-token-for-tests';
process.env.TELEGRAM_ALLOWED_CHAT_ID = '1';
const sent = [];
let failSends = 0;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
globalThis.fetch = async (url, init) => {
  const method = String(url).split('/').pop();
  if (method === 'getUpdates') await sleep(150);
  if (failSends > 0 && /^(sendMessage|sendPhoto|editMessageText)$/.test(method)) {
    failSends--;
    throw new TypeError('fetch failed', { cause: { code: 'ECONNRESET' } });
  }
  const body = init.body instanceof FormData ? {} : JSON.parse(init.body);
  sent.push({ method, text: body.text ?? '', body });
  const result = method === 'getUpdates' ? [] : method === 'getMe' ? { username: 'testbot' } : { message_id: 1000 + sent.length };
  return new Response(JSON.stringify({ ok: true, result }), { headers: { 'content-type': 'application/json' } });
};
const dist = process.argv[2];
// Two profiles, as these checks are about telling them apart.
(await import('../fixtures/workspace.mjs')).twoProfiles();
const imp = (p) => import(pathToFileURL(path.join(dist, p)).href);
const { config } = await imp('core/config.js');
const { updateSettings } = await imp('core/settings.js');
const { kvGet, kvSet } = await imp('core/db.js');
const { hub } = await imp('core/hub.js');
const { llm } = await imp('llm/router.js');
const { telegram } = await imp('telegram/bot.js');
const { runner } = await imp('agent/runner.js');
const { dynamicContext } = await imp('agent/prompts.js');
const { chats, MAIN_CHAT } = await imp('store/chats.js');
const { addMessage, recentMessages } = await imp('store/messages.js');
const { createTask, getTask, saveTask, listTasks } = await imp('store/tasks.js');
const { createApproval, getApproval } = await imp('store/approvals.js');
const { phoneLately } = await imp('store/phone.js');

updateSettings({ telegramAlerts: 'all', quietHours: { enabled: false, start: '22:30', end: '07:30' } });
kvSet('telegram.recent', []);
kvSet('telegram.follow', {});
const [a, b] = config.profiles.map((p) => p.id);
// Nothing runs for real: the model isn't called and queued tasks stay queued.
runner.enqueue = () => {};
llm.configured = () => false;

let fails = 0;
function ok(label, cond, detail = '') {
  if (!cond) fails++;
  console.log(`${cond ? 'ok  ' : 'FAIL'} ${label}${detail ? `\n     ${String(detail).replace(/\n/g, '\\n').slice(0, 260)}` : ''}`);
}
const texts = () => sent.filter((s) => s.method === 'sendMessage').map((s) => s.text).join(' ⏎ ');

telegram.start();
await sleep(400);
await telegram.command('/profile auto');

// ── network blips ──
sent.length = 0;
failSends = 2;
let id = await telegram.send('hello after a blip');
ok('a message survives two failed connections', id && texts().includes('hello after a blip') && sent.filter((s) => s.text.includes('hello after a blip')).length === 1, texts());

sent.length = 0;
failSends = 3;
id = await telegram.send('sent once Telegram answers');
ok('Telegram unreachable: nothing sent yet', id === null && !texts().includes('sent once'), texts());
await sleep(600); // the poll loop answers → queue flushed
ok('…and it goes out when Telegram answers again', texts().includes('sent once Telegram answers'), texts());

sent.length = 0;
failSends = 1e6; // down until the checks below say otherwise
const chat = chats.create('Exam chat');
const task = createTask({ title: 'do the thing', goal: 'do the thing', profileIds: [a], origin: 'chat', foreground: true, replyChannel: 'app', chatId: chat.id, state: { messages: [] } });
task.status = 'waiting_approval';
saveTask(task);
const apr = createApproval({
  taskId: task.id,
  profileId: a,
  tool: 'browser_click',
  kind: 'browser_action',
  title: 'Click “Submit” on example.com',
  summary: 'Submits a form or sends something on your behalf.',
  reason: 'Submits a form.',
  payload: { url: 'https://example.com/form', target: 'Submit' },
  editableFields: [],
  toolCallId: 'call_1',
  args: { ref: '3' },
  activityId: null,
});
await sleep(5200); // three tries with waits in between, then given up
ok('approval card not delivered while unreachable', !texts().includes('Click “Submit”') && !getApproval(apr.id).telegramMessageId, texts());
failSends = 0;
for (let i = 0; i < 40 && !getApproval(apr.id).telegramMessageId; i++) await sleep(250);
ok('…and delivered when Telegram answers again', texts().includes('Click “Submit” on example.com') && !!getApproval(apr.id).telegramMessageId, texts().slice(0, 200));

// ── decided on the phone → the outcome comes back to the phone ──
sent.length = 0;
await telegram.onCallback({ id: 'cb1', from: { id: 1 }, message: { chat: { id: 1, type: 'private' }, message_id: 5 }, data: `a:${apr.id}:y` });
addMessage({ role: 'assistant', text: 'I submitted it. Score: 9 out of 10.', profileIds: [a], source: 'app', chatId: chat.id });
const done = getTask(task.id);
done.status = 'done';
done.summary = 'I submitted it. Score: 9 out of 10.';
saveTask(done);
hub.emit('task.finished', done);
await sleep(300);
ok('the result of a phone approval is sent to the phone', /✅ After you approved “Click “Submit” on example\.com”:.*Score: 9 out of 10/s.test(texts()), texts());
const lately = phoneLately([a]).map((e) => e.text).join(' | ');
ok('the phone log has the decision and the result', /You approved on your phone: “Click “Submit”/.test(lately) && /Sent you how it went after you approved .*Score: 9 out of 10/.test(lately), lately);

sent.length = 0;
const appTask = createTask({ title: 'app only', goal: 'x', profileIds: [a], origin: 'chat', foreground: true, replyChannel: 'app', chatId: chat.id, state: { messages: [] } });
const apr2 = createApproval({ taskId: appTask.id, profileId: a, tool: 'browser_click', kind: 'browser_action', title: 'Click “Next”', summary: 's', reason: 'r', payload: {}, editableFields: [], toolCallId: 'c2', args: {}, activityId: null });
await sleep(200);
runner.decideApproval(apr2.id, 'approve', 'app');
appTask.status = 'done';
saveTask(appTask);
hub.emit('task.finished', appTask);
await sleep(300);
ok('decided in the app: no result sent to the phone', !/After you approved/.test(texts()), texts());

// ── Telegram turn context ──
const tgTurn = createTask({ title: 'Well what did you get', goal: 'Well what did you get', profileIds: [a], origin: 'telegram', foreground: true, replyChannel: 'telegram', chatId: MAIN_CHAT, state: { messages: [] } });
let ctxText = '';
try {
  ctxText = (await dynamicContext(tgTurn, 'Well what did you get')).text;
} catch (e) {
  ctxText = `ERROR ${e.message}`;
}
ok('a Telegram turn sees what the phone showed outside the chat', ctxText.includes("# On the user's phone lately") && ctxText.includes('Score: 9 out of 10') && ctxText.includes('(in the chat “Exam chat”)'), ctxText.slice(ctxText.indexOf('# On the user'), ctxText.indexOf('# On the user') + 400));
const otherTurn = createTask({ title: 'q', goal: 'q', profileIds: [b], origin: 'telegram', foreground: true, replyChannel: 'telegram', chatId: MAIN_CHAT, state: { messages: [] } });
const otherCtx = (await dynamicContext(otherTurn, 'q')).text;
ok("another profile's turn doesn't see it", !otherCtx.includes('Score: 9 out of 10'), otherCtx.slice(otherCtx.indexOf('# On the user'), 200));

// ── a background task from a chat that is stopped says so there (and so on the phone) ──
sent.length = 0;
const bg = createTask({ title: 'Get Volt quotes', goal: 'quotes', profileIds: [a], origin: 'telegram', foreground: false, replyChannel: 'telegram', chatId: MAIN_CHAT, state: { messages: [] } });
runner.cancel(bg.id, 'Cancelled by you');
await sleep(300);
const last = recentMessages(MAIN_CHAT, 3).map((m) => m.text).join(' | ');
ok('cancelled background task is told in its chat', last.includes('Stopped **Get Volt quotes** before it finished (cancelled by you).'), last);
ok('…and reaches the phone', texts().includes('Stopped <b>Get Volt quotes</b> before it finished (cancelled by you).'), texts());
sent.length = 0;
const bg2 = createTask({ title: 'Quiet one', goal: 'x', profileIds: [a], origin: 'telegram', foreground: false, replyChannel: 'telegram', chatId: MAIN_CHAT, state: { messages: [] } });
runner.cancel(bg2.id, 'Not needed', { quiet: true });
await sleep(200);
ok('cancelled by its own chat: no extra message', !recentMessages(MAIN_CHAT, 2).some((m) => m.text.includes('Quiet one')) && !texts().includes('Quiet one'), texts());
const hb = createTask({ title: 'Triage 3 new items', goal: 'x', profileIds: [a], origin: 'heartbeat', foreground: false, replyChannel: 'app', chatId: null, state: { messages: [] } });
runner.cancel(hb.id, 'Cancelled by you');
ok('a heartbeat check stopping posts nothing', !recentMessages(MAIN_CHAT, 2).some((m) => m.text.includes('Triage 3')));
const fgMain = createTask({ title: 'any news on volt quotes', goal: 'x', profileIds: [a], origin: 'telegram', foreground: true, replyChannel: 'telegram', chatId: MAIN_CHAT, state: { messages: [] } });
const fgCtx = (await dynamicContext(fgMain, 'any news on volt quotes')).text;
ok('"any news?" sees the ended task in its context', /# Background tasks from this chat that ended[\s\S]*cancelled at .* · Get Volt quotes/.test(fgCtx), fgCtx.slice(fgCtx.indexOf('# Background tasks from this chat'), fgCtx.indexOf('# Background tasks from this chat') + 300));

// ── swipe-reply: the quoted message comes along; recent work and phone notes guide the profile ──
let routed = '';
llm.configured = () => true;
llm.json = async (system, user) => {
  routed = user;
  return { profiles: [a], confidence: 'high', why: 'test' };
};
sent.length = 0;
await telegram.onMessage({ message_id: 77, chat: { id: 1, type: 'private' }, from: { id: 1 }, text: 'why?', reply_to_message: { message_id: 999, text: 'Stopped Get Volt quotes before it finished (cancelled by you).' } });
const why = listTasks({ limit: 5 }).find((t) => t.title === 'why?');
ok('the quoted message reaches the turn', why?.goal.includes('They sent this as a reply to an earlier Telegram message: “Stopped Get Volt quotes'), why?.goal);
ok('profile routing sees recent work and the phone', routed.includes('Background task “Get Volt quotes”') && routed.includes('On their phone:') && routed.includes('(replying to: “Stopped Get Volt quotes'), routed.slice(routed.indexOf('Recent work'), routed.indexOf('Recent work') + 400));

// ── swipe-reply map survives a restart ──
telegram.rememberQuestion(4242, 'tsk_saved');
ok('swipe-reply targets are saved', kvGet('telegram.questions', []).some(([m, t]) => m === 4242 && t === 'tsk_saved'));

telegram.stop();
console.log(fails ? `\n${fails} FAILED` : '\nall passed');
process.exit(fails ? 1 : 0);
