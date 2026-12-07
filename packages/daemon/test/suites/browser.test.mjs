// Browser robustness: refs that stay put, typing into boxes that reformat or mask what's typed, pages whose content
// sits in a frame or an inner scrolling pane, fields in a table, and dropdown picks that must not click the wrong
// thing. Offline mock pages only.
// Usage: node test/suites/browser.test.mjs <daemon dist dir>   (run with a throwaway DOT_DATA_DIR)
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { createRequire } from 'node:module';

const dist = process.argv[2];
const imp = (p) => import(pathToFileURL(path.join(dist, p)).href);
await imp('tools/browser.js');
const { getTool } = await imp('agent/tools.js');
const { browser, sameText } = await imp('browser/manager.js');

let fails = 0;
const ok = (cond, name, extra = '') => {
  if (!cond) fails++;
  console.log(`${cond ? 'ok  ' : 'FAIL'} ${name}${extra ? ` — ${extra}` : ''}`);
};
const ctxFor = (s, mode = 'normal') => ({
  task: { id: 'tsk_browse', origin: 'chat', chatId: 'x', profileIds: ['personal'], state: {}, browserSessionId: s?.id },
  profiles: ['personal'],
  profile: 'personal',
  signal: new AbortController().signal,
  activityId: 'act_x',
  chatMode: mode,
  sandbox: s ? { open: async () => s } : undefined,
  step() {},
  progress() {},
  setBrowserSession() {},
});
const run = (tool, args, s, mode) => getTool(tool).run(args, ctxFor(s, mode));
const gate = (tool, args, s, mode) => Promise.resolve().then(() => getTool(tool).gate(args, ctxFor(s, mode)));
const text = (r) => (typeof r.content === 'string' ? r.content : JSON.stringify(r.content));

const PAGES = {
  'https://shop.example.com/stable': `<!doctype html><body>
    <button id=a>Alpha</button><button id=b>Beta</button><button id=c>Gamma</button>
    <script>
      window.addFirst = () => { const b = document.createElement('button'); b.textContent = 'Brand new'; document.body.insertBefore(b, document.body.firstChild); };
      window.dropBeta = () => document.getElementById('b').remove();
      document.getElementById('c').onclick = () => (document.title = 'gamma clicked');
    </script></body>`,
  'https://shop.example.com/masked': `<!doctype html><body>
    <label>Amount <input id=amt></label>
    <label>Phone <input id=ph></label>
    <label>Miles <input id=mi type=number></label>
    <label>VIN <input id=vin style="text-transform:uppercase" oninput="this.value=this.value.toUpperCase()"></label>
    <label>Limit <input id=lim maxlength=3></label>
    <script>
      // Shows 598,370; drops the commas when focused (which moves the caret) and puts them back on blur.
      const a = document.getElementById('amt');
      a.value = '598,370';
      a.addEventListener('focus', () => { a.value = a.value.replace(/,/g, ''); });
      a.addEventListener('blur', () => { const n = a.value.replace(/\\D/g, ''); a.value = n ? Number(n).toLocaleString('en-US') : ''; });
      // A phone mask that builds its value from key presses and undoes anything else.
      const p = document.getElementById('ph'); let digits = '';
      const show = () => { const d = digits; p.value = !d ? '' : '(' + d.slice(0, 3) + (d.length > 3 ? ') ' + d.slice(3, 6) : '') + (d.length > 6 ? '-' + d.slice(6) : ''); };
      p.addEventListener('keydown', (e) => {
        if (/^\\d$/.test(e.key)) digits = (digits + e.key).slice(0, 10);
        else if (e.key === 'Backspace') digits = digits.slice(0, -1);
        else return;
        e.preventDefault(); show();
      });
      p.addEventListener('input', show);
    </script></body>`,
  'https://school.example.com/course': `<!doctype html><body style="margin:0">
    <header style="height:60px">Course home · Help</header>
    <iframe id=tool src="https://tool.example.org/embed" style="width:1000px;height:600px;border:0"></iframe>
    </body>`,
  'https://tool.example.org/embed': `<!doctype html><body>
    <h2>Weekly timesheet</h2>
    <p>Enter the hours worked each day this week, then add any notes for your manager.</p>
    <table>
      <thead><tr><th>Day</th><th>Hours</th><th>Notes</th></tr></thead>
      <tbody>
        <tr><td>Mon</td><td><input title="enter a number"></td><td><input title="enter text"></td></tr>
        <tr><td>Tue</td><td><input title="enter a number"></td><td><input title="enter text"></td></tr>
      </tbody>
    </table>
    <table>
      <thead><tr><th>Expense type</th><th>Amount</th></tr></thead>
      <tbody><tr><td><select><option>Select…</option><option>Travel</option><option>Meals</option></select></td><td><input aria-label="Amount"></td></tr>
      <tr><td><select><option>Select…</option><option>Travel</option><option selected>Meals</option></select></td><td><input aria-label="Amount"></td></tr></tbody>
    </table>
    <table><tr><td>Name:</td><td><input id=layout></td></tr></table>
    <div style="height:2000px"></div><p>End of the timesheet.</p>
    </body>`,
  'https://app.example.com/pane': `<!doctype html><body style="margin:0;overflow:hidden">
    <div id=pane style="height:100vh;overflow:auto"><div style="height:4000px">Inbox<br>Message 1</div></div>
    </body>`,
  'https://app.example.com/menu': `<!doctype html><body>
    <a href="https://app.example.com/elsewhere">Go elsewhere</a>
    <form action="/save" method=post><input name=n aria-label="Nickname"><button type=submit>Submit</button></form>
    <div role=button tabindex=0 id=more aria-haspopup=menu>More actions</div>
    <div id=list role=menu hidden><div role=menuitem>Edit name</div><div role=menuitem>Archive chat</div><div role=menuitem>Delete account</div></div>
    <label>Count <input id=cnt value="12"></label>
    <script>
      const more = document.getElementById('more'), list = document.getElementById('list');
      more.onclick = () => { list.hidden = !list.hidden; };
      for (const m of list.children) m.onclick = () => { document.title = 'did ' + m.textContent; list.hidden = true; };
    </script></body>`,
  'https://quote.example.com/form': `<!doctype html><body>
    <label>Year <input id=locked disabled value="2013"></label>
    <label>Trim <input id=ro readonly value="Premium"></label>
    <label>Email <input id=em type=email></label>
    <div class=field><label for=zip>ZIP code</label><input id=zip><div class=error-text id=ziperr></div></div>
    <label>Mileage <input id=saved></label>
    <label>City <input id=city aria-autocomplete=list aria-controls=sugg></label>
    <ul id=sugg role=listbox></ul>
    <button id=go onclick="document.title='went'">Get my offer</button>
    <table><thead><tr><th>#</th><th>Item</th><th>Qty</th></tr></thead>
      <tbody><tr><td>1</td><td>Tires</td><td><input aria-label="Qty"></td></tr><tr><td>2.</td><td>Battery</td><td><input aria-label="Qty"></td></tr></tbody></table>
    <div id=cookie style="position:fixed;left:0;right:0;bottom:0;height:300px;background:#eee">We use cookies to improve your visit. <button onclick="cookie.remove()">Reject all</button></div>
    <script>
      // Checks the ZIP when you leave the box, like most forms.
      zip.addEventListener('blur', () => {
        const bad = !/^\\d{5}$/.test(zip.value);
        zip.setAttribute('aria-invalid', String(bad));
        ziperr.textContent = bad ? 'Enter a 5-digit ZIP code' : '';
      });
      // Saves only on change (fired when you leave the box).
      saved.addEventListener('change', () => { document.title = 'saved ' + saved.value; });
      const CITIES = ['Pacoima, CA', 'Pacific Palisades, CA', 'Pasadena, CA'];
      city.addEventListener('input', () => {
        sugg.innerHTML = CITIES.filter((c) => c.toLowerCase().startsWith(city.value.toLowerCase())).map((c) => '<li role=option>' + c + '</li>').join('');
      });
    </script></body>`,
};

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
  return { page, s: browser.addSandbox(page, 'personal', 'tsk_browse') };
}
const snap = async (s) => browser.snapshot(s);
const refOf = (lines, re) => lines.find((l) => re.test(l))?.match(/\[([\d:]+)\]/)?.[1];

// ── matching what a field shows against what was typed ──
ok(sameText('2,200,000', '2200000') && sameText('2,200,000.00', '2200000') && !sameText('2,200,000.00', '22000'), 'amounts match however the site formats them');
ok(sameText('(818) 555-0100', '8185550100') && sameText('+1 (818) 555-0100', '8185550100') && sameText('1G1RF6', '1g1rf6'), 'phone masks and upper-casing match');
ok(!sameText('598370598372', '598372') && !sameText('', 'x') && sameText('', ''), 'an appended or empty value does not');

// ── refs stay with their elements ──
{
  const { page, s } = await open('https://shop.example.com/stable');
  let lines = (await snap(s)).elements;
  const beta = refOf(lines, /"Beta"/);
  const gamma = refOf(lines, /"Gamma"/);
  await page.evaluate(() => window.addFirst());
  lines = (await snap(s)).elements;
  ok(refOf(lines, /"Beta"/) === beta && refOf(lines, /"Gamma"/) === gamma, 'an element keeps its ref when something is added before it', lines.join(' | '));
  const fresh = refOf(lines, /"Brand new"/);
  ok(fresh && ![beta, gamma].includes(fresh) && Number(fresh) > Number(gamma), 'a new element gets a number never used before', `${fresh}`);
  await page.evaluate(() => window.dropBeta());
  const t0 = Date.now();
  const r = await run('browser_click', { ref: beta }, s).then(
    (x) => ({ err: x.isError ? text(x) : '' }),
    (e) => ({ err: String(e.message ?? e) }),
  );
  ok(/no longer on the page/.test(r.err) && Date.now() - t0 < 5000, 'a ref whose element is gone fails at once, not after a long wait', `${r.err.slice(0, 120)} (${Date.now() - t0}ms)`);
  const g = await run('browser_click', { ref: gamma }, s);
  ok(!g.isError && (await page.title()) === 'gamma clicked', 'an older ref still clicks the same element');
  // A new page in the same tab starts with new numbers too: an old ref never lands on something else.
  await page.goto('https://shop.example.com/stable');
  lines = (await snap(s)).elements;
  ok(Number(refOf(lines, /"Alpha"/)) > Number(fresh), 'refs on a reloaded page are new numbers', lines.join(' | '));
  await page.close();
}

// ── typing into boxes that reformat, mask or limit ──
{
  const { page, s } = await open('https://shop.example.com/masked');
  const lines = (await snap(s)).elements;
  const amt = refOf(lines, /"Amount"/);
  const ph = refOf(lines, /"Phone"/);
  const mi = refOf(lines, /"Miles"/);
  const vin = refOf(lines, /"VIN"/);
  const lim = refOf(lines, /"Limit"/);
  let r = await run('browser_type', { ref: amt, text: '598372' }, s);
  let v = await page.$eval('#amt', (e) => e.value);
  ok(!r.isError && v.replace(/,/g, '') === '598372', 'a box that rewrites itself on focus is replaced, not appended to', `value=${v} :: ${text(r)}`);
  ok(/Typed into .*Amount/.test(text(r)) && !/but it shows/.test(text(r)), 'the result names the field and has no warning', text(r));
  r = await run('browser_type', { ref: ph, text: '8185550100' }, s);
  v = await page.$eval('#ph', (e) => e.value);
  ok(v === '(818) 555-0100', 'a phone mask that only takes key presses gets the number', `value=${v} :: ${text(r)}`);
  ok(/it shows “\(818\) 555-0100”/.test(text(r)), 'and the result says what the box shows', text(r));
  r = await run('browser_fill_form', { steps: [{ ref: mi, value: '169,333' }, { ref: vin, value: '1g1rf6e48du147324' }, { ref: lim, value: '12345' }] }, s);
  ok((await page.$eval('#mi', (e) => e.value)) === '169333', 'a number box takes "169,333" as 169333', text(r).slice(0, 300));
  ok((await page.$eval('#vin', (e) => e.value)) === '1G1RF6E48DU147324' && !/VIN[^;]*but it shows/.test(text(r)), 'an upper-cased VIN counts as typed');
  ok(/Limit\) = “12345” \(but it shows “123”/.test(text(r)), 'a box that cuts the text says so', text(r).split('\n')[0]);
  r = await run('browser_type', { ref: amt, text: '' }, s);
  v = await page.$eval('#amt', (e) => e.value);
  ok(v === '', 'typing nothing clears a reformatting box', `value=${v}`);
  // Select all, then type, given as one key press call.
  await page.focus('#lim');
  r = await run('browser_press', { key: 'Control+a', text: '9' }, s);
  ok((await page.$eval('#lim', (e) => e.value)) === '9', 'browser_press with Control+A and text selects all first, then types', await page.$eval('#lim', (e) => e.value));
  await page.close();
}

// ── content in a frame: read, labelled, scrolled ──
{
  const { page, s } = await open('https://school.example.com/course');
  const sn = await snap(s);
  ok(/Weekly timesheet/.test(sn.text) && /hours worked each day/.test(sn.text), 'the page text includes what the frame shows', sn.text.slice(0, 200));
  const lines = sn.elements;
  const monHours = refOf(lines, /"Hours · row 1: Mon"/);
  const tueNotes = refOf(lines, /"Notes · row 2: Tue"/);
  ok(!!monHours && !!tueNotes, 'boxes in a table are named by column and row', lines.filter((l) => /input|select/.test(l)).join(' | '));
  ok(!!refOf(lines, /"Amount · row 2: Meals"/), 'boxes that share a name get their row added', lines.filter((l) => /Amount/.test(l)).join(' | '));
  ok(!!refOf(lines, /input\[?\w*\]? "Name:"/) || lines.some((l) => /"Name:"/.test(l)), 'a layout table (no headings) keeps the label beside the box', lines.filter((l) => /Name/.test(l)).join(' | '));
  let r = await run('browser_fill_form', { steps: [{ ref: monHours, value: '7.5' }, { ref: tueNotes, value: 'Left early' }] }, s);
  ok(/Hours · row 1: Mon\) = “7\.5”/.test(text(r)) && /Notes · row 2: Tue\) = “Left early”/.test(text(r)), 'fill_form says which named box got which value', text(r).split('\n')[0]);
  r = await run('browser_extract', {}, s);
  ok(/Weekly timesheet/.test(text(r)) && /Course home/.test(text(r)), 'browser_extract reads the frame as well as the page', text(r).slice(0, 120));
  r = await run('browser_extract', { selector: 'iframe' }, s);
  ok(/Weekly timesheet/.test(text(r)) && !/Course home/.test(text(r)), 'extract with the iframe as selector gives the frame’s text', text(r).slice(0, 120));
  r = await run('browser_extract', { selector: 'p' }, s);
  ok(/hours worked/.test(text(r)), 'a selector is looked for inside frames too', text(r).slice(0, 120));
  r = await run('browser_extract', { selector: 'body' }, s);
  ok(/Weekly timesheet/.test(text(r)) && /Course home/.test(text(r)), 'extract with "body" reads the whole page, frames included', text(r).slice(0, 120));
  r = await run('browser_scroll', { direction: 'down' }, s);
  const fy = await page.frames()[1].evaluate(() => scrollY);
  ok(fy > 100 && /frame \d+ scrolled [1-9]\d*px/.test(text(r)), 'scrolling a page whose content is in a frame scrolls the frame, and says so', `${fy} :: ${text(r).split('\n').slice(0, 3).join(' / ')}`);
  // A frame keeps its number when another frame appears before it.
  await page.evaluate(() => {
    const f = document.createElement('iframe');
    f.src = 'https://shop.example.com/stable';
    document.body.insertBefore(f, document.body.firstChild);
  });
  await page.waitForTimeout(500);
  const again = (await snap(s)).elements;
  ok(refOf(again, /"Hours · row 1: Mon"/) === monHours, 'a frame keeps its number when another frame is added', `${monHours} vs ${refOf(again, /"Hours · row 1: Mon"/)}`);
  await page.close();
}

// ── a page that scrolls an inner pane ──
{
  const { page, s } = await open('https://app.example.com/pane');
  const r = await run('browser_scroll', { direction: 'down' }, s);
  const y = await page.$eval('#pane', (e) => e.scrollTop);
  ok(y > 100 && /content box scrolled [1-9]\d*px of 4000px/.test(text(r)), 'scrolling moves the inner pane and the summary says where it is', `${y} :: ${text(r).split('\n').slice(0, 3).join(' / ')}`);
  await page.close();
}

// ── dropdown picks: links, submit buttons, action menus, text boxes ──
{
  const { page, s } = await open('https://app.example.com/menu');
  const lines = (await snap(s)).elements;
  const link = refOf(lines, /"Go elsewhere"/);
  const submit = refOf(lines, /"Submit"/);
  const more = refOf(lines, /"More actions"/);
  const count = refOf(lines, /"Count"/);
  let e = await gate('browser_select', { ref: link, option: 'd' }, s).then(() => '', (x) => String(x.message));
  ok(/is a link/.test(e), 'browser_select on a link is refused, not clicked', e);
  e = await gate('browser_select', { ref: submit, option: 'd' }, s).then(() => '', (x) => String(x.message));
  ok(/submit button/.test(e), 'browser_select on a submit button is refused', e);
  ok((await gate('browser_select', { ref: more, option: 'Edit name' }, s)) === null, 'opening a plain menu goes ahead in a normal chat');
  ok((await gate('browser_select', { ref: more, option: 'Edit name' }, s, 'ask'))?.kind === 'browser_action', 'and asks in an Ask-first chat');
  let r = await run('browser_select', { ref: more, option: 'Delete account' }, s);
  ok(r.isError && /looks destructive/.test(text(r)) && !(await page.title()).startsWith('did'), 'a destructive menu entry is not clicked from browser_select', text(r));
  ok(await page.$eval('#list', (x) => x.hidden), 'and the menu is closed again');
  r = await run('browser_select', { ref: more, option: 'Archive chat' }, s);
  ok(r.isError && /sends or submits/.test(text(r)) && !(await page.title()).startsWith('did'), 'an action entry ("Archive chat") is not clicked either', text(r));
  r = await run('browser_select', { ref: more, option: 'Edit name' }, s);
  ok(!r.isError && (await page.title()) === 'did Edit name', 'a harmless entry is picked', text(r).split('\n')[0]);
  r = await run('browser_select', { ref: count, option: 'Travel' }, s);
  ok(r.isError && /is a text box, not a list/.test(text(r)), 'browser_select on a plain text box says to type into it', text(r));
  ok((await page.$eval('#cnt', (x) => x.value)) === '12', 'and puts back what the box held', await page.$eval('#cnt', (x) => x.value));
  await page.close();
}

// ── fields that can't take text, pages that flag what was typed, typeahead boxes, covered buttons ──
{
  const { page, s } = await open('https://quote.example.com/form');
  const lines = (await snap(s)).elements;
  const ref = (re) => refOf(lines, re);
  let t0 = Date.now();
  let r = await run('browser_type', { ref: ref(/"Year"/), text: '2014' }, s);
  ok(r.isError && /disabled/.test(text(r)) && Date.now() - t0 < 3000, 'a disabled field fails at once and says why', `${text(r)} (${Date.now() - t0}ms)`);
  r = await run('browser_type', { ref: ref(/"Trim"/), text: 'LT' }, s);
  ok(r.isError && /read-only/.test(text(r)), 'a read-only field says so', text(r));
  r = await run('browser_fill_form', { steps: [{ ref: ref(/"Year"/), value: '2014' }] }, s);
  ok(/Step 1 \(ref \d+\) failed: it is disabled/.test(text(r)), 'fill_form explains the same way', text(r).split('\n')[0]);
  r = await run('browser_type', { ref: ref(/"Email"/), text: 'alex.example.com' }, s);
  ok(/the page flags it: “.*@/.test(text(r)), 'an email the browser rejects is reported with its message', text(r));
  r = await run('browser_type', { ref: ref(/"ZIP code"/), text: '9140' }, s);
  ok(/the page flags it: “Enter a 5-digit ZIP code”/.test(text(r)), 'an error the page shows after leaving the box is reported', text(r));
  r = await run('browser_type', { ref: ref(/"ZIP code"/), text: '91402' }, s);
  ok(!r.isError && !/flags it/.test(text(r)), 'and a good value clears it', text(r));
  r = await run('browser_type', { ref: ref(/"Mileage"/), text: '169333' }, s);
  ok((await page.title()) === 'saved 169333', 'a box that only saves on change gets saved (the field is left after typing)', await page.title());
  r = await run('browser_type', { ref: ref(/"City"/), text: 'Pac' }, s);
  ok(/it suggests: “Pacoima, CA” \| “Pacific Palisades, CA”/.test(text(r)) && !/Pasadena/.test(text(r)), 'a typeahead box reports its suggestions', text(r));
  ok((await page.evaluate(() => document.activeElement?.id)) === 'city', 'and keeps focus so the list stays open');
  ok(!!ref(/"Qty · row 1: Tires"/) && !!ref(/"Qty · row 2: Battery"/), 'a numbered row is named by its item, not its number', lines.filter((l) => /Qty/.test(l)).join(' | '));
  // A button under a cookie banner: the click fails saying what's in the way.
  await page.evaluate(() => { const g = document.getElementById('go'); g.style.position = 'fixed'; g.style.bottom = '100px'; g.style.left = '40px'; });
  t0 = Date.now();
  r = await run('browser_click', { ref: ref(/"Get my offer"/) }, s);
  ok(r.isError && /something is covering it: “We use cookies/.test(text(r)), 'a covered button says what covers it', `${text(r)} (${Date.now() - t0}ms)`);
  ok((await page.title()) !== 'went', 'and was not clicked');
  await page.close();
}

await b.close();
console.log(fails ? `\n${fails} FAILED` : '\nALL PASSED');
process.exit(fails ? 1 : 0);
