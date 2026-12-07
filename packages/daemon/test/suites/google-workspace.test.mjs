// Google Sheets/Docs tools against an in-memory mock of the Google APIs: approval cards, exact writes, refusals.
import path from 'node:path';
import { pathToFileURL } from 'node:url';
const dist = process.argv[2];
const imp = (p) => import(pathToFileURL(path.join(dist, p)).href);
const EMAIL = 'bearo-test@example.invalid';
const { keychainSet, keychainDelete } = await imp('core/vault.js');
const { DriveAccount } = await imp('connectors/drive.js');
const { connectors } = await imp('connectors/registry.js');
const ws = await imp('connectors/workspace.js');
await imp('tools/workspace.js');
const { getTool } = await imp('agent/tools.js');

let fails = 0;
const report = (ok, name, extra = '') => { if (!ok) fails++; console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${extra ? ` — ${extra}` : ''}`); };
const expectThrow = async (fn, re, name) => { try { await fn(); report(false, name, 'did not throw'); } catch (e) { report(re.test(e.message), name, e.message.slice(0, 140)); } };

let scopes = 'openid email https://www.googleapis.com/auth/drive.readonly https://www.googleapis.com/auth/drive.file https://www.googleapis.com/auth/spreadsheets https://www.googleapis.com/auth/documents';
const setToken = () => keychainSet(`dot-clone/google-oauth:${EMAIL}`, JSON.stringify({ access_token: 'fake', refresh_token: 'fake', expires_at: Date.now() + 3600_000, scope: scopes, email: EMAIL }));
await setToken();

// ── mock Sheets: one spreadsheet, two tabs ──
const SID = 'sheet_1234567890abcdefghij';
const tabs = [{ sheetId: 0, title: 'Budget', rows: 10, cols: 4 }, { sheetId: 77, title: "Q4 'plan'", rows: 1000, cols: 26 }];
const grid = new Map(); // "tab|r|c" -> string
const put = (tab, r, c, v) => (v === '' ? grid.delete(`${tab}|${r}|${c}`) : grid.set(`${tab}|${r}|${c}`, v));
[['Item', 'Amount', 'Paid'], ['Rent', '1200', 'TRUE'], ['Food', '300', 'FALSE'], ['Total', '=SUM(B2:B3)', '']].forEach((row, r) => row.forEach((v, c) => put('Budget', r + 1, c + 1, v)));
const colNum = (s) => [...s.toUpperCase()].reduce((n, ch) => n * 26 + ch.charCodeAt(0) - 64, 0);
const colName = (n) => { let s = ''; for (; n > 0; n = Math.floor((n - 1) / 26)) s = String.fromCharCode(65 + ((n - 1) % 26)) + s; return s; };
function parseA1(range) {
  const i = range.lastIndexOf('!');
  const tabRaw = i < 0 ? range : range.slice(0, i);
  const tab = /^'.*'$/.test(tabRaw) ? tabRaw.slice(1, -1).replace(/''/g, "'") : tabRaw;
  const t = tabs.find((x) => x.title === tab);
  if (!t) throw new Error(`Unable to parse range: ${range}`);
  const cells = i < 0 ? '' : range.slice(i + 1);
  if (!cells) return { t, r1: 1, c1: 1, r2: t.rows, c2: t.cols };
  const [a, b = a] = cells.split(':');
  const pa = a.match(/^([A-Z]*)(\d*)$/), pb = b.match(/^([A-Z]*)(\d*)$/);
  return { t, r1: pa[2] ? +pa[2] : 1, c1: pa[1] ? colNum(pa[1]) : 1, r2: pb[2] ? +pb[2] : t.rows, c2: pb[1] ? colNum(pb[1]) : t.cols };
}
const q = (t) => `'${t.replace(/'/g, "''")}'`;
function readGrid(range) {
  const { t, r1, c1, r2, c2 } = parseA1(range);
  if (r2 > t.rows || c2 > t.cols) throw Object.assign(new Error('exceeds grid limits'), { status: 400 });
  const values = [];
  let maxR = 0, maxC = 0;
  for (let r = r1; r <= r2; r++) for (let c = c1; c <= c2; c++) if (grid.has(`${t.title}|${r}|${c}`)) { maxR = Math.max(maxR, r); maxC = Math.max(maxC, c); }
  for (let r = r1; r <= maxR; r++) { const row = []; for (let c = c1; c <= maxC; c++) row.push(grid.get(`${t.title}|${r}|${c}`) ?? ''); while (row.length && row[row.length - 1] === '') row.pop(); values.push(row); }
  return { range: `${q(t.title)}!${colName(c1)}${r1}:${colName(maxR ? maxC : c2)}${maxR || r2}`, values };
}
const writes = [];
// ── mock Docs ──
const DID = 'doc_abcdefghij1234567890';
let docText = 'Weekly notes\nThe meeting is on Tuesday.\nBring the Tuesday slides.\n';
const docBatches = [];
// ── mock Drive upload ──
const uploads = [];

const realFetch = globalThis.fetch;
globalThis.fetch = async (url, init = {}) => {
  const u = new URL(String(url));
  const method = init.method ?? 'GET';
  const json = (o, status = 200) => new Response(JSON.stringify(o), { status, headers: { 'content-type': 'application/json' } });
  try {
    if (u.host === 'sheets.googleapis.com') {
      const p = decodeURIComponent(u.pathname.replace('/v4/spreadsheets/', ''));
      if (!p.startsWith(SID)) return json({ error: { message: 'This operation is not supported for this document' } }, 400);
      if (p === SID) return json({ spreadsheetId: SID, spreadsheetUrl: `https://docs.google.com/spreadsheets/d/${SID}/edit`, properties: { title: 'Budget 2026' }, sheets: tabs.map((t) => ({ properties: { sheetId: t.sheetId, title: t.title, gridProperties: { rowCount: t.rows, columnCount: t.cols } } })) });
      if (p === `${SID}:batchUpdate`) {
        for (const r of JSON.parse(init.body).requests) { const t = tabs.find((x) => x.sheetId === r.appendDimension.sheetId); if (r.appendDimension.dimension === 'ROWS') t.rows += r.appendDimension.length; else t.cols += r.appendDimension.length; }
        return json({});
      }
      const m = p.match(/^[^/]+\/values\/(.+?)(:append)?$/);
      if (m && m[2]) {
        const body = JSON.parse(init.body);
        const { t } = parseA1(m[1]);
        let last = 0; for (const k of grid.keys()) if (k.startsWith(`${t.title}|`)) last = Math.max(last, +k.split('|')[1]);
        body.values.forEach((row, i) => row.forEach((v, c) => put(t.title, last + 1 + i, c + 1, v ?? '')));
        writes.push({ kind: 'append', range: m[1], values: body.values, opts: Object.fromEntries(u.searchParams) });
        return json({ updates: { updatedRange: `${q(t.title)}!A${last + 1}:${colName(Math.max(...body.values.map((r) => r.length)))}${last + body.values.length}`, updatedRows: body.values.length } });
      }
      if (m && method === 'PUT') {
        const body = JSON.parse(init.body);
        const { t, r1, c1, r2, c2 } = parseA1(m[1]);
        if (r2 > t.rows || c2 > t.cols) return json({ error: { message: `Range exceeds grid limits` } }, 400);
        body.values.forEach((row, i) => row.forEach((v, c) => { if (v !== null) put(t.title, r1 + i, c1 + c, v); }));
        writes.push({ kind: 'update', range: m[1], values: body.values, opts: Object.fromEntries(u.searchParams) });
        return json({ updatedRange: m[1], updatedCells: body.values.flat().filter((v) => v !== null).length });
      }
      if (m) {
        const r = readGrid(m[1]);
        if (u.searchParams.get('valueRenderOption') !== 'FORMULA') r.values = r.values.map((row) => row.map((v) => (v === '=SUM(B2:B3)' ? '1500' : v)));
        return json(r);
      }
    }
    if (u.host === 'docs.googleapis.com') {
      const p = decodeURIComponent(u.pathname.replace('/v1/documents/', ''));
      if (!p.startsWith(DID)) return json({ error: { message: 'This operation is not supported for this document' } }, 400);
      if (p === DID) {
        let idx = 1;
        const content = [{ endIndex: 1, sectionBreak: {} }, ...docText.split('\n').slice(0, -1).map((l) => ({ endIndex: (idx += l.length + 1), paragraph: { elements: [{ textRun: { content: `${l}\n` } }] } }))];
        return json({ documentId: DID, title: 'Team notes', body: { content } });
      }
      if (p === `${DID}:batchUpdate`) {
        const { requests } = JSON.parse(init.body);
        docBatches.push(requests);
        const replies = requests.map((r) => {
          if (r.replaceAllText) { const n = docText.split(r.replaceAllText.containsText.text).length - 1; docText = docText.split(r.replaceAllText.containsText.text).join(r.replaceAllText.replaceText); return { replaceAllText: { occurrencesChanged: n } }; }
          return {};
        });
        return json({ replies });
      }
    }
    if (u.host === 'www.googleapis.com' && u.pathname.startsWith('/drive/v3/files') && method === 'GET') return json({ files: [{ id: 'folder1', capabilities: { canAddChildren: true } }], trashed: false, capabilities: { canAddChildren: true } });
    if (u.host === 'www.googleapis.com' && u.pathname.startsWith('/upload/drive/v3/files')) {
      const body = Buffer.from(init.body);
      uploads.push({ contentType: init.headers['content-type'], size: body.length, head: body.subarray(0, 400).toString('latin1'), zip: body.includes(Buffer.from('PK\u0003\u0004', 'latin1')) });
      return json({ id: 'newsheet1', name: 'Trip costs', mimeType: 'application/vnd.google-apps.spreadsheet', webViewLink: 'https://docs.google.com/spreadsheets/d/newsheet1/edit' });
    }
    return json({ error: { message: `mock: no route for ${method} ${u}` } }, 404);
  } catch (e) {
    return json({ error: { message: e.message } }, e.status ?? 500);
  }
};

connectors.drive.set('gd1', new DriveAccount({ id: 'gd1', type: 'gdrive', email: EMAIL, profileId: 'personal', label: 'Drive' }));
const ctx = { profile: 'personal', profiles: ['personal'], task: { id: 't' }, signal: new AbortController().signal, step() {}, progress() {} };
const tool = (n) => getTool(n);

try {
  // ── read ──
  {
    const r = await tool('sheets_read').run({ spreadsheet: `https://docs.google.com/spreadsheets/d/${SID}/edit#gid=0` }, ctx);
    report(!r.isError && /Tabs: Budget \(10×4\), Q4 'plan'/.test(r.content) && /Columns: A \| B \| C/.test(r.content) && /4: Total \| 1500/.test(r.content), 'sheets_read: tabs, column letters, row numbers, values', r.content.split('\n').slice(1, 4).join(' / '));
    const f = await tool('sheets_read').run({ spreadsheet: SID, range: 'budget!B1:B4', formulas: true }, ctx);
    report(/=SUM\(B2:B3\)/.test(f.content) && /Columns: B/.test(f.content), 'sheets_read: formulas, tab name ignoring case');
    await expectThrow(() => tool('sheets_read').run({ spreadsheet: SID, range: 'Nope!A1' }, ctx), /no tab named “Nope”.*Budget/, 'unknown tab named with the real ones');
    await expectThrow(() => tool('sheets_read').run({ spreadsheet: DID }, ctx), /isn't a Google Sheet/, 'a Doc given to sheets_read');
  }
  // ── update: gate shows exact changes; overwrite is not whitelistable ──
  {
    const g = await tool('sheets_update').gate({ spreadsheet: SID, range: 'Budget!B3', values: [['350'], ['=SUM(B2:B3)']] }, ctx);
    report(g.payload.range === "'Budget'!B3:B4" && g.payload.changes === 'B3: 300 → 350' && g.payload.overwrites === 1 && g.whitelistable === false, 'update card: exact range, only the changed cell, overwrite flagged', JSON.stringify(g.payload.changes));
    const r = await tool('sheets_update').run(g.args, ctx);
    const w = writes.at(-1);
    report(!r.isError && w.range === "'Budget'!B3:B4" && w.opts.valueInputOption === 'USER_ENTERED' && grid.get('Budget|3|2') === '350', 'update writes the approved area as typed input', r.content);
  }
  {
    const g = await tool('sheets_update').gate({ spreadsheet: SID, range: 'D1', values: [['Note'], [null], ['check']] }, ctx);
    report(g.whitelistable === true && g.payload.overwrites === 0 && g.payload.changes === 'D1: (empty) → Note\nD3: (empty) → check', 'filling empty cells is whitelistable; null cells skipped', JSON.stringify(g.payload.changes));
  }
  await expectThrow(() => tool('sheets_update').gate({ spreadsheet: SID, range: 'Budget!A1:B1', values: [['a', 'b', 'c']] }, ctx), /doesn't fit in A1:B1/, "values bigger than the range refused");
  await expectThrow(() => tool('sheets_update').gate({ spreadsheet: SID, range: 'Budget!A2', values: [['Rent']] }, ctx), /Nothing would change/, 'no-op update refused');
  {
    // past the grid's edge (4 columns): the grid grows, then the write lands
    const g = await tool('sheets_update').gate({ spreadsheet: SID, range: 'Budget!E1', values: [['Due', 'Who']] }, ctx);
    await tool('sheets_update').run(g.args, ctx);
    report(tabs[0].cols === 6 && grid.get('Budget|1|6') === 'Who', 'writing past the edge grows the grid first', `cols now ${tabs[0].cols}`);
  }
  {
    const g = await tool('sheets_update').gate({ spreadsheet: SID, range: "Q4 'plan'!A1", values: [['x']] }, ctx);
    report(g.payload.range === "'Q4 ''plan'''!A1:A1", "tab names with quotes and spaces are quoted", g.payload.range);
  }
  // ── append ──
  {
    const g = await tool('sheets_append').gate({ spreadsheet: SID, tab: 'Budget', rows: [['Gas', '60', 'FALSE']] }, ctx);
    report(g.payload.columns.startsWith('Item | Amount | Paid') && g.payload.rows === 'Gas | 60 | FALSE' && g.whitelistable, 'append card shows header and rows', g.payload.columns);
    const r = await tool('sheets_append').run(g.args, ctx);
    report(!r.isError && writes.at(-1).opts.insertDataOption === 'INSERT_ROWS' && grid.get('Budget|5|1') === 'Gas', 'append inserts rows below the table', r.content.slice(0, 80));
  }
  // ── create ──
  {
    const r = await tool('sheets_create').run({ title: 'Trip costs', sheets: [{ name: 'Costs', rows: [['What', 'Cost'], ['Hotel', '$420.00'], ['Total', '=SUM(B2:B2)']] }] }, ctx);
    const up = uploads.at(-1);
    report(!r.isError && /multipart\/related/.test(up.contentType) && up.head.includes('"mimeType":"application/vnd.google-apps.spreadsheet"') && up.head.includes('"parents":["folder1"]') && up.zip, 'sheets_create uploads an xlsx converted into Bearo drafts', r.content);
  }
  // ── docs ──
  {
    const g = await tool('docs_replace').gate({ document: `https://docs.google.com/document/d/${DID}/edit`, find: 'Tuesday', replace: 'Wednesday' }, ctx);
    report(g.payload.places === 2 && /\[Tuesday → Wednesday\]/.test(g.payload.preview) && g.whitelistable === false && g.editable.includes('replace'), 'replace card: count and context, never pre-approvable', g.payload.preview.split('\n')[0]);
    const r = await tool('docs_replace').run(g.args, ctx);
    report(r.content === 'Changed 2 places.' && docText.includes('on Wednesday') && !docText.includes('Tuesday'), 'replace runs replaceAllText (case-sensitive)', JSON.stringify(docBatches.at(-1)[0].replaceAllText.containsText));
  }
  await expectThrow(() => tool('docs_replace').gate({ document: DID, find: 'tuesday', replace: 'x' }, ctx), /doesn't appear/, 'text not in the doc refused before asking');
  await expectThrow(() => tool('docs_replace').gate({ document: DID, find: 'a\nb', replace: 'x' }, ctx), /line break/, 'multi-paragraph find refused');
  {
    const md = '## Action items\n- Book the **room**\n  - ask *Sam*\n1. Send [agenda](https://example.com/a)\nDone `today`.';
    const g = await tool('docs_append').gate({ document: DID, markdown: md }, ctx);
    report(g.whitelistable && g.editable.includes('markdown') && g.payload.document === 'Team notes', 'append card editable, pre-approvable');
    await tool('docs_append').run(g.args, ctx);
    const reqs = docBatches.at(-1);
    // Apply the insert to the doc text and check each style range lands on the words it means.
    const ins = reqs[0].insertText;
    const before = docText;
    const full = before.slice(0, ins.location.index - 1) + ins.text + before.slice(ins.location.index - 1);
    const at = (r) => full.slice(r.startIndex - 1, r.endIndex - 1);
    const styled = reqs.filter((r) => r.updateTextStyle && r.updateTextStyle.fields !== 'bold,italic,underline,strikethrough,link,weightedFontFamily,backgroundColor,foregroundColor,fontSize,baselineOffset,smallCaps').map((r) => `${r.updateTextStyle.fields}=${at(r.updateTextStyle.range)}`);
    const paras = reqs.filter((r) => r.updateParagraphStyle).map((r) => `${r.updateParagraphStyle.paragraphStyle.namedStyleType}:${at(r.updateParagraphStyle.range)}`);
    const bullets = reqs.filter((r) => r.createParagraphBullets).map((r) => `${r.createParagraphBullets.bulletPreset}:${JSON.stringify(at(r.createParagraphBullets.range))}`);
    const lastIdx = reqs.findLastIndex((r) => !r.createParagraphBullets);
    report(ins.location.index === before.length && ins.text.startsWith('\n'), 'append inserts just before the final newline, on a new paragraph', `index ${ins.location.index}`);
    report(JSON.stringify(styled) === JSON.stringify(['bold=room', 'italic=Sam', 'link=agenda', 'weightedFontFamily=today']), 'bold/italic/link/code land on the right words', styled.join(', '));
    report(paras[0] === 'HEADING_2:Action items' && paras[1] === 'NORMAL_TEXT:Book the room' && paras[2] === 'NORMAL_TEXT:\task Sam', 'heading and paragraph styles on the right paragraphs', paras.slice(0, 3).join(' / '));
    report(bullets.length === 2 && bullets[0].startsWith('NUMBERED') && bullets[1] === 'BULLET_DISC_CIRCLE_SQUARE:"Book the room\\n\\task Sam"' && reqs.slice(lastIdx + 1).every((r) => r.createParagraphBullets), 'lists last, bottom-up, nested item tabbed', bullets.join(' | '));
  }
  // ── missing editing permission ──
  {
    scopes = 'openid email https://www.googleapis.com/auth/drive.readonly https://www.googleapis.com/auth/drive.file';
    await setToken();
    const r = await tool('sheets_read').run({ spreadsheet: SID }, ctx);
    report(!r.isError, 'reading still works without the editing permission');
    const g = await tool('sheets_update').gate({ spreadsheet: SID, range: 'Budget!A9', values: [['x']] }, ctx);
    await expectThrow(() => tool('sheets_update').run(g.args, ctx), /Sign in with Google.*reconnect/, 'editing without the permission asks for sign-in');
    const ready = await connectors.drive.get('gd1').ready().catch((e) => ({ ok: false, detail: e.message }));
    report(ready.needsAuth === true && /edit Sheets and Docs/.test(ready.detail), 'Connections row asks to sign in again', ready.detail);
  }
} finally {
  globalThis.fetch = realFetch;
  await keychainDelete(`dot-clone/google-oauth:${EMAIL}`);
}
console.log(fails ? `${fails} FAILED` : 'all passed');
process.exit(fails ? 1 : 0);
