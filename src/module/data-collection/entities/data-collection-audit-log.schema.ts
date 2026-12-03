import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { HydratedDocument, Types } from 'mongoose';
import {
  DATA_COLLECTION_AUDIT_ACTION_VALUES,
  DATA_COLLECTION_FAILURE_REASON_VALUES,
  DATA_COLLECTION_PERIOD_VALUES,
  DATA_COLLECTION_SOURCE_VALUES,
  type DataCollectionAuditAction,
  type DataCollectionFailureReason,
  type DataCollectionPeriod,
} from '../constant';
import type { DataCollectionSource } from '../types/data-collection.types';
import type { ChangedLineItem } from '../types/data-collection-audit-log.types';

// implements keeps this sub-schema in step with the ChangedLineItem type
@Schema({ _id: false })
export class ChangedLineItemEntry implements ChangedLineItem {
  @Prop({ type: String, required: true })
  code!: string;

  // null when the value was not in the record before
  @Prop({ type: Number })
  oldValue!: number | null;

  // null when the value was removed (Excel upload left a stored item blank); a missing value is still rejected
  @Prop({
    type: Number,
    required: function (this: ChangedLineItemEntry) {
      return this.newValue !== null;
    },
  })
  newValue!: number | null;
}

const ChangedLineItemSchema = SchemaFactory.createForClass(ChangedLineItemEntry);

@Schema({ timestamps: true })
export class DataCollectionAuditLog {
  createdAt!: Date;
  updatedAt!: Date;

  @Prop({ type: Types.ObjectId, ref: 'DataCollection' })
  dataCollectionId?: Types.ObjectId;

  @Prop({ type: String, required: true, enum: DATA_COLLECTION_AUDIT_ACTION_VALUES })
  action!: DataCollectionAuditAction;

  @Prop({ type: Boolean, required: true })
  success!: boolean;

  @Prop({ type: String, enum: DATA_COLLECTION_FAILURE_REASON_VALUES })
  failureReason?: DataCollectionFailureReason;

  @Prop({ type: Types.ObjectId, ref: 'ApiClient' })
  apiClientId?: Types.ObjectId;

  // Portal user behind an Excel upload; apiClientId is absent then
  @Prop({ type: Types.ObjectId, ref: 'User' })
  userId?: Types.ObjectId;

  @Prop({ type: Types.ObjectId, ref: 'User' })
  adminUserId?: Types.ObjectId;

  // Absent on entries written before uploads existed (= API)
  @Prop({ type: String, enum: DATA_COLLECTION_SOURCE_VALUES })
  source?: DataCollectionSource;

  // Excel upload (DataCollectionUploadLog) this entry came from; holds the S3 copy of the file
  @Prop({ type: Types.ObjectId, ref: 'DataCollectionUploadLog' })
  uploadLogId?: Types.ObjectId;

  // Period of the uploaded figures (Excel upload); the previous entry shows the period it replaced
  @Prop({ type: String, enum: DATA_COLLECTION_PERIOD_VALUES })
  period?: DataCollectionPeriod;

  @Prop({ type: String, trim: true })
  reason?: string;

  @Prop({ type: Types.ObjectId, ref: 'State', required: true })
  stateId!: Types.ObjectId;

  @Prop({ type: Types.ObjectId, ref: 'Ulb', required: true })
  ulbId!: Types.ObjectId;

  @Prop({ type: Types.ObjectId, ref: 'Year', required: true })
  yearId!: Types.ObjectId;

  @Prop({ type: String, required: true })
  templateVersion!: string;

  @Prop({ type: String, enum: ['VALID', 'WARNING'] })
  validationStatus?: 'VALID' | 'WARNING';

  // Number of codes in the request payload, not in the saved record
  @Prop({ type: Number })
  lineItemCount?: number;

  // The three change arrays default to undefined so only MODIFIED rows carry them
  @Prop({ type: [String], default: undefined })
  changedLineItemCodes?: string[];

  @Prop({ type: [ChangedLineItemSchema], default: undefined })
  changedLineItems?: ChangedLineItem[];

  // Computed totals that moved; code is the computed key, e.g. totIncome
  @Prop({ type: [ChangedLineItemSchema], default: undefined })
  changedComputed?: ChangedLineItem[];

  // Set by a one-off DB query on MODIFIED rows written before changedLineItems existed
  @Prop({ type: Boolean })
  valuesNotCaptured?: boolean;

  @Prop({ type: Number })
  errorCount?: number;

  @Prop({ type: Object })
  validationSummary?: Record<string, unknown>;

  @Prop({ type: String })
  ip?: string;

  @Prop({ type: String })
  userAgent?: string;
}

export type DataCollectionAuditLogDocument = HydratedDocument<DataCollectionAuditLog>;
export const DataCollectionAuditLogSchema = SchemaFactory.createForClass(DataCollectionAuditLog);

DataCollectionAuditLogSchema.index({ dataCollectionId: 1, createdAt: -1 });
DataCollectionAuditLogSchema.index({ apiClientId: 1, createdAt: -1 });
DataCollectionAuditLogSchema.index({ stateId: 1, yearId: 1, createdAt: -1 });
DataCollectionAuditLogSchema.index({ ulbId: 1, yearId: 1, createdAt: -1 });
DataCollectionAuditLogSchema.index({ action: 1, createdAt: -1 });
DataCollectionAuditLogSchema.index({ success: 1, createdAt: -1 });
DataCollectionAuditLogSchema.index({ adminUserId: 1, createdAt: -1 });
DataCollectionAuditLogSchema.index({ userId: 1, createdAt: -1 });
