import { Workbook, type Borders } from 'exceljs';
import { NOT_AVAILABLE, NOT_AVAILABLE_NOTE } from './property-tax-report.constants';
import { NATIONAL_EMBLEM_PNG_BASE64 } from './property-tax-report.emblem';

export interface PropertyTaxWorkbookRow {
  stateName: string;
  lgdCode: string;
  name: string;
  /** ₹ crore per year, null for N/A. */
  values: (number | null)[];
  /** Source labels used for this row, in priority order. */
  sources: string[];
}

export interface PropertyTaxWorkbookInput {
  years: string[];
  /** Shown under STATE / UT. */
  statesLabel: string;
  /** The picked cities, shown under the states when a City filter is applied; empty otherwise. */
  citiesLabel?: string;
  downloadedOn: Date;
  /** For the Glossary sheet. */
  sources: { glossaryName: string; definition: string }[];
  /** Grouped by state (each state's rows together). */
  rows: PropertyTaxWorkbookRow[];
}

// Layout and colours follow the shared "Property_Tax_Collection_Excel_Template" workbook.
const NAVY = 'FF27364A';
const BRAND_BLUE = 'FF00A9E0';
/** "finance" in the logo: the template's theme Text 2 (#0E2841) lightened 25%. */
const BRAND_SLATE = 'FF4A5E71';
/** Row 1 band: the template's theme Background 1 darkened 15%. */
const BRAND_BAND = 'FFD9D9D9';
const BLACK = 'FF000000';
const BAND_BLUE = 'FF3879A6';
const LIGHT_FILL = 'FFF0F4F8';
const WHITE = 'FFFFFFFF';
const MUTED = 'FF64748B';
const FONT = 'Arial';
const GLOSSARY_FONT = 'Calibri';
const CRORE_FORMAT = '_(* #,##0.00_);_(* \\(#,##0.00\\);_(* "-"??_);_(@_)';
const THIN: Partial<Borders> = {
  top: { style: 'thin' },
  left: { style: 'thin' },
  bottom: { style: 'thin' },
  right: { style: 'thin' },
};
export const PROPERTY_TAX_SHEET_NAME = 'Property Tax Dump';
const GLOSSARY_NOTE = '*Note - Property Tax Collection Figures include Property Tax, Water Tax and Sewerage Tax.';

/** Fixed columns before the year columns: Sl. No., State Name, LGD Code, ULB Name. */
const LEAD_COLUMNS = 4;
/** Fits any amount up to ₹ 99,999.99 crore in the accounting format. */
const YEAR_COLUMN_WIDTH = 11;

/** Builds the Property Tax report: a Glossary sheet and the data sheet (one row per ULB, one column per year). */
export async function buildPropertyTaxWorkbook(input: PropertyTaxWorkbookInput): Promise<Buffer> {
  const workbook = new Workbook();
  workbook.creator = 'cityfinance';
  addGlossary(workbook, input.sources);
  addDataSheet(workbook, input);
  // Open on the data sheet; the Glossary stays first, as in the template.
  workbook.views = [{ activeTab: 1, firstSheet: 0, x: 0, y: 0, width: 20000, height: 12000, visibility: 'visible' }];

  const buffer = await workbook.xlsx.writeBuffer();
  return Buffer.from(buffer as ArrayBuffer);
}

function addGlossary(workbook: Workbook, sources: PropertyTaxWorkbookInput['sources']): void {
  const sheet = workbook.addWorksheet('Glossary');
  sheet.getColumn(1).width = 29.2;
  sheet.getColumn(2).width = 47.4;

  const header = sheet.getRow(1);
  ['Data Source', 'Definition'].forEach((text, i) => {
    const cell = header.getCell(i + 1);
    cell.value = text;
    cell.font = { name: GLOSSARY_FONT, size: 11, bold: true };
    cell.alignment = { horizontal: 'center', vertical: 'middle', wrapText: true };
    cell.border = THIN;
  });

  sources.forEach((source, i) => {
    const row = sheet.getRow(i + 2);
    const name = row.getCell(1);
    name.value = source.glossaryName;
    name.font = { name: GLOSSARY_FONT, size: 11, bold: true };
    const definition = row.getCell(2);
    definition.value = source.definition;
    definition.font = { name: GLOSSARY_FONT, size: 11 };
    for (const cell of [name, definition]) {
      cell.alignment = { vertical: 'top', wrapText: true };
      cell.border = THIN;
    }
    // Roughly 50 characters per line in column B; Excel doesn't grow wrapped rows on its own.
    row.height = Math.max(28, Math.ceil(source.definition.length / 50) * 14);
  });

  const note = sheet.getCell(sources.length + 3, 1);
  note.value = GLOSSARY_NOTE;
  note.font = { name: GLOSSARY_FONT, size: 11, bold: true };
}

function addDataSheet(workbook: Workbook, input: PropertyTaxWorkbookInput): void {
  const { years, rows } = input;
  const sheet = workbook.addWorksheet(PROPERTY_TAX_SHEET_NAME, {
    views: [{ state: 'frozen', ySplit: 7, zoomScale: 80, zoomScaleNormal: 80 }],
  });
  const firstYearCol = LEAD_COLUMNS + 1;
  const lastYearCol = LEAD_COLUMNS + years.length;
  const sourceCol = lastYearCol + 1;

  // The template's widths, widened only where this report's data would not fit (Arial 10 text is about 0.82
  // width units a character). Columns A + B hold the 22pt "cityfinance" logo, which needs about 30 units to stay
  // on one line, so B never goes below 22; year columns get one fixed width that fits any amount, so every
  // file looks the same whatever the filter.
  const textFit = (min: number, texts: string[]) => Math.min(48, Math.max(min, ...texts.map((t) => t.length * 0.82)));
  sheet.getColumn(1).width = Math.max(8, String(rows.length).length + 4);
  sheet.getColumn(2).width = textFit(
    22,
    rows.map((r) => r.stateName),
  );
  sheet.getColumn(3).width = 10.16;
  sheet.getColumn(4).width = textFit(
    22.66,
    rows.map((r) => r.name),
  );
  years.forEach((_, i) => {
    const widest = Math.max(...rows.map((r) => r.values[i]).map((v) => (v === null ? 0 : amountText(v).length)));
    sheet.getColumn(firstYearCol + i).width = Math.max(YEAR_COLUMN_WIDTH, widest + 1.8);
  });
  sheet.getColumn(sourceCol).width = 25.75;

  // Row 1: grey band with the "cityfinance" logo (left) and the emblem + ministry (over the last four columns).
  sheet.getRow(1).height = 38;
  const ministryCol = Math.max(LEAD_COLUMNS, sourceCol - 3);
  for (let col = 1; col <= sourceCol; col++) sheet.getCell(1, col).fill = solid(BRAND_BAND);
  sheet.mergeCells(1, 1, 1, 2);
  const brand = sheet.getCell(1, 1);
  const brandFont = { name: FONT, size: 22, bold: true };
  brand.value = {
    richText: [
      { text: 'city', font: { ...brandFont, color: { argb: BRAND_BLUE } } },
      { text: 'finance', font: { ...brandFont, color: { argb: BRAND_SLATE } } },
    ],
  };
  brand.font = { ...brandFont, color: { argb: BRAND_BLUE } };
  // No wrapping: a narrow logo cell must never break "cityfinance" over two lines.
  brand.alignment = { horizontal: 'left', vertical: 'middle', wrapText: false };
  sheet.mergeCells(1, ministryCol, 1, sourceCol);
  const ministry = sheet.getCell(1, ministryCol);
  ministry.value = 'Ministry of Housing and Urban Affairs  |  Government of India ';
  ministry.font = { name: FONT, size: 10, bold: true, color: { argb: BLACK } };
  ministry.alignment = { horizontal: 'center', vertical: 'middle', wrapText: true };
  // The emblem sits just left of the ministry text, straddling the column boundary as in the template.
  const emblem = workbook.addImage({ base64: NATIONAL_EMBLEM_PNG_BASE64, extension: 'png' });
  // Same anchor as the template: from the column before the ministry block (offsets in EMU), 39 × 42 px.
  const anchor = { nativeCol: ministryCol - 2, nativeColOff: 255593, nativeRow: 0, nativeRowOff: 39689 };
  sheet.addImage(emblem, {
    tl: anchor as unknown as { col: number; row: number },
    ext: { width: 39, height: 42 },
    editAs: 'oneCell',
  });

  // Row 2: title.
  sheet.getRow(2).height = 44;
  sheet.mergeCells(2, 1, 2, sourceCol);
  const title = sheet.getCell(2, 1);
  title.fill = solid(WHITE);
  title.value = 'Property Tax Collection Data';
  title.font = { name: FONT, size: 26, bold: true, color: { argb: NAVY } };
  title.alignment = { horizontal: 'center', vertical: 'middle' };

  // A City filter is named on its own line under the states.
  const statesText = input.citiesLabel ? `${input.statesLabel}\nULB: ${input.citiesLabel}` : input.statesLabel;

  // Rows 3-4: what the report covers. With a single year there is no room for a separate year block.
  const blocks: { label: string; value: string | Date; from: number; to: number; numFmt?: string }[] = [
    { label: 'STATE / UT', value: statesText, from: 1, to: LEAD_COLUMNS },
    { label: 'FINANCIAL YEAR(S)', value: years.join(', '), from: firstYearCol, to: lastYearCol },
    {
      label: 'DOWNLOADED ON',
      value: istDate(input.downloadedOn),
      from: sourceCol,
      to: sourceCol,
      numFmt: 'dd mmmm yyyy',
    },
  ];
  sheet.getRow(3).height = 22;
  // Row 4 wraps inside its blocks (12pt bold is ~1.25 width units a character); the template allows 56 for two lines.
  const blockWidth = (from: number, to: number) =>
    Array.from({ length: to - from + 1 }, (_, i) => sheet.getColumn(from + i).width ?? 8.66).reduce((a, b) => a + b, 0);
  const lines = Math.max(
    statesText
      .split('\n')
      .reduce((sum, line) => sum + Math.max(1, Math.ceil((line.length * 1.25) / blockWidth(1, LEAD_COLUMNS))), 0),
    Math.ceil((years.join(', ').length * 1.25) / blockWidth(firstYearCol, lastYearCol)),
    1,
  );
  sheet.getRow(4).height = lines === 1 ? 30 : Math.min(120, 24 + lines * 16);
  for (const block of blocks) {
    if (block.to > block.from) {
      sheet.mergeCells(3, block.from, 3, block.to);
      sheet.mergeCells(4, block.from, 4, block.to);
    }
    const label = sheet.getCell(3, block.from);
    label.value = block.label;
    label.font = { name: FONT, size: 10, bold: true, color: { argb: NAVY } };
    const value = sheet.getCell(4, block.from);
    value.value = block.value;
    value.font = { name: FONT, size: 12, bold: true, color: { argb: NAVY } };
    if (block.numFmt) value.numFmt = block.numFmt;
    for (let col = block.from; col <= block.to; col++) {
      for (const row of [3, 4]) {
        const cell = sheet.getCell(row, col);
        cell.fill = solid(LIGHT_FILL);
        cell.border = THIN;
        cell.alignment =
          block.from === sourceCol
            ? { vertical: 'middle', wrapText: true }
            : { horizontal: 'left', vertical: 'middle', wrapText: true };
      }
    }
  }

  // Row 5: N/A note. Row 6: units band.
  sheet.getRow(5).height = 25;
  sheet.getRow(6).height = 25;
  sheet.mergeCells(5, 1, 5, sourceCol);
  const note = sheet.getCell(5, 1);
  note.value = NOT_AVAILABLE_NOTE;
  note.font = { name: FONT, size: 10, color: { argb: MUTED } };
  note.fill = solid(WHITE);
  note.alignment = { horizontal: 'left', vertical: 'middle', wrapText: true };
  sheet.mergeCells(6, 1, 6, sourceCol);
  const band = sheet.getCell(6, 1);
  band.value = ' AMOUNTS IN ₹ CRORE';
  band.font = { name: FONT, size: 10, bold: true, color: { argb: WHITE } };
  band.fill = solid(BAND_BLUE);
  band.alignment = { horizontal: 'center', vertical: 'middle' };

  // Row 7: header.
  const header = sheet.getRow(7);
  header.height = 34;
  ['Sl. No.', 'State Name', 'LGD Code', 'ULB Name', ...years, 'Source'].forEach((text, i) => {
    const cell = header.getCell(i + 1);
    cell.value = text;
    cell.font = { name: FONT, size: 11, bold: true, color: { argb: WHITE } };
    cell.fill = solid(NAVY);
    cell.border = THIN;
    cell.alignment = { vertical: 'middle', wrapText: true };
  });

  // Data rows, with the state name merged down its block of ULBs.
  let rowNumber = 8;
  let stateStart = rowNumber;
  rows.forEach((row, index) => {
    const excelRow = sheet.getRow(rowNumber);
    excelRow.height = 23;
    const shade = rowNumber % 2 === 1;
    const cells: (string | number | null)[] = [
      index + 1,
      row.stateName,
      toCode(row.lgdCode),
      row.name,
      // Full precision (the cell format shows 2 decimals), so Excel rounds exactly like the Report page.
      ...row.values.map((v) => (v === null ? NOT_AVAILABLE : round(v, 10))),
      row.sources.length ? row.sources.join(', ') : NOT_AVAILABLE,
    ];
    cells.forEach((value, i) => {
      const col = i + 1;
      const cell = excelRow.getCell(col);
      cell.value = value;
      cell.font = { name: FONT, size: 10, color: { argb: NAVY } };
      cell.border = THIN;
      cell.alignment = { vertical: 'middle' };
      const isYear = col >= firstYearCol && col <= lastYearCol;
      // Year cells alternate across the row as well as down it, as in the template.
      cell.fill = solid((isYear ? (rowNumber + col) % 2 === 1 : shade) ? LIGHT_FILL : WHITE);
      if (isYear) {
        if (typeof value === 'number') cell.numFmt = CRORE_FORMAT;
        else cell.alignment = { horizontal: 'right', vertical: 'middle' };
      } else if (col === 3 && typeof value === 'number') {
        cell.numFmt = '0';
      } else if (col === 4) {
        cell.alignment = { wrapText: true, vertical: 'middle' };
      }
    });

    const next = rows[index + 1];
    if (!next || next.stateName !== row.stateName) {
      if (rowNumber > stateStart) sheet.mergeCells(stateStart, 2, rowNumber, 2);
      const stateCell = sheet.getCell(stateStart, 2);
      stateCell.fill = solid(WHITE);
      stateCell.alignment = { horizontal: 'center', vertical: 'middle', wrapText: true };
      stateStart = rowNumber + 1;
    }
    rowNumber++;
  });

  if (!rows.length) {
    sheet.mergeCells(8, 1, 8, sourceCol);
    const empty = sheet.getCell(8, 1);
    empty.value = 'No ULBs match the selected filters.';
    empty.font = { name: FONT, size: 10, italic: true, color: { argb: MUTED } };
    empty.alignment = { horizontal: 'center' };
  }
}

/** Roughly how Excel shows an amount in the accounting format (for column widths). */
function amountText(value: number): string {
  return value.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

function solid(argb: string) {
  return { type: 'pattern' as const, pattern: 'solid' as const, fgColor: { argb } };
}

/** Today's date in India, as a date-only value (ExcelJS writes dates as UTC). */
function istDate(date: Date): Date {
  const [y, m, d] = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(date).split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d));
}

/** LGD codes are numeric in the template; keep anything else (including a leading zero) as text. */
function toCode(code: string): number | string | null {
  if (!code) return null; // no LGD code: leave the cell empty
  return /^[1-9]\d{0,14}$/.test(code) ? Number(code) : code;
}

function round(value: number, digits: number): number {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}
