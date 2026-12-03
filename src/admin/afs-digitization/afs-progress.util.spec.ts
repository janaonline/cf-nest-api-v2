import { buildProgressResponse, foldByYearDocType } from './afs-progress.util';

describe('afs-progress.util', () => {
  const rows = [
    { year: '2023-24', docType: 'bal_sheet', files: 4617, pages: 9000 },
    { year: '2021-22', docType: 'bal_sheet', files: 99, pages: 300 },
    { year: '2021-22', docType: 'cash_flow', files: 45, pages: 90 },
    { year: '2019-20', docType: 'inc_exp_schedules', files: 4, pages: 8 },
  ];

  it('folds aggregate rows by year and docType', () => {
    const out = foldByYearDocType([...rows, { year: '2021-22', docType: 'bal_sheet', files: 1, pages: 2 }]);
    expect(out['2021-22'].bal_sheet).toEqual({ files: 100, pages: 302 });
    expect(out['2023-24'].bal_sheet.files).toBe(4617);
  });

  it('builds a table with ascending years and totals', () => {
    const res = buildProgressResponse(foldByYearDocType(rows));
    expect(res.rows.map((r) => r.year)).toEqual(['2019-20', '2021-22', '2023-24']);
    expect(res.docTypes.map((d) => d.key)).toEqual([
      'bal_sheet',
      'bal_sheet_schedules',
      'inc_exp',
      'inc_exp_schedules',
      'cash_flow',
    ]);
    expect(res.rows[1].counts).toMatchObject({ bal_sheet: 99, bal_sheet_schedules: 0, cash_flow: 45 });
    expect(res.rows[1].total).toBe(144);
    expect(res.totals.counts.bal_sheet).toBe(4716);
    expect(res.totals.total).toBe(4617 + 99 + 45 + 4);
    expect(res.totals.pages).toBe(9000 + 300 + 90 + 8);
    expect(res.needsRefresh).toBe(false);
  });

  it('appends other docTypes that have data', () => {
    const res = buildProgressResponse({ '2022-23': { auditor_report: { files: 3, pages: 6 } } });
    expect(res.docTypes.map((d) => d.key)).toContain('auditor_report');
    expect(res.docTypes.find((d) => d.key === 'auditor_report')?.label).toBe("Auditor's Report");
    expect(res.rows[0].total).toBe(3);
  });

  it('flags needsRefresh when nothing is stored yet', () => {
    const res = buildProgressResponse(undefined);
    expect(res.needsRefresh).toBe(true);
    expect(res.rows).toEqual([]);
    expect(res.totals.total).toBe(0);
  });
});
