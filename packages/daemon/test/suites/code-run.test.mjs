// code_run: real work (pandas, charts, Excel/Word files), and everything the sandbox must refuse.
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
const dist = process.argv[2];
const imp = (p) => import(pathToFileURL(path.join(dist, p)).href);
await imp('tools/code.js');
const { getTool } = await imp('agent/tools.js');
let fails = 0;
const report = (ok, name, extra = '') => { if (!ok) fails++; console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${extra ? ` — ${extra}` : ''}`); };
const ctx = { profile: 'personal', profiles: ['personal'], task: { id: 't' }, signal: new AbortController().signal, step() {}, progress() {} };
const run = async (a) => { const t0 = Date.now(); const r = await getTool('code_run').run(a, ctx); const text = typeof r.content === 'string' ? r.content : r.content.find((p) => p.type === 'text').text; return { r, text, ms: Date.now() - t0, images: typeof r.content === 'string' ? 0 : r.content.filter((p) => p.type === 'image').length }; };

const csv = path.join(process.env.DOT_DRAFTS_DIR, 'spend.csv');
fs.writeFileSync(csv, 'date,category,amount\n2026-11-01,food,12.5\n2026-11-02,rent,1200\n2026-11-03,food,30\n2026-11-09,fun,45\n');
{
  const { r, text, ms, images } = await run({ files: [csv], code: `import pandas as pd, matplotlib.pyplot as plt
df = pd.read_csv('in/spend.csv')
t = df.groupby('category').amount.sum().sort_values()
print(t.to_string())
t.plot(kind='barh', title='Spend by category')
t.sum()` });
  report(!r.isError && /rent\s+1200/.test(text) && text.includes('1287.5') && images === 1 && /figure-1\.png/.test(text), 'pandas on a handed-in CSV + auto-saved chart', `${ms}ms`);
}
{
  const { r, text } = await run({ code: `from openpyxl import Workbook
wb = Workbook(); ws = wb.active; ws.append(['a','b']); ws.append([1,'=A2*2']); wb.save('out/calc.xlsx')
import docx
d = docx.Document(); d.add_heading('Report', 0); d.add_paragraph('Hello'); d.save('out/report.docx')
from fpdf import FPDF
p = FPDF(); p.add_page(); p.set_font('helvetica', size=14); p.cell(text='PDF from fpdf2'); p.output('out/f.pdf')
print('made')` });
  report(!r.isError && /calc\.xlsx/.test(text) && /report\.docx/.test(text) && /f\.pdf/.test(text), 'openpyxl, python-docx and fpdf2 files saved', text.split('\n').slice(-3).join(' | '));
}
{
  const { r, text } = await run({ code: `import sympy as sp\nx = sp.symbols('x')\nsp.solve(x**2 - 5*x + 6, x)` });
  report(!r.isError && text.includes('[2, 3]'), 'sympy result returned');
}
// refusals
{
  const { text } = await run({ code: `import js\nawait js.fetch('https://example.com')` });
  report(/net access|NotCapable/.test(text), 'internet refused', text.split('\n').find((l) => /Capable|access/.test(l))?.slice(0, 100));
}
{
  const tok = path.resolve(dist, '..', '..', '..', 'data', 'session.token').replace(/\\/g, '/');
  const code = ['import js', `print(js.Function('return Deno.readTextFileSync("${tok}")')())`].join(String.fromCharCode(10));
  const { text } = await run({ code });
  report(/read access|NotCapable/.test(text) && !/[a-f0-9]{40}/.test(text), "Clara's token can't be read", text.split('\n').find((l) => /Capable|access/.test(l))?.slice(0, 100));
}
{
  const { text } = await run({ code: `import js\nprint(js.Function('return Deno.env.toObject()')())` });
  report(/env access|NotCapable/.test(text), 'environment refused');
}
{
  const { text } = await run({ code: `import js\njs.Function('return new Deno.Command("C:/Windows/System32/cmd.exe").outputSync()')()` });
  report(/run access|NotCapable/.test(text), 'programs refused');
}
{
  const { text } = await run({ code: `import os\nprint(os.listdir('/'))\nopen('C:/Windows/win.ini').read()` });
  report(/FileNotFoundError|No such file/.test(text), "Python's own open() sees no host files");
}
{
  const { text } = await run({ code: `import requests` });
  report(/isn't installed in the sandbox/.test(text) && /Available: /.test(text), 'missing library explained', text.split('\n')[1]?.slice(0, 90));
}
{
  const { r, text, ms } = await run({ code: `while True: pass`, timeout_seconds: 5 });
  report(r.isError && /time limit/.test(text) && ms < 9000, 'infinite loop stopped at the limit', `${ms}ms`);
}
{
  const { text } = await run({ code: `def f(:\n  pass` });
  report(/SyntaxError/.test(text) && !/_pyodide/.test(text), 'syntax error shown without sandbox noise', text.split('\n').slice(0, 2).join(' | '));
}
{
  const { text } = await run({ code: `for i in range(10**6): print('x'*50)` });
  report(text.length < 25_000, 'huge output capped', `${text.length} chars`);
}
const saved = fs.readdirSync(path.join(process.env.DOT_DRAFTS_DIR, 'Code output'));
report(saved.includes('calc.xlsx') && saved.includes('figure-1.png'), 'outputs in Clara Drafts\Code output', saved.join(', '));
console.log(fails ? `${fails} FAILED` : 'all passed');
process.exit(fails ? 1 : 0);
