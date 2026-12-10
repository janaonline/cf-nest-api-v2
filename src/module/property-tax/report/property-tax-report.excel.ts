import { Workbook, type Borders, type Cell } from 'exceljs';
import { NOT_AVAILABLE, NOT_AVAILABLE_NOTE } from './property-tax-report.constants';

export interface PropertyTaxReportRow {
  cityCode: string;
  stateName: string;
  cityName: string;
  population: number | null;
  year: string;
  /** Label of the source the value came from; empty when no source had one. */
  source: string;
  /** ₹ crore, or null for N/A. */
  valueInCrore: number | null;
}

// Layout follows the shared "Property_Tax_sample_template" workbook.
const HEADER_FILL = 'FF1F3864'; // Blue, Accent 1, Darker 50%
const WHITE = 'FFFFFFFF';
const POPULATION_FORMAT = '_(* #,##0_);_(* \\(#,##0\\);_(* "-"??_);_(@_)';
const CRORE_FORMAT = '#,##0.00';
const THIN: Partial<Borders> = {
  top: { style: 'thin' },
  left: { style: 'thin' },
  bottom: { style: 'thin' },
  right: { style: 'thin' },
};

const COLUMNS: { header: string; width: number; center?: boolean }[] = [
  { header: 'S No.', width: 6.5, center: true },
  { header: 'City Code', width: 10 },
  { header: 'State name', width: 18 },
  { header: 'City name', width: 34 },
  { header: 'Census 2011 Population', width: 21 },
  { header: 'Source', width: 26 },
  { header: 'Year', width: 9.5, center: true },
  { header: 'Property Tax', width: 13 },
];

/** Builds the Property Tax report (one sheet, title row, header row, one row per city per year). */
export async function buildPropertyTaxWorkbook(rows: PropertyTaxReportRow[]): Promise<Buffer> {
  const workbook = new Workbook();
  workbook.creator = 'cityfinance';
  const sheet = workbook.addWorksheet('Property Tax');

  COLUMNS.forEach((col, i) => (sheet.getColumn(i + 1).width = col.width));
  sheet.getColumn(10).width = 22;

  // Row 1: title band.
  sheet.mergeCells('A1:C1');
  sheet.mergeCells('D1:G1');
  setTitle(sheet.getCell('A1'), 'Ministry of Housing and Urban Affairs', 'left');
  setTitle(sheet.getCell('D1'), 'Property Tax Data (₹Cr.)', 'center');
  setTitle(sheet.getCell('H1'), 'cityfinance', 'left');
  for (const addr of ['A1', 'B1', 'C1', 'D1', 'E1', 'F1', 'G1']) sheet.getCell(addr).border = THIN;
  const note = sheet.getCell('J1');
  note.value = NOT_AVAILABLE_NOTE;
  note.font = { name: 'Calibri', size: 9 };

  // Row 2: header.
  const header = sheet.getRow(2);
  COLUMNS.forEach((col, i) => {
    const cell = header.getCell(i + 1);
    cell.value = col.header;
    cell.font = { name: 'Calibri', size: 11, bold: true, color: { argb: WHITE } };
    cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: HEADER_FILL } };
    cell.border = THIN;
    cell.alignment = { vertical: 'middle', horizontal: col.center ? 'center' : 'left', wrapText: true };
  });

  rows.forEach((row, index) => {
    const excelRow = sheet.addRow([
      index + 1,
      toCode(row.cityCode),
      row.stateName,
      row.cityName,
      row.population ?? NOT_AVAILABLE,
      row.source,
      row.year,
      row.valueInCrore === null ? NOT_AVAILABLE : round(row.valueInCrore, 4),
    ]);
    excelRow.eachCell({ includeEmpty: true }, (cell, col) => {
      if (col > COLUMNS.length) return;
      cell.font = { name: 'Calibri', size: 11 };
      cell.border = THIN;
      if (COLUMNS[col - 1].center) cell.alignment = { horizontal: 'center' };
    });
    if (row.population !== null) excelRow.getCell(5).numFmt = POPULATION_FORMAT;
    const value = excelRow.getCell(8);
    if (row.valueInCrore === null) value.alignment = { horizontal: 'right' };
    else value.numFmt = CRORE_FORMAT;
  });

  const buffer = await workbook.xlsx.writeBuffer();
  return Buffer.from(buffer as ArrayBuffer);
}

function setTitle(cell: Cell, text: string, horizontal: 'left' | 'center'): void {
  cell.value = text;
  cell.font = { name: 'Calibri', size: 11, bold: true };
  cell.alignment = { horizontal, vertical: 'middle' };
}

/** Census/SBM codes are numeric in the template; keep anything else as text. */
function toCode(code: string): number | string {
  return /^\d{1,15}$/.test(code) ? Number(code) : code;
}

function round(value: number, digits: number): number {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}
