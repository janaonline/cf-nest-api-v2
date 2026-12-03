/** Data Collection Scopes */
export const DATA_COLLECTION_SCOPES = {
  TEMPLATE_READ: 'data_collection:template:read',
  ULBS_READ: 'data_collection:ulbs:read',
  YEARS_READ: 'data_collection:years:read',
  FINANCIAL_DATA_READ: 'data_collection:financial_data:read',
  FINANCIAL_DATA_SUBMIT: 'data_collection:financial_data:submit',
  FINANCIAL_DATA_MODIFY: 'data_collection:financial_data:modify',
} as const;

/** Audit event action identifiers for data collection submit/modify operations. */
export const DATA_COLLECTION_AUDIT_ACTION = {
  SUBMITTED: 'DATA_COLLECTION_SUBMITTED',
  MODIFIED: 'DATA_COLLECTION_MODIFIED',
  NO_CHANGE: 'DATA_COLLECTION_NO_CHANGE',
  MODIFY_CONFLICT: 'DATA_COLLECTION_MODIFY_CONFLICT',
  VALIDATION_FAILED: 'DATA_COLLECTION_VALIDATION_FAILED',
  SUBMIT_DUPLICATE: 'DATA_COLLECTION_SUBMIT_DUPLICATE',
  NOT_FOUND_FOR_MODIFY: 'DATA_COLLECTION_NOT_FOUND_FOR_MODIFY',
  REVERSED: 'DATA_COLLECTION_REVERSED',
} as const;

export type DataCollectionAuditAction =
  (typeof DATA_COLLECTION_AUDIT_ACTION)[keyof typeof DATA_COLLECTION_AUDIT_ACTION];

export const DATA_COLLECTION_AUDIT_ACTION_VALUES = Object.values(DATA_COLLECTION_AUDIT_ACTION);

/** Machine-readable failure reasons stored in audit logs for non-success events. */
export const DATA_COLLECTION_FAILURE_REASON = {
  VALIDATION_FAILED: 'VALIDATION_FAILED',
  DUPLICATE_SUBMISSION: 'DUPLICATE_SUBMISSION',
  DATA_COLLECTION_NOT_FOUND: 'DATA_COLLECTION_NOT_FOUND',
  CONCURRENT_MODIFICATION: 'CONCURRENT_MODIFICATION',
} as const;

export type DataCollectionFailureReason =
  (typeof DATA_COLLECTION_FAILURE_REASON)[keyof typeof DATA_COLLECTION_FAILURE_REASON];

export const DATA_COLLECTION_FAILURE_REASON_VALUES = Object.values(DATA_COLLECTION_FAILURE_REASON);

/** Channel a data collection write came through. Records written before this field existed are API. */
export const DATA_COLLECTION_SOURCE = {
  API: 'API',
  EXCEL_UPLOAD: 'EXCEL_UPLOAD',
} as const;

export const DATA_COLLECTION_SOURCE_VALUES = Object.values(DATA_COLLECTION_SOURCE);

/** Excel upload / template download settings. */
export const DATA_COLLECTION_EXCEL = {
  /** Approved templates live in src/module/data-collection/templates (copied to dist by nest-cli assets). */
  TEMPLATE_FILE_NAME: (templateVersion: string) => `ULB_Financial_Data_Template_v${templateVersion}.xlsx`,
  /** Guards the template path: versions look like 2026.1. */
  TEMPLATE_VERSION_PATTERN: /^\d{4}\.\d+$/,
  MAX_FILE_SIZE_BYTES: 10 * 1024 * 1024,
  MIME_TYPE: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  META_SHEET: '_meta',
  RULES_SHEET: 'Rules',
  /** Rows validated in parallel during the dry run. */
  VALIDATION_CONCURRENCY: 10,
  MAX_ISSUES_IN_RESPONSE: 100,
  /** The template only changes with a deploy (and its file name carries the version). */
  TEMPLATE_CACHE_CONTROL: 'private, max-age=3600',
  /** Lifetime of signed download links for uploaded files and error reports. */
  DOWNLOAD_URL_EXPIRES_SECONDS: 15 * 60,
  /** Private-bucket keys: one folder per upload, under the uploader's state and the upload date. */
  S3_ORIGINAL_KEY: (folder: string) => `${folder}/original.xlsx`,
  S3_ERROR_REPORT_KEY: (folder: string) => `${folder}/errors.xlsx`,
  S3_FOLDER: (stateId: string, uploadId: string, at: Date) =>
    `data-collection/uploads/${stateId || 'no-state'}/${at.toISOString().slice(0, 10)}/${uploadId}`,
} as const;

/**
 * Lifecycle of one uploaded file (DataCollectionUploadLog.status).
 * PROCESSING is written before parsing; FAILED means storing or processing the file broke.
 */
export const DATA_COLLECTION_UPLOAD_STATUS = {
  PROCESSING: 'PROCESSING',
  SUCCESS: 'SUCCESS',
  VALIDATION_FAILED: 'VALIDATION_FAILED',
  PARTIALLY_SAVED: 'PARTIALLY_SAVED',
  FAILED: 'FAILED',
} as const;

export type DataCollectionUploadStatus =
  (typeof DATA_COLLECTION_UPLOAD_STATUS)[keyof typeof DATA_COLLECTION_UPLOAD_STATUS];

export const DATA_COLLECTION_UPLOAD_STATUS_VALUES = Object.values(DATA_COLLECTION_UPLOAD_STATUS);

/**
 * Reporting period of financial data, cumulative within the financial year (April start):
 * a later upload for the same ULB + year replaces the stored figures with year-to-date ones.
 * Listed in order; ANNUAL is the final figure for the year.
 */
export const DATA_COLLECTION_PERIOD = {
  Q1: 'Q1',
  Q2: 'Q2',
  Q3: 'Q3',
  ANNUAL: 'ANNUAL',
} as const;

export type DataCollectionPeriod = (typeof DATA_COLLECTION_PERIOD)[keyof typeof DATA_COLLECTION_PERIOD];

export const DATA_COLLECTION_PERIOD_VALUES = Object.values(DATA_COLLECTION_PERIOD);

/** Labels shown in the upload screen's period dropdown and status grid. */
export const DATA_COLLECTION_PERIOD_LABEL: Record<DataCollectionPeriod, string> = {
  Q1: 'Q1 (Apr–Jun)',
  Q2: 'Up to Q2 (Apr–Sep)',
  Q3: 'Up to Q3 (Apr–Dec)',
  ANNUAL: 'Annual (Apr–Mar)',
};

/** Periods that may be uploaded when `stored` is held: the same one (correction) or a later one. */
export function allowedNextPeriods(stored?: DataCollectionPeriod | null): DataCollectionPeriod[] {
  if (!stored) return [...DATA_COLLECTION_PERIOD_VALUES];
  return DATA_COLLECTION_PERIOD_VALUES.slice(DATA_COLLECTION_PERIOD_VALUES.indexOf(stored));
}

/**
 * Submission check IDs from section B of the template's Rules sheet; error reports quote them
 * so users can look the rule up. TEMPLATE covers a changed or foreign file (rule G04).
 */
export const DATA_COLLECTION_EXCEL_CHECK = {
  ULB_CODE_MISSING: 'S01',
  YEAR_MISSING: 'S02',
  ULB_NOT_ALLOWED: 'S03',
  DUPLICATE_ROW: 'S04',
  TEXT_IN_AMOUNT: 'S05',
  NO_AMOUNTS: 'S06',
  DECIMAL_AMOUNT: 'S07',
  TEMPLATE: 'G04',
  /** Not in the template's Rules sheet: the selected period is earlier than the stored one. */
  PERIOD_ORDER: 'P01',
} as const;
