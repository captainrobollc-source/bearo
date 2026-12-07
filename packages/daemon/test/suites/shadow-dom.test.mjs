// Pages built from web components (shadow DOM): their buttons, fields and text are read, labelled, typed into,
// ticked, clicked and gated like any others; focus inside one is seen; pages without any read as before.
// Usage: node test/suites/shadow-dom.test.mjs <daemon dist dir>   (run with a throwaway DOT_DATA_DIR)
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
  task: { id: 'tsk_shadow', origin: 'chat', chatId: 'x', profileIds: ['personal'], state: {}, browserSessionId: s?.id },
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

const PAGES = {
  'https://shop.example.com/wc': `<!doctype html><body style="font:16px sans-serif">
    <h1>Checkout</h1>
    <x-signup><span slot=promo>Promo: 20% off today</span></x-signup>
    <x-cart></x-cart>
    <p>Footer text in the page itself</p>
    <script>
      customElements.define('x-terms', class extends HTMLElement {
        connectedCallback() {
          const r = this.attachShadow({ mode: 'open' });
          r.innerHTML = '<style>.t{color:red} label{display:block}</style><label><input type=checkbox id=agree> Send me product updates</label><p class=t>Read them first.</p>';
        }
      });
      customElements.define('x-signup', class extends HTMLElement {
        connectedCallback() {
          const r = this.attachShadow({ mode: 'open' });
          r.innerHTML = '<style>:host{display:block;border:1px solid #ccc;padding:8px} h2{margin:0}</style>' +
            '<h2>Create your account</h2><div><slot name=promo></slot></div>' +
            '<label for=em>Email</label> <input id=em type=email>' +
            '<div><span id=nk>Nickname</span> <input aria-labelledby=nk id=nick></div>' +
            '<x-terms></x-terms>' +
            '<button id=go>Sign up</button>';
          r.getElementById('go').onclick = () => (document.title = 'signed up ' + r.getElementById('em').value);
        }
      });
      customElements.define('x-cart', class extends HTMLElement {
        connectedCallback() {
          const r = this.attachShadow({ mode: 'open' });
          r.innerHTML = '<div>Total: $49.00</div><button id=pay>Place order</button><button id=off disabled>Apply coupon</button>';
          r.getElementById('pay').onclick = () => (document.title = 'paid');
        }
      });
    </script></body>`,
  'https://shop.example.com/plain': `<!doctype html><body><h1>Plain page</h1><p>Some words.</p><table><tr><td>A</td><td>B</td></tr></table><button>Go</button><style>p{color:red}</style></body>`,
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
  return { page, s: browser.addSandbox(page, 'personal', 'tsk_shadow') };
}
const refOf = (lines, re) => lines.find((l) => re.test(l))?.match(/\[([\d:]+)\]/)?.[1];

{
  const { page, s } = await open('https://shop.example.com/wc');
  const snap = await browser.snapshot(s);
  const lines = snap.elements;
  const email = refOf(lines, /input\[email\] "Email"/);
  const nick = refOf(lines, /input "Nickname"/);
  const agree = refOf(lines, /checkbox.*Send me product updates/);
  const go = refOf(lines, /button "Sign up"/);
  const pay = refOf(lines, /button "Place order"/);
  ok(email && nick && agree && go && pay, 'buttons and fields inside web components are listed, with their labels', lines.join(' | '));
  ok(lines.some((l) => /"Apply coupon".*\(disabled\)/.test(l)), 'a disabled one says so');
  const order = ['Sign up', 'Place order'].map((w) => lines.findIndex((l) => l.includes(`"${w}"`)));
  ok(order[0] < order[1], 'in page order');
  const t = snap.text;
  ok(/Checkout/.test(t) && /Create your account/.test(t) && /Promo: 20% off today/.test(t) && /Read them first\./.test(t) && /Total: \$49\.00/.test(t) && /Footer text in the page itself/.test(t), 'the text includes what the components show, slotted text and the page around them', t.replace(/\n/g, ' / '));
  ok(!/color:red|:host|display:block/.test(t), 'but not their style sheets');
  ok(t.indexOf('Checkout') < t.indexOf('Create your account') && t.indexOf('Create your account') < t.indexOf('Total: $49') && t.indexOf('Total: $49') < t.indexOf('Footer text'), 'in reading order');

  let r = await run('browser_type', { ref: email, text: 'alex@example.com' }, s);
  ok(!r.isError && (await page.evaluate(() => document.querySelector('x-signup').shadowRoot.getElementById('em').value)) === 'alex@example.com', 'typing into a field inside a component works', text(r).split('\n')[0]);
  r = await run('browser_fill_form', { steps: [{ ref: nick, value: 'Al' }, { ref: agree, value: 'true' }] }, s);
  const ticked = await page.evaluate(() => document.querySelector('x-signup').shadowRoot.querySelector('x-terms').shadowRoot.getElementById('agree').checked);
  ok(!/Stopped|failed/.test(text(r)) && ticked, 'a form batch fills a field and ticks a box in a nested component', text(r).split('\n')[0]);

  await page.evaluate(() => {
    const r = document.querySelector('x-signup').shadowRoot.querySelector('x-terms').shadowRoot;
    r.querySelector('label').insertAdjacentHTML('afterend', '<label><input type=checkbox id=tos> I agree to the Terms of Service</label>');
  });
  const tosLines = (await browser.snapshot(s)).elements;
  const tos = refOf(tosLines, /checkbox.*I agree to the Terms/);
  const gt = await gate('browser_click', { ref: tos, intent: 'agree' }, s);
  ok(tos && gt, 'agreeing to terms inside a nested component still needs approval', gt?.title);
  // Focus inside a component is the field itself, not the component.
  await page.evaluate(() => document.querySelector('x-signup').shadowRoot.getElementById('em').focus());
  const f = await browser.focusInfo(s);
  ok(f.kind === 'text', 'focus inside a component is seen as the field', JSON.stringify(f));
  const fr = await browser.focusRef(s);
  ok(fr === email, 'and its ref is the field’s own', `${fr} vs ${email}`);

  // Clicks: a gated button inside a component is still gated, and a click on one isn't reported as covered.
  const g = await gate('browser_click', { ref: pay, intent: 'purchase' }, s);
  ok(g && /Place order/.test(JSON.stringify(g)), 'a purchase button inside a component still needs approval', g?.title);
  r = await run('browser_click', { ref: pay, intent: 'purchase' }, s);
  ok(!r.isError && !/Careful/.test(text(r)) && (await page.title()) === 'paid', 'clicking a button inside a component works and says nothing extra', text(r).split('\n')[0]);
  const off = refOf(lines, /"Apply coupon"/);
  const t0 = Date.now();
  r = await run('browser_click', { ref: off, intent: 'select' }, s);
  ok(r.isError && /disabled/.test(text(r)) && !/covering/.test(text(r)), 'a disabled button inside a component says it is disabled, not covered', `${text(r)} (${Date.now() - t0}ms)`);

  r = await run('browser_extract', {}, s);
  ok(/Create your account/.test(text(r)) && /Total: \$49\.00/.test(text(r)), 'reading the page includes the components', text(r).replace(/\n/g, ' / ').slice(0, 200));
  r = await run('browser_extract', { selector: 'x-cart' }, s);
  ok(/Total: \$49\.00/.test(text(r)) && !/Create your account/.test(text(r)), 'reading one component gives its own text', text(r).replace(/\n/g, ' / '));
  ok(/Create your account/.test(await browser.visibleText(s)), 'the page text used to judge buttons includes components too');

  // The ref numbers stay put across snapshots, inside components as elsewhere.
  const again = (await browser.snapshot(s)).elements;
  ok(refOf(again, /button "Sign up"/) === go && refOf(again, /button "Place order"/) === pay, 'refs inside components keep their numbers', `${refOf(again, /"Sign up"/)} ${refOf(again, /"Place order"/)}`);
  await page.close();
}
{
  // A page without components reads exactly as before.
  const { page, s } = await open('https://shop.example.com/plain');
  const snap = await browser.snapshot(s);
  const inner = await page.evaluate(() => document.body.innerText.replace(/\n{3,}/g, '\n\n').slice(0, 6000));
  ok(snap.text === inner, 'a page without web components gives the same text as before', JSON.stringify(snap.text));
  ok((await browser.extractText(s)) === (await page.evaluate(() => document.body.innerText)), 'and reading it gives innerText unchanged');
  await page.close();
}

await b.close();
console.log(fails ? `\n${fails} FAILED` : '\nALL PASSED');
process.exit(fails ? 1 : 0);
