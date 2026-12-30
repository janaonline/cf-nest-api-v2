import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { HydratedDocument, Schema as MongooseSchema, Types } from 'mongoose';
import { FORM_STATUS } from 'src/common/constants/form-status.constants';

export const SFC_STATUS_FORM_TYPE = 'SFC_STATUS';
export const SFC_FORM_ID = 22;

export type XviFcSfcStatusDocument = HydratedDocument<XviFcSfcStatus>;

@Schema({
  collection: 'xvifc_sfc',
  timestamps: true,
  versionKey: false,
})
export class XviFcSfcStatus {
  @Prop({ type: MongooseSchema.Types.ObjectId, ref: 'State', required: true })
  state!: Types.ObjectId;

  @Prop({ type: MongooseSchema.Types.ObjectId, ref: 'Year', required: true })
  year!: Types.ObjectId;

  @Prop({ type: String, default: SFC_STATUS_FORM_TYPE, immutable: true })
  formType!: string;

  @Prop({ type: MongooseSchema.Types.Mixed, default: {} })
  data!: Record<string, unknown>;

  @Prop({ type: Number, default: FORM_STATUS.NOT_STARTED })
  currentFormStatus!: number;

  /** The latest return's reason, from whoever returned it last (PMU, the SO or MoHUA). */
  @Prop({ type: String, default: null })
  rejectionRemarks?: string | null;

  /** Set when PMU returned the whole form with "Mark ineligible" ticked (TS-1490). Every PMU status write resets it
   *  (StateFormPmuReviewHelper.transitionForm); ULBs see the remark only while the form is still at 14. */
  @Prop({ type: Boolean, default: false })
  markedIneligible?: boolean;

  @Prop({ type: MongooseSchema.Types.ObjectId, ref: 'User' })
  submittedBy?: Types.ObjectId;

  @Prop({ type: Date })
  submittedAt?: Date;

  @Prop({ type: MongooseSchema.Types.ObjectId, ref: 'User', required: true })
  createdBy!: Types.ObjectId;

  @Prop({ type: MongooseSchema.Types.ObjectId, ref: 'User', required: true })
  updatedBy!: Types.ObjectId;

  @Prop({ type: MongooseSchema.Types.ObjectId, ref: 'User', default: null })
  stateUpdatedBy?: Types.ObjectId | null;

  @Prop({ type: Date, default: null })
  stateUpdatedAt?: Date | null;

  @Prop({ type: Boolean, default: true })
  isActive!: boolean;

  @Prop({ type: Boolean, default: false })
  isDeleted?: boolean;

  // Injected by Mongoose timestamps: true — declared here for TypeScript visibility only.
  createdAt?: Date;
  updatedAt?: Date;
}

export const XviFcSfcStatusSchema = SchemaFactory.createForClass(XviFcSfcStatus);

XviFcSfcStatusSchema.index({ state: 1, year: 1, formType: 1 }, { unique: true });
