import type { ClientSession, Types } from 'mongoose';
import type { AuthUser } from 'src/module/auth/auth-user.interface';

/** Server allowlist of admin action types. Config can only switch these on; a new type needs code. */
export const ADMIN_FORM_ACTION_TYPES = ['RETURN_TO_ULB'] as const;
export type AdminFormActionType = (typeof ADMIN_FORM_ACTION_TYPES)[number];

/** A form saved without its State can't be acted on: the claim guard and the claim-letter check both need it. */
export const ADMIN_NO_STATE_MESSAGE =
  "This form has no State recorded, so it can't be changed. Please contact the tech team.";

/** Injection token for the list of per-form adapters (one per formId). */
export const ADMIN_FORM_ACTION_ADAPTERS = Symbol('ADMIN_FORM_ACTION_ADAPTERS');

export interface AdminActionTextRule {
  label: string;
  minLength: number;
  maxLength: number;
}

/** One validated `formjsons.adminWorkflow.actions[]` entry. */
export interface AdminWorkflowAction {
  action: AdminFormActionType;
  label: string;
  fromStatuses: number[];
  toStatus: number;
  confirmText: string | null;
  remark: AdminActionTextRule;
  /** null = the admin is not asked who requested the action. */
  requestedBy: AdminActionTextRule | null;
  notifyUlb: boolean;
}

/** Hard From/To limits an adapter allows per action type; config outside them is dropped. */
export type AdminActionLimits = Partial<
  Record<AdminFormActionType, { readonly fromStatuses: readonly number[]; readonly toStatuses: readonly number[] }>
>;

export type StatusLabelResolver = (status: number) => string;

export interface AdminFormRecord {
  recordId: Types.ObjectId;
  ulbId: Types.ObjectId;
  /** Null on a document saved without its State (before the State backfill); every action refuses it. */
  stateId: Types.ObjectId | null;
  yearId: Types.ObjectId;
  status: number;
}

export interface AdminActionActor {
  user: AuthUser;
  name: string | null;
  ipAddress: string | null;
  userAgent: string | null;
}

export interface AdminActionApplyInput {
  action: AdminWorkflowAction;
  formJsonId: string | null;
  fromStatus: number;
  remark: string;
  requestedBy: string | null;
  labelOf: StatusLabelResolver;
}

/** A bulk request's shared input; each record's own status is its From. */
export interface AdminActionBulkApplyInput extends Omit<AdminActionApplyInput, 'fromStatus'> {
  batchId: string;
}

/** A form a bulk action could reach, with its ULB's name and code (censusCode || sbCode) for the preview. */
export interface AdminFormCandidate extends AdminFormRecord {
  ulbName: string;
  censusCode: string;
}

export interface AdminFormUlbListQuery {
  yearId: string;
  stateId?: string;
  search?: string;
  status?: number[];
  page?: number;
  pageSize?: number;
  sortField?: 'ulbName' | 'formStatus' | 'lastUpdatedAt';
  sortDirection?: 'asc' | 'desc';
}

export interface AdminFormUlbRow {
  ulbId: string;
  /** The ULB's State, so the list can name it. */
  stateId: string | null;
  ulbName: string;
  ulbCode: string;
  censusCode: string;
  formStatus: number;
  formStatusLabel: string;
  lastUpdatedAt: Date | null;
  recordId: string | null;
  /** Why the admin can't act on this row right now (e.g. it is in a claim letter), or null. */
  blockedReason: string | null;
}

export interface AdminFormUlbList {
  total: number;
  page: number;
  pageSize: number;
  rows: AdminFormUlbRow[];
  counts: Record<number, number>;
  /** The form's configured label overrides, e.g. `{ 4: 'Returned' }`; rows already carry their label. */
  statusLabels: Record<number, string>;
}

export interface AdminFormHistoryEntry {
  id: string;
  action: string;
  actorStage: string;
  actorName: string | null;
  actorRole: string | null;
  fromStatus: number | null;
  fromStatusLabel: string | null;
  toStatus: number;
  toStatusLabel: string;
  note: string | null;
  requestedBy: string | null;
  /** Set on rows written by one bulk request. */
  batchId: string | null;
  createdAt: Date | null;
}

/**
 * Per-form code piece behind the config: storage, guards, logging and email. Config decides which
 * actions are offered; the adapter decides what is safe and how it is written.
 */
export interface AdminFormActionAdapter {
  readonly formId: number;
  readonly formName: string;
  readonly limits: AdminActionLimits;
  listUlbs(query: AdminFormUlbListQuery, user: AuthUser): Promise<AdminFormUlbList>;
  findRecord(ulbId: string, yearId: string, session?: ClientSession): Promise<AdminFormRecord | null>;
  /** A user-facing reason the action is blocked right now, or null. */
  getBlockReason(action: AdminFormActionType, record: AdminFormRecord, session?: ClientSession): Promise<string | null>;
  /** Writes the status change and its log row. Returns false when the record's status moved (nothing written). */
  applyAction(
    record: AdminFormRecord,
    input: AdminActionApplyInput,
    actor: AdminActionActor,
    session: ClientSession,
  ): Promise<boolean>;
  getHistory(recordId: Types.ObjectId): Promise<AdminFormHistoryEntry[]>;
  /** Called after commit; must never throw. */
  notifyUlb(record: AdminFormRecord, input: AdminActionApplyInput): Promise<void>;

  // Bulk: the same rules as above, in batched queries (admin/form-actions ADR 0002).
  /** One record per ULB, keyed by ULB id. ULBs with no form are left out. */
  findRecords(ulbIds: Types.ObjectId[], yearId: string, session?: ClientSession): Promise<Map<string, AdminFormRecord>>;
  /** The same reasons as `getBlockReason`, keyed by ULB id; unblocked ULBs are left out. */
  getBlockReasons(
    action: AdminFormActionType,
    records: AdminFormRecord[],
    session?: ClientSession,
  ): Promise<Map<string, string>>;
  /**
   * Writes every record's status change and log row. Returns false when any record's status moved, and the caller
   * must then abort the transaction (some writes may already be in it).
   */
  applyActionBulk(
    records: AdminFormRecord[],
    input: AdminActionBulkApplyInput,
    actor: AdminActionActor,
    session: ClientSession,
  ): Promise<boolean>;
  /** Called after commit; must never throw. */
  notifyUlbBulk(records: AdminFormRecord[], input: AdminActionBulkApplyInput): Promise<void>;
  /** A State's forms at the given statuses, within the list page's own ULB scope. */
  findCandidates(yearId: string, stateId: string, statuses: number[]): Promise<AdminFormCandidate[]>;
}
