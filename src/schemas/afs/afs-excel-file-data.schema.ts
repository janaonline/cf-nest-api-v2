import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { HydratedDocument, Schema as MongooseSchema, Types } from 'mongoose';

export type AfsExcelFileDataDocument = HydratedDocument<AfsExcelFileData>;

export const AFS_XL_FILE_DATA_COLLECTION = 'afs_xl_file_data';

/**
 * Parsed Excel rows of one digitized file, kept out of `afs_xl_files` so those documents stay small.
 * One document per `{afsExcelFileId, source}`; `source` is the slot on the parent (`ulbFile` or `afsFile`).
 */
@Schema({ collection: AFS_XL_FILE_DATA_COLLECTION, timestamps: true })
export class AfsExcelFileData {
  /** `_id` of the parent `afs_xl_files` document */
  @Prop({ type: Types.ObjectId, ref: 'AfsExcelFile', required: true })
  afsExcelFileId: Types.ObjectId;

  @Prop({ type: String, enum: ['ulbFile', 'afsFile'], required: true })
  source: 'ulbFile' | 'afsFile';

  // Copied from the parent so rows can be found without a lookup
  @Prop({ type: Types.ObjectId })
  ulb: Types.ObjectId;

  @Prop({ type: Types.ObjectId })
  year: Types.ObjectId;

  @Prop({ type: String })
  auditType: string;

  @Prop({ type: String })
  docType: string;

  /** FastAPI job / request id the rows came from */
  @Prop({ type: String })
  requestId?: string;

  // content is dynamic, so use Mixed
  @Prop({ type: [MongooseSchema.Types.Mixed], default: [] })
  data: any[];
}

export const AfsExcelFileDataSchema = SchemaFactory.createForClass(AfsExcelFileData);

AfsExcelFileDataSchema.index({ afsExcelFileId: 1, source: 1 }, { unique: true });
AfsExcelFileDataSchema.index({ ulb: 1, year: 1, auditType: 1, docType: 1, source: 1 });
