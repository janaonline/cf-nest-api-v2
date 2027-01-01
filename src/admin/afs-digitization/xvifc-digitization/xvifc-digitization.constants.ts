import { DOC_TYPE_MAP } from 'src/module/xvi-fc/ulb/annual_accounts/constants/doc-type-map.constant';

/**
 * `xvifc_annualaccounts.documents[].docId` values that are digitized: the five financial statements.
 * The auditor's report and notes to accounts are left out (a different pipeline / no OCR at all), and so is the
 * receipts and payments statement (no digitization support yet).
 */
export const XVIFC_DIGITIZABLE_DOC_IDS = [
  'balance-sheet',
  'balance-sheet-schedules',
  'income-expenditure',
  'income-statement-schedules',
  'cash-flow',
] as const;

export const XVIFC_DOC_LABELS: Record<string, string> = {
  'balance-sheet': 'Balance Sheet',
  'balance-sheet-schedules': 'Balance Sheet Schedules',
  'income-expenditure': 'Income & Expenditure',
  'income-statement-schedules': 'Income & Expenditure Schedules',
  'cash-flow': 'Cash Flow',
};

/** docId -> FastAPI `doc_type` form value (same mapping the OCR validation uses) */
export const XVIFC_DOC_ID_TO_FASTAPI_TYPE: Record<string, string> = Object.fromEntries(
  XVIFC_DIGITIZABLE_DOC_IDS.map((id) => [id, DOC_TYPE_MAP[id]]),
);

export const XVIFC_SECTION_LABELS = [
  { key: 'audited', label: 'Audited' },
  { key: 'unaudited', label: 'Provisional' },
] as const;

/** FastAPI `source` form value for jobs submitted by this pipeline */
export const XVIFC_FASTAPI_SOURCE = '16thfc';

/** Upper bound for one enqueue call */
export const XVIFC_MAX_ENQUEUE_BATCH = 10000;

export const XVIFC_DIGITIZATION_ENGINES = ['textract', 'sarvam', 'gemini'] as const;
export type XviFcDigitizationOcrEngine = (typeof XVIFC_DIGITIZATION_ENGINES)[number];

export type XviFcDigitizationStatus = 'not-digitized' | 'queued' | 'processing' | 'digitized' | 'failed';

export const XVIFC_RESULTS = ['PASS', 'PARTIAL', 'FAIL', 'UNVERIFIED'] as const;
export type XviFcDigitizationResultValue = (typeof XVIFC_RESULTS)[number];

/** One digitizable document, as the queue worker needs it */
export interface XviFcDigitizationJobData {
  annualAccountId?: string;
  ulb: string;
  state?: string;
  designYear: string;
  /** Year the accounts are for, e.g. "2024-25" (not the design year); sent to FastAPI as `financial_year` */
  financialYear?: string;
  sectionType: string;
  docId: string;
  uploadId?: string;
  /** S3 key in the CityFinance bucket */
  pdfUrl: string;
  ulbName?: string;
  batchId?: string;
  /** `request_id` sent to FastAPI; set on the first attempt and reused by retries */
  requestId?: string;
  ocrEngine?: XviFcDigitizationOcrEngine;
  enableValidation?: boolean;
  enableArithmeticValidation?: boolean;
}

/** Summary kept in Mongo from a finished FastAPI job */
export interface XviFcDigitizationResult {
  jobId: string;
  excelKey?: string;
  warning?: string;
  noOfPages?: number;
  processingMs?: number;
  ocrConfidenceScore?: number;
  accuracyScore?: number;
  arithmeticAssessment?: string;
  overallAssessment?: string;
}
