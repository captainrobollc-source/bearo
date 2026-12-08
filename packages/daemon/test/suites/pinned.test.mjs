// Approval cards: the account and calendar a card shows are the ones used when it runs. And Clara's Drive folder,
// made before the rename, gets the new name. Google is an in-memory mock; no network.
import path from 'node:path';
import { pathToFileURL } from 'node:url';
const dist = process.argv[2];
const imp = (p) => import(pathToFileURL(path.join(dist, p)).href);
const EMAIL = 'clara-pinned@example.invalid';
const { keychainSet, keychainDelete } = await imp('core/vault.js');
const { kvSet } = await imp('core/db.js');
const { makeCalendarAccount } = await imp('connectors/calendar.js');
const { makeMailAccount } = await imp('connectors/mail.js');
const { DriveAccount } = await imp('connectors/drive.js');
const { connectors } = await imp('connectors/registry.js');
const { ownBlock } = await imp('tools/accounts.js');
const { getTool } = await imp('agent/tools.js');

let fails = 0;
const report = (ok, name, extra = '') => {
  if (!ok) fails++;
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${extra ? ` — ${extra}` : ''}`);
};
const scope = 'openid email https://www.googleapis.com/auth/calendar https://www.googleapis.com/auth/gmail.modify https://www.googleapis.com/auth/drive.file';
await keychainSet(`dot-clone/google-oauth:${EMAIL}`, JSON.stringify({ access_token: 'fake', refresh_token: 'fake', expires_at: Date.now() + 3600_000, scope, email: EMAIL }));

const posts = [];
const patches = [];
const folder = { id: 'old1', name: 'Bearo drafts', capabilities: { canAddChildren: true } };
const realFetch = globalThis.fetch;
globalThis.fetch = async (url, init = {}) => {
  const u = new URL(String(url));
  const method = init.method ?? 'GET';
  const json = (o, status = 200) => new Response(JSON.stringify(o), { status, headers: { 'content-type': 'application/json' } });
  const m = u.pathname.match(/^\/calendar\/v3\/calendars\/([^/]+)\/events$/);
  if (u.host === 'www.googleapis.com' && m && method === 'POST') {
    const body = JSON.parse(init.body);
    posts.push({ calendar: decodeURIComponent(m[1]), body });
    return json({ id: 'ev1', summary: body.summary, start: body.start, end: body.end, attendees: body.attendees });
  }
  if (u.host === 'www.googleapis.com' && u.pathname === '/drive/v3/files' && method === 'GET') return json({ files: [{ ...folder }] });
  if (u.host === 'www.googleapis.com' && u.pathname === `/drive/v3/files/${folder.id}` && method === 'GET') return json({ name: folder.name, trashed: false, capabilities: folder.capabilities });
  if (u.host === 'www.googleapis.com' && u.pathname === `/drive/v3/files/${folder.id}` && method === 'PATCH') {
    const body = JSON.parse(init.body);
    patches.push(body);
    if (body.name) folder.name = body.name;
    return json({ id: folder.id });
  }
  return json({ error: { message: `mock: no route for ${method} ${u}` } }, 404);
};

const ctx = { profile: 'personal', profiles: ['personal'], task: { id: 't', origin: 'chat' }, signal: new AbortController().signal, step() {}, progress() {} };
const when = { start: '2026-12-08T15:00:00.000Z', end: '2026-12-08T16:00:00.000Z' };

try {
  // ── calendar: the main calendar, whatever's listed first ──
  connectors.calendars.set('gc1', makeCalendarAccount({ id: 'gc1', type: 'gcal', email: EMAIL, profileId: 'personal', label: 'Work', calendars: ['team@group.calendar.google.com', 'primary'] }));
  const create = getTool('calendar_create_event');
  const g = await create.gate({ title: 'Planning', ...when, attendees: ['amy@example.com'] }, ctx);
  report(g.payload.calendar === 'main calendar' && g.args.account === 'gc1', 'a calendar card says “main calendar” and pins the account it shows', JSON.stringify({ cal: g.payload.calendar, acct: g.args.account }));
  const r = await create.run(g.args, ctx);
  report(!r.isError && posts.at(-1)?.calendar === 'primary', 'the event goes on the main calendar, not a shared one listed first', posts.at(-1)?.calendar);
  report(
    ownBlock({ calendar: 'main calendar' }, { task: { origin: 'chat' } }) && ownBlock({}, { task: { origin: 'chat' } }) && !ownBlock({ calendar: 'team@group.calendar.google.com' }, { task: { origin: 'chat' } }),
    'the card’s name for it counts as the user’s own calendar; a shared one still asks',
  );
  const r2 = await create.run({ title: 'Lunch', ...when, calendar: 'team@group.calendar.google.com' }, ctx);
  report(!r2.isError && posts.at(-1)?.calendar === 'team@group.calendar.google.com', 'a calendar that is named is used as named', posts.at(-1)?.calendar);

  // Named by label, then a second account with the same label turns up before the card is approved.
  const g2 = await create.gate({ account: 'work', title: 'Review', ...when, attendees: ['amy@example.com'] }, ctx);
  connectors.calendars.set('gc2', makeCalendarAccount({ id: 'gc2', type: 'gcal', email: EMAIL, profileId: 'personal', label: 'Work' }));
  let threw = '';
  await create.run({ account: 'work', title: 'Review', ...when }, ctx).catch((e) => (threw = e.message));
  const before = posts.length;
  const r3 = await create.run(g2.args, ctx);
  report(/No calendar account/.test(threw) && !r3.isError && posts.length === before + 1 && g2.args.account === 'gc1', 'an approved card still runs on its account when the name has become ambiguous', threw);
  connectors.calendars.delete('gc2');

  const upd = await getTool('calendar_update_event').gate({ event_id: 'primary::ev1', title: 'Moved' }, ctx);
  const del = await getTool('calendar_delete_event').gate({ event_id: 'primary::ev1' }, ctx);
  report(upd.args?.account === 'gc1' && del.args?.account === 'gc1', 'changes and deletes pin the account too (an event id only means something in its own account)');

  // ── email: the account on the card sends it ──
  connectors.mail.set('gm1', makeMailAccount({ id: 'gm1', type: 'gmail', email: EMAIL, profileId: 'personal', label: 'Work mail', signature: '— Sam' }));
  const eg = await getTool('email_send').gate({ account: 'work mail', to: ['amy@example.com'], subject: 'Hi', body: 'Hello' }, ctx);
  report(eg.args.account === 'gm1' && eg.args.signed === true && /— Sam/.test(eg.args.body), 'an email card pins the sending account and the signed body', JSON.stringify({ acct: eg.args.account, signed: eg.args.signed }));
  connectors.mail.delete('gm1');

  // ── Drive: the folder made before the rename ──
  const d = new DriveAccount({ id: 'gd1', type: 'gdrive', email: EMAIL, profileId: 'personal', label: 'Drive' });
  kvSet(d.folderKey, null);
  const id = await d.folder();
  report(id === 'old1' && patches.length === 1 && patches[0].name === 'Clara drafts', 'Clara’s old “Bearo drafts” folder is found and renamed', JSON.stringify(patches));
  await d.folder();
  report(patches.length === 1, 'and only once');
  folder.name = 'School drafts';
  kvSet(d.folderKey, null);
  await d.folder();
  report(patches.length === 1 && folder.name === 'School drafts', 'a name the user gave it is left alone');
  connectors.calendars.delete('gc1');
} finally {
  globalThis.fetch = realFetch;
  await keychainDelete(`dot-clone/google-oauth:${EMAIL}`);
}
console.log(fails ? `${fails} FAILED` : 'all passed');
process.exit(fails ? 1 : 0);
