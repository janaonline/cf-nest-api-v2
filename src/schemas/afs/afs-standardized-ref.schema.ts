// afs-standardized-ref.schema.ts
import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { HydratedDocument, Types } from 'mongoose';
import { AuditType } from './enums';

export type AfsStandardizedRefDocument = HydratedDocument<AfsStandardizedRef>;

/**
 * Written by FastAPI's standardization worker (not by Nest): one entry per ULB, year and audit type that points at the
 * standardized data kept in FastAPI's database and at its Excel. Field names stay snake_case, as FastAPI writes them.
 * The collection name must match FastAPI's `AFS_STANDARDIZED_REF_COLLECTION_NAME` (default `afs_standardized_refs`).
 */
@Schema({ collection: 'afs_standardized_refs' })
export class AfsStandardizedRef {
  @Prop({ type: Types.ObjectId, ref: 'Ulb', required: true })
  ulb: Types.ObjectId;

  @Prop({ type: Types.ObjectId, ref: 'Year', required: true })
  year: Types.ObjectId;

  @Prop({ type: String, enum: Object.values(AuditType), required: true })
  audit_type: string;

  /** _id of the standardized data in FastAPI's database (`afs_standardized_data`) */
  @Prop({ type: Types.ObjectId, required: true })
  standardized_data_id: Types.ObjectId;

  /** Annual account the ULB-year was standardized from; null when the ULB had none */
  @Prop({ type: Types.ObjectId, ref: 'AnnualAccountData', default: null })
  annual_accounts_id?: Types.ObjectId | null;

  /** Key of the standardized Excel, and the bucket it was written to (absent on refs written before the bucket was recorded) */
  @Prop({ type: String })
  excel_key?: string;

  @Prop({ type: String, default: null })
  excel_bucket?: string | null;

  /** The standardization job that wrote it, and the digitization job each statement was built from */
  @Prop({ type: String })
  standardization_job_id?: string;

  @Prop({ type: Object, default: {} })
  source_job_ids?: Record<string, string>;

  @Prop({ type: Date })
  created_at?: Date;

  @Prop({ type: Date })
  updated_at?: Date;
}

export const AfsStandardizedRefSchema = SchemaFactory.createForClass(AfsStandardizedRef);
AfsStandardizedRefSchema.index({ ulb: 1, year: 1, audit_type: 1 }, { unique: true });
