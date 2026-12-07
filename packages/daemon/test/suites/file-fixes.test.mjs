// file_create, file_edit and code_run fixes: sheet names in formulas, sheets given one name, find and replace of a
// sheet's name, files changed outside Bearo, CSV encodings and round trips, comparing sums, merged titles, deck text,
// missing slide images, cell names, risky extensions and code_run's in/ names.
// Usage: node test/suites/file-fixes.test.mjs <daemon dist dir>
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const dist = process.argv[2];
const imp = (p) => import(pathToFileURL(path.join(dist, p)).href);
const require = createRequire(path.join(dist, 'index.js'));
await imp('tools/files.js');
await imp('tools/code.js');
const { getTool } = await imp('agent/tools.js');
const { readXlsx } = await imp('docs/formats.js');
const { buildPptx } = await imp('docs/deck.js');
const { saveMadeFile } = await imp('docs/drafts.js');
let fails = 0;
const report = (ok, name, extra = '') => {
  if (!ok) fails++;
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${extra ? ` — ${extra}` : ''}`);
};
const state = {};
const ctx = { profile: 'personal', profiles: ['personal'], task: { id: 't', state }, signal: new AbortController().signal, step() {}, progress() {}, setBrowserSession() {} };
const text = (r) => (typeof r.content === 'string' ? r.content : r.content.map((p) => p.text ?? '').join('\n'));
const run = (name, args) => getTool(name).run(args, ctx);
const create = async (args) => {
  const r = await run('file_create', { preview: false, ...args });
  if (r.isError) throw new Error(text(r));
  return r;
};
const edit = (args) => run('file_edit', { preview: false, ...args });
const xlsx = (file) => readXlsx(fs.readFileSync(file));
const drafts = process.env.DOT_DRAFTS_DIR;
const BOM = String.fromCharCode(0xfeff);
const one = (s) => s.replace(/\n/g, ' | ').slice(0, 300);

// 1. Formulas name sheets as they're saved (Excel's rules shorten and change some names).
{
  const long = 'Monthly Expenses Breakdown by Category';
  const r = await create({
    title: 'Names',
    format: 'xlsx',
    sheets: [
      { name: long, rows: [['Item', 'Amount'], ['A', '10'], ['Total', '=SUM(B2:B2)']] },
      { name: 'Q1/Q2', rows: [['Item', 'Amount'], ['B', '5'], ['Total', '=SUM(B2:B2)']] },
      { name: 'Summary', rows: [['Long', `='${long}'!B3`], ['Slash', "='Q1/Q2'!B3"]] },
    ],
  });
  const t = await xlsx(r.data.file);
  report(t.includes("B1 ='Monthly Expenses Breakdown by C'!B3") && t.includes("B2 ='Q1 Q2'!B3") && !t.includes('Q1/Q2'), 'formulas name a long or "/" sheet as it is saved', one(t.slice(t.indexOf('## Sheet: Summary'))));
  const e = await edit({ file: r.data.documentId, edits: [{ sheet: 'Q1/Q2', add_rows: [['C', '7']] }] });
  const t2 = e.isError ? '' : await xlsx(e.data.file);
  report(!e.isError && t2.includes("B2 ='Q1 Q2'!B4") && /Summary!B2 Slash = 12/.test(text(e)), 'a sheet can still be named as it was given, and its formulas follow', one(text(e)));
}

// 2. Two sheets given one name: an edit to the first never moves the second's formulas.
{
  const sheets = [
    { name: 'Data', rows: [['Item', 'Amount'], ['A', '10'], ['Total', '=SUM(B2:B2)']] },
    { name: 'Data', rows: [['Item', 'Amount'], ['A', '99'], ['Total', '=SUM(B2:B2)']] },
  ];
  const r = await create({ title: 'Dups', format: 'xlsx', sheets });
  // As a file made before names were kept as saved would have it.
  const legacy = saveMadeFile({ profileId: 'personal', title: 'Legacy', ext: 'xlsx', mime: 'application/octet-stream', data: Buffer.from('old'), text: '', source: { format: 'xlsx', title: 'Legacy', sheets } });
  for (const [what, id] of [['new', r.data.documentId], ['older', legacy.doc.id]]) {
    const e = await edit({ file: id, edits: [{ sheet: 'Data', row: 2, insert: [['Z', '1']] }] });
    const t = e.isError ? '' : await xlsx(e.data.file);
    const second = t.slice(t.indexOf('## Sheet: Data 2'));
    report(!e.isError && !/circular/.test(text(e)) && second.includes('B3 =SUM(B2:B2)') && t.includes('B4 =SUM(B3:B3)') && /Data 2!B3 Total Amount = 99/.test(text(e)), `rows put in one of two sheets named “Data” (${what} file)`, one(text(e)));
  }
}

// 3. Find and replace renames a sheet as a rename does, and searches only a formula's quoted text.
{
  const r = await create({
    title: 'Rename',
    format: 'xlsx',
    sheets: [
      { name: 'Sales', rows: [['Item', 'Amount', 'Status'], ['A', '10', 'Done'], ['B', '20', 'Open'], ['Total', '=SUM(B2:B3)', '']] },
      { name: 'Summary', rows: [['Sales total', '=Sales!B4'], ['Finished', '=COUNTIF(Sales!C2:C3,"Done")']] },
    ],
  });
  const e = await edit({ file: r.data.documentId, edits: [{ find: 'Sales', replace: 'Q1 Sales' }, { find: 'Done', replace: 'Complete' }] });
  const t = e.isError ? '' : await xlsx(e.data.file);
  report(!e.isError && t.includes("B1 ='Q1 Sales'!B4") && t.includes(`B2 =COUNTIF('Q1 Sales'!C2:C3,"Complete")`) && /Summary!B1 Q1 Sales total = 30/.test(text(e)) && !/can.t read/.test(text(e)), 'a sheet renamed by find and replace stays readable', one(text(e)));
  const e2 = await edit({ file: r.data.documentId, edits: [{ find: 'B2', replace: 'X' }] });
  report(e2.isError && /isn't in the file/.test(text(e2)), 'find and replace never rewrites a cell reference', one(text(e2)));
}

// 4. A file changed outside Bearo isn't rebuilt from what Bearo made; a moved one still is.
{
  const sheet = [{ name: 'S', rows: [['Item', 'Amount'], ['A', '1'], ['Total', '=SUM(B2:B2)']] }];
  const r = await create({ title: 'Disk', format: 'xlsx', sheets: sheet });
  fs.appendFileSync(r.data.file, 'changed in Excel');
  const e = await edit({ file: r.data.documentId, edits: [{ cell: 'A2', value: 'Apple' }] });
  report(e.isError && /changed outside Bearo/.test(text(e)) && /code_run/.test(text(e)) && /Nothing was saved/.test(text(e)), 'a workbook changed since it was made is refused, pointing to code_run', one(text(e)));
  const c = await create({ title: 'DiskCsv', format: 'csv', sheets: sheet });
  fs.appendFileSync(c.data.file, 'B,2\r\n');
  const ec = await edit({ file: c.data.documentId, edits: [{ cell: 'A2', value: 'Apple' }] });
  const byPath = await edit({ file: c.data.file, edits: [{ cell: 'A2', value: 'Apple' }] });
  report(ec.isError && text(ec).includes(c.data.file) && !byPath.isError && fs.readFileSync(byPath.data.file, 'utf8').includes('B,2'), 'a changed CSV is refused by id, and changed as it is now by its path', one(text(ec)));
  const m = await create({ title: 'Moved', format: 'xlsx', sheets: sheet });
  fs.unlinkSync(m.data.file);
  const em = await edit({ file: m.data.documentId, edits: [{ cell: 'A2', value: 'Apple' }] });
  report(!em.isError && /isn't there anymore/.test(text(em)), 'a file that was moved or deleted is made again from its source, and says so', one(text(em)));
}

// 5. CSVs that aren't UTF-8: Windows-1252 (Excel's US save) and UTF-16 (Excel's Unicode text, Google Ads).
{
  const EURO = String.fromCharCode(0x20ac);
  const RSQ = String.fromCharCode(0x2019);
  const cp = path.join(drafts, 'menu.csv');
  fs.writeFileSync(cp, Buffer.concat([Buffer.from('Name,Price,Note\r\nCaf'), Buffer.from([0xe9]), Buffer.from(','), Buffer.from([0x80]), Buffer.from('5,Bob'), Buffer.from([0x92]), Buffer.from('s pick\r\nTea,3,ok\r\n')]));
  const e = await edit({ file: cp, edits: [{ cell: 'B3', value: '4' }] });
  const out = e.isError ? text(e) : fs.readFileSync(e.data.file, 'utf8');
  report(out === `${BOM}Name,Price,Note\r\nCaf${String.fromCharCode(0xe9)},${EURO}5,Bob${RSQ}s pick\r\nTea,4,ok\r\n`, 'a Windows-1252 CSV keeps its € and ’', JSON.stringify(out));
  const tsv = path.join(drafts, 'kw.tsv');
  fs.writeFileSync(tsv, Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('Keyword\tVolume\r\nshoes, red\t100\r\n', 'utf16le')]));
  const e2 = await edit({ file: tsv, edits: [{ cell: 'B2', value: '200' }] });
  const out2 = e2.isError ? text(e2) : fs.readFileSync(e2.data.file, 'utf8');
  report(!e2.isError && e2.data.file.endsWith('.tsv') && out2 === `${BOM}Keyword\tVolume\r\nshoes, red\t200\r\n`, 'a UTF-16 TSV is read, and saved again as a tab-separated .tsv', `${e2.data?.file ?? ''} ${JSON.stringify(out2)}`);
}

// 6. Sums compared as Excel does (to 15 significant digits).
{
  const r = await create({ title: 'Recon', format: 'csv', sheets: [{ rows: [['Item', 'Amount'], ['A', '10.10'], ['B', '20.20'], ['Bank', '30.30'], ['Check', '=IF(SUM(B2:B3)=B4,"Balanced","Mismatch")']] }] });
  const out = fs.readFileSync(r.data.file, 'utf8');
  report(out.includes('Check,Balanced'), '10.10 + 20.20 equals 30.30', JSON.stringify(out));
}

// 7. A merged title row isn't taken for the headings.
{
  const ExcelJS = require('exceljs');
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet('Report');
  ws.getCell('A1').value = 'Quarterly report';
  ws.mergeCells('A1:C1');
  [['Item', 'Amount', 'Due'], ['Rent', 1200, 'Dec'], ['Phone', 45, 'Jan']].forEach((row, i) => row.forEach((v, j) => (ws.getCell(i + 2, j + 1).value = v)));
  const t = await readXlsx(Buffer.from(await wb.xlsx.writeBuffer()));
  report(t.includes('Columns (headings in row 2): A Item · B Amount · C Due'), 'headings under a merged title', one(t));
}

// 8. A CSV from elsewhere keeps its delimiter and the cells it had; cells typed in are still made inert.
{
  const f = path.join(drafts, 'eu.csv');
  fs.writeFileSync(f, "Name;Amount;Phone;Note\r\nA;1,50;+49 30 1234;-\r\nB;2,25;'0049;=1+1\r\n");
  const e = await edit({ file: f, edits: [{ cell: 'A2', value: 'Anna' }] });
  const out = e.isError ? text(e) : fs.readFileSync(e.data.file, 'utf8');
  report(out === `${BOM}Name;Amount;Phone;Note\r\nAnna;1,50;+49 30 1234;-\r\nB;2,25;'0049;=1+1\r\n`, 'untouched cells and the ; delimiter come back as they were', JSON.stringify(out));
  const e2 = await edit({ file: e.data.file, edits: [{ cell: 'D3', value: '@SUM(1)' }] });
  const out2 = e2.isError ? text(e2) : fs.readFileSync(e2.data.file, 'utf8');
  report(e2.data.file.endsWith('.csv') && out2.includes("B;2,25;'0049;'@SUM(1)") && out2.includes('+49 30 1234;-'), 'edited again, it still keeps them; a cell typed in that Excel would run is made inert', JSON.stringify(out2));
}

// 9. Control characters pasted into a slide don't reach its XML.
{
  const JSZip = require('jszip');
  const buf = await buildPptx('Deck', [{ title: `Q3${String.fromCharCode(7)} results`, bullets: [`one${String.fromCharCode(1)}`] }], {});
  const xml = await (await JSZip.loadAsync(buf)).file('ppt/slides/slide1.xml').async('string');
  report(!/[\u0000-\u0008]/.test(xml) && xml.includes('Q3 results'), 'a deck with a bell character in its text is valid XML');
}

// 10. A slide image that's gone since the deck was made doesn't stop every later edit.
{
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAIAAAABCAYAAAD0In+KAAAAEUlEQVR4nGP4z8DwHwQYYQwAMcAH+Y7ltX8AAAAASUVORK5CYII=', 'base64');
  const img = path.join(drafts, 'chart.png');
  fs.writeFileSync(img, png);
  const r = await create({ title: 'Deck', format: 'pptx', slides: [{ title: 'Chart', image: img }, { title: 'Next', bullets: ['B'] }] });
  fs.unlinkSync(img);
  const e = await edit({ file: r.data.documentId, edits: [{ find: 'Next', replace: 'Then' }] });
  report(!e.isError && /Slide 1's image chart\.png wasn't found, so it was left out/.test(text(e)), 'a deck whose picture is gone can still be changed', one(text(e)));
}

// 11. A cell in row 0 is refused, not a crash.
{
  const r = await create({ title: 'Cells', format: 'xlsx', sheets: [{ rows: [['Item', 'Amount'], ['A', '1']] }] });
  const e = await edit({ file: r.data.documentId, edits: [{ cell: 'A0', value: 'x' }] });
  report(e.isError && /isn't a cell like B3/.test(text(e)), 'cell A0 is refused', one(text(e)));
}

// Extensions Windows runs on a double-click are saved as text.
{
  const names = ['msc', 'diagcab', 'rdp', 'msu', 'py', 'pyw'].map((ext) => path.basename(saveMadeFile({ profileId: 'personal', title: 'Risky', ext, mime: 'application/octet-stream', data: Buffer.from('x'), text: '', folder: 'Risky' }).file));
  report(names.every((n) => n.endsWith('.txt')), 'msc, diagcab, rdp, msu and Python files are saved as .txt', names.join(', '));
}

// 12. code_run: a file renamed beside another of its name keeps that name in later runs (and a task saved before
// names were kept still finds its files).
{
  const a = path.join(drafts, 'a');
  const b = path.join(drafts, 'b');
  fs.mkdirSync(a, { recursive: true });
  fs.mkdirSync(b, { recursive: true });
  fs.writeFileSync(path.join(a, 'report.csv'), 'from a\n');
  fs.writeFileSync(path.join(b, 'report.csv'), 'from b\n');
  const show = `import os\nprint(sorted((n, open('in/' + n).read().strip()) for n in os.listdir('in')))`;
  let r = await run('code_run', { files: [path.join(a, 'report.csv'), path.join(b, 'report.csv')], code: show });
  const first = text(r);
  r = await run('code_run', { code: show });
  report(!r.isError && text(r).includes("('report (2).csv', 'from b')") && text(r).includes("('report.csv', 'from a')"), 'a later run has both files under the names they had', `${one(first)} / ${one(text(r))}`);
  state.codeFiles = [path.join(b, 'report.csv')];
  delete state.codeNames;
  r = await run('code_run', { code: show });
  report(!r.isError && text(r).includes("('report.csv', 'from b')"), 'a task saved with only file refs still finds its files', one(text(r)));
}

console.log(fails ? `\n${fails} FAILED` : '\nALL PASSED');
process.exit(fails ? 1 : 0);
