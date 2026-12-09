import * as ExcelJS from 'exceljs';
import { PassThrough } from 'stream';
import {
  buildDumpWorkbook,
  createDumpAllWriter,
  dumpAllFileName,
  contentsText,
  DumpContext,
  dumpFileName,
  DumpRow,
  flagsText,
  formatElapsed,
} from './afs-digitization-v3-dump';

const baseContext: DumpContext = {
  yearLabel: '2023-24',
  docType: 'cash_flow',
  auditType: 'audited',
  // 09 Dec 2026, 10:00 IST
  generatedAt: new Date('2026-12-09T04:30:00.000Z'),
};

function row(overrides: Partial<DumpRow> = {}): DumpRow {
  return {
    ulbCode: 'KA001',
    ulbName: 'Bengaluru',
    stateName: 'Karnataka',
    pdfUrlSigned: 'https://api/file/download?signature=pdf',
    pdfPageCount: 12,
    pdfSizeBytes: 2 * 1024 * 1024,
    isDuplicate: false,
    duplicateOfDocType: null,
    excelUrlSigned: 'https://api/file/download?signature=xl',
    digitization: {
      status: 'digitized',
      digitizedAt: new Date('2026-12-08T06:30:00.000Z'),
      elapsedMs: 125_000,
      jobId: 'job-1',
      isConsolidated: true,
      segments: [
        { docType: 'cash_flow', startPage: 1, endPage: 3 },
        { docType: 'bal_sheet', startPage: 4, endPage: 4, isDuplicate: true },
      ],
      scores: {
        isMismatch: false,
        ocrConfidenceScore: 91.25,
        accuracyScore: 97.5,
        arithmeticAssessment: 'NOT_APPLICABLE',
        overallAssessment: 'PASS',
      },
    },
    afsPdfUrlSigned: null,
    afsPdfPageCount: null,
    afsPdfSizeBytes: null,
    afsDigitization: null,
    afsExcelUrlSigned: null,
    ...overrides,
  };
}

async function readSheet(buffer: Buffer, name: string) {
  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.load(buffer as unknown as ArrayBuffer);
  const ws = workbook.getWorksheet(name)!;
  const headers = (ws.getRow(1).values as unknown[]).slice(1) as string[];
  const cell = (r: number, header: string) => ws.getRow(r).getCell(headers.indexOf(header) + 1).value;
  return { ws, headers, cell };
}

describe('afs-digitization-v3 dump', () => {
  describe('dumpFileName', () => {
    it('names the file after year, document and audit type, then the IST date', () => {
      expect(dumpFileName(baseContext)).toBe('afs_dump_2023-24_CashflowStatement_Audited_20261209.xlsx');
    });

    it('adds every page filter that is set (matches the ticket example)', () => {
      expect(dumpFileName({ ...baseContext, digitizationV3Status: 'failed' })).toBe(
        'afs_dump_2023-24_CashflowStatement_Audited_Failed_20261209.xlsx',
      );
      expect(
        dumpFileName({
          ...baseContext,
          docType: 'inc_exp_schedules',
          auditType: 'unAudited',
          digitizationV3Status: 'not-digitized',
          isConsolidated: false,
          isMismatch: true,
          // Start / end of 01 Dec and 05 Dec as the page sends them from IST
          digitizedFrom: '2026-11-30T18:30:00.000Z',
          digitizedTo: '2026-12-05T18:29:59.999Z',
        }),
      ).toBe(
        'afs_dump_2023-24_IncomeAndExpenditureSchedules_Unaudited_NotDigitized_SingleType_Mismatch_digitized-20261201-20261205_20261209.xlsx',
      );
    });

    it('uses the IST day, not the UTC one, near midnight', () => {
      // 08 Dec 20:00 UTC = 09 Dec 01:30 IST
      expect(dumpFileName({ ...baseContext, generatedAt: new Date('2026-12-08T20:00:00.000Z') })).toMatch(
        /_20261209\.xlsx$/,
      );
    });
  });

  describe('cell helpers', () => {
    it('formats durations like the page', () => {
      expect(formatElapsed(undefined)).toBeNull();
      expect(formatElapsed(850)).toBe('850 ms');
      expect(formatElapsed(12_300)).toBe('12.3 s');
      expect(formatElapsed(125_000)).toBe('2m 5s');
      expect(formatElapsed(3_900_000)).toBe('1h 5m');
    });

    it('describes the contents only for digitized files', () => {
      expect(contentsText(row().digitization)).toBe('CF · p1–3; BS · p4 (duplicate)');
      expect(contentsText({ status: 'digitized', segments: [] })).toBe('Nothing identified');
      expect(contentsText({ status: 'digitized', isLegacy: true })).toBe('Old flow (contents not analysed)');
      expect(contentsText({ status: 'failed' })).toBeNull();
      expect(contentsText(null)).toBeNull();
    });

    it('joins the flags', () => {
      expect(
        flagsText(
          { isDuplicate: true, duplicateOfDocType: 'bal_sheet' },
          { status: 'digitized', isConsolidated: true, scores: { isMismatch: true } },
        ),
      ).toBe('Duplicate of BS, Consolidated, Mismatch');
      expect(flagsText({ isDuplicate: false }, { status: 'queued' })).toBeNull();
    });
  });

  describe('buildDumpWorkbook', () => {
    it('writes one row per ULB with the values the page shows', async () => {
      const failed = row({
        ulbCode: 'KA002',
        ulbName: 'Mysuru',
        pdfUrlSigned: null,
        pdfPageCount: null,
        pdfSizeBytes: null,
        excelUrlSigned: null,
        isDuplicate: true,
        duplicateOfDocType: 'bal_sheet',
        digitization: {
          status: 'failed',
          error: 'Textract timed out',
          noOfPages: 7,
          // Scores of a failed job are never shown
          scores: { isMismatch: false, accuracyScore: 10 },
        },
        afsPdfUrlSigned: 'https://api/file/download?signature=afs',
        afsPdfPageCount: 5,
        afsPdfSizeBytes: 512 * 1024,
        afsDigitization: { status: 'queued' },
      });

      const buffer = await buildDumpWorkbook([row(), failed], baseContext);
      const { ws, cell } = await readSheet(buffer, 'City Documents');

      expect(ws.rowCount).toBe(3);

      expect(cell(2, 'ULB Code')).toBe('KA001');
      expect(cell(2, 'Year')).toBe('2023-24');
      expect(cell(2, 'Audit Type')).toBe('Audited');
      expect(cell(2, 'Document')).toBe('Cashflow Statement');
      expect(cell(2, 'PDF Pages')).toBe(12);
      expect(cell(2, 'PDF Size (MB)')).toBe(2);
      expect(cell(2, 'PDF Link')).toEqual({ text: 'Open PDF', hyperlink: 'https://api/file/download?signature=pdf' });
      expect(cell(2, 'Job Status')).toBe('Digitized');
      // 06:30 UTC shown as 12:00 IST
      expect((cell(2, 'Digitized At (IST)') as Date).toISOString()).toBe('2026-12-08T12:00:00.000Z');
      expect(cell(2, 'Duration')).toBe('2m 5s');
      expect(cell(2, 'OCR Confidence (%)')).toBe(91.25);
      expect(cell(2, 'Doc Match')).toBe('Yes');
      expect(cell(2, 'Confidence (%)')).toBe(97.5);
      expect(cell(2, 'Accuracy')).toBe('N/A');
      expect(cell(2, 'Overall')).toBe('PASS');
      expect(cell(2, 'Flags')).toBe('Consolidated');
      expect(cell(2, 'Error')).toBeNull();
      expect(cell(2, 'AFS Job Status')).toBeNull();

      expect(cell(3, 'PDF Pages')).toBe(7);
      expect(cell(3, 'PDF Link')).toBeNull();
      expect(cell(3, 'Job Status')).toBe('Failed');
      expect(cell(3, 'Confidence (%)')).toBeNull();
      expect(cell(3, 'Doc Match')).toBeNull();
      expect(cell(3, 'Flags')).toBe('Duplicate of BS');
      expect(cell(3, 'Error')).toBe('Textract timed out');
      expect(cell(3, 'AFS PDF Pages')).toBe(5);
      expect(cell(3, 'AFS PDF Size (MB)')).toBe(0.5);
      expect(cell(3, 'AFS Job Status')).toBe('Queued');
    });

    it('records the filters and row count on a second sheet', async () => {
      const buffer = await buildDumpWorkbook([row()], {
        ...baseContext,
        stateNames: ['Karnataka', 'Kerala'],
        ulbCount: 4,
        digitizationV3Status: 'failed',
        isMismatch: false,
      });
      const { ws } = await readSheet(buffer, 'Filters');
      const values = Object.fromEntries(
        ws.getRows(2, ws.rowCount - 1)!.map((r) => [r.getCell(1).value as string, r.getCell(2).value]),
      );

      expect(values['State']).toBe('Karnataka, Kerala');
      expect(values['City']).toBe('4 selected');
      expect(values['Job Status']).toBe('Failed');
      expect(values['Contents']).toBe('All');
      expect(values['Uploaded type']).toBe('Matches');
      expect(values['Rows']).toBe(1);
    });

    it('writes just the header for an empty selection', async () => {
      const buffer = await buildDumpWorkbook([], baseContext);
      const { ws } = await readSheet(buffer, 'City Documents');
      expect(ws.rowCount).toBe(1);
    });
  });

  describe('createDumpAllWriter', () => {
    async function writeAll(fill: (writer: ReturnType<typeof createDumpAllWriter>) => void) {
      const out = new PassThrough();
      const chunks: Buffer[] = [];
      out.on('data', (c: Buffer) => chunks.push(c));
      const done = new Promise((resolve) => out.on('end', resolve));
      const writer = createDumpAllWriter(out, baseContext.generatedAt);
      fill(writer);
      await writer.finish();
      await done;
      return Buffer.concat(chunks);
    }

    it('names the file with the IST date', () => {
      expect(dumpAllFileName(baseContext.generatedAt)).toBe('afs_dump_all_years_docs_20261209.xlsx');
    });

    it('streams rows of every slice, each with its own year / audit / document, and a summary', async () => {
      const buffer = await writeAll((writer) => {
        writer.addSlice([row()], { yearLabel: '2022-23', auditType: 'audited', docType: 'bal_sheet' });
        writer.addSlice([], { yearLabel: '2022-23', auditType: 'unAudited', docType: 'bal_sheet' });
        writer.addSlice([row({ ulbCode: 'KA002' }), row({ ulbCode: 'KA003' })], {
          yearLabel: '2023-24',
          auditType: 'unAudited',
          docType: 'inc_exp',
        });
      });

      const { ws, cell } = await readSheet(buffer, 'City Documents');
      expect(ws.rowCount).toBe(4);
      expect([cell(2, 'Year'), cell(2, 'Audit Type'), cell(2, 'Document')]).toEqual([
        '2022-23',
        'Audited',
        'Balance Sheet',
      ]);
      expect([cell(4, 'ULB Code'), cell(4, 'Year'), cell(4, 'Audit Type'), cell(4, 'Document')]).toEqual([
        'KA003',
        '2023-24',
        'Unaudited',
        'Income and Expenditure',
      ]);
      expect((cell(2, 'PDF Link') as ExcelJS.CellHyperlinkValue).hyperlink).toBe(
        'https://api/file/download?signature=pdf',
      );

      const summary = await readSheet(buffer, 'Summary');
      // Empty slices are left out of the summary
      expect(summary.cell(2, 'Rows')).toBe(1);
      expect(summary.cell(3, 'Document')).toBe('Income and Expenditure');
      expect(summary.cell(3, 'Rows')).toBe(2);
      expect([summary.cell(4, 'Year'), summary.cell(4, 'Rows')]).toEqual(['Total', 3]);
    });
  });
});
