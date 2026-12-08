// Outlook (Microsoft Graph) sign-in, mail and calendar against an in-memory mock of Microsoft's endpoints.
import path from 'node:path';
import { pathToFileURL } from 'node:url';
const dist = process.argv[2];
const imp = (p) => import(pathToFileURL(path.join(dist, p)).href);
const EMAIL = 'clara-test@example.invalid';
process.env.MS_CLIENT_ID = '11111111-2222-3333-4444-555555555555';
const { config } = await imp('core/config.js');
const { keychainGet, keychainSet, keychainDelete } = await imp('core/vault.js');
const ms = await imp('connectors/microsoft.js');
const { makeMailAccount, outlookQuery } = await imp('connectors/mail.js');
const { makeCalendarAccount } = await imp('connectors/calendar.js');

let fails = 0;
const report = (ok, name, extra = '') => { if (!ok) fails++; console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${extra ? ` — ${extra}` : ''}`); };
const expectThrow = async (fn, re, name) => { try { await fn(); report(false, name, 'did not throw'); } catch (e) { report(re.test(e.message), name, e.message.slice(0, 150)); } };
const KEY = `dot-clone/microsoft-oauth:${EMAIL}`;

// an Outlook account in the first profile (in memory only)
const profile = config.profiles[0];
profile.accounts = [...(profile.accounts ?? []), { id: 'outlook-test', type: 'outlook', email: EMAIL }];

const calls = [];
let tokenResponses = [];
let throttleOnce = false;
const now = Date.now();
const iso = (ms) => new Date(ms).toISOString();
const messages = [
  { id: 'm1', conversationId: 'c1', internetMessageId: '<m1@x>', from: { emailAddress: { name: 'Bob', address: 'bob@example.com' } }, toRecipients: [{ emailAddress: { address: EMAIL } }], subject: 'Lunch?', receivedDateTime: iso(now - 3600e3), bodyPreview: 'Want lunch', isRead: false, importance: 'normal', hasAttachments: true, body: { contentType: 'text', content: 'Want lunch tomorrow?' }, internetMessageHeaders: [{ name: 'References', value: '<r0@x>' }], parentFolderId: 'inbox' },
  { id: 'sent1', conversationId: 'c2', internetMessageId: '<sent1@x>', from: { emailAddress: { address: EMAIL } }, toRecipients: [{ emailAddress: { address: 'amy@example.com' } }], subject: 'Quote', sentDateTime: iso(now - 5 * 86400e3), receivedDateTime: iso(now - 5 * 86400e3), body: { contentType: 'html', content: '<p>Can you send the <b>quote</b>?</p>' }, parentFolderId: 'sentitems' },
  { id: 'auto1', conversationId: 'c2', internetMessageId: '<auto1@x>', from: { emailAddress: { address: 'amy@example.com' } }, subject: 'Automatic reply: Quote', receivedDateTime: iso(now - 5 * 86400e3 + 60e3), internetMessageHeaders: [{ name: 'Auto-Submitted', value: 'auto-replied' }], parentFolderId: 'inbox' },
];
let events = [
  { id: 'e1', subject: 'Standup', start: { dateTime: '2026-12-07T15:00:00.0000000', timeZone: 'UTC' }, end: { dateTime: '2026-12-07T15:15:00.0000000', timeZone: 'UTC' }, isAllDay: false, location: { displayName: 'Zoom' }, attendees: [{ emailAddress: { address: EMAIL } }, { emailAddress: { address: 'amy@example.com' } }], organizer: { emailAddress: { address: 'amy@example.com' } }, showAs: 'busy' },
  { id: 'e2', subject: 'Holiday', start: { dateTime: '2026-12-25T00:00:00.0000000', timeZone: 'UTC' }, end: { dateTime: '2026-12-26T00:00:00.0000000', timeZone: 'UTC' }, isAllDay: true, showAs: 'free' },
];

const realFetch = globalThis.fetch;
globalThis.fetch = async (url, init = {}) => {
  const u = new URL(String(url));
  const method = init.method ?? 'GET';
  const headers = Object.fromEntries(Object.entries(init.headers ?? {}).map(([k, v]) => [k.toLowerCase(), v]));
  const body = typeof init.body === 'string' ? init.body : init.body?.toString();
  calls.push({ method, url: u, headers, body });
  const json = (o, status = 200, h = {}) => new Response(o === null ? null : JSON.stringify(o), { status, headers: { 'content-type': 'application/json', ...h } });
  if (u.host === 'login.microsoftonline.com') return tokenResponses.shift() ?? json({ error: 'invalid_grant' }, 400);
  if (u.host !== 'graph.microsoft.com') return json({ error: { message: 'no route' } }, 404);
  if (throttleOnce) { throttleOnce = false; return json({ error: { code: 'TooManyRequests' } }, 429, { 'retry-after': '0' }); }
  const p = decodeURIComponent(u.pathname.replace('/v1.0', ''));
  const q = Object.fromEntries(u.searchParams);
  if (p === '/me') return json({ mail: EMAIL, userPrincipalName: 'clara_test#EXT#@example.onmicrosoft.com' });
  if (p === '/me/mailFolders/inbox') return json({ id: 'inbox' });
  if (p === '/me/mailFolders/deleteditems') return json({ id: 'deleted' });
  if (p === '/me/mailFolders/inbox/messages') return json({ value: messages.filter((m) => m.parentFolderId === 'inbox').sort((a, b) => b.receivedDateTime.localeCompare(a.receivedDateTime)) });
  if (p === '/me/mailFolders/sentitems/messages') return json({ value: messages.filter((m) => m.parentFolderId === 'sentitems') });
  if (p === '/me/messages' && method === 'GET') {
    const f = q.$filter ?? '';
    const v = f.match(/^(internetMessageId|conversationId) eq '(.*)'$/);
    return json({ value: v ? messages.filter((m) => m[v[1]] === v[2].replace(/''/g, "'")) : [] });
  }
  if (p === '/me/messages' && method === 'POST') {
    const b = JSON.parse(body);
    const d = { id: `d${messages.length}`, conversationId: `c${messages.length}`, internetMessageId: `<d${messages.length}@x>`, isDraft: true, parentFolderId: 'drafts', ...b };
    messages.push(d);
    return json(d, 201);
  }
  let m = p.match(/^\/me\/messages\/([^/]+)\/createReply$/);
  if (m) {
    const orig = messages.find((x) => x.id === m[1]);
    const b = JSON.parse(body);
    const d = { id: `r${messages.length}`, conversationId: orig.conversationId, internetMessageId: `<r${messages.length}@x>`, isDraft: true, parentFolderId: 'drafts', subject: `RE: ${orig.subject}`, ...b.message, comment: b.comment };
    messages.push(d);
    return json(d, 201);
  }
  m = p.match(/^\/me\/messages\/([^/]+)\/send$/);
  if (m) { const d = messages.find((x) => x.id === m[1]); d.isDraft = false; d.parentFolderId = 'sentitems'; d.sentDateTime = iso(Date.now()); return json(null, 202); }
  m = p.match(/^\/me\/messages\/([^/]+)\/attachments$/);
  if (m) return json({ value: [{ name: 'menu.pdf', contentType: 'application/pdf', size: 1234, isInline: false }, { name: 'logo.png', contentType: 'image/png', size: 99, isInline: true }] });
  m = p.match(/^\/me\/messages\/([^/]+)$/);
  if (m) { const x = messages.find((y) => y.id === m[1]); return x ? json(x) : json({ error: { code: 'ErrorItemNotFound', message: 'not found' } }, 404); }
  if (p === '/me/calendar') return json({ id: 'cal' });
  if (p === '/me/calendar/calendarView') {
    if (q.page === '2') return json({ value: [events[1]] });
    return json({ value: [events[0]], '@odata.nextLink': `https://graph.microsoft.com/v1.0/me/calendar/calendarView?page=2` });
  }
  if (p === '/me/calendar/events' && method === 'POST') { const b = JSON.parse(body); const e = { id: 'e9', ...b }; events.push(e); return json(e, 201); }
  m = p.match(/^\/me\/events\/([^/]+)$/);
  if (m) {
    const e = events.find((x) => x.id === m[1]);
    if (method === 'PATCH') { Object.assign(e, JSON.parse(body)); return json(e); }
    if (method === 'DELETE') { events = events.filter((x) => x.id !== m[1]); return json(null, 204); }
    return e ? json(e) : json({ error: { code: 'ErrorItemNotFound' } }, 404);
  }
  if (p === '/me/forbidden') return json({ error: { code: 'ErrorAccessDenied', message: 'Access is denied.' } }, 403);
  return json({ error: { code: 'NoRoute', message: `${method} ${p}` } }, 400);
};

const idToken = (claims) => `x.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.y`;
const tok = (o) => new Response(JSON.stringify(o), { status: 200, headers: { 'content-type': 'application/json' } });

try {
  // ── sign-in ──
  {
    const start = new URL(ms.msAuthStartUrl('outlook-test'));
    const consent = new URL(ms.buildMsConsentUrl('outlook-test', start.searchParams.get('n')));
    const sp = consent.searchParams;
    report(
      consent.host === 'login.microsoftonline.com' && consent.pathname === '/common/oauth2/v2.0/authorize' && sp.get('code_challenge_method') === 'S256' && sp.get('redirect_uri').endsWith('/oauth/microsoft/callback') && /offline_access/.test(sp.get('scope')) && /Mail\.Send/.test(sp.get('scope')) && sp.get('login_hint') === EMAIL,
      'consent URL: PKCE, loopback redirect, offline access, login hint',
      `${consent.pathname} scope="${sp.get('scope')}"`,
    );
    await expectThrow(async () => ms.buildMsConsentUrl('outlook-test', 'wrong'), /Expired link/, 'a start link without the nonce is refused');
    tokenResponses.push(tok({ access_token: 'A1', refresh_token: 'R1', expires_in: 3600, scope: 'Mail.Send', id_token: idToken({ preferred_username: EMAIL }) }));
    const r = await ms.handleMsCallback('code123', sp.get('state'));
    const tokenCall = calls.find((c) => c.url.host === 'login.microsoftonline.com');
    const form = new URLSearchParams(tokenCall.body);
    const saved = JSON.parse(await keychainGet(KEY));
    report(r.email === EMAIL && saved.refresh_token === 'R1' && form.get('code_verifier')?.length > 40 && !form.has('client_secret'), 'callback stores the token in the keychain; public client sends no secret', `verifier ${form.get('code_verifier')?.length} chars`);
    await expectThrow(() => ms.handleMsCallback('code123', sp.get('state')), /state mismatch or expired/, 'a state can be used only once');
    // someone else's account
    const c2 = new URL(ms.buildMsConsentUrl('outlook-test', start.searchParams.get('n')));
    tokenResponses.push(tok({ access_token: 'A2', refresh_token: 'R2', expires_in: 3600, scope: '', id_token: idToken({ preferred_username: 'other@example.com' }) }));
    const realMe = globalThis.fetch;
    globalThis.fetch = async (url, init) => (String(url).endsWith('/me') ? new Response(JSON.stringify({ mail: 'other@example.com' }), { status: 200 }) : realMe(url, init));
    await expectThrow(() => ms.handleMsCallback('c', c2.searchParams.get('state')), /signed in as other@example\.com.*set up for clara-test/, 'signing in as a different account is refused');
    globalThis.fetch = realMe;
    report(JSON.parse(await keychainGet(KEY)).refresh_token === 'R1', 'the refused sign-in did not replace the stored one');
  }
  // ── token refresh (rotating refresh token), one refresh for parallel calls ──
  {
    const t = JSON.parse(await keychainGet(KEY));
    await keychainSet(KEY, JSON.stringify({ ...t, expires_at: Date.now() - 1000 }));
    tokenResponses.push(tok({ access_token: 'A3', refresh_token: 'R3', expires_in: 3600 }));
    const before = calls.filter((c) => c.url.host === 'login.microsoftonline.com').length;
    const [a, b] = await Promise.all([ms.msAccessToken(EMAIL), ms.msAccessToken(EMAIL)]);
    const after = calls.filter((c) => c.url.host === 'login.microsoftonline.com').length;
    report(a === 'A3' && b === 'A3' && after - before === 1 && JSON.parse(await keychainGet(KEY)).refresh_token === 'R3', 'expired token refreshed once; rotated refresh token saved');
    await keychainSet(KEY, JSON.stringify({ ...JSON.parse(await keychainGet(KEY)), expires_at: Date.now() - 1000 }));
    tokenResponses.push(new Response(JSON.stringify({ error: 'invalid_grant', error_description: 'AADSTS70008: expired' }), { status: 400 }));
    await expectThrow(() => ms.msAccessToken(EMAIL), /revoked or expired\. Reconnect/, 'a revoked sign-in asks to reconnect');
    await keychainSet(KEY, JSON.stringify({ ...JSON.parse(await keychainGet(KEY)), access_token: 'A3', expires_at: Date.now() + 3600e3 }));
  }
  // ── Graph basics ──
  {
    throttleOnce = true;
    const r = await ms.msfetch(EMAIL, '/me/mailFolders/inbox');
    const last = calls.at(-1);
    report(r.id === 'inbox' && /IdType="ImmutableId"/.test(last.headers.prefer), 'throttled request retried; immutable ids asked for');
    await expectThrow(() => ms.msfetch(EMAIL, '/me/forbidden'), /sign in with Microsoft again/, '403 explained');
  }
  const mail = makeMailAccount({ id: 'outlook-test', type: 'outlook', email: EMAIL, profileId: profile.id, signature: '— Sam' });
  {
    const st = await mail.ready();
    report(st.ok, 'mail ready() checks the inbox', st.detail);
    const list = await mail.list({ unreadOnly: true, sinceDays: 2, limit: 5 });
    const c = calls.at(-1);
    report(list.length === 2 && list[0].from === 'Bob <bob@example.com>' && list[0].unread && /^receivedDateTime ge .* and isRead eq false$/.test(c.url.searchParams.get('$filter')) && c.url.searchParams.get('$orderby') === 'receivedDateTime desc', 'list: filter + newest first', c.url.searchParams.get('$filter'));
    const q = outlookQuery('from:bob is:unread newer_than:7d has:attachment "lunch plans"');
    report(q.search === 'from:bob hasattachments:true "lunch plans"' && q.unread && q.sinceDays === 7, 'Gmail-style words translated', JSON.stringify(q));
    const found = await mail.list({ query: 'from:bob is:unread' });
    const s = calls.at(-1).url.searchParams;
    report(s.get('$search') === '"from:bob"' && !s.has('$filter') && found.length === 1 && found[0].id === 'm1', 'search: quoted $search, unread filtered locally', s.get('$search'));
    const full = await mail.read('m1');
    report(full.body === 'Want lunch tomorrow?' && full.references === '<r0@x>' && full.attachments.length === 1 && full.attachments[0].filename === 'menu.pdf' && /outlook\.body-content-type="text"/.test(calls.find((x) => x.url.pathname.endsWith('/messages/m1')).headers.prefer), 'read: text body, references, real attachments only');
    const byRfc = await mail.read('<m1@x>');
    report(byRfc.id === 'm1', 'read by Message-ID too');
  }
  {
    const id = await mail.send({ to: ['amy@example.com'], subject: 'Hi', body: 'Hello there' });
    const created = calls.find((c) => c.method === 'POST' && c.url.pathname.endsWith('/me/messages'));
    const b = JSON.parse(created.body);
    const sent = calls.find((c) => c.method === 'POST' && /\/send$/.test(c.url.pathname));
    report(/^<d\d+@x>$/.test(id) && b.body.content === 'Hello there\n\n— Sam' && b.toRecipients[0].emailAddress.address === 'amy@example.com' && !!sent, 'send: draft then send, signature added, Message-ID returned', id);
    const draftId = await mail.draft({ to: ['bob@example.com'], subject: 'Re: Lunch?', body: 'Sure, noon works.', inReplyTo: 'm1' });
    const reply = calls.find((c) => /createReply$/.test(c.url.pathname));
    const rb = JSON.parse(reply.body);
    report(draftId.startsWith('r') && reply.url.pathname.includes('/m1/') && rb.comment === 'Sure, noon works.\n\n— Sam' && rb.message.toRecipients[0].emailAddress.address === 'bob@example.com' && !calls.some((c) => /\/r\d+\/send$/.test(c.url.pathname)), 'reply draft made from the original (stays in the thread), not sent');
  }
  {
    const sent = await mail.listSent({ sinceDays: 30 });
    const s1 = sent.find((x) => x.id === '<sent1@x>');
    report(!!s1 && s1.threadId === 'c2' && /Can you send the quotes??/.test(s1.text) && !s1.text.includes('<p>'), 'listSent: Message-ID ids, text from HTML', `${sent.length} sent`);
    const st = await mail.hasReply({ messageId: '<sent1@x>', threadId: 'c2', rfcMessageId: '<sent1@x>', sentAt: Date.parse(messages[1].sentDateTime) });
    report(st === false, 'an auto-reply is not an answer', String(st));
    messages.push({ id: 'h1', conversationId: 'c2', internetMessageId: '<h1@x>', from: { emailAddress: { address: 'amy@example.com' } }, subject: 'RE: Quote', receivedDateTime: iso(now - 4 * 86400e3), internetMessageHeaders: [], parentFolderId: 'inbox' });
    report((await mail.hasReply({ messageId: '<sent1@x>', threadId: null, rfcMessageId: null, sentAt: Date.parse(messages[1].sentDateTime) })) === 'replied', 'a human answer is found (thread looked up from the Message-ID)');
    messages[1].parentFolderId = 'deleted';
    messages.pop();
    report((await mail.hasReply({ messageId: '<sent1@x>', threadId: 'c2', rfcMessageId: '<sent1@x>', sentAt: Date.parse(messages[1].sentDateTime) })) === 'missing', 'a deleted original counts as missing');
    report((await mail.hasReply({ messageId: '<gone@x>', threadId: null, rfcMessageId: null, sentAt: now })) === 'missing', 'an unknown message is missing');
  }
  // ── calendar ──
  const cal = makeCalendarAccount({ id: 'outlookcal-test', type: 'outlookcal', email: EMAIL, profileId: profile.id });
  {
    const evs = await cal.events(new Date('2026-12-01'), new Date('2027-01-01'));
    const view = calls.find((c) => c.url.pathname.endsWith('/calendarView'));
    report(
      evs.length === 2 && evs[0].start === '2026-12-07T15:00:00.000Z' && evs[0].attendees.join() === 'amy@example.com' && evs[0].location === 'Zoom' && evs[1].allDay && evs[1].start === '2026-12-25' && evs[1].end === '2026-12-26' && !evs[1].busy && /outlook\.timezone="UTC"/.test(view.headers.prefer),
      'events: UTC times, all-day dates, both pages, self left out of guests',
      evs.map((e) => `${e.title}@${e.start}`).join(', '),
    );
    const e = await cal.create({ title: 'Dentist', start: '2026-12-09T14:00:00-05:00', end: '2026-12-09T15:00:00-05:00', attendees: ['amy@example.com'], location: 'Main St' });
    const b = JSON.parse(calls.find((c) => c.method === 'POST' && c.url.pathname.endsWith('/me/calendar/events')).body);
    report(e.id === 'primary::e9' && b.start.dateTime === '2026-12-09T19:00:00.000' && b.start.timeZone === 'UTC' && b.attendees[0].type === 'required' && b.location.displayName === 'Main St', 'create: UTC times, required attendees', b.start.dateTime);
    await cal.update('primary::e9', { allDay: true });
    const pb = JSON.parse(calls.filter((c) => c.method === 'PATCH').at(-1).body);
    report(pb.isAllDay === true && pb.start.dateTime === '2026-12-09T00:00:00' && pb.end.dateTime === '2026-12-10T00:00:00', 'switching to all-day keeps its date and lasts the day', JSON.stringify(pb.start));
    await cal.remove('primary::e9');
    report(calls.at(-1).method === 'DELETE' && !events.some((x) => x.id === 'e9'), 'remove deletes by event id');
  }
} finally {
  globalThis.fetch = realFetch;
  await keychainDelete(KEY);
}
console.log(fails ? `${fails} FAILED` : 'all passed');
process.exit(fails ? 1 : 0);
