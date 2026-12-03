import type { DataCollectionPeriod } from '../constant';

/**
 * Layout of the approved upload template, read from its hidden `_meta` sheet so the parser
 * follows the file instead of hard-coding cell positions.
 */
export type ExcelTemplateMeta = {
  templateVersion: string;
  dataSheet: string;
  /** 1-based row holding NMAM codes (row 6 in v2026.1); line item names sit one row above. */
  codeRow: number;
  /** 1-based row holding the cell type per column: Input / Auto / System. */
  typeRow: number;
  ulbCodeColumn: string;
  yearColumn: string;
  firstDataRow: number;
  firstItemColumn: string;
  lastItemColumn: string;
  maxRows: number;
  /** Financial years offered by the template's year dropdown (e.g. 2021-22,…,2024-25). */
  years: string[];
};

/** The uploaded file as received from multer (memory storage). */
export type UploadedExcelFile = {
  buffer: Buffer;
  originalname: string;
  size?: number;
};

/** One line-item column of the data sheet. */
export type ExcelItemColumn = {
  code: string;
  /** Column letter, e.g. "F". */
  column: string;
  /** Cell type from the template's type row: Input (read), Auto / System (formulas, ignored). */
  cellType: string;
  /** Line item name from the row above the code row, when present. */
  name?: string;
};

/**
 * One problem found in an uploaded file. Row-level issues carry rowNumber; file-level ones
 * (wrong file, changed structure) do not. ruleId points to the template's Rules sheet.
 */
export type ExcelUploadIssue = {
  rowNumber?: number;
  ulbCode?: string;
  yearCode?: string;
  /** Cell address, e.g. "F12". */
  cell?: string;
  lineItemCode?: string;
  lineItemName?: string;
  value?: unknown;
  ruleId?: string;
  message: string;
};

/** One filled data row: the ULB + year and the typed (Input) amounts keyed by NMAM code. */
export type ExcelDataRow = {
  rowNumber: number;
  ulbCode: string;
  yearCode: string;
  inputs: Record<string, number>;
  issues: ExcelUploadIssue[];
};

export type ParsedExcelWorkbook = {
  meta: ExcelTemplateMeta;
  columns: ExcelItemColumn[];
  columnByCode: Map<string, ExcelItemColumn>;
  rows: ExcelDataRow[];
  /** NMAM code → mandatory value rule ID (V01…) from the file's Rules sheet. */
  ruleIdByCode: Map<string, string>;
  fileIssues: ExcelUploadIssue[];
};

/** Overall result of an upload. VALIDATION_FAILED means nothing was saved. */
export type ExcelUploadStatus = 'SUCCESS' | 'VALIDATION_FAILED' | 'PARTIALLY_SAVED';

export type ExcelUploadRowResult = {
  rowNumber: number;
  ulbCode: string;
  yearCode: string;
  outcome: 'SUBMITTED' | 'MODIFIED' | 'NO_CHANGE' | 'FAILED';
  message?: string;
};

export type ExcelErrorReport = {
  fileName: string;
  mimeType: string;
  /** The error workbook, base64-encoded; the client turns it into a file download. */
  base64: string;
};

export type ExcelUploadResult = {
  /** DataCollectionUploadLog id; use it to re-download the original file / error report later. */
  uploadId?: string;
  status: ExcelUploadStatus;
  /** Template version read from the file's _meta sheet (absent when the file is not the template). */
  templateVersion?: string;
  /** Period the user selected for the file (set on a saved upload). */
  period?: DataCollectionPeriod;
  message: string;
  summary: {
    rowsRead: number;
    rowsWithErrors: number;
    errorCount: number;
    submitted: number;
    modified: number;
    unchanged: number;
    failed: number;
  };
  rows: ExcelUploadRowResult[];
  /** First issues only (see DATA_COLLECTION_EXCEL.MAX_ISSUES_IN_RESPONSE); the full list is in errorReport. */
  issues: ExcelUploadIssue[];
  errorReport?: ExcelErrorReport;
};

/** One ULB × year cell of the upload status grid. */
export type UploadStatusCell = {
  yearCode: string;
  status: 'SUBMITTED' | 'NOT_SUBMITTED';
  /** Period the stored figures cover; null when submitted through the API (no period). */
  period?: DataCollectionPeriod | null;
  periodLabel?: string | null;
  /** Periods the upload screen may offer for this ULB + year: the stored one (correction) or later. */
  allowedPeriods: DataCollectionPeriod[];
  templateVersion?: string;
  lastUpdatedAt?: Date;
  /** API (integration client) or EXCEL_UPLOAD; records written before uploads existed count as API. */
  source?: string;
  /** Name of the portal user behind the latest Excel write; null for API writes. */
  lastUpdatedBy?: string | null;
};

export type UploadStatusUlb = {
  ulbCode: string;
  ulbName: string;
  years: UploadStatusCell[];
};

/** An earlier upload with fresh signed links to its files (null when a file is not available). */
export type UploadSummary = {
  uploadId: string;
  fileName: string;
  status: string;
  uploadedAt: Date;
  period?: DataCollectionPeriod;
  periodLabel?: string;
  templateVersion?: string;
  rowsRead?: number;
  errorCount?: number;
  rows: Array<{ rowNumber: number; ulbCode: string; yearCode: string; outcome: string; message?: string }>;
  files: { original: string | null; errorReport: string | null };
  linksExpireInSeconds: number;
};

export type UploadStatusResponse = {
  /** Period dropdown options, in order. */
  periods: Array<{ value: DataCollectionPeriod; label: string }>;
  /** Financial years in the grid, latest first. */
  years: string[];
  ulbs: UploadStatusUlb[];
  /** The requesting user's most recent upload, if any. */
  lastUpload: UploadSummary | null;
};
