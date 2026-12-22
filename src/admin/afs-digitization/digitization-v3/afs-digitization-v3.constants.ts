import { DigitizationV3ErrorTypes } from 'src/schemas/afs/enums';
import { DocumentType } from '../dto/digitization-report-query.dto';

/** Nest doc type key -> FastAPI v3 `doc_type` form value (DocumentTypeEnum). */
export const NEST_TO_FASTAPI_DOC_TYPE: Record<string, string> = {
  bal_sheet: 'BALANCE_SHEET',
  bal_sheet_schedules: 'BALANCE_SHEET_SCHEDULE',
  inc_exp: 'INCOME_EXPENDITURE',
  inc_exp_schedules: 'INCOME_EXPENDITURE_SCHEDULE',
  cash_flow: 'CASH_FLOW',
};

/** FastAPI v3 AfsDocumentType -> Nest doc type key. */
export const FASTAPI_TO_NEST_DOC_TYPE: Record<string, string> = {
  BALANCE_SHEET: 'bal_sheet',
  BALANCE_SHEET_SCHEDULE: 'bal_sheet_schedules',
  INCOME_EXPENDITURE: 'inc_exp',
  INCOME_EXPENDITURE_SCHEDULE: 'inc_exp_schedules',
  CASH_FLOW: 'cash_flow',
  AUDITOR_REPORT: 'auditor_report',
  UNKNOWN: 'unknown',
};

export const UNKNOWN_DOC_TYPE = 'unknown';

/** Auditor reports live in a different collection and are a single document by nature. */
export const V3_DOC_TYPES: string[] = Object.values(DocumentType).filter(
  (t) => t !== DocumentType.AUDITORS_REPORT,
);

/** Upper bound for a single enqueue-by-filter call. */
export const MAX_ENQUEUE_BATCH = 10000;

/** What is kept in Mongo from a finished FastAPI job: a summary plus pointers, never the extraction itself. */
export interface DigitizationV3Result {
  /** FastAPI job id; the full result and the Excel are fetched from FastAPI by this id */
  jobId: string;
  /** Key of the Excel in the CityFinance bucket (FastAPI writes it there), so it can be signed like the PDF */
  excelKey?: string;
  /** Set when the job succeeded but something non-fatal went wrong, e.g. the Excel is in another bucket */
  warning?: string;
  noOfPages?: number;
  processingMs?: number;
  /** Scores from the FastAPI job; each is absent when that step did not run */
  ocrConfidenceScore?: number;
  accuracyScore?: number;
  arithmeticAssessment?: string;
  overallAssessment?: string;
  detectedDocTypes: string[];
  segments: { docType: string; startPage: number; endPage: number; title?: string; isDuplicate: boolean }[];
  isConsolidated: boolean;
  isMismatch: boolean;
}

/** Which PDF of a record a job digitizes: the ULB's own (`ulbFile`, the default) or one an admin uploaded (`afsFile`) */
export type AfsDigitizationV3Source = 'ULB' | 'AFS';

/** OCR engines FastAPI's `/afs-digitization/jobs` accepts as `ocr_engine` */
export const AFS_DIGITIZATION_V3_OCR_ENGINES = ['textract', 'sarvam', 'gemini'] as const;
export type AfsDigitizationV3OcrEngine = (typeof AFS_DIGITIZATION_V3_OCR_ENGINES)[number];

export interface AfsDigitizationV3JobData {
  /** Sent to FastAPI as `ocr_engine`; absent = FastAPI's default */
  ocrEngine?: AfsDigitizationV3OcrEngine;
  /** FastAPI pipeline stages; each defaults to on when absent */
  enableValidation?: boolean;
  enableArithmeticValidation?: boolean;
  enableDocumentClassification?: boolean;
  /** Absent on jobs queued before AFS uploads could be digitized: those are ULB jobs */
  source?: AfsDigitizationV3Source;
  annualAccountsId?: string;
  ulb: string;
  year: string;
  auditType: string;
  docType: string;
  pdfUrl: string;
  ulbName?: string;
  /** Shared by every file queued in one enqueue-by-filter call; sent to FastAPI as `batch_id` */
  batchId?: string;
  /** Optional correlation id sent to FastAPI as `request_id`; generated at submit time when absent */
  requestId?: string;
}

/** Same categories as FastAPI's `error_type` filter on the digitization jobs list */
export const ERROR_TYPE_PATTERNS: Record<Exclude<DigitizationV3ErrorTypes, DigitizationV3ErrorTypes.OTHER>, RegExp> = {
  [DigitizationV3ErrorTypes.EXHAUSTED]: /exhaust/i,
  [DigitizationV3ErrorTypes.NO_TABLE]: /no tables?\b/i,
  [DigitizationV3ErrorTypes.RECITATION]: /recitation/i,
  [DigitizationV3ErrorTypes.INVALID_JSON]: /invalid json/i,
  [DigitizationV3ErrorTypes.ILLEGAL_CHARACTER]: /illegal ?character/i,
};

/**
 * Failure categories that mean the uploaded file itself is unusable (not a pipeline problem worth retrying), so the
 * file counts as an invalid file instead of a failed one. Add a category here when another reason turns up.
 */
export const INVALID_FILE_ERROR_TYPES: Exclude<DigitizationV3ErrorTypes, DigitizationV3ErrorTypes.OTHER>[] = [
  DigitizationV3ErrorTypes.NO_TABLE,
];

/** The invalid-file patterns as one regex source, for Mongo's $regexMatch (case-insensitive) */
export const INVALID_FILE_ERROR_REGEX = INVALID_FILE_ERROR_TYPES.map((t) => `(?:${ERROR_TYPE_PATTERNS[t].source})`).join('|');
