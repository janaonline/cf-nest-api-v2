import * as XLSX from 'xlsx';

export type Cells = Record<string, string | number>;

/**
 * Builds a small workbook with the same structure as the approved template:
 * _meta → Data Entry (names row 5, codes row 6, types row 7, data from row 10) + Rules.
 * Columns: A ulbCode, C yearCode, F 110 (Auto), G 11001 (Input), H 11002 (Input), I computed.totIncome (System).
 */
export const buildTemplateWorkbook = (
  dataCells: Cells = {},
  options: { meta?: boolean; codes?: Cells } = {},
): Buffer => {
  const workbook = XLSX.utils.book_new();
  if (options.meta !== false) {
    XLSX.utils.book_append_sheet(
      workbook,
      XLSX.utils.aoa_to_sheet([
        ['templateVersion', '2026.1'],
        ['dataSheet', 'Data Entry'],
        ['codeRow', 6],
        ['typeRow', 7],
        ['ulbCodeColumn', 'A'],
        ['yearColumn', 'C'],
        ['firstDataRow', 10],
        ['firstItemColumn', 'F'],
        ['lastItemColumn', 'H'],
        ['maxRows', 50],
      ]),
      '_meta',
    );
  }
  const cells: Cells = {
    A6: 'ulbCode',
    C6: 'yearCode',
    F5: 'Tax Revenue',
    G5: 'Property Tax',
    H5: 'Water tax',
    I5: 'Total Income',
    F6: '110',
    G6: '11001',
    H6: '11002',
    I6: 'computed.totIncome',
    F7: 'Auto',
    G7: 'Input',
    H7: 'Input',
    I7: 'System',
    ...options.codes,
    ...dataCells,
  };
  const sheet: XLSX.WorkSheet = {};
  for (const [address, value] of Object.entries(cells)) {
    sheet[address] = typeof value === 'number' ? { t: 'n', v: value } : { t: 's', v: value };
  }
  sheet['!ref'] = 'A1:I40';
  XLSX.utils.book_append_sheet(workbook, sheet, 'Data Entry');
  XLSX.utils.book_append_sheet(
    workbook,
    XLSX.utils.aoa_to_sheet([
      ['ID', 'NMAM Code'],
      ['V01', '110'],
      ['V02', '11001'],
    ]),
    'Rules',
  );
  return XLSX.write(workbook, { type: 'buffer', bookType: 'xlsx' }) as Buffer;
};
