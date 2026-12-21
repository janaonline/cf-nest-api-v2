import type { ClientSession, FilterQuery, Model, Types } from 'mongoose';
import type { AuthUser } from 'src/module/auth/auth-user.interface';
import type { DecisionRecord } from '../utils/xvi-fc-decision.util';

/** Token for the registered adapters, one per formId. */
export const ULB_FORM_WORKFLOW_ADAPTERS = Symbol('ULB_FORM_WORKFLOW_ADAPTERS');

export type UlbFormWorkflowAction =
  | 'stateApprove'
  | 'stateReturn'
  | 'stateUndo'
  | 'pmuApprove'
  | 'pmuReturn'
  | 'pmuUndo';
export type UlbFormActorStage = 'STATE' | 'PMU';
export type UlbFormLogAction = 'APPROVED' | 'RETURNED' | 'UNDO';

export interface UlbFormPmuDecision extends DecisionRecord {
  docIds: string[];
  previousDocDecisions: { docId: string; decision: DecisionRecord | null }[];
  uploadsAtReturn?: { docId: string; uploadId: string }[];
}

export interface UlbFormDocSlot {
  docId: string;
  stateDecision?: DecisionRecord | null;
  currentUpload?: { uploadId?: string | null; uploadedAt?: Date | null; file?: { path?: string } } | null;
}

/** A ULB form as the engine sees it, whatever its collection. */
export interface UlbFormRecord {
  _id: Types.ObjectId;
  ulb: Types.ObjectId;
  state: Types.ObjectId;
  yearId: Types.ObjectId;
  status: number;
  updatedAt: Date | null;
  documents: UlbFormDocSlot[];
  pmuDecision: UlbFormPmuDecision | null;
  /** The loaded document, for adapter-specific fields. */
  raw: Record<string, unknown>;
}

export interface UlbFormLogEntry {
  action: UlbFormLogAction;
  toStatus: number;
  actorStage: UlbFormActorStage;
  userInfo: {
    userId: Types.ObjectId;
    role: string;
    name: string | null;
    ipAddress: string | null;
    userAgent: string | null;
  };
  note?: string;
  batchId?: string;
  /** Per-document outcome on a return. */
  documents?: { docId: string; decision?: 'APPROVED' | 'RETURNED'; comment?: string; filePath?: string }[];
}

/** One log row, the same shape whatever the form's log collection. */
export interface UlbFormHistoryLog {
  _id: Types.ObjectId;
  toStatus: number;
  actorStage: string;
  action: string;
  note: string | null;
  createdAt: Date;
}

export interface UlbFormHistoryQuery {
  limit: number;
  /** Rows older than a cursor (`olderThanCursor(cursor, 'createdAt')`). */
  olderThan?: FilterQuery<unknown>;
  /** Leaves out each undo's marker row (status 10); the row after it is the undo itself. */
  skipUndoMarkers?: boolean;
}

export interface UlbFormActor {
  user: AuthUser;
  name: string | null;
  ipAddress: string | null;
  userAgent: string | null;
}

/** One ULB form's storage, as the engine needs it. One instance per formId. */
export interface UlbFormWorkflowAdapter {
  readonly formId: number;
  readonly label: string;
  readonly model: Model<any>;
  readonly statusField: string;
  readonly yearField: string;
  /** Narrows the collection to this form, e.g. one Annual Accounts section. */
  readonly baseFilter: Readonly<Record<string, unknown>>;
  /** Fields the engine reads beyond the common ones. */
  readonly extraProjection: Readonly<Record<string, 1>>;
  /** Fields stored with a status (AA: status text; Bank/DUR: the ULB-facing label). */
  statusSet(status: number): Record<string, unknown>;
  /** Written on every engine write, e.g. `modifiedBy`. */
  auditSet(userId: Types.ObjectId): Record<string, unknown>;
  /** What a State undo clears besides the status. */
  stateUndoSet(): Record<string, unknown>;
  /** Finds this form for a design year (a once-ever record serves every year). */
  yearFilter(yearId: Types.ObjectId): Record<string, unknown>;
  /** The claim-letter year to check locks in; null looks across years (a once-ever form). */
  lockYearOf(record: UlbFormRecord): Types.ObjectId | null;
  /** Documents PMU may re-open on a return; null when the form has no document picks. */
  pickableDocIds(record: UlbFormRecord): Promise<string[] | null>;
  /** Reason to refuse undoing a PMU return, or null. */
  pmuUndoBlockReason?(record: UlbFormRecord, session?: ClientSession): Promise<string | null>;
  /** The form's log rows, newest first. */
  historyLogs(record: UlbFormRecord, query: UlbFormHistoryQuery, session?: ClientSession): Promise<UlbFormHistoryLog[]>;
  writeLogs(items: { record: UlbFormRecord; entries: UlbFormLogEntry[] }[], session: ClientSession): Promise<void>;
}

export interface UlbFormRunInput {
  /** The status the caller's page showed; a mismatch is a 409. */
  expectedStatus?: number;
  /** PMU approve/return: the State approval time the page showed (null when none); a mismatch is a 409. */
  expectedStateDecidedAt?: string | null;
  note?: string | null;
  docIds?: string[];
}

export interface UlbFormRunResult {
  record: UlbFormRecord;
  fromStatus: number;
  toStatus: number;
  /** Once-ever forms: the other years whose letters hold the ULB (their caches are cleared too). */
  otherYears?: Types.ObjectId[];
}
