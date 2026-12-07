// A "scanned" PDF (its text is a picture) comes back as page images; a typed one as text.
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { createRequire } from 'node:module';
const dist = process.argv[2];
const imp = (p) => import(pathToFileURL(path.join(dist, p)).href);
const { chromium } = createRequire(path.join(dist, 'index.js'))('playwright-core');
const { extractFromBuffer } = await imp('docs/ingest.js');
const b = await chromium.launch({ channel: 'chrome', headless: true });
const page = await b.newPage();
await page.setContent(`<canvas id=c width=800 height=1000></canvas><canvas id=d width=800 height=1000 style="page-break-before:always"></canvas><script>
for (const id of ['c','d']) { const x=document.getElementById(id).getContext('2d'); x.fillStyle='#fff'; x.fillRect(0,0,800,1000); x.fillStyle='#000'; x.font='40px serif';
x.fillText(id==='c'?'INVOICE 4471':'PAGE TWO TOTAL $88.20',60,120); x.fillText('Due December 30, 2026',60,200); }</script>`);
const pdf = await page.pdf({ format: 'Letter' });
await b.close();
const t0 = Date.now();
const r = await extractFromBuffer(pdf, 'application/pdf');
console.log(`${r.images.length === 2 && r.images[0].mime === 'image/jpeg' && r.images[0].data.length > 5000 ? 'ok  ' : 'FAIL'} scanned PDF -> ${r.images.length} page images (${Math.round(r.images[0]?.data.length * 0.75 / 1024)} KB first) in ${Date.now() - t0}ms; text: ${JSON.stringify(r.text)}`);
fs.writeFileSync(path.join(process.argv[3], 'page1.jpg'), Buffer.from(r.images[0].data, 'base64'));
let err = '';
try { await extractFromBuffer(Buffer.from('not a heic'), 'image/heic'); } catch (e) { err = e.message; }
console.log(`${err ? 'ok  ' : 'FAIL'} bad HEIC gives an error: ${err.slice(0, 80)}`);
const svg = await extractFromBuffer(Buffer.from('<svg/>'), 'image/svg+xml');
console.log(`${!svg.images.length ? 'ok  ' : 'FAIL'} svg not sent to vision`);
