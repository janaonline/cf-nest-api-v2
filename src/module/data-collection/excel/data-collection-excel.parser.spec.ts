import { readFileSync } from 'fs';
import { join } from 'path';
import { parseDataCollectionWorkbook } from './data-collection-excel.parser';
import { buildTemplateWorkbook as buildWorkbook } from './data-collection-excel.test-utils';

describe('parseDataCollectionWorkbook', () => {
  it('reads template layout, columns and rule IDs', () => {
    const parsed = parseDataCollectionWorkbook(buildWorkbook());
    expect(parsed.fileIssues).toEqual([]);
    expect(parsed.meta.templateVersion).toBe('2026.1');
    expect(parsed.columns.map((c) => [c.code, c.column, c.cellType])).toEqual([
      ['110', 'F', 'Auto'],
      ['11001', 'G', 'Input'],
      ['11002', 'H', 'Input'],
      ['computed.totIncome', 'I', 'System'],
    ]);
    expect(parsed.columnByCode.get('11001')?.name).toBe('Property Tax');
    expect(parsed.ruleIdByCode.get('110')).toBe('V01');
    expect(parsed.rows).toEqual([]);
  });

  it('reads Input amounts only; Auto/System cells are ignored', () => {
    const parsed = parseDataCollectionWorkbook(
      buildWorkbook({ A10: 802992, C10: '2022-23', F10: 999, G10: 500, H10: 0, I10: 7 }),
    );
    expect(parsed.rows).toEqual([
      { rowNumber: 10, ulbCode: '802992', yearCode: '2022-23', inputs: { '11001': 500, '11002': 0 }, issues: [] },
    ]);
  });

  it('accepts amounts stored as plain digit text and treats blank text as not reported', () => {
    const parsed = parseDataCollectionWorkbook(buildWorkbook({ A10: 'C1', C10: '2022-23', G10: ' 1200 ', H10: '  ' }));
    expect(parsed.rows[0].inputs).toEqual({ '11001': 1200 });
    expect(parsed.rows[0].issues).toEqual([]);
  });

  it('ignores completely empty rows', () => {
    const parsed = parseDataCollectionWorkbook(buildWorkbook({ A12: 'C1', C12: '2022-23', G12: 5 }));
    expect(parsed.rows.map((r) => r.rowNumber)).toEqual([12]);
  });

  it.each([
    ['S05', { A10: 'C1', C10: '2022-23', G10: 'NA' }, 'G10'],
    ['S07', { A10: 'C1', C10: '2022-23', G10: 10.5 }, 'G10'],
    ['S01', { C10: '2022-23', G10: 5 }, 'A10'],
    ['S02', { A10: 'C1', G10: 5 }, 'C10'],
  ])('flags %s at the right cell', (ruleId, cells, cell) => {
    const parsed = parseDataCollectionWorkbook(buildWorkbook(cells));
    expect(parsed.rows[0].issues).toEqual([expect.objectContaining({ ruleId, cell, rowNumber: 10 })]);
  });

  it('flags S06 for a ULB code without amounts', () => {
    const parsed = parseDataCollectionWorkbook(buildWorkbook({ A10: 'C1', C10: '2022-23' }));
    expect(parsed.rows[0].issues).toEqual([expect.objectContaining({ ruleId: 'S06' })]);
  });

  it('flags S04 on the repeat of a ULB + year, pointing to the first row', () => {
    const parsed = parseDataCollectionWorkbook(
      buildWorkbook({
        A10: 'C1',
        C10: '2022-23',
        G10: 1,
        A11: 'C1',
        C11: '2022-23',
        G11: 2,
        A12: 'C1',
        C12: '2023-24',
        G12: 3,
      }),
    );
    expect(parsed.rows[0].issues).toEqual([]);
    expect(parsed.rows[1].issues).toEqual([
      expect.objectContaining({ ruleId: 'S04', message: expect.stringContaining('row 10') as unknown }),
    ]);
    expect(parsed.rows[2].issues).toEqual([]);
  });

  it('rejects a workbook without the _meta sheet', () => {
    const parsed = parseDataCollectionWorkbook(buildWorkbook({}, { meta: false }));
    expect(parsed.fileIssues).toEqual([expect.objectContaining({ ruleId: 'G04' })]);
  });

  it('rejects a file that is not a workbook', () => {
    const parsed = parseDataCollectionWorkbook(Buffer.from('not an excel file'));
    expect(parsed.fileIssues).toEqual([expect.objectContaining({ ruleId: 'G04' })]);
  });

  it('rejects an edited code row (gap or duplicate code)', () => {
    const gap = parseDataCollectionWorkbook(buildWorkbook({}, { codes: { G6: '' } }));
    expect(gap.fileIssues[0].message).toContain('Column G has no NMAM code');
    const duplicate = parseDataCollectionWorkbook(buildWorkbook({}, { codes: { H6: '11001' } }));
    expect(duplicate.fileIssues[0].message).toContain('appears in more than one column');
  });

  it('reads the approved template shipped with the module', () => {
    const buffer = readFileSync(join(__dirname, '..', 'templates', 'ULB_Financial_Data_Template_v2026.1.xlsx'));
    const parsed = parseDataCollectionWorkbook(buffer);
    expect(parsed.fileIssues).toEqual([]);
    expect(parsed.meta.templateVersion).toBe('2026.1');
    expect(parsed.columns.filter((c) => c.cellType === 'Input')).toHaveLength(451);
    expect(parsed.columnByCode.get('computed.totIncome')?.column).toBe('UE');
    expect(parsed.ruleIdByCode.size).toBe(18);
    // The worked example (row 9) sits above firstDataRow and is never read
    expect(parsed.rows).toEqual([]);
  });
});
