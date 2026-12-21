import type { FormStatusType } from 'src/common/constants/form-status.constants';

export interface DurFormLogEntry {
  action: 'SUBMITTED' | 'APPROVED' | 'RETURNED' | 'UNDO';
  toStatus: FormStatusType;
  toStatusLabel: string;
  actorStage: 'ULB' | 'STATE' | 'PMU' | 'MOHUA';
  /** Null on a PMU row read by a ULB or State user. */
  actorRole: string | null;
  note: string | null;
  batchId: string | null;
  createdAt: Date;
}

/** Status-aware capability flags for the STATE reviewer UI — mirrors BankAccountPermissions. */
export interface DurPermissions {
  canReview: boolean;
  canApprove: boolean;
  canUndoApproval: boolean;
  /** Why undo is off at 8, e.g. the ULB is in a claim letter. */
  undoBlockedReason?: string;
}
