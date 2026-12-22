import { FORM_STATUS, type FormStatusType } from 'src/common/constants/form-status.constants';

/**
 * A state-condition form counts as completed once it has been submitted onward: under review by
 * MoHUA (5, or 8 on the same footing), acknowledged (7), under review by PMU (13), or under SO review (15).
 */
export const MOHUA_OVERVIEW_COMPLETED_FORM_STATUSES: ReadonlySet<number> = new Set<number>([
  FORM_STATUS.UNDER_REVIEW_BY_SO,
  FORM_STATUS.UNDER_REVIEW_BY_MOHUA,
  FORM_STATUS.SUBMISSION_ACKNOWLEDGED_BY_MOHUA,
  FORM_STATUS.APPROVED_BY_STATE,
  FORM_STATUS.UNDER_REVIEW_BY_PMU,
]);

/**
 * A state-condition form counts as **approved** on the State page's "State Form Completion" cards once PMU has
 * approved it (under SO review, 15) and through every later step (under MoHUA review 5, acknowledged 7). Stricter than
 * MOHUA_OVERVIEW_COMPLETED_FORM_STATUSES, which also counts a form still with PMU (13) and drives the Overview stages.
 */
export const MOHUA_STATE_FORM_APPROVED_STATUSES: ReadonlySet<number> = new Set<number>([
  FORM_STATUS.UNDER_REVIEW_BY_SO,
  FORM_STATUS.UNDER_REVIEW_BY_MOHUA,
  FORM_STATUS.SUBMISSION_ACKNOWLEDGED_BY_MOHUA,
]);

/**
 * The one set of labels shown for state-condition forms, whatever the form: not started / in
 * progress / under review. Statuses not listed fall back to the standard FORM_STATUS label.
 */
export const MOHUA_OVERVIEW_STATE_FORM_STATUS_LABEL: Readonly<Record<number, string>> = {
  [FORM_STATUS.NO_STATUS]: 'Not Started',
  [FORM_STATUS.NOT_STARTED]: 'Not Started',
  [FORM_STATUS.IN_PROGRESS]: 'In Progress',
  [FORM_STATUS.UNDER_REVIEW_BY_SO]: 'Under Review by MoHUA',
  [FORM_STATUS.UNDER_REVIEW_BY_MOHUA]: 'Under Review by MoHUA',
  [FORM_STATUS.APPROVED_BY_STATE]: 'Under Review by MoHUA',
  [FORM_STATUS.UNDER_REVIEW_BY_PMU]: 'Under Review by PMU',
};

/**
 * MoHUA counts a ULB form as done only once the State has approved it: approved by State (8), and every status a
 * claim letter moves it on to afterwards (awaiting claim letter 9, under SO review 15, under MoHUA review 5,
 * acknowledged 7) — or the ULB is exempt from it (12). A form still with the State (3) or returned (4, 6, 16) does
 * not count. Used by the ULB-wise ticks, the State page's ULB Form Completion cards, the Overview and the per-ULB
 * forms page alike, so they always agree.
 */
export const MOHUA_OVERVIEW_ULB_SUBMITTED_STATUSES: ReadonlySet<number> = new Set<FormStatusType>([
  FORM_STATUS.APPROVED_BY_STATE,
  FORM_STATUS.AWAITING_CLAIM_LETTER,
  FORM_STATUS.UNDER_REVIEW_BY_SO,
  FORM_STATUS.UNDER_REVIEW_BY_MOHUA,
  FORM_STATUS.SUBMISSION_ACKNOWLEDGED_BY_MOHUA,
  FORM_STATUS.EXEMPTED_ACKNOWLEDGED,
]);

/**
 * SLB has no State review step: a ULB's final submit goes straight to APPROVED_BY_STATE (8), so 8 is
 * what "submitted" means for it, and so is anything after it once a claim letter moves it on (5, 7).
 * Exempt (12) still counts. Other statuses, e.g. a draft or a Portal Admin return (4), do not.
 */
export const MOHUA_OVERVIEW_SLB_SUBMITTED_STATUSES: ReadonlySet<number> = new Set<FormStatusType>([
  FORM_STATUS.APPROVED_BY_STATE,
  FORM_STATUS.UNDER_REVIEW_BY_MOHUA,
  FORM_STATUS.SUBMISSION_ACKNOWLEDGED_BY_MOHUA,
  FORM_STATUS.EXEMPTED_ACKNOWLEDGED,
]);

/**
 * In the state's ULB table, the State-filed columns (allocation, unspent balance, elected body) show a
 * ULB's value from the moment the State form is with PMU, through MoHUA's review, to acknowledgement;
 * at any other status (not started, in progress, returned) the cell reads "--".
 */
export const MOHUA_STATE_ULBS_VISIBLE_STATE_FORM_STATUSES: ReadonlySet<number> = new Set<FormStatusType>([
  FORM_STATUS.UNDER_REVIEW_BY_PMU,
  FORM_STATUS.UNDER_REVIEW_BY_SO,
  FORM_STATUS.UNDER_REVIEW_BY_MOHUA,
  FORM_STATUS.SUBMISSION_ACKNOWLEDGED_BY_MOHUA,
]);

/** The five state conditions the Overview tracks are the 1st instalment's. */
export const MOHUA_OVERVIEW_INSTALMENT = 1;

/**
 * Codes of states that exist only for testing (the "TEST STATE" record is present in every environment, prod
 * included, with XVI-FC access switched on so test State users can log in). They never appear in the overview.
 * Excluded here rather than by flipping `accessToXVFC`, which the login also reads and would lock those users out.
 */
export const MOHUA_OVERVIEW_EXCLUDED_STATE_CODES: readonly string[] = ['TSS'];

export const RUPEES_PER_CRORE = 10_000_000;

// TODO: hard-coded national figures (in crore) — no source collection holds them yet. Replace once
// the annual / instalment-1 totals are stored somewhere.
export const MOHUA_OVERVIEW_ANNUAL_ALLOCATION_CRORE = 37272;
export const MOHUA_OVERVIEW_INSTALMENT_1_CRORE = 18636;

export const MOHUA_OVERVIEW_STAGE = {
  NOT_STARTED: 'notStarted',
  IN_PROGRESS: 'inProgress',
  UNDER_REVIEW: 'underReview',
} as const;

/** Order matters: the service loads the five collections in this order and zips the results back by index. */
export const MOHUA_OVERVIEW_FORMS = [
  { key: 'SFC_STATUS', label: 'SFC Status' },
  { key: 'ELECTED_BODIES', label: 'Elected Bodies' },
  { key: 'DEVOLUTION', label: 'ULB-wise Allocation' },
  { key: 'FC_UNSPENT', label: 'FC Unspent Disclosure' },
  { key: 'GTC', label: 'Grant Transfer Certificate' },
] as const;

/** The ULB forms counted on the State detail page, in display order. `source` is a key of SubmittedUlbIdsByForm. */
export const MOHUA_STATE_DETAIL_ULB_FORMS = [
  { key: 'AUDITED', label: 'Annual Accounts', source: 'audited' },
  { key: 'UNAUDITED', label: 'Provisional Accounts', source: 'unaudited' },
  { key: 'PFMS', label: 'PFMS Bank Account', source: 'pfms' },
  { key: 'SLB', label: 'Service Level Benchmarks', source: 'slb' },
  { key: 'DUR', label: 'DUR', source: 'dur' },
] as const;

export const MOHUA_STATE_ULBS_DEFAULT_LIMIT = 15;

/** What the ULB-wise Excel export prints where the table shows a tick or a cross for a form. */
export const MOHUA_STATE_ULBS_EXPORT_SUBMITTED = 'Submitted';
export const MOHUA_STATE_ULBS_EXPORT_NOT_SUBMITTED = 'Not submitted';
/** The biggest state has about 800 ULBs; one page never needs more than this. */
export const MOHUA_STATE_ULBS_MAX_LIMIT = 100;
