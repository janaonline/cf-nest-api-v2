export const FORM_STATUS = {
  NO_STATUS: 0,
  NOT_STARTED: 1,
  IN_PROGRESS: 2,
  UNDER_REVIEW_BY_STATE: 3,
  RETURNED_BY_STATE: 4,
  UNDER_REVIEW_BY_MOHUA: 5,
  RETURNED_BY_MOHUA: 6,
  SUBMISSION_ACKNOWLEDGED_BY_MOHUA: 7,
  APPROVED_BY_STATE: 8,
  AWAITING_CLAIM_LETTER: 9,
  /** Never a live form_status — appears only as a form-log `toStatus` marking an undo event. */
  UNDO: 10,
  /** Reserved — not wired to any transition yet. */
  ACTION_REQUIRED: 11,
  /** Terminal, no-owner. Set automatically when a form is exempted for a genuinely new ULB (xvi-fc dynamic year access) - never a manual ULB/STATE/MoHUA action. Docs: src/module/xvi-fc/common/services/CLAUDE.md. */
  EXEMPTED_ACKNOWLEDGED: 12,
  /** PMU review stage for state-level forms */
  UNDER_REVIEW_BY_PMU: 13,
  RETURNED_BY_PMU: 14,
  /**
   * MoHUA Section Officer (SO) review. State forms land here when PMU approves (ready for a claim letter);
   * a claim letter lands here when the State submits it. The SO approving the letter moves the letter and its
   * forms on to 5.
   */
  UNDER_REVIEW_BY_SO: 15,
  /** The SO returned the claim letter. Its State and ULB forms both land here; shown to users as "Returned for Correction". */
  RETURNED_BY_SO: 16,
} as const;

export type FormStatusType = (typeof FORM_STATUS)[keyof typeof FORM_STATUS];

/** Action tag for a form-status-history log entry */
export enum FormHistoryAction {
  CREATE_DRAFT = 'CREATE_DRAFT',
  UPDATE_DRAFT = 'UPDATE_DRAFT',
  FINAL_SUBMIT = 'FINAL_SUBMIT',
  /** PMU reviewer actions on a state-level form (PMU Review feature) */
  PMU_APPROVE = 'PMU_APPROVE',
  PMU_REJECT = 'PMU_REJECT',
  /** PMU reverses its own approve/return — logged as `5|14 -> 10 (UNDO) -> 13`, two entries. */
  PMU_UNDO = 'PMU_UNDO',
  /** State edited and resubmitted a PMU-rejected row, reopening PMU review */
  ROW_RESUBMIT = 'ROW_RESUBMIT',
  /** The MoHUA Section Officer approved the claim letter that relied on this form (15 -> 5). */
  SO_APPROVE = 'SO_APPROVE',
  /** The Section Officer returned this form with its claim letter (-> 16). */
  SO_RETURN = 'SO_RETURN',
}

/** Every status that sends a form back to be fixed, whoever returned it. */
export const RETURNED_FORM_STATUSES: readonly FormStatusType[] = [
  FORM_STATUS.RETURNED_BY_STATE,
  FORM_STATUS.RETURNED_BY_MOHUA,
  FORM_STATUS.RETURNED_BY_PMU,
  FORM_STATUS.RETURNED_BY_SO,
];
const RETURNED_FORM_STATUS_SET: ReadonlySet<number> = new Set(RETURNED_FORM_STATUSES);

export function isReturnedFormStatus(status: number): boolean {
  return RETURNED_FORM_STATUS_SET.has(status);
}

export const FORM_STATUS_LABELS: Readonly<Record<FormStatusType, string>> = {
  [FORM_STATUS.NO_STATUS]: 'No Status',
  [FORM_STATUS.NOT_STARTED]: 'Not Started',
  [FORM_STATUS.IN_PROGRESS]: 'In Progress',
  [FORM_STATUS.UNDER_REVIEW_BY_STATE]: 'Under Review by State',
  [FORM_STATUS.RETURNED_BY_STATE]: 'Returned by State',
  [FORM_STATUS.UNDER_REVIEW_BY_MOHUA]: 'Under Review by MoHUA',
  [FORM_STATUS.RETURNED_BY_MOHUA]: 'Returned by MoHUA',
  [FORM_STATUS.SUBMISSION_ACKNOWLEDGED_BY_MOHUA]: 'Acknowledged by MoHUA',
  [FORM_STATUS.APPROVED_BY_STATE]: 'Approved by State',
  [FORM_STATUS.AWAITING_CLAIM_LETTER]: 'Awaiting Claim Letter',
  [FORM_STATUS.UNDO]: 'Undo',
  [FORM_STATUS.ACTION_REQUIRED]: 'Action Required',
  [FORM_STATUS.EXEMPTED_ACKNOWLEDGED]: 'Exempted',
  [FORM_STATUS.UNDER_REVIEW_BY_PMU]: 'Under Review by PMU',
  [FORM_STATUS.RETURNED_BY_PMU]: 'Returned by PMU',
  [FORM_STATUS.UNDER_REVIEW_BY_SO]: 'Under Review by SO',
  [FORM_STATUS.RETURNED_BY_SO]: 'Returned for Correction',
};

/**
 * Returns the human-readable label for a form status code.
 * @param status Numeric form status value.
 * @returns Display label, or 'Unknown' if status is not recognised.
 */
export function getFormStatusLabel(status: number): string {
  return (FORM_STATUS_LABELS as Record<number, string>)[status] ?? 'Unknown';
}

const FORM_STATUS_KEYS: Readonly<Record<number, string>> = Object.fromEntries(
  Object.entries(FORM_STATUS).map(([key, value]) => [value, key]),
);

/**
 * Returns the enum-key form of a form status code (e.g. 'UNDER_REVIEW_BY_MOHUA').
 * @param status Numeric form status value.
 * @returns The matching FORM_STATUS key, or 'NOT_STARTED' if not recognised.
 */
export function getFormStatusKey(status: number): string {
  return FORM_STATUS_KEYS[status] ?? 'NOT_STARTED';
}

/**
 * Checks whether a status represents a terminal (no further transitions) state.
 * @param status Numeric form status value.
 * @returns True if no further workflow transitions are possible.
 */
export function isTerminalStatus(status: number): boolean {
  return status === FORM_STATUS.SUBMISSION_ACKNOWLEDGED_BY_MOHUA || status === FORM_STATUS.EXEMPTED_ACKNOWLEDGED;
}

/**
 * Returns the default owner org type for a given form status.
 * Used to set currentOwnerOrgType after a status transition.
 * @param status Target form status.
 * @returns Org type string ('ULB', 'STATE', 'MoHUA'), or null for no-owner statuses.
 */
export function getDefaultOwnerForStatus(status: number): string | null {
  switch (status) {
    case FORM_STATUS.NOT_STARTED:
    case FORM_STATUS.IN_PROGRESS:
    case FORM_STATUS.RETURNED_BY_STATE:
    case FORM_STATUS.RETURNED_BY_MOHUA:
      return 'ULB';
    case FORM_STATUS.UNDER_REVIEW_BY_STATE:
      return 'STATE';
    case FORM_STATUS.UNDER_REVIEW_BY_MOHUA:
    case FORM_STATUS.UNDER_REVIEW_BY_SO:
      return 'MoHUA';
    case FORM_STATUS.APPROVED_BY_STATE:
      return 'STATE';
    case FORM_STATUS.UNDER_REVIEW_BY_PMU:
      return 'PMU';
    case FORM_STATUS.RETURNED_BY_PMU:
      return 'STATE';
    // RETURNED_BY_SO: State and ULB forms both land here, so no single owner fits.
    case FORM_STATUS.SUBMISSION_ACKNOWLEDGED_BY_MOHUA:
    case FORM_STATUS.RETURNED_BY_SO:
    case FORM_STATUS.NO_STATUS:
    case FORM_STATUS.AWAITING_CLAIM_LETTER:
    case FORM_STATUS.UNDO:
    case FORM_STATUS.ACTION_REQUIRED:
    case FORM_STATUS.EXEMPTED_ACKNOWLEDGED:
      return null;
    default:
      return null;
  }
}
