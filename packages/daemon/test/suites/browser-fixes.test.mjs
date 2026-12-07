// Regression checks for the browser review's findings, on made-up offline pages: picking from a list never clicks
// something outside it that a click would ask about, password boxes never reach the agent or get typed into, a grid
// cell holding a button isn't clicked to "open" it, line breaks never press Enter, buttons inside web components and
// switches that act at once still ask, grids with rowspan or numbered columns hit the right cell, an approval for a
// cell stays with that cell, downloads leave no temporary copy, and a cell read back after its grid re-sorts.
// Usage: node test/suites/browser-fixes.test.mjs <daemon build dir>
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { createRequire } from 'node:module';

const dist = process.argv[2];
const imp = (p) => import(pathToFileURL(path.join(dist, p)).href);
await imp('tools/browser.js');
const { getTool } = await imp('agent/tools.js');
const { browser } = await imp('browser/manager.js');

let fails = 0;
const ok = (cond, name, extra = '') => {
  if (!cond) fails++;
  console.log(`${cond ? 'ok  ' : 'FAIL'} ${name}${!cond && extra ? ` — ${extra}` : ''}`);
};
const ctxFor = (s, chatMode = 'normal') => ({
  task: { id: 'tsk_fix', origin: 'chat', chatId: 'x', foreground: true, profileIds: ['personal'], state: {}, browserSessionId: s.id },
  profiles: ['personal'],
  profile: 'personal',
  signal: new AbortController().signal,
  activityId: 'act_x',
  chatMode,
  sandbox: { open: async () => s },
  step() {},
  progress() {},
  setBrowserSession() {},
});
const run = (tool, args, s, mode) => getTool(tool).run(args, ctxFor(s, mode)).catch((e) => ({ isError: true, content: `threw: ${e.message}` }));
const gate = (tool, args, s, mode) =>
  Promise.resolve()
    .then(() => getTool(tool).gate(args, ctxFor(s, mode)))
    .catch((e) => ({ threw: e.message }));
const text = (r) => String(typeof r?.content === 'string' ? r.content : JSON.stringify(r?.content)).slice(0, 400).replace(/\n/g, ' / ');

const { chromium } = createRequire(path.join(dist, 'index.js'))('playwright-core');
const b = await chromium.launch({ channel: 'chrome', headless: true });
const context = await b.newContext({ viewport: { width: 1280, height: 820 }, acceptDownloads: true });
const PAGES = {};
let posted = 0;
await context.route('**/*', (r) => {
  const url = r.request().url();
  if (r.request().method() === 'POST') {
    posted++;
    return r.fulfill({ status: 200, contentType: 'text/html', body: '<title>posted</title><p>Sent.</p>' });
  }
  const html = PAGES[url.split(/[?#]/)[0]];
  return html ? r.fulfill({ status: 200, contentType: 'text/html', body: html }) : r.fulfill({ status: 404, body: 'no' });
});
async function open(url, body) {
  PAGES[url] = `<!doctype html><html><body style="font:14px sans-serif">${body}</body></html>`;
  const page = await context.newPage();
  await page.goto(url);
  await page.waitForTimeout(200);
  const s = browser.addSandbox(page, 'personal', 'tsk_fix');
  const snap = await browser.snapshot(s);
  const ref = (re) => snap.elements.find((l) => re.test(l))?.match(/\[([\d:]+)\]/)?.[1];
  return { page, s, snap, ref };
}
const CLICKY = 'style="cursor:pointer;padding:6px;border:1px solid #999;display:inline-block"';

// ── 1. Picking from a list clicks only what a click would allow ──
{
  const { page, s, ref } = await open(
    'https://mail.example.com/pick',
    `<input id=q placeholder="Filter labels">
    <div role=dialog><p>Permanently delete 120 messages?</p><button onclick="document.title='DELETED'">OK</button><button>Cancel</button></div>`,
  );
  const r = await run('browser_select', { ref: ref(/Filter labels/), option: 'OK' }, s);
  ok(r.isError && (await page.title()) !== 'DELETED', "browser_select on a text box doesn't press a delete dialog's OK", text(r));
  await page.close();
}
{
  const { page, s, ref } = await open(
    'https://chat.example.com/pick',
    `<input placeholder="Recipient name"> <textarea placeholder="Message">hello there</textarea>
    <div ${CLICKY} onclick="document.title='SENT'">Send</div>`,
  );
  const r = await run('browser_select', { ref: ref(/Recipient/), option: 'Send' }, s);
  ok(r.isError && (await page.title()) !== 'SENT', "browser_select doesn't click a div-built Send", text(r));
  await page.close();
}
{
  const { page, s, ref } = await open(
    'https://quotes.example.com/pick',
    `<form method=post action="/send"><label>Email <input type=email name=e value="me@x.com"></label>
    <label>Phone <input name=phone value="8185550100"></label> <button type=submit>Continue</button></form>
    <div><input placeholder="Notes"></div>`,
  );
  const before = posted;
  const r = await run('browser_select', { ref: ref(/Notes/), option: 'Continue' }, s);
  await page.waitForTimeout(300);
  ok(posted === before, "browser_select doesn't submit a form with personal details through its Continue", text(r));
  await page.close();
}
{
  const { page, s, ref } = await open(
    'https://chat.example.com/form',
    `<label>Your name <input name=name value="Pat Doe"></label>
    <div ${CLICKY} onclick="document.title='SENT'">Send</div>
    <div ${CLICKY} onclick="document.getElementById('l').style.display='block'">Pick one</div>
    <ul id=l style="display:none"><li style="cursor:pointer" onclick="document.getElementById('picked').textContent=this.textContent">Alpha</li></ul><p id=picked></p>`,
  );
  let r = await run('browser_fill_form', { steps: [{ ref: ref(/Pick one/), value: 'Send' }] }, s);
  ok((await page.title()) !== 'SENT' && /Step 1/.test(text(r)), "browser_fill_form's list step doesn't click a Send elsewhere on the page", text(r));
  r = await run('browser_fill_form', { steps: [{ ref: ref(/Pick one/), value: 'Alpha' }] }, s);
  ok((await page.evaluate(() => document.getElementById('picked').textContent)) === 'Alpha', 'and still picks an entry of the list it opened', text(r));
  await page.close();
}
{
  const { page, s, ref } = await open(
    'https://cars.example.com/year',
    `<div role=combobox aria-controls=yl tabindex=0 ${CLICKY} onclick="document.getElementById('yl').hidden=false">Select year</div>
    <ul id=yl role=listbox hidden>${['2012', '2013', '2014'].map((y) => `<li role=option style="cursor:pointer" onclick="document.querySelector('[role=combobox]').textContent='${y}';this.parentElement.hidden=true">${y}</li>`).join('')}</ul>`,
  );
  const r = await run('browser_select', { ref: ref(/Select year/), option: '2013' }, s);
  ok(!r.isError && (await page.evaluate(() => document.querySelector('[role=combobox]').textContent)) === '2013', 'a custom dropdown still picks its entry', text(r));
  await page.close();
}
{
  const { page, s, ref } = await open(
    'https://app.example.com/menu',
    `<h1>Inbox</h1><button type=button aria-haspopup=menu onclick="document.getElementById('m').hidden=false">More</button>
    <div id=m role=menu hidden><div role=menuitem style="cursor:pointer" onclick="document.title='ARCHIVED'">Archive chat</div>
    <a role=menuitem href="https://app.example.com/account/remove?confirm=1">Done</a></div>`,
  );
  let r = await run('browser_select', { ref: ref(/"More"/), option: 'Archive chat' }, s);
  ok(r.isError && (await page.title()) !== 'ARCHIVED', 'a menu entry a click would ask about is not picked', text(r));
  r = await run('browser_select', { ref: ref(/"More"/), option: 'Done' }, s);
  ok(r.isError && !page.url().includes('/account/remove'), 'nor a menu entry linking to a destructive page', `${text(r)} [${page.url()}]`);
  await page.close();
}

// ── 2. Password boxes never reach the agent ──
{
  const { page, s } = await open(
    'https://router.example.com/login',
    `<form method=post action="/login"><table><tr><td>Username</td><td><input name=u></td></tr>
    <tr><td>Password</td><td><input type=password name=p></td></tr></table><button>Sign in</button></form>
    <table border=1><tr><th>Password</th><th>Confirm</th></tr><tr><td><input type=password name=p1></td><td><input type=password name=p2></td></tr></table>`,
  );
  await page.fill('[name=u]', 'admin');
  for (const n of ['p', 'p1', 'p2']) await page.fill(`[name=${n}]`, 'S3cret-Pa55');
  const r = await run('browser_read_table', {}, s);
  ok(/admin/.test(text(r)) && !/S3cret/.test(text(r)), 'browser_read_table masks password boxes', text(r));
  const c = await browser.findCell(s, 'Password', '2');
  ok(!/S3cret/.test(c.shows), 'a found cell masks its password box', c.shows);
  const snap = await browser.snapshot(s);
  ok(!snap.elements.some((l) => /S3cret/.test(l)), "the snapshot doesn't name a field by the password beside it", snap.elements.join(' / '));
  await page.close();
}

// ── 3. browser_select and fill_cell's choose: no password boxes, no unapproved card numbers ──
{
  const { page, s, ref } = await open(
    'https://shop.example.com/pay',
    `<label>Password <input type=password id=pw oninput="window.seenPw=(window.seenPw||[]).concat(this.value)"></label>
    <label>Card number <input id=cc oninput="window.seenCc=(window.seenCc||[]).concat(this.value)"></label>
    <table border=1><tr><th>Item</th><th>Card</th></tr><tr><td>Plan</td><td><input name=c1></td></tr></table>`,
  );
  const pw = ref(/"Password"/);
  const g = await gate('browser_select', { ref: pw, option: 'hunter2' }, s);
  ok(!!g?.threw && /password/i.test(g.threw), "browser_select's gate refuses a password box", JSON.stringify(g)?.slice(0, 120));
  const r = await run('browser_select', { ref: pw, option: 'hunter2' }, s);
  ok(r.isError && !(await page.evaluate(() => window.seenPw)), 'and run never types into it', text(r));
  const gc = await gate('browser_select', { ref: ref(/Card number/), option: '4111 1111 1111 1111' }, s);
  ok(gc?.kind === 'browser_action' && /card/i.test(gc.reason), 'a card number given as an option waits for approval', JSON.stringify(gc)?.slice(0, 120));
  const gf = await gate('browser_fill_cell', { row: 'Plan', column: 'Card', text: '1', choose: '4111 1111 1111 1111' }, s);
  ok(gf?.kind === 'browser_action', "and so does fill_cell's choose", JSON.stringify(gf)?.slice(0, 120));
  await page.close();
}

// ── 4. A grid cell with a button in it isn't clicked to open an editor ──
{
  const { page, s } = await open(
    'https://books.example.com/actions',
    `<table border=1><tr><th>Item</th><th>Qty</th><th>Actions</th><th>Remove</th></tr>
    <tr><td>Widget</td><td><input name=q1></td><td><button onclick="document.title='ROW DELETED'">Delete</button></td>
    <td><span style="cursor:pointer;color:red" onclick="document.title='ROW REMOVED'">&#10005; Remove</span></td></tr></table>`,
  );
  let r = await run('browser_fill_cell', { row: '1', column: 'Actions', text: 'x' }, s);
  ok(r.isError && (await page.title()) !== 'ROW DELETED' && /Delete/.test(text(r)), "a cell holding a Delete button isn't clicked", text(r));
  r = await run('browser_fill_cell', { row: '1', column: 'Remove', text: 'x' }, s);
  ok((await page.title()) !== 'ROW REMOVED', "nor a cell holding a clickable span that removes the row", text(r));
  await page.close();
}

// ── 5. A line break typed never presses Enter ──
{
  const { page, s, ref } = await open(
    'https://bank.example.com/memo',
    `<form method=post action="/transfer"><label>Memo <input name=memo maxlength=6></label><label>Name <input name=n></label><button type=submit>Transfer</button></form>`,
  );
  const memo = ref(/Memo/);
  const before = posted;
  const r = await run('browser_type', { ref: memo, text: 'rent for may\n' }, s);
  await page.waitForTimeout(400);
  ok(posted === before, "a line break typed into a box that cuts text short doesn't send its form", text(r));
  await page.close();
}

// ── 6. A submit button inside a web component asks like any other ──
{
  const { page, s, snap } = await open(
    'https://signup.example.com/next',
    `<script>
      customElements.define('y-btn', class extends HTMLElement {
        static formAssociated = true;
        constructor() { super(); this.i = this.attachInternals(); const r = this.attachShadow({ mode: 'open' });
          r.innerHTML = '<button type="submit">Next</button>';
          r.querySelector('button').addEventListener('click', () => this.i.form?.requestSubmit()); }
      });
    </script>
    <form method=post action="/signup"><label><input type=checkbox name=t checked> Send me offers</label><y-btn></y-btn></form>`,
  );
  const next = snap.elements.find((l) => /"Next"/.test(l))?.match(/\[([\d:]+)\]/)?.[1];
  const g = await gate('browser_click', { ref: next, intent: 'navigate' }, s);
  ok(!!next && g?.kind === 'browser_action', "a component's Next that submits a POST form asks", JSON.stringify(g)?.slice(0, 120));
  await page.close();
}

// ── 7. Switches that act at once ask; ticking a box in a form doesn't ──
{
  const { page, s, ref } = await open(
    'https://cms.example.com/settings',
    `<h1>My site</h1><button role=switch aria-checked=false onclick="document.title='PUBLISHED'">Publish site</button>
    <form id=settings onsubmit="return false"><button type=button role=switch aria-checked=false onclick="document.title='PUBLISHED 2'">Publish blog</button></form>
    <form method=post action="/prefs"><button role=switch aria-checked=false>Share profile</button></form>
    <form method=post action="/signup"><label><input type=checkbox name=n> Send me the newsletter</label><button type=submit>Sign up</button></form>`,
  );
  let g = await gate('browser_click', { ref: ref(/"Publish site"/) }, s);
  ok(g?.kind === 'browser_action', 'a "Publish site" switch asks', JSON.stringify(g)?.slice(0, 80));
  g = await gate('browser_click', { ref: ref(/"Publish blog"/) }, s);
  ok(g?.kind === 'browser_action', 'a "Publish" switch that acts at once asks even inside a form', JSON.stringify(g)?.slice(0, 80));
  g = await gate('browser_click', { ref: ref(/"Share profile"/) }, s);
  ok(g?.kind === 'browser_action', 'a switch that is a submit button of a POST form asks', JSON.stringify(g)?.slice(0, 80));
  g = await gate('browser_click', { ref: ref(/newsletter/) }, s);
  ok(g === null, 'ticking "Send me the newsletter" goes ahead (the form\'s button asks)', JSON.stringify(g)?.slice(0, 80));
  await page.close();
}

// ── 8 & 9. Rowspan and numbered columns find the right cell ──
{
  const { page, s, snap } = await open(
    'https://books.example.com/rowspan',
    `<table border=1><thead><tr><th>Date</th><th>Account</th><th>Debit</th><th>Credit</th></tr></thead>
    <tbody><tr><td rowspan=2>Jan 1</td><td>Cash</td><td><input name=dr1></td><td><input name=cr1></td></tr>
    <tr><td>Revenue</td><td><input name=dr2></td><td><input name=cr2></td></tr></tbody></table>`,
  );
  const crLine = snap.elements.find((l) => /row 2/.test(l) && /Credit/.test(l)) ?? '';
  ok(/"Credit · row 2/.test(crLine) && snap.elements.filter((l) => /row 2/.test(l)).length === 2, 'the snapshot labels a rowspan row\'s boxes by their own columns', snap.elements.join(' / '));
  const r = await run('browser_fill_cell', { row: 'Revenue', column: 'Debit', text: '500' }, s);
  const v = await page.evaluate(() => [document.querySelector('[name=dr2]').value, document.querySelector('[name=cr2]').value].join('|'));
  ok(!r.isError && v === '500|', 'filling Revenue/Debit under a rowspan date fills the Debit box', `${text(r)} [${v}]`);
  await page.close();
}
{
  const { page, s } = await open(
    'https://work.example.com/week',
    `<table border=1><tr><th>Project</th><th>12/1</th><th>12/2</th></tr><tr><td><input name=p value="Alpha"></td><td><input name=h1></td><td><input name=h2></td></tr></table>
    <table border=1><tr><th>Item</th><th>1</th><th>2</th></tr><tr><td>Widget</td><td><input name=w1></td><td><input name=w2></td></tr></table>`,
  );
  const c = await browser.findCell(s, '1', '1', '1');
  ok(c.colName === 'Project', 'column "1" is the first column, not the one headed "12/1"', c.colName);
  const d = await browser.findCell(s, '1', '2', '2');
  ok(d.colName === '2' && d.column === 3, 'a column headed exactly "2" is still found by its header', `${d.colName} (${d.column})`);
  await page.close();
}

// ── 10. An approval for a cell runs only on that cell ──
{
  const { page, s } = await open(
    'https://shop.example.com/cards',
    `<table border=1 id=t><tr><th>Name</th><th>Card</th></tr><tr><td>Pat</td><td><input name=pat></td></tr></table>`,
  );
  const g = await gate('browser_fill_cell', { row: '1', column: 'Card', text: '4111 1111 1111 1111' }, s);
  ok(g?.kind === 'browser_action', 'a card number for a cell asks first');
  await page.evaluate(() => {
    const tr = document.getElementById('t').insertRow(1);
    tr.innerHTML = '<td>Sam</td><td><input name=sam></td>';
  });
  const r = await run('browser_fill_cell', g.args, s);
  const v = await page.evaluate(() => document.querySelector('[name=sam]').value + '|' + document.querySelector('[name=pat]').value);
  ok(r.isError && v === '|', 'after a row is added above, the approved card number goes nowhere', `${text(r)} [${v}]`);
  await page.close();
}

// ── 11. A download leaves no temporary copy ──
{
  // Made in the page, like a web app's export (Chrome fetches a plain download link itself, past the routes).
  const { page, s, ref } = await open(
    'https://reports.example.com/x',
    `<a id=x download="export.csv">Export CSV</a><script>document.getElementById('x').href = URL.createObjectURL(new Blob(['a,b\\n1,2\\n'],{ type: 'text/csv' }));</script>`,
  );
  let tmp = null;
  page.on('download', (d) => void d.path().then((p) => (tmp = p), () => undefined));
  const r = await run('browser_click', { ref: ref(/Export CSV/) }, s);
  await page.waitForTimeout(300);
  ok(/Downloaded “export\.csv”/.test(text(r)) && !!tmp && !fs.existsSync(tmp), "a download is reported and its temporary copy deleted", `${text(r)} [${tmp}]`);
  await page.close();
}

// ── 12. A cell read back after its grid re-sorts ──
{
  const { page, s } = await open(
    'https://books.example.com/sorted',
    `<table border=1><thead><tr><th>Name</th><th>Amount</th></tr></thead><tbody id=b>
    ${[['Alpha', 100], ['Beta', 200], ['Gamma', 300]].map(([n, a]) => `<tr><td>${n}</td><td><input class=amt value="${a}"></td></tr>`).join('')}</tbody></table>
    <script>
      document.addEventListener('change', () => {
        const b = document.getElementById('b');
        [...b.rows].sort((x, y) => Number(x.querySelector('input').value) - Number(y.querySelector('input').value)).forEach((r) => b.appendChild(r));
      });
    </script>`,
  );
  const r = await run('browser_fill_cell', { row: 'Alpha', column: 'Amount', text: '900' }, s);
  const last = await page.evaluate(() => document.getElementById('b').rows[2].cells[0].textContent);
  ok(!r.isError && last === 'Alpha' && /shows “900”/.test(text(r)) && !/didn’t keep|refused/.test(text(r)), 'a value kept by a grid that re-sorts is read back from its own cell', `${text(r)} [last row ${last}]`);
  await page.close();
}

await b.close();
console.log(fails ? `\n${fails} FAILED` : '\nall passed');
process.exit(fails ? 1 : 0);
