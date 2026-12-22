import { documentTypes } from './constants/docTypes';

export type ByYearDocType = Record<string, Record<string, { files: number; pages: number }>>;

export interface ProgressAggregateRow {
  year: string;
  docType: string;
  files: number;
  pages: number;
}

export interface ProgressRow {
  year: string;
  counts: Record<string, number>;
  total: number;
  pages: number;
}

export interface ProgressResponse {
  docTypes: { key: string; label: string }[];
  rows: ProgressRow[];
  totals: Omit<ProgressRow, 'year'>;
  updatedAt: Date | null;
  /** True when afs_metrics has no breakdown yet: call GET metrics-afs to compute it. */
  needsRefresh: boolean;
  /** Totals, digitized / failed, scores and overall assessment, audited vs unAudited (+ combined `all`). */
  auditTypeMetrics: AuditTypeMetricsWithAll | null;
  /** The same metrics per audit type x year x docType (null until computed). */
  auditYearDocTypeMetrics: AuditYearDocTypeMetrics[] | null;
}

/** Columns that are always shown, in order; any other docType that has data is appended. */
const CORE_DOC_TYPES = ['bal_sheet', 'bal_sheet_schedules', 'inc_exp', 'inc_exp_schedules', 'cash_flow'];

/** Aggregation rows -> `{ year: { docType: { files, pages } } }` as stored on afs_metrics. */
export function foldByYearDocType(rows: ProgressAggregateRow[]): ByYearDocType {
  const out: ByYearDocType = {};
  for (const r of rows) {
    const byType = (out[r.year] ??= {});
    const cell = (byType[r.docType] ??= { files: 0, pages: 0 });
    cell.files += r.files ?? 0;
    cell.pages += r.pages ?? 0;
  }
  return out;
}

/** Stored breakdown -> year x docType table with row and column totals (years ascending). */
export function buildProgressResponse(
  byYearDocType: ByYearDocType | null | undefined,
  updatedAt: Date | null = null,
  auditTypeMetrics: AuditTypeMetricsMap | null | undefined = null,
  auditYearDocTypeMetrics: AuditYearDocTypeMetrics[] | null | undefined = null,
): ProgressResponse {
  const data = byYearDocType ?? {};
  const present = new Set<string>();
  Object.values(data).forEach((byType) => Object.keys(byType).forEach((k) => present.add(k)));

  const extra = [...present].filter((k) => !CORE_DOC_TYPES.includes(k)).sort();
  const keys = [...CORE_DOC_TYPES, ...extra];
  const labelOf = (key: string) => documentTypes.find((d) => d.key === key)?.name ?? key;

  const rows: ProgressRow[] = Object.keys(data)
    .sort()
    .map((year) => {
      const counts: Record<string, number> = {};
      let pages = 0;
      for (const k of keys) {
        counts[k] = data[year][k]?.files ?? 0;
        pages += data[year][k]?.pages ?? 0;
      }
      return { year, counts, total: Object.values(counts).reduce((a, b) => a + b, 0), pages };
    });

  const totalCounts: Record<string, number> = {};
  for (const k of keys) totalCounts[k] = rows.reduce((sum, r) => sum + r.counts[k], 0);

  return {
    docTypes: keys.map((key) => ({ key, label: labelOf(key) })),
    rows,
    totals: {
      counts: totalCounts,
      total: rows.reduce((sum, r) => sum + r.total, 0),
      pages: rows.reduce((sum, r) => sum + r.pages, 0),
    },
    updatedAt,
    needsRefresh: byYearDocType == null,
    auditTypeMetrics: auditTypeMetrics ? withAllAuditTypes(auditTypeMetrics) : null,
    auditYearDocTypeMetrics: auditYearDocTypeMetrics ?? null,
  };
}

// ---------------------------------------------------------------------------------------------------------------------
// Audit-type-wise metrics (audited / unAudited): totals, unique totals, digitized, failed, scores, overall assessment
// ---------------------------------------------------------------------------------------------------------------------

/** docType key of the afs_metrics row holding the unique-file baseline (written by the v3 `rebuildUniqueness`). */
export const UNIQUENESS_DOC_TYPE = 'v3-uniqueness';

const AUDIT_TYPES = ['audited', 'unAudited'] as const;
export type AuditTypeKey = (typeof AUDIT_TYPES)[number];

/** One row of `AfsMetricsByAuditTypePipeline`. */
export interface AuditTypeAggregateRow {
  auditType: string;
  /** Only on the audit type x year x docType rows. */
  year?: string;
  docType?: string;
  digitized: number;
  digitizedPages: number;
  failed: number;
  failedPages: number;
  /** Failed files whose error says the file is invalid; not counted under `failed` */
  invalid: number;
  invalidPages: number;
  withScores: number;
  accuracySum: number;
  accuracyCount: number;
  confidenceHigh: number;
  confidenceLow: number;
  arithmeticPass: number;
  arithmeticFail: number;
  arithmeticSkipped: number;
  overallPass: number;
  overallPartial: number;
  overallFail: number;
  mismatches: number;
}

/** The parts of the `v3-uniqueness` afs_metrics row that are needed here. */
export interface UniquenessRow {
  byAuditType?: Record<string, { files: number; pages: number }>;
  breakdown?: {
    auditType: string;
    year?: string;
    docType?: string;
    files?: number;
    pages?: number;
    duplicates: number;
  }[];
}

export interface AuditTypeMetrics {
  /** PDFs uploaded, duplicates included (unique + duplicates). Null until the uniqueness baseline is built. */
  total: number | null;
  /** Unique PDFs (duplicates of an earlier slot left out), i.e. what has to be digitized. */
  unique: number | null;
  uniquePages: number | null;
  duplicates: number | null;
  digitized: number;
  digitizedPages: number;
  failed: number;
  failedPages: number;
  /** Files that failed because the file itself is invalid (e.g. no table); not counted under `failed`. */
  invalid: number;
  invalidPages: number;
  /** Quality scores of the digitized files. */
  scores: {
    withScores: number;
    /** Mean crosscheck accuracy (0-100) over files that have one; null when none do. */
    avgAccuracy: number | null;
    accuracyCount: number;
    confidenceHigh: number;
    confidenceLow: number;
    arithmeticPass: number;
    arithmeticFail: number;
    arithmeticSkipped: number;
    mismatches: number;
  };
  overall: { pass: number; partial: number; fail: number };
}

export type AuditTypeMetricsMap = Record<AuditTypeKey, AuditTypeMetrics>;
export type AuditTypeMetricsWithAll = AuditTypeMetricsMap & { all: AuditTypeMetrics };

const round1 = (n: number) => Math.round(n * 10) / 10;
const addNullable = (a: number | null, b: number | null) => (a == null || b == null ? null : a + b);

/** Unique / duplicate counts of one slice (audit type, or audit type x year x docType) from the uniqueness baseline. */
interface UniquenessCounts {
  unique: number;
  uniquePages: number;
  duplicates: number;
}

/** Aggregation row (may be missing) + uniqueness counts (null when the baseline is not built) -> metrics. */
function metricsFromRow(r: AuditTypeAggregateRow | undefined, uniq: UniquenessCounts | null): AuditTypeMetrics {
  const accuracyCount = r?.accuracyCount ?? 0;
  return {
    total: uniq ? uniq.unique + uniq.duplicates : null,
    unique: uniq ? uniq.unique : null,
    uniquePages: uniq ? uniq.uniquePages : null,
    duplicates: uniq ? uniq.duplicates : null,
    digitized: r?.digitized ?? 0,
    digitizedPages: r?.digitizedPages ?? 0,
    failed: r?.failed ?? 0,
    failedPages: r?.failedPages ?? 0,
    invalid: r?.invalid ?? 0,
    invalidPages: r?.invalidPages ?? 0,
    scores: {
      withScores: r?.withScores ?? 0,
      avgAccuracy: accuracyCount ? round1((r?.accuracySum ?? 0) / accuracyCount) : null,
      accuracyCount,
      confidenceHigh: r?.confidenceHigh ?? 0,
      confidenceLow: r?.confidenceLow ?? 0,
      arithmeticPass: r?.arithmeticPass ?? 0,
      arithmeticFail: r?.arithmeticFail ?? 0,
      arithmeticSkipped: r?.arithmeticSkipped ?? 0,
      mismatches: r?.mismatches ?? 0,
    },
    overall: { pass: r?.overallPass ?? 0, partial: r?.overallPartial ?? 0, fail: r?.overallFail ?? 0 },
  };
}

/** Aggregation rows + the stored uniqueness baseline -> metrics for each audit type. */
export function foldAuditTypeMetrics(
  rows: AuditTypeAggregateRow[],
  uniqueness: UniquenessRow | null | undefined,
): AuditTypeMetricsMap {
  const out = {} as AuditTypeMetricsMap;
  for (const type of AUDIT_TYPES) {
    const duplicates = (uniqueness?.breakdown ?? [])
      .filter((b) => b.auditType === type)
      .reduce((sum, b) => sum + (b.duplicates ?? 0), 0);
    const uniq = uniqueness
      ? {
          unique: uniqueness.byAuditType?.[type]?.files ?? 0,
          uniquePages: uniqueness.byAuditType?.[type]?.pages ?? 0,
          duplicates,
        }
      : null;
    out[type] = metricsFromRow(
      rows.find((row) => row.auditType === type),
      uniq,
    );
  }
  return out;
}

/** Stored metrics of one audit type x year x docType. */
export interface AuditYearDocTypeMetrics extends AuditTypeMetrics {
  auditType: string;
  year: string;
  docType: string;
}

/**
 * Aggregation rows (audit type x year x docType) + the stored uniqueness baseline (summed over states) -> one entry
 * per combination that has either digitized / failed files or PDFs. Sorted by year, docType (core order), audit type.
 */
export function foldAuditYearDocTypeMetrics(
  rows: AuditTypeAggregateRow[],
  uniqueness: UniquenessRow | null | undefined,
): AuditYearDocTypeMetrics[] {
  const keyOf = (auditType: string, year: string, docType: string) => `${year}|${docType}|${auditType}`;

  const uniqByCell = new Map<string, UniquenessCounts>();
  for (const b of uniqueness?.breakdown ?? []) {
    if (!b.year || !b.docType) continue;
    const cell = uniqByCell.get(keyOf(b.auditType, b.year, b.docType)) ?? { unique: 0, uniquePages: 0, duplicates: 0 };
    cell.unique += b.files ?? 0;
    cell.uniquePages += b.pages ?? 0;
    cell.duplicates += b.duplicates ?? 0;
    uniqByCell.set(keyOf(b.auditType, b.year, b.docType), cell);
  }

  const cells = new Map<string, { auditType: string; year: string; docType: string }>();
  const rowByCell = new Map<string, AuditTypeAggregateRow>();
  for (const r of rows) {
    if (!r.year || !r.docType) continue;
    const key = keyOf(r.auditType, r.year, r.docType);
    cells.set(key, { auditType: r.auditType, year: r.year, docType: r.docType });
    rowByCell.set(key, r);
  }
  for (const b of uniqueness?.breakdown ?? []) {
    if (b.year && b.docType)
      cells.set(keyOf(b.auditType, b.year, b.docType), { auditType: b.auditType, year: b.year, docType: b.docType });
  }

  const docTypeRank = (docType: string) => {
    const i = CORE_DOC_TYPES.indexOf(docType);
    return i === -1 ? CORE_DOC_TYPES.length : i;
  };
  return [...cells.entries()]
    .map(([key, cell]) => ({
      ...cell,
      ...metricsFromRow(
        rowByCell.get(key),
        uniqueness ? (uniqByCell.get(key) ?? { unique: 0, uniquePages: 0, duplicates: 0 }) : null,
      ),
    }))
    .sort(
      (a, b) =>
        a.year.localeCompare(b.year) ||
        docTypeRank(a.docType) - docTypeRank(b.docType) ||
        a.docType.localeCompare(b.docType) ||
        a.auditType.localeCompare(b.auditType),
    );
}

/** Adds an `all` entry (audited + unAudited) to the stored per-audit-type metrics. */
export function withAllAuditTypes(metrics: AuditTypeMetricsMap): AuditTypeMetricsWithAll {
  const [a, u] = [metrics.audited, metrics.unAudited];
  const accuracyCount = a.scores.accuracyCount + u.scores.accuracyCount;
  const all: AuditTypeMetrics = {
    total: addNullable(a.total, u.total),
    unique: addNullable(a.unique, u.unique),
    uniquePages: addNullable(a.uniquePages, u.uniquePages),
    duplicates: addNullable(a.duplicates, u.duplicates),
    digitized: a.digitized + u.digitized,
    digitizedPages: a.digitizedPages + u.digitizedPages,
    failed: a.failed + u.failed,
    failedPages: a.failedPages + u.failedPages,
    invalid: a.invalid + u.invalid,
    invalidPages: a.invalidPages + u.invalidPages,
    scores: {
      withScores: a.scores.withScores + u.scores.withScores,
      // Weighted by how many files each side's mean covers
      avgAccuracy: accuracyCount
        ? round1(
            ((a.scores.avgAccuracy ?? 0) * a.scores.accuracyCount +
              (u.scores.avgAccuracy ?? 0) * u.scores.accuracyCount) /
              accuracyCount,
          )
        : null,
      accuracyCount,
      confidenceHigh: a.scores.confidenceHigh + u.scores.confidenceHigh,
      confidenceLow: a.scores.confidenceLow + u.scores.confidenceLow,
      arithmeticPass: a.scores.arithmeticPass + u.scores.arithmeticPass,
      arithmeticFail: a.scores.arithmeticFail + u.scores.arithmeticFail,
      arithmeticSkipped: a.scores.arithmeticSkipped + u.scores.arithmeticSkipped,
      mismatches: a.scores.mismatches + u.scores.mismatches,
    },
    overall: {
      pass: a.overall.pass + u.overall.pass,
      partial: a.overall.partial + u.overall.partial,
      fail: a.overall.fail + u.overall.fail,
    },
  };
  return { ...metrics, all };
}
