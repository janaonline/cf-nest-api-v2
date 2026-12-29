import { FORM_STATUS } from 'src/common/constants/form-status.constants';
import type {
  ClaimLetterClaimedBatch,
  ClaimLetterFailedCriterion,
} from '../services/eligibility/claim-letter-eligibility.service';
import { formatExpiryDay } from 'src/module/xvi-fc/common/utils/row-expiry.util';
import { claimLetterName } from './claim-letter-returned.helpers';

/** Why a ULB can't go into a letter, in the State's words. The picker, the saved-rows table and a refused save use
 *  the same text, so the State reads one reason everywhere. */
export const ULB_INACTIVE_REASON = 'This ULB is no longer active.';
export const ULB_NO_ALLOCATION_REASON = 'No ULB-wise allocation for this ULB.';
export const ULB_CRITERIA_NOT_MET_REASON = 'This ULB does not meet the eligibility criteria.';

/** A ULB form returned by PMU or the SO reads "returned for correction": the State has not sent it to MoHUA. Never
 *  "PMU". */
const RETURNED_FOR_CORRECTION_STATUSES: readonly number[] = [FORM_STATUS.RETURNED_BY_PMU, FORM_STATUS.RETURNED_BY_SO];

/** "Elected body term ended on 20 Dec 2026, update the election details" (only Elected Body has `rowExpiry`). */
export function termEndedClause(endedOn: string | null): string {
  const day = formatExpiryDay(endedOn);
  return day
    ? `Elected body term ended on ${day}, update the election details`
    : 'Elected body term end date is missing, update the election details';
}

function describeFailedCriteria(failed: readonly ClaimLetterFailedCriterion[]): string {
  const labels = (pick: (f: ClaimLetterFailedCriterion) => boolean) =>
    failed
      .filter(pick)
      .map((f) => f.label)
      .join(', ');
  const isUnderReview = (f: ClaimLetterFailedCriterion) => f.status === FORM_STATUS.APPROVED_BY_STATE;
  const isReturned = (f: ClaimLetterFailedCriterion) =>
    f.status != null && RETURNED_FOR_CORRECTION_STATUSES.includes(f.status);
  const isTermEnded = (f: ClaimLetterFailedCriterion) => f.termEnded !== undefined;
  const underReview = labels(isUnderReview);
  const returned = labels(isReturned);
  const notMet = labels((f) => !isUnderReview(f) && !isReturned(f) && !isTermEnded(f));
  const termEnded = failed.find(isTermEnded)?.termEnded;
  return [
    termEnded && termEndedClause(termEnded.endedOn),
    notMet && `${notMet} eligibility criteria not met`,
    underReview && `${underReview} under review by MoHUA`,
    returned && `${returned} returned for correction`,
  ]
    .filter(Boolean)
    .join('; ');
}

/** The first cause wins: an inactive ULB, then no allocation, then the failing forms. */
export function ulbIneligibleReason(input: {
  active: boolean;
  hasAllocation: boolean;
  failedCriteria: readonly ClaimLetterFailedCriterion[];
}): string {
  if (!input.active) return ULB_INACTIVE_REASON;
  if (!input.hasAllocation) return ULB_NO_ALLOCATION_REASON;
  return input.failedCriteria.length ? `${describeFailedCriteria(input.failedCriteria)}.` : ULB_CRITERIA_NOT_MET_REASON;
}

/** "Already in Claim Letter 2-R1 (Under Review by SO)."; the status is the State list's own label. */
export function inAnotherLetterReason(claimed: ClaimLetterClaimedBatch): string {
  if (claimed.batchNumber === null) return 'Already in another claim letter.';
  const status = claimed.statusLabel ? ` (${claimed.statusLabel})` : '';
  return `Already in ${claimLetterName(claimed.batchNumber, claimed.resubmissionNumber)}${status}.`;
}
