import type { Types } from 'mongoose';
import type { DataCollectionPeriod } from '../constant';
import type { DataCollectionSource } from './data-collection.types';

export type DataCollectionValidationStatus = 'VALID' | 'WARNING';

type ValidationErrorSummaryEntry = {
  lineItemCode: string;
  message: string;
  severity: string;
  expected?: number | null;
  received?: number | null;
};

/**
 * code is the nmamCode, or the computed key (e.g. totIncome) in changedComputed.
 * oldValue is null when the value was not in the record before.
 * newValue is null when the value was removed (an Excel upload that left a stored item blank).
 */
export type ChangedLineItem = {
  code: string;
  oldValue: number | null;
  newValue: number | null;
};

export type DataCollectionAuditBaseData = {
  dataCollectionId?: Types.ObjectId;
  apiClientId?: Types.ObjectId;
  /** Portal user behind an Excel upload; apiClientId is absent then. */
  userId?: Types.ObjectId;
  adminUserId?: Types.ObjectId;
  source?: DataCollectionSource;
  /** Excel upload (DataCollectionUploadLog) this change came from. */
  uploadLogId?: Types.ObjectId;
  /** Period of the uploaded figures (Excel upload). */
  period?: DataCollectionPeriod;
  stateId: Types.ObjectId;
  ulbId: Types.ObjectId;
  yearId: Types.ObjectId;
  templateVersion: string;
  validationStatus?: DataCollectionValidationStatus;
  lineItemCount?: number;
  changedLineItemCodes?: string[];
  changedLineItems?: ChangedLineItem[];
  changedComputed?: ChangedLineItem[];
  errorCount?: number;
  validationSummary?: { errors: ValidationErrorSummaryEntry[] };
  reason?: string;
  ip?: string;
  userAgent?: string;
};

export type LogDataCollectionSubmittedData = DataCollectionAuditBaseData & {
  dataCollectionId: Types.ObjectId;
  validationStatus: DataCollectionValidationStatus;
  lineItemCount: number;
};

export type LogDataCollectionModifiedData = DataCollectionAuditBaseData & {
  dataCollectionId: Types.ObjectId;
  validationStatus: DataCollectionValidationStatus;
  lineItemCount: number;
  changedLineItemCodes: string[];
  changedLineItems: ChangedLineItem[];
  changedComputed: ChangedLineItem[];
};

export type LogDataCollectionNoChangeData = DataCollectionAuditBaseData & {
  dataCollectionId: Types.ObjectId;
  validationStatus: DataCollectionValidationStatus;
  lineItemCount: number;
};

export type LogDataCollectionValidationFailedData = DataCollectionAuditBaseData & {
  lineItemCount: number;
  errorCount: number;
  validationSummary: { errors: ValidationErrorSummaryEntry[] };
};

export type LogDataCollectionDuplicateSubmitData = DataCollectionAuditBaseData & {
  lineItemCount: number;
};

export type LogDataCollectionModifyNotFoundData = DataCollectionAuditBaseData & {
  lineItemCount: number;
};

export type LogDataCollectionModifyConflictData = DataCollectionAuditBaseData & {
  dataCollectionId: Types.ObjectId;
  lineItemCount: number;
};

export type LogDataCollectionReversedData = DataCollectionAuditBaseData & {
  adminUserId: Types.ObjectId;
  dataCollectionId: Types.ObjectId;
  reason: string;
};
