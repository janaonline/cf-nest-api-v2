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
  };
}
