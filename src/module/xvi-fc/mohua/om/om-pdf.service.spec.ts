import { PDFDocument } from 'pdf-lib';
import PDFKitDocument from 'pdfkit';
import type { ClaimLetterFullDocument } from 'src/module/xvi-fc/state/claim-letter/types/claim-letter-document.types';
import { buildOmContent } from './om-content.builder';
import { buildOmDocument } from './om-document.builder';
import { OmPdfService } from './om-pdf.service';

const row = (key: string) => ({
  key,
  condition: [
    { runs: [{ text: 'Number of duly constituted ULBs with elected bodies in place as on the date of claim' }] },
  ],
  status: [{ runs: [{ text: 'Complied: ', bold: true }, { text: '107/123 (87%) ULBs as per the State certificate' }] }],
});

const columns = [
  { header: 'S. No.', kind: 'serial' },
  { header: 'ULB Name', kind: 'name' },
  { header: 'Election Status', kind: 'value' },
  { header: 'Audited Accounts submitted', kind: 'yesNo' },
  { header: 'Tied grant Allocation (₹ lakh)', kind: 'amount' },
  { header: 'Untied grant allocation (₹ lakh)', kind: 'amount' },
];
const ulbRows = (count: number) =>
  Array.from({ length: count }, (_, i) => ({
    ulbId: `u${i}`,
    cells: [String(i + 1), 'Kumarghat Municipal Council Municipality', 'Constituted', 'Yes', '154.76', '154.76'],
  }));

const content = (rows: number, eligibleUlbs = 3) =>
  buildOmContent({
    claimLetterId: 'c1',
    letter: {
      refNo: 'CL/AP/2026-27/1-2',
      stateName: 'Andhra Pradesh',
      designYearLabel: '2026-27',
      installment: 1,
      counts: { stateUlbTotal: 123 },
      letter: { compliance: Array.from({ length: rows }, (_, i) => row(`${String.fromCharCode(65 + (i % 26))}.`)) },
      annexure: {
        title: 'Annexure',
        columns,
        lists: [
          { key: 'ELIGIBLE', heading: '1. List of Eligible ULBs', subheading: 'ULBs in this proposal.', total: 0 },
          { key: 'INELIGIBLE', heading: '2. List of Ineligible ULBs', subheading: 'For record.', total: 0 },
        ],
      },
      rowsByList: { ELIGIBLE: ulbRows(eligibleUlbs), INELIGIBLE: [] },
    } as unknown as ClaimLetterFullDocument,
    ulbCount: 12,
    totalAmount: 500_000_000,
    yearAllocation: 15_620_000_000,
    omNumber: 'F-1/2026',
    omDate: '2026-11-04',
  });

describe('OmPdfService', () => {
  const service = new OmPdfService();

  it('draws the OM as a PDF', async () => {
    const buffer = await service.render(content(11));

    expect(buffer.subarray(0, 4).toString()).toBe('%PDF');
    expect((await PDFDocument.load(buffer)).getPageCount()).toBeGreaterThanOrEqual(1);
  });

  it('carries a long compliance table onto further pages', async () => {
    const short = (await PDFDocument.load(await service.render(content(1)))).getPageCount();
    const long = (await PDFDocument.load(await service.render(content(40)))).getPageCount();

    expect(long).toBeGreaterThan(short);
  });

  it("prints the claim letter's ULB lists after the OM on landscape pages, continuing a long list", async () => {
    const pages = (await PDFDocument.load(await service.render(content(11, 200)))).getPages();
    const withoutLists = (
      await PDFDocument.load(await service.render({ ...content(11), ulbLists: undefined }))
    ).getPageCount();

    expect(pages.length).toBeGreaterThan(withoutLists + 1);
    pages.slice(withoutLists).forEach((page) => expect(page.getWidth()).toBeGreaterThan(page.getHeight()));
  });

  it('prints the edited document: the system OM as a document, with the ULB lists after it', async () => {
    const c = content(11, 200);
    const values = { omNumber: 'F-1/2026', omDate: '2026-11-04' };
    const pages = (
      await PDFDocument.load(await service.render(c, { document: buildOmDocument(c), values }))
    ).getPages();

    expect(pages[0].getHeight()).toBeGreaterThan(pages[0].getWidth());
    expect(pages[pages.length - 1].getWidth()).toBeGreaterThan(pages[pages.length - 1].getHeight());
  });

  it('draws every node and mark the editor has, across pages', async () => {
    const t = (text: string, marks: { type: string; attrs?: Record<string, unknown> }[] = []) => ({
      type: 'text',
      text,
      marks,
    });
    const p = (...content: object[]) => ({ type: 'paragraph', attrs: { textAlign: 'justify' }, content });
    const cell = (type: string, text: string, colspan = 1) => ({ type, attrs: { colspan }, content: [p(t(text))] });
    const document = {
      type: 'doc',
      content: [
        { type: 'heading', attrs: { level: 1, textAlign: 'center' }, content: [t('Heading')] },
        p(
          { type: 'omField', attrs: { key: 'omNumber' } },
          t(' bold ', [{ type: 'bold' }]),
          t('italic ', [{ type: 'italic' }]),
          t('under ', [{ type: 'underline' }]),
          t('strike ', [{ type: 'strike' }]),
          t('code ', [{ type: 'code' }]),
          t('link ', [{ type: 'link', attrs: { href: 'https://cityfinance.in' } }]),
          t('₹ coloured', [
            { type: 'textStyle', attrs: { color: '#c00000', backgroundColor: '#ffff00', fontSize: '16pt' } },
          ]),
          { type: 'hardBreak' },
          t('x'.repeat(400)),
        ),
        {
          type: 'bulletList',
          content: [
            {
              type: 'listItem',
              content: [
                p(t('bullet')),
                {
                  type: 'orderedList',
                  attrs: { start: 3 },
                  content: [{ type: 'listItem', content: [p(t('nested'))] }],
                },
              ],
            },
          ],
        },
        { type: 'blockquote', content: [p(t('quoted'))] },
        { type: 'codeBlock', content: [t('const a = 1;')] },
        { type: 'horizontalRule' },
        {
          type: 'table',
          content: [
            { type: 'tableRow', content: [cell('tableHeader', 'A'), cell('tableHeader', 'B')] },
            ...Array.from({ length: 80 }, (_, i) => ({
              type: 'tableRow',
              content: [cell('tableCell', `row ${i}`, 2)],
            })),
          ],
        },
      ],
    };
    const buffer = await service.render(
      { ...content(1), ulbLists: undefined },
      {
        document: document as never,
        values: { omNumber: 'F-1', omDate: null },
      },
    );

    expect((await PDFDocument.load(buffer)).getPageCount()).toBeGreaterThan(1);
  });

  it('moves a rule that does not fit to a new page instead of off the page', async () => {
    const pages = (
      await PDFDocument.load(
        await service.render({ ...content(1), ulbLists: undefined }, {
          document: { type: 'doc', content: Array.from({ length: 80 }, () => ({ type: 'horizontalRule' })) },
          values: { omNumber: 'F-1', omDate: null },
        } as never),
      )
    ).getPageCount();

    expect(pages).toBeGreaterThan(1);
  });

  const renderDoc = (nodes: unknown[]) =>
    service.render({ ...content(1), ulbLists: undefined }, {
      document: { type: 'doc', content: nodes },
      values: { omNumber: 'F-1', omDate: null },
    } as never);

  it('keeps a three-digit list marker on one line (no wrapping width)', async () => {
    const text = jest.spyOn(PDFKitDocument.prototype, 'text');
    const para = (t: string) => ({ type: 'paragraph', content: [{ type: 'text', text: t }] });
    await renderDoc([
      { type: 'orderedList', attrs: { start: 100 }, content: [{ type: 'listItem', content: [para('A')] }] },
    ]);

    const call = text.mock.calls.find((c) => c[0] === '100.');
    expect(call).toBeDefined();
    expect((call![3] as { width?: number } | undefined)?.width).toBeUndefined();
    text.mockRestore();
  });

  it('splits a table row taller than a page so all its text lands on pages', async () => {
    const text = jest.spyOn(PDFKitDocument.prototype, 'text');
    const para = (t: string) => ({ type: 'paragraph', content: [{ type: 'text', text: t }] });
    const cell = { type: 'tableCell', content: Array.from({ length: 100 }, (_, i) => para(`Line ${i}`)) };
    const buffer = await renderDoc([{ type: 'table', content: [{ type: 'tableRow', content: [cell, cell] }] }]);

    expect((await PDFDocument.load(buffer)).getPageCount()).toBeGreaterThan(1);
    const bottom = 841.89 - 72;
    const lines = text.mock.calls.filter((c) => String(c[0]).startsWith('Line') || /^\d+$/.test(String(c[0])));
    expect(lines.length).toBeGreaterThan(0);
    for (const c of lines) expect(c[2] as number).toBeLessThan(bottom);
    text.mockRestore();
  });

  it('keeps a cell after a merged cell (rowspan) in its own column', async () => {
    const text = jest.spyOn(PDFKitDocument.prototype, 'text');
    const cell = (t: string, rowspan?: number) => ({
      type: 'tableCell',
      ...(rowspan ? { attrs: { rowspan } } : {}),
      content: [{ type: 'paragraph', content: [{ type: 'text', text: t }] }],
    });
    await renderDoc([
      {
        type: 'table',
        content: [
          { type: 'tableRow', content: [cell('Aa', 2), cell('Bb')] },
          { type: 'tableRow', content: [cell('Cc')] },
        ],
      },
    ]);

    const x = (t: string) => text.mock.calls.find((c) => c[0] === t)![1] as number;
    expect(x('Cc')).toBeCloseTo(x('Bb'), 0);
    text.mockRestore();
  });

  it('starts the marker on the same page as its large first line', async () => {
    const text = jest.spyOn(PDFKitDocument.prototype, 'text');
    const addPage = jest.spyOn(PDFKitDocument.prototype, 'addPage');
    const big = { type: 'textStyle', attrs: { fontSize: '36pt' } };
    const item = {
      type: 'listItem',
      content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Large', marks: [big] }] }],
    };
    await service.render({ ...content(1), ulbLists: undefined }, {
      // One short paragraph first, so an item starts in the gap where a 12pt marker fits but the 36pt line does not.
      document: {
        type: 'doc',
        content: [
          { type: 'paragraph', content: [{ type: 'text', text: 'Intro' }] },
          { type: 'bulletList', content: Array.from({ length: 25 }, () => item) },
        ],
      },
      values: { omNumber: 'F-1', omDate: null },
    } as never);

    // Every "Large" is drawn right after its own marker, never with a page break in between.
    const order = [...text.mock.invocationCallOrder.map((n, i) => ({ n, what: String(text.mock.calls[i][0]) }))]
      .concat(addPage.mock.invocationCallOrder.map((n) => ({ n, what: 'PAGE' })))
      .sort((a, b) => a.n - b.n)
      .map((e) => e.what);
    order.forEach((what, i) => {
      if (what === '•') expect(order[i + 1]).toBe('Large');
    });
    text.mockRestore();
    addPage.mockRestore();
  });
});
