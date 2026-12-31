import type {
  MOHUA_CLAIM_LETTERS_FIRST_CLAIM_STATUS,
  MOHUA_CLAIM_LETTERS_ULB_STATUS,
} from './mohua-claim-letters.constants';
import type { ExemptionRequestDetails } from '../request-exemption/request-exemption-mohua.types';
import type { ClaimLetterColumnKind } from 'src/module/xvi-fc/state/claim-letter/types/claim-letter-document.types';
import type { RowExpiryClassification, RowExpiryView } from 'src/module/xvi-fc/common/utils/row-expiry.util';

/** All money is whole Rupees, as everywhere else in xvi-fc; the UI converts to crore for display. */
export interface MohuaClaimLettersStateRow {
  stateId: string;
  name: string;
  code: string;
  firstClaimStatus: (typeof MOHUA_CLAIM_LETTERS_FIRST_CLAIM_STATUS)[keyof typeof MOHUA_CLAIM_LETTERS_FIRST_CLAIM_STATUS];
  /** The state's allocation for this installment: half of the year's basic + performance grant; null when it has none. */
  installmentAllocation: number | null;
  /** Total claimed across the state's listed claim letters; null when it has none. */
  amountClaimed: number | null;
  /** ULBs included across those letters; null when it has none. */
  ulbsIncluded: number | null;
  /** The state's expected ULBs for the year (ExpectedUlbSetService), so the UI can show "ulbsIncluded of totalUlbs". */
  totalUlbs: number;
  claimLetterCount: number;
  /** The highest claim letter number the state has submitted (1, 2, 3...), null when none. */
  latestClaimNumber: number | null;
  /** Every listed letter of the state, newest first: the expanded row and the summary-card filters read these. */
  claimLetters: MohuaClaimLetterListItem[];
}

/** Claim letters at one stage: how many, from how many States, and their amount (whole Rupees). */
export interface MohuaClaimStage {
  claims: number;
  states: number;
  amount: number;
}

/**
 * "Recommended to DoE": OMs whose signed copy MoHUA uploaded (a generated OM does not count), on listed letters only.
 * Amount (whole Rupees) and ULBs are each OM's own, frozen at Generate.
 */
export interface MohuaRecommendedToDoe {
  oms: number;
  states: number;
  ulbs: number;
  amount: number;
}

/**
 * The national figures above the States table. `submitted` counts every listed letter (returned ones too) but its
 * amount leaves returned letters out, since their ULBs come back in the replacement letter. Released is not
 * tracked yet (the DoE release step isn't built), so it is not here.
 */
export interface MohuaClaimLettersOverview {
  /** The installment allocation summed over the listed States. */
  totalAllocation: number;
  stateCount: number;
  submitted: MohuaClaimStage;
  /** Letters under SO review (15). */
  underReview: MohuaClaimStage;
  /** Letters the SO verified (5) or MoHUA acknowledged (7). */
  approved: MohuaClaimStage;
  /** Letters returned for correction (16, 6); amount is what they had claimed. */
  returned: MohuaClaimStage;
  /** Signed OMs of the listed States: equals the sum of the State pages' figures. */
  recommendedToDoe: MohuaRecommendedToDoe;
}

export interface MohuaClaimLettersStates {
  year: { id: string; label: string };
  installment: number;
  overview: MohuaClaimLettersOverview;
  states: MohuaClaimLettersStateRow[];
}

export interface MohuaClaimLetterListItem {
  id: string;
  /** The claim letter's reference, e.g. CF_TR_2026-27_1. */
  number: string;
  /** Which claim letter of the state this is: 1, 2, 3... (no upper limit). */
  batchNumber: number;
  receivedOn: string | null;
  ulbCount: number;
  amount: number;
  status: number;
  statusLabel: string;
  /** Set when the letter was returned because another letter's State form was returned (ADR 0009). */
  returnedWith: MohuaClaimLetterReturnedWith | null;
}

/** The letter whose return reopened a State form this letter relied on, and those forms. */
export interface MohuaClaimLetterReturnedWith {
  letterId: string;
  /** That letter's reference, e.g. CF_TR_2026-27_1-1. */
  number: string;
  formNames: string[];
}

/** SFC or GTC as the return dialog offers them: returnable only while at 15 (ADR 0009). */
export interface MohuaClaimLetterReturnableStateForm {
  formId: number;
  name: string;
  returnable: boolean;
  /** Why it can't be returned: ACCEPTED (an approval moved it to 5/7), EXEMPTED, NOT_IN_REVIEW; null while returnable. */
  lockReason: 'ACCEPTED' | 'EXEMPTED' | 'NOT_IN_REVIEW' | null;
  /** The letter whose approval moved it on, e.g. "Claim Letter 1"; null unless ACCEPTED and found. */
  acceptedWithLetter: string | null;
  /**
   * The letter relied on the State's own exemption request for this form, still under review (5): ticking the form
   * rejects that request instead of reopening a form (there is none).
   */
  rejectsExemption: boolean;
  /** Live status of that State exemption request (5, 6 or 7); null when the letter relied on none. */
  exemptionStatus: number | null;
  /** The SO's mark on this form while the letter is under SO review (TS-1507); null when unmarked. */
  soDecision: 'APPROVED' | 'RETURNED' | null;
}

/** The band under a state's claim letters. Money is whole Rupees. */
export interface MohuaStateClaimLettersSummary {
  /** Expected ULBs already in a claim letter (returned ones included: their locks stay until a new version). */
  claimedUlbs: number;
  /** Expected ULBs in no claim letter yet. */
  pendingUlbs: number;
  /** ULBs in letters the SO verified (5) or MoHUA acknowledged (7). */
  approvedUlbs: number;
  /** ULBs in letters still under SO review (15). */
  underReviewUlbs: number;
  /** ULBs in returned letters (16, 6); they overlap the others once the State resubmits them. */
  returnedUlbs: number;
  /** Acknowledged plus under review; a returned letter's amount counts as balance until resubmitted. */
  amountClaimed: number;
  /** The installment allocation minus amountClaimed, never below 0. */
  balance: number;
}

export interface MohuaStateClaimLetters {
  state: { id: string; name: string };
  installment: number;
  summary: MohuaStateClaimLettersSummary;
  /** The State's signed OMs; `states` is 1 when it has any. */
  recommendedToDoe: MohuaRecommendedToDoe;
  claimLetters: MohuaClaimLetterListItem[];
}

export interface MohuaClaimLetterFile {
  name: string;
  /** Signed, session-length URL to open the State-signed claim letter. */
  url: string;
  sizeKb: number;
}

export interface MohuaClaimLetterDetail {
  id: string;
  /** Sent back with an approval so a letter changed in the meantime is not approved blind. */
  revision: number;
  number: string;
  /** As on the list item; the Claim Eligibility CTA filters to it. */
  batchNumber: number;
  state: { id: string; name: string };
  yearId: string;
  installment: number;
  receivedOn: string | null;
  status: number;
  statusLabel: string;
  /** The signed letter the State uploaded; null when none was attached. */
  signedClaimFile: MohuaClaimLetterFile | null;
  /** Money is whole Rupees. */
  summary: {
    /** This letter: its claim and its ULBs. */
    claimAmountReceived: number;
    totalCities: number;
    /** This letter: ULBs that came in through an exemption request, and their claim. */
    exemptionsApplied: number;
    exemptionAmount: number;
    /** Every letter the State submitted for this installment that is under review or acknowledged (returned left out). */
    submittedClaimAmount: number;
    submittedUlbs: number;
  };
  /** Set only on a returned letter: what the return actually reopened (read from its history). */
  returnDetails: MohuaClaimLetterReturnDetails | null;
  /** How many ULBs the SO has marked for return (all pages); approve is refused while it is above 0. */
  returnedUlbCount: number;
  /** ULB exemptions the letter relied on that are still under MoHUA review; approving the letter approves them. */
  pendingExemptionCount: number;
  /** Under SO review only: SFC and GTC as the return dialog offers them. */
  stateForms: MohuaClaimLetterReturnableStateForm[];
  /** Under SO review only: the State's other letters under SO review. A return that reopens a State form returns
   *  them too; the dialog lists them and sends their ids back as `affectedLetterIds`. */
  otherLettersUnderReview: { id: string; number: string }[];
  /** Under SO review only: ULBs marked returned with a State-form row picked; each reopens that whole form. */
  returnedRowUlbCount: number;
  /** As on the list item. */
  returnedWith: MohuaClaimLetterReturnedWith | null;
  /** The letter's OM once generated (a draft OM is null); the page then links to it instead of offering Generate. */
  om: { status: 'GENERATED' | 'SIGNED_UPLOADED'; refNo: string | null } | null;
}

/** A form the return reopened; `ulbCount` is how many ULBs' forms/rows it covers (0 for a State form with no rows). */
export interface MohuaClaimLetterReturnedForm {
  formId: number;
  ulbCount: number;
}

export interface MohuaClaimLetterReturnDetails {
  returnedAt: string;
  returnedBy: string | null;
  stateRemark: string | null;
  stateForms: MohuaClaimLetterReturnedForm[];
  ulbForms: MohuaClaimLetterReturnedForm[];
  returnedUlbCount: number;
}

export interface MohuaClaimLetterUlbRow {
  ulbId: string;
  name: string;
  censusCode: string | null;
  /** The ULB's Installment 1 share of the allocation. */
  installmentShare: number;
  claimedAmount: number;
  ulbStatus: (typeof MOHUA_CLAIM_LETTERS_ULB_STATUS)[keyof typeof MOHUA_CLAIM_LETTERS_ULB_STATUS];
  /** On a returned letter, null for a ULB the return did not touch; otherwise the letter's status. */
  reviewStatus: number | null;
  reviewStatusLabel: string | null;
  /** On a returned letter, the formIds reopened for this ULB (its own forms and its State-form rows); else empty. */
  returnedFormIds: number[];
  /** The SO's return mark on this ULB; null = not marked (counts as fine). */
  soDecision: MohuaClaimLetterSoDecision | null;
  /** The ULB's own discretionary exemptions the letter relied on, with their live status (5, 6 or 7). */
  exemptions: MohuaClaimLetterUlbExemption[];
  /** The forms the letter took as automatically exempt (new ULB), and why; null when none. */
  autoExemption: AutoExemptionDetails | null;
  /** The Elected Body term the letter relied on, when it has ended or ends before the cutoff. */
  expiry: MohuaClaimLetterUlbExpiry | null;
}

/** Why a new ULB is automatically exempt, as Portal Admin approved it. */
export interface AutoExemptionDetails {
  /** ISO date; null when not recorded, like the gazette number. */
  constitutedOn: string | null;
  gazetteNumber: string | null;
  /** Names of the exempted forms, as on the admin approval screen. */
  forms: string[];
  /** The gazette notification. `url` is signed and lasts the session, so it must never be cached. */
  document: { name: string; url: string } | null;
}

export interface MohuaClaimLetterUlbExpiry extends RowExpiryClassification {
  /** Ended after the letter was submitted (it passed then), so the SO decides. */
  afterSubmission: boolean;
}

/** The cutoff in use and which of the letter's ULBs it flags (the whole letter, before search). */
export interface MohuaClaimLetterExpiry extends RowExpiryView {
  flaggedCount: number;
  flaggedUlbIds: string[];
}

/** The SO's bulk return mark: who was marked, and who was left for a one-by-one decision. */
export interface MohuaClaimLetterBulkDecision {
  markedUlbIds: string[];
  skipped: { ulbId: string; name: string; reason: string }[];
  soDecision: MohuaClaimLetterSoDecision | null;
}

export interface MohuaClaimLetterUlbExemption {
  formId: number;
  exemptionId: string;
  /** Live: 5 under MoHUA review, 7 approved, 6 rejected. */
  status: number;
  /** What the State filed, as it stood when the letter was submitted. */
  request: ExemptionRequestDetails | null;
}

export interface MohuaClaimLetterSoDecision {
  status: 'RETURNED';
  /** The ULB's own forms the letter's return will reopen. */
  ulbFormIds: number[];
  /** State forms whose row for this ULB the letter's return will reopen. */
  rowFormIds: number[];
  /** Forms whose pending exemption the letter's return will reject. */
  rejectExemptionFormIds: number[];
  remark: string | null;
  decidedAt: string;
}

export interface MohuaClaimLetterUlbs {
  items: MohuaClaimLetterUlbRow[];
  pagination: { page: number; limit: number; total: number; totalPages: number };
  /** Null once the letter is past SO approval (`rowExpiry.skipRowStatuses`): the page shows no term flags. */
  expiry: MohuaClaimLetterExpiry | null;
}

// ─── ULB Eligibility page ───────────────────────────────────────────────────

/** One condition column, in the letter's annexure order. `key` is the criterion type. */
export interface MohuaUlbEligibilityColumn {
  key: string;
  /** The criterion's display label, for the Eligibility badge's "Not met" tooltip. */
  label: string;
  header: string;
  kind: ClaimLetterColumnKind;
}

/** One ULB in the cached State-wide build. Whole Rupees. */
export interface MohuaUlbEligibilityBuildRow {
  ulbId: string;
  name: string;
  censusCode: string | null;
  sbCode: string | null;
  /** Devolution allocation for the installment; null when the ULB has none. */
  allocation: number | null;
  /** One cell per column: the letter's text, or the ULB form's own status where the letter says "No". For an amount
   *  column, only its note (e.g. "Exempted"); the figure is in `amounts`. */
  cells: string[];
  /** Whole Rupees for an amount column (14th FC unspent, 0 = Nil), null for the others. */
  amounts: (number | null)[];
  /** Per column: Elected Body term ENDED / FLAGGED (ends within `flagWithin`), else null. */
  flags: ('ENDED' | 'FLAGGED' | null)[];
  /** Per column: hover text for a flagged cell, else null. */
  details: (string | null)[];
  eligible: boolean;
  /** Criterion types the ULB fails, plus NO_ALLOCATION. */
  failedConditions: string[];
  /** Its distinct exemption statuses (requests 5, 6, 7; automatic 12), ascending; any puts it in the Exemption bucket. */
  exemptionStatuses: number[];
  /** One per column: the formId when the cell shows a State's request (requested, approved or returned), else null. */
  requestFormIds: (number | null)[];
  /** One per column: the formId when the ULB is automatically exempt from it, else null. */
  autoFormIds: (number | null)[];
}

/** A State condition that fails, for the page banner. */
export interface MohuaUlbEligibilityStateCondition {
  label: string;
  statusLabel: string;
}

/** The condition check for one State, cached 15 minutes. */
export interface MohuaUlbEligibilityBuild {
  /** ISO time the check ran. */
  asOn: string;
  stateName: string;
  designYearLabel: string;
  stateGate: { passed: boolean; failedConditions: MohuaUlbEligibilityStateCondition[] };
  /** No ULB has a ULB-owned form past Not Started. */
  noneStarted: boolean;
  columns: MohuaUlbEligibilityColumn[];
  rows: MohuaUlbEligibilityBuildRow[];
}

/** The letter holding a ULB, read live. Drafts are not linkable: MoHUA can't open them. */
export interface MohuaUlbEligibilityBatch {
  claimLetterId: string;
  batchNumber: number;
  status: number;
  statusLabel: string;
  linkable: boolean;
}

export interface MohuaUlbEligibilityRow {
  slNo: number;
  ulbId: string;
  name: string;
  censusCode: string | null;
  sbCode: string | null;
  /** Half the allocation each; null when the ULB has none. */
  tied: number | null;
  untied: number | null;
  cells: string[];
  amounts: (number | null)[];
  flags: MohuaUlbEligibilityBuildRow['flags'];
  details: (string | null)[];
  eligible: boolean;
  failedConditions: string[];
  exemptionStatuses: number[];
  /** One per column: the State's current request behind that cell, read live; null for every other cell. */
  requests: (ExemptionRequestDetails | null)[];
  /** One per column: true when the cell is an automatic exemption, which `autoExemption` explains. */
  autoExemptCells: boolean[];
  autoExemption: AutoExemptionDetails | null;
  batch: MohuaUlbEligibilityBatch | null;
}

/** One condition column's filter choices, most common first. An amount column has none. */
export interface MohuaUlbEligibilityColumnOptions {
  key: string;
  values: { value: string; count: number }[];
}

/** The Batch filter's choices: each batch holding a ULB, then the ULBs in no letter. */
export interface MohuaUlbEligibilityBatchOptions {
  batches: { batchNumber: number; count: number }[];
  notInLetter: number;
}

/** State-wide counts, before filters. */
export interface MohuaUlbEligibilityCounts {
  total: number;
  /** Claimable or not, whatever the exemptions: the page summary's figures. */
  eligible: number;
  ineligible: number;
  /** The toggle's split: a ULB with any exemption counts under `exemption` only, so these add up to `total`. */
  buckets: { eligible: number; exemption: number; ineligible: number };
  /** ULBs per exemption status; a ULB with two statuses counts in each. */
  exemptionStatuses: { status: number; count: number }[];
  inLetter: number;
  notInLetter: number;
  /** Eligible ULBs no letter holds yet, for the page summary. */
  eligibleNotInLetter: number;
  batches: { batchNumber: number; count: number }[];
  letterStatuses: { status: number; count: number }[];
}

export interface MohuaUlbEligibility {
  asOn: string;
  stateName: string;
  designYearLabel: string;
  installment: number;
  stateGate: MohuaUlbEligibilityBuild['stateGate'];
  noneStarted: boolean;
  columns: MohuaUlbEligibilityColumn[];
  /** Every condition's label (plus NO_ALLOCATION), for the Eligibility badge's "Not met" tooltip. */
  conditions: { key: string; label: string }[];
  /** The column filters' choices: each text/yes-no column's cell texts among the rows passing every other filter. */
  columnOptions: MohuaUlbEligibilityColumnOptions[];
  /** The Batch filter's choices, among the rows passing every other filter. `counts` stays State-wide. */
  batchOptions: MohuaUlbEligibilityBatchOptions;
  counts: MohuaUlbEligibilityCounts;
  /** Over every row matching the filters, across pages. */
  totals: { tied: number; untied: number };
  items: MohuaUlbEligibilityRow[];
  pagination: { page: number; limit: number; total: number; totalPages: number };
}
