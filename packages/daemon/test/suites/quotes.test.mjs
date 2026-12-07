// The quote-gathering fixes: Google's search box, buttons that commit to a sale, the one-time outreach plan, and the
// progress checks that replace the fixed step limit (with a stubbed model).
// Usage: node test/suites/quotes.test.mjs <daemon dist dir>   (run with a throwaway DOT_DATA_DIR)
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { createRequire } from 'node:module';

const dist = process.argv[2];
const imp = (p) => import(pathToFileURL(path.join(dist, p)).href);
await imp('tools/machine.js');
await imp('tools/browser.js');
await imp('tools/control.js');
await imp('tools/outreach.js');
const { getTool, register } = await imp('agent/tools.js');
const { authorize, planCovers } = await imp('agent/permissions.js');
const { siteOf } = await imp('tools/outreach.js');
const { browser } = await imp('browser/manager.js');
const { runner, stuckSignals, workLog } = await imp('agent/runner.js');
const { createTask, getTask } = await imp('store/tasks.js');
const { recentMessages } = await imp('store/messages.js');
const { chats } = await imp('store/chats.js');
const { llm } = await imp('llm/router.js');

let fails = 0;
const ok = (cond, name, extra = '') => {
  if (!cond) fails++;
  console.log(`${cond ? 'ok  ' : 'FAIL'} ${name}${extra ? ` — ${extra}` : ''}`);
};

const HOUR = 60 * 60_000;
const ctxFor = (mode, plan, s) => ({
  task: { id: 'tsk_quote', origin: 'chat', chatId: 'x', profileIds: ['business'], state: plan ? { plan } : {}, browserSessionId: s?.id },
  profiles: ['business'],
  profile: 'business',
  signal: new AbortController().signal,
  activityId: 'act_x',
  chatMode: mode,
  sandbox: s ? { open: async () => s } : undefined,
  step() {},
  progress() {},
  setBrowserSession() {},
});
const PLAN = { goal: 'Volt offers', hosts: ['peddle.com', 'wheelzy.com'], details: ['VIN 1G1RF6E48DU147324'], approvedAt: Date.now() };

// ── sites in a plan ──
ok(siteOf('https://www.Peddle.com/offer?x=1') === 'peddle.com', 'a URL becomes its site', siteOf('https://www.Peddle.com/offer?x=1'));
ok(siteOf('offers.wheelzy.com') === 'offers.wheelzy.com' && siteOf('*.copart.com') === 'copart.com', 'bare names and wildcards are read');
ok(siteOf('QuickCash Cars — https://www.quickcashcars.com/') === 'quickcashcars.com' && siteOf('Peddle (peddle.com)') === 'peddle.com', 'a name with its address in it', `${siteOf('QuickCash Cars — https://www.quickcashcars.com/')} ${siteOf('Peddle (peddle.com)')}`);
ok(siteOf('my local junkyard') === null && siteOf('Call (818) 555-0142') === null, 'a name with no address is not a site');
ok(siteOf('com') === null && siteOf('co.uk') === null && siteOf('192.168.1.4') === null && siteOf('localhost') === null && siteOf('') === null, 'not a site: a suffix, an IP, localhost, nothing');

// ── the plan_outreach card ──
{
  const t = getTool('plan_outreach');
  const ctx = ctxFor('normal');
  const g = await t.gate({ goal: 'Get cash offers for the 2013 Volt', sites: ['peddle.com', 'https://www.wheelzy.com/sell', 'mail.google.com', 'paypal.com'], details: ['VIN 1G1RF6E48DU147324', 'Mileage 169,333', 'ZIP 91402'] }, ctx);
  ok(g.payload.sites === 'peddle.com, wheelzy.com', 'the card lists the covered sites', g.payload.sites);
  ok(/mail\.google\.com/.test(g.payload.not_covered) && /paypal/.test(g.payload.not_covered), 'mail and payment sites are named as not covered', g.payload.not_covered);
  ok(/VIN 1G1RF6E48DU147324; Mileage 169,333; ZIP 91402/.test(g.payload.details_shared), 'the card lists every detail shared');
  ok(g.whitelistable && g.kind === 'generic' && g.editable.includes('sites'), 'whitelistable, editable sites');
  let err = null;
  try {
    await t.gate({ goal: 'x', sites: ['gmail.com', 'facebook.com'], details: ['a'] }, ctx);
  } catch (e) {
    err = e.message;
  }
  ok(!!err, 'a plan with only mail/social sites is refused', err ?? '');
  err = null;
  try {
    await t.gate({ goal: 'x', sites: ['peddle.com'], details: [] }, ctx);
  } catch (e) {
    err = e.message;
  }
  ok(!!err, 'a plan that hides what it shares is refused', err ?? '');
  err = null;
  try {
    await t.gate({ goal: 'x', sites: ['the dismantler on Glenoaks'], details: ['VIN'] }, ctx);
  } catch (e) {
    err = e.message;
  }
  ok(/Not a site address/.test(err ?? '') && !/Mail, social/.test(err ?? ''), 'a name with no address gets told so, not called a mail site', err ?? '');
  // Approved with an edit: the user dropped a site.
  const edited = t.applyEdits({ goal: 'g', sites: ['peddle.com', 'wheelzy.com'], details: ['VIN x'] }, { sites: 'peddle.com' });
  ok(JSON.stringify(edited.sites) === '["peddle.com"]', 'an edited site list is what runs', JSON.stringify(edited.sites));
  const r = await t.run(edited, ctx);
  ok(!r.isError && ctx.task.state.plan?.hosts.join() === 'peddle.com', 'running it stores the plan on the task', JSON.stringify(ctx.task.state.plan));
  const d = await authorize(t, { goal: 'g', sites: ['peddle.com'], details: ['VIN'] }, ctxFor('normal'));
  ok(d.kind === 'approval', 'the plan itself asks in a normal chat', d.kind);
  ok((await authorize(t, { goal: 'g', sites: ['peddle.com'], details: ['VIN'] }, ctxFor('readonly'))).kind === 'refused', 'and is refused in Read-only');
}

// ── planCovers ──
{
  const gate = (url, kind = 'browser_action') => ({ kind, payload: { url }, whitelistable: true });
  const task = (plan) => ({ state: { plan } });
  ok(planCovers(task(PLAN), gate('https://www.peddle.com/instant-offer')), 'covers a page on a planned site');
  ok(planCovers(task(PLAN), gate('https://offers.wheelzy.com/step2')), 'covers its subdomains');
  ok(!planCovers(task(PLAN), gate('https://notpeddle.com/x')) && !planCovers(task(PLAN), gate('https://peddle.com.evil.io/x')), 'not a look-alike site');
  ok(!planCovers(task(PLAN), gate('https://www.peddle.com/x', 'credential')), 'never a saved-login fill');
  ok(!planCovers(task({ ...PLAN, approvedAt: Date.now() - 7 * HOUR }), gate('https://www.peddle.com/x')), 'an old plan has run out');
  ok(!planCovers(task(undefined), gate('https://www.peddle.com/x')) && !planCovers(undefined, gate('https://www.peddle.com/x')), 'no plan, no cover');
}

// ── pages: Google's search box, commit buttons, forms under a plan ──
const { chromium } = createRequire(path.join(dist, 'index.js'))('playwright-core');
const b = await chromium.launch({ channel: 'chrome', headless: true });
const context = await b.newContext();
const PAGES = {};
await context.route('**/*', (r) => {
  const html = PAGES[r.request().url().split('#')[0]];
  return html ? r.fulfill({ status: 200, contentType: 'text/html', body: html }) : r.fulfill({ status: 404, body: 'no' });
});
async function open(url, html) {
  PAGES[url] = `<!doctype html><html><body>${html}</body></html>`;
  const page = await context.newPage();
  await page.goto(url);
  const s = browser.addSandbox(page, 'business', 'tsk_quote');
  const snap = await browser.snapshot(s);
  const ref = (find) => snap.elements.find((l) => l.toLowerCase().includes(find.toLowerCase()))?.match(/\[(\d+)\]/)?.[1];
  return { page, s, ref };
}
async function expect(name, tool, args, s, want) {
  for (const [key, exp] of Object.entries(want)) {
    const [mode, withPlan] = key.split('+');
    const d = await authorize(getTool(tool), args, ctxFor(mode, withPlan === 'plan' ? PLAN : undefined, s));
    ok(d.kind === exp, `${name} in ${key} → ${exp}`, d.kind !== exp ? `got ${d.kind}${d.gate ? ` (${d.gate.title})` : ''}` : '');
  }
}

// Google's search box: a <textarea name="q" role="combobox"> in <form method="GET" role="search">, next to a hidden
// <textarea name="csi">. Enter there only runs a search.
const GOOGLE = `<form action="/search" method="GET" role="search"><div><textarea class="gLFyf" name="q" role="combobox" aria-label="Search" title="Search" rows="1"></textarea></div>
  <input type="hidden" name="sca_esv" value="abc"><input type="hidden" name="source" value="hp"><textarea class="csi" name="csi" style="display:none"></textarea>
  <input class="gNO89b" value="Google Search" aria-label="Google Search" name="btnK" role="button" type="submit"><input value="I'm Feeling Lucky" aria-label="I'm Feeling Lucky" name="btnI" type="submit"></form>`;
{
  const { page, s, ref } = await open('https://www.google.com/', GOOGLE);
  const q = ref('combobox') ?? ref('search');
  ok(!!q, 'found Google’s search box');
  await expect('typing + Enter in Google’s search box', 'browser_type', { ref: q, text: 'junk car buyers 91402', submit: true }, s, { normal: 'auto', ask: 'auto' });
  await page.focus('textarea[name=q]');
  await page.fill('textarea[name=q]', 'junk car buyers 91402');
  await expect('Enter (browser_press) in Google’s search box', 'browser_press', { key: 'Enter' }, s, { normal: 'auto', ask: 'auto' });
  await expect('the "Google Search" button', 'browser_click', { ref: ref('google search') }, s, { normal: 'auto' });
  await page.close();
}
// Still asks: Enter in a GET form that also has a message box, and in a form that posts.
{
  const { page, s, ref } = await open('https://dealer.example.com/contact', '<form method="get" action="/c"><input name="q" placeholder="Your name"><textarea name="message" placeholder="Message"></textarea></form>');
  await page.focus('input[name=q]');
  await expect('Enter in a GET form with a message box', 'browser_press', { key: 'Enter' }, s, { normal: 'approval' });
  await page.close();
}
{
  const { page, s, ref } = await open('https://www.peddle.com/instant-offer', '<form method="post" action="/offer"><input name="vin" aria-label="VIN"><input name="zip" aria-label="ZIP code"><button type="submit">Get my offer</button></form>');
  await expect('typing + Enter in a quote form (posts)', 'browser_type', { ref: ref('vin'), text: '1G1RF6E48DU147324', submit: true }, s, { normal: 'approval', 'normal+plan': 'plan', 'ask+plan': 'approval', auto: 'mode', 'readonly+plan': 'refused' });
  await expect('typing (no Enter) into the quote form', 'browser_type', { ref: ref('vin'), text: '1G1RF6E48DU147324' }, s, { normal: 'auto' });
  await expect('"Get my offer"', 'browser_click', { ref: ref('get my offer') }, s, { normal: 'approval', 'normal+plan': 'plan', 'ask+plan': 'approval', auto: 'mode' });
  await expect('typing a street address (sensitive)', 'browser_type', { ref: ref('zip'), text: '14526 Roscoe Blvd', submit: true }, s, { 'normal+plan': 'approval', auto: 'approval' });
  await page.close();
}
{
  const { page, s, ref } = await open('https://www.carvana.com/sell-my-car/offer', '<form method="post"><button type="submit">Get my offer</button></form>');
  await expect('"Get my offer" on a site outside the plan', 'browser_click', { ref: ref('get my offer') }, s, { 'normal+plan': 'approval' });
  await page.close();
}
// Committing to the sale asks even under a plan, and even in Auto-approve.
{
  const html = `<p>Your offer: $2,150</p><button>Accept offer</button><button>Schedule pickup</button><button>Lock in my price</button>
    <a href="https://www.peddle.com/sell-your-car">Sell your car</a><button>Decline offer</button>`;
  const { page, s, ref } = await open('https://www.peddle.com/offer/123', html);
  await expect('"Accept offer"', 'browser_click', { ref: ref('accept offer') }, s, { 'normal+plan': 'approval', auto: 'approval' });
  await expect('"Schedule pickup"', 'browser_click', { ref: ref('schedule pickup') }, s, { 'normal+plan': 'approval', auto: 'approval' });
  await expect('"Lock in my price"', 'browser_click', { ref: ref('lock in my price') }, s, { 'normal+plan': 'approval', auto: 'approval' });
  await expect('a "Sell your car" link (only opens the form)', 'browser_click', { ref: ref('sell your car') }, s, { normal: 'auto' });
  const d = await authorize(getTool('browser_click'), { ref: ref('accept offer') }, ctxFor('normal', PLAN, s));
  ok(d.gate?.whitelistable === false && /sale, an offer/.test(d.gate.reason), 'and says why', d.gate?.reason);
  await page.close();
}
await b.close();

// ── stuck signs and the work log ──
{
  const call = (id, name, args) => ({ role: 'assistant', content: '', toolCalls: [{ id, name, args }] });
  const res = (id, name, content, isError = false) => ({ role: 'tool', toolCallId: id, name, content, isError });
  const same = [];
  for (let i = 0; i < 3; i++) same.push(call(`c${i}`, 'browser_snapshot', {}), res(`c${i}`, 'browser_snapshot', 'URL: https://x.com\nsame page'));
  ok(stuckSignals(same).some((x) => /same browser_snapshot call got the same result 3 times/.test(x)), 'the same call with the same result 3 times is a sign', stuckSignals(same).join('; '));
  const moving = [];
  for (let i = 0; i < 6; i++) moving.push(call(`m${i}`, 'browser_snapshot', {}), res(`m${i}`, 'browser_snapshot', `URL: https://x.com/page/${i}`));
  ok(stuckSignals(moving).length === 0, 'the same call with new results each time is not');
  const errs = [];
  for (let i = 0; i < 5; i++) errs.push(call(`e${i}`, 'web_search', { query: `q${i}` }), res(`e${i}`, 'web_search', 'Error: blocked', true));
  ok(stuckSignals(errs).some((x) => /last 5 tool calls all failed/.test(x)), 'five failures in a row are a sign');
  const msgs = [{ role: 'user', content: 'old question' }, { role: 'assistant', content: 'old answer' }, { role: 'user', content: 'GOAL' }, { role: 'assistant', content: 'Looking.', toolCalls: [{ id: 'w1', name: 'web_search', args: { query: 'volt' } }] }, res('w1', 'web_search', '1. Peddle — https://peddle.com')];
  const wl = workLog(msgs, 'GOAL');
  ok(!/old answer/.test(wl) && /Agent: Looking\./.test(wl) && /→ web_search \{"query":"volt"\}/.test(wl) && /Peddle/.test(wl), 'the work log shows this request’s steps only', wl.replace(/\n/g, ' | '));
}

// ── the loop: progress checks instead of a fixed limit (stubbed model) ──
register({
  name: 'zz_same',
  group: 'test',
  tier: 1,
  description: 'returns the same thing',
  parameters: { type: 'object', properties: { q: { type: 'string' } } },
  title: () => 'same',
  run: async () => ({ content: 'Nothing new here.' }),
});
let pageNo = 0;
register({
  name: 'zz_page',
  group: 'test',
  tier: 1,
  description: 'returns a new page each time',
  parameters: { type: 'object', properties: {} },
  title: () => 'page',
  run: async () => ({ content: `Result page ${++pageNo}: a new offer of $${1000 + pageNo}` }),
});
const reply = (text, toolCalls = []) => ({ text, toolCalls, stopReason: toolCalls.length ? 'tool_calls' : 'stop', usage: { input: 0, output: 0 }, provider: 'openai', model: 'stub' });
let scenario = null;
const seen = { judge: [], reports: [] };
const realChat = llm.chat;
llm.chat = async (p) => {
  const last = p.messages[p.messages.length - 1];
  const lastText = typeof last?.content === 'string' ? last.content : '';
  if (/You check on an AI agent/.test(p.system)) {
    seen.judge.push(lastText);
    return reply(JSON.stringify(scenario.judge(seen.judge.length, lastText)));
  }
  if (/^\[Bearo\] (Stop here|Time to report)/.test(lastText)) {
    seen.reports.push(lastText);
    return reply(`REPORT (${lastText.slice(8, 20)})`);
  }
  return scenario.agent(p);
};
let callN = 0;
const callTool = (name, args = {}) => reply('', [{ id: `call_${++callN}`, name, args }]);
async function runTask({ foreground = false, agent, judge }) {
  scenario = { agent, judge };
  seen.judge = [];
  seen.reports = [];
  const chat = chats.create('loop test', 'normal');
  const t = createTask({ title: 'Loop test', goal: 'Get Volt offers', profileIds: ['personal'], origin: 'chat', foreground, replyChannel: 'app', chatId: chat.id, state: { messages: [{ role: 'user', content: 'Get Volt offers' }] } });
  const t0 = Date.now();
  await runner.run(t.id);
  const done = getTask(t.id);
  const posted = recentMessages(chat.id, 10).filter((m) => m.role === 'assistant').map((m) => m.text);
  return { task: done, posted, ms: Date.now() - t0 };
}

{
  // Stuck: the same call, the same answer. The first check comes early (warning signs) and stops it.
  const r = await runTask({ agent: () => callTool('zz_same', { q: 'x' }), judge: () => ({ verdict: 'stop', reason: 'it keeps getting the same empty page.' }) });
  ok(r.task.status === 'failed' && r.task.state.iterations <= 8, 'a stuck task is stopped early', `${r.task.status} after ${r.task.state.iterations} steps`);
  ok(/Warning signs: the same zz_same call/.test(seen.judge[0] ?? ''), 'the check was told why it looks stuck');
  ok(r.posted.some((t) => /^REPORT \(Stop here/.test(t)), 'it reports what it got and what stopped it', r.posted.join(' / '));
  ok(/Stopped: it keeps getting the same empty page/.test(r.task.summary), 'the task says why it stopped', r.task.summary);
}
{
  // Productive: keeps finding new things, so it runs past the old 120-step background limit until a check says enough.
  const r = await runTask({
    agent: () => callTool('zz_page'),
    judge: (n) => (n < 5 ? { verdict: 'continue', reason: 'new offers keep coming in.', advice: n === 1 ? 'Skip marketing pages; go straight to the quote forms.' : '' } : { verdict: 'finish', reason: 'it has offers from every major buyer.' }),
  });
  ok(r.task.status === 'done', 'a productive task finishes as done', r.task.status);
  ok(r.task.state.iterations === 130 + 3, 'checks at 30, 55, 80, 105, 130; then 3 steps to wrap up', `${r.task.state.iterations} steps, ${seen.judge.length} checks`);
  ok(r.task.state.messages.some((m) => m.role === 'user' && /\[Bearo progress check\] You're on track\. Skip marketing pages/.test(m.content)), 'a check’s advice reaches the agent');
  ok(r.task.state.messages.some((m) => m.role === 'user' && /You have what the user asked for/.test(m.content)), 'it is told to wrap up');
  ok(r.posted.some((t) => /^REPORT \(Time to rep/.test(t)), 'then reports the result', r.posted.join(' / '));
}
{
  // Drifting (no mechanical sign): one warning, then stopped at the next check.
  const r = await runTask({ agent: () => callTool('zz_page'), judge: () => ({ verdict: 'stop', reason: 'it is reading car history articles nobody asked for.' }) });
  ok(seen.judge.length === 2 && r.task.state.iterations === 35, 'warned at 30, stopped at 35', `${seen.judge.length} checks, ${r.task.state.iterations} steps`);
  ok(r.task.state.messages.some((m) => m.role === 'user' && /looks stuck or off track: it is reading car history/.test(m.content)), 'the warning reached the agent');
  ok(r.task.status === 'failed' && r.posted.some((t) => /^REPORT \(Stop here/.test(t)), 'stopped with a report');
}
{
  // A chat reply: first check at 20, "has enough" → 3 more steps → the reply.
  const r = await runTask({ foreground: true, agent: () => callTool('zz_page'), judge: () => ({ verdict: 'finish', reason: 'found 3 offers.' }) });
  ok(r.task.status === 'done' && r.task.state.iterations === 23, 'a chat reply wraps up after its first check says enough', `${r.task.status} after ${r.task.state.iterations}`);
  ok(r.posted.some((t) => /^REPORT \(Time to rep/.test(t)), 'and answers in the chat', r.posted.join(' / '));
}
{
  // A chat reply that keeps going: past the old 40-step limit, up to the safety ceiling.
  const r = await runTask({ foreground: true, agent: () => callTool('zz_page'), judge: () => ({ verdict: 'continue', reason: 'still finding offers.' }) });
  ok(r.task.state.iterations === 150 && r.task.status === 'failed', 'a chat reply that never stops is ended at the 150-step ceiling', `${r.task.status} after ${r.task.state.iterations} (${r.ms} ms)`);
  ok(r.posted.some((t) => /^REPORT \(Stop here/.test(t)) && /most steps/.test(seen.reports[0] ?? ''), 'and says where it got to', seen.reports[0]?.slice(0, 90));
}
{
  // The check itself failing never stops a task.
  const r = await runTask({ agent: (p) => (p.messages.filter((m) => m.role === 'tool').length >= 40 ? reply('All done: 3 offers.') : callTool('zz_page')), judge: () => { throw new Error('model down'); } });
  ok(r.task.status === 'done' && r.task.state.iterations === 41, 'a failing check lets the task carry on and finish on its own', `${r.task.status} after ${r.task.state.iterations}`);
}
{
  // A task that finishes on its own before any check: no check at all.
  const r = await runTask({ agent: (p) => (p.messages.some((m) => m.role === 'tool') ? reply('Peddle: $2,150.') : callTool('zz_page')), judge: () => ({ verdict: 'stop', reason: 'x' }) });
  ok(r.task.status === 'done' && seen.judge.length === 0, 'a short task never sees a check', `${seen.judge.length} checks`);
}
llm.chat = realChat;

console.log(fails ? `\n${fails} FAILED` : '\nall passed');
process.exit(fails ? 1 : 0);
