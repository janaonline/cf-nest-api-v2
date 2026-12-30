import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { HydratedDocument, Schema as MongooseSchema, Types } from 'mongoose';
import { UserInfo, UserInfoSchema } from 'src/schemas/xvi-fc/annual-account.schema';

export type SlbFormLogDocument = HydratedDocument<SlbFormLog>;

export type SlbFormLogAction = 'SUBMITTED' | 'RETURNED' | 'APPROVED';
export type SlbFormLogActorStage = 'ULB' | 'ADMIN' | 'MOHUA';

/**
 * Append-only SLB audit trail: one row per status change (ULB submit, Portal Admin action, the SO's claim-letter
 * move). Labels are stored as shown at write time. Read by the Portal Admin only.
 */
@Schema({ collection: 'xvifc_slb_form_logs', timestamps: true, versionKey: false })
export class SlbFormLog {
  @Prop({ type: MongooseSchema.Types.ObjectId, ref: 'SlbForm', required: true })
  slbFormId!: Types.ObjectId;

  @Prop({ type: MongooseSchema.Types.ObjectId, ref: 'Ulb', required: true })
  ulb!: Types.ObjectId;

  @Prop({ type: MongooseSchema.Types.ObjectId, ref: 'Year', required: true })
  designYear!: Types.ObjectId;

  @Prop({ type: String, enum: ['SUBMITTED', 'RETURNED', 'APPROVED'], required: true })
  action!: SlbFormLogAction;

  @Prop({ type: String, enum: ['ULB', 'ADMIN', 'MOHUA'], required: true })
  actorStage!: SlbFormLogActorStage;

  @Prop({ type: Number, default: null })
  fromStatus!: number | null;

  @Prop({ type: String, default: null })
  fromStatusLabel!: string | null;

  @Prop({ type: Number, required: true })
  toStatus!: number;

  @Prop({ type: String, required: true })
  toStatusLabel!: string;

  @Prop({ type: UserInfoSchema, required: true })
  userInfo!: UserInfo;

  /** The remark (admin return) or the SO's note. */
  @Prop({ type: String })
  note?: string;

  /** Who asked the Portal Admin for the action (offline request). Admin actions only. */
  @Prop({ type: String })
  requestedBy?: string;

  @Prop({ type: String })
  adminActionType?: string;

  /** The formjson id and action entry used, so an old row keeps its meaning after a config change. */
  @Prop({ type: Object })
  configSnapshot?: Record<string, unknown>;

  /**
   * The form's values, because each save overwrites the form's own `data`: what was submitted (SUBMITTED) or what
   * stood when the admin returned it (RETURNED; the only copy for SLBs submitted before this log). Not sent to any UI.
   */
  @Prop({ type: Object })
  data?: Record<string, unknown> | null;

  /** Correlates every row written by one bulk request. Omitted outside bulk actions. */
  @Prop({ type: String })
  batchId?: string;

  createdAt?: Date;
}

export const SlbFormLogSchema = SchemaFactory.createForClass(SlbFormLog);

SlbFormLogSchema.index({ slbFormId: 1, createdAt: -1 });
SlbFormLogSchema.index({ ulb: 1, designYear: 1, createdAt: -1 });
SlbFormLogSchema.index({ batchId: 1 }, { sparse: true });
