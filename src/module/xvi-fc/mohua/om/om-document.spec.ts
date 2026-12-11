import { BadRequestException } from '@nestjs/common';
import type { ClaimLetterFullDocument } from 'src/module/xvi-fc/state/claim-letter/types/claim-letter-document.types';
import { buildOmContent } from './om-content.builder';
import { buildOmDocument, OM_FIELD_NODE } from './om-document.builder';
import { OM_DOCUMENT_MAX_BYTES, sanitizeOmDocument, toFontSize, toHexColor } from './om-document.sanitizer';
import type { OmDocNode } from './om.types';

const content = () =>
  buildOmContent({
    claimLetterId: 'c1',
    letter: {
      refNo: 'CL/AP/2026-27/1-2',
      stateName: 'Andhra Pradesh',
      designYearLabel: '2026-27',
      installment: 1,
      counts: { stateUlbTotal: 123 },
      letter: {
        compliance: ['A.', 'B.'].map((key) => ({
          key,
          condition: [{ runs: [{ text: 'Elected bodies in place' }] }],
          status: [{ runs: [{ text: 'Complied', bold: true }] }],
        })),
      },
      annexure: { title: 'Annexure', columns: [], lists: [] },
      rowsByList: { ELIGIBLE: [], INELIGIBLE: [] },
    } as unknown as ClaimLetterFullDocument,
    ulbCount: 12,
    totalAmount: 500_000_000,
    yearAllocation: 15_620_000_000,
    omNumber: 'F-1/2026',
    omDate: '2026-11-04',
  });

/** Every node of a document, depth first. */
function nodes(root: OmDocNode): OmDocNode[] {
  return [root, ...(root.content ?? []).flatMap(nodes)];
}

describe('buildOmDocument', () => {
  const doc = buildOmDocument(content());
  const all = nodes(doc);

  it('carries the No. and Dated boxes as locked field chips', () => {
    const keys = all.filter((n) => n.type === OM_FIELD_NODE).map((n) => n.attrs?.key);
    expect(keys).toEqual(expect.arrayContaining(['omNumber', 'omDate']));
  });

  it('has the compliance table (a header row and one row per compliance row) and the recommendation table', () => {
    const tables = all.filter((n) => n.type === 'table');
    expect(tables).toHaveLength(2);
    expect(tables[0].content?.[0].content?.every((c) => c.type === 'tableHeader')).toBe(true);
    expect(tables[0].content).toHaveLength(3);
  });

  it('numbers the paragraphs after the table as ordered lists', () => {
    expect(all.filter((n) => n.type === 'orderedList').map((n) => n.attrs?.start)).toEqual([2, 3]);
  });

  it('passes its own sanitizer unchanged', () => {
    expect(sanitizeOmDocument(doc)).toEqual(doc);
  });
});

describe('sanitizeOmDocument', () => {
  const wrap = (...content: unknown[]) => ({ type: 'doc', content: [{ type: 'paragraph', content }] });
  const text = (marks: unknown[]) => ({ type: 'text', text: 'x', marks });

  it('drops unknown attributes and marks, and keeps only the styles the PDF prints', () => {
    const cleaned = sanitizeOmDocument({
      type: 'doc',
      content: [
        {
          type: 'paragraph',
          attrs: { textAlign: 'center', onclick: 'alert(1)' },
          content: [
            text([
              { type: 'bold' },
              { type: 'script' },
              { type: 'textStyle', attrs: { color: 'rgb(255, 0, 0)', fontSize: '16px', fontFamily: 'Comic Sans' } },
            ]),
          ],
        },
      ],
    });

    const paragraph = cleaned.content?.[0];
    expect(paragraph?.attrs).toEqual({ textAlign: 'center' });
    expect(paragraph?.content?.[0].marks).toEqual([
      { type: 'bold' },
      { type: 'textStyle', attrs: { color: '#ff0000', fontSize: '12pt' } },
    ]);
  });

  it('keeps http(s) and mailto links and drops script links', () => {
    const link = (href: string) => sanitizeOmDocument(wrap(text([{ type: 'link', attrs: { href } }])));
    expect(link('https://cityfinance.in').content?.[0].content?.[0].marks).toHaveLength(1);
    expect(link('javascript:alert(1)').content?.[0].content?.[0].marks ?? []).toHaveLength(0);
  });

  it('refuses (400) unknown nodes, an unknown field chip, a non-doc root, too deep and too large', () => {
    expect(() => sanitizeOmDocument(wrap({ type: 'iframe' }))).toThrow(BadRequestException);
    expect(() => sanitizeOmDocument(wrap({ type: OM_FIELD_NODE, attrs: { key: 'refNo' } }))).toThrow(
      BadRequestException,
    );
    expect(() => sanitizeOmDocument({ type: 'paragraph' })).toThrow(BadRequestException);

    let deep: unknown = { type: 'paragraph' };
    for (let i = 0; i < 50; i++) deep = { type: 'blockquote', content: [deep] };
    expect(() => sanitizeOmDocument({ type: 'doc', content: [deep] })).toThrow(BadRequestException);

    const big = wrap({ type: 'text', text: 'x'.repeat(OM_DOCUMENT_MAX_BYTES) });
    expect(() => sanitizeOmDocument(big)).toThrow(BadRequestException);

    // An inherited Object property is not a node type (a 400, not a 500 from iterating its "attributes").
    expect(() => sanitizeOmDocument(wrap({ type: 'constructor' }))).toThrow(BadRequestException);
    expect(() => sanitizeOmDocument(wrap({ type: 'toString' }))).toThrow(BadRequestException);
  });

  it('refuses (400), not 500, a value too deep to serialize (older Node throws RangeError)', () => {
    const stringify = jest.spyOn(JSON, 'stringify').mockImplementationOnce(() => {
      throw new RangeError('Maximum call stack size exceeded');
    });
    expect(() => sanitizeOmDocument(wrap({ type: 'text', text: 'x' }))).toThrow(BadRequestException);
    stringify.mockRestore();
  });

  it('keeps a long text node whole within the document limit', () => {
    const text = 'x'.repeat(25_000);
    const cleaned = sanitizeOmDocument(wrap({ type: 'text', text }));
    expect(JSON.stringify(cleaned)).toContain(text);
  });

  it('keeps lists nested five deep and headings up to level 6', () => {
    let list: unknown = { type: 'paragraph', content: [{ type: 'text', text: 'deep' }] };
    for (let i = 0; i < 5; i++) list = { type: 'bulletList', content: [{ type: 'listItem', content: [list] }] };
    expect(() => sanitizeOmDocument({ type: 'doc', content: [list] })).not.toThrow();

    const heading = sanitizeOmDocument({ type: 'doc', content: [{ type: 'heading', attrs: { level: 5 } }] });
    expect(heading.content?.[0].attrs).toEqual({ level: 5 });
  });

  it('normalises colours and sizes', () => {
    expect(toHexColor('#ABC')).toBe('#aabbcc');
    expect(toHexColor('red')).toBeNull();
    expect(toFontSize('14pt')).toBe('14pt');
    expect(toFontSize('200px')).toBeNull();
  });
});
