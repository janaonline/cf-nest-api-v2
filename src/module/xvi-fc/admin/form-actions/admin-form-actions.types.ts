import type {
  AdminActionTextRule,
  AdminFormActionType,
  AdminFormHistoryEntry,
} from 'src/module/xvi-fc/common/admin-workflow/admin-workflow.types';

export interface AdminFormOption {
  formId: number;
  formName: string;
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
