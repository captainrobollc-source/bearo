// Tables and grids filled by row and column (browser_fill_cell) and read back (browser_read_table), on made-up pages:
// a journal whose account box keeps only a name picked from its list and whose amounts are reformatted or refused, a
// timesheet grid whose cells open a box only when double-clicked, and a price list inside a frame.
// Usage: node test/suites/grid.test.mjs <daemon build dir>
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
  console.log(`${cond ? 'ok  ' : 'FAIL'} ${name}${extra ? ` — ${extra}` : ''}`);
};
const ctxFor = (s) => ({
  task: { id: 'tsk_grid', origin: 'chat', chatId: 'x', profileIds: ['personal'], state: {}, browserSessionId: s?.id },
  profiles: ['personal'],
  profile: 'personal',
  signal: new AbortController().signal,
  activityId: 'act_x',
  chatMode: 'normal',
  sandbox: s ? { open: async () => s } : undefined,
  step() {},
  progress() {},
  setBrowserSession() {},
});
const run = (tool, args, s) => getTool(tool).run(args, ctxFor(s));
const gate = (tool, args, s) => Promise.resolve().then(() => getTool(tool).gate(args, ctxFor(s)));
const text = (r) => (typeof r.content === 'string' ? r.content : JSON.stringify(r.content));

const JOURNAL = `<!doctype html><body style="font:14px sans-serif">
  <h2>General Journal</h2>
  <table id=j border=1>
    <thead><tr><th>Date</th><th>Account</th><th>Debit</th><th>Credit</th></tr></thead>
    <tbody>
      ${[1, 2, 3]
        .map(
          (n) =>
            `<tr><td><input name=d${n} ${n === 1 ? 'value="Jan 1"' : ''}></td><td><input class=acct name=a${n} role=combobox aria-autocomplete=list autocomplete=off></td><td><input class=num name=dr${n}></td><td><input class=num name=cr${n}></td></tr>`,
        )
        .join('')}
    </tbody>
  </table>
  <p id=err role=alert></p>
  <h2>Trial Balance</h2>
  <table border=1><tr><th>Account</th><th>Balance</th></tr><tr><td>Cash</td><td>0.00</td></tr><tr><td>Supplies</td><td>0.00</td></tr></table>
  <ul id=sug role=listbox style="position:absolute;display:none;background:#fff;border:1px solid #999;list-style:none;margin:0;padding:0"></ul>
  <script>
    const ACCOUNTS = ['Cash', 'Accounts Receivable', 'Supplies', 'Service Revenue', 'Notes Payable'];
    const sug = document.getElementById('sug');
    let picking = null;
    for (const inp of document.querySelectorAll('.acct')) {
      inp.addEventListener('input', () => {
        const v = inp.value.toLowerCase();
        const hits = ACCOUNTS.filter((a) => v && a.toLowerCase().includes(v));
        sug.innerHTML = hits.map((h) => '<li role=option style="padding:4px;cursor:pointer">' + h + '</li>').join('');
        const r = inp.getBoundingClientRect();
        Object.assign(sug.style, { display: hits.length ? 'block' : 'none', left: r.left + scrollX + 'px', top: r.bottom + scrollY + 'px', width: r.width + 'px' });
        picking = inp;
        inp.dataset.picked = '';
      });
      // A name typed but not picked from the list is refused.
      inp.addEventListener('blur', () => {
        if (inp.value && inp.dataset.picked !== inp.value) {
          inp.value = '';
          inp.setAttribute('aria-invalid', 'true');
          inp.title = 'Choose an account from the list';
        }
        sug.style.display = 'none';
      });
    }
    sug.addEventListener('mousedown', (e) => {
      e.preventDefault();
      const li = e.target.closest('li');
      if (!li || !picking) return;
      picking.value = li.textContent;
      picking.dataset.picked = li.textContent;
      picking.removeAttribute('aria-invalid');
      picking.removeAttribute('title');
      sug.style.display = 'none';
    });
    // Amounts: formatted when left; a negative one is refused with a message.
    for (const inp of document.querySelectorAll('.num')) {
      inp.addEventListener('blur', () => {
        if (!inp.value) return;
        const v = Number(inp.value.replace(/[,$]/g, ''));
        if (Number.isNaN(v) || v < 0) {
          inp.value = '';
          inp.setAttribute('aria-invalid', 'true');
          inp.setAttribute('aria-errormessage', 'err');
          document.getElementById('err').textContent = "Amounts can't be negative.";
        } else {
          inp.removeAttribute('aria-invalid');
          inp.value = v.toLocaleString('en-US', { minimumFractionDigits: 2 });
        }
      });
    }
  </script></body>`;

const TIMESHEET = `<!doctype html><body style="font:14px sans-serif">
  <style>[role=row]{display:flex} [role=row]>div{width:140px;height:26px;border:1px solid #ccc;padding:2px}</style>
  <div role=grid aria-label="Timesheet">
    <div role=row><div role=columnheader>Day</div><div role=columnheader>Project</div><div role=columnheader>Hours</div></div>
    <div role=row><div role=rowheader>Monday</div><div role=gridcell class=ed>Alpha</div><div role=gridcell class=ed>0</div></div>
    <div role=row><div role=rowheader>Tuesday</div><div role=gridcell class=ed></div><div role=gridcell class=ed>0</div></div>
  </div>
  <script>
    // A cell shows text; double-clicking it opens a box, which keeps its value on Tab, Enter or leaving it.
    for (const c of document.querySelectorAll('.ed')) {
      c.addEventListener('dblclick', () => {
        if (c.querySelector('input')) return;
        const old = c.textContent;
        c.textContent = '';
        const i = document.createElement('input');
        i.value = old;
        c.appendChild(i);
        i.focus();
        i.select();
        const done = (keep) => { if (i.isConnected) c.textContent = keep ? i.value : old; };
        i.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === 'Tab') done(true); if (e.key === 'Escape') done(false); });
        i.addEventListener('blur', () => done(true));
      });
    }
  </script></body>`;

const FRAMED = `<!doctype html><body><h1>Store admin</h1>
  <iframe style="width:600px;height:300px" srcdoc='<body><table border=1><caption>Price list</caption><tr><th>Item</th><th>Price</th></tr><tr><td>Widget</td><td><input value="2.00"></td></tr><tr><td>Gadget</td><td><input value="5.00"></td></tr></table></body>'></iframe></body>`;

// A page laid out in a table (instructions mentioning the columns above, the grid in a cell below), a ledger whose
// rows start with account numbers, and a box that cuts what is typed at 10 characters.
const LAYOUT = `<!doctype html><body style="font:14px sans-serif">
  <table width=100%><tr><td>Exercise 3-2</td><td>Record the debit and credit amounts below.</td></tr>
  <tr><td>Menu</td><td>
    <table border=1><tr><th>Account</th><th>Debit</th><th>Credit</th></tr>
      <tr><td>Cash</td><td><input name=d1></td><td><input name=c1></td></tr>
      <tr><td>Revenue</td><td><input name=d2></td><td><input name=c2></td></tr></table>
  </td></tr></table></body>`;
const LEDGER = `<!doctype html><body><table border=1><tr><th>No.</th><th>Account</th><th>Balance</th></tr>
  <tr><td>101</td><td>Cash</td><td><input name=b101></td></tr>
  <tr><td>201</td><td>Accounts Payable</td><td><input name=b201></td></tr></table></body>`;
const SHORT = `<!doctype html><body><table border=1><tr><th>Line</th><th>Account</th></tr>
  <tr><td>1</td><td><input name=a maxlength=10></td></tr><tr><td>2</td><td><input name=b maxlength=10></td></tr></table></body>`;

const PAGES = { 'https://books.example.com/layout': LAYOUT, 'https://books.example.com/ledger': LEDGER, 'https://books.example.com/short': SHORT, 'https://books.example.com/journal': JOURNAL, 'https://work.example.com/time': TIMESHEET, 'https://shop.example.com/admin': FRAMED, 'https://shop.example.com/plain': '<!doctype html><body><p>No tables here.</p></body>' };

const { chromium } = createRequire(path.join(dist, 'index.js'))('playwright-core');
const b = await chromium.launch({ channel: 'chrome', headless: true });
const context = await b.newContext({ viewport: { width: 1280, height: 820 } });
await context.route('**/*', (r) => {
  const body = PAGES[r.request().url().replace(/\/$/, '')];
  return body ? r.fulfill({ status: 200, contentType: 'text/html', body }) : r.fulfill({ status: 404, body: 'no' });
});
async function open(url) {
  const page = await context.newPage();
  await page.goto(url);
  await page.waitForTimeout(300);
  return { page, s: browser.addSandbox(page, 'personal', 'tsk_grid') };
}
const fill = (args, s) => run('browser_fill_cell', args, s);

{
  const { page, s } = await open('https://books.example.com/journal');
  const val = (name) => page.evaluate((n) => document.querySelector(`[name=${n}]`).value, name);

  let r = await fill({ row: '1', column: 'Account', text: 'Cash' }, s);
  ok(!r.isError && (await val('a1')) === 'Cash' && /shows “Cash”/.test(text(r)), 'a name typed into a box that suggests is picked from its list, and kept', text(r));
  r = await fill({ row: 'Cash', column: 'Debit', text: '1200' }, s);
  ok(!r.isError && (await val('dr1')) === '1,200.00' && /shows “1,200\.00”/.test(text(r)) && !/refused/.test(text(r)), 'a row found by words in it; an amount the grid reformats counts as kept', text(r));
  r = await fill({ row: 2, column: 'account', text: 'Serv', choose: 'Service Revenue' }, s);
  ok(!r.isError && (await val('a2')) === 'Service Revenue', '"choose" picks a different entry than the text typed', text(r));
  r = await fill({ row: '2', column: 'Credit', text: '-50' }, s);
  ok(!r.isError && /but the cell shows “nothing”/.test(text(r)) && /Amounts can't be negative/.test(text(r)), 'a value the site refuses is reported with its message, not as done', text(r));
  r = await fill({ row: '3', column: 'Account', text: 'Petty cash' }, s);
  ok(/but the cell shows “nothing”/.test(text(r)) && /Choose an account from the list/.test(text(r)), 'a name not on the list: the refusal is reported', text(r));
  r = await fill({ row: '3', column: '1', text: 'Jan 5' }, s);
  ok(!r.isError && (await val('d3')) === 'Jan 5', 'a column by number');

  r = await fill({ row: '1', column: 'Memo', text: 'x' }, s);
  ok(r.isError && /No column “Memo”/.test(text(r)) && /Date \| Account \| Debit \| Credit/.test(text(r)) && /“General Journal”/.test(text(r)), 'an unknown column lists the tables and their columns', text(r));
  r = await fill({ row: '9', column: 'Debit', text: '1' }, s);
  ok(r.isError && /No row “9”/.test(text(r)) && /3 rows/.test(text(r)), 'an unknown row says how many there are', text(r));

  r = await run('browser_read_table', {}, s);
  ok(/Table 1 “General Journal”, 3 rows/.test(text(r)) && /\| 1 \| Jan 1 \| Cash \| 1,200\.00 \|  \|/.test(text(r)) && /\| 2 \|  \| Service Revenue \|/.test(text(r)) && /Table 2 “Trial Balance”/.test(text(r)), 'reading the tables gives the values in their boxes, under their headers', text(r).split('\n').slice(0, 5).join(' / '));
  r = await run('browser_read_table', { table: 'trial' }, s);
  ok(/Trial Balance/.test(text(r)) && !/General Journal/.test(text(r)) && /\| 1 \| Cash \| 0\.00 \|/.test(text(r)), 'one table by words from its title', text(r).replace(/\n/g, ' / '));
  r = await fill({ row: 'Supplies', column: 'Balance', text: '5', table: 'Trial Balance' }, s);
  ok(r.isError && /no box to type in/.test(text(r)), 'a cell that is only text, and opens no box, says so', text(r));

  // Approvals: as typing into the cell's box would need.
  const g1 = await gate('browser_fill_cell', { row: '3', column: 'Debit', text: '4111 1111 1111 1111' }, s);
  ok(!!g1, 'a card number in a cell waits for approval', g1?.title);
  const g2 = await gate('browser_fill_cell', { row: '3', column: 'Debit', text: '10', commit: 'enter' }, s);
  ok(!!g2 && g2.args?.row === '3' && !!g2.args?.expect, 'Enter that could send something waits for approval, for this cell', g2?.title);
  const g3 = await gate('browser_fill_cell', { row: '3', column: 'Debit', text: '10' }, s);
  ok(g3 === null, 'an ordinary entry confirmed with Tab goes ahead');
  await page.close();
}
{
  const { page, s } = await open('https://work.example.com/time');
  let r = await fill({ row: 'Tuesday', column: 'Hours', text: '7.5' }, s);
  const shown = await page.evaluate(() => document.querySelectorAll('[role=row]')[2].children[2].textContent);
  ok(!r.isError && shown === '7.5' && /shows “7\.5”/.test(text(r)), 'a grid cell that opens a box only when double-clicked is filled and kept', `${text(r)} [${shown}]`);
  r = await fill({ row: '1', column: 'Project', text: 'Beta' }, s);
  ok(!r.isError && /shows “Beta”/.test(text(r)), 'a row by number in a role=grid', text(r));
  r = await run('browser_read_table', { table: 'Timesheet' }, s);
  ok(/\| 1 \| Monday \| Beta \| 0 \|/.test(text(r)) && /\| 2 \| Tuesday \|  \| 7\.5 \|/.test(text(r)), 'reading the grid shows both', text(r).replace(/\n/g, ' / '));
  await page.close();
}
{
  const { page, s } = await open('https://shop.example.com/admin');
  await page.waitForTimeout(300);
  const r = await fill({ row: 'Widget', column: 'Price', text: '3.25' }, s);
  const v = await page.frames()[1].evaluate(() => document.querySelectorAll('input')[0].value);
  ok(!r.isError && v === '3.25' && /Widget/.test(text(r)), 'a table inside a frame is found and filled', text(r));
  const t = await run('browser_read_table', {}, s);
  ok(/— frame 1/.test(text(t)) && /“Price list”/.test(text(t)) && /\| 1 \| Widget \| 3\.25 \|/.test(text(t)), 'and read', text(t).replace(/\n/g, ' / '));
  await page.close();
}
{
  const { page, s } = await open('https://books.example.com/layout');
  const r = await fill({ row: '1', column: 'Debit', text: '75' }, s);
  const v = await page.evaluate(() => [...document.querySelectorAll('input')].map((i) => i.value).join(','));
  ok(!r.isError && v === '75,,,' && /row 1 \(Cash\)/.test(text(r)), 'a page laid out in a table: the grid inside it is the one filled', `${text(r)} [${v}]`);
  const t = await run('browser_read_table', {}, s);
  ok(/^Table 1, 2 rows:/.test(text(t)) && !/Exercise/.test(text(t)), 'and the layout table is not read as a grid', text(t).replace(/\n/g, ' / '));
  await page.close();
}
{
  const { page, s } = await open('https://books.example.com/ledger');
  let r = await fill({ row: '201', column: 'Balance', text: '40' }, s);
  const v = await page.evaluate(() => document.querySelector('[name=b201]').value);
  ok(!r.isError && v === '40', 'an account number past the last row number finds its row', `${text(r)} [${v}]`);
  r = await fill({ row: '20', column: 'Balance', text: '1' }, s);
  ok(r.isError && /No row “20”/.test(text(r)), 'a number that only starts an account number finds no row', text(r));
  await page.close();
}
{
  const { page, s } = await open('https://books.example.com/short');
  const r = await fill({ row: '1', column: 'Account', text: 'Accounts Receivable' }, s);
  ok(!r.isError && /didn’t keep|refused/.test(text(r)) && /“Accounts R”/.test(text(r)), 'a box that cuts the text short is not taken as kept', text(r));
  await page.close();
}
{
  const { page, s } = await open('https://shop.example.com/plain');
  const r = await fill({ row: '1', column: 'Price', text: '1' }, s);
  ok(r.isError && /no tables or grids/.test(text(r)), 'a page without tables says so', text(r));
  await page.close();
}

await b.close();
console.log(fails ? `\n${fails} FAILED` : '\nall passed');
process.exit(fails ? 1 : 0);
