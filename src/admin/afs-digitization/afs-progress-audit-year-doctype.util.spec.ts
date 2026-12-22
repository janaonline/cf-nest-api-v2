import { AuditTypeAggregateRow, buildProgressResponse, foldAuditYearDocTypeMetrics } from './afs-progress.util';

const row = (
  auditType: string,
  year: string,
  docType: string,
  over: Partial<AuditTypeAggregateRow> = {},
): AuditTypeAggregateRow => ({
  auditType,
  year,
  docType,
  digitized: 0,
  digitizedPages: 0,
  failed: 0,
  failedPages: 0,
  withScores: 0,
  accuracySum: 0,
  accuracyCount: 0,
  confidenceHigh: 0,
  confidenceLow: 0,
  arithmeticPass: 0,
  arithmeticFail: 0,
  arithmeticSkipped: 0,
  overallPass: 0,
  overallPartial: 0,
  overallFail: 0,
  mismatches: 0,
  ...over,
});

describe('audit type x year x docType metrics', () => {
  const rows = [
    row('audited', '2023-24', 'bal_sheet', {
      digitized: 50,
      digitizedPages: 200,
      failed: 4,
      withScores: 48,
      accuracySum: 4560,
      accuracyCount: 48,
      confidenceHigh: 45,
      confidenceLow: 3,
      overallPass: 30,
      overallPartial: 15,
      overallFail: 3,
    }),
    row('unAudited', '2023-24', 'bal_sheet', { digitized: 5 }),
    row('audited', '2021-22', 'cash_flow', { digitized: 7, failed: 1 }),
    // A digitized file with no uniqueness entry (e.g. a year outside the baseline)
    row('audited', '2018-19', 'bal_sheet', { digitized: 2 }),
  ];
  const uniqueness = {
    byAuditType: {},
    breakdown: [
      // two states, same cell: summed
      { auditType: 'audited', year: '2023-24', docType: 'bal_sheet', files: 40, pages: 160, duplicates: 2 },
      { auditType: 'audited', year: '2023-24', docType: 'bal_sheet', files: 30, pages: 90, duplicates: 3 },
      { auditType: 'audited', year: '2022-23', docType: 'inc_exp', files: 9, pages: 30, duplicates: 1 },
      { auditType: 'unAudited', year: '2023-24', docType: 'bal_sheet', files: 6, pages: 12, duplicates: 0 },
    ],
  };

  it('merges digitized rows with the uniqueness baseline per cell', () => {
    const out = foldAuditYearDocTypeMetrics(rows, uniqueness);
    const cell = out.find((c) => c.auditType === 'audited' && c.year === '2023-24' && c.docType === 'bal_sheet');
    expect(cell).toMatchObject({
      unique: 70,
      uniquePages: 250,
      duplicates: 5,
      total: 75,
      digitized: 50,
      digitizedPages: 200,
      failed: 4,
    });
    expect(cell?.scores).toMatchObject({ withScores: 48, avgAccuracy: 95, confidenceHigh: 45, confidenceLow: 3 });
    expect(cell?.overall).toEqual({ pass: 30, partial: 15, fail: 3 });
  });

  it('includes cells that exist on only one side', () => {
    const out = foldAuditYearDocTypeMetrics(rows, uniqueness);
    // PDFs but nothing digitized yet
    expect(out.find((c) => c.year === '2022-23' && c.docType === 'inc_exp')).toMatchObject({
      unique: 9,
      total: 10,
      digitized: 0,
      failed: 0,
    });
    // digitized but outside the baseline: totals are zero, not null, once the baseline exists
    expect(out.find((c) => c.year === '2018-19')).toMatchObject({ unique: 0, total: 0, digitized: 2 });
  });

  it('leaves total and unique null when the baseline is missing', () => {
    const out = foldAuditYearDocTypeMetrics(rows, null);
    expect(out).toHaveLength(4);
    expect(out.every((c) => c.total === null && c.unique === null)).toBe(true);
    expect(out.find((c) => c.year === '2021-22')?.digitized).toBe(7);
  });

  it('sorts by year, then docType, then audit type', () => {
    const out = foldAuditYearDocTypeMetrics(rows, uniqueness);
    expect(out.map((c) => `${c.year}|${c.docType}|${c.auditType}`)).toEqual([
      '2018-19|bal_sheet|audited',
      '2021-22|cash_flow|audited',
      '2022-23|inc_exp|audited',
      '2023-24|bal_sheet|audited',
      '2023-24|bal_sheet|unAudited',
    ]);
  });

  it('ignores rows without a year or docType', () => {
    const out = foldAuditYearDocTypeMetrics([row('audited', '', 'bal_sheet', { digitized: 9 })], null);
    expect(out).toEqual([]);
  });

  it('is returned in the progress response', () => {
    const cells = foldAuditYearDocTypeMetrics(rows, uniqueness);
    expect(buildProgressResponse({ '2023-24': {} }, null, null, cells).auditYearDocTypeMetrics).toHaveLength(5);
    expect(buildProgressResponse(undefined).auditYearDocTypeMetrics).toBeNull();
  });
});
