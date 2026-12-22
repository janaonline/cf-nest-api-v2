import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { HydratedDocument, Schema as MongooseSchema, Types } from 'mongoose';
import { Queue, QueueSchema } from '../queue.schema';
import type { AnnualAccountSectionType } from './annual-account.schema';

export type XviFcAnnualAccountDigitizedDocument = HydratedDocument<XviFcAnnualAccountDigitized>;

/** Scores FastAPI reports for a digitization job. Each is absent when that step did not run. */
@Schema({ _id: false, versionKey: false })
export class XviFcDigitizedScores {
  /** OCR confidence, 0-100; absent when the OCR engine gives none */
  @Prop({ type: Number })
  ocrConfidenceScore?: number;

  /** Gemini cross-check accuracy vs the source PDF, 0-100 */
  @Prop({ type: Number })
  accuracyScore?: number;

  /** PASS / FAIL / NOT_APPLICABLE / SKIPPED */
  @Prop({ type: String })
  arithmeticAssessment?: string;

  /** PASS / PARTIAL / FAIL / UNVERIFIED */
  @Prop({ type: String })
  overallAssessment?: string;
}

const XviFcDigitizedScoresSchema = SchemaFactory.createForClass(XviFcDigitizedScores);

/**
 * Digitization result of one 16th FC annual-accounts document: one record per
 * `{ulb, design_year, sectionType, docId}`, i.e. per entry of `xvifc_annualaccounts.documents[]`.
 *
 * The source (`xvifc_annualaccounts`) is only ever read; everything the digitization writes lives here. Only a
 * summary and pointers are kept: the full extraction stays in FastAPI (fetched by `requestId`) and the Excel in S3.
 */
@Schema({ collection: 'xvifc_annualaccounts_digitized', timestamps: true, versionKey: false })
export class XviFcAnnualAccountDigitized {
  @Prop({ type: MongooseSchema.Types.ObjectId, ref: 'XviFcAnnualAccount' })
  annualAccountId?: Types.ObjectId;

  @Prop({ type: MongooseSchema.Types.ObjectId, ref: 'Ulb', required: true })
  ulb!: Types.ObjectId;

  @Prop({ type: MongooseSchema.Types.ObjectId, ref: 'State' })
  state?: Types.ObjectId;

  @Prop({ type: MongooseSchema.Types.ObjectId, ref: 'Year', required: true })
  design_year!: Types.ObjectId;

  @Prop({ type: String, enum: ['audited', 'unaudited'], required: true })
  sectionType!: AnnualAccountSectionType;

  /** `documents[].docId` of the source record, e.g. `balance-sheet` */
  @Prop({ type: String, required: true })
  docId!: string;

  /** The upload that was digitized (`documents[].currentUpload.uploadId`) */
  @Prop({ type: String })
  uploadId?: string;

  /** S3 key of the digitized PDF. A different key on the source means the file was replaced: this result is stale. */
  @Prop({ type: String })
  pdfUrl?: string;

  /** `queued` (also while processing, see `queue.status`), `digitized` or `failed` */
  @Prop({ type: String, enum: ['queued', 'digitized', 'failed'], required: true })
  digitizationStatus!: 'queued' | 'digitized' | 'failed';

  /** Failure reason, or a non-fatal warning (e.g. Excel not linked) */
  @Prop({ type: String })
  digitizationMsg?: string;

  /** FastAPI job id; the full result is fetched from FastAPI by it */
  @Prop({ type: String })
  requestId?: string;

  @Prop({ type: String })
  version?: string;

  /** Enqueue run this file was queued in; also sent to FastAPI as `batch_id` */
  @Prop({ type: String })
  batchId?: string;

  @Prop({ type: String })
  ocrEngine?: string;

  @Prop({ type: Number })
  noOfPages?: number;

  @Prop({ type: Number })
  totalProcessingTimeMs?: number;

  /** Key of the digitized Excel in the CityFinance bucket */
  @Prop({ type: String })
  excelUrl?: string;

  @Prop({ type: XviFcDigitizedScoresSchema, default: undefined })
  scores?: XviFcDigitizedScores;

  /** When the job finished (digitized or failed) */
  @Prop({ type: Date })
  digitizedAt?: Date;

  @Prop({ type: QueueSchema })
  queue?: Queue;
}

export const XviFcAnnualAccountDigitizedSchema = SchemaFactory.createForClass(XviFcAnnualAccountDigitized);

XviFcAnnualAccountDigitizedSchema.index({ ulb: 1, design_year: 1, sectionType: 1, docId: 1 }, { unique: true });
XviFcAnnualAccountDigitizedSchema.index({ design_year: 1, docId: 1, digitizationStatus: 1 });
XviFcAnnualAccountDigitizedSchema.index({ requestId: 1 }, { sparse: true });
