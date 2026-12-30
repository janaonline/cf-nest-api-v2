import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { HydratedDocument, Schema as MongooseSchema, Types } from 'mongoose';
import { FORM_STATUS } from 'src/common/constants/form-status.constants';
import type { DecisionRecord } from 'src/module/xvi-fc/common/utils/xvi-fc-decision.util';

export const SLB_FORM_TYPE = 'SLB';
export const SLB_FORM_ID = 32;

export interface SlbAdminDecision extends DecisionRecord {
  action: string;
  fromStatus: number;
  toStatus: number;
  requestedBy: string | null;
  /** Set when the return came from a bulk request; matches the log rows' `batchId`. */
  batchId?: string;
}

export type SlbFormDocument = HydratedDocument<SlbForm>;

@Schema({
  collection: 'xvifc_slb_forms',
  timestamps: true,
  versionKey: false,
})
export class SlbForm {
  @Prop({ type: MongooseSchema.Types.ObjectId, ref: 'Ulb', required: true })
  ulb!: Types.ObjectId;

  @Prop({ type: MongooseSchema.Types.ObjectId, ref: 'State', required: true })
  state!: Types.ObjectId;

  @Prop({ type: MongooseSchema.Types.ObjectId, ref: 'Year', required: true })
  year!: Types.ObjectId;

  @Prop({ type: String, default: SLB_FORM_TYPE, immutable: true })
  formType!: string;

  @Prop({ type: MongooseSchema.Types.Mixed, default: {} })
  data!: Record<string, unknown>;

  @Prop({ type: Number, default: FORM_STATUS.NOT_STARTED })
  currentFormStatus!: number;

  @Prop({ type: MongooseSchema.Types.ObjectId, ref: 'User' })
  submittedBy?: Types.ObjectId;

  @Prop({ type: Date })
  submittedAt?: Date;

  @Prop({ type: MongooseSchema.Types.ObjectId, ref: 'User', required: true })
  createdBy!: Types.ObjectId;

  @Prop({ type: MongooseSchema.Types.ObjectId, ref: 'User', required: true })
  updatedBy!: Types.ObjectId;

  @Prop({ type: Boolean, default: true })
  isActive!: boolean;

  @Prop({ type: Boolean, default: false })
  isDeleted?: boolean;

  /** The latest Portal Admin action (e.g. a return). Kept after a resubmit; shown to the ULB only while status is 4. */
  @Prop({ type: Object, default: null })
  adminDecision?: SlbAdminDecision | null;

  // -- xvi-fc dynamic year access: automatic exemption stub, never edited by a ULB --------
  @Prop({ type: Boolean, default: false })
  isExemptionStub?: boolean;

  @Prop({ type: Date })
  exemptionMaterializedAt?: Date;

  // Injected by Mongoose timestamps: true — declared here for TypeScript visibility only.
  createdAt?: Date;
  updatedAt?: Date;
}

export const SlbFormSchema = SchemaFactory.createForClass(SlbForm);

SlbFormSchema.index({ ulb: 1, year: 1, formType: 1 }, { unique: true });
SlbFormSchema.index({ year: 1, ulb: 1 });
SlbFormSchema.index({ state: 1, year: 1 });
// The ULB-wise list pages documents by status, newest update first (SlbSubmissionsListService.pageFromForms).
// `_id` is the sort's tie-break; without it in the index MongoDB sorts every matching document in memory.
SlbFormSchema.index({ year: 1, currentFormStatus: 1, updatedAt: -1, _id: -1 });
