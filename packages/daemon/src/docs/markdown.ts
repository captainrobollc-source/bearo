import JSZip from 'jszip';

/**
 * Small Markdown reader shared by every export (Google Doc, Word, PDF, Canvas text entry).
 * Covers what drafts use: headings, paragraphs, lists, quotes, code, tables, rules, bold/italic/code/links.
 */

type Block =
  | { t: 'h'; level: number; text: string }
  | { t: 'p'; text: string }
  /** `start` is the source number of the first item (ordered lists keep it; 1 for bullets). */
  | { t: 'ul' | 'ol'; items: string[]; start: number }
  | { t: 'quote'; text: string }
  | { t: 'code'; text: string }
  | { t: 'table'; rows: string[][]; header: boolean }
  | { t: 'hr' };

/** A list item line: indentation, marker, the number of an ordered marker, content. */
const LIST_ITEM = /^(\s*)([-*+]|(\d{1,9})[.)])\s+(.*)$/;
const indentOf = (s: string) => s.replace(/\t/g, '    ').length;

export function parseBlocks(md: string): Block[] {
  const lines = md.replace(/\r\n?/g, '\n').split('\n');
  const out: Block[] = [];
  let para: string[] = [];
  const flush = () => {
    if (para.length) out.push({ t: 'p', text: para.join(' ').trim() });
    para = [];
  };
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const fence = line.match(/^(\s*)(```|~~~)/);
    if (fence) {
      flush();
      const buf: string[] = [];
      // Content loses the fence's own indentation (a fence inside a list item is indented with it).
      const indent = new RegExp(`^ {0,${fence[1]!.replace(/\t/g, '    ').length}}`);
      for (i++; i < lines.length && !lines[i]!.trim().startsWith(fence[2]!); i++) buf.push(lines[i]!.replace(indent, ''));
      out.push({ t: 'code', text: buf.join('\n') });
      continue;
    }
    if (!line.trim()) {
      flush();
      continue;
    }
    const h = line.match(/^(#{1,6})\s+(.*?)\s*#*\s*$/);
    if (h) {
      flush();
      out.push({ t: 'h', level: h[1]!.length, text: h[2]! });
      continue;
    }
    if (/^\s*([-*_])\s*(\1\s*){2,}$/.test(line)) {
      flush();
      out.push({ t: 'hr' });
      continue;
    }
    if (/^\s*\|.*\|\s*$/.test(line)) {
      flush();
      const rows: string[][] = [];
      let header = false;
      for (; i < lines.length && /^\s*\|.*\|\s*$/.test(lines[i]!); i++) {
        const cells = lines[i]!.trim().replace(/^\||\|$/g, '').split('|').map((c) => c.trim());
        if (cells.every((c) => /^:?-{2,}:?$/.test(c))) {
          header = rows.length === 1;
          continue;
        }
        rows.push(cells);
      }
      i--;
      // A separator line on its own is not a table.
      if (rows.length) out.push({ t: 'table', rows, header });
      continue;
    }
    if (/^\s*>/.test(line)) {
      flush();
      const buf: string[] = [];
      for (; i < lines.length && /^\s*>/.test(lines[i]!); i++) buf.push(lines[i]!.replace(/^\s*>\s?/, ''));
      i--;
      out.push({ t: 'quote', text: buf.join(' ') });
      continue;
    }
    const li = line.match(LIST_ITEM);
    if (li) {
      flush();
      const ordered = li[3] !== undefined;
      const base = indentOf(li[1]!);
      // Ordered items at another indentation (a nested list, or the parent list resuming) start a list of their own,
      // so every list keeps the numbers written in the source.
      const sameList = (m: RegExpMatchArray) => (m[3] !== undefined) === ordered && (!ordered || Math.abs(indentOf(m[1]!) - base) < 2);
      const items: string[] = [];
      for (; i < lines.length; i++) {
        const cur = lines[i]!;
        const m = cur.match(LIST_ITEM);
        if (m) {
          if (!sameList(m)) break;
          items.push(m[4]!);
          continue;
        }
        if (cur.trim()) {
          if (/^\s{2,}/.test(cur) && !/^\s*(```|~~~)/.test(cur) && items.length) {
            items[items.length - 1] += ` ${cur.trim()}`;
            continue;
          }
          break;
        }
        // A blank line: the list goes on when the next thing after the gap is another item of it ("loose" list).
        let j = i + 1;
        while (j < lines.length && !lines[j]!.trim()) j++;
        const next = j < lines.length ? lines[j]!.match(LIST_ITEM) : null;
        if (next && sameList(next)) {
          i = j - 1;
          continue;
        }
        break;
      }
      i--;
      out.push({ t: ordered ? 'ol' : 'ul', items, start: ordered ? Number(li[3]) : 1 });
      continue;
    }
    para.push(line.trim());
  }
  flush();
  return out;
}

const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

/** A link shared by every run of its text. */
interface Link {
  href: string;
  /** The link's visible text (all its runs joined). */
  text: string;
}

/** Inline Markdown as tokens: text with bold / italic / code / link flags. */
interface Run {
  text: string;
  b?: boolean;
  i?: boolean;
  code?: boolean;
  link?: Link;
}

/*
 * Inline parsing follows CommonMark's delimiter rules, a little stricter for `*`:
 * - `_` only opens/closes emphasis at a word boundary (snake_case_name, World_War_II stay as written);
 * - `*` never counts between two letters/digits (2*3*4) and never with a space on its inner side (a * b);
 * - bare http(s):// addresses are copied verbatim, nothing inside them is markup;
 * - link targets may contain balanced parentheses: [Mercury](https://en.wikipedia.org/wiki/Mercury_(planet));
 * - `\*`, `\_` and other backslash-escaped punctuation print the character itself.
 */
const ASCII_PUNCT = /[!-/:-@[-`{-~]/;
const PUNCT = /[\p{P}\p{S}]/u;
const SPACE = /\s/u;
const ALNUM = /[\p{L}\p{N}]/u;
const BARE_URL = /https?:\/\/[^\s<>]+/iy;
const AUTOLINK = /<((?:https?|mailto):[^\s<>]*)>/iy;
const BACKTICKS = /`+/y;

type Delim = { k: 'delim'; ch: '*' | '_'; n: number; orig: number; open: boolean; close: boolean };
type InlineNode = { k: 'runs'; runs: Run[] } | Delim | { k: 'em'; strong: boolean; kids: InlineNode[] };

/** The whole character (code point) just before / at a position, or a space at either end of the text. */
function charBefore(s: string, i: number): string {
  if (i <= 0) return ' ';
  const lo = s.charCodeAt(i - 1);
  return lo >= 0xdc00 && lo <= 0xdfff && i >= 2 ? s.slice(i - 2, i) : s[i - 1]!;
}
function charAt(s: string, i: number): string {
  if (i >= s.length) return ' ';
  return String.fromCodePoint(s.codePointAt(i)!);
}

/** Where a backtick run of exactly `len` starts, at or after `from` (-1 when none). */
function closingBackticks(src: string, from: number, len: number): number {
  const re = /`+/g;
  re.lastIndex = from;
  for (let m: RegExpExecArray | null; (m = re.exec(src)); ) if (m[0].length === len) return m.index;
  return -1;
}

/** GFM's rule for where a bare address ends: trailing punctuation and unmatched closing brackets are not part of it. */
function trimUrl(u: string): string {
  const count = (c: string) => u.split(c).length - 1;
  for (;;) {
    const last = u[u.length - 1]!;
    if (/[?!.,:;*_~'"]/.test(last)) u = u.slice(0, -1);
    else if (last === ')' && count(')') > count('(')) u = u.slice(0, -1);
    else if (last === ']' && count(']') > count('[')) u = u.slice(0, -1);
    else return u;
  }
}

const unescapeMd = (s: string) => s.replace(/\\([!-/:-@[-`{-~])/g, '$1');

/** `[text](target "title")` starting at `p` (which is `[`), or null when it isn't a well-formed link. */
function parseLink(src: string, p: number): { text: string; href: string; end: number } | null {
  let depth = 0;
  let q = p;
  for (; q < src.length; q++) {
    const ch = src[q]!;
    if (ch === '\\') {
      q++;
      continue;
    }
    if (ch === '`') {
      BACKTICKS.lastIndex = q;
      const len = BACKTICKS.exec(src)![0].length;
      const close = closingBackticks(src, q + len, len);
      q = close >= 0 ? close + len - 1 : q + len - 1;
      continue;
    }
    if (ch === '[') depth++;
    else if (ch === ']' && --depth === 0) break;
  }
  if (q >= src.length || src[q + 1] !== '(') return null;
  const text = src.slice(p + 1, q);
  let r = q + 2;
  while (src[r] === ' ' || src[r] === '\t') r++;
  let href: string;
  if (src[r] === '<') {
    const close = src.indexOf('>', r + 1);
    if (close < 0) return null;
    href = src.slice(r + 1, close);
    if (/[<\n]/.test(href)) return null;
    r = close + 1;
  } else {
    // A bare target: no spaces or control characters; parentheses must balance.
    const s = r;
    let parens = 0;
    for (; r < src.length; r++) {
      const ch = src[r]!;
      if (ch === '\\' && r + 1 < src.length && ASCII_PUNCT.test(src[r + 1]!)) {
        r++;
        continue;
      }
      if (ch <= ' ' || ch === '\u007f') break;
      if (ch === '(') {
        if (++parens > 32) return null;
      } else if (ch === ')') {
        if (parens === 0) break;
        parens--;
      }
    }
    if (parens !== 0) return null;
    href = src.slice(s, r);
  }
  // Optional title ("…", '…' or (…)), which is dropped.
  let t = r;
  while (src[t] === ' ' || src[t] === '\t') t++;
  if (t > r && (src[t] === '"' || src[t] === "'" || src[t] === '(')) {
    const closeCh = src[t] === '(' ? ')' : src[t]!;
    let u = t + 1;
    for (; u < src.length && src[u] !== closeCh; u++) if (src[u] === '\\') u++;
    if (u >= src.length) return null;
    r = u + 1;
    while (src[r] === ' ' || src[r] === '\t') r++;
  } else r = t;
  if (src[r] !== ')') return null;
  return { text, href: unescapeMd(href), end: r + 1 };
}

/** Can a run of `*` / `_` from s to e open and/or close emphasis? */
function flanking(src: string, s: number, e: number, ch: '*' | '_'): { open: boolean; close: boolean } {
  const before = charBefore(src, s);
  const after = charAt(src, e);
  const spaceB = SPACE.test(before);
  const spaceA = SPACE.test(after);
  const punctB = PUNCT.test(before);
  const punctA = PUNCT.test(after);
  const left = !spaceA && (!punctA || spaceB || punctB);
  const right = !spaceB && (!punctB || spaceA || punctA);
  if (ch === '*') {
    if (ALNUM.test(before) && ALNUM.test(after)) return { open: false, close: false };
    return { open: left, close: right };
  }
  return { open: left && (!right || punctB), close: right && (!left || punctA) };
}

function tokenize(src: string, links: boolean): InlineNode[] {
  const nodes: InlineNode[] = [];
  let buf = '';
  const pushText = () => {
    if (buf) nodes.push({ k: 'runs', runs: [{ text: buf }] });
    buf = '';
  };
  let p = 0;
  while (p < src.length) {
    const c = src[p]!;
    if (c === '\\' && p + 1 < src.length && ASCII_PUNCT.test(src[p + 1]!)) {
      buf += src[p + 1];
      p += 2;
      continue;
    }
    if (c === '`') {
      BACKTICKS.lastIndex = p;
      const len = BACKTICKS.exec(src)![0].length;
      const close = closingBackticks(src, p + len, len);
      if (close < 0) {
        buf += src.slice(p, p + len);
        p += len;
        continue;
      }
      pushText();
      let code = src.slice(p + len, close).replace(/\n/g, ' ');
      if (code.length > 2 && code.startsWith(' ') && code.endsWith(' ') && code.trim()) code = code.slice(1, -1);
      nodes.push({ k: 'runs', runs: [{ text: code, code: true }] });
      p = close + len;
      continue;
    }
    if (c === '[' && links) {
      const l = parseLink(src, p);
      if (l) {
        pushText();
        const href = l.href.trim();
        const inner = l.text.trim() ? runs(l.text, false) : [{ text: href }];
        // Empty or script targets keep the words and drop the link.
        const ok = href && !/^(?:javascript|vbscript|data):/i.test(href);
        const link: Link | undefined = ok ? { href, text: inner.map((r) => r.text).join('') } : undefined;
        nodes.push({ k: 'runs', runs: inner.map((r) => (link ? { ...r, link } : r)) });
        p = l.end;
        continue;
      }
    }
    if (c === '<') {
      AUTOLINK.lastIndex = p;
      const m = AUTOLINK.exec(src);
      if (m) {
        pushText();
        nodes.push({ k: 'runs', runs: [{ text: m[1]!, link: { href: m[1]!, text: m[1]! } }] });
        p += m[0].length;
        continue;
      }
    }
    if ((c === 'h' || c === 'H') && !ALNUM.test(charBefore(src, p))) {
      BARE_URL.lastIndex = p;
      const m = BARE_URL.exec(src);
      const url = m ? trimUrl(m[0]) : '';
      if (/^https?:\/\/./i.test(url)) {
        // Verbatim: underscores, asterisks and brackets in an address are never markup.
        buf += url;
        p += url.length;
        continue;
      }
    }
    if (c === '*' || c === '_') {
      pushText();
      let e = p;
      while (src[e] === c) e++;
      nodes.push({ k: 'delim', ch: c, n: e - p, orig: e - p, ...flanking(src, p, e, c) });
      p = e;
      continue;
    }
    buf += c;
    p++;
  }
  pushText();
  return nodes;
}

/** CommonMark's "process emphasis": pair closers with the nearest usable opener, innermost first. */
function processEmphasis(nodes: InlineNode[]): InlineNode[] {
  let i = 0;
  while (i < nodes.length) {
    const closer = nodes[i]!;
    if (closer.k !== 'delim' || !closer.close || !closer.n) {
      i++;
      continue;
    }
    let j = i - 1;
    for (; j >= 0; j--) {
      const o = nodes[j]!;
      if (o.k !== 'delim' || o.ch !== closer.ch || !o.open || !o.n) continue;
      // The "rule of 3" for runs that can both open and close.
      if ((o.close || closer.open) && (o.orig + closer.orig) % 3 === 0 && !(o.orig % 3 === 0 && closer.orig % 3 === 0)) continue;
      break;
    }
    if (j < 0) {
      i++;
      continue;
    }
    const opener = nodes[j] as Delim;
    const use = opener.n >= 2 && closer.n >= 2 ? 2 : 1;
    opener.n -= use;
    closer.n -= use;
    nodes.splice(j + 1, i - j - 1, { k: 'em', strong: use === 2, kids: nodes.slice(j + 1, i) });
    let c = j + 2;
    if (!opener.n) {
      nodes.splice(j, 1);
      c--;
    }
    if (!closer.n) nodes.splice(c, 1);
    i = c;
  }
  return nodes;
}

function flatten(nodes: InlineNode[], b: boolean, i: boolean, out: Run[]) {
  for (const n of nodes) {
    if (n.k === 'em') flatten(n.kids, b || n.strong, i || !n.strong, out);
    else {
      const list = n.k === 'delim' ? (n.n ? [{ text: n.ch.repeat(n.n) }] : []) : n.runs;
      for (const r of list) {
        const run: Run = { text: r.text };
        if (b || r.b) run.b = true;
        if (i || r.i) run.i = true;
        if (r.code) run.code = true;
        if (r.link) run.link = r.link;
        const prev = out[out.length - 1];
        if (prev && !prev.code && !run.code && prev.b === run.b && prev.i === run.i && prev.link === run.link) prev.text += run.text;
        else if (run.text) out.push(run);
      }
    }
  }
}

function runs(src: string, links = true): Run[] {
  const out: Run[] = [];
  flatten(processEmphasis(tokenize(src, links)), false, false, out);
  return out;
}

/** Is the link's address worth printing after its text in plain renderings? */
const showHref = (l: Link) => l.href.replace(/^mailto:/i, '') !== l.text;

function inlineHtml(src: string): string {
  const rs = runs(src);
  return rs
    .map((r, k) => {
      let h = esc(r.text);
      if (r.code) h = `<code>${h}</code>`;
      if (r.i) h = `<em>${h}</em>`;
      if (r.b) h = `<strong>${h}</strong>`;
      if (r.link && rs[k - 1]?.link !== r.link) h = `<a href="${esc(r.link.href)}">${h}`;
      if (r.link && rs[k + 1]?.link !== r.link) h += '</a>';
      return h;
    })
    .join('');
}

/** Inline Markdown as plain text; links read "text (address)". */
function plainInline(src: string): string {
  const rs = runs(src);
  return rs.map((r, k) => (r.link && rs[k + 1]?.link !== r.link && showHref(r.link) ? `${r.text} (${r.link.href})` : r.text)).join('');
}

export function mdToHtml(md: string, title?: string): string {
  const body = mdFragment(md);
  return `<!DOCTYPE html><html><head><meta charset="utf-8">${title ? `<title>${esc(title)}</title>` : ''}<style>
body{font-family:"Times New Roman",Times,serif;font-size:12pt;line-height:1.6;max-width:6.5in;margin:0 auto;color:#111}
h1,h2,h3,h4{font-family:inherit;line-height:1.25;margin:1.2em 0 .4em}h1{font-size:16pt;text-align:center}h2{font-size:14pt}h3{font-size:12pt}
p{margin:0 0 .8em}blockquote{margin:0 0 .8em 2em;font-style:italic}pre{font-family:Consolas,monospace;font-size:10pt;white-space:pre-wrap;background:#f4f4f4;padding:8px}
code{font-family:Consolas,monospace;font-size:10.5pt}table{border-collapse:collapse;margin:0 0 1em}td,th{border:1px solid #888;padding:4px 8px;vertical-align:top}
</style></head><body>
${body}
</body></html>`;
}

/** Just the HTML body (for Canvas text entry). */
export function mdFragment(md: string): string {
  return parseBlocks(md)
    .map((b) => {
      switch (b.t) {
        case 'h':
          return `<h${b.level}>${inlineHtml(b.text)}</h${b.level}>`;
        case 'p':
          return `<p>${inlineHtml(b.text)}</p>`;
        case 'ul':
        case 'ol':
          return `<${b.t}${b.t === 'ol' && b.start !== 1 ? ` start="${b.start}"` : ''}>${b.items.map((x) => `<li>${inlineHtml(x)}</li>`).join('')}</${b.t}>`;
        case 'quote':
          return `<blockquote>${inlineHtml(b.text)}</blockquote>`;
        case 'code':
          return `<pre><code>${esc(b.text)}</code></pre>`;
        case 'hr':
          return '<hr>';
        case 'table':
          return `<table>${b.rows
            .map((r, i) => `<tr>${r.map((c) => (b.header && i === 0 ? `<th>${inlineHtml(c)}</th>` : `<td>${inlineHtml(c)}</td>`)).join('')}</tr>`)
            .join('')}</table>`;
      }
    })
    .join('\n');
}

/** Plain text (for Canvas text boxes that want no markup, and previews). */
export function mdToText(md: string): string {
  return parseBlocks(md)
    .map((b) => {
      const plain = plainInline;
      switch (b.t) {
        case 'h':
          return plain(b.text).toUpperCase();
        case 'p':
        case 'quote':
          return plain(b.text);
        case 'ul':
          return b.items.map((x) => `• ${plain(x)}`).join('\n');
        case 'ol':
          return b.items.map((x, i) => `${b.start + i}. ${plain(x)}`).join('\n');
        case 'code':
          return b.text;
        case 'hr':
          return '———';
        case 'table':
          return b.rows.map((r) => r.map(plain).join('\t')).join('\n');
      }
    })
    .join('\n\n');
}

// ─── Word (.docx) ───────────────────────────────────────────────────────────

/** XML 1.0 forbids most C0 controls, U+FFFE/U+FFFF and unpaired surrogates; one of them makes Word refuse the file. */
const XML_ILLEGAL = /[\u0000-\u0008\u000B\u000C\u000E-\u001F￾￿]|[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;

const x = (s: string) => s.replace(XML_ILLEGAL, '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

/** Run content: text, with tabs as real <w:tab/> elements. */
const wText = (s: string) =>
  s
    .split('\t')
    .map((part) => (part ? `<w:t xml:space="preserve">${x(part)}</w:t>` : ''))
    .join('<w:tab/>');

/** One run. rPr children go in schema order: rFonts, b, i, color, sz, u. */
function wRun(text: string, o: { b?: boolean; i?: boolean; code?: boolean; link?: boolean }): string {
  const props =
    (o.code ? '<w:rFonts w:ascii="Consolas" w:hAnsi="Consolas"/>' : '') +
    (o.b ? '<w:b/>' : '') +
    (o.i ? '<w:i/>' : '') +
    (o.link ? '<w:color w:val="1F4E9A"/>' : '') +
    (o.code ? '<w:sz w:val="20"/>' : '') +
    (o.link ? '<w:u w:val="single"/>' : '');
  return `<w:r>${props ? `<w:rPr>${props}</w:rPr>` : ''}${wText(text)}</w:r>`;
}

function wRuns(src: string, force: { b?: boolean } = {}): string {
  const rs = runs(src);
  return rs
    .map((r, k) => {
      let out = wRun(r.text, { b: r.b || force.b, i: r.i, code: r.code, link: !!r.link });
      // A link's address follows its text once, after the link's last run.
      if (r.link && rs[k + 1]?.link !== r.link && showHref(r.link)) out += wRun(` (${r.link.href})`, { b: force.b, link: true });
      return out;
    })
    .join('');
}

const wP = (inner: string, style?: string, extra = '') => `<w:p>${style || extra ? `<w:pPr>${style ? `<w:pStyle w:val="${style}"/>` : ''}${extra}</w:pPr>` : ''}${inner}</w:p>`;

/** Text width of a Letter page with 1" margins, in twentieths of a point. */
const TEXT_WIDTH = 12240 - 2 * 1440;

export async function mdToDocx(md: string, title?: string): Promise<Buffer> {
  const body = parseBlocks(md)
    .map((b) => {
      switch (b.t) {
        case 'h':
          return wP(wRuns(b.text), b.level === 1 ? 'Title' : `Heading${Math.min(3, b.level - 1)}`);
        case 'p':
          return wP(wRuns(b.text), 'BodyText');
        case 'quote':
          return wP(wRuns(b.text), 'Quote');
        case 'ul':
        case 'ol':
          return b.items.map((it, i) => wP(`<w:r><w:t xml:space="preserve">${b.t === 'ul' ? '•' : `${b.start + i}.`}</w:t><w:tab/></w:r>${wRuns(it)}`, 'ListItem')).join('');
        case 'code':
          return b.text
            .split('\n')
            .map((l) => wP(`<w:r>${wText(l)}</w:r>`, 'Code'))
            .join('');
        case 'hr':
          return wP('', undefined, '<w:pBdr><w:bottom w:val="single" w:sz="6" w:space="1" w:color="999999"/></w:pBdr>');
        case 'table': {
          if (!b.rows.length) return '';
          const cols = Math.max(1, ...b.rows.map((r) => r.length));
          const border = '<w:tblBorders>' + ['top', 'left', 'bottom', 'right', 'insideH', 'insideV'].map((s) => `<w:${s} w:val="single" w:sz="4" w:color="888888"/>`).join('') + '</w:tblBorders>';
          const grid = `<w:tblGrid>${`<w:gridCol w:w="${Math.floor(TEXT_WIDTH / cols)}"/>`.repeat(cols)}</w:tblGrid>`;
          const rows = b.rows
            .map(
              (r, i) =>
                `<w:tr>${Array.from({ length: cols }, (_v, c) => `<w:tc><w:tcPr><w:tcW w:w="0" w:type="auto"/></w:tcPr>${wP(wRuns(r[c] ?? '', { b: b.header && i === 0 }), 'TableText')}</w:tc>`).join('')}</w:tr>`,
            )
            .join('');
          return `<w:tbl><w:tblPr><w:tblW w:w="5000" w:type="pct"/>${border}</w:tblPr>${grid}${rows}</w:tbl>${wP('')}`;
        }
      }
    })
    .join('');
  const doc = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><w:body>${body}<w:sectPr><w:pgSz w:w="12240" w:h="15840"/><w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440" w:header="720" w:footer="720" w:gutter="0"/></w:sectPr></w:body></w:document>`;
  const style = (id: string, name: string, ppr: string, rpr: string, basedOn = 'Normal') =>
    `<w:style w:type="paragraph" w:styleId="${id}"><w:name w:val="${name}"/><w:basedOn w:val="${basedOn}"/><w:qFormat/><w:pPr>${ppr}</w:pPr><w:rPr>${rpr}</w:rPr></w:style>`;
  const styles = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
<w:docDefaults><w:rPrDefault><w:rPr><w:rFonts w:ascii="Times New Roman" w:hAnsi="Times New Roman" w:eastAsia="Times New Roman" w:cs="Times New Roman"/><w:sz w:val="24"/><w:szCs w:val="24"/><w:lang w:val="en-US"/></w:rPr></w:rPrDefault><w:pPrDefault><w:pPr><w:spacing w:after="0" w:line="240" w:lineRule="auto"/></w:pPr></w:pPrDefault></w:docDefaults>
<w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/><w:qFormat/></w:style>
${style('BodyText', 'Body Text', '<w:spacing w:after="0" w:line="480" w:lineRule="auto"/><w:ind w:firstLine="720"/>', '')}
${style('Title', 'Title', '<w:spacing w:before="0" w:after="240"/><w:jc w:val="center"/>', '<w:b/><w:sz w:val="28"/>')}
${style('Heading1', 'heading 1', '<w:keepNext/><w:spacing w:before="240" w:after="120"/>', '<w:b/><w:sz w:val="26"/>')}
${style('Heading2', 'heading 2', '<w:keepNext/><w:spacing w:before="200" w:after="100"/>', '<w:b/><w:sz w:val="24"/>')}
${style('Heading3', 'heading 3', '<w:keepNext/><w:spacing w:before="160" w:after="80"/>', '<w:b/><w:i/><w:sz w:val="24"/>')}
${style('Quote', 'Quote', '<w:spacing w:after="160" w:line="360" w:lineRule="auto"/><w:ind w:left="720" w:right="720"/>', '<w:i/>')}
${style('ListItem', 'List Item', '<w:tabs><w:tab w:val="left" w:pos="720"/></w:tabs><w:spacing w:after="80" w:line="360" w:lineRule="auto"/><w:ind w:left="720" w:hanging="360"/>', '')}
${style('Code', 'Code', '<w:shd w:val="clear" w:color="auto" w:fill="F2F2F2"/><w:spacing w:after="0"/>', '<w:rFonts w:ascii="Consolas" w:hAnsi="Consolas"/><w:sz w:val="20"/>')}
${style('TableText', 'Table Text', '<w:spacing w:before="40" w:after="40"/>', '<w:sz w:val="22"/>')}
</w:styles>`;
  const zip = new JSZip();
  zip.file(
    '[Content_Types].xml',
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/><Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/><Override PartName="/docProps/core.xml" ContentType="application/vnd.openxmlformats-package.core-properties+xml"/></Types>`,
  );
  zip.file(
    '_rels/.rels',
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties" Target="docProps/core.xml"/></Relationships>`,
  );
  zip.file(
    'word/_rels/document.xml.rels',
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/></Relationships>`,
  );
  zip.file(
    'docProps/core.xml',
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:dcterms="http://purl.org/dc/terms/" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance"><dc:title>${x(title ?? '')}</dc:title><dcterms:created xsi:type="dcterms:W3CDTF">${new Date().toISOString().replace(/\.\d+Z$/, 'Z')}</dcterms:created></cp:coreProperties>`,
  );
  zip.file('word/document.xml', doc);
  zip.file('word/styles.xml', styles);
  return zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' });
}
