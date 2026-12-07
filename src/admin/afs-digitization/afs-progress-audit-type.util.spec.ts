import {
  AuditTypeAggregateRow,
  buildProgressResponse,
  foldAuditTypeMetrics,
  withAllAuditTypes,
} from './afs-progress.util';

const row = (auditType: string, over: Partial<AuditTypeAggregateRow> = {}): AuditTypeAggregateRow => ({
  auditType,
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

describe('audit-type metrics', () => {
  const rows = [
    row('audited', {
      digitized: 100,
      digitizedPages: 400,
      failed: 10,
      failedPages: 30,
      withScores: 90,
      accuracySum: 9000,
      accuracyCount: 90,
      confidenceHigh: 80,
      confidenceLow: 10,
      arithmeticPass: 50,
      arithmeticFail: 30,
      arithmeticSkipped: 10,
      overallPass: 60,
      overallPartial: 25,
      overallFail: 5,
      mismatches: 4,
    }),
    row('unAudited', {
      digitized: 20,
      digitizedPages: 60,
      failed: 5,
      accuracySum: 1500,
      accuracyCount: 20,
      overallPass: 8,
    }),
  ];
  const uniqueness = {
    byAuditType: { audited: { files: 300, pages: 1200 }, unAudited: { files: 80, pages: 200 } },
    breakdown: [
      { auditType: 'audited', duplicates: 20 },
      { auditType: 'audited', duplicates: 5 },
      { auditType: 'unAudited', duplicates: 7 },
    ],
  };

  it('folds totals, unique totals, digitized, failed, scores and overall per audit type', () => {
    const m = foldAuditTypeMetrics(rows, uniqueness);
    expect(m.audited).toMatchObject({
      unique: 300,
      uniquePages: 1200,
      duplicates: 25,
      total: 325,
      digitized: 100,
      digitizedPages: 400,
      failed: 10,
      failedPages: 30,
    });
    expect(m.audited.scores).toMatchObject({
      withScores: 90,
      avgAccuracy: 100,
      confidenceHigh: 80,
      confidenceLow: 10,
      arithmeticPass: 50,
      arithmeticFail: 30,
      arithmeticSkipped: 10,
      mismatches: 4,
    });
    expect(m.audited.overall).toEqual({ pass: 60, partial: 25, fail: 5 });
    expect(m.unAudited).toMatchObject({ unique: 80, duplicates: 7, total: 87, digitized: 20, failed: 5 });
    expect(m.unAudited.scores.avgAccuracy).toBe(75);
    expect(m.unAudited.overall.pass).toBe(8);
  });

  it('leaves total / unique null until the uniqueness baseline exists, and zero-fills missing audit types', () => {
    const m = foldAuditTypeMetrics([rows[0]], null);
    expect(m.audited.total).toBeNull();
    expect(m.audited.unique).toBeNull();
    expect(m.audited.digitized).toBe(100);
    expect(m.unAudited.digitized).toBe(0);
    expect(m.unAudited.scores.avgAccuracy).toBeNull();
  });

  it('adds an all bucket that sums both sides and weights the mean accuracy', () => {
    const all = withAllAuditTypes(foldAuditTypeMetrics(rows, uniqueness)).all;
    expect(all).toMatchObject({ total: 412, unique: 380, digitized: 120, failed: 15, digitizedPages: 460 });
    expect(all.overall).toEqual({ pass: 68, partial: 25, fail: 5 });
    // (100 * 90 + 75 * 20) / 110 = 95.45...
    expect(all.scores.avgAccuracy).toBe(95.5);
    expect(all.total).toBeGreaterThanOrEqual(all.unique as number);
  });

  it('keeps all totals null when either side is unknown', () => {
    expect(withAllAuditTypes(foldAuditTypeMetrics(rows, null)).all.total).toBeNull();
  });

  it('is included in the progress response', () => {
    const res = buildProgressResponse({ '2023-24': {} }, null, foldAuditTypeMetrics(rows, uniqueness));
    expect(res.auditTypeMetrics?.all.digitized).toBe(120);
    expect(buildProgressResponse(undefined).auditTypeMetrics).toBeNull();
  });
});
