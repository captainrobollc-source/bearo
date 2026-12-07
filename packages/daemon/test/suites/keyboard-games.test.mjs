// The keyboard-game fixes: typed key sequences, waiting for animations before reading, the gates on typed
// text, focus moving mid-typing, and readable click errors. Usage: node test/suites/keyboard-games.test.mjs <daemon dist dir>
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { createRequire } from 'node:module';

const dist = process.argv[2];
const imp = (p) => import(pathToFileURL(path.join(dist, p)).href);
const { chromium } = createRequire(path.join(dist, 'index.js'))('playwright-core');
const { browser } = await imp('browser/manager.js');
await imp('tools/browser.js');
const { getTool } = await imp('agent/tools.js');
const { toolError } = await imp('agent/runner.js');

const b = await chromium.launch({ channel: 'chrome', headless: true });
const context = await b.newContext();
const PAGES = {};
await context.route('**/*', (r) => {
  const html = PAGES[r.request().url().split('#')[0]];
  return html ? r.fulfill({ status: 200, contentType: 'text/html', body: html }) : r.fulfill({ status: 404, body: 'no' });
});

const GAME = `<style>.tile{display:inline-block;width:40px;height:40px;border:1px solid #999}
.flip{animation:flip 400ms ease forwards}@keyframes flip{0%{transform:rotateX(0)}50%{transform:rotateX(90deg)}100%{transform:rotateX(0)}}</style>
<h1>Word game</h1><div id="board"></div><div id="kb"></div><p id="msg"></p>
<script>
const ANSWER='crest'; let cur='', row=0;
const board=document.getElementById('board'), kb=document.getElementById('kb');
for(let r=0;r<6;r++){const d=document.createElement('div');d.setAttribute('role','group');d.setAttribute('aria-label','Row '+(r+1));
  for(let i=0;i<5;i++){const t=document.createElement('div');t.className='tile';t.setAttribute('role','img');t.setAttribute('aria-label',(i+1)+' letter, empty');d.appendChild(t);}board.appendChild(d);}
for(const ch of 'qwertyuiopasdfghjklzxcvbnm'){const b=document.createElement('button');b.textContent=ch;b.setAttribute('aria-label','add '+ch);b.dataset.key=ch;b.onclick=()=>add(ch);kb.appendChild(b);}
document.addEventListener('keydown',e=>{if(e.key==='Enter')submit();else if(/^[a-z]$/i.test(e.key))add(e.key.toLowerCase());});
function add(ch){if(cur.length<5){cur+=ch;const t=board.children[row].children[cur.length-1];t.textContent=ch.toUpperCase();}}
function submit(){if(cur.length<5)return;const tiles=[...board.children[row].children],g=cur;
  const res=[...g].map((c,i)=>ANSWER[i]===c?'correct':ANSWER.includes(c)?'present':'absent');
  tiles.forEach((t,i)=>{t.style.animationDelay=(i*300)+'ms';t.classList.add('flip');});
  // Like the real game: results only show once the last tile has flipped (about 1.6s).
  tiles[4].addEventListener('animationend',()=>{tiles.forEach((t,i)=>t.setAttribute('aria-label',(i+1)+' letter, '+g[i].toUpperCase()+', '+res[i]));
    [...g].forEach((c,i)=>kb.querySelector('[data-key='+c+']').setAttribute('aria-label',c+' '+res[i]));
    if(g===ANSWER)document.getElementById('msg').textContent='Splendid';},{once:true});
  row++;cur='';}
</script>`;

let fails = 0;
const report = (ok, name, extra = '') => { if (!ok) fails++; console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${extra ? ` — ${extra}` : ''}`); };

async function open(url, html) {
  PAGES[url] = `<!doctype html><html><body>${html}</body></html>`;
  const page = await context.newPage();
  await page.goto(url);
  const s = browser.addSandbox(page, 'personal', 'tsk_wordle');
  const ctx = {
    task: { id: 'tsk_wordle', browserSessionId: s.id, origin: 'chat' },
    profiles: ['personal'], profile: 'personal', signal: new AbortController().signal,
    sandbox: { open: async () => s }, step() {}, progress() {}, setBrowserSession() {},
  };
  return { page, s, ctx };
}
const press = getTool('browser_press');

// 1. Before the fix: reading 400ms after Enter misses the result (proves the page is a fair test).
{
  const { page, s } = await open('https://game.example.com/old', GAME);
  await page.keyboard.type('crane'); await page.keyboard.press('Enter'); await new Promise((r) => setTimeout(r, 400));
  const snap = await browser.snapshot(s);
  report(snap.elements.some((l) => l.includes('"add c"')), 'old 400ms wait still shows "add c" (results not in yet)');
  await page.close();
}
// 2. One call types the guess, presses Enter, waits for the flip and returns the result.
{
  const { page, ctx } = await open('https://game.example.com/play', GAME);
  const gate = await press.gate({ text: 'crane', key: 'Enter' }, ctx);
  report(!gate, 'text "crane" + Enter on the page: no ask', gate?.reason);
  const t0 = Date.now();
  const r = await press.run({ text: 'crane', key: 'Enter' }, ctx);
  const ms = Date.now() - t0;
  const c = String(r.content);
  report(c.includes('"c correct"') && c.includes('"e present"') && c.includes('"a absent"'), 'result read after the tiles flipped', `${ms}ms`);
  report(c.includes('1 letter, C, correct'), 'board tiles readable in the page text');
  const r2 = await press.run({ text: 'crest', key: 'Enter' }, ctx);
  report(String(r2.content).includes('Splendid'), 'second guess solves it in one call');
  report(press.title({ text: 'crane', key: 'Enter' }) === 'Typed “crane” + Enter', 'step title', press.title({ text: 'crane', key: 'Enter' }));
  await page.close();
}
// 3. Gates on typed text.
{
  const { page, ctx } = await open('https://shop.example.com/pay', '<p>Pay</p>');
  const g = await press.gate({ text: '4111 1111 1111 1111' }, ctx);
  report(!!g && !g.whitelistable, 'typing a card number asks (not whitelistable)', g?.reason);
  await page.close();
}
{
  const { page, s, ctx } = await open('https://login.example.com/', '<form method="post"><input type="password" aria-label="Password"></form>');
  await page.focus('input');
  let err = '';
  try { await press.gate({ text: 'abc' }, ctx); } catch (e) { err = e.message; }
  report(/password field/.test(err), 'typing into a password field is refused', err);
  await page.close();
}
{
  const { page, ctx } = await open('https://chat.example.com/', '<button>Send</button>');
  await page.focus('button');
  const g = await press.gate({ text: 'hi there' }, ctx);
  report(!!g && /Typing a space/.test(g.reason), 'text with a space while "Send" has focus asks', g?.reason);
  const g2 = await press.gate({ text: 'hithere' }, ctx);
  report(!g2, 'text without a space on a button: no ask');
  await page.close();
}
{
  const { page, ctx } = await open('https://chat.example.com/x', '<textarea aria-label="Write a message"></textarea>');
  await page.focus('textarea');
  report(!(await press.gate({ text: 'hello there' }, ctx)), 'typing words into a text box: no ask');
  report(!!(await press.gate({ text: 'hello', key: 'Enter' }, ctx)), 'text + Enter in a chat box asks');
  let err = '';
  try { await press.gate({ text: 'a\nb' }, ctx); } catch (e) { err = e.message; }
  report(/pass that as key/.test(err), 'newline in text refused', err);
  await page.close();
}
// 3b. Enter or Space on a focused button follows the click rules.
{
  const { page, ctx } = await open('https://game.example.com/closed', GAME + '<div><button id="x">Close</button></div>');
  await page.focus('#x');
  const g = await press.gate({ text: 'crane', key: 'Enter' }, ctx);
  report(!g, 'guess + Enter while "Close" has focus: no ask (like clicking Close)', g?.reason);
  await page.close();
}
{
  const { page, ctx } = await open('https://shop.example.com/cart2', '<button>Place order</button>');
  await page.focus('button');
  const g = await press.gate({ key: 'Enter' }, ctx);
  report(!!g && g.whitelistable === false, 'Enter on "Place order" asks, and no rule can pre-approve it', g?.reason);
  await page.close();
}
{
  const { page, ctx } = await open('https://chat.example.com/send', `<button id="a">Send</button><button id="b">Delete all</button>
    <script>window.hits=[];document.querySelectorAll('button').forEach(b=>b.onclick=()=>hits.push(b.id));</script>`);
  await page.focus('#a');
  const g = await press.gate({ key: 'Enter' }, ctx);
  report(!!g, 'Enter on "Send" asks');
  await page.focus('#b'); // the page moved focus while the card waited
  const r = await press.run(g.args, ctx);
  const hits = await page.evaluate(() => window.hits);
  report(r.isError && hits.length === 0, 'approved Enter whose focus moved is not pressed', String(r.content));
  await page.focus('#a');
  const r2 = await press.run(g.args, ctx);
  const hits2 = await page.evaluate(() => window.hits);
  report(!r2.isError && hits2.join() === 'a', 'approved Enter on the same button goes through', hits2.join());
  await page.close();
}
// 4. Typing moves focus to a message box: the Ctrl+Enter that was checked against the page isn't sent.
{
  const { page, ctx } = await open('https://mail.example.com/', `<div id="c" contenteditable="true" aria-label="Message body"></div>
    <script>window.sent=0;document.addEventListener('keydown',e=>{if(e.key==='c'&&document.activeElement===document.body){e.preventDefault();document.getElementById('c').focus();}
    if(e.key==='Enter'&&e.ctrlKey)window.sent++;});</script>`);
  const g = await press.gate({ text: 'c', key: 'Control+Enter' }, ctx);
  report(!g, 'gate sees only the page (no ask)');
  const r = await press.run({ text: 'c', key: 'Control+Enter' }, ctx);
  const sent = await page.evaluate(() => window.sent);
  report(sent === 0 && /didn't press Control\+Enter/.test(String(r.content)), 'focus moved: Ctrl+Enter not pressed', String(r.content).split('\n')[0]);
  await page.close();
}
// 5. Plain keys behave as before.
{
  const { page, ctx } = await open('https://game.example.com/keys', GAME);
  report(!(await press.gate({ key: 'Escape' }, ctx)), 'Escape: no ask');
  const r = await press.run({ key: 'Escape' }, ctx);
  report(r.content === 'Pressed.', 'Escape returns "Pressed."');
  let err = '';
  try { await press.gate({}, ctx); } catch (e) { err = e.message; }
  report(/text to type, a key/.test(err), 'neither text nor key refused');
  await page.close();
}
// 6. A click under a popup: a short, readable error.
{
  const { page, s, ctx } = await open('https://game.example.com/modal', '<div inert><button>add d</button></div><div role="dialog"><button>Close</button></div>');
  const snap = await browser.snapshot(s);
  const ref = snap.elements.find((l) => l.includes('add d'))?.match(/\[(\d+)\]/)?.[1];
  let msg = '';
  try { const r = await getTool('browser_click').run({ ref }, ctx); if (r.isError) msg = String(r.content); } catch (e) { msg = toolError(e); }
  report(/covering it/.test(msg) && !/\u001b|Call log/.test(msg), 'inert click error is readable', JSON.stringify(msg));
  await page.close();
}
// 7. A page that never stops animating doesn't hang the wait.
{
  const { page, s } = await open('https://game.example.com/busy', `<div id="x"></div><script>setInterval(()=>document.getElementById('x').textContent=Date.now(),100)</script>`);
  const t0 = Date.now(); await browser.quiet(s, 400, 2500); const ms = Date.now() - t0;
  report(ms >= 2400 && ms < 3600, 'constantly changing page: wait capped', `${ms}ms`);
  const { page: p2, s: s2 } = await open('https://game.example.com/still', '<p>still</p>');
  const t1 = Date.now(); await browser.quiet(s2, 400, 2500); const ms2 = Date.now() - t1;
  report(ms2 < 900, 'still page: short wait', `${ms2}ms`);
  await page.close(); await p2.close();
}
await b.close();
console.log(fails ? `${fails} FAILED` : 'all passed');
process.exit(fails ? 1 : 0);
