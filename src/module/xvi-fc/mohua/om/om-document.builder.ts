import { printedText } from 'src/module/xvi-fc/state/claim-letter/helpers/claim-letter-letter.helpers';
import type {
  ClaimLetterParagraph,
  ClaimLetterRun,
} from 'src/module/xvi-fc/state/claim-letter/types/claim-letter-document.types';
import type { OmContent, OmDocMark, OmDocNode } from './om.types';

/** The locked inline chip for the "No." and "Dated" boxes (key: omNumber / omDate). */
export const OM_FIELD_NODE = 'omField';

type Align = 'left' | 'center' | 'right' | 'justify';

/** Editor column widths (px) of the two system tables: the PDF's per-mille shares x 0.6. */
const COMPLIANCE_COLWIDTHS = [54, 264, 282];
const RECOMMENDATION_COLWIDTHS = [108, 198, 294];

/**
 * The system OM as an editable TipTap document, in the order the PDF prints it: the "No." line, letterhead, address
 * with "Dated", title, subject, intro, rows A-K, the numbered paragraphs (2., 3., 4. as ordered lists, so a point the
 * SO adds is numbered too), the recommendation table, enclosure, signature and addressee. The ULB lists are not part
 * of it: they stay system-generated pages after the OM.
 */
export function buildOmDocument(content: OmContent): OmDocNode {
  return {
    type: 'doc',
    content: [
      paragraph(content.number, 'left'),
      blank(),
      ...content.letterhead.map((p) => paragraph(p, 'center', ['bold'])),
      blank(),
      ...content.address.map((p) => paragraph(p, 'right')),
      blank(),
      { type: 'paragraph', attrs: { textAlign: 'center' }, content: [text(content.title, ['bold', 'underline'])] },
      paragraph(content.subject, 'justify'),
      paragraph(content.intro, 'justify'),
      table(
        content.complianceHeaders,
        content.compliance.map((row) => [[{ runs: [{ text: row.key }] }], row.condition, row.status]),
        COMPLIANCE_COLWIDTHS,
      ),
      numbered([content.analysis]),
      table(content.recommendationHeaders, [content.recommendation.map((p) => [p])], RECOMMENDATION_COLWIDTHS),
      numbered(content.closing),
      paragraph(content.enclosure, 'left'),
      blank(),
      ...content.signature.map((p) => paragraph(p, 'right')),
      blank(),
      ...content.addressee.map((p) => paragraph(p, 'left')),
    ],
  };
}

function paragraph(p: ClaimLetterParagraph, align: Align, extraMarks: string[] = []): OmDocNode {
  const inline = p.runs.flatMap((run) => inlineNodes(run, extraMarks));
  return { type: 'paragraph', attrs: { textAlign: align }, ...(inline.length && { content: inline }) };
}

function blank(): OmDocNode {
  return { type: 'paragraph', attrs: { textAlign: 'left' } };
}

/** A run as editor nodes: a field slot becomes the locked chip; '\n' becomes a line break. */
function inlineNodes(run: ClaimLetterRun, extraMarks: string[]): OmDocNode[] {
  if (run.field) return [{ type: OM_FIELD_NODE, attrs: { key: run.field } }];
  const marks = [...(run.bold ? ['bold'] : []), ...extraMarks.filter((m) => !(m === 'bold' && run.bold))];
  return printedText(run)
    .split('\n')
    .flatMap((line, i) => [...(i ? [{ type: 'hardBreak' }] : []), ...(line ? [text(line, marks)] : [])]);
}

function text(value: string, marks: string[]): OmDocNode {
  const markNodes: OmDocMark[] = marks.map((type) => ({ type }));
  return { type: 'text', text: value, ...(markNodes.length && { marks: markNodes }) };
}

/** Paragraphs numbered "2.", "3." ... as one ordered list starting at the first number. */
function numbered(paragraphs: ClaimLetterParagraph[]): OmDocNode {
  const start = Number.parseInt(paragraphs[0]?.number ?? '1', 10) || 1;
  return {
    type: 'orderedList',
    attrs: { start },
    content: paragraphs.map((p) => ({ type: 'listItem', content: [paragraph({ runs: p.runs }, 'justify')] })),
  };
}

/** A bordered table: a bold header row, then one row per entry, each cell holding its paragraphs. */
function table(headers: string[], rows: ClaimLetterParagraph[][][], colwidths: number[]): OmDocNode {
  const cell = (type: 'tableHeader' | 'tableCell', paragraphs: ClaimLetterParagraph[], i: number): OmDocNode => ({
    type,
    attrs: { colspan: 1, rowspan: 1, colwidth: [colwidths[i]] },
    content: paragraphs.length
      ? paragraphs.map((p) => paragraph(p.number ? { runs: [{ text: `${p.number} ` }, ...p.runs] } : p, 'left'))
      : [blank()],
  });
  return {
    type: 'table',
    content: [
      {
        type: 'tableRow',
        content: headers.map((h, i) => cell('tableHeader', [{ runs: [{ text: h, bold: true }] }], i)),
      },
      ...rows.map((row) => ({
        type: 'tableRow',
        content: row.map((paragraphs, i) => cell('tableCell', paragraphs, i)),
      })),
    ],
  };
}
