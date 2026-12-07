// Runs the real browser_click / browser_type / browser_press gates against fake pages (no network) and
// checks which actions would ask for approval. Usage: node gate-test.mjs <daemon dist dir>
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


// ── new rules from the bug sweep ──
const dlg = (q, btn) => `<div role="dialog" aria-modal="true"><p>${q}</p><button>Cancel</button><button>${btn}</button></div>`;
await check('"OK" on "Permanently delete 120 messages?" asks', 'https://mail.example.com/trash', dlg('Permanently delete 120 messages? This cannot be undone.', 'OK'), 'browser_click', '"OK"', {}, true);
await check('"OK" on a harmless dialog: no ask', 'https://mail.example.com/inbox', dlg('Your settings were updated.', 'OK'), 'browser_click', '"OK"', {}, false);
await check('"Empty Trash now" asks', 'https://mail.example.com/trash', '<button>Empty Trash now</button>', 'browser_click', 'Empty Trash now', {}, true);
await check('"Decline offer" asks', 'https://jobs.example.com/offer', '<form method="post"><button>Decline offer</button></form>', 'browser_click', 'Decline offer', {}, true);
await check('"Reject all" cookies: no ask', 'https://news.example.com/', '<div class="cookie-banner"><button>Reject all</button><button>Accept all</button></div>', 'browser_click', 'Reject all', {}, false);
await check('"Reject and send" asks', 'https://app.example.com/expense', '<form method="post"><button>Reject and send</button></form>', 'browser_click', 'Reject and send', {}, true);
await check('Tailwind "filter" class "Update": asks', 'https://app.example.com/settings', '<div class="filter blur-sm"><button>Update</button></div>', 'browser_click', 'Update', {}, true);
await check('"Apply" in a filters panel inside a no-method form: asks', 'https://loans.example.com/x', '<form><div class="filters"><input name="n"><button>Apply</button></div></form>', 'browser_click', 'Apply', {}, true);

await check('Ctrl+Enter in a chat box (no form) asks', 'https://mail.example.com/compose', '<div contenteditable="true" aria-label="Message body">hi</div>', 'browser_press', 'Message body', { key: 'Control+Enter' }, true);
await check('Enter in a chat box (no form) asks', 'https://chat.example.com/', '<textarea aria-label="Write a message"></textarea>', 'browser_press', 'Write a message', { key: 'Enter' }, true);
await check('Space on a "Place order" button asks', 'https://shop.example.com/cart', '<button>Place order</button>', 'browser_press', 'Place order', { key: 'Space' }, true);
await check('Space in a text field: no ask', 'https://chat.example.com/', '<textarea aria-label="Write a message"></textarea>', 'browser_press', 'Write a message', { key: ' ' }, false);
await check('Tab: no ask', 'https://shop.example.com/cart', '<button>Place order</button>', 'browser_press', 'Place order', { key: 'Tab' }, false);
await check('Enter in a search box (no form): no ask', 'https://www.example.com/', '<input type="search" name="q" placeholder="Search products">', 'browser_press', 'Search products', { key: 'Enter' }, false);
await check('Enter on a password field: card shows no typed value', 'https://login.example.com/', '<form method="post"><input type="password" name="pw" value="hunter2secret" aria-label="Password"></form>', 'browser_press', 'Password', { key: 'Enter' }, true);

await check('type+submit in a chat box with no form asks', 'https://chat.example.com/', '<textarea aria-label="Write a message"></textarea>', 'browser_type', 'Write a message', { text: 'Hello there', submit: true }, true);
await check('type+submit in a search box with no form: no ask', 'https://www.example.com/', '<input type="search" name="q" placeholder="Search products">', 'browser_type', 'Search products', { text: 'socks', submit: true }, false);

// approved click whose button changed
{
  const url = 'https://shop.example.com/pay';
  PAGES[url] = '<!doctype html><html><body><button id="b">Pay $5</button></body></html>';
  const page = await context.newPage();
  await page.goto(url);
  const s = browser.addSandbox(page, 'personal', 'tsk_gate2');
  const snap = await browser.snapshot(s);
  const ref = snap.elements.find((l) => l.includes('Pay $5'))?.match(/\[(\d+)\]/)?.[1];
  const ctx = { task: { id: 'tsk_gate2', browserSessionId: s.id, origin: 'chat' }, profiles: ['personal'], profile: 'personal', signal: new AbortController().signal, sandbox: { open: async () => s }, step() {}, progress() {}, setBrowserSession() {} };
  const g = await getTool('browser_click').gate({ ref }, ctx);
  await page.evaluate(() => (document.getElementById('b').textContent = 'Pay $500'));
  const r = await getTool('browser_click').run(g.args, ctx);
  const ok1 = r.isError && /changed after approval/.test(r.content);
  if (!ok1) fails++;
  console.log(`${ok1 ? 'ok  ' : 'FAIL'} approved "Pay $5" that became "Pay $500" is not clicked: ${String(r.content).slice(0, 90)}`);
  const pwCard = JSON.stringify(g);
  await page.close();
}

// ── Google-style results page: helper boxes in the search form don't make Enter a "submit" ──
const GFORM = (extra) => `<form action="/search" method="GET" role="search"><textarea name="q" role="combobox" aria-label="Search" title="Search" rows="1">cash for cars</textarea><textarea name="csi" style="display:none"></textarea><textarea class="gLyHx" style="position:absolute;width:0;height:0;border:0;padding:0;opacity:0"></textarea><input type="hidden" name="sca_esv" value="x">${extra}</form>`;
await check('Google results box with zero-size helper textarea: no ask', 'https://www.google.com/search?q=x', GFORM(''), 'browser_press', 'combobox "Search"', { key: 'Enter' }, false);
await check('same without method or role (detection alone): no ask', 'https://www.google.com/search?q=y', GFORM('').replace(' method="GET" role="search"', ''), 'browser_press', 'combobox "Search"', { key: 'Enter' }, false);
await check('same with a second, follow-up search box: no ask', 'https://www.google.com/search?q=z', GFORM('<textarea role="combobox" aria-label="Ask a follow-up search"></textarea>').replace(' method="GET"', ''), 'browser_press', 'combobox "Search"', { key: 'Enter' }, false);
await check('search form with a visible message box still asks', 'https://shop.example.com/help', '<form action="/search" method="post"><input name="q" aria-label="Search help"><textarea aria-label="Your message"></textarea></form>', 'browser_press', 'Search help', { key: 'Enter' }, true);
await check('search form with a zero-size password field still asks', 'https://shop.example.com/s', '<form action="/search" method="post"><input name="q" aria-label="Search"><input type="password" name="pw" style="width:0;height:0;border:0;padding:0"></form>', 'browser_press', 'Search"', { key: 'Enter' }, true);

await b.close();
console.log(fails ? `\n${fails} FAILED` : '\nall passed');
process.exit(fails ? 1 : 0);
