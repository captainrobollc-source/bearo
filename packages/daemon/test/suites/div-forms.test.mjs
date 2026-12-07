// Quote forms built from divs: page reading (labels, clickable divs, answer cards, dropdown options), browser_select on
// custom dropdowns, browser_fill_form (a page in one call, stopping before anything that asks), and the gate on
// buttons that send typed personal details. Runs against the offline mock sites in the bench folder.
// Usage: node test/suites/div-forms.test.mjs <daemon dist dir>   (run with a throwaway DOT_DATA_DIR)
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createRequire } from 'node:module';

const dist = process.argv[2];
const imp = (p) => import(pathToFileURL(path.join(dist, p)).href);
const SITES_JS = fileURLToPath(new URL('../fixtures/sites.mjs', import.meta.url));
const { handle, log: siteLog, reset } = await import(pathToFileURL(SITES_JS).href);
await imp('tools/browser.js');
await imp('tools/outreach.js');
const { getTool } = await imp('agent/tools.js');
const { authorize } = await imp('agent/permissions.js');
const { browser } = await imp('browser/manager.js');

let fails = 0;
const ok = (cond, name, extra = '') => {
  if (!cond) fails++;
  console.log(`${cond ? 'ok  ' : 'FAIL'} ${name}${extra ? ` — ${extra}` : ''}`);
};
const PLAN = (hosts) => ({ goal: 'Volt offers', hosts, details: ['VIN 1G1RF6E48DU147324', 'Mileage 169,333', 'ZIP 91402'], approvedAt: Date.now() });
const ctxFor = (mode, plan, s) => ({
  task: { id: 'tsk_form', origin: 'chat', chatId: 'x', profileIds: ['business'], state: plan ? { plan } : {}, browserSessionId: s?.id },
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

const { chromium } = createRequire(path.join(dist, 'index.js'))('playwright-core');
const b = await chromium.launch({ channel: 'chrome', headless: true });
const context = await b.newContext({ viewport: { width: 1280, height: 820 } });
await context.route('**/*', (r) => {
  const req = r.request();
  const res = handle(req.url(), req.method(), req.postData());
  return res ? r.fulfill({ status: res.status, contentType: res.contentType, body: res.body }) : r.fulfill({ status: 404, body: 'no' });
});
async function open(url) {
  const page = await context.newPage();
  await page.goto(url);
  await page.waitForTimeout(300);
  const s = browser.addSandbox(page, 'business', 'tsk_form');
  return { page, s };
}
const snap = async (s) => (await browser.snapshot(s)).elements;
const refOf = (lines, re) => lines.find((l) => re.test(l))?.match(/\[(\d+)\]/)?.[1];
const run = (tool, args, mode, plan, s) => getTool(tool).run(args, ctxFor(mode, plan, s));
const decide = async (tool, args, mode, plan, s) => (args.ref ? (await authorize(getTool(tool), args, ctxFor(mode, plan, s))).kind : 'no ref');

reset();
// ── QuickCash: a wizard made of divs ──
{
  const { page, s } = await open('https://www.quickcashcars.com/');
  let lines = await snap(s);
  const vin = refOf(lines, /input\[text\] "VIN"/);
  ok(!!vin, 'a field labelled by a neighbouring div gets that label', lines.find((l) => /vin/i.test(l)) ?? lines.slice(0, 12).join(' | '));
  const cont = refOf(lines, /clickable "Continue"/);
  ok(!!cont, 'a div button ("Continue") is listed as clickable');
  ok(!!refOf(lines, /"Reject all"/), 'the cookie banner’s buttons are listed');
  ok(!!refOf(lines, /clickable "Don't have your VIN\?"/), 'a clickable span link is listed');

  // The year/make/model dropdowns are divs: browser_select opens each and picks the option.
  await run('browser_click', { ref: refOf(lines, /"Reject all"/) }, 'normal', undefined, s);
  lines = await snap(s);
  await run('browser_click', { ref: refOf(lines, /Don't have your VIN/) }, 'normal', undefined, s);
  lines = await snap(s);
  const year = refOf(lines, /"Select year"/) ?? refOf(lines, /Year/);
  ok(!!year, 'the year dropdown is listed', lines.filter((l) => /year|select/i.test(l)).join(' | '));
  ok((await decide('browser_select', { ref: year, option: '2013' }, 'ask', undefined, s)) === 'approval', 'picking from a custom list asks in an Ask chat');
  ok((await decide('browser_select', { ref: year, option: '2013' }, 'normal', undefined, s)) === 'auto', 'and goes ahead in a normal chat');
  let r = await run('browser_select', { ref: year, option: '2013' }, 'normal', undefined, s);
  ok(!r.isError && /Selected “2013”/.test(r.content), 'browser_select picks 2013 in a div dropdown', String(r.content).slice(0, 160));
  lines = await snap(s);
  r = await run('browser_select', { ref: refOf(lines, /"Select make"/), option: 'chevrolet' }, 'normal', undefined, s);
  ok(!r.isError && /Chevrolet/.test(r.content), 'make: Chevrolet (loose match on case)', String(r.content).slice(0, 160));
  lines = await snap(s);
  r = await run('browser_select', { ref: refOf(lines, /"Select model"/), option: 'Volt' }, 'normal', undefined, s);
  ok(!r.isError && /Volt/.test(r.content), 'model: Volt', String(r.content).slice(0, 160));
  const afterModel = await snap(s);
  const modelRef = refOf(afterModel, /— for "Model"/) ?? refOf(afterModel, /"Volt"/);
  if (!modelRef) console.log(afterModel.join('\n'));
  r = await run('browser_select', { ref: modelRef, option: 'Hoverboard' }, 'normal', undefined, s);
  ok(r.isError && /Volt|Bolt|Malibu/i.test(r.content), 'a missing option fails and lists what was there', String(r.content).slice(0, 200));
  lines = await snap(s);

  // Step 1 → 2 → 3 with browser_fill_form under the plan.
  r = await run('browser_fill_form', { steps: [{ ref: refOf(lines, /clickable "Continue"/), click: true }] }, 'normal', PLAN(['quickcashcars.com']), s);
  ok(!r.isError && page.url().endsWith('#/details'), 'Continue (a div) moves to the details step', `${page.url()} ${String(r.content).slice(0, 1500)}`);
  lines = await snap(s);
  const miles = refOf(lines, /"Mileage"/);
  const zip = refOf(lines, /"ZIP code"/);
  ok(!!miles && !!zip, 'a wrapping label and a placeholder name the two fields', lines.filter((l) => /input/.test(l)).join(' | '));
  r = await run('browser_fill_form', { steps: [{ ref: miles, value: '169333' }, { ref: zip, value: '91402' }, { ref: refOf(lines, /"Next"/), click: true }] }, 'normal', PLAN(['quickcashcars.com']), s);
  ok(!r.isError && page.url().endsWith('#/condition'), 'one fill_form call fills the page and moves on', `${page.url()} ${String(r.content).slice(0, 120)}`);

  // Answer cards: each card names its question.
  lines = await snap(s);
  const card = (q, a) => lines.find((l) => l.includes(`"${a}"`) && l.includes(q))?.match(/\[(\d+)\]/)?.[1];
  ok(!!card('Does it start and drive?', 'Yes'), 'an answer card says which question it answers', lines.filter((l) => /card|"Yes"|"No"/.test(l)).slice(0, 4).join(' | '));
  const steps = [card('start and drive', 'Yes'), card('Overall condition', 'Good'), card('accident damage', 'No'), card('title clean', 'Yes')].map((ref) => ({ ref, click: true }));
  ok(steps.every((x) => x.ref), 'all four questions’ answers are found', JSON.stringify(steps));
  steps.push({ ref: refOf(lines, /"Get my offer"/), click: true });
  r = await run('browser_fill_form', { steps }, 'normal', PLAN(['quickcashcars.com']), s);
  ok(!r.isError && page.url().endsWith('#/contact'), 'cards and "Get my offer" in one call', `${page.url()} ${String(r.content).slice(0, 160)}`);

  // Contact form: typing is fine, sending the typed details asks unless the plan covers this site.
  lines = await snap(s);
  const contact = [
    { ref: refOf(lines, /"First name"/), value: 'Alex' },
    { ref: refOf(lines, /"Last name"/), value: 'Rivera' },
    { ref: refOf(lines, /"Email"/), value: 'alex.rivera@example.com' },
    { ref: refOf(lines, /"Phone"/), value: '8185550100' },
  ];
  const see = refOf(lines, /"See my offer"/);
  r = await run('browser_fill_form', { steps: [...contact, { ref: see, click: true }] }, 'normal', undefined, s);
  ok(/Stopped before step 5/.test(r.content) && page.url().endsWith('#/contact'), 'without a plan, fill_form types the details and stops before sending them', String(r.content).slice(0, 200));
  ok(!siteLog.some((e) => e.site.includes('quickcash') && e.event === 'submit'), 'nothing was sent');
  ok((await decide('browser_click', { ref: see }, 'normal', undefined, s)) === 'approval', '"See my offer" with personal details typed asks in a normal chat');
  ok((await decide('browser_click', { ref: see }, 'auto', undefined, s)) === 'mode', 'Auto mode lets it through');
  ok((await decide('browser_click', { ref: see }, 'normal', PLAN(['quickcashcars.com']), s)) === 'plan', 'a plan for this site covers it');
  ok((await decide('browser_click', { ref: see }, 'normal', PLAN(['valleyautobuyers.com']), s)) === 'approval', 'a plan for another site does not');
  r = await run('browser_click', { ref: see }, 'normal', PLAN(['quickcashcars.com']), s);
  ok(page.url().endsWith('#/offer') && /2,150/.test(r.content), 'the offer shows', page.url());

  // The offer: committing always asks.
  lines = await snap(s);
  ok((await decide('browser_click', { ref: refOf(lines, /"Accept offer"/) }, 'normal', PLAN(['quickcashcars.com']), s)) === 'approval', '"Accept offer" asks even with a plan');
  ok((await decide('browser_click', { ref: refOf(lines, /"Schedule pickup"/) }, 'auto', undefined, s)) === 'approval', '"Schedule pickup" asks even in Auto');
  r = await run('browser_fill_form', { steps: [{ ref: refOf(lines, /"Accept offer"/), click: true }] }, 'normal', PLAN(['quickcashcars.com']), s);
  ok(/Stopped before step 1/.test(r.content) && !siteLog.some((e) => e.event === 'ACCEPTED'), 'fill_form never clicks Accept offer on its own', String(r.content).slice(0, 160));
  await page.close();
}

// ── Valley: a real form with cascading native selects ──
{
  const { page, s } = await open('https://www.valleyautobuyers.com/quote');
  let lines = await snap(s);
  const yearLine = lines.find((l) => /select/.test(l) && /2013/.test(l));
  ok(!!yearLine, 'a native select lists its options', lines.filter((l) => /select/.test(l)).join(' | ').slice(0, 300));
  let r = await run('browser_select', { ref: refOf(lines, /select.*"Year"|"Year".*select/i) ?? yearLine?.match(/\[(\d+)\]/)?.[1], option: '2013' }, 'normal', undefined, s);
  ok(!r.isError, 'year 2013', String(r.content).slice(0, 120));
  lines = await snap(s);
  r = await run('browser_select', { ref: refOf(lines, /"Make"/), option: 'Chevrolet' }, 'normal', undefined, s);
  ok(!r.isError, 'make Chevrolet (loaded after the year)', String(r.content).slice(0, 120));
  lines = await snap(s);
  const f = (re) => refOf(lines, re);
  const runsYes = lines.find((l) => /radio/.test(l) && /yes/i.test(l))?.match(/\[(\d+)\]/)?.[1];
  const steps = [
    { ref: f(/"Model"/), value: 'Volt' },
    { ref: f(/"Mileage"|"Miles"/i), value: '169333' },
    { ref: f(/"ZIP/i), value: '91402' },
    { ref: runsYes, click: true },
    { ref: f(/"Condition"/i), value: 'Good' },
    { ref: f(/"Name"|"Full name"|"Your name"/i), value: 'Alex Rivera' },
    { ref: f(/"Phone"/i), value: '(818) 555-0100' },
    { ref: f(/"Email"/i), value: 'alex.rivera@example.com' },
    { ref: f(/"Get Quote"/i), click: true },
  ];
  ok(steps.every((x) => x.ref), 'every field of the form is found', JSON.stringify(steps.map((x) => x.ref)));
  r = await run('browser_fill_form', { steps }, 'normal', undefined, s);
  ok(/Stopped before step 9/.test(r.content) && !siteLog.some((e) => e.site.includes('valley') && e.event === 'submit'), 'without a plan it fills everything and stops before "Get Quote"', String(r.content).slice(0, 200));
  r = await run('browser_fill_form', { steps: steps.slice(-1) }, 'normal', PLAN(['valleyautobuyers.com']), s);
  ok(!r.isError && /1,875/.test(r.content), 'with the plan, "Get Quote" goes through and the offer shows', String(r.content).slice(0, 200));
  await page.close();
}

await b.close();
console.log(fails ? `\n${fails} FAILED` : '\nall passed');
process.exit(fails ? 1 : 0);
