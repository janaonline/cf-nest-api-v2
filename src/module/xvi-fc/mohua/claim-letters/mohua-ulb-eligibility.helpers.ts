import { FORM_STATUS, getFormStatusLabel, isReturnedFormStatus } from 'src/common/constants/form-status.constants';
import { isAutomaticExemption } from 'src/module/xvi-fc/common/types/claim-eligibility.type';
import type { ClaimLetterCriterionDetail } from 'src/module/xvi-fc/state/claim-letter/services/eligibility/claim-letter-eligibility.service';
import {
  buildAnnexureCell,
  discretionaryExemptionText,
  FC_UNSPENT_CRITERION_TYPE,
} from 'src/module/xvi-fc/state/claim-letter/helpers/claim-letter-letter.helpers';
import {
  MOHUA_ULB_ELIGIBILITY_EXEMPTION_STATUSES,
  MOHUA_ULB_ELIGIBILITY_NOT_IN_LETTER,
  type MohuaUlbEligibilityBucket,
  type MohuaUlbEligibilitySortField,
} from './mohua-claim-letters.constants';
import type { GetMohuaUlbEligibilityQueryDto } from './mohua-claim-letters-query.dto';
import type {
  MohuaUlbEligibilityBatch,
  MohuaUlbEligibilityBatchOptions,
  MohuaUlbEligibilityBuildRow,
  MohuaUlbEligibilityColumn,
  MohuaUlbEligibilityColumnOptions,
} from './mohua-claim-letters.types';
import { formatExpiryDay } from 'src/module/xvi-fc/common/utils/row-expiry.util';

/** Form statuses that mean the ULB has not started that form. 12 is the automatic stub for a new ULB. */
const NOT_STARTED_STATUSES: readonly number[] = [
  FORM_STATUS.NO_STATUS,
  FORM_STATUS.NOT_STARTED,
  FORM_STATUS.EXEMPTED_ACKNOWLEDGED,
];

const hasStarted = (status: number | null): boolean => status !== null && !NOT_STARTED_STATUSES.includes(status);

/** Every return reads the same, whoever sent it back (State, Portal Admin, PMU, SO), so a column filters on one. */
const RETURNED_LABEL = 'Returned';
/** Shorter than the form label, to keep the table's cells narrow. */
const LIVE_STATUS_LABELS: Readonly<Partial<Record<number, string>>> = {
  [FORM_STATUS.APPROVED_BY_STATE]: 'Awaiting PMU Review',
};

/** One condition cell: the text, plus whole Rupees for an amount column (the page formats it in its own units). */
export interface LiveConditionCell {
  text: string;
  amount: number | null;
  /** Elected Body term ended, or ends within the formjson's `flagWithin`: the cell's tint. */
  flag: LiveConditionFlag | null;
  /** Hover text for a flagged cell, e.g. "Elected body term ends in 4 days (26 Dec 2026)". */
  detail: string | null;
}

export type LiveConditionFlag = 'ENDED' | 'FLAGGED';

const EXPIRED_TEXT = 'Expired';

/** The term flag of an accepted, not exempted row; null otherwise. */
function termFlag(criterion: ClaimLetterCriterionDetail, ulbId: string): Pick<LiveConditionCell, 'flag' | 'detail'> {
  const row = criterion.rowEvidence.get(ulbId);
  const expiry = row?.expiry;
  if (!expiry || row.bucket === 'EXEMPTED' || row.rowAccepted === false) return { flag: null, detail: null };
  const day = formatExpiryDay(expiry.expiresOn);
  if (expiry.state === 'ENDED') {
    return { flag: 'ENDED', detail: day ? `Elected body term ended on ${day}` : 'Elected body term end date missing' };
  }
  if (expiry.state === 'FLAGGED' && day) {
    const days = expiry.daysLeft ?? 0;
    const when = days === 0 ? 'today' : days === 1 ? 'tomorrow' : `in ${days} days`;
    return { flag: 'FLAGGED', detail: `Elected body term ends ${when} (${day})` };
  }
  return { flag: null, detail: null };
}

const EXEMPTION_RETURNED = 'Exemption returned';

/** The criterion's request status for this ULB, if it counts on this page: a returned request counts only while the
 *  condition still fails (as the State's claim letter notes it); once the data passes it is history. */
function liveExemptionStatus(criterion: ClaimLetterCriterionDetail, ulbId: string): number | undefined {
  const status = criterion.discretionaryExemptions.get(ulbId);
  if (status === FORM_STATUS.RETURNED_BY_MOHUA && criterion.buckets.get(ulbId) !== 'INELIGIBLE') return undefined;
  return status;
}

/**
 * The letter's annexure cell, except that a failed ULB form shows its own status ("Not Started", "In Progress",
 * "Returned"...) instead of "No", so the reason is visible. The 14th FC unspent amount comes back as
 * Rupees, with only its exemption note as text. A returned exemption request still failing, which the letter never
 * prints, is tagged so the Exemption bucket shows why the ULB is in it.
 */
export function buildLiveConditionCell(
  criterion: ClaimLetterCriterionDetail,
  ulbId: string,
  unspentRupees: number,
): LiveConditionCell {
  const exemptionStatus = liveExemptionStatus(criterion, ulbId);
  const returned = exemptionStatus === FORM_STATUS.RETURNED_BY_MOHUA;
  if (criterion.type === FC_UNSPENT_CRITERION_TYPE) {
    return {
      text: returned ? EXEMPTION_RETURNED : (discretionaryExemptionText(exemptionStatus) ?? ''),
      amount: unspentRupees,
      flag: null,
      detail: null,
    };
  }
  const evidence = criterion.formEvidence.get(ulbId);
  let text: string;
  if (evidence?.bucket === 'INELIGIBLE') {
    const status = evidence.statusAtEvaluation ?? FORM_STATUS.NOT_STARTED;
    text = isReturnedFormStatus(status) ? RETURNED_LABEL : (LIVE_STATUS_LABELS[status] ?? getFormStatusLabel(status));
  } else {
    text = buildAnnexureCell(criterion, ulbId, unspentRupees);
  }
  const term = termFlag(criterion, ulbId);
  // A stable "Expired" for filters; the day is in `detail`.
  if (term.flag === 'ENDED') text = EXPIRED_TEXT;
  return { text: returned ? `${text} (${EXEMPTION_RETURNED.toLowerCase()})` : text, amount: null, ...term };
}

/** Exempt from this condition as a new ULB, with no request. */
function isAutomaticallyExempt(criterion: ClaimLetterCriterionDetail, ulbId: string): boolean {
  return isAutomaticExemption((criterion.formEvidence.get(ulbId) ?? criterion.rowEvidence.get(ulbId))?.exemptionKind);
}

/** Distinct exemption statuses for one ULB across the conditions, ascending: its requests' (others, e.g. a draft, and a
 *  returned request whose condition now passes are left out), and 12 when any condition is automatically exempt. */
export function ulbExemptionStatuses(criteria: readonly ClaimLetterCriterionDetail[], ulbId: string): number[] {
  const statuses = new Set<number>();
  for (const c of criteria) {
    const status = liveExemptionStatus(c, ulbId);
    if (status !== undefined && MOHUA_ULB_ELIGIBILITY_EXEMPTION_STATUSES.includes(status)) statuses.add(status);
    if (isAutomaticallyExempt(c, ulbId)) statuses.add(FORM_STATUS.EXEMPTED_ACKNOWLEDGED);
  }
  return [...statuses].sort((a, b) => a - b);
}

/** The criterion's formId when this ULB's cell shows a State's request (`liveExemptionStatus`), so the page can open it. */
export function requestFormId(criterion: ClaimLetterCriterionDetail, ulbId: string): number | null {
  const status = liveExemptionStatus(criterion, ulbId);
  return status !== undefined && MOHUA_ULB_ELIGIBILITY_EXEMPTION_STATUSES.includes(status) ? criterion.formId : null;
}

/** The criterion's formId when this ULB is automatically exempt from it, so the page can say why. */
export function autoFormId(criterion: ClaimLetterCriterionDetail, ulbId: string): number | null {
  return isAutomaticallyExempt(criterion, ulbId) ? criterion.formId : null;
}

/** Any exemption, requested or automatic, puts a ULB under Exemption only, so the three buckets add up to the total. */
export function rowBucket(
  row: Pick<MohuaUlbEligibilityBuildRow, 'eligible' | 'exemptionStatuses'>,
): MohuaUlbEligibilityBucket {
  if (row.exemptionStatuses.length) return 'EXEMPTION';
  return row.eligible ? 'ELIGIBLE' : 'INELIGIBLE';
}

/** True when no ULB has a ULB-owned form past Not Started. False when the State has no ULBs or no ULB-owned forms. */
export function noUlbHasStarted(criteria: readonly ClaimLetterCriterionDetail[], ulbIds: readonly string[]): boolean {
  const ulbOwned = criteria.filter((c) => c.formEvidence.size > 0);
  if (!ulbIds.length || !ulbOwned.length) return false;
  return ulbOwned.every((c) => [...c.formEvidence.values()].every((e) => !hasStarted(e.statusAtEvaluation)));
}

/** A cached row with the letter holding it, read live. */
export interface MohuaUlbEligibilityJoinedRow {
  row: MohuaUlbEligibilityBuildRow;
  batch: MohuaUlbEligibilityBatch | null;
}

/** NONE matches a ULB in no letter; a number matches that batch. */
const matchesBatch = (batch: MohuaUlbEligibilityBatch | null, filter: string): boolean =>
  filter === MOHUA_ULB_ELIGIBILITY_NOT_IN_LETTER ? batch === null : batch?.batchNumber === Number(filter);

/** The code the page shows: the census code, or the SB code when there is none (an empty census code too). */
export const shownCode = (row: Pick<MohuaUlbEligibilityBuildRow, 'censusCode' | 'sbCode'>): string | null =>
  row.censusCode || row.sbCode || null;

/** The request's text filters (already regex-escaped) and column filters, resolved once per request. */
export interface UlbEligibilityMatchers {
  search: RegExp | null;
  name: RegExp | null;
  code: RegExp | null;
  /** Column index and the exact cell text it must hold. */
  cells: readonly (readonly [number, string])[];
}

/**
 * The `cell` filters (`KEY:value`) as column index and value. Only text and yes/no columns can be filtered (an amount
 * column's figure isn't its cell text); an unknown or amount key is ignored, and a later filter on a key wins.
 */
export function parseCellFilters(
  cell: readonly string[] | undefined,
  columns: readonly Pick<MohuaUlbEligibilityColumn, 'key' | 'kind'>[],
): [number, string][] {
  const byKey = new Map<number, string>();
  for (const entry of cell ?? []) {
    const separator = entry.indexOf(':');
    if (separator < 1) continue;
    const index = columns.findIndex((c) => c.key === entry.slice(0, separator) && c.kind !== 'amount');
    if (index >= 0) byKey.set(index, entry.slice(separator + 1));
  }
  return [...byKey];
}

/** Every filter, ANDed. Search covers the name and the shown code; the column filters each cover one column. */
export function matchesUlbEligibilityQuery(
  { row, batch }: MohuaUlbEligibilityJoinedRow,
  query: GetMohuaUlbEligibilityQueryDto,
  match: UlbEligibilityMatchers,
): boolean {
  const code = shownCode(row);
  if (match.search && ![row.name, code].some((v) => v && match.search!.test(v))) return false;
  if (match.name && !match.name.test(row.name)) return false;
  if (match.code && !(code && match.code.test(code))) return false;
  if (match.cells.some(([index, value]) => row.cells[index] !== value)) return false;
  if (query.eligibility && rowBucket(row) !== query.eligibility) return false;
  if (query.exemptionStatus !== undefined && !row.exemptionStatuses.includes(query.exemptionStatus)) return false;
  if (query.batch && !matchesBatch(batch, query.batch)) return false;
  if (query.letterStatus !== undefined && batch?.status !== query.letterStatus) return false;
  if (query.condition && !row.failedConditions.includes(query.condition)) return false;
  return true;
}

const SORT_VALUE: Record<MohuaUlbEligibilitySortField, (r: MohuaUlbEligibilityJoinedRow) => string | number | null> = {
  name: ({ row }) => row.name,
  code: ({ row }) => shownCode(row),
  batch: ({ batch }) => batch?.batchNumber ?? null,
  // Tied and untied are each half the allocation, so both sort by it.
  tied: ({ row }) => row.allocation,
  untied: ({ row }) => row.allocation,
};

/**
 * Rows sorted by one column, in place. A row with no value (no code, no batch, no allocation) goes last either way.
 * The sort is stable, so equal values keep the build's order (bucket, then A to Z).
 */
export function sortUlbEligibilityRows(
  rows: MohuaUlbEligibilityJoinedRow[],
  sortBy: MohuaUlbEligibilitySortField,
  sortOrder: 'asc' | 'desc' = 'asc',
): void {
  const value = SORT_VALUE[sortBy];
  const direction = sortOrder === 'desc' ? -1 : 1;
  rows.sort((a, b) => {
    const [x, y] = [value(a), value(b)];
    if (x === null || y === null) return x === y ? 0 : x === null ? 1 : -1;
    const order =
      typeof x === 'number' && typeof y === 'number'
        ? x - y
        : String(x).localeCompare(String(y), undefined, { numeric: true, sensitivity: 'base' });
    return order * direction;
  });
}

/** One column's cell texts among `rows`, with how many show each, most common first, then A to Z. */
function countColumnValues(rows: readonly MohuaUlbEligibilityJoinedRow[], index: number) {
  const counts = new Map<string, number>();
  for (const { row } of rows) {
    const value = row.cells[index];
    if (value) counts.set(value, (counts.get(value) ?? 0) + 1);
  }
  return [...counts]
    .map(([value, count]) => ({ value, count }))
    .sort((a, b) => b.count - a.count || a.value.localeCompare(b.value));
}

/**
 * Each text/yes-no column's choices, counted like an Excel filter: over the rows that pass every other filter, so any
 * choice returns rows. A column's own filter is left out of its count; a column with none reuses `filtered`.
 */
export function buildColumnOptions(
  columns: readonly Pick<MohuaUlbEligibilityColumn, 'key' | 'kind'>[],
  joined: readonly MohuaUlbEligibilityJoinedRow[],
  filtered: readonly MohuaUlbEligibilityJoinedRow[],
  query: GetMohuaUlbEligibilityQueryDto,
  match: UlbEligibilityMatchers,
): MohuaUlbEligibilityColumnOptions[] {
  return columns.flatMap((column, index) => {
    if (column.kind === 'amount') return [];
    const others = match.cells.filter(([i]) => i !== index);
    const rows =
      others.length === match.cells.length
        ? filtered
        : joined.filter((r) => matchesUlbEligibilityQuery(r, query, { ...match, cells: others }));
    return [{ key: column.key, values: countColumnValues(rows, index) }];
  });
}

/** The Batch filter's choices, counted like a column's: over the rows that pass every filter but the batch one. */
export function buildBatchOptions(
  joined: readonly MohuaUlbEligibilityJoinedRow[],
  filtered: readonly MohuaUlbEligibilityJoinedRow[],
  query: GetMohuaUlbEligibilityQueryDto,
  match: UlbEligibilityMatchers,
): MohuaUlbEligibilityBatchOptions {
  const rows = query.batch
    ? joined.filter((r) => matchesUlbEligibilityQuery(r, { ...query, batch: undefined }, match))
    : filtered;
  const held = rows.flatMap(({ batch }) => (batch ? [batch.batchNumber] : []));
  return {
    batches: countBy(held).map(({ key, count }) => ({ batchNumber: key, count })),
    notInLetter: rows.length - held.length,
  };
}

/** Counts per key, sorted by key. */
export function countBy<K extends number>(keys: readonly K[]): { key: K; count: number }[] {
  const counts = new Map<K, number>();
  for (const key of keys) counts.set(key, (counts.get(key) ?? 0) + 1);
  return [...counts].sort(([a], [b]) => a - b).map(([key, count]) => ({ key, count }));
}
