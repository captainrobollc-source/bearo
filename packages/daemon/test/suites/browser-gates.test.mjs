// Runs the real browser_click / browser_type / browser_press gates against fake pages (no network) and
// checks which actions would ask for approval. Usage: node test/suites/browser-gates.test.mjs <daemon dist dir>
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const dist = process.argv[2];
const imp = (p) => import(pathToFileURL(path.join(dist, p)).href);
import { createRequire } from 'node:module';
const { chromium } = createRequire(path.join(dist, 'index.js'))('playwright-core');
const { browser } = await imp('browser/manager.js');
await imp('tools/browser.js');
const { getTool } = await imp('agent/tools.js');
const { ownBlock } = await imp('tools/accounts.js');

const b = await chromium.launch({ channel: 'chrome', headless: true });
const context = await b.newContext();
const PAGES = {};
await context.route('**/*', (r) => {
  const html = PAGES[r.request().url().split('#')[0]];
  return html ? r.fulfill({ status: 200, contentType: 'text/html', body: html }) : r.fulfill({ status: 404, body: 'no' });
});

let fails = 0;
async function check(name, url, html, tool, find, args, wantAsk) {
  PAGES[url] = `<!doctype html><html><body>${html}</body></html>`;
  const page = await context.newPage();
  await page.goto(url);
  const s = browser.addSandbox(page, 'personal', 'tsk_gate');
  const snap = await browser.snapshot(s);
  const line = snap.elements.find((l) => l.toLowerCase().includes(find.toLowerCase()));
  const ref = line?.match(/\[(\d+)\]/)?.[1];
  if (!ref) {
    console.log(`?? ${name}: no element "${find}"\n   ${snap.elements.join('\n   ')}`);
    fails++;
    return;
  }
  if (tool === 'browser_press') await browser.locator(s, ref).focus();
  const ctx = {
    task: { id: 'tsk_gate', browserSessionId: s.id, origin: 'chat' },
    profiles: ['personal'],
    profile: 'personal',
    signal: new AbortController().signal,
    sandbox: { open: async () => s },
    step() {},
    progress() {},
    setBrowserSession() {},
  };
  const gate = await getTool(tool).gate({ ref, ...args }, ctx);
  const asks = !!gate;
  const ok = asks === wantAsk;
  if (!ok) fails++;
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}: ${asks ? `asks (${gate.reason})` : 'no ask'}`);
  await page.close();
}

const yesNo = (q) => `<h1>${q}</h1><form method="post" action="/x"><input type="submit" value="No"><input type="submit" value="Yes"></form>`;
const KMSI = yesNo('Stay signed in?') + '<p>Do this to reduce the number of times you are asked to sign in.</p><label><input type="checkbox"> Don\'t show this again</label>';

// ── clicks ──
await check('Microsoft "Stay signed in?" Yes', 'https://login.microsoftonline.com/login.srf', KMSI, 'browser_click', '"Yes"', { intent: 'navigate' }, false);
await check('Microsoft "Stay signed in?" No', 'https://login.microsoftonline.com/login.srf', KMSI, 'browser_click', '"No"', {}, false);
await check('Google "Not now"', 'https://accounts.google.com/signin/v2', '<button>Not now</button>', 'browser_click', 'Not now', {}, false);
await check('"Continue with Google"', 'https://www.example.com/signin', '<form method="post"><button>Continue with Google</button></form>', 'browser_click', 'Continue with Google', {}, false);
await check('"Yes" to submit a quiz (not a sign-in page)', 'https://canvas.school.example.edu/courses/1/quizzes/2', yesNo('Submit this quiz?'), 'browser_click', '"Yes"', {}, true);
await check('"Yes" on a sign-in host, other question', 'https://login.example.com/consent', yesNo('Share your contacts with this app?'), 'browser_click', '"Yes"', {}, true);
await check('"Remember me" text on a normal page, "Yes" submit', 'https://shop.example.com/order', yesNo('Place this order? Remember me on this device'), 'browser_click', '"Yes"', {}, true);
await check('"Take the Quiz" (post form)', 'https://canvas.school.example.edu/courses/1/quizzes/3', '<form method="post" action="/take"><button>Take the Quiz</button></form>', 'browser_click', 'Take the Quiz', {}, true);
await check('"Apply" in a GET filter form', 'https://www.ebay.com/sch/i.html', '<form method="get" action="/sch/i.html"><input name="_udhi" placeholder="Max price"><button>Apply</button></form>', 'browser_click', 'Apply', {}, false);
await check('"Submit" in a GET form still asks', 'https://www.example.com/survey', '<form method="get" action="/s"><input name="a"><button>Submit</button></form>', 'browser_click', 'Submit', {}, true);
await check('GET form with an email field asks', 'https://www.example.com/news', '<form method="get" action="/s"><input type="email" name="e"><button>Go ahead</button></form>', 'browser_click', 'Go ahead', {}, true);
await check('"Show 240 results" in a filter panel', 'https://www.autotrader.com/cars', '<div class="filters-panel"><button>Show 240 results</button></div>', 'browser_click', 'Show 240 results', {}, false);
await check('"Apply" in a filter panel (no form)', 'https://www.zillow.com/homes', '<aside id="search-filters"><div><button>Apply</button></div></aside>', 'browser_click', 'Apply', {}, false);
await check('"Apply" for a job (not a filter)', 'https://jobs.example.com/123', '<div class="job"><button>Apply</button></div>', 'browser_click', 'Apply', {}, true);
await check('"Place order" in a filter-ish panel', 'https://shop.example.com/cart', '<div class="filter"><button>Place order</button></div>', 'browser_click', 'Place order', {}, true);
await check('"Send" in a form with no method', 'https://app.example.com/msg', '<form><input name="m"><button>Send</button></form>', 'browser_click', 'Send', {}, true);
await check('"Search" button (no method)', 'https://www.example.com/', '<form><input name="x"><button>Search</button></form>', 'browser_click', 'Search', {}, false);

await check('"Continue with PayPal" asks (money)', 'https://shop.example.com/checkout', '<button>Continue with PayPal</button>', 'browser_click', 'Continue with PayPal', {}, true);
await check('"Continue with Klarna" asks', 'https://shop.example.com/checkout', '<form method="post"><button>Continue with Klarna</button></form>', 'browser_click', 'Continue with Klarna', {}, true);
await check('"Apply" inside a page-wide "filters" wrapper, post form', 'https://loans.example.com/apply', '<div class="page has-filters"><div><div><div><div><div><form method="post"><input name="n"><button>Apply</button></form></div></div></div></div></div></div>', 'browser_click', 'Apply', {}, true);
await check('"Update" far below a filter-named wrapper', 'https://app.example.com/profile', '<div id="filters-layout"><div><div><div><div><div><div><button>Update</button></div></div></div></div></div></div></div>', 'browser_click', 'Update', {}, true);
// ── typing + Enter ──
const EBAY =
  '<form id="gh-f" method="get" action="https://www.ebay.com/sch/i.html" class="gh-search"><input type="text" class="gh-search-input gh-tb ui-autocomplete-input" aria-label="Search for anything" placeholder="Search for anything" name="_nkw" id="gh-ac" role="combobox"><select name="_sacat"><option value="0">All Categories</option></select><button type="submit" id="gh-search-btn">Search</button><input type="hidden" name="_from" value="R40"></form>';
await check('eBay search: type and submit', 'https://www.ebay.com/', EBAY, 'browser_type', 'Search for anything', { text: 'rtx 3060 ti', submit: true }, false);
await check('eBay copy without method="get" (search detection alone)', 'https://www.ebay.com/', EBAY.replace('method="get" ', ''), 'browser_type', 'Search for anything', { text: 'rtx 3060 ti', submit: true }, false);
await check('Zip box in a GET filter form', 'https://www.cars.com/shopping/', '<form method="get" action="/shopping/results"><input name="zip" placeholder="ZIP"><input name="maximum_distance" placeholder="Distance"><button>Show matches</button></form>', 'browser_type', 'ZIP', { text: '90012', submit: true }, false);
await check('Name box in a POST form asks', 'https://www.example.com/contact', '<form method="post"><input name="name" placeholder="Your name"><button>Send</button></form>', 'browser_type', 'Your name', { text: 'Alex', submit: true }, true);
await check('Card number in a GET form still asks', 'https://www.example.com/s', '<form method="get"><input name="q" placeholder="Search"></form>', 'browser_type', 'Search', { text: '4242 4242 4242 4242', submit: true }, true);

// ── Enter key ──
await check('Enter in a GET form', 'https://www.example.com/sch', '<form method="get" action="/s"><input name="price" placeholder="Max price"><input name="year" placeholder="Year"></form>', 'browser_press', 'Max price', { key: 'Enter' }, false);
await check('Enter in a POST form asks', 'https://www.example.com/post', '<form method="post"><input name="title" placeholder="Title"><input name="body" placeholder="Body"></form>', 'browser_press', 'Title', { key: 'Enter' }, true);

await b.close();

// ── calendar: plain events on your own calendar ──
const cal = [
  ['asked in chat, no attendees', { title: 'Study' }, 'chat', true],
  ['asked on Telegram, no attendees', { title: 'Study' }, 'telegram', true],
  ['schedule you set up', { title: 'Study', calendar: 'primary' }, 'schedule', true],
  ['background daily review', { title: 'Study' }, 'heartbeat', false],
  ['from a dropped document', { title: 'Study' }, 'document', false],
  ['with an attendee', { title: 'Call', attendees: ['a@b.com'] }, 'chat', false],
  ['on another calendar', { title: 'Shift', calendar: 'Work team' }, 'chat', false],
];
for (const [name, a, origin, auto] of cal) {
  const got = ownBlock(a, { task: { origin } });
  if (got !== auto) fails++;
  console.log(`${got === auto ? 'ok  ' : 'FAIL'} calendar ${name}: ${got ? 'no ask' : 'asks'}`);
}
console.log(fails ? `\n${fails} FAILED` : '\nall passed');
process.exit(fails ? 1 : 0);
