import type {
  AdminActionTextRule,
  AdminFormActionType,
  AdminFormHistoryEntry,
} from 'src/module/xvi-fc/common/admin-workflow/admin-workflow.types';

export interface AdminFormOption {
  formId: number;
  formName: string;
  /** So the list page can offer bulk actions without opening a ULB. */
  actions: AdminFormBulkActionView[];
}

/** What the admin page needs to render one action button and its dialog. */
export interface AdminFormActionView {
  action: AdminFormActionType;
  label: string;
  toStatus: number;
  toStatusLabel: string;
  confirmText: string | null;
  remark: AdminActionTextRule;
  requestedBy: AdminActionTextRule | null;
}

/** An action as the list page needs it for bulk: the dialog rules plus the statuses it starts from. */
export interface AdminFormBulkActionView extends AdminFormActionView {
  fromStatuses: number[];
}

/** A State-wide bulk preview: who it would reach and who is left out and why (`censusCode` = censusCode || sbCode). */
export interface AdminFormBulkPreview {
  action: AdminFormBulkActionView;
  eligible: Array<{ ulbId: string; ulbName: string; censusCode: string; expectedStatus: number }>;
  excluded: Array<{ ulbId: string; ulbName: string; censusCode: string; reason: string }>;
}

/** The other forms' bulk-decision shape (`BulkDecisionResult`), keyed by ULB and named for the result view. */
export interface AdminFormBulkResult {
  batchId: string;
  total: number;
  succeeded: number;
  failed: number;
  results: Array<{ ulbId: string; ulbName: string; success: boolean; error?: string }>;
}

export interface AdminFormDetail {
  formId: number;
  formName: string;
  recordId: string | null;
  currentStatus: number;
  currentStatusLabel: string;
  availableActions: AdminFormActionView[];
  /** Actions config allows from this status but a guard blocks right now (e.g. the ULB is in a claim letter). */
  blockedActions: Array<{ action: AdminFormActionType; label: string; reason: string }>;
  history: AdminFormHistoryEntry[];
}
