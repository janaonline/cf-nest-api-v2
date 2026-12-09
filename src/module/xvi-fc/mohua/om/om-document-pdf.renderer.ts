import { formatIsoDate } from 'src/module/xvi-fc/state/claim-letter/helpers/claim-letter-letter.helpers';
import { OM_FIELD } from './om.constants';
import { OM_FIELD_NODE } from './om-document.builder';
import type { OmDocMark, OmDocNode, OmFieldValues } from './om.types';

type Doc = PDFKit.PDFDocument;
type Align = 'left' | 'center' | 'right' | 'justify';

/** The OM's .docx layout in points: Times 12pt body, 11pt tables, as the system OM prints. */
const BODY_SIZE = 12;
const TABLE_SIZE = 11;
const CODE_SIZE = 10;
const HEADING_SIZES: Record<number, number> = { 1: 16, 2: 14, 3: 13, 4: 12, 5: 12, 6: 12 };
const LINE_HEIGHT = 1.2;
const PARAGRAPH_AFTER = 6;
const CELL_PARAGRAPH_AFTER = 2;
const CELL_PADDING = 4;
const LIST_INDENT = 24;
const QUOTE_INDENT = 18;
const TEXT_COLOR = '#000000';
const RULE_COLOR = '#808080';
const CODE_BACKGROUND = '#f2f2f2';

interface Style {
  size: number;
  bold?: boolean;
  italic?: boolean;
  underline?: boolean;
  strike?: boolean;
  code?: boolean;
  color?: string;
  background?: string;
  link?: string;
}

interface Token {
  kind: 'word' | 'space' | 'break';
  text: string;
  style: Style;
  width: number;
}

interface Line {
  tokens: Token[];
  width: number;
  height: number;
  /** Last line of the paragraph or before a line break: never justified. */
  last: boolean;
}

/** Where blocks go: `y` advances as they are laid out; `draw: false` only measures (table cells). */
interface Flow {
  y: number;
  draw: boolean;
  paginate: boolean;
  size: number;
  after: number;
  /** Table header cells print bold. */
  bold?: boolean;
}

interface Box {
  x: number;
  width: number;
}

/**
 * Draws the OM the SO edited (a TipTap document) onto the PDF from the current position: paragraphs and headings
 * with their alignment, every text style the portal's editor offers (bold, italic, underline, strikethrough, code,
 * colour, highlight, size, links), bulleted and numbered lists, quotes, code blocks, rules and bordered tables (a
 * header row repeats on each page the table runs onto). The locked "No." / "Dated" chips print their values.
 */
export function drawOmDocument(doc: Doc, root: OmDocNode, values: OmFieldValues): void {
  const flow: Flow = { y: doc.y, draw: true, paginate: true, size: BODY_SIZE, after: PARAGRAPH_AFTER };
  const fields: Record<string, string> = {
    [OM_FIELD.NUMBER]: values.omNumber ?? '',
    [OM_FIELD.DATE]: formatIsoDate(values.omDate) ?? '',
  };
  blocks(doc, root.content ?? [], { x: doc.page.margins.left, width: textWidth(doc) }, flow, fields);
  doc.y = flow.y;
  doc.x = doc.page.margins.left;
}

function blocks(doc: Doc, nodes: OmDocNode[], box: Box, flow: Flow, fields: Record<string, string>): void {
  for (const node of nodes) block(doc, node, box, flow, fields);
}

function block(doc: Doc, node: OmDocNode, box: Box, flow: Flow, fields: Record<string, string>): void {
  switch (node.type) {
    case 'paragraph':
    case 'heading':
    case 'codeBlock':
      return paragraph(doc, node, box, flow, fields, textBase(node, flow)!);
    case 'bulletList':
    case 'orderedList':
      return list(doc, node, box, flow, fields);
    case 'blockquote':
      return quote(doc, node, box, flow, fields);
    case 'horizontalRule':
      if (flow.paginate && flow.y + 12 > bottom(doc)) newPage(doc, flow);
      if (flow.draw) {
        doc
          .moveTo(box.x, flow.y + 6)
          .lineTo(box.x + box.width, flow.y + 6)
          .lineWidth(0.5)
          .strokeColor(RULE_COLOR)
          .stroke();
      }
      flow.y += 12;
      return;
    case 'table':
      return table(doc, node, box, flow, fields);
    default:
      // A listItem / tableRow outside its parent, or a node the sanitizer let through but print has no use for.
      return blocks(doc, node.content ?? [], box, flow, fields);
  }
}

// ─── Text ───────────────────────────────────────────────────────────────────

/** The base style of a text block (paragraph, heading, code block); null for any other node. */
function textBase(node: OmDocNode, flow: Flow): Style | null {
  if (node.type === 'paragraph') return { size: flow.size, bold: flow.bold };
  if (node.type === 'heading')
    return { size: HEADING_SIZES[Number(node.attrs?.['level'])] ?? HEADING_SIZES[3], bold: true };
  if (node.type === 'codeBlock') return { size: CODE_SIZE, code: true, background: CODE_BACKGROUND };
  return null;
}

function textLines(doc: Doc, node: OmDocNode, box: Box, fields: Record<string, string>, base: Style): Line[] {
  const keepSpaces = base.code === true;
  return layout(doc, tokens(doc, node.content ?? [], base, fields, keepSpaces), box.width, base.size, keepSpaces);
}

function paragraph(doc: Doc, node: OmDocNode, box: Box, flow: Flow, fields: Record<string, string>, base: Style): void {
  const align = (node.attrs?.['textAlign'] as Align | undefined) ?? 'left';
  const lines = textLines(doc, node, box, fields, base);
  for (const line of lines) {
    if (flow.paginate && flow.y + line.height > bottom(doc)) newPage(doc, flow);
    if (flow.draw) drawLine(doc, line, box, flow.y, align);
    flow.y += line.height;
  }
  flow.y += flow.after;
}

function tokens(
  doc: Doc,
  nodes: OmDocNode[],
  base: Style,
  fields: Record<string, string>,
  keepSpaces: boolean,
): Token[] {
  const out: Token[] = [];
  for (const node of nodes) {
    if (node.type === 'hardBreak') {
      out.push({ kind: 'break', text: '', style: base, width: 0 });
      continue;
    }
    const style = node.type === 'text' ? styled(base, node.marks ?? []) : base;
    const value = node.type === OM_FIELD_NODE ? (fields[String(node.attrs?.['key'])] ?? '') : (node.text ?? '');
    for (const piece of pdfText(value).split(keepSpaces ? /(\n| )/ : /(\n|\s+)/)) {
      if (!piece) continue;
      if (piece === '\n') out.push({ kind: 'break', text: '', style, width: 0 });
      else if (/^\s+$/.test(piece)) out.push({ kind: 'space', text: ' ', style, width: measure(doc, ' ', style) });
      else out.push({ kind: 'word', text: piece, style, width: measure(doc, piece, style) });
    }
  }
  return out;
}

function styled(base: Style, marks: OmDocMark[]): Style {
  const style: Style = { ...base };
  for (const mark of marks) {
    if (mark.type === 'bold') style.bold = true;
    if (mark.type === 'italic') style.italic = true;
    if (mark.type === 'underline') style.underline = true;
    if (mark.type === 'strike') style.strike = true;
    if (mark.type === 'code') style.code = true;
    if (mark.type === 'link' && typeof mark.attrs?.['href'] === 'string') {
      style.link = mark.attrs['href'];
      style.underline = true;
      style.color ??= '#0b57d0';
    }
    if (mark.type === 'textStyle') {
      const a = mark.attrs ?? {};
      if (typeof a['color'] === 'string') style.color = a['color'];
      if (typeof a['backgroundColor'] === 'string') style.background = a['backgroundColor'];
      // Sizes are stored in points by the sanitizer ("14pt"); a table keeps its own smaller base when unset.
      if (typeof a['fontSize'] === 'string') style.size = Number.parseFloat(a['fontSize']) || base.size;
    }
  }
  return style;
}

/**
 * Greedy word wrap into the box width; a word wider than the box is split across lines. Spaces at the start of a line
 * are dropped, except in code (`keepLeading`), where they are its indentation.
 */
function layout(doc: Doc, all: Token[], width: number, baseSize: number, keepLeading = false): Line[] {
  const lines: Line[] = [];
  let current: Token[] = [];
  let used = 0;
  const flush = (last: boolean) => {
    while (current.length && current[current.length - 1].kind === 'space') used -= current.pop()!.width;
    const size = Math.max(baseSize, ...current.map((t) => t.style.size));
    lines.push({ tokens: current, width: used, height: size * LINE_HEIGHT, last });
    current = [];
    used = 0;
  };

  for (const token of all) {
    if (token.kind === 'break') {
      flush(true);
      continue;
    }
    if (token.kind === 'space') {
      if (current.length || keepLeading) {
        current.push(token);
        used += token.width;
      }
      continue;
    }
    for (const piece of splitToFit(doc, token, width)) {
      if (used + piece.width > width && current.some((t) => t.kind === 'word')) flush(false);
      current.push(piece);
      used += piece.width;
    }
  }
  flush(true);
  return lines;
}

function splitToFit(doc: Doc, token: Token, width: number): Token[] {
  if (token.width <= width) return [token];
  const pieces: Token[] = [];
  let text = '';
  for (const char of token.text) {
    if (text && measure(doc, text + char, token.style) > width) {
      pieces.push({ ...token, text, width: measure(doc, text, token.style) });
      text = '';
    }
    text += char;
  }
  if (text) pieces.push({ ...token, text, width: measure(doc, text, token.style) });
  return pieces;
}

function drawLine(doc: Doc, line: Line, box: Box, top: number, align: Align): void {
  const free = Math.max(0, box.width - line.width);
  const spaces = line.tokens.filter((t) => t.kind === 'space').length;
  const stretch = align === 'justify' && !line.last && spaces ? free / spaces : 0;
  let x = box.x + (align === 'center' ? free / 2 : align === 'right' ? free : 0);

  for (const token of line.tokens) {
    const width = token.width + (token.kind === 'space' ? stretch : 0);
    const { style } = token;
    // Smaller text sits on the line's baseline, not its top.
    const y = top + line.height - style.size * LINE_HEIGHT;
    const height = style.size * LINE_HEIGHT;
    if (style.background) doc.rect(x, y, width, height).fillColor(style.background).fill();
    if (token.kind === 'word') {
      doc
        .font(fontName(style))
        .fontSize(style.size)
        .fillColor(style.color ?? TEXT_COLOR)
        .text(token.text, x, y + (height - style.size) / 2, { lineBreak: false });
    }
    const color = style.color ?? TEXT_COLOR;
    if (style.underline) rule(doc, x, x + width, y + height - 1, color, style.size);
    if (style.strike) rule(doc, x, x + width, y + height / 2, color, style.size);
    if (style.link) doc.link(x, y, width, height, style.link);
    x += width;
  }
  doc.fillColor(TEXT_COLOR);
}

function rule(doc: Doc, from: number, to: number, y: number, color: string, size: number): void {
  doc
    .moveTo(from, y)
    .lineTo(to, y)
    .lineWidth(Math.max(0.5, size / 20))
    .strokeColor(color)
    .stroke();
}

function measure(doc: Doc, text: string, style: Style): number {
  return doc.font(fontName(style)).fontSize(style.size).widthOfString(text);
}

function fontName(style: Style): string {
  const variant = (style.bold ? 1 : 0) + (style.italic ? 2 : 0);
  if (style.code) return ['Courier', 'Courier-Bold', 'Courier-Oblique', 'Courier-BoldOblique'][variant];
  return ['Times-Roman', 'Times-Bold', 'Times-Italic', 'Times-BoldItalic'][variant];
}

/**
 * Text the PDF's standard (WinAnsi) fonts can print: "₹" as "Rs." (as the system OM writes it) and a no-break space
 * as a space. ponytail: other characters outside WinAnsi (e.g. emoji, Devanagari) print wrongly; embed a Unicode
 * font if the SO ever needs them.
 */
function pdfText(text: string): string {
  return text.replace(/₹/g, 'Rs.').replace(/\u00a0/g, ' ');
}

// ─── Lists and quotes ───────────────────────────────────────────────────────

function list(doc: Doc, node: OmDocNode, box: Box, flow: Flow, fields: Record<string, string>): void {
  const ordered = node.type === 'orderedList';
  const start = Number(node.attrs?.['start']) || 1;
  const inner: Box = { x: box.x + LIST_INDENT, width: box.width - LIST_INDENT };
  (node.content ?? []).forEach((item, i) => {
    // The marker goes first, on the page the item's first line starts on, so measure that line: a large first line
    // that does not fit moves to the next page and the marker must move with it.
    const first = item.content?.[0];
    const firstBase = first && textBase(first, flow);
    const lineHeight =
      (firstBase && textLines(doc, first, inner, fields, firstBase)[0]?.height) || flow.size * LINE_HEIGHT;
    if (flow.paginate && flow.y + lineHeight > bottom(doc)) newPage(doc, flow);
    if (flow.draw) {
      // On the line's baseline, as the line's own text of the base size sits.
      const markerTop = flow.y + lineHeight - flow.size * LINE_HEIGHT + (flow.size * LINE_HEIGHT - flow.size) / 2;
      doc
        .font(fontName({ size: flow.size }))
        .fontSize(flow.size)
        .fillColor(TEXT_COLOR)
        .text(ordered ? `${start + i}.` : '•', box.x, markerTop, {
          width: LIST_INDENT - 6,
          align: 'right',
          lineBreak: false,
        });
    }
    blocks(doc, item.content ?? [], inner, flow, fields);
  });
}

function quote(doc: Doc, node: OmDocNode, box: Box, flow: Flow, fields: Record<string, string>): void {
  const top = flow.y;
  const page = doc.page;
  blocks(doc, node.content ?? [], { x: box.x + QUOTE_INDENT, width: box.width - QUOTE_INDENT }, flow, fields);
  // ponytail: the bar is drawn only for a quote that stays on one page.
  if (flow.draw && doc.page === page) {
    doc
      .moveTo(box.x + 6, top)
      .lineTo(box.x + 6, flow.y - flow.after)
      .lineWidth(2)
      .strokeColor(RULE_COLOR)
      .stroke();
  }
}

// ─── Tables ─────────────────────────────────────────────────────────────────

interface PlacedCell {
  node: OmDocNode;
  x: number;
  width: number;
}

/** A bordered table across the box: column widths from the editor's widths (else equal), merged cells spanning. */
function table(doc: Doc, node: OmDocNode, box: Box, flow: Flow, fields: Record<string, string>): void {
  const rows = (node.content ?? []).filter((r) => r.type === 'tableRow');
  if (!rows.length) return;
  const widths = columnWidths(rows, box.width);
  const placed = rows.map((row) => place(row, widths, box.x));
  const heights = placed.map((cells) => rowHeight(doc, cells, fields));
  // Leading all-header rows repeat at the top of each page the table runs onto.
  let headerCount = 0;
  while (headerCount < rows.length && isHeaderRow(rows[headerCount])) headerCount++;
  const headerHeight = heights.slice(0, headerCount).reduce((a, h) => a + h, 0);

  const drawRows = (from: number, to: number) => {
    for (let i = from; i < to; i++) {
      if (flow.draw) drawRow(doc, placed[i], flow.y, heights[i], fields);
      flow.y += heights[i];
    }
  };

  // ponytail: a single row taller than a page overflows it.
  if (flow.paginate && flow.y + headerHeight + (heights[headerCount] ?? 0) > bottom(doc)) newPage(doc, flow);
  drawRows(0, headerCount);
  for (let i = headerCount; i < rows.length; i++) {
    if (flow.paginate && flow.y + heights[i] > bottom(doc)) {
      newPage(doc, flow);
      drawRows(0, headerCount);
    }
    drawRows(i, i + 1);
  }
  flow.y += PARAGRAPH_AFTER;
}

function columnWidths(rows: OmDocNode[], total: number): number[] {
  const first = rows[0].content ?? [];
  const perColumn = first.flatMap((cell) => {
    const span = Number(cell.attrs?.['colspan']) || 1;
    const set = cell.attrs?.['colwidth'];
    return Array.from({ length: span }, (_, i) => (Array.isArray(set) && typeof set[i] === 'number' ? set[i] : 0));
  });
  const columns = Math.max(
    perColumn.length,
    ...rows.map((r) => (r.content ?? []).reduce((n, c) => n + (Number(c.attrs?.['colspan']) || 1), 0)),
  );
  const known = perColumn.filter((w) => w > 0);
  // Columns without a width share what an average known column takes (all equal when none is known).
  const fallback = known.length ? known.reduce((a, w) => a + w, 0) / known.length : 1;
  const raw = Array.from({ length: columns }, (_, i) => perColumn[i] || fallback);
  const sum = raw.reduce((a, w) => a + w, 0);
  return raw.map((w) => (total * w) / sum);
}

/** ponytail: a cell's rowspan is printed as 1 (the editor offers no merge; only a pasted table can carry one). */
function place(row: OmDocNode, widths: number[], left: number): PlacedCell[] {
  let column = 0;
  return (row.content ?? []).map((cell) => {
    const span = Math.min(Number(cell.attrs?.['colspan']) || 1, Math.max(1, widths.length - column));
    const x = left + widths.slice(0, column).reduce((a, w) => a + w, 0);
    const width = widths.slice(column, column + span).reduce((a, w) => a + w, 0);
    column += span;
    return { node: cell, x, width };
  });
}

function isHeaderRow(row: OmDocNode): boolean {
  const cells = row.content ?? [];
  return cells.length > 0 && cells.every((c) => c.type === 'tableHeader');
}

function cellFlow(cell: OmDocNode, y: number, draw: boolean): Flow {
  return {
    y,
    draw,
    paginate: false,
    size: TABLE_SIZE,
    after: CELL_PARAGRAPH_AFTER,
    bold: cell.type === 'tableHeader' || undefined,
  };
}

function rowHeight(doc: Doc, cells: PlacedCell[], fields: Record<string, string>): number {
  const inner = cells.map((cell) => {
    const measureFlow = cellFlow(cell.node, 0, false);
    blocks(doc, cell.node.content ?? [], innerBox(cell), measureFlow, fields);
    return measureFlow.y;
  });
  return Math.max(0, ...inner) + 2 * CELL_PADDING;
}

function drawRow(doc: Doc, cells: PlacedCell[], top: number, height: number, fields: Record<string, string>): void {
  for (const cell of cells) {
    doc.lineWidth(0.5).strokeColor(TEXT_COLOR).rect(cell.x, top, cell.width, height).stroke();
    blocks(doc, cell.node.content ?? [], innerBox(cell), cellFlow(cell.node, top + CELL_PADDING, true), fields);
  }
}

function innerBox(cell: PlacedCell): Box {
  return { x: cell.x + CELL_PADDING, width: Math.max(1, cell.width - 2 * CELL_PADDING) };
}

// ─── Pages ──────────────────────────────────────────────────────────────────

function newPage(doc: Doc, flow: Flow): void {
  doc.addPage({ size: 'A4', layout: doc.page.width > doc.page.height ? 'landscape' : 'portrait', margin: 72 });
  flow.y = doc.page.margins.top;
}

function textWidth(doc: Doc): number {
  return doc.page.width - doc.page.margins.left - doc.page.margins.right;
}

function bottom(doc: Doc): number {
  return doc.page.height - doc.page.margins.bottom;
}
