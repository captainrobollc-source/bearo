// Per-chat permission modes: the chat store, authorize() in every mode, the stricter click check, and the prompt line.
// Usage: node test/suites/chat-modes.test.mjs <daemon dist dir>   (run with a throwaway DOT_DATA_DIR)
import path from 'node:path';
import os from 'node:os';
import { pathToFileURL } from 'node:url';
import { createRequire } from 'node:module';

const dist = process.argv[2];
const imp = (p) => import(pathToFileURL(path.join(dist, p)).href);
const { chats, MAIN_CHAT } = await imp('store/chats.js');
const { rules } = await imp('store/misc.js');
await imp('tools/machine.js');
await imp('tools/memory.js');
await imp('tools/trackers.js');
await imp('tools/browser.js');
const { getTool, register } = await imp('agent/tools.js');
const { authorize, ASK_FIRST_REASON } = await imp('agent/permissions.js');
const { browser } = await imp('browser/manager.js');

let fails = 0;
const ok = (cond, name, extra = '') => {
  if (!cond) fails++;
  console.log(`${cond ? 'ok  ' : 'FAIL'} ${name}${extra ? ` — ${extra}` : ''}`);
};
const throws = (fn) => {
  try {
    fn();
    return null;
  } catch (e) {
    return e;
  }
};

// ── chat store ──
const c1 = chats.create('Mode test', 'readonly');
ok(c1.mode === 'readonly', 'a new chat keeps the mode it was created with', c1.mode);
ok(chats.create().mode === 'normal', 'a new chat defaults to normal');
ok(chats.mode(MAIN_CHAT) === 'normal' && chats.get(MAIN_CHAT).mode === 'normal', 'the main chat is normal');
ok(chats.mode(null) === 'normal' && chats.mode('chat_nope') === 'normal' && chats.mode('test:tsk_1') === 'normal', 'no chat / unknown chat reads as normal');
ok(throws(() => chats.setMode(MAIN_CHAT, 'auto'))?.status === 400, 'the main chat refuses another mode');
ok(throws(() => chats.setMode(c1.id, 'yolo'))?.status === 400, 'an unknown mode is refused');
ok(throws(() => chats.create('x', 'yolo'))?.status === 400, 'an unknown mode is refused on create');
ok(chats.setMode(c1.id, 'auto').mode === 'auto' && chats.mode(c1.id) === 'auto', 'setMode changes the mode');
ok(chats.setMode('chat_nope', 'ask') === null, 'setMode on a missing chat returns null');
ok(chats.list().find((c) => c.id === c1.id)?.mode === 'auto', 'the chat list carries the mode');
chats.remove(c1.id);
ok(chats.mode(c1.id) === 'normal', 'a deleted chat reads as normal');

// ── authorize() in each mode ──
const ctxFor = (mode) => ({
  task: { id: 'tsk_mode', origin: 'chat', chatId: 'x', profileIds: ['personal'], state: {} },
  profiles: ['personal'],
  profile: 'personal',
  signal: new AbortController().signal,
  activityId: 'act_x',
  chatMode: mode,
  step() {},
  progress() {},
  setBrowserSession() {},
});
const decide = async (tool, args, mode) => (await authorize(getTool(tool), args, ctxFor(mode))).kind;
const newFile = path.join(os.homedir(), 'Desktop', `__bearo_mode_test_${Date.now()}.txt`);

const table = [
  // tool, args, { mode: expected decision }
  ['memory_search', { query: 'x' }, { readonly: 'auto', ask: 'auto', normal: 'auto', auto: 'auto', undefined: 'auto' }],
  ['memory_write', { kind: 'scratchpad', title: 't', body: 'b' }, { readonly: 'refused', ask: 'approval', normal: 'auto', auto: 'auto', undefined: 'auto' }],
  ['watch_remove', { id: 'w1' }, { readonly: 'refused', ask: 'approval', normal: 'auto', auto: 'auto' }],
  ['fs_write', { path: newFile, content: 'hi' }, { readonly: 'refused', ask: 'approval', normal: 'approval', auto: 'mode', undefined: 'approval' }],
  ['fs_delete', { path: newFile }, { readonly: 'refused', ask: 'approval', normal: 'approval', auto: 'approval' }],
  ['shell_run', { command: 'echo hi' }, { readonly: 'refused', ask: 'approval', normal: 'approval', auto: 'approval' }],
];
for (const [tool, args, want] of table) {
  for (const [mode, exp] of Object.entries(want)) {
    const m = mode === 'undefined' ? undefined : mode;
    const got = await decide(tool, args, m);
    ok(got === exp, `${tool} in ${m ?? 'no'} mode → ${exp}`, got !== exp ? `got ${got}` : '');
  }
}
{
  const d = await authorize(getTool('memory_write'), { kind: 'scratchpad', title: 'Remember', body: 'b' }, ctxFor('ask'));
  ok(d.gate?.reason === ASK_FIRST_REASON && d.gate.whitelistable === false && d.gate.payload.title === 'Remember', 'an Ask-first card shows the payload and says why');
  const r = await authorize(getTool('memory_write'), { kind: 'scratchpad', title: 't', body: 'b' }, ctxFor('readonly'));
  ok(/Read-only/.test(r.reason) && r.tier === 1, 'a Read-only refusal explains itself', r.reason.slice(0, 60));
}

// A tool that would read files in its gate must not even reach the gate in Read-only.
let gateRan = false;
register({ name: 'zz_probe', group: 'test', tier: 3, description: 'probe', parameters: { type: 'object', properties: {} }, title: () => 'probe', gate: () => ((gateRan = true), null), run: async () => ({ content: '' }) });
ok((await decide('zz_probe', {}, 'readonly')) === 'refused' && !gateRan, 'Read-only refuses a gated tool before its gate runs');
// A plugin/connector tool that runs on its own is a read: Read-only and Ask first leave it alone.
register({ name: 'plugin_x__lookup', group: 'plugin:x', tier: 1, description: 'lookup', parameters: { type: 'object', properties: {} }, title: () => 'lookup', run: async () => ({ content: '' }) });
ok((await decide('plugin_x__lookup', {}, 'readonly')) === 'auto' && (await decide('plugin_x__lookup', {}, 'ask')) === 'auto', 'a read-only plugin tool runs in every mode');

// Custom Rules: used in normal and auto, ignored in Ask first.
const rule = rules.create({ name: 'Desktop writes', tools: ['fs_write'], conditions: [{ field: 'path', op: 'contains', value: '__bearo_mode_test_' }], enabled: true });
ok((await decide('fs_write', { path: newFile, content: 'hi' }, 'normal')) === 'rule', 'a matching rule pre-approves in normal');
ok((await decide('fs_write', { path: newFile, content: 'hi' }, 'auto')) === 'rule', 'a matching rule still wins in auto (so it is credited)');
ok((await decide('fs_write', { path: newFile, content: 'hi' }, 'ask')) === 'approval', 'Ask first ignores Custom Rules');
ok((await decide('fs_write', { path: newFile, content: 'hi' }, 'readonly')) === 'refused', 'Read-only ignores Custom Rules');
rules.remove ? rules.remove(rule.id) : null;

// ── the click check is stricter in Ask first / Read-only ──
const { chromium } = createRequire(path.join(dist, 'index.js'))('playwright-core');
const b = await chromium.launch({ channel: 'chrome', headless: true });
const context = await b.newContext();
const PAGES = {};
await context.route('**/*', (r) => {
  const html = PAGES[r.request().url().split('#')[0]];
  return html ? r.fulfill({ status: 200, contentType: 'text/html', body: html }) : r.fulfill({ status: 404, body: 'no' });
});
async function click(name, html, find, want, url = 'https://shop.example.com/item/42') {
  PAGES[url] = `<!doctype html><html><body>${html}</body></html>`;
  const page = await context.newPage();
  await page.goto(url);
  const s = browser.addSandbox(page, 'personal', 'tsk_mode');
  const snap = await browser.snapshot(s);
  const ref = snap.elements.find((l) => l.toLowerCase().includes(find.toLowerCase()))?.match(/\[(\d+)\]/)?.[1];
  if (!ref) {
    ok(false, `${name}: no element "${find}"`);
    await page.close();
    return;
  }
  for (const [mode, exp] of Object.entries(want)) {
    const ctx = { ...ctxFor(mode), task: { ...ctxFor(mode).task, browserSessionId: s.id }, sandbox: { open: async () => s } };
    const d = await authorize(getTool('browser_click'), { ref }, ctx);
    ok(d.kind === exp, `${name} in ${mode} → ${exp}`, d.kind !== exp ? `got ${d.kind}` : '');
  }
  await page.close();
}
await click('"Add to cart" button', '<button>Add to cart</button>', 'add to cart', { normal: 'auto', auto: 'auto', ask: 'approval', readonly: 'refused' });
await click('a toggle switch', '<button role="switch" aria-checked="false">Email me deals</button>', 'email me deals', { normal: 'auto', ask: 'approval', readonly: 'refused' });
await click('a link to another page', '<a href="https://shop.example.com/reviews">Reviews</a>', 'reviews', { normal: 'auto', ask: 'auto', readonly: 'auto' });
await click('a "#" link that works like a button', '<a href="#" onclick="return false">Like</a>', 'like', { normal: 'auto', ask: 'approval', readonly: 'refused' });
await click('a "Next" button (navigation)', '<button>Next</button>', 'next', { normal: 'auto', ask: 'auto', readonly: 'auto' });
await click('"Place order" (asks in every mode, never auto)', '<button>Place order</button>', 'place order', { normal: 'approval', auto: 'approval', ask: 'approval', readonly: 'refused' });
await click('"Submit review" (rule-approvable: auto runs it)', '<form method="post"><textarea name="r"></textarea><button type="submit">Submit review</button></form>', 'submit review', { normal: 'approval', auto: 'mode', ask: 'approval', readonly: 'refused' });
// Sign-in pages: picking your account is logging in, so it works in every mode; a consent screen is not.
const chooser = '<h1>Choose an account</h1><div role="link" tabindex="0" data-identifier="me@gmail.com">Jane Doe me@gmail.com</div><div role="link" tabindex="0">Use another account</div>';
await click('the account tile on a sign-in chooser', chooser, 'jane doe', { normal: 'auto', ask: 'auto', readonly: 'auto' }, 'https://accounts.example.com/v3/signin/accountchooser?continue=x');
const consent = '<h1>Sign in to Acme</h1><p>Acme wants to access your Google Account</p><p>This will allow Acme to see your email address and personal info.</p><button>Cancel</button><button>Allow</button>';
await click('"Allow" on a consent screen (Ask first / Read-only)', consent, '"allow"', { ask: 'approval', readonly: 'refused' }, 'https://accounts.example.com/signin/oauth/consent?client_id=x');
await click('"Allow" on a consent screen with a plain URL (found by its text)', consent, '"allow"', { ask: 'approval', readonly: 'refused' }, 'https://accounts.example.com/signin/v2/challenge');
const consent2 = '<h1>Sign in to Acme</h1><p>Acme wants access to your Google Account</p><button>Cancel</button><button>Continue</button>';
await click('"Continue" on a consent screen (Ask first / Read-only)', consent2, '"continue"', { ask: 'approval', readonly: 'refused' }, 'https://accounts.example.com/signin/oauth/consent?client_id=x');
await click('"Cancel" on a consent screen: no ask', consent2, '"cancel"', { ask: 'auto', readonly: 'auto' }, 'https://accounts.example.com/signin/oauth/consent?client_id=x');
const msSignIn = '<h1>Sign in</h1><input type="email" name="loginfmt"><button>Next</button><div role="link" tabindex="0">me@outlook.com Signed in</div>';
await click('Microsoft-style sign-in under /authorize: account tile works', msSignIn, 'me@outlook.com', { ask: 'auto', readonly: 'auto' }, 'https://login.example.com/common/oauth2/v2.0/authorize?client_id=x');
// Today in Normal and Auto chats a consent screen goes through without asking (a known gap, offered as a follow-up).
await click('consent "Continue" in normal/auto (current behaviour: no ask)', consent2, '"continue"', { normal: 'auto', auto: 'auto' }, 'https://accounts.example.com/signin/oauth/consent?client_id=x');
await b.close();

console.log(fails ? `\n${fails} FAILED` : '\nall passed');
process.exit(fails ? 1 : 0);
