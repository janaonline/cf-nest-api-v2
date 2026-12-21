import { FORM_STATUS } from 'src/common/constants/form-status.constants';
import type { ClaimLockWording } from '../services/ulb-claim-lock.service';
import type { UlbFormActorStage, UlbFormLogAction, UlbFormWorkflowAction } from './ulb-form-workflow.types';

export interface UlbFormActionDef {
  from: readonly number[];
  to: number;
  stage: UlbFormActorStage;
  log: UlbFormLogAction;
  /** NONE: no lock check. SUBMITTED: a submitted letter blocks. ANY: any letter, draft included, blocks. */
  lock: 'NONE' | 'SUBMITTED' | 'ANY';
  wording?: ClaimLockWording;
}

/** The only transitions the engine performs. Form-agnostic: SLB joins with an adapter, not a new row. */
export const ULB_FORM_ACTIONS: Readonly<Record<UlbFormWorkflowAction, UlbFormActionDef>> = {
  stateApprove: {
    from: [FORM_STATUS.UNDER_REVIEW_BY_STATE],
    to: FORM_STATUS.APPROVED_BY_STATE,
    stage: 'STATE',
    log: 'APPROVED',
    lock: 'NONE',
  },
  stateReturn: {
    from: [FORM_STATUS.UNDER_REVIEW_BY_STATE],
    to: FORM_STATUS.RETURNED_BY_STATE,
    stage: 'STATE',
    log: 'RETURNED',
    lock: 'NONE',
  },
  stateUndo: {
    from: [FORM_STATUS.APPROVED_BY_STATE],
    to: FORM_STATUS.UNDER_REVIEW_BY_STATE,
    stage: 'STATE',
    log: 'UNDO',
    lock: 'ANY',
    wording: { cannot: "this approval can't be undone", before: 'undoing this approval' },
  },
  pmuApprove: {
    from: [FORM_STATUS.APPROVED_BY_STATE],
    to: FORM_STATUS.UNDER_REVIEW_BY_SO,
    stage: 'PMU',
    log: 'APPROVED',
    lock: 'NONE',
  },
  pmuReturn: {
    from: [FORM_STATUS.APPROVED_BY_STATE],
    to: FORM_STATUS.RETURNED_BY_PMU,
    stage: 'PMU',
    log: 'RETURNED',
    lock: 'SUBMITTED',
    wording: { cannot: "this form can't be returned", before: 'returning this form' },
  },
  pmuUndo: {
    from: [FORM_STATUS.UNDER_REVIEW_BY_SO, FORM_STATUS.RETURNED_BY_PMU],
    to: FORM_STATUS.APPROVED_BY_STATE,
    stage: 'PMU',
    log: 'UNDO',
    lock: 'ANY',
    wording: { cannot: "this decision can't be undone", before: 'undoing this decision' },
  },
};
