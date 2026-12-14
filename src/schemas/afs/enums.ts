export enum FileType {
  ULB_FILE = 'ulbFile',
  AFS_FILE = 'afsFile',
}

export enum AuditType {
  AUDITED = 'audited',
  UNAUDITED = 'unAudited',
}

export enum UploadedBy {
  ULB = 'ULB',
  AFS = 'AFS',
}

export enum DigitizationV3Statuses {
  NOT_DIGITIZED = 'not-digitized',
  QUEUED = 'queued',
  PROCESSING = 'processing',
  DIGITIZED = 'digitized',
  FAILED = 'failed',
}

/** Failure categories for the v3 list's error filter; `OTHER` is any failure matching none of the others. */
export enum DigitizationV3ErrorTypes {
  EXHAUSTED = 'exhausted',
  NO_TABLE = 'no_table',
  RECITATION = 'recitation',
  INVALID_JSON = 'invalid_json',
  ILLEGAL_CHARACTER = 'illegal_character',
  OTHER = 'other',
}

export enum DigitizationStatuses {
  // NOT_STARTED = 'not-started',
  NOT_DIGITIZED = 'not-digitized',
  QUEUED = 'queued',
  DIGITIZED = 'digitized',
  FAILED = 'failed',
}
