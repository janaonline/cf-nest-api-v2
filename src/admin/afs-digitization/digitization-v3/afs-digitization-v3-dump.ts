import { Buffer } from 'buffer';
import * as ExcelJS from 'exceljs';
import type { Writable } from 'stream';
import { documentTypes } from '../constants/docTypes';

/**
 * Excel export of the v3 page's "City Documents" list ("Download Dump"): one row per ULB in the current
 * selection, with the same values the table shows, plus a second sheet recording which filters produced it.
 */

/** Links in the file are opened long after the download, so they outlive the page's ~24-minute links */
export const DUMP_LINK_VALIDITY_MS = 7 * 24 * 60 * 60 * 1000;

/** India Standard Time (UTC+05:30, no DST): dates in the file and in its name are shown in IST */
const IST_OFFSET_MS = 330 * 60 * 1000;

/** Short names, as on the page (BS, IE, ...) */
const DOC_TYPE_SHORT: Record<string, string> = {
  bal_sheet: 'BS',
  bal_sheet_schedules: 'BSS',
  inc_exp: 'IE',
  inc_exp_schedules: 'IES',
  cash_flow: 'CF',
  auditor_report: 'AR',
  unknown: 'Unidentified',
};

const STATUS_LABELS: Record<string, string> = {
  'not-digitized': 'Not digitized',
  queued: 'Queued',
  processing: 'Processing',
  digitized: 'Digitized',
  failed: 'Failed',
};

/** The digitization of one PDF, as `shapeRow` returns it */
export interface DumpDigitization {
  status: string;
  digitizedAt?: Date | string;
  elapsedMs?: number;
  error?: string;
  jobId?: string;
  isLegacy?: boolean;
  isConsolidated?: boolean;
  noOfPages?: number;
  segments?: { docType: string; startPage: number; endPage: number; isDuplicate?: boolean }[];
  scores?: {
    isMismatch?: boolean;
    ocrConfidenceScore?: number;
    accuracyScore?: number;
    arithmeticAssessment?: string;
    overallAssessment?: string;
  };
}

/** The fields of a list row (`shapeRow`) the export reads */
export interface DumpRow {
  ulbCode?: string;
  ulbName: string;
  stateName: string;
  pdfUrlSigned: string | null;
  pdfPageCount: number | null;
  pdfSizeBytes: number | null;
  isDuplicate?: boolean;
  duplicateOfDocType?: string | null;
  excelUrlSigned: string | null;
  digitization: DumpDigitization;
  afsPdfUrlSigned: string | null;
  afsPdfPageCount: number | null;
  afsPdfSizeBytes: number | null;
  afsDigitization: DumpDigitization | null;
  afsExcelUrlSigned: string | null;
}

/** The selection the rows came from: written to the Filters sheet and the file name */
export interface DumpContext {
  yearLabel: string;
  docType: string;
  auditType: string;
  populationCategory?: string;
  stateNames?: string[];
  ulbCount?: number;
  digitizationV3Status?: string;
  isConsolidated?: boolean;
  isMismatch?: boolean;
  digitizedFrom?: string;
  digitizedTo?: string;
  generatedAt: Date;
}

/** `bal_sheet` -> "Balance Sheet", as the filter sidebar names it */
function docTypeName(docType: string): string {
  return documentTypes.find((d) => d.key === docType)?.name ?? docType;
}

function auditTypeName(auditType: string): string {
  return auditType === 'unAudited' ? 'Unaudited' : auditType === 'audited' ? 'Audited' : auditType;
}

/** "Cashflow Statement" -> "CashflowStatement", "not-digitized" -> "NotDigitized" */
function pascal(text: string): string {
  return text
    .split(/[^A-Za-z0-9]+/)
    .filter(Boolean)
    .map((w) => w[0].toUpperCase() + w.slice(1))
    .join('');
}

/** The IST calendar day of an instant, as yyyymmdd */
function istDay(value: Date | string): string {
  return new Date(new Date(value).getTime() + IST_OFFSET_MS).toISOString().slice(0, 10).replace(/-/g, '');
}

/**
 * ExcelJS writes a Date as its UTC wall-clock time, so shift it by the IST offset to show IST in the cell.
 * Keeps the cell a real date (sortable / filterable in Excel).
 */
function istCell(value: Date | string | undefined): Date | null {
  if (!value) return null;
  const t = new Date(value).getTime();
  return Number.isNaN(t) ? null : new Date(t + IST_OFFSET_MS);
}

/**
 * e.g. `afs_dump_2023-24_CashflowStatement_Audited_Failed_20261209.xlsx`: year, document and audit type always,
 * then each page filter that is set, then the IST day it was generated.
 */
export function dumpFileName(ctx: DumpContext): string {
  const parts = ['afs_dump', ctx.yearLabel, pascal(docTypeName(ctx.docType)), auditTypeName(ctx.auditType)];
  if (ctx.digitizationV3Status) parts.push(pascal(ctx.digitizationV3Status));
  if (ctx.isConsolidated !== undefined) parts.push(ctx.isConsolidated ? 'Consolidated' : 'SingleType');
  if (ctx.isMismatch !== undefined) parts.push(ctx.isMismatch ? 'Mismatch' : 'Match');
  if (ctx.digitizedFrom || ctx.digitizedTo) {
    parts.push(
      `digitized-${ctx.digitizedFrom ? istDay(ctx.digitizedFrom) : 'start'}-${ctx.digitizedTo ? istDay(ctx.digitizedTo) : 'now'}`,
    );
  }
  parts.push(istDay(ctx.generatedAt));
  // Only characters that are safe in a Content-Disposition filename on every OS
  return `${parts.join('_').replace(/[^A-Za-z0-9._-]/g, '')}.xlsx`;
}

/** 850 -> "850 ms", 12_300 -> "12.3 s", 125_000 -> "2m 5s", 3_900_000 -> "1h 5m" (same as the page) */
export function formatElapsed(ms: number | null | undefined): string | null {
  if (ms == null || ms < 0) return null;
  if (ms < 1000) return `${Math.round(ms)} ms`;
  const totalSec = ms / 1000;
  if (totalSec < 60) return `${totalSec.toFixed(1)} s`;
  const totalMin = Math.floor(totalSec / 60);
  if (totalMin < 60) return `${totalMin}m ${Math.round(totalSec % 60)}s`;
  return `${Math.floor(totalMin / 60)}h ${totalMin % 60}m`;
}

function sizeMb(bytes: number | null | undefined): number | null {
  return bytes == null ? null : Math.round((bytes / (1024 * 1024)) * 100) / 100;
}

function shortDoc(docType: string | null | undefined): string {
  return docType ? (DOC_TYPE_SHORT[docType] ?? docType) : '';
}

/** NOT_APPLICABLE -> "N/A", SKIPPED -> "Skipped"; the rest as stored (PASS, PARTIAL, FAIL, UNVERIFIED) */
function assessLabel(value: string | undefined): string | null {
  if (!value) return null;
  if (value === 'NOT_APPLICABLE') return 'N/A';
  return value === 'SKIPPED' ? 'Skipped' : value;
}

/** "What the file contains" column: "BS · p1–3; IE · p4 (duplicate)" */
export function contentsText(info: DumpDigitization | null | undefined): string | null {
  if (!info) return null;
  if (info.isLegacy) return 'Old flow (contents not analysed)';
  if (info.status !== 'digitized') return null;
  if (!info.segments?.length) return 'Nothing identified';
  return info.segments
    .map((s) => {
      const pages = s.startPage === s.endPage ? `p${s.startPage}` : `p${s.startPage}–${s.endPage}`;
      return `${shortDoc(s.docType)} · ${pages}${s.isDuplicate ? ' (duplicate)' : ''}`;
    })
    .join('; ');
}

/** Flags column: "Duplicate of BS, Consolidated, Mismatch" */
export function flagsText(
  row: Pick<DumpRow, 'isDuplicate' | 'duplicateOfDocType'> | null,
  info: DumpDigitization | null | undefined,
): string | null {
  const flags: string[] = [];
  if (row?.isDuplicate) flags.push(`Duplicate of ${shortDoc(row.duplicateOfDocType) || 'another slot'}`);
  if (info?.isConsolidated) flags.push('Consolidated');
  if (info?.scores?.isMismatch) flags.push('Mismatch');
  return flags.length ? flags.join(', ') : null;
}

/** The score columns of one digitization; blank unless it is digitized with scores (as on the page) */
function scoreCells(info: DumpDigitization | null | undefined) {
  const s = info?.status === 'digitized' ? info.scores : undefined;
  return {
    ocrConfidence: s?.ocrConfidenceScore ?? null,
    docMatch: s ? (s.isMismatch ? 'No' : 'Yes') : null,
    confidence: s?.accuracyScore ?? null,
    accuracy: assessLabel(s?.arithmeticAssessment),
    overall: assessLabel(s?.overallAssessment),
  };
}

const LINK_KEYS = ['pdfLink', 'excelLink', 'afsPdfLink', 'afsExcelLink'] as const;
const LINK_FONT: Partial<ExcelJS.Font> = { color: { argb: 'FF0563C1' }, underline: true };
const DATE_FORMAT = 'dd mmm yyyy, hh:mm AM/PM';

function linkCell(url: string | null | undefined, text: string): ExcelJS.CellHyperlinkValue | null {
  return url ? { text, hyperlink: url } : null;
}

/** Columns of the "City Documents" sheet, shared by the filtered dump and the all-years dump */
const DUMP_COLUMNS: Partial<ExcelJS.Column>[] = [
  { header: 'ULB Code', key: 'ulbCode', width: 14 },
  { header: 'ULB Name', key: 'ulbName', width: 32 },
  { header: 'State', key: 'stateName', width: 20 },
  { header: 'Year', key: 'year', width: 10 },
  { header: 'Audit Type', key: 'auditType', width: 12 },
  { header: 'Document', key: 'docType', width: 24 },
  // The ULB's own PDF
  { header: 'PDF Pages', key: 'pdfPages', width: 10 },
  { header: 'PDF Size (MB)', key: 'pdfSize', width: 12, style: { numFmt: '0.00' } },
  { header: 'PDF Link', key: 'pdfLink', width: 12 },
  { header: 'Job Status', key: 'status', width: 14 },
  { header: 'Digitized At (IST)', key: 'digitizedAt', width: 20, style: { numFmt: DATE_FORMAT } },
  { header: 'Duration', key: 'duration', width: 12 },
  { header: 'OCR Confidence (%)', key: 'ocrConfidence', width: 14, style: { numFmt: '0.0' } },
  { header: 'Doc Match', key: 'docMatch', width: 10 },
  { header: 'Confidence (%)', key: 'confidence', width: 14, style: { numFmt: '0.0' } },
  { header: 'Accuracy', key: 'accuracy', width: 12 },
  { header: 'Overall', key: 'overall', width: 12 },
  { header: 'What the file contains', key: 'contents', width: 40 },
  { header: 'Flags', key: 'flags', width: 28 },
  { header: 'Excel Link', key: 'excelLink', width: 12 },
  { header: 'Error', key: 'error', width: 40 },
  { header: 'Job ID', key: 'jobId', width: 38 },
  // A PDF uploaded by the AFS team from the page (blank when there is none)
  { header: 'AFS PDF Pages', key: 'afsPdfPages', width: 12 },
  { header: 'AFS PDF Size (MB)', key: 'afsPdfSize', width: 14, style: { numFmt: '0.00' } },
  { header: 'AFS PDF Link', key: 'afsPdfLink', width: 12 },
  { header: 'AFS Job Status', key: 'afsStatus', width: 14 },
  { header: 'AFS Digitized At (IST)', key: 'afsDigitizedAt', width: 20, style: { numFmt: DATE_FORMAT } },
  { header: 'AFS Duration', key: 'afsDuration', width: 12 },
  { header: 'AFS OCR Confidence (%)', key: 'afsOcrConfidence', width: 14, style: { numFmt: '0.0' } },
  { header: 'AFS Doc Match', key: 'afsDocMatch', width: 12 },
  { header: 'AFS Confidence (%)', key: 'afsConfidence', width: 14, style: { numFmt: '0.0' } },
  { header: 'AFS Accuracy', key: 'afsAccuracy', width: 12 },
  { header: 'AFS Overall', key: 'afsOverall', width: 12 },
  { header: 'AFS What the file contains', key: 'afsContents', width: 40 },
  { header: 'AFS Flags', key: 'afsFlags', width: 20 },
  { header: 'AFS Excel Link', key: 'afsExcelLink', width: 14 },
  { header: 'AFS Error', key: 'afsError', width: 40 },
];

/** The year / audit type / doc type a batch of rows belongs to */
export interface DumpSlice {
  yearLabel: string;
  auditType: string;
  docType: string;
}

/** Sets the columns, header style, frozen panes and auto filter of a "City Documents" sheet */
function setUpDocumentsSheet(ws: ExcelJS.Worksheet) {
  ws.columns = DUMP_COLUMNS;
  const header = ws.getRow(1);
  header.font = { bold: true };
  header.alignment = { vertical: 'middle', wrapText: true };
  ws.autoFilter = { from: { row: 1, column: 1 }, to: { row: 1, column: DUMP_COLUMNS.length } };
}

/** One sheet row: the values the page shows for this ULB in this slice */
function rowValues(row: DumpRow, slice: DumpSlice) {
  const info = row.digitization;
  const afs = row.afsDigitization;
  const afsScores = scoreCells(afs);
  return {
    ulbCode: row.ulbCode ?? null,
    ulbName: row.ulbName,
    stateName: row.stateName,
    year: slice.yearLabel,
    auditType: auditTypeName(slice.auditType),
    docType: docTypeName(slice.docType),
    pdfPages: row.pdfPageCount ?? info.noOfPages ?? null,
    pdfSize: sizeMb(row.pdfSizeBytes),
    pdfLink: linkCell(row.pdfUrlSigned, 'Open PDF'),
    status: STATUS_LABELS[info.status] ?? info.status,
    digitizedAt: istCell(info.digitizedAt),
    duration: formatElapsed(info.elapsedMs),
    ...scoreCells(info),
    contents: contentsText(info),
    flags: flagsText(row, info),
    excelLink: linkCell(row.excelUrlSigned, 'Open Excel'),
    error: info.status === 'failed' ? (info.error ?? null) : null,
    jobId: info.jobId ?? null,

    afsPdfPages: row.afsPdfPageCount ?? null,
    afsPdfSize: sizeMb(row.afsPdfSizeBytes),
    afsPdfLink: linkCell(row.afsPdfUrlSigned, 'Open PDF'),
    afsStatus: afs ? (STATUS_LABELS[afs.status] ?? afs.status) : null,
    afsDigitizedAt: istCell(afs?.digitizedAt),
    afsDuration: formatElapsed(afs?.elapsedMs),
    afsOcrConfidence: afsScores.ocrConfidence,
    afsDocMatch: afsScores.docMatch,
    afsConfidence: afsScores.confidence,
    afsAccuracy: afsScores.accuracy,
    afsOverall: afsScores.overall,
    afsContents: contentsText(afs),
    afsFlags: flagsText(null, afs),
    afsExcelLink: linkCell(row.afsExcelUrlSigned, 'Open Excel'),
    afsError: afs?.status === 'failed' ? (afs.error ?? null) : null,
  };
}

function styleLinks(row: ExcelJS.Row) {
  for (const key of LINK_KEYS) {
    const cell = row.getCell(key);
    if (cell.value) cell.font = LINK_FONT;
  }
}

export async function buildDumpWorkbook(rows: DumpRow[], ctx: DumpContext): Promise<Buffer> {
  const workbook = new ExcelJS.Workbook();
  workbook.created = ctx.generatedAt;

  const ws = workbook.addWorksheet('City Documents', { views: [{ state: 'frozen', ySplit: 1, xSplit: 3 }] });
  setUpDocumentsSheet(ws);
  for (const row of rows) styleLinks(ws.addRow(rowValues(row, ctx)));

  addFiltersSheet(workbook, ctx, rows.length);

  return Buffer.from((await workbook.xlsx.writeBuffer()) as ArrayBuffer);
}

/** e.g. `afs_dump_all_years_docs_20261209.xlsx` */
export function dumpAllFileName(generatedAt: Date): string {
  return `afs_dump_all_years_docs_${istDay(generatedAt)}.xlsx`;
}

/**
 * The all-years dump: too big to hold in memory, so rows are written to `stream` slice by slice as they are loaded
 * (and bytes keep flowing to the client, so a proxy does not time the request out). Call `addSlice` for each
 * year / audit type / doc type, then `finish` once: it adds a Summary sheet (rows per slice) and ends the stream.
 */
export function createDumpAllWriter(stream: Writable, generatedAt: Date) {
  const workbook = new ExcelJS.stream.xlsx.WorkbookWriter({ stream, useStyles: true, useSharedStrings: false });
  workbook.created = generatedAt;
  const ws = workbook.addWorksheet('City Documents', { views: [{ state: 'frozen', ySplit: 1, xSplit: 3 }] });
  setUpDocumentsSheet(ws);
  ws.getRow(1).commit();

  const counts: (DumpSlice & { rows: number })[] = [];

  return {
    addSlice(rows: DumpRow[], slice: DumpSlice) {
      for (const row of rows) {
        const added = ws.addRow(rowValues(row, slice));
        styleLinks(added);
        added.commit();
      }
      if (rows.length) counts.push({ ...slice, rows: rows.length });
    },

    async finish() {
      ws.commit();
      const summary = workbook.addWorksheet('Summary');
      summary.columns = [
        { header: 'Year', key: 'year', width: 10 },
        { header: 'Audit Type', key: 'auditType', width: 12 },
        { header: 'Document', key: 'docType', width: 30 },
        { header: 'Rows', key: 'rows', width: 10 },
      ];
      summary.getRow(1).font = { bold: true };
      for (const c of counts) {
        summary
          .addRow({
            year: c.yearLabel,
            auditType: auditTypeName(c.auditType),
            docType: docTypeName(c.docType),
            rows: c.rows,
          })
          .commit();
      }
      const total = summary.addRow({ year: 'Total', rows: counts.reduce((sum, c) => sum + c.rows, 0) });
      total.font = { bold: true };
      total.commit();
      summary.addRow({}).commit();
      summary
        .addRow({ year: 'Every year, audit type and document; only rows with a ULB or AFS-uploaded PDF' })
        .commit();
      const at = summary.addRow({ year: 'Generated at (IST)', docType: istCell(generatedAt) });
      at.getCell('docType').numFmt = DATE_FORMAT;
      at.commit();
      summary.commit();
      await workbook.commit();
    },
  };
}

/** Second sheet: which filters produced the rows, how many, and when */
function addFiltersSheet(workbook: ExcelJS.Workbook, ctx: DumpContext, rowCount: number) {
  const ws = workbook.addWorksheet('Filters');
  ws.columns = [
    { header: 'Filter', key: 'filter', width: 22 },
    { header: 'Value', key: 'value', width: 60 },
  ];
  ws.getRow(1).font = { bold: true };

  const fmtDay = (v: string) => {
    const d = istDay(v);
    return `${d.slice(6, 8)}-${d.slice(4, 6)}-${d.slice(0, 4)}`;
  };
  const entries: [string, string | number | Date][] = [
    ['Year', ctx.yearLabel],
    ['Document', docTypeName(ctx.docType)],
    ['Audit Type', auditTypeName(ctx.auditType)],
    ['Population', ctx.populationCategory || 'All'],
    ['State', ctx.stateNames?.length ? ctx.stateNames.join(', ') : 'All'],
    ['City', ctx.ulbCount ? `${ctx.ulbCount} selected` : 'All'],
    [
      'Job Status',
      ctx.digitizationV3Status ? (STATUS_LABELS[ctx.digitizationV3Status] ?? ctx.digitizationV3Status) : 'All',
    ],
    ['Contents', ctx.isConsolidated === undefined ? 'All' : ctx.isConsolidated ? 'Consolidated' : 'Single type'],
    ['Uploaded type', ctx.isMismatch === undefined ? 'All' : ctx.isMismatch ? 'Mismatch' : 'Matches'],
    [
      'Digitized between',
      ctx.digitizedFrom || ctx.digitizedTo
        ? `${ctx.digitizedFrom ? fmtDay(ctx.digitizedFrom) : '…'} – ${ctx.digitizedTo ? fmtDay(ctx.digitizedTo) : '…'}`
        : 'Any time',
    ],
    ['Rows', rowCount],
    ['Generated at (IST)', istCell(ctx.generatedAt) as Date],
  ];
  for (const [filter, value] of entries) ws.addRow({ filter, value });
  ws.getCell(`B${entries.length + 1}`).numFmt = 'dd mmm yyyy, hh:mm AM/PM';
}
