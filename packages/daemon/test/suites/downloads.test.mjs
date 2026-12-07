// Downloads in the browser are kept (Bearo Drafts\Downloads + the library) and reported; a click that names a file waits
// for a slow export; an address that is a file downloads it instead of failing; hidden frames give no script source;
// code_run keeps files handed in earlier in the task.
// Usage: node test/suites/downloads.test.mjs <daemon dist dir>   (run with a throwaway DOT_DATA_DIR and DOT_DRAFTS_DIR)
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { createRequire } from 'node:module';

const dist = process.argv[2];
const imp = (p) => import(pathToFileURL(path.join(dist, p)).href);
await imp('tools/browser.js');
await imp('tools/code.js');
const { getTool } = await imp('agent/tools.js');
const { browser } = await imp('browser/manager.js');

let fails = 0;
const ok = (cond, name, extra = '') => {
  if (!cond) fails++;
  console.log(`${cond ? 'ok  ' : 'FAIL'} ${name}${extra ? ` — ${extra}` : ''}`);
};
const state = {};
const ctxFor = (s) => ({
  task: { id: 'tsk_dl', origin: 'chat', chatId: 'x', profileIds: ['personal'], state, browserSessionId: s?.id },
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
const text = (r) => (typeof r.content === 'string' ? r.content : r.content.filter((p) => p.type === 'text').map((p) => p.text).join('\n'));

const CSV = 'item,amount\nrent,1200\nfood,42.5\nfun,30\n';
const PAGES = {
  'https://files.example.com/': `<!doctype html><body>
    <h1>Reports</h1>
    <a id=rep download="report.csv">Get the report</a>
    <button id=slow>Comma-separated values (.csv)</button>
    <button id=menu>Download</button>
    <iframe style="display:none" srcdoc="<body><script>var trackingJunk = 'this is script source that should never be shown to anyone';</script><p>hidden helper words</p></body>"></iframe>
    <div id=note style="display:none">Hidden note text<script>var junk2 = 1;</script></div>
    <script>
      // Made in the page, like a web app's export (Chrome fetches a plain download link itself, past the test's routes).
      document.getElementById('rep').href = URL.createObjectURL(new Blob([${JSON.stringify(CSV)}], { type: 'text/csv' }));
      // An export that takes a couple of seconds to be ready, like a spreadsheet app's "Download as".
      document.getElementById('slow').onclick = () => setTimeout(() => { location.href = '/export.csv'; }, 2000);
      document.getElementById('menu').onclick = () => document.body.insertAdjacentHTML('beforeend', '<div role=menu><div role=menuitem>PDF</div></div>');
    </script></body>`,
};

const { chromium } = createRequire(path.join(dist, 'index.js'))('playwright-core');
const b = await chromium.launch({ channel: 'chrome', headless: true });
const context = await b.newContext({ viewport: { width: 1280, height: 820 }, acceptDownloads: true });
await context.route('**/*', (r) => {
  const u = r.request().url();
  if (/\/(report|export|budget)\.csv$/.test(u)) return r.fulfill({ status: 200, contentType: 'text/csv', headers: { 'Content-Disposition': `attachment; filename="${u.split('/').pop()}"` }, body: CSV });
  const body = PAGES[u];
  return body ? r.fulfill({ status: 200, contentType: 'text/html', body }) : r.fulfill({ status: 404, body: 'no' });
});
async function open(url, keep = true) {
  const page = await context.newPage();
  await page.goto(url);
  await page.waitForTimeout(300);
  const s = browser.addSandbox(page, 'personal', 'tsk_dl');
  // A test tab's downloads aren't kept; this one stands in for a real tab.
  if (keep) s.sandbox = false;
  return { page, s };
}
const refOf = (lines, re) => lines.find((l) => re.test(l))?.match(/\[([\d:]+)\]/)?.[1];
const savedPath = (t) => t.match(/Saved as (.+?) \(document (doc_[\w-]+)\)/);

let docId = null;
{
  const { page, s } = await open('https://files.example.com/');
  const lines = (await browser.snapshot(s)).elements;
  const link = refOf(lines, /"Get the report"/);
  const slow = refOf(lines, /\(\.csv\)/);
  const menu = refOf(lines, /button "Download"/);

  let r = await run('browser_click', { ref: link, intent: 'navigate' }, s);
  let m = savedPath(text(r));
  ok(!r.isError && /Downloaded “report\.csv”/.test(text(r)) && m && fs.existsSync(m[1]), 'a download link’s file is kept and the result says where', text(r).split('\n')[0]);
  ok(m && path.dirname(m[1]) === path.join(process.env.DOT_DRAFTS_DIR, 'Downloads') && fs.readFileSync(m[1], 'utf8') === CSV, 'in Bearo Drafts\\Downloads, byte for byte', m?.[1]);
  docId = m?.[2];
  const { docs } = await imp('store/misc.js');
  const d = docId && docs.get(docId);
  ok(d && d.profileId === 'personal' && /rent/.test(JSON.stringify(d)), 'and it is in the tab profile’s library with its text', d ? `${d.name} ${d.profileId}` : 'no doc');

  r = await run('browser_snapshot', {}, s);
  ok(!/Downloaded/.test(text(r)), 'it is reported once, not again on the next look');

  const t0 = Date.now();
  r = await run('browser_click', { ref: slow, intent: 'select' }, s);
  m = savedPath(text(r));
  ok(/Downloaded “export\.csv”/.test(text(r)) && m && fs.existsSync(m[1]), 'a click that names a file waits for a slow export and reports it', `${Date.now() - t0}ms: ${text(r).split('\n')[0]}`);

  const t1 = Date.now();
  r = await run('browser_click', { ref: menu, intent: 'expand' }, s);
  ok(!r.isError && Date.now() - t1 < 4000 && !/Downloaded/.test(text(r)), 'a bare "Download" that opens a menu doesn’t wait', `${Date.now() - t1}ms`);

  r = await run('browser_open', { url: 'https://files.example.com/budget.csv' }, s);
  ok(!r.isError && /Downloaded “budget\.csv”/.test(text(r)) && /URL: https:\/\/files\.example\.com\/\n/.test(text(r)), 'an address that is a file is downloaded, and the tab stays on its page', text(r).split('\n').slice(0, 3).join(' / '));

  // Hidden frames and boxes: their words maybe, their scripts never.
  const snap = await browser.snapshot(s);
  ok(!/trackingJunk|script source|junk2/.test(snap.text), 'a hidden frame’s script source isn’t in the page text', snap.text.slice(0, 200).replace(/\n/g, ' / '));
  r = await run('browser_extract', {}, s);
  ok(!/trackingJunk|script source|junk2/.test(text(r)), 'nor in a full read of the page');
  r = await run('browser_extract', { selector: '#note' }, s);
  ok(/Hidden note text/.test(text(r)) && !/junk2/.test(text(r)), 'a hidden box asked for by name gives its words without its script', JSON.stringify(text(r)));
  r = await run('browser_extract', { selector: 'h1' }, s);
  ok(/Reports/.test(text(r)), 'a shown element reads as before');
  await page.close();
}
{
  const { page, s } = await open('https://files.example.com/', false);
  const link = refOf((await browser.snapshot(s)).elements, /"Get the report"/);
  const r = await run('browser_click', { ref: link, intent: 'navigate' }, s);
  ok(/test tab, so it wasn't kept/.test(text(r)) && !/Saved as/.test(text(r)), 'a test tab’s download is reported but not kept', text(r).split('\n')[0]);
  await page.close();
}
await b.close();

// code_run: a file handed in once is in in/ for the task's later runs.
{
  let r = await run('code_run', { files: [docId], code: `import pandas as pd\nprint(pd.read_csv('in/report.csv').amount.sum())` });
  ok(!r.isError && /1272\.5/.test(text(r)), 'code_run reads the downloaded file by its document id', text(r).split('\n').slice(0, 3).join(' / '));
  r = await run('code_run', { code: `import pandas as pd\nprint(len(pd.read_csv('in/report.csv')))` });
  ok(!r.isError && /\b3\b/.test(text(r)) && /from earlier runs: report\.csv/.test(text(r)), 'a later run without files still finds it, and says so', text(r).split('\n').slice(0, 3).join(' / '));
  r = await run('code_run', { code: `open('in/missing.xlsx').read()` });
  ok(r.isError && /in\/ has: report\.csv/.test(text(r)), 'a file that isn’t there: the error says what in/ has', text(r).split('\n').slice(-1)[0]);
  ok(JSON.stringify(state.codeFiles) === JSON.stringify([docId]), 'the task remembers it once', JSON.stringify(state.codeFiles));
}

console.log(fails ? `\n${fails} FAILED` : '\nALL PASSED');
process.exit(fails ? 1 : 0);
