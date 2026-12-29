import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { HydratedDocument, Schema as MongooseSchema, Types } from 'mongoose';
import { FORM_STATUS } from 'src/common/constants/form-status.constants';
import { FileInfo, FileInfoSchema } from 'src/schemas/common/file.schema';
import {
  CLAIM_LETTER_BATCH_NUMBER_VALIDATE,
  CLAIM_LETTER_MAX_LETTERS_LIMIT,
} from 'src/module/xvi-fc/state/claim-letter/constants/claim-letter.constants';
import {
  ClaimLetterEligibilitySourceSnapshot,
  ClaimLetterEligibilitySourceSnapshotSchema,
} from './claim-letter-eligibility-source-snapshot.schema';

export type ClaimLetterInstallment = 1 | 2;
/** 1 to formjson 26 `meta.maxClaimLetters` (ADR 0009). */
export type ClaimLetterBatchNumber = number;
export type ClaimLetterAssemblyStatus = 'BUILDING' | 'READY';

export type ClaimLetterBatchDocument = HydratedDocument<ClaimLetterBatch>;

/**
 * All monetary fields are whole Rupees (no decimals), matching Devolution's own storage
 * convention (and every other xvi-fc form) — no unit conversion at any boundary, stored and
 * returned as-is. See claim-letter-financial.helpers.ts for the exact-integer comparison/sum
 * helpers used on these fields (the claimed amount rule, financial-totals cross-checks). While the
 * claim-amount switch is off (ADR 0006), every claim equals its allocation.
 */
@Schema({ _id: false })
export class ClaimLetterFinancialSummary {
  @Prop({ type: Number, default: 0 })
  totalInstallmentAllocation!: number;

  @Prop({ type: Number, default: 0 })
  totalAlreadyAcknowledged!: number;

  // Sum claimed across this state/year/installment's OTHER batches at UNDER_REVIEW_BY_MOHUA /
  // IN_PROGRESS respectively, self-excluding this batch — persisted (not just computed transiently)
  // so the frontend can live-recompute `remainingIfAcknowledged`-equivalent values as the user edits
  // the batch's ULBs (and claim amounts, while the switch is on), without a server round-trip each time.
  @Prop({ type: Number, default: 0 })
  totalClaimInProgress!: number;

  @Prop({ type: Number, default: 0 })
  totalClaimInDraft!: number;

  // totalInstallmentAllocation − totalAlreadyAcknowledged − totalClaimInProgress − totalClaimInDraft.
  @Prop({ type: Number, default: 0 })
  availableToClaim!: number;

  @Prop({ type: Number, default: 0 })
  selectedAllocation!: number;

  @Prop({ type: Number, default: 0 })
  currentSelectedClaim!: number;

  // = availableToClaim − currentSelectedClaim (i.e. also accounts for other concurrent batches, not
  // just this state's already-acknowledged claims — see claim-letter-assembly.service.ts).
  @Prop({ type: Number, default: 0 })
  remainingIfAcknowledged!: number;
}

export const ClaimLetterFinancialSummarySchema = SchemaFactory.createForClass(ClaimLetterFinancialSummary);

/** The signed letter merged with its supporting documents, cached until any input changes. */
@Schema({ _id: false })
export class ClaimLetterFinalPdf {
  @Prop({ type: FileInfoSchema, required: true })
  file!: FileInfo;

  // SHA-256 over the ordered input labels and upload paths; a new upload changes it.
  @Prop({ type: String, required: true })
  sourceKey!: string;

  @Prop({ type: [String], default: [] })
  included!: string[];

  @Prop({ type: [String], default: [] })
  missing!: string[];

  @Prop({ type: Number, default: null })
  pageCount!: number | null;

  @Prop({ type: Date, required: true })
  builtAt!: Date;
}

export const ClaimLetterFinalPdfSchema = SchemaFactory.createForClass(ClaimLetterFinalPdf);

/** A State form the SO returned with another letter of the same State (ADR 0009). Names are stored as shown. */
@Schema({ _id: false })
export class ClaimLetterStateFormReturn {
  // The letter the SO returned.
  @Prop({ type: MongooseSchema.Types.ObjectId, ref: 'ClaimLetterBatch', required: true })
  claimLetter!: Types.ObjectId;

  // "Claim Letter 2" or "Claim Letter 2-R1".
  @Prop({ type: String, required: true })
  letterName!: string;

  // Its file base name, as MoHUA's screens show letters (e.g. CF_TR_2026-27_1-2).
  @Prop({ type: String, required: true })
  letterRef!: string;

  @Prop({ type: [Number], default: [] })
  formIds!: number[];

  @Prop({ type: [String], default: [] })
  formNames!: string[];

  // Drafts only: the uploaded signed letter was removed.
  @Prop({ type: Boolean, default: false })
  signedFileRemoved!: boolean;

  @Prop({ type: Date, required: true })
  at!: Date;
}

export const ClaimLetterStateFormReturnSchema = SchemaFactory.createForClass(ClaimLetterStateFormReturn);

export type ClaimLetterSoStateFormDecisionStatus = 'APPROVED' | 'RETURNED';

/** The SO's mark on SFC (22) or GTC (35) while the letter is under SO review (TS-1507). Like a ULB's `soDecision`,
 *  it moves nothing: the letter's approve or return acts on it. */
@Schema({ _id: false })
export class ClaimLetterSoStateFormDecision {
  @Prop({ type: Number, required: true })
  formId!: number;

  @Prop({ type: String, enum: ['APPROVED', 'RETURNED'], required: true })
  status!: ClaimLetterSoStateFormDecisionStatus;

  @Prop({ type: MongooseSchema.Types.ObjectId, ref: 'User', required: true })
  decidedBy!: Types.ObjectId;

  @Prop({ type: Date, required: true })
  decidedAt!: Date;
}

export const ClaimLetterSoStateFormDecisionSchema = SchemaFactory.createForClass(ClaimLetterSoStateFormDecision);

/**
 * Parent claim document (brain §14.2) — one immutable version of one logical batch slot per
 * State/year/installment. `assemblyStatus` is an internal build guard, not a workflow status;
 * every normal read/mutation path must ignore a parent until it reaches 'READY' (plan §7.5).
 *
 * PDF generation is parked (plan §1): `generatedClaimFile` stays null in V1, `signedClaimFile` is
 * what the State uploads directly and is the only file required before submit.
 */
@Schema({
  collection: 'xvifc_claim_letter_batches',
  timestamps: true,
  versionKey: false,
})
export class ClaimLetterBatch {
  @Prop({ type: MongooseSchema.Types.ObjectId, ref: 'State', required: true })
  state!: Types.ObjectId;

  @Prop({ type: MongooseSchema.Types.ObjectId, ref: 'Year', required: true })
  year!: Types.ObjectId;

  @Prop({ type: Number, enum: [1, 2], required: true })
  installment!: ClaimLetterInstallment;

  @Prop({
    type: Number,
    min: 1,
    max: CLAIM_LETTER_MAX_LETTERS_LIMIT,
    validate: CLAIM_LETTER_BATCH_NUMBER_VALIDATE,
    required: true,
  })
  batchNumber!: ClaimLetterBatchNumber;

  /** Returned letters (16 or 6) that held this slot before, counted at create: above 0 adds `-R<n>` to the Ref No
   *  and file names. Never changes. */
  @Prop({ type: Number, default: 0, immutable: true })
  resubmissionNumber!: number;

  @Prop({ type: Number, required: true, default: 1 })
  version!: number;

  @Prop({ type: Number, default: FORM_STATUS.IN_PROGRESS })
  currentFormStatus!: number;

  @Prop({ type: String, enum: ['BUILDING', 'READY'], default: 'BUILDING' })
  assemblyStatus!: ClaimLetterAssemblyStatus;

  // Idempotency key for the create-draft/version-regeneration pipeline (plan §7.2/§10) — unique
  // indexed below so a retried create request can never produce two parents.
  @Prop({ type: String, required: true })
  buildRequestId!: string;

  @Prop({ type: String, default: '' })
  templateVersion!: string;

  @Prop({ type: String, required: true })
  fileBaseName!: string;

  @Prop({ type: FileInfoSchema, default: null })
  generatedClaimFile!: FileInfo | null;

  @Prop({ type: FileInfoSchema, default: null })
  signedClaimFile!: FileInfo | null;

  @Prop({ type: Date, default: null })
  generatedAt?: Date | null;

  @Prop({ type: MongooseSchema.Types.ObjectId, ref: 'User', default: null })
  generatedBy?: Types.ObjectId | null;

  @Prop({ type: Date, default: null })
  submittedAt?: Date | null;

  @Prop({ type: MongooseSchema.Types.ObjectId, ref: 'User', default: null })
  submittedBy?: Types.ObjectId | null;

  @Prop({ type: Date, default: null })
  resolvedAt?: Date | null;

  @Prop({ type: MongooseSchema.Types.ObjectId, ref: 'User', default: null })
  resolvedBy?: Types.ObjectId | null;

  @Prop({ type: String, default: null })
  mohuaRemarks?: string | null;

  // Written by every SO ULB mark, in its transaction, only so a concurrent approve or return on this letter conflicts
  // with it (mohua/claim-letters). Not `revision`: a mark must not make the SO's own approve fail as "changed".
  @Prop({ type: Date, default: null })
  soMarksUpdatedAt?: Date | null;

  @Prop({ type: Boolean, default: false })
  dependencyInvalidated!: boolean;

  @Prop({ type: String, default: null })
  dependencyInvalidationReason?: string | null;

  @Prop({ type: [ClaimLetterEligibilitySourceSnapshotSchema], default: [] })
  stateEligibilitySources!: ClaimLetterEligibilitySourceSnapshot[];

  @Prop({ type: Number, default: 0 })
  ulbCount!: number;

  @Prop({ type: String, default: null })
  contentHash!: string | null;

  @Prop({ type: Number, default: null })
  contentHashVersion!: number | null;

  @Prop({ type: ClaimLetterFinancialSummarySchema, default: () => ({}) })
  financialSummary!: ClaimLetterFinancialSummary;

  @Prop({ type: MongooseSchema.Types.ObjectId, ref: 'ClaimLetterBatch', default: null })
  supersedes?: Types.ObjectId | null;

  @Prop({ type: MongooseSchema.Types.ObjectId, ref: 'ClaimLetterBatch', default: null })
  supersededBy?: Types.ObjectId | null;

  // Optimistic-concurrency counter for `PATCH .../draft` (plan §7.5/§10) — incremented on every
  // successful content-changing update.
  @Prop({ type: Number, default: 0 })
  revision!: number;

  // Non-null while an `updateDraft` call is mid-rebuild — claimed atomically alongside the
  // `revision`/`currentFormStatus` check so a second concurrent edit can never interleave its
  // delete/insert with this one's, and cleared back to `null` on both the success and every
  // compensating-failure path. `abandonDraft`/`submit` also require this to be `null` (or expired)
  // before they may act, so neither can land while children are mid-rebuild. Self-expiring lease —
  // see CLAIM_LETTER_EDIT_LOCK_LEASE_MINUTES; no cron/cleanup counterpart, unlike the BUILDING case.
  @Prop({ type: String, default: null })
  editLockToken!: string | null;

  @Prop({ type: Date, default: null })
  editLockAcquiredAt!: Date | null;

  // Not in brain §14.2 — added to support the abandon endpoint (plan §1) without violating
  // immutability: an abandoned draft is preserved forever, never deleted.
  @Prop({ type: Boolean, default: false })
  isAbandoned!: boolean;

  @Prop({ type: Date, default: null })
  abandonedAt?: Date | null;

  // State-entered letter details (keys from formjson `meta.letterDetailKeys`). No default, never
  // written as null: reads use `?? {}`, saves `$set` the whole merged object.
  @Prop({ type: MongooseSchema.Types.Mixed })
  letterDetails?: Record<string, unknown>;

  @Prop({ type: Date, default: null })
  letterDetailsUpdatedAt?: Date | null;

  @Prop({ type: MongooseSchema.Types.ObjectId, ref: 'User', default: null })
  letterDetailsUpdatedBy?: Types.ObjectId | null;

  // The final claim letter (signed letter + enclosures), cached until an upload changes; the
  // submitted batch keeps it.
  @Prop({ type: ClaimLetterFinalPdfSchema, default: null })
  finalClaimPdf?: ClaimLetterFinalPdf | null;

  @Prop({ type: MongooseSchema.Types.ObjectId, ref: 'User', default: null })
  abandonedBy?: Types.ObjectId | null;

  // Set on a letter under SO review that was returned because another letter's State form was returned.
  @Prop({ type: ClaimLetterStateFormReturnSchema, default: null })
  returnedWith?: ClaimLetterStateFormReturn | null;

  // Set on a draft when another letter's State form was returned; cleared by its next signed upload.
  @Prop({ type: ClaimLetterStateFormReturnSchema, default: null })
  stateFormReturnNotice?: ClaimLetterStateFormReturn | null;

  // The SO's Approve / Return marks on SFC and GTC while under SO review; at most one per form.
  @Prop({ type: [ClaimLetterSoStateFormDecisionSchema], default: [] })
  soStateFormDecisions?: ClaimLetterSoStateFormDecision[];

  @Prop({ type: MongooseSchema.Types.ObjectId, ref: 'User', required: true })
  createdBy!: Types.ObjectId;

  @Prop({ type: MongooseSchema.Types.ObjectId, ref: 'User', required: true })
  updatedBy!: Types.ObjectId;

  createdAt?: Date;
  updatedAt?: Date;
}

export const ClaimLetterBatchSchema = SchemaFactory.createForClass(ClaimLetterBatch);

// One row per version per logical slot — DB-enforced (plan §1), not just service-checked.
// Abandoned drafts are excluded so their batchNumber becomes reusable (confirmed with the user).
ClaimLetterBatchSchema.index(
  { state: 1, year: 1, installment: 1, batchNumber: 1, version: 1 },
  { unique: true, partialFilterExpression: { isAbandoned: false } },
);

// Two submitted letters never share a Ref No: a slot reused after a return gets the next resubmissionNumber.
ClaimLetterBatchSchema.index(
  { state: 1, year: 1, installment: 1, batchNumber: 1, resubmissionNumber: 1, version: 1 },
  { unique: true, partialFilterExpression: { submittedAt: { $type: 'date' } } },
);

// A retried create request can never produce two parents.
ClaimLetterBatchSchema.index({ buildRequestId: 1 }, { unique: true });

// List/history and eligibility-summary queries.
ClaimLetterBatchSchema.index({ state: 1, year: 1, installment: 1, currentFormStatus: 1 });
