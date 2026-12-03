import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { HydratedDocument, Types } from 'mongoose';
import {
  DATA_COLLECTION_PERIOD_VALUES,
  DATA_COLLECTION_UPLOAD_STATUS_VALUES,
  type DataCollectionPeriod,
  type DataCollectionUploadStatus,
} from '../constant';

/** Outcome of one data row of an upload (only written once the file passed validation). */
@Schema({ _id: false })
export class DataCollectionUploadRow {
  @Prop({ type: Number, required: true })
  rowNumber!: number;

  @Prop({ type: String, required: true })
  ulbCode!: string;

  @Prop({ type: String, required: true })
  yearCode!: string;

  @Prop({ type: String, required: true, enum: ['SUBMITTED', 'MODIFIED', 'NO_CHANGE', 'FAILED'] })
  outcome!: 'SUBMITTED' | 'MODIFIED' | 'NO_CHANGE' | 'FAILED';

  @Prop({ type: String })
  message?: string;
}

const DataCollectionUploadRowSchema = SchemaFactory.createForClass(DataCollectionUploadRow);

/**
 * One entry per Excel file uploaded through the portal, written before the file is parsed so every
 * upload — including ones that fail validation or crash — leaves a record and an S3 copy of the file.
 * Per ULB + year changes are audited separately in DataCollectionAuditLog (linked by uploadLogId).
 */
@Schema({ timestamps: true, collection: 'datacollectionuploadlogs' })
export class DataCollectionUploadLog {
  createdAt!: Date;
  updatedAt!: Date;

  @Prop({ type: Types.ObjectId, ref: 'User', required: true })
  userId!: Types.ObjectId;

  @Prop({ type: String, required: true, enum: ['STATE', 'ULB'] })
  actorType!: 'STATE' | 'ULB';

  @Prop({ type: Types.ObjectId, ref: 'State' })
  stateId?: Types.ObjectId;

  // Set for ULB users (their own ULB); a STATE user's file can carry many ULBs
  @Prop({ type: Types.ObjectId, ref: 'Ulb' })
  ulbId?: Types.ObjectId;

  @Prop({ type: String, required: true, trim: true })
  fileName!: string;

  @Prop({ type: Number, required: true })
  fileSize!: number;

  // Original upload in S3; absent only when storing it failed (status FAILED)
  @Prop({ type: String })
  fileS3Key?: string;

  @Prop({ type: String })
  errorReportS3Key?: string;

  @Prop({ type: String, required: true, enum: DATA_COLLECTION_UPLOAD_STATUS_VALUES })
  status!: DataCollectionUploadStatus;

  // Period the user picked for this file; applies to every row
  @Prop({ type: String, required: true, enum: DATA_COLLECTION_PERIOD_VALUES })
  period!: DataCollectionPeriod;

  @Prop({ type: String })
  templateVersion?: string;

  @Prop({ type: Number })
  rowsRead?: number;

  @Prop({ type: Number })
  errorCount?: number;

  @Prop({ type: [DataCollectionUploadRowSchema], default: undefined })
  rows?: DataCollectionUploadRow[];

  // Why a FAILED upload stopped (S3 unavailable, unexpected error); never shown to users verbatim
  @Prop({ type: String })
  failureReason?: string;

  @Prop({ type: String })
  ip?: string;

  @Prop({ type: String })
  userAgent?: string;
}

export type DataCollectionUploadLogDocument = HydratedDocument<DataCollectionUploadLog>;
export const DataCollectionUploadLogSchema = SchemaFactory.createForClass(DataCollectionUploadLog);

DataCollectionUploadLogSchema.index({ userId: 1, createdAt: -1 });
DataCollectionUploadLogSchema.index({ stateId: 1, createdAt: -1 });
DataCollectionUploadLogSchema.index({ status: 1, createdAt: -1 });
