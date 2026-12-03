import ExcelJS from 'exceljs';
import type { ExcelUploadIssue } from './data-collection-excel.types';

type ErrorReportContext = {
  uploadedFileName: string;
  rowsRead: number;
  rowsWithErrors: number;
};

/**
 * Builds the workbook returned when an upload fails validation: an 'Errors' sheet with one line
 * per problem (row, cell, line item, rule ID, what to fix) and a short 'Summary' sheet.
 * Nothing from the upload was saved when this report is produced.
 */
export async function buildExcelErrorReport(issues: ExcelUploadIssue[], context: ErrorReportContext): Promise<Buffer> {
  const workbook = new ExcelJS.Workbook();
  workbook.created = new Date();

  const errors = workbook.addWorksheet('Errors', { views: [{ state: 'frozen', ySplit: 1 }] });
  errors.columns = [
    { header: 'S.No', key: 'serial', width: 7 },
    { header: 'Excel Row', key: 'rowNumber', width: 10 },
    { header: 'ULB Code', key: 'ulbCode', width: 13 },
    { header: 'Financial Year', key: 'yearCode', width: 14 },
    { header: 'Cell', key: 'cell', width: 9 },
    { header: 'NMAM Code', key: 'lineItemCode', width: 22 },
    { header: 'Line Item', key: 'lineItemName', width: 38 },
    { header: 'Value Entered', key: 'value', width: 15 },
    { header: 'Rule ID', key: 'ruleId', width: 9 },
    { header: 'Error – what to fix', key: 'message', width: 90 },
  ];

  sortIssues(issues).forEach((issue, index) => {
    errors.addRow({
      serial: index + 1,
      rowNumber: issue.rowNumber ?? 'File',
      ulbCode: issue.ulbCode ?? '',
      yearCode: issue.yearCode ?? '',
      cell: issue.cell ?? '',
      lineItemCode: issue.lineItemCode ?? '',
      lineItemName: issue.lineItemName ?? '',
      value: formatValue(issue.value),
      ruleId: issue.ruleId ?? '',
      message: issue.message,
    });
  });

  const header = errors.getRow(1);
  header.font = { bold: true, color: { argb: 'FFFFFFFF' } };
  header.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFC0392B' } };
  header.alignment = { vertical: 'middle', wrapText: true };
  errors.getColumn('message').alignment = { wrapText: true, vertical: 'top' };
  errors.autoFilter = { from: { row: 1, column: 1 }, to: { row: 1, column: errors.columns.length } };

  const summary = workbook.addWorksheet('Summary');
  summary.columns = [
    { key: 'label', width: 28 },
    { key: 'value', width: 80 },
  ];
  summary.addRows([
    { label: 'Uploaded file', value: context.uploadedFileName },
    { label: 'Checked at', value: new Date().toISOString() },
    { label: 'Rows read', value: context.rowsRead },
    { label: 'Rows with errors', value: context.rowsWithErrors },
    { label: 'Total errors', value: issues.length },
    {
      label: 'Result',
      value: 'Nothing was saved. Fix every error listed in the Errors sheet, then upload the file again.',
    },
    { label: 'Rule IDs', value: "See the 'Rules' sheet in the template for what each Rule ID means." },
  ]);
  summary.getColumn('label').font = { bold: true };

  return Buffer.from(await workbook.xlsx.writeBuffer());
}

/** File-level problems first, then by row and cell so the list follows the sheet. */
function sortIssues(issues: ExcelUploadIssue[]): ExcelUploadIssue[] {
  return [...issues].sort((a, b) => {
    const rowA = a.rowNumber ?? 0;
    const rowB = b.rowNumber ?? 0;
    if (rowA !== rowB) return rowA - rowB;
    return columnIndex(a.cell) - columnIndex(b.cell);
  });
}

/** Column position of a cell address ("AB12" → 28); 0 when there is no cell. */
function columnIndex(cell?: string): number {
  const letters = cell?.match(/^[A-Z]+/)?.[0];
  if (!letters) return 0;
  return [...letters].reduce((acc, ch) => acc * 26 + ch.charCodeAt(0) - 64, 0);
}

function formatValue(value: unknown): string | number {
  if (value === undefined || value === null) return '';
  if (typeof value === 'number' || typeof value === 'string') return value;
  return JSON.stringify(value);
}
