// Clicks that don't reach their element: a page that moves as it is clicked (a video player loading over a button)
// takes the click, and the result says so instead of reading as if the button had been pressed. Also checks that
// ordinary clicks (plain buttons, links that load a page, labels, shadow DOM, menus that act on press) say nothing.
// Usage: node test/suites/clicks.test.mjs <daemon dist dir>   (run with a throwaway DOT_DATA_DIR)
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
  task: { id: 'tsk_click', origin: 'chat', chatId: 'x', profileIds: ['personal'], state: {}, browserSessionId: s?.id },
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
const text = (r) => (typeof r.content === 'string' ? r.content : JSON.stringify(r.content));

const PAGES = {
  'https://school.example.com/quiz': `<!doctype html><body style="font:16px sans-serif">
    <h1>Lecture</h1><div id=slot style="height:40px"></div>
    <button id=take onclick="document.title='taken'">Take the Quiz</button>
    <button id=plain onclick="document.title='plain'">Plain</button>
    <a id=next href="https://school.example.com/next">Next page</a>
    <label><input type=checkbox id=agree> <span>Email me updates</span></label>
    <div id=host></div>
    <div id=menu><div role=option id=opt>Large</div></div>
    <script>
      // The first time the pointer reaches the button, a video player finishes loading right on top of it.
      const take = document.getElementById('take');
      take.addEventListener('pointermove', () => {
        if (document.getElementById('player')) return;
        const r = take.getBoundingClientRect();
        const f = document.createElement('iframe');
        f.id = 'player';
        f.src = 'https://media.example.com/player';
        f.style.cssText = 'position:absolute;border:0;left:' + (r.left + scrollX - 20) + 'px;top:' + (r.top + scrollY - 20) + 'px;width:' + (r.width + 40) + 'px;height:' + (r.height + 40) + 'px';
        document.body.appendChild(f);
        window.playerUp = true;
      });
      const host = document.getElementById('host').attachShadow({ mode: 'open' });
      host.innerHTML = '<button id=sh>Shadow button</button>';
      host.getElementById('sh').onclick = () => (document.title = 'shadow');
      // A menu option that acts on press and is gone before the click.
      document.getElementById('opt').addEventListener('mousedown', (e) => { document.title = 'picked Large'; e.target.remove(); });
    </script></body>`,
  'https://media.example.com/player': `<!doctype html><body style="margin:0;background:#000;color:#fff" onclick="document.body.textContent='Playing'">Media player</body>`,
  'https://school.example.com/next': `<!doctype html><title>Next</title><body>Next page</body>`,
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
  return { page, s: browser.addSandbox(page, 'personal', 'tsk_click') };
}
const refOf = (lines, re) => lines.find((l) => re.test(l))?.match(/\[([\d:]+)\]/)?.[1];

{
  const { page, s } = await open('https://school.example.com/quiz');
  const lines = (await browser.snapshot(s)).elements;
  if (process.env.SHOW) console.log(lines.join(' / '));
  const take = refOf(lines, /"Take the Quiz"/);
  let r = await run('browser_click', { ref: take, intent: 'navigate' }, s);
  const t = text(r);
  ok(await page.evaluate(() => !!window.playerUp), 'the player loaded over the button as it was clicked');
  ok((await page.title()) !== 'taken', 'so the button was not pressed', await page.title());
  ok(/^Careful: the click may not have reached/.test(t) && /embedded frame/.test(t), 'and the result says the click may have missed', t.split('\n')[0]);
  ok(!r.isError && r.summary === 'The click may have missed', 'the page is still returned with it', r.summary);

  // The player overhangs the buttons around it; take it away for the clicks that follow.
  await page.evaluate(() => document.getElementById('player').remove());
  r = await run('browser_click', { ref: refOf(lines, /"Plain"/), intent: 'select' }, s);
  ok(!/Careful/.test(text(r)) && (await page.title()) === 'plain', 'a plain button click says nothing extra', text(r).split('\n')[0]);

  // The snapshot doesn't list shadow DOM yet; give the button a ref by hand (Playwright's CSS reaches into it).
  await page.evaluate(() => document.getElementById('host').shadowRoot.getElementById('sh').setAttribute('data-dot-ref', '77'));
  r = await run('browser_click', { ref: '77', intent: 'select' }, s);
  ok(!/Careful/.test(text(r)) && (await page.title()) === 'shadow', 'a button inside shadow DOM is reached', text(r).split('\n')[0]);

  r = await run('browser_click', { ref: refOf(lines, /"Large"/), intent: 'select' }, s);
  ok(!/Careful/.test(text(r)) && (await page.title()) === 'picked Large', 'an option that acts on press and vanishes is reached', text(r).split('\n')[0]);

  const box = refOf(lines, /checkbox.*Email me updates|Email me updates.*checkbox/);
  r = await run('browser_fill_form', { steps: [{ ref: box, click: true }] }, s);
  ok(!/Stopped/.test(text(r)) && (await page.evaluate(() => document.getElementById('agree').checked)), 'a checkbox clicked in a form batch is reached', text(r).split('\n')[0]);

  r = await run('browser_click', { ref: refOf(lines, /"Next page"/), intent: 'navigate' }, s);
  ok(!/Careful/.test(text(r)) && (await page.title()) === 'Next', 'a link that loads a page says nothing extra', text(r).split('\n')[0]);
  await page.close();
}
{
  // The same miss inside a form batch stops the batch there.
  const { page, s } = await open('https://school.example.com/quiz');
  const lines = (await browser.snapshot(s)).elements;
  const r = await run('browser_fill_form', { steps: [{ ref: refOf(lines, /"Plain"/), click: true }, { ref: refOf(lines, /"Take the Quiz"/), click: true }, { ref: refOf(lines, /"Large"/), click: true }] }, s);
  const t = text(r);
  ok(/^Done: clicked \d+[^\n]*\nStopped at step 2 \(ref \d+\): the click may not have reached .*The steps after it weren't done\.$/m.test(t), 'a form batch stops at the click that missed', t.split('\n').slice(0, 2).join(' / '));
  ok((await page.title()) === 'plain', 'and does not go on to the next step', await page.title());
  await page.close();
}

await b.close();
console.log(fails ? `\n${fails} FAILED` : '\nALL PASSED');
process.exit(fails ? 1 : 0);
