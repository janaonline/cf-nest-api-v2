import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { HydratedDocument, Schema as MongooseSchema, Types } from 'mongoose';
import { FileInfo, FileInfoSchema } from '../common/file.schema';

export { FileInfo, FileInfoSchema };

// Mirrors the shared FORM_STATUS lifecycle (src/common/constants/form-status.constants.ts) —
// state approval now lands on APPROVED_BY_STATE first (STATE may still undo it), then the
// Generate Claim Letter feature (cross-form, built separately) moves it to AWAITING_CLAIM_LETTER
// before it finally hands off to MOHUA.
export enum AnnualAccountFormStatus {
  NOT_STARTED = 'NOT_STARTED',
  IN_PROGRESS = 'IN_PROGRESS',
  UNDER_REVIEW_BY_STATE = 'UNDER_REVIEW_BY_STATE',
  RETURNED_BY_STATE = 'RETURNED_BY_STATE',
  UNDER_REVIEW_BY_MOHUA = 'UNDER_REVIEW_BY_MOHUA',
  RETURNED_BY_MOHUA = 'RETURNED_BY_MOHUA',
  SUBMISSION_ACKNOWLEDGED_BY_MOHUA = 'SUBMISSION_ACKNOWLEDGED_BY_MOHUA',
  APPROVED_BY_STATE = 'APPROVED_BY_STATE',
  AWAITING_CLAIM_LETTER = 'AWAITING_CLAIM_LETTER',
  /** Never a live form_status — appears only as a form-log `toStatus` marking an undo event. */
  UNDO = 'UNDO',
  /** Reserved — not wired to any transition yet. */
  ACTION_REQUIRED = 'ACTION_REQUIRED',
  /** Terminal, no-owner — mirrors the shared FORM_STATUS.EXEMPTED_ACKNOWLEDGED (12). Set either
   *  automatically (a genuinely new ULB, via xvi-fc dynamic year access) or by MoHUA approving a
   *  discretionary Request Exemption entry for this section's formId (30/31) — see
   *  `RequestExemptionService`/`mohua/request-exemption`. Never a manual ULB/STATE action. */
  EXEMPTED_ACKNOWLEDGED = 'EXEMPTED_ACKNOWLEDGED',
  /** The MoHUA Section Officer returned the claim letter this section was in — mirrors the shared
   *  FORM_STATUS.RETURNED_BY_SO (16). The ULB corrects and resubmits to the State. */
  RETURNED_BY_SO = 'RETURNED_BY_SO',
  /** PMU returned it to the ULB (14). Shown to ULB/State users as "Returned by MoHUA". */
  RETURNED_BY_PMU = 'RETURNED_BY_PMU',
  /** PMU approved it; waits for a claim letter (15). Shown to ULB/State users as "Under Review by MoHUA". */
  UNDER_REVIEW_BY_SO = 'UNDER_REVIEW_BY_SO',
}

export const FORM_STATUS_ID: Record<AnnualAccountFormStatus, number> = {
  [AnnualAccountFormStatus.NOT_STARTED]: 1,
  [AnnualAccountFormStatus.IN_PROGRESS]: 2,
  [AnnualAccountFormStatus.UNDER_REVIEW_BY_STATE]: 3,
  [AnnualAccountFormStatus.RETURNED_BY_STATE]: 4,
  [AnnualAccountFormStatus.UNDER_REVIEW_BY_MOHUA]: 5,
  [AnnualAccountFormStatus.RETURNED_BY_MOHUA]: 6,
  [AnnualAccountFormStatus.SUBMISSION_ACKNOWLEDGED_BY_MOHUA]: 7,
  [AnnualAccountFormStatus.APPROVED_BY_STATE]: 8,
  [AnnualAccountFormStatus.AWAITING_CLAIM_LETTER]: 9,
  [AnnualAccountFormStatus.UNDO]: 10,
  [AnnualAccountFormStatus.ACTION_REQUIRED]: 11,
  [AnnualAccountFormStatus.EXEMPTED_ACKNOWLEDGED]: 12,
  [AnnualAccountFormStatus.RETURNED_BY_PMU]: 14,
  [AnnualAccountFormStatus.UNDER_REVIEW_BY_SO]: 15,
  [AnnualAccountFormStatus.RETURNED_BY_SO]: 16,
};

export type XviFcAnnualAccountDocument = HydratedDocument<XviFcAnnualAccount>;

// ─── Shared sub-schemas ───────────────────────────────────────────────────────

@Schema({ _id: false, versionKey: false })
export class OCRInfo {
  @Prop({ type: String, default: null })
  jobId: string | null;

  @Prop({ type: String, default: null })
  status: string | null;

  @Prop({ type: String, default: null })
  progressStep: string | null;

  @Prop({ type: Date, default: null })
  submittedAt: Date | null;

  @Prop({ type: Date, default: null })
  completedAt: Date | null;

  @Prop({ type: String, default: null })
  validationStatus!: string | null;

  @Prop({ type: String, default: null })
  validationDetails!: string | null;

  @Prop({ type: [String], default: [] })
  failedChecks!: string[];

  /**
   * ULB has asked a human reviewer to look at this failed OCR result. Set once; while true and
   * `DocumentItem.manualReviewDecision` is still null (i.e. ADMIN hasn't decided yet), the ULB is
   * blocked from re-uploading or retrying this document so the file under review can't change out
   * from under the ADMIN — see `isAwaitingManualReviewDecision` in annual-account-status-access.util.ts.
   * Cleared once a fresh upload/retry is allowed to proceed (post-decision).
   */
  @Prop({ type: Boolean, default: false })
  isManualReviewRequested!: boolean;

  @Prop({ type: Date, default: null })
  manualReviewRequestedAt!: Date | null;
}

export const OCRInfoSchema = SchemaFactory.createForClass(OCRInfo);

@Schema({ _id: false, versionKey: false })
export class UserInfo {
  @Prop({ type: MongooseSchema.Types.ObjectId, ref: 'User', required: true })
  userId!: Types.ObjectId;

  @Prop({ required: true })
  role!: string;

  /** Denormalized from User.name at decision time so the frontend can show "Approved by <name>"
   *  without a live lookup. Null on records written before this field existed. */
  @Prop({ type: String, default: null })
  name!: string | null;

  @Prop({ type: String, default: null })
  ipAddress!: string | null;

  @Prop({ type: String, default: null })
  userAgent!: string | null;
}

export const UserInfoSchema = SchemaFactory.createForClass(UserInfo);

// ─── DecisionInfo ─────────────────────────────────────────────────────────────

@Schema({ _id: false, versionKey: false })
export class DecisionInfo {
  @Prop({ type: String, enum: ['APPROVED', 'RETURNED'], required: true })
  status!: 'APPROVED' | 'RETURNED';

  @Prop({ type: String, default: null })
  note!: string | null;

  @Prop({ type: UserInfoSchema, required: true })
  decidedBy!: UserInfo;

  @Prop({ default: () => new Date() })
  decidedAt!: Date;

  /** Where the decision was made; set by the ULB form workflow engine. Readers fall back to the role when absent. */
  @Prop({ type: String, enum: ['STATE', 'PMU', 'MOHUA'], default: undefined })
  stage?: 'STATE' | 'PMU' | 'MOHUA';
}

export const DecisionInfoSchema = SchemaFactory.createForClass(DecisionInfo);

@Schema({ _id: false, versionKey: false })
export class DocDecisionSnapshot {
  @Prop({ required: true })
  docId!: string;

  @Prop({ type: DecisionInfoSchema, default: null })
  decision!: DecisionInfo | null;
}

export const DocDecisionSnapshotSchema = SchemaFactory.createForClass(DocDecisionSnapshot);

@Schema({ _id: false, versionKey: false })
export class UploadSnapshot {
  @Prop({ required: true })
  docId!: string;

  @Prop({ required: true })
  uploadId!: string;
}

export const UploadSnapshotSchema = SchemaFactory.createForClass(UploadSnapshot);

/** PMU's latest decision on a ULB form. Shared by Annual Accounts, Bank Account and DUR. */
@Schema({ _id: false, versionKey: false })
export class PmuDecisionInfo {
  @Prop({ type: String, enum: ['APPROVED', 'RETURNED'], required: true })
  status!: 'APPROVED' | 'RETURNED';

  @Prop({ type: String, default: null })
  note!: string | null;

  @Prop({ type: UserInfoSchema, required: true })
  decidedBy!: UserInfo;

  @Prop({ default: () => new Date() })
  decidedAt!: Date;

  @Prop({ type: String, enum: ['STATE', 'PMU', 'MOHUA'], default: undefined })
  stage?: 'STATE' | 'PMU' | 'MOHUA';

  /** Documents a return re-opened for upload. */
  @Prop({ type: [String], default: [] })
  docIds!: string[];

  /** Their decisions before the return, so an undo can put them back. */
  @Prop({ type: [DocDecisionSnapshotSchema], default: [] })
  previousDocDecisions!: DocDecisionSnapshot[];

  /** Every file on the form at the return: undo is refused once any is removed, replaced or added. */
  @Prop({ type: [UploadSnapshotSchema], default: undefined })
  uploadsAtReturn?: UploadSnapshot[];
}

export const PmuDecisionInfoSchema = SchemaFactory.createForClass(PmuDecisionInfo);

// ─── CurrentUpload ────────────────────────────────────────────────────────────

@Schema({ _id: false, versionKey: false })
export class CurrentUpload {
  @Prop({ required: true })
  uploadId: string;

  @Prop({ required: true })
  version: number;

  @Prop({ required: true })
  versionLabel: string;

  @Prop({ type: FileInfoSchema, required: true })
  file: FileInfo;

  @Prop({ type: OCRInfoSchema, default: () => ({}) })
  ocrInfo!: OCRInfo;

  @Prop({ type: UserInfoSchema, required: true })
  userInfo!: UserInfo;

  @Prop({ default: () => new Date() })
  uploadedAt: Date;

  /** Number of times the ULB has retried OCR on this exact uploaded file. Persisted so the
   *  "Request Manual Review" gate (retry at least once) survives a page reload; scoped to this
   *  upload — a fresh confirmUpload replaces `currentUpload` wholesale, resetting it to 0. */
  @Prop({ default: 0 })
  retryValidationCount!: number;

  /** When the most recent retry was kicked off — null if this upload has never been retried.
   *  The frontend measures its 20-minute stuck-processing cutoff from this (falling back to
   *  `uploadedAt`) so a stale timer from the original upload doesn't fire the moment a retry
   *  is requested. Reset to null on a fresh confirmUpload, same as retryValidationCount. */
  @Prop({ type: Date, default: null })
  retryValidationAt!: Date | null;
}

export const CurrentUploadSchema = SchemaFactory.createForClass(CurrentUpload);

// ─── DocumentItem ─────────────────────────────────────────────────────────────

@Schema({ _id: false, versionKey: false })
export class DocumentItem {
  @Prop({ required: true })
  docId: string;

  @Prop({
    type: String,
    enum: ['NOT_UPLOADED', 'UPLOADED'],
    default: 'NOT_UPLOADED',
  })
  uploadStatus!: string;

  @Prop({
    type: String,
    enum: ['NOT_STARTED', 'PROCESSING', 'PASSED', 'FAILED'],
    default: 'NOT_STARTED',
  })
  processingStatus: string;

  @Prop({ type: CurrentUploadSchema, default: null })
  currentUpload: CurrentUpload | null;

  /**
   * STATE's current decision on THIS document, or null if undecided. When APPROVED the document
   * is locked from re-upload; RETURNED or null leaves it open. Provisional until the section
   * itself is finalized (Approve Section/Return Section) — STATE can undo it (reset to null)
   * any time before then. The full history of who decided what lives in
   * XviFcAnnualAccountFormLog, not here, so this only ever holds the current verdict.
   */
  @Prop({ type: DecisionInfoSchema, default: null })
  stateDecision!: DecisionInfo | null;

  /**
   * ADMIN's verdict on a ULB's manual-review request for this document, or null if undecided/never
   * requested. APPROVED overrides the failed OCR result (processingStatus is forced to PASSED);
   * RETURNED leaves processingStatus FAILED with a note explaining why.
   *
   * Unlike stateDecision, this is deliberately NOT treated as "stale" by a later re-upload — a
   * RETURNED verdict stays the live decision straight through the whole post-rejection attempt
   * window (see postRejectionAttemptsUsed below), since it's the very thing marking "this document
   * is in that window" and gating whether a fresh manual-review request is allowed. It's cleared
   * back to null only by AnnualAccountManualReviewService.requestManualReview (a genuinely new
   * request) or the moment this document reaches PASSED — never merely by time or a re-upload.
   */
  @Prop({ type: DecisionInfoSchema, default: null })
  manualReviewDecision!: DecisionInfo | null;

  /**
   * Real OCR FAILs since ADMIN last RETURNED a manual-review request for this document (a crashed
   * OCR job is not counted). Incremented only while `manualReviewDecision.status === 'RETURNED'` is
   * the live decision (AnnualAccountOcrResultWriter.computePostRejectionUpdate). Capped at
   * MAX_POST_REJECTION_ATTEMPTS (3): the 3rd FAIL sets uploadBlockedUntil (24 hours); once that passes
   * the ULB can request another review, or re-upload, which starts a fresh 3. Reset to 0 when ADMIN
   * returns a request, approves one, or the document reaches PASSED. Not reset by a plain
   * retry/re-upload the way retryValidationCount is — it counts "attempts since rejection".
   */
  @Prop({ default: 0 })
  postRejectionAttemptsUsed!: number;

  /**
   * Total number of times ADMIN has RETURNED a manual-review request for this document — an
   * audit/stats counter only (getManualReviewHistoryStats), it gates nothing. Reset to 0 once the
   * document reaches PASSED through OCR.
   */
  @Prop({ default: 0 })
  manualReviewRejectionCount!: number;

  /**
   * Set for 24 hours on the 3rd real OCR FAIL after a manual-review rejection (see
   * postRejectionAttemptsUsed) — the ULB cannot upload a new version of, retry, or request another
   * review for this document until this timestamp passes. Cleared once the document reaches PASSED
   * or ADMIN approves a review.
   */
  @Prop({ type: Date, default: null })
  uploadBlockedUntil!: Date | null;

  /**
   * How many times the ULB has thrown away a PASSED upload of this document (removed it, or uploaded
   * over it). At MAX_PASSED_REPLACEMENTS a passed document is locked for good (common/utils/
   * manual-review-cooldown.util.ts). Replacing a document the State or SO returned is always allowed
   * and resets this to 0. Shared by DUR, which reuses this sub-schema.
   */
  @Prop({ default: 0 })
  passedReplacementsUsed!: number;

  /**
   * Uploads of this document that failed in a row (a real FAIL verdict). Counted once per upload, so retries of the
   * same file don't add; a pass resets it to 0. "Request Manual Review" needs MIN_FAILED_UPLOADS_FOR_MANUAL_REVIEW
   * (DUR, which reuses this sub-schema, needs DUR_MIN_FAILED_UPLOADS_FOR_MANUAL_REVIEW;
   * common/utils/manual-review-cooldown.util.ts).
   */
  @Prop({ default: 0 })
  failedUploadsInARow!: number;

  /** The upload that last added to failedUploadsInARow, so a retry of it is not counted twice. */
  @Prop({ type: String, default: null })
  lastFailedUploadId!: string | null;
}

export const DocumentItemSchema = SchemaFactory.createForClass(DocumentItem);

export type AnnualAccountSectionType = 'audited' | 'unaudited';

// ─── Root document ────────────────────────────────────────────────────────────

/**
 * One document per {ulb, design_year, sectionType} — audited AFS (formId 30) and provisional
 * AFS (formId 31) are independent forms with independent lifecycles, not one form with two
 * embedded halves. The 'audited' document is the anchor: it keeps the `_id` that existed before
 * this split (back when both sections lived on one document), so every existing external
 * reference to an "annualAccountId" keeps working unchanged. The 'unaudited' document is a
 * sibling, looked up by {ulb, design_year, sectionType:'unaudited'} — see
 * AnnualAccountsService.resolveSectionDocument.
 */
@Schema({
  collection: 'xvifc_annualaccounts',
  timestamps: true,
  versionKey: false,
})
export class XviFcAnnualAccount {
  @Prop({ type: MongooseSchema.Types.ObjectId, ref: 'Ulb', required: true })
  ulb!: Types.ObjectId;

  @Prop({ type: MongooseSchema.Types.ObjectId, ref: 'State', required: true })
  state!: Types.ObjectId;

  @Prop({ type: MongooseSchema.Types.ObjectId, ref: 'Year', required: true })
  design_year!: Types.ObjectId;

  @Prop({ type: String, enum: ['audited', 'unaudited'], required: true })
  sectionType!: AnnualAccountSectionType;

  /**
   * Null until this section's first document upload — the flat-document equivalent of the old
   * "section sub-object is null" NOT_STARTED state (the 'audited' document always exists, as
   * the {ulb, design_year} anchor, even before any audited document is ever uploaded).
   */
  @Prop({ type: MongooseSchema.Types.ObjectId, default: null })
  yearId: Types.ObjectId | null;

  @Prop({ type: String, default: null })
  year: string | null;

  @Prop({
    type: String,
    enum: Object.values(AnnualAccountFormStatus),
    default: AnnualAccountFormStatus.IN_PROGRESS,
  })
  form_status!: string;

  @Prop({ type: Number, default: FORM_STATUS_ID[AnnualAccountFormStatus.IN_PROGRESS] })
  form_status_id!: number;

  @Prop({ type: [DocumentItemSchema], default: [] })
  documents!: DocumentItem[];

  @Prop({ type: Boolean, default: false })
  selfDeclared!: boolean;

  @Prop({ type: UserInfoSchema, default: null })
  declaredBy: UserInfo | null;

  @Prop({ type: Date, default: null })
  declaredAt: Date | null;

  /**
   * Set once, the moment this section's form_status transitions to IN_PROGRESS (first upload /
   * section init) — the dwell-time anchor for the "please submit to state" ULB reminder cron.
   * Deliberately not `createdAt`: the lazily-created sibling section (e.g. 'unaudited' when the
   * ULB started with 'audited') is created as NOT_STARTED and only flips to IN_PROGRESS later, on
   * its own first upload, so `createdAt` would understate its real dwell time.
   */
  @Prop({ type: Date, default: null })
  inProgressSince: Date | null;

  /**
   * Last time a dwell-time reminder (ULB in-progress nudge or STATE review digest) was sent for
   * this document — gates the next reminder via `lastReminderSentAt ?? (inProgressSince|declaredAt) + intervalDays`.
   * Shared by both reminder jobs since a document is only ever in one status at a time.
   */
  @Prop({ type: Date, default: null })
  lastReminderSentAt: Date | null;

  /** Current/latest STATE decision for this section — null until a state user makes a final call. */
  @Prop({ type: DecisionInfoSchema, default: null })
  stateDecision: DecisionInfo | null;

  /** Current/latest MOHUA decision for this section — null until MOHUA acts on what state handed off. */
  @Prop({ type: DecisionInfoSchema, default: null })
  mohuaDecision: DecisionInfo | null;

  @Prop({ type: PmuDecisionInfoSchema, default: null })
  pmuDecision?: PmuDecisionInfo | null;

  /** Placeholder for a future claim-letter-generation feature — not set by any code path yet. */
  @Prop({ type: Boolean, default: false })
  claimLetterGenerated!: boolean;

  @Prop({ type: MongooseSchema.Types.ObjectId, ref: 'User', required: true })
  createdBy: Types.ObjectId;

  @Prop({ type: MongooseSchema.Types.ObjectId, ref: 'User', required: true })
  modifiedBy: Types.ObjectId;

  // -- xvi-fc dynamic year access: automatic exemption stub, never edited by a ULB --------
  @Prop({ type: Boolean, default: false })
  isExemptionStub?: boolean;

  @Prop({ type: Date })
  exemptionMaterializedAt?: Date;
}

export const XviFcAnnualAccountSchema = SchemaFactory.createForClass(XviFcAnnualAccount);

XviFcAnnualAccountSchema.index({ ulb: 1, design_year: 1, sectionType: 1 }, { unique: true });
XviFcAnnualAccountSchema.index({ state: 1, design_year: 1 });
// PMU worklist and summary.
XviFcAnnualAccountSchema.index({ design_year: 1, sectionType: 1, form_status_id: 1, state: 1 });
