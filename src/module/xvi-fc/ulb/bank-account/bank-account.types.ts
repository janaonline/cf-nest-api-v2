import type { Types } from 'mongoose';
import type { FormStatusType } from 'src/common/constants/form-status.constants';
import type { DecisionInfo } from 'src/schemas/xvi-fc/annual-account.schema';
import type { UlbFormReturnInfo } from 'src/module/xvi-fc/common/ulb-form-workflow/ulb-form-workflow.constants';
import type {
  BankAccountFormLogAction,
  BankAccountFormLogActorStage,
} from 'src/schemas/xvi-fc/ulb/xvi-fc-bank-account-form-log.schema';

export type XviFcBankAccountProofMimeType = 'application/pdf' | 'image/jpeg' | 'image/png';

export interface XviFcBankAccountProofFile {
  originalName: string;
  mimeType: XviFcBankAccountProofMimeType;
  pages: number | null;
  sizeKb: number;
  s3Key: string;
  sha256: string;
}

export interface XviFcBankDetails {
  name: string;
  branch: string;
  address: string;
  city: string;
  state?: string;
  micr: string | null;
}

/** proofFile shape returned to clients — adds a signed, short-lived download URL computed at response time. */
export interface XviFcBankAccountProofFileResponse extends XviFcBankAccountProofFile {
  fileUrl: string | null;
}

export const DEFAULT_XVI_FC_BANK_ACCOUNT_PROOF_FILE: XviFcBankAccountProofFile = {
  originalName: '',
  mimeType: 'application/pdf',
  pages: null,
  sizeKb: 0,
  s3Key: '',
  sha256: '',
};

export interface XviFcBankAccountRecord {
  ulb: Types.ObjectId;
  designYear: Types.ObjectId;
  state: Types.ObjectId;
  ifscCode: string;
  ifscVerified?: boolean;
  bankDetails: Record<string, unknown>;
  accountNumberEncrypted: string;
  accountNumberHash: string;
  accountNumberMasked: string;
  accountNumberLast4: string;
  proofFile: XviFcBankAccountProofFile;
  currentFormStatus: FormStatusType;
  currentFormStatusLabel: string;
  stateDecision: DecisionInfo | null;
  mohuaDecision: DecisionInfo | null;
  submittedBy?: Types.ObjectId;
  submittedAt?: Date;
  createdAt?: Date;
  updatedAt?: Date;
}

export interface XviFcBankAccountResponse {
  _id: string;
  ulb: string;
  state: string;
  designYear: string;
  /** PFMS agency details; '' for forms submitted before they were added. */
  agencyUniqueId: string;
  agencyName: string;
  slsCode: string;
  ifscCode: string;
  /** False when the IFSC was not in Razorpay's list and the bank details were typed by the ULB. */
  ifscVerified: boolean;
  bankDetails: XviFcBankDetails;
  accountNumberMasked: string;
  accountNumberLast4: string;
  proofFile: XviFcBankAccountProofFileResponse;
  currentFormStatus: FormStatusType;
  currentFormStatusLabel: string;
  stateDecision: DecisionInfo | null;
  mohuaDecision: DecisionInfo | null;
  returnInfo: UlbFormReturnInfo | null;
  submittedBy?: string;
  submittedAt?: string;
  createdAt?: string;
  updatedAt?: string;
}

export interface BankAccountFormLogEntry {
  action: BankAccountFormLogAction;
  toStatus: FormStatusType;
  toStatusLabel: string;
  actorStage: BankAccountFormLogActorStage;
  /** Null on a PMU row read by a ULB or State user. */
  actorRole: string | null;
  note: string | null;
  filePath: string | null;
  batchId: string | null;
  ifscCode: string | null;
  accountNumberMasked: string | null;
  createdAt: Date;
}

export interface XviFcIfscLookupResponse {
  ifscCode: string;
  bankDetails: XviFcBankDetails;
}

export interface VerifiedIfscDetails {
  bank?: string;
  branch?: string;
  address?: string;
  city?: string;
  state?: string;
  micr?: string | null;
}
