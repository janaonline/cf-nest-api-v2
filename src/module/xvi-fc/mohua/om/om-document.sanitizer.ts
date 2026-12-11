import { BadRequestException } from '@nestjs/common';
import { OM_FIELD } from './om.constants';
import { OM_FIELD_NODE } from './om-document.builder';
import type { OmDocMark, OmDocNode } from './om.types';

/** Under the API's 200 kb body limit; the system OM is ~20 kb. */
export const OM_DOCUMENT_MAX_BYTES = 150_000;
/** Deep enough for lists nested inside tables and quotes; the size cap is what bounds a hostile document. */
const MAX_DEPTH = 40;
const MAX_SPAN = 20;

const ALIGNS = new Set(['left', 'center', 'right', 'justify']);
const FIELD_KEYS = new Set<string>(Object.values(OM_FIELD));
const SIMPLE_MARKS = new Set(['bold', 'italic', 'underline', 'strike', 'code']);
/** Nodes the editor may hold, and the attributes each may keep. */
const NODE_ATTRS: Record<string, readonly string[]> = {
  doc: [],
  paragraph: ['textAlign'],
  heading: ['textAlign', 'level'],
  text: [],
  hardBreak: [],
  horizontalRule: [],
  bulletList: [],
  orderedList: ['start'],
  listItem: [],
  blockquote: [],
  codeBlock: [],
  table: [],
  tableRow: [],
  tableHeader: ['colspan', 'rowspan', 'colwidth'],
  tableCell: ['colspan', 'rowspan', 'colwidth'],
  [OM_FIELD_NODE]: ['key'],
};

/**
 * Checks and cleans an edited OM before it is saved: only the nodes the portal's editor makes, with known attributes
 * and safe values. A node type it does not know (or a document that is too big or too deep) is refused; an unknown
 * mark or attribute, a colour that is not a colour, or a link that is not http(s)/mailto is dropped, keeping the
 * text. So the stored document can only ever print as plain styled text.
 */
export function sanitizeOmDocument(input: unknown): OmDocNode {
  if (serializedBytes(input) > OM_DOCUMENT_MAX_BYTES) {
    throw new BadRequestException('The Office Memorandum is too long to save.');
  }
  const node = cleanNode(input, 0);
  if (node.type !== 'doc') throw new BadRequestException('The Office Memorandum could not be read.');
  return node;
}

/** The document's size as stored; a value nested too deep to serialize (an ignored attribute can hide one) is a 400. */
function serializedBytes(input: unknown): number {
  try {
    return Buffer.byteLength(JSON.stringify(input ?? null), 'utf8');
  } catch {
    throw new BadRequestException('The Office Memorandum contains content that cannot be saved.');
  }
}

function cleanNode(input: unknown, depth: number): OmDocNode {
  if (
    depth > MAX_DEPTH ||
    !isObject(input) ||
    typeof input.type !== 'string' ||
    !Object.hasOwn(NODE_ATTRS, input.type)
  ) {
    throw new BadRequestException('The Office Memorandum contains content that cannot be saved.');
  }
  const type = input.type;
  if (type === 'text') {
    const text = typeof input.text === 'string' ? input.text : '';
    const marks = Array.isArray(input.marks) ? input.marks.map(cleanMark).filter((m): m is OmDocMark => !!m) : [];
    return { type, text, ...(marks.length && { marks }) };
  }

  const attrs = cleanAttrs(type, isObject(input.attrs) ? input.attrs : {});
  if (type === OM_FIELD_NODE && !attrs['key']) {
    throw new BadRequestException('The Office Memorandum contains content that cannot be saved.');
  }
  const content = Array.isArray(input.content) ? input.content.map((child) => cleanNode(child, depth + 1)) : [];
  return {
    type,
    ...(Object.keys(attrs).length && { attrs }),
    ...(content.length && { content: content.filter((n) => n.type !== 'text' || n.text) }),
  };
}

function cleanAttrs(type: string, attrs: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const key of NODE_ATTRS[type]) {
    const value = attrs[key];
    if (key === 'textAlign' && typeof value === 'string' && ALIGNS.has(value)) out[key] = value;
    if (key === 'level' && isIntIn(value, 1, 6)) out[key] = value;
    if (key === 'start' && isIntIn(value, 1, 999)) out[key] = value;
    if ((key === 'colspan' || key === 'rowspan') && isIntIn(value, 1, MAX_SPAN)) out[key] = value;
    if (key === 'colwidth' && Array.isArray(value) && value.every((w) => isIntIn(w, 1, 2000))) out[key] = value;
    if (key === 'key' && typeof value === 'string' && FIELD_KEYS.has(value)) out[key] = value;
  }
  return out;
}

function cleanMark(input: unknown): OmDocMark | null {
  if (!isObject(input) || typeof input.type !== 'string') return null;
  if (SIMPLE_MARKS.has(input.type)) return { type: input.type };
  const attrs = isObject(input.attrs) ? input.attrs : {};
  if (input.type === 'link') {
    const href = typeof attrs['href'] === 'string' ? attrs['href'].trim() : '';
    return /^(https?:\/\/|mailto:)[^\s]+$/i.test(href) ? { type: 'link', attrs: { href } } : null;
  }
  if (input.type === 'textStyle') {
    const color = toHexColor(attrs['color']);
    const backgroundColor = toHexColor(attrs['backgroundColor']);
    const fontSize = toFontSize(attrs['fontSize']);
    const kept = {
      ...(color && { color }),
      ...(backgroundColor && { backgroundColor }),
      ...(fontSize && { fontSize }),
    };
    return Object.keys(kept).length ? { type: 'textStyle', attrs: kept } : null;
  }
  return null;
}

/** "#abc", "#aabbcc" or "rgb(r, g, b)" -> "#aabbcc"; anything else -> null. */
export function toHexColor(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const v = value.trim().toLowerCase();
  if (/^#[0-9a-f]{6}$/.test(v)) return v;
  if (/^#[0-9a-f]{3}$/.test(v)) return `#${[...v.slice(1)].map((c) => c + c).join('')}`;
  const rgb = /^rgba?\(\s*(\d{1,3})\s*,\s*(\d{1,3})\s*,\s*(\d{1,3})\s*(?:,\s*[\d.]+\s*)?\)$/.exec(v);
  if (!rgb) return null;
  return `#${rgb
    .slice(1, 4)
    .map((n) => Math.min(255, Number(n)).toString(16).padStart(2, '0'))
    .join('')}`;
}

/** "12pt" / "16px" -> points as "12pt", between 6 and 36; anything else -> null. */
export function toFontSize(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const m = /^(\d{1,3}(?:\.\d+)?)(pt|px)$/.exec(value.trim().toLowerCase());
  if (!m) return null;
  const pt = m[2] === 'px' ? Number(m[1]) * 0.75 : Number(m[1]);
  return pt >= 6 && pt <= 36 ? `${Math.round(pt * 2) / 2}pt` : null;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isIntIn(value: unknown, min: number, max: number): value is number {
  return Number.isInteger(value) && (value as number) >= min && (value as number) <= max;
}
