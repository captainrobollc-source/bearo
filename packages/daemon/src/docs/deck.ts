/**
 * PowerPoint decks from structured slides: a colour theme, a layout for each slide (worked out from what the slide
 * holds when it isn't named), native charts PowerPoint can edit, and text sized to fill its box without spilling out.
 */
import { loadImage, type LoadedImage } from './image.js';

export interface ChartSpec {
  /** column (default), bar (horizontal), line, area, pie, doughnut or radar. */
  type?: string;
  title?: string;
  labels?: string[];
  series?: Array<{ name?: string; values?: number[]; color?: string }>;
  /** Shown after each value: "%", " h", "k". */
  unit?: string;
  /** Shown before each value: "$". */
  prefix?: string;
  stacked?: boolean;
}

export interface SlideSpec {
  layout?: string;
  title?: string;
  text?: string;
  bullets?: string[];
  notes?: string;
  /** An image file (already checked to be one Clara may read). */
  image?: string;
  caption?: string;
  chart?: ChartSpec;
  stats?: Array<{ value?: string; label?: string }>;
  columns?: Array<{ heading?: string; bullets?: string[]; text?: string }>;
  table?: string[][];
  /** Who said the quote, on a quote slide. */
  by?: string;
}

export interface DeckLook {
  theme?: string;
  /** A brand colour as hex ("#C8792B"), replacing the theme's accent. */
  accent?: string;
}

interface Theme {
  bg: string;
  ink: string;
  muted: string;
  accent: string;
  /** Card and panel fill. */
  soft: string;
  line: string;
  /** Title-slide background, and its text colours. */
  hero: string;
  heroInk: string;
  heroMuted: string;
  /** Text on the accent colour. */
  onAccent: string;
  head: string;
  body: string;
  /** Chart series colours, the accent first. */
  palette: string[];
}

export const THEMES: Record<string, Theme> = {
  light: { bg: 'FFFFFF', ink: '1F2937', muted: '6B7280', accent: '2563EB', soft: 'EEF3FD', line: 'E5E7EB', hero: '1E3A8A', heroInk: 'FFFFFF', heroMuted: 'BFD0F5', onAccent: 'FFFFFF', head: 'Calibri', body: 'Calibri', palette: ['2563EB', 'F59E0B', '10B981', 'EF4444', '8B5CF6', '0EA5E9'] },
  dark: { bg: '0F172A', ink: 'F1F5F9', muted: '94A3B8', accent: '38BDF8', soft: '1E293B', line: '334155', hero: '020617', heroInk: 'FFFFFF', heroMuted: '94A3B8', onAccent: '0F172A', head: 'Calibri', body: 'Calibri', palette: ['38BDF8', 'F472B6', 'FBBF24', '34D399', 'A78BFA', 'FB923C'] },
  bold: { bg: 'FFFFFF', ink: '111827', muted: '4B5563', accent: 'E11D48', soft: 'FFE4E8', line: 'E5E7EB', hero: 'E11D48', heroInk: 'FFFFFF', heroMuted: 'FFE4E8', onAccent: 'FFFFFF', head: 'Arial', body: 'Arial', palette: ['E11D48', '111827', 'F59E0B', '0EA5E9', '10B981', '8B5CF6'] },
  warm: { bg: 'FFF8F1', ink: '3B2A20', muted: '7C6656', accent: 'C2410C', soft: 'FCE9D9', line: 'EAD9C8', hero: '7C2D12', heroInk: 'FFF8F1', heroMuted: 'F6C9A8', onAccent: 'FFFFFF', head: 'Georgia', body: 'Calibri', palette: ['C2410C', '4D7C0F', 'B45309', '1D4ED8', '9D174D', '0F766E'] },
  fresh: { bg: 'F6FBF8', ink: '12352A', muted: '5B7A6E', accent: '059669', soft: 'DDF3EA', line: 'D3E7DE', hero: '064E3B', heroInk: 'FFFFFF', heroMuted: 'A7F3D0', onAccent: 'FFFFFF', head: 'Calibri', body: 'Calibri', palette: ['059669', 'F59E0B', '0EA5E9', 'E11D48', '7C3AED', '84CC16'] },
  minimal: { bg: 'FFFFFF', ink: '111111', muted: '6B6B6B', accent: '111111', soft: 'F2F2F2', line: 'E5E5E5', hero: 'FFFFFF', heroInk: '111111', heroMuted: '6B6B6B', onAccent: 'FFFFFF', head: 'Calibri', body: 'Calibri', palette: ['111111', '9CA3AF', '2563EB', 'DC2626', '059669', 'D97706'] },
};
export const THEME_NAMES = Object.keys(THEMES);
export const LAYOUTS = ['title', 'section', 'bullets', 'cards', 'stats', 'columns', 'chart', 'table', 'quote', 'image'] as const;

export const MAX_SLIDES = 60;

const HEX = /^#?([0-9a-f]{6})$/i;
const hex = (c: string | undefined) => (c && HEX.test(c.trim()) ? c.trim().replace('#', '').toUpperCase() : null);
const rgb = (c: string) => [0, 2, 4].map((i) => parseInt(c.slice(i, i + 2), 16));
/** `a` moved `t` of the way to `b`. */
const mix = (a: string, b: string, t: number) =>
  rgb(a)
    .map((v, i) => Math.round(v + (rgb(b)[i]! - v) * t).toString(16).padStart(2, '0'))
    .join('')
    .toUpperCase();
const light = (c: string) => {
  const [r, g, b] = rgb(c).map((v) => v / 255);
  return 0.2126 * r! + 0.7152 * g! + 0.0722 * b! > 0.6;
};

export function themeFor(look: DeckLook = {}): Theme {
  const base = THEMES[(look.theme ?? '').toLowerCase()] ?? THEMES.light!;
  const accent = hex(look.accent);
  if (!accent) return base;
  const dark = !light(base.bg);
  return {
    ...base,
    accent,
    soft: mix(accent, base.bg, dark ? 0.82 : 0.9),
    hero: base === THEMES.minimal ? base.hero : base === THEMES.bold ? accent : dark ? base.hero : mix(accent, '000000', 0.45),
    heroMuted: base === THEMES.minimal ? base.heroMuted : mix(accent, 'FFFFFF', 0.7),
    onAccent: light(accent) ? '111111' : 'FFFFFF',
    palette: [accent, ...base.palette.slice(1)],
  };
}

// ─── text fitting ───────────────────────────────────────────────────────────

/** Lines `text` wraps to at `perLine` characters a line, breaking between words. */
function wrapLines(text: string, perLine: number): number {
  let lines = 1;
  let cur = 0;
  for (const word of text.split(/\s+/).filter(Boolean)) {
    if (cur && cur + 1 + word.length > perLine) {
      lines++;
      cur = word.length;
    } else cur += (cur ? 1 : 0) + word.length;
    while (cur > perLine) {
      lines++;
      cur -= perLine;
    }
  }
  return lines;
}

/**
 * The biggest font size (points) at which these paragraphs fit a w×h inch box, from `max` down to `min`. An average
 * character is taken as about half the font size wide, a little on the safe side for Calibri and Arial.
 */
export function fitSize(paras: string[], w: number, h: number, max: number, min = 12, lineH = 1.2, gap = 0.5): number {
  for (let size = max; size > min; size--) {
    const perLine = Math.max(6, Math.floor(((w - 0.15) * 72) / (size * 0.52)));
    const lines = paras.reduce((n, p) => n + wrapLines(p, perLine), 0);
    if (lines * size * lineH + Math.max(0, paras.length - 1) * size * gap <= h * 72) return size;
  }
  return min;
}

/** How tall (inches) these paragraphs are at `size` in a box `w` inches wide. */
export function textHeight(paras: string[], w: number, size: number, lineH = 1.2, gap = 0.5): number {
  const perLine = Math.max(6, Math.floor(((w - 0.15) * 72) / (size * 0.52)));
  const lines = paras.reduce((n, p) => n + wrapLines(p, perLine), 0);
  return (lines * size * lineH + Math.max(0, paras.length - 1) * size * gap) / 72;
}

// ─── layouts ────────────────────────────────────────────────────────────────

type Pres = InstanceType<(typeof import('pptxgenjs'))['default']>;
type Slide = ReturnType<Pres['addSlide']>;
interface Box {
  x: number;
  y: number;
  w: number;
  h: number;
}

const W = 13.33;
const H = 7.5;
/** Where a content slide's body goes, under its title. */
const BODY: Box = { x: 0.6, y: 1.75, w: W - 1.2, h: 5.1 };
const MARGIN = 4;
const none = { type: 'none' as const };

const clean = (s: unknown) =>
  String(s ?? '')
    .replace(/\s+/g, ' ')
    .trim();
const bulletList = (b: string[] | undefined) => (b ?? []).filter((x) => String(x ?? '').trim()).map(String);

/** Which layout a slide gets: the one it names, else what it holds says. */
export function layoutOf(sl: SlideSpec, index: number): (typeof LAYOUTS)[number] {
  const named = String(sl.layout ?? '').toLowerCase();
  if ((LAYOUTS as readonly string[]).includes(named)) return named as (typeof LAYOUTS)[number];
  if (sl.chart?.series?.length) return 'chart';
  if (sl.stats?.length) return 'stats';
  if (sl.columns?.length) return 'columns';
  if (sl.table?.length) return 'table';
  if (sl.by) return 'quote';
  const bullets = bulletList(sl.bullets);
  if (sl.image && !bullets.length && !(sl.text ?? '').trim()) return 'image';
  if (!bullets.length && !sl.image && (sl.text ?? '').length < 200) return index === 0 ? 'title' : 'section';
  return 'bullets';
}

function heading(s: Slide, title: string, th: Theme) {
  const t = clean(title);
  if (t) {
    s.addText(t, { x: 0.6, y: 0.35, w: W - 1.2, h: 1.0, fontSize: fitSize([t], W - 1.2, 1.0, 32, 20, 1.1), bold: true, color: th.ink, fontFace: th.head, valign: 'bottom', margin: MARGIN, fit: 'shrink' });
  }
  s.addShape('rect', { x: 0.65, y: 1.43, w: 0.9, h: 0.07, fill: { color: th.accent }, line: none });
}

/** A bullet list sized to fill its box; "  " before a point makes it a sub-point. */
function bulletsIn(s: Slide, items: string[], box: Box, th: Theme, max = items.length <= 3 ? 32 : 28) {
  const paras = items.map((b) => {
    const indent = Math.min(2, Math.floor((b.match(/^\s*/)?.[0].length ?? 0) / 2));
    return { indent, text: clean(b).replace(/^[-*•]\s+/, '') };
  });
  const size = fitSize(
    paras.map((p) => `${'    '.repeat(p.indent)}xx ${p.text}`),
    box.w,
    box.h,
    max,
    12,
    1.2,
    items.length <= 4 ? 0.9 : 0.55,
  );
  s.addText(
    paras.map((p) => ({ text: p.text, options: { bullet: { indent: Math.round(size * 1.1) }, indentLevel: p.indent, breakLine: true, fontSize: p.indent ? Math.max(12, size - 3) : size, color: p.indent ? th.muted : th.ink } })),
    { ...box, fontFace: th.body, color: th.ink, valign: 'top', paraSpaceAfter: Math.round(size * (items.length <= 4 ? 0.9 : 0.55)), margin: MARGIN, fit: 'shrink' },
  );
}

function paragraphIn(s: Slide, text: string, box: Box, th: Theme, max = 26, opts: Record<string, unknown> = {}) {
  const t = String(text).trim();
  const paras = t.split(/\n+/).map(clean).filter(Boolean);
  s.addText(t, { ...box, fontSize: fitSize(paras, box.w, box.h, max, 12, 1.25), color: th.ink, fontFace: th.body, valign: 'top', margin: MARGIN, fit: 'shrink', paraSpaceAfter: 8, ...opts });
}

function imageIn(s: Slide, img: LoadedImage, box: Box) {
  const scale = Math.min(box.w / img.w, box.h / img.h);
  const w = img.w * scale;
  const h = img.h * scale;
  s.addImage({ data: `data:${img.mime};base64,${img.data.toString('base64')}`, x: box.x + (box.w - w) / 2, y: box.y + (box.h - h) / 2, w, h });
}

/** "Heading: the detail" (or "Heading — detail") as its two parts; null when the point doesn't start with a short heading. */
function splitPoint(p: string): { head: string; rest: string } | null {
  const m = clean(p).match(/^(.{2,48}?)\s*(?::|—|–| - )\s+(.{3,})$/);
  return m && !/[.!?]$/.test(m[1]!) ? { head: m[1]!, rest: m[2]! } : null;
}

/** Points as numbered cards in a row (up to 4) or a grid. */
function cardsIn(s: Slide, items: string[], box: Box, th: Theme) {
  const n = items.length;
  const cols = n <= 4 ? n : n <= 6 ? 3 : 4;
  const rows = Math.ceil(n / cols);
  const gap = 0.3;
  const cw = (box.w - gap * (cols - 1)) / cols;
  const most = (box.h - gap * (rows - 1)) / rows;
  const parts = items.map((it) => splitPoint(it) ?? { head: '', rest: clean(it) });
  const paras = (p: { head: string; rest: string }) => [p.head ? `${p.head} ${p.head}` : '', p.rest].filter(Boolean);
  const size = Math.min(...parts.map((p) => fitSize(paras(p), cw - 0.6, most - 1.25, 24, 11, 1.2, 0.4)));
  // Cards as tall as their words need (but not stubby), the row centred in the space.
  const need = Math.max(...parts.map((p) => textHeight(paras(p), cw - 0.6, size, 1.2, 0.4))) + 1.5;
  const ch = Math.min(most, Math.max(2.6, need));
  const textBox = { w: cw - 0.6, h: ch - 1.25 };
  const top = box.y + Math.max(0, (box.h - (ch * rows + gap * (rows - 1))) / 2.5);
  parts.forEach((p, i) => {
    const x = box.x + (i % cols) * (cw + gap);
    const y = top + Math.floor(i / cols) * (ch + gap);
    s.addShape('roundRect', { x, y, w: cw, h: ch, fill: { color: th.soft }, line: none, rectRadius: 0.12 });
    s.addShape('ellipse', { x: x + 0.3, y: y + 0.3, w: 0.55, h: 0.55, fill: { color: th.accent }, line: none });
    s.addText(String(i + 1), { x: x + 0.3, y: y + 0.3, w: 0.55, h: 0.55, fontSize: 16, bold: true, color: th.onAccent, align: 'center', valign: 'middle', fontFace: th.head, margin: 0 });
    const runs = p.head
      ? [
          { text: p.head, options: { bold: true, fontSize: size + 2, color: th.ink, breakLine: true } },
          { text: p.rest, options: { fontSize: size, color: th.muted } },
        ]
      : [{ text: p.rest, options: { fontSize: size, color: th.ink } }];
    s.addText(runs, { x: x + 0.3, y: y + 1.05, w: textBox.w, h: textBox.h, valign: 'top', fontFace: th.body, margin: MARGIN, paraSpaceAfter: 6, fit: 'shrink' });
  });
}

function statsIn(s: Slide, stats: NonNullable<SlideSpec['stats']>, text: string, box: Box, th: Theme) {
  const items = stats.filter((x) => clean(x?.value) || clean(x?.label)).slice(0, 8);
  const n = items.length;
  if (!n) return;
  const cols = n <= 4 ? n : Math.ceil(n / 2);
  const rows = Math.ceil(n / cols);
  const gap = 0.3;
  const below = text.trim() ? 0.9 : 0;
  const cw = (box.w - gap * (cols - 1)) / cols;
  const ch = Math.min(2.9, (box.h - below - gap * (rows - 1)) / rows);
  const top = box.y + (box.h - below - (ch * rows + gap * (rows - 1))) / 2;
  const longest = Math.max(...items.map((x) => clean(x.value).length));
  const valueSize = Math.min(60, fitSize([clean(items.find((x) => clean(x.value).length === longest)?.value)], cw - 0.4, ch * 0.5, 60, 20, 1.0));
  const labelSize = Math.min(...items.map((x) => fitSize([clean(x.label)], cw - 0.4, ch * 0.38, 18, 11)));
  items.forEach((it, i) => {
    const x = box.x + (i % cols) * (cw + gap);
    const y = top + Math.floor(i / cols) * (ch + gap);
    s.addShape('roundRect', { x, y, w: cw, h: ch, fill: { color: th.soft }, line: none, rectRadius: 0.12 });
    s.addText(clean(it.value), { x: x + 0.2, y: y + 0.15, w: cw - 0.4, h: ch * 0.52, fontSize: valueSize, bold: true, color: th.accent, fontFace: th.head, align: 'center', valign: 'bottom', margin: 0 });
    s.addText(clean(it.label), { x: x + 0.2, y: y + 0.15 + ch * 0.54, w: cw - 0.4, h: ch * 0.4, fontSize: labelSize, color: th.muted, fontFace: th.body, align: 'center', valign: 'top', margin: 0, fit: 'shrink' });
  });
  if (below) paragraphIn(s, text, { x: box.x, y: box.y + box.h - below + 0.15, w: box.w, h: below - 0.15 }, th, 20, { align: 'center', italic: true, color: th.muted });
}

function columnsIn(s: Slide, columns: NonNullable<SlideSpec['columns']>, box: Box, th: Theme) {
  const cols = columns.slice(0, 4);
  const gap = 0.35;
  const cw = (box.w - gap * (cols.length - 1)) / cols.length;
  const bodies = cols.map((c) => [...bulletList(c.bullets).map((b) => `xx ${clean(b)}`), clean(c.text)].filter(Boolean));
  const size = Math.min(24, ...bodies.map((b) => fitSize(b.length ? b : [''], cw - 0.6, box.h - 1.3, 24, 11, 1.2, 0.5)));
  const h = Math.min(box.h, Math.max(3.2, Math.max(...bodies.map((b) => textHeight(b.length ? b : [''], cw - 0.6, size, 1.2, 0.5))) + 1.7));
  box = { ...box, y: box.y + Math.max(0, (box.h - h) / 2.5), h };
  cols.forEach((c, i) => {
    const x = box.x + i * (cw + gap);
    s.addShape('roundRect', { x, y: box.y, w: cw, h: box.h, fill: { color: th.soft }, line: none, rectRadius: 0.1 });
    s.addShape('rect', { x: x + 0.3, y: box.y + 0.95, w: 0.6, h: 0.06, fill: { color: i === 0 ? th.accent : (th.palette[i] ?? th.accent) }, line: none });
    s.addText(clean(c.heading), { x: x + 0.3, y: box.y + 0.2, w: cw - 0.6, h: 0.7, fontSize: fitSize([clean(c.heading)], cw - 0.6, 0.7, 24, 14, 1.1), bold: true, color: th.ink, fontFace: th.head, valign: 'bottom', margin: MARGIN });
    const bullets = bulletList(c.bullets);
    const area = { x: x + 0.3, y: box.y + 1.2, w: cw - 0.6, h: box.h - 1.35 };
    if (bullets.length) {
      s.addText(
        [
          ...bullets.map((b) => ({ text: clean(b), options: { bullet: { indent: Math.round(size * 1.1) }, breakLine: true } })),
          ...(clean(c.text) ? [{ text: clean(c.text), options: { color: th.muted, italic: true } }] : []),
        ],
        { ...area, fontSize: size, color: th.ink, fontFace: th.body, valign: 'top', paraSpaceAfter: Math.round(size * 0.5), margin: MARGIN, fit: 'shrink' },
      );
    } else if (clean(c.text)) paragraphIn(s, String(c.text), area, th, size);
  });
}

/** Number format for chart values: as many decimals as the data has (up to 2), with the prefix and unit. */
function numberFormat(values: number[], prefix = '', unit = ''): string {
  const decimals = Math.min(2, Math.max(0, ...values.map((v) => (String(v).split('.')[1] ?? '').length)));
  const q = (t: string) => (t ? `"${t.replace(/"/g, '')}"` : '');
  return `${q(prefix)}#,##0${decimals ? `.${'0'.repeat(decimals)}` : ''}${q(unit)}`;
}

const CHART_KINDS: Record<string, 'bar' | 'line' | 'area' | 'pie' | 'doughnut' | 'radar'> = {
  column: 'bar',
  columns: 'bar',
  bar: 'bar',
  bars: 'bar',
  line: 'line',
  area: 'area',
  pie: 'pie',
  doughnut: 'doughnut',
  donut: 'doughnut',
  radar: 'radar',
  spider: 'radar',
};

/** The chart's labels and series made consistent: every series as long as the labels, numbers only. */
export function chartData(ch: ChartSpec): { labels: string[]; series: Array<{ name: string; values: number[]; color?: string }> } | null {
  const labels = (ch.labels ?? []).map((l) => clean(l)).slice(0, 60);
  const series = (ch.series ?? [])
    .slice(0, 10)
    .map((x, i) => ({
      name: clean(x?.name) || `Series ${i + 1}`,
      values: labels.map((_l, j) => {
        const v = Number(String(x?.values?.[j] ?? '').replace(/[$,%\s]/g, ''));
        return Number.isFinite(v) ? v : 0;
      }),
      color: hex(x?.color) ?? undefined,
    }));
  return labels.length && series.length ? { labels, series } : null;
}

function chartIn(s: Slide, ch: ChartSpec, box: Box, th: Theme) {
  const d = chartData(ch);
  if (!d) return;
  const kind = CHART_KINDS[String(ch.type ?? 'column').toLowerCase()] ?? 'bar';
  const round = kind === 'pie' || kind === 'doughnut';
  const values = d.series.flatMap((x) => x.values);
  const fmt = numberFormat(values, ch.prefix, ch.unit);
  const colors = round ? d.labels.map((_l, i) => th.palette[i % th.palette.length]!) : d.series.map((x, i) => x.color ?? th.palette[i % th.palette.length]!);
  // A horizontal bar chart draws its first category at the bottom; reversed, it reads top to bottom as given.
  const flip = kind === 'bar' && String(ch.type).toLowerCase().startsWith('bar');
  const order = <T,>(a: T[]) => (flip ? [...a].reverse() : a);
  const data = (round ? d.series.slice(0, 1) : d.series).map((x) => ({ name: x.name, labels: order(d.labels), values: order(x.values) }));
  const labelSize = d.labels.length > 10 ? 11 : d.labels.length > 6 ? 12 : 14;
  s.addChart(kind as Parameters<Slide['addChart']>[0], data, {
    ...box,
    chartColors: colors,
    showLegend: round || d.series.length > 1,
    legendPos: round ? 'r' : 'b',
    legendFontSize: round ? 16 : 14,
    legendColor: th.ink,
    legendFontFace: th.body,
    showTitle: !!clean(ch.title),
    title: clean(ch.title),
    titleFontSize: 16,
    titleColor: th.ink,
    titleFontFace: th.head,
    catAxisLabelColor: th.muted,
    catAxisLabelFontSize: labelSize,
    catAxisLabelFontFace: th.body,
    catAxisLineShow: kind !== 'radar',
    catAxisLineColor: th.line,
    valAxisLabelColor: th.muted,
    valAxisLabelFontSize: 12,
    valAxisLabelFontFace: th.body,
    valAxisLabelFormatCode: fmt,
    valAxisLineShow: false,
    valGridLine: { color: th.line, size: 0.75 },
    catGridLine: { style: 'none' },
    dataLabelColor: round ? 'FFFFFF' : th.ink,
    dataLabelFontSize: round ? 14 : 12,
    dataLabelFontFace: th.body,
    dataLabelFormatCode: round ? '0%' : fmt,
    ...(kind === 'bar'
      ? {
          barDir: flip ? 'bar' : 'col',
          barGrouping: ch.stacked ? 'stacked' : 'clustered',
          barGapWidthPct: 60,
          ...(ch.stacked ? { barOverlapPct: 100 } : {}),
          showValue: d.labels.length * d.series.length <= 30,
          dataLabelPosition: ch.stacked ? 'ctr' : 'outEnd',
        }
      : {}),
    ...(kind === 'line' ? { lineSize: 3, lineDataSymbol: 'circle', lineDataSymbolSize: 8 } : {}),
    ...(round ? { showPercent: true, showValue: false, holeSize: 55, dataLabelFontBold: true } : {}),
    ...(kind === 'radar' ? { radarStyle: 'marker', lineSize: 3 } : {}),
  } as Parameters<Slide['addChart']>[2]);
}

function tableIn(s: Slide, table: string[][], box: Box, th: Theme) {
  const rows = table.filter((r) => Array.isArray(r)).slice(0, 18);
  if (!rows.length) return;
  const cols = Math.max(...rows.map((r) => r.length));
  const fontSize = rows.length <= 6 ? 18 : rows.length <= 10 ? 14 : 11;
  const rowH = Math.min(rows.length <= 6 ? 0.7 : 0.55, box.h / rows.length);
  s.addTable(
    rows.map((r, i) =>
      Array.from({ length: cols }, (_v, c) => ({
        text: clean(r[c]),
        options:
          i === 0
            ? { bold: true, color: th.onAccent, fill: { color: th.accent } }
            : { color: th.ink, fill: { color: i % 2 ? th.bg : th.soft } },
      })),
    ),
    { x: box.x, y: box.y, w: box.w, colW: Array(cols).fill(box.w / cols), rowH, fontSize, fontFace: th.body, valign: 'middle', margin: 0.08, border: { type: 'solid', pt: 0.5, color: th.line } },
  );
}

/** The left part of a split slide, for its words, and the right, for its picture or chart. */
const split = (box: Box, left = 0.42): [Box, Box] => [
  { ...box, w: box.w * left - 0.15 },
  { ...box, x: box.x + box.w * left + 0.15, w: box.w * (1 - left) - 0.15 },
];

function titleSlide(s: Slide, sl: SlideSpec, th: Theme, img: LoadedImage | null) {
  s.background = { color: th.hero };
  const textW = img ? W * 0.5 : W * 0.66;
  if (img) imageIn(s, img, { x: W * 0.55, y: 0.7, w: W * 0.4, h: H - 1.4 });
  else {
    s.addShape('ellipse', { x: W - 5.4, y: -1.6, w: 7, h: 7, fill: { color: th.accent, transparency: th.hero === th.accent ? 80 : 55 }, line: none });
    s.addShape('ellipse', { x: W - 2.9, y: 4.5, w: 3.6, h: 3.6, fill: { color: th.heroMuted, transparency: 75 }, line: none });
  }
  const title = clean(sl.title);
  s.addText(title, { x: 0.8, y: 1.3, w: textW, h: 2.9, fontSize: fitSize([title], textW, 2.9, 54, 28, 1.05), bold: true, color: th.heroInk, fontFace: th.head, valign: 'bottom', margin: MARGIN, fit: 'shrink' });
  s.addShape('rect', { x: 0.85, y: 4.4, w: 1.4, h: 0.09, fill: { color: th.hero === th.accent ? th.heroInk : th.accent }, line: none });
  if (clean(sl.text)) s.addText(clean(sl.text), { x: 0.8, y: 4.65, w: textW, h: 1.6, fontSize: fitSize([clean(sl.text)], textW, 1.6, 24, 14), color: th.heroMuted, fontFace: th.body, valign: 'top', margin: MARGIN, fit: 'shrink' });
}

function sectionSlide(s: Slide, sl: SlideSpec, th: Theme) {
  s.background = { color: th.soft };
  s.addShape('rect', { x: 0.8, y: 2.35, w: 0.14, h: 2.8, fill: { color: th.accent }, line: none });
  const title = clean(sl.title);
  s.addText(title, { x: 1.25, y: 2.2, w: W - 2.4, h: 1.7, fontSize: fitSize([title], W - 2.4, 1.7, 44, 26, 1.05), bold: true, color: th.ink, fontFace: th.head, valign: 'bottom', margin: MARGIN, fit: 'shrink' });
  if (clean(sl.text)) s.addText(clean(sl.text), { x: 1.25, y: 4.0, w: W - 2.4, h: 1.3, fontSize: fitSize([clean(sl.text)], W - 2.4, 1.3, 24, 14), color: th.muted, fontFace: th.body, valign: 'top', margin: MARGIN, fit: 'shrink' });
}

function quoteSlide(s: Slide, sl: SlideSpec, th: Theme) {
  const quote = clean(sl.text) || clean(sl.bullets?.join(' '));
  if (clean(sl.title)) s.addText(clean(sl.title).toUpperCase(), { x: 1.4, y: 0.6, w: W - 2.8, h: 0.5, fontSize: 14, bold: true, color: th.muted, fontFace: th.body, charSpacing: 2, margin: 0 });
  s.addText('“', { x: 0.55, y: 0.75, w: 1.6, h: 2.0, fontSize: 160, bold: true, color: th.accent, fontFace: 'Georgia', margin: 0, valign: 'top' });
  s.addText(quote, { x: 1.4, y: 1.7, w: W - 2.8, h: 3.6, fontSize: fitSize([quote], W - 2.8, 3.6, 36, 18, 1.25), italic: true, color: th.ink, fontFace: th.head, valign: 'middle', margin: MARGIN, fit: 'shrink' });
  if (clean(sl.by)) s.addText(`— ${clean(sl.by).replace(/^[—–-]\s*/, '')}`, { x: 1.4, y: 5.5, w: W - 2.8, h: 0.6, fontSize: 20, color: th.muted, fontFace: th.body, margin: MARGIN });
}

/** A deck from `slides`: 16:9, in the theme's colours, each slide laid out by layoutOf. */
/** Characters XML can't hold (a bell or other control byte pasted in from another program, half an emoji). */
const XML_BAD = /[\u0000-\u0008\u000E-\u001F\uFFFE\uFFFF]|[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;

/** `v` with XML_BAD taken out of every string in it: pptxgenjs writes them as they are, and PowerPoint then won't open the file. */
function xmlSafe<T>(v: T): T {
  if (typeof v === 'string') return v.replace(XML_BAD, '') as T;
  if (Array.isArray(v)) return v.map(xmlSafe) as T;
  if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, xmlSafe(x)])) as T;
  return v;
}

export async function buildPptx(title: string, slides: SlideSpec[], look: DeckLook = {}): Promise<Buffer> {
  title = xmlSafe(title);
  slides = xmlSafe(slides);
  // Its types describe the CommonJS build (class under .default.default); the ES build Node loads has it at .default.
  type PptxClass = new () => Pres;
  const mod = (await import('pptxgenjs')) as unknown as { default: PptxClass & { default?: PptxClass } };
  const PptxGenJS = mod.default.default ?? mod.default;
  const pres = new PptxGenJS();
  pres.layout = 'LAYOUT_WIDE'; // 13.33 x 7.5 in
  pres.title = title;
  pres.company = 'Clara';
  const th = themeFor(look);
  slides.forEach((sl, index) => {
    const s = pres.addSlide();
    s.background = { color: th.bg };
    const layout = layoutOf(sl, index);
    const img = sl.image ? loadImage(sl.image) : null;
    const bullets = bulletList(sl.bullets);
    const text = String(sl.text ?? '').trim();
    if (layout === 'title') titleSlide(s, sl, th, img);
    else if (layout === 'section') sectionSlide(s, sl, th);
    else if (layout === 'quote') quoteSlide(s, sl, th);
    else {
      heading(s, sl.title ?? '', th);
      // Words go on the left when the slide also has a picture, chart or table on the right.
      const visual = layout === 'chart' ? !!sl.chart : layout === 'image' || layout === 'bullets' ? !!img : false;
      const words = bullets.length ? bullets : text ? [text] : [];
      const [left, right] = visual && words.length && layout !== 'image' ? split(BODY) : [BODY, BODY];
      const caption = clean(sl.caption);
      const visualBox = caption ? { ...right, h: right.h - 0.5 } : right;
      if (visual && words.length && layout !== 'image') {
        if (bullets.length) bulletsIn(s, bullets, left, th, 24);
        else paragraphIn(s, text, left, th, 22);
      }
      if (layout === 'cards') cardsIn(s, bullets.length ? bullets : text ? [text] : [], BODY, th);
      else if (layout === 'stats') statsIn(s, sl.stats ?? [], text, BODY, th);
      else if (layout === 'columns') columnsIn(s, sl.columns ?? [], BODY, th);
      else if (layout === 'table') {
        const tb = text ? { ...BODY, h: BODY.h - 0.8 } : BODY;
        tableIn(s, sl.table ?? [], tb, th);
        if (text) paragraphIn(s, text, { ...BODY, y: BODY.y + BODY.h - 0.65, h: 0.65 }, th, 16, { italic: true, color: th.muted });
      } else if (layout === 'chart' && sl.chart) chartIn(s, sl.chart, visualBox, th);
      else if ((layout === 'image' || layout === 'bullets') && img) {
        // An image slide's words (if any) go under the picture, as its caption.
        const box = layout === 'image' && (caption || text) ? { ...BODY, h: BODY.h - 0.6 } : visualBox;
        imageIn(s, img, box);
        if (layout === 'image' && !caption && text) s.addText(clean(text), { x: BODY.x, y: BODY.y + BODY.h - 0.5, w: BODY.w, h: 0.5, fontSize: 16, color: th.muted, align: 'center', fontFace: th.body, margin: 0 });
      } else if (!visual) {
        if (bullets.length) bulletsIn(s, bullets, BODY, th);
        else if (text) paragraphIn(s, text, BODY, th);
      }
      if (caption) s.addText(caption, { x: right.x, y: right.y + right.h - 0.45, w: right.w, h: 0.45, fontSize: 14, color: th.muted, align: 'center', fontFace: th.body, margin: 0 });
      s.slideNumber = { x: W - 1.1, y: H - 0.5, w: 0.6, h: 0.3, fontSize: 11, color: th.muted, fontFace: th.body, align: 'right' };
    }
    if (sl.notes) s.addNotes(sl.notes);
  });
  return (await pres.write({ outputType: 'nodebuffer' })) as Buffer;
}

/** The deck as text, for search and for reading it back: titles, points, numbers, tables and notes. */
export function slidesText(slides: SlideSpec[]): string {
  return slides
    .map((s, i) => {
      const lines: string[] = [];
      for (const b of bulletList(s.bullets)) lines.push(`- ${b.trim()}`);
      if (s.text) lines.push(s.text);
      if (s.by) lines.push(`— ${s.by}`);
      for (const st of s.stats ?? []) lines.push(`${clean(st?.value)}: ${clean(st?.label)}`);
      for (const c of s.columns ?? []) lines.push(`${clean(c?.heading)}: ${[...bulletList(c?.bullets), clean(c?.text)].filter(Boolean).join('; ')}`);
      for (const r of s.table ?? []) if (Array.isArray(r)) lines.push(r.map(clean).join(' | '));
      const d = s.chart ? chartData(s.chart) : null;
      if (d) lines.push(`Chart${s.chart?.title ? ` “${clean(s.chart.title)}”` : ''}: ${d.series.map((x) => `${x.name}: ${d.labels.map((l, j) => `${l} ${x.values[j]}`).join(', ')}`).join('; ')}`);
      if (s.caption) lines.push(s.caption);
      return `## Slide ${i + 1}: ${s.title ?? ''}\n${lines.filter(Boolean).join('\n')}${s.notes ? `\nNotes: ${s.notes}` : ''}`;
    })
    .join('\n\n');
}
