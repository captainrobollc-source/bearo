/**
 * Builders for files Bearo makes from structured content: Excel workbooks and CSV in sheet.ts, PowerPoint decks in
 * deck.ts. (Word, PDF, HTML, Markdown and text come from Markdown through drafts.renderDraft.)
 */
export { buildCsv, buildWorkbook, buildXlsx, MAX_ROWS, parseCell, sheetsText, workOut, type SheetSpec } from './sheet.js';
export { buildPptx, MAX_SLIDES, slidesText, type SlideSpec, type ChartSpec, type DeckLook } from './deck.js';
