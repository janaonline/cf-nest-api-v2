import * as XLSX from 'xlsx';
import { DATA_COLLECTION_EXCEL, DATA_COLLECTION_EXCEL_CHECK as CHECK } from '../constant';
import type {
  ExcelDataRow,
  ExcelItemColumn,
  ExcelTemplateMeta,
  ExcelUploadIssue,
  ParsedExcelWorkbook,
} from './data-collection-excel.types';

/**
 * Reads an uploaded copy of the approved data collection template.
 *
 * Uses SheetJS rather than ExcelJS: ExcelJS fails to open the approved template (it throws on the
 * template's cell comments). Only values are read — formulas are ignored, so Auto/System cells
 * (totals) are never trusted; the service re-derives them from the rule book.
 *
 * Problems are returned as issues, never thrown, so one upload can report everything at once.
 */
export function parseDataCollectionWorkbook(buffer: Buffer): ParsedExcelWorkbook {
  const fileIssues: ExcelUploadIssue[] = [];
  const empty = (meta?: ExcelTemplateMeta): ParsedExcelWorkbook => ({
    meta: meta ?? ({} as ExcelTemplateMeta),
    columns: [],
    columnByCode: new Map(),
    rows: [],
    ruleIdByCode: new Map(),
    fileIssues,
  });

  let workbook: XLSX.WorkBook;
  try {
    workbook = XLSX.read(buffer, { type: 'buffer', cellFormula: false, cellHTML: false, cellStyles: false });
  } catch {
    fileIssues.push(templateIssue('The file could not be read. Upload the template as an .xlsx file.'));
    return empty();
  }

  const meta = readTemplateMeta(workbook);
  if (!meta) {
    fileIssues.push(
      templateIssue('This is not the data collection template. Download the template and enter your data in it.'),
    );
    return empty();
  }

  const sheet = workbook.Sheets[meta.dataSheet];
  if (!sheet?.['!ref']) {
    fileIssues.push(templateIssue(`Sheet '${meta.dataSheet}' is missing. Do not rename or delete sheets.`));
    return empty(meta);
  }

  const columns = readItemColumns(sheet, meta, fileIssues);
  const columnByCode = new Map(columns.map((c) => [c.code, c]));
  const rows = fileIssues.length ? [] : readDataRows(sheet, meta, columns);

  return { meta, columns, columnByCode, rows, ruleIdByCode: readRuleIds(workbook), fileIssues };
}

// ─── Template structure ──────────────────────────────────────────────────────

function readTemplateMeta(workbook: XLSX.WorkBook): ExcelTemplateMeta | null {
  const sheet = workbook.Sheets[DATA_COLLECTION_EXCEL.META_SHEET];
  if (!sheet) return null;

  const values = new Map<string, string>();
  for (const [key, value] of XLSX.utils.sheet_to_json<unknown[]>(sheet, { header: 1, raw: true })) {
    if (typeof key === 'string') {
      const text = toText(value);
      if (text) values.set(key.trim(), text);
    }
  }

  const num = (key: string): number => Number(values.get(key));
  const meta: ExcelTemplateMeta = {
    templateVersion: values.get('templateVersion') ?? '',
    dataSheet: values.get('dataSheet') ?? '',
    codeRow: num('codeRow'),
    typeRow: num('typeRow'),
    ulbCodeColumn: values.get('ulbCodeColumn') ?? '',
    yearColumn: values.get('yearColumn') ?? '',
    firstDataRow: num('firstDataRow'),
    firstItemColumn: values.get('firstItemColumn') ?? '',
    lastItemColumn: values.get('lastItemColumn') ?? '',
    maxRows: num('maxRows'),
    years: (values.get('years') ?? '')
      .split(',')
      .map((year) => year.trim())
      .filter(Boolean),
  };

  const isValid =
    meta.templateVersion &&
    meta.dataSheet &&
    meta.ulbCodeColumn &&
    meta.yearColumn &&
    meta.firstItemColumn &&
    meta.lastItemColumn &&
    [meta.codeRow, meta.typeRow, meta.firstDataRow].every((n) => Number.isInteger(n) && n > 0);
  if (!isValid) return null;
  if (!Number.isInteger(meta.maxRows) || meta.maxRows <= 0) meta.maxRows = 5000;
  return meta;
}

/** Line-item columns between firstItemColumn and the end of the code row (system totals included). */
function readItemColumns(sheet: XLSX.WorkSheet, meta: ExcelTemplateMeta, issues: ExcelUploadIssue[]) {
  const range = XLSX.utils.decode_range(sheet['!ref'] as string);
  const first = XLSX.utils.decode_col(meta.firstItemColumn);
  const lastItem = XLSX.utils.decode_col(meta.lastItemColumn);
  const columns: ExcelItemColumn[] = [];
  const seen = new Set<string>();

  for (let c = first; c <= range.e.c; c++) {
    const column = XLSX.utils.encode_col(c);
    const code = cellText(sheet, column, meta.codeRow);
    if (!code) {
      // Gaps inside the line-item block mean a column was inserted or a code deleted
      if (c <= lastItem) {
        issues.push(
          templateIssue(
            `Column ${column} has no NMAM code in row ${meta.codeRow}. Do not insert columns or edit the code row.`,
          ),
        );
      }
      continue;
    }
    if (seen.has(code)) {
      issues.push(templateIssue(`NMAM code ${code} appears in more than one column (row ${meta.codeRow}).`));
      continue;
    }
    seen.add(code);
    columns.push({
      code,
      column,
      cellType: cellText(sheet, column, meta.typeRow),
      name: cellText(sheet, column, meta.codeRow - 1) || undefined,
    });
  }

  if (!columns.some((c) => c.cellType === 'Input')) {
    issues.push(templateIssue(`No input columns found in row ${meta.typeRow}. Do not edit the template structure.`));
  }
  return columns;
}

/** Maps NMAM code → mandatory value rule ID (V01…) from the Rules sheet's section C. */
function readRuleIds(workbook: XLSX.WorkBook): Map<string, string> {
  const ids = new Map<string, string>();
  const sheet = workbook.Sheets[DATA_COLLECTION_EXCEL.RULES_SHEET];
  if (!sheet) return ids;
  for (const row of XLSX.utils.sheet_to_json<unknown[]>(sheet, { header: 1, raw: true })) {
    const [id, code] = row;
    const codeText = toText(code);
    if (typeof id === 'string' && /^V\d+$/.test(id.trim()) && codeText) ids.set(codeText, id.trim());
  }
  return ids;
}

// ─── Data rows ───────────────────────────────────────────────────────────────

function readDataRows(sheet: XLSX.WorkSheet, meta: ExcelTemplateMeta, columns: ExcelItemColumn[]): ExcelDataRow[] {
  const range = XLSX.utils.decode_range(sheet['!ref'] as string);
  const lastRow = Math.min(range.e.r + 1, meta.firstDataRow + meta.maxRows - 1);
  const inputColumns = columns.filter((c) => c.cellType === 'Input');
  const rows: ExcelDataRow[] = [];
  const seenUlbYear = new Map<string, number>();

  for (let rowNumber = meta.firstDataRow; rowNumber <= lastRow; rowNumber++) {
    const ulbCode = cellText(sheet, meta.ulbCodeColumn, rowNumber);
    const yearCode = cellText(sheet, meta.yearColumn, rowNumber);
    const issues: ExcelUploadIssue[] = [];
    const inputs: Record<string, number> = {};
    let filledCells = 0;

    for (const col of inputColumns) {
      const cell = sheet[`${col.column}${rowNumber}`] as XLSX.CellObject | undefined;
      const parsed = readAmount(cell);
      if (parsed.kind === 'blank') continue;
      filledCells++;
      const at = { rowNumber, ulbCode, yearCode, cell: `${col.column}${rowNumber}`, lineItemCode: col.code };
      if (parsed.kind === 'text') {
        issues.push({
          ...at,
          value: parsed.raw,
          ruleId: CHECK.TEXT_IN_AMOUNT,
          message: 'Text in an amount cell. Enter a whole number, 0 if nil, or leave it blank if not reported.',
        });
      } else if (!Number.isInteger(parsed.value)) {
        issues.push({
          ...at,
          value: parsed.value,
          ruleId: CHECK.DECIMAL_AMOUNT,
          message: 'Amount has decimals. Enter whole rupees only.',
        });
      } else {
        inputs[col.code] = parsed.value;
      }
    }

    // Completely empty rows are ignored (template rule G08)
    if (!ulbCode && !yearCode && filledCells === 0) continue;

    const at = { rowNumber, ulbCode, yearCode };
    if (!ulbCode) {
      issues.push({
        ...at,
        cell: `${meta.ulbCodeColumn}${rowNumber}`,
        ruleId: CHECK.ULB_CODE_MISSING,
        message: 'ULB code is missing.',
      });
    }
    if (!yearCode) {
      issues.push({
        ...at,
        cell: `${meta.yearColumn}${rowNumber}`,
        ruleId: CHECK.YEAR_MISSING,
        message: 'Financial year is missing.',
      });
    }
    if (ulbCode && filledCells === 0) {
      issues.push({
        ...at,
        ruleId: CHECK.NO_AMOUNTS,
        message: 'ULB code entered but no amounts. Enter the amounts, or clear the ULB code if this row is not used.',
      });
    }
    if (ulbCode && yearCode) {
      const key = `${ulbCode}|${yearCode}`;
      const firstRow = seenUlbYear.get(key);
      if (firstRow !== undefined) {
        issues.push({
          ...at,
          ruleId: CHECK.DUPLICATE_ROW,
          message: `Same ULB and year as row ${firstRow}. Keep one row per ULB and year.`,
        });
      } else {
        seenUlbYear.set(key, rowNumber);
      }
    }

    rows.push({ rowNumber, ulbCode, yearCode, inputs, issues });
  }
  return rows;
}

type ParsedAmount = { kind: 'blank' } | { kind: 'number'; value: number } | { kind: 'text'; raw: unknown };

/** Blank = not reported. Plain digit strings (numbers stored as text) are accepted as numbers. */
function readAmount(cell: XLSX.CellObject | undefined): ParsedAmount {
  if (!cell || cell.v === undefined || cell.v === null) return { kind: 'blank' };
  if (cell.t === 'n') {
    const value = cell.v as number;
    return Number.isFinite(value) ? { kind: 'number', value } : { kind: 'text', raw: value };
  }
  if (cell.t === 's') {
    const text = String(cell.v).trim();
    if (!text) return { kind: 'blank' };
    if (/^-?\d+(\.\d+)?$/.test(text)) return { kind: 'number', value: Number(text) };
    return { kind: 'text', raw: text };
  }
  if (cell.t === 'z') return { kind: 'blank' };
  // Booleans, dates and Excel errors (#VALUE!, #REF!) are not amounts
  return { kind: 'text', raw: cell.w ?? cell.v };
}

function cellText(sheet: XLSX.WorkSheet, column: string, row: number): string {
  const cell = sheet[`${column}${row}`] as XLSX.CellObject | undefined;
  return toText(cell?.v);
}

/** Trimmed text of a string / number / boolean cell value; '' for anything else. */
function toText(value: unknown): string {
  if (typeof value === 'string') return value.trim();
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  return '';
}

function templateIssue(message: string): ExcelUploadIssue {
  return { ruleId: CHECK.TEMPLATE, message };
}
