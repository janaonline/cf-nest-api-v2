import { BadRequestException } from '@nestjs/common';
import { FORM_STATUS, getFormStatusLabel } from '../constants/form-status.constants';

/**
 * Defines which target statuses are reachable from each source status.
 * Keyed by source status; values are arrays of allowed target statuses.
 */
const ALLOWED_TRANSITIONS: Record<number, number[]> = {
  [FORM_STATUS.NO_STATUS]: [FORM_STATUS.NOT_STARTED, FORM_STATUS.IN_PROGRESS],
  [FORM_STATUS.NOT_STARTED]: [FORM_STATUS.IN_PROGRESS],
  // UNDER_REVIEW_BY_STATE is the ULB-forms track's own next stage (ULB -> State review);
  // UNDER_REVIEW_BY_PMU is the state-forms track's (State -> PMU review, PMU Review feature).
  // Each form only ever calls this with the one target its own track uses.
  [FORM_STATUS.IN_PROGRESS]: [
    FORM_STATUS.IN_PROGRESS,
    FORM_STATUS.UNDER_REVIEW_BY_STATE,
    FORM_STATUS.UNDER_REVIEW_BY_PMU,
    // A claim letter's submit goes to the SO first.
    FORM_STATUS.UNDER_REVIEW_BY_SO,
  ],
  // State approval now lands on APPROVED_BY_STATE (8) first, not straight to MOHUA review —
  // see APPROVED_BY_STATE's own entry below for what follows.
  [FORM_STATUS.UNDER_REVIEW_BY_STATE]: [FORM_STATUS.RETURNED_BY_STATE, FORM_STATUS.APPROVED_BY_STATE],
  [FORM_STATUS.RETURNED_BY_STATE]: [FORM_STATUS.IN_PROGRESS, FORM_STATUS.UNDER_REVIEW_BY_STATE],
  [FORM_STATUS.UNDER_REVIEW_BY_MOHUA]: [FORM_STATUS.RETURNED_BY_MOHUA, FORM_STATUS.SUBMISSION_ACKNOWLEDGED_BY_MOHUA],
  [FORM_STATUS.RETURNED_BY_MOHUA]: [FORM_STATUS.IN_PROGRESS, FORM_STATUS.UNDER_REVIEW_BY_STATE],
  [FORM_STATUS.SUBMISSION_ACKNOWLEDGED_BY_MOHUA]: [],
  // SO review (claim letters, State forms after PMU, and ULB forms from 8). Approving moves on to
  // MoHUA review (5); returning lands on 16. A form at 16 resubmits to PMU (State forms) or the
  // State (ULB forms), the same way the other returned statuses do.
  // 8: a PMU undo of a ULB form's approval.
  [FORM_STATUS.UNDER_REVIEW_BY_SO]: [
    FORM_STATUS.UNDER_REVIEW_BY_MOHUA,
    FORM_STATUS.RETURNED_BY_SO,
    FORM_STATUS.APPROVED_BY_STATE,
  ],
  [FORM_STATUS.RETURNED_BY_SO]: [
    FORM_STATUS.IN_PROGRESS,
    FORM_STATUS.UNDER_REVIEW_BY_PMU,
    FORM_STATUS.UNDER_REVIEW_BY_STATE,
  ],
  // STATE may undo their own approval (lands straight back on 3 — status 10 is a log-only
  // marker, the live document is never actually set to it) or, once the Generate Claim Letter
  // feature confirms every form for this ULB+year is here too, move on to AWAITING_CLAIM_LETTER.
  // The SO's approval of a claim letter also moves its ULB forms from here to MoHUA review (5),
  // and the SO's return to 16.
  // PMU reviews ULB forms here: approve -> 15, return -> 14.
  [FORM_STATUS.APPROVED_BY_STATE]: [
    FORM_STATUS.UNDER_REVIEW_BY_STATE,
    FORM_STATUS.AWAITING_CLAIM_LETTER,
    FORM_STATUS.UNDER_REVIEW_BY_MOHUA,
    FORM_STATUS.RETURNED_BY_SO,
    FORM_STATUS.UNDER_REVIEW_BY_SO,
    FORM_STATUS.RETURNED_BY_PMU,
  ],
  [FORM_STATUS.AWAITING_CLAIM_LETTER]: [FORM_STATUS.UNDER_REVIEW_BY_MOHUA],
  // PMU Review feature (state-level forms only). PMU is an internal pre-screen for MoHUA, not a
  // status-bearing stage of its own once approved — approval lands directly on
  // UNDER_REVIEW_BY_MOHUA, the same status the form would have reached without a PMU stage at all.
  // PMU approval lands on UNDER_REVIEW_BY_SO (15), where the form waits for a claim letter.
  [FORM_STATUS.UNDER_REVIEW_BY_PMU]: [FORM_STATUS.RETURNED_BY_PMU, FORM_STATUS.UNDER_REVIEW_BY_SO],
  // State forms resubmit to 13. ULB forms resubmit to the State (3), or PMU undoes its return (8).
  [FORM_STATUS.RETURNED_BY_PMU]: [
    FORM_STATUS.IN_PROGRESS,
    FORM_STATUS.UNDER_REVIEW_BY_PMU,
    FORM_STATUS.UNDER_REVIEW_BY_STATE,
    FORM_STATUS.APPROVED_BY_STATE,
  ],
};

/**
 * Checks if a form can transition from one status to another.
 * @param fromStatus Current form status.
 * @param toStatus Target form status.
 * @returns True if the transition is defined in ALLOWED_TRANSITIONS.
 */
export function canTransitionFormStatus(fromStatus: number, toStatus: number): boolean {
  const allowed = ALLOWED_TRANSITIONS[fromStatus];
  return Array.isArray(allowed) && allowed.includes(toStatus);
}

/**
 * Validates a status transition and throws if it is not allowed.
 * @param fromStatus Current form status.
 * @param toStatus Target form status.
 * @throws BadRequestException if the transition is invalid.
 */
export function assertValidFormStatusTransition(fromStatus: number, toStatus: number): void {
  if (!canTransitionFormStatus(fromStatus, toStatus)) {
    throw new BadRequestException(
      `Invalid status transition: "${getFormStatusLabel(fromStatus)}" → "${getFormStatusLabel(toStatus)}"`,
    );
  }
}

/**
 * Returns all valid next statuses reachable from the current status.
 * @param currentStatus Form's current status.
 * @returns Array of allowed target statuses, or empty array if terminal.
 */
export function getAllowedNextStatuses(currentStatus: number): number[] {
  return ALLOWED_TRANSITIONS[currentStatus] ?? [];
}
