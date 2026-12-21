import { FORM_STATUS } from 'src/common/constants/form-status.constants';

/** Statuses a claim gate accepts that are not "waiting for a claim letter": already claimed (5, 7) or exempted (12). */
const NOT_WAITING: ReadonlySet<number> = new Set([
  FORM_STATUS.UNDER_REVIEW_BY_MOHUA,
  FORM_STATUS.SUBMISSION_ACKNOWLEDGED_BY_MOHUA,
  FORM_STATUS.EXEMPTED_ACKNOWLEDGED,
]);

export function isClaimWaitingStatus(status: number): boolean {
  return !NOT_WAITING.has(status);
}

/** The statuses at which a form waits for a claim letter under this gate; `fallback` when the gate names none. */
export function claimWaitingStatuses(accepted: readonly number[] | undefined, fallback: readonly number[]): number[] {
  const waiting = (accepted ?? []).filter(isClaimWaitingStatus);
  return waiting.length ? waiting : [...fallback];
}

/** True while a ULB form's gate needs PMU's approval: it takes 15 and no longer 8 (rollout 05, D16). */
export function ulbFormInPmuReview(accepted: readonly number[] | undefined): boolean {
  return !!accepted?.includes(FORM_STATUS.UNDER_REVIEW_BY_SO) && !accepted.includes(FORM_STATUS.APPROVED_BY_STATE);
}
