import { FORM_STATUS, getFormStatusLabel } from 'src/common/constants/form-status.constants';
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
} from './mohua-claim-letters.constants';
import type { GetMohuaUlbEligibilityQueryDto } from './mohua-claim-letters-query.dto';
import type { MohuaUlbEligibilityBatch, MohuaUlbEligibilityBuildRow } from './mohua-claim-letters.types';
import { formatExpiryDay } from 'src/module/xvi-fc/common/utils/row-expiry.util';

/** Form statuses that mean the ULB has not started that form. 12 is the automatic stub for a new ULB. */
const NOT_STARTED_STATUSES: readonly number[] = [
  FORM_STATUS.NO_STATUS,
  FORM_STATUS.NOT_STARTED,
  FORM_STATUS.EXEMPTED_ACKNOWLEDGED,
];

const hasStarted = (status: number | null): boolean => status !== null && !NOT_STARTED_STATUSES.includes(status);

/** Shorter than the form label, to keep the table's cells narrow. */
const LIVE_STATUS_LABELS: Readonly<Partial<Record<number, string>>> = {
  [FORM_STATUS.APPROVED_BY_STATE]: 'Awaiting PMU Review',
  [FORM_STATUS.RETURNED_BY_PMU]: 'Returned by PMU',
  [FORM_STATUS.RETURNED_BY_SO]: 'Returned',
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
 * "Returned by State"...) instead of "No", so the reason is visible. The 14th FC unspent amount comes back as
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
    text = LIVE_STATUS_LABELS[status] ?? getFormStatusLabel(status);
  } else {
    text = buildAnnexureCell(criterion, ulbId, unspentRupees);
  }
  const term = termFlag(criterion, ulbId);
  // A stable "Expired" for filters; the day is in `detail`.
  if (term.flag === 'ENDED') text = EXPIRED_TEXT;
  return { text: returned ? `${text} (${EXEMPTION_RETURNED.toLowerCase()})` : text, amount: null, ...term };
}

/** Distinct exemption request statuses for one ULB across the conditions, ascending; others (e.g. a draft) and a
 *  returned request whose condition now passes are left out. */
export function ulbExemptionStatuses(criteria: readonly ClaimLetterCriterionDetail[], ulbId: string): number[] {
  const statuses = new Set<number>();
  for (const c of criteria) {
    const status = liveExemptionStatus(c, ulbId);
    if (status !== undefined && MOHUA_ULB_ELIGIBILITY_EXEMPTION_STATUSES.includes(status)) statuses.add(status);
  }
  return [...statuses].sort((a, b) => a - b);
}

/** Any exemption request puts a ULB under Exemption only, so the three buckets add up to the total. */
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

/** Search (already regex-escaped) and the filters. Search covers the name and the code the page shows: the
 *  census code, or the SB code when there is none. */
export function matchesUlbEligibilityQuery(
  { row, batch }: MohuaUlbEligibilityJoinedRow,
  query: GetMohuaUlbEligibilityQueryDto,
  pattern: RegExp | null,
): boolean {
  if (pattern && ![row.name, row.censusCode ?? row.sbCode].some((v) => v && pattern.test(v))) return false;
  if (query.eligibility && rowBucket(row) !== query.eligibility) return false;
  if (query.exemptionStatus !== undefined && !row.exemptionStatuses.includes(query.exemptionStatus)) return false;
  if (query.batch && !matchesBatch(batch, query.batch)) return false;
  if (query.letterStatus !== undefined && batch?.status !== query.letterStatus) return false;
  if (query.condition && !row.failedConditions.includes(query.condition)) return false;
  return true;
}

/** Counts per key, sorted by key. */
export function countBy<K extends number>(keys: readonly K[]): { key: K; count: number }[] {
  const counts = new Map<K, number>();
  for (const key of keys) counts.set(key, (counts.get(key) ?? 0) + 1);
  return [...counts].sort(([a], [b]) => a - b).map(([key, count]) => ({ key, count }));
}
