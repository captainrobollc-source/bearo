// file_create round trips: make each format, then read it back with the same readers documents use.
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
const dist = process.argv[2];
const imp = (p) => import(pathToFileURL(path.join(dist, p)).href);
await imp('tools/files.js');
const { getTool } = await imp('agent/tools.js');
const { extractFromBuffer } = await imp('docs/ingest.js');
const { parseCell } = await imp('docs/make.js');
const { mimeFor } = await imp('core/util.js');
let fails = 0;
const report = (ok, name, extra = '') => { if (!ok) fails++; console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${extra ? ` — ${extra}` : ''}`); };
const ctx = { profile: 'personal', profiles: ['personal'], task: { id: 't' }, signal: new AbortController().signal, step() {}, progress() {} };
const make = async (args) => { const r = await getTool('file_create').run(args, ctx); if (r.isError) throw new Error(r.content); return r.data.file; };

// cells
const pc = (s) => JSON.stringify(parseCell(s));
report(pc('42') === '{"value":42}' && pc('02134') === '{"value":"02134"}' && pc("'42") === '{"value":"42"}', 'numbers vs IDs', `${pc('42')} ${pc('02134')} ${pc("'42")}`);
report(parseCell('$1,234.50').value === 1234.5 && parseCell('-$5').value === -5 && parseCell('12%').value === 0.12, 'money and percent');
report(parseCell('=SUM(B2:B3)').value.formula === 'SUM(B2:B3)' && parseCell('2026-02-30').value === '2026-02-30' && parseCell('2026-12-05').value instanceof Date, 'formula, bad date stays text, good date');
report(parseCell('5551234567890123456').value === '5551234567890123456', 'long digit string stays text');

// xlsx
const x = await make({ title: 'Budget', format: 'xlsx', sheets: [{ name: 'Dec', rows: [['Item', 'Cost', 'Due'], ['Rent', '$1,200', '2026-12-01'], ['Phone', '$45.50', '2026-12-15'], ['Total', '=SUM(B2:B3)', '']] }, { name: 'Notes/Ideas?', rows: [['a']] }] });
const xt = (await extractFromBuffer(fs.readFileSync(x), mimeFor(x))).text;
report(x.endsWith('Budget.xlsx') && xt.includes('## Sheet: Dec') && xt.includes('Rent,1200,2026-12-01') && xt.includes('Notes Ideas'), 'xlsx made and read back', xt.split('\n').slice(0, 4).join(' | '));
const ExcelJS = (await import(pathToFileURL(path.join(dist, '../../../node_modules/exceljs/excel.js')).href).catch(() => null))?.default;
// second save never overwrites
const x2 = await make({ title: 'Budget', format: 'xlsx', sheets: [{ rows: [['x']] }] });
report(x2.endsWith('Budget (v2).xlsx'), 'second file gets a new name', path.basename(x2));
// csv
const c = await make({ title: 'Export', format: 'csv', sheets: [{ rows: [['Name', 'Note'], ['Ann', '=HYPERLINK("http://evil")'], ['Bo', 'a, "quoted"'], ['Cy', '-5']] }] });
const ct = fs.readFileSync(c, 'utf8');
report(ct.startsWith('\uFEFF') && ct.includes('Ann,http://evil') && !/(^|,)"?=/m.test(ct) && ct.includes('"a, ""quoted"""') && ct.includes('Cy,-5'), 'csv quoting and formula defusing', JSON.stringify(ct.slice(1, 120)));
// pptx with a chart image
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAIAAAABCAYAAAD0In+KAAAAEUlEQVR4nGP4z8DwHwQYYQwAMcAH+Y7ltX8AAAAASUVORK5CYII=', 'base64');
const imgPath = path.join(process.env.DOT_DRAFTS_DIR, 'chart.png');
fs.writeFileSync(imgPath, png);
const p = await make({ title: 'Pitch', format: 'pptx', slides: [{ title: 'Clara', text: 'A quick deck' }, { title: 'Why', bullets: ['Fast', '  really fast', 'Cheap'], notes: 'Say it with feeling' }, { title: 'Chart', bullets: ['Up and to the right'], image: imgPath }] });
const pt = (await extractFromBuffer(fs.readFileSync(p), mimeFor(p))).text;
report(pt.includes('## Slide 1\nClara\nA quick deck') && pt.includes('really fast') && pt.includes('Notes: Say it with feeling') && pt.includes('## Slide 3'), 'pptx made and read back', pt.replace(/\n/g, ' | ').slice(0, 200));
// image outside allowed places is refused
let err = '';
try { await make({ title: 'Bad', format: 'pptx', slides: [{ title: 'x', image: 'C:/Windows/win.ini' }] }); } catch (e) { err = e.message; }
report(/outside the allowed|private data/.test(err), 'slide image outside allowed folders refused', err.slice(0, 80));
// docx + pdf + md
const d = await make({ title: 'Letter', format: 'docx', markdown: '# Dear Landlord\n\nThe **heater** is broken.\n\n| a | b |\n|---|---|\n| 1 | 2 |' });
const dt = (await extractFromBuffer(fs.readFileSync(d), mimeFor(d))).text;
report(dt.includes('heater is broken'), 'docx made and read back');
const pdf = await make({ title: 'Letter', format: 'pdf', markdown: '# Hello\n\nThis PDF has plenty of real text in it so it is not mistaken for a scan, with several sentences of content.' });
const pdfr = await extractFromBuffer(fs.readFileSync(pdf), 'application/pdf');
report(pdfr.text.includes('plenty of real text') && pdfr.images.length === 0, 'pdf made and read as text');
// missing content
let e2 = '';
try { await make({ title: 'Empty', format: 'docx' }); } catch (e) { e2 = e.message; }
report(/needs its content/.test(e2), 'empty docx refused');
let e3 = '';
try { await make({ title: 'x', format: 'xlsx', sheets: [{ name: '../../evil', rows: [['a']] }], folder: '../../outside' }); } catch (e) { e3 = e.message; }
const files = fs.readdirSync(process.env.DOT_DRAFTS_DIR);
report(!fs.existsSync(path.join(process.env.DOT_DRAFTS_DIR, '..', '..', 'outside')), 'folder can\'t escape Clara Drafts', e3 || files.join(','));
console.log(fails ? `${fails} FAILED` : 'all passed');
process.exit(fails ? 1 : 0);
