import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { HydratedDocument, Types } from 'mongoose';
import { DATA_COLLECTION_PERIOD_VALUES, DATA_COLLECTION_SOURCE_VALUES, type DataCollectionPeriod } from '../constant';
import type { ComputedValues, DataCollectionSource } from '../types/data-collection.types';

export const CODE = 'nmamCode';

// Keys are open strings — validated against DB legends in the service layer.
export type LineItemKey = string;
export type LineItemsMap = Record<string, number>;

// optimisticConcurrency: every save checks and bumps __v, so a lost race throws VersionError
@Schema({ timestamps: true, optimisticConcurrency: true })
export class DataCollection {
  createdAt!: Date;
  updatedAt!: Date;

  // Set when an integration API client submitted the record; absent for portal (Excel) uploads
  @Prop({ type: Types.ObjectId, ref: 'ApiClient', index: true })
  apiClientId?: Types.ObjectId;

  // Portal user who first submitted the record (Excel upload); absent for API submissions
  @Prop({ type: Types.ObjectId, ref: 'User' })
  submittedBy?: Types.ObjectId;

  // Portal user behind the latest Excel write; per-write history lives in the audit log
  @Prop({ type: Types.ObjectId, ref: 'User' })
  lastModifiedBy?: Types.ObjectId;

  // Channel of the latest write; absent on records written before uploads existed (= API)
  @Prop({ type: String, enum: DATA_COLLECTION_SOURCE_VALUES })
  source?: DataCollectionSource;

  // Period the stored (year-to-date) figures cover; set by Excel uploads, absent for API writes
  @Prop({ type: String, enum: DATA_COLLECTION_PERIOD_VALUES })
  period?: DataCollectionPeriod;

  @Prop({ type: Types.ObjectId, ref: 'Ulb', required: true })
  ulbId!: Types.ObjectId;

  @Prop({ type: Types.ObjectId, ref: 'State', required: true })
  stateId!: Types.ObjectId;

  @Prop({ type: Types.ObjectId, ref: 'Year', required: true })
  yearId!: Types.ObjectId;

  @Prop({ type: String, required: true, trim: true })
  yearCode!: string;

  @Prop({ type: String, required: true })
  templateVersion!: string;

  @Prop({ type: String, enum: ['VALID', 'WARNING'], default: 'VALID' })
  validationStatus!: 'VALID' | 'WARNING';

  // 0 is valid (explicit zero). Missing key = not submitted. null is rejected at service layer.
  @Prop({ type: Map, of: Number, required: true })
  lineItems!: Map<string, number>;

  @Prop({ type: Boolean, required: true, default: true, index: true })
  isActive!: boolean;

  @Prop({ type: String, enum: ['ACTIVE', 'REVERSED'], required: true, default: 'ACTIVE', index: true })
  status!: 'ACTIVE' | 'REVERSED';

  @Prop({ type: Date })
  reversedAt?: Date;

  @Prop({ type: Types.ObjectId, ref: 'User' })
  reversedBy?: Types.ObjectId;

  @Prop({ type: String, trim: true })
  reversalReason?: string;

  @Prop({
    type: {
      totIncome: { type: Number, required: true },
      totExpenditure: { type: Number, required: true },
      totRevenue: { type: Number, required: true },
      totOwnRevenue: { type: Number, required: true },
    },
    required: true,
    _id: false,
  })
  computed!: ComputedValues;
}

export type DataCollectionDocument = HydratedDocument<DataCollection>;
export const DataCollectionSchema = SchemaFactory.createForClass(DataCollection);

DataCollectionSchema.index({ ulbId: 1, yearId: 1 }, { unique: true, partialFilterExpression: { isActive: true } });
DataCollectionSchema.index({ stateId: 1, yearId: 1 });
DataCollectionSchema.index({ yearCode: 1 });
DataCollectionSchema.index({ templateVersion: 1 });
DataCollectionSchema.index({ updatedAt: -1 });
