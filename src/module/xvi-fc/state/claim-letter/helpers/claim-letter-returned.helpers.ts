import type { Types } from 'mongoose';
import { FORM_STATUS } from 'src/common/constants/form-status.constants';
import type { EligibilityEvaluationResult } from 'src/module/xvi-fc/common/types/claim-eligibility.type';
import type { ClaimLetterRejectedSourceRef } from 'src/schemas/xvi-fc/state/claim-letter-batch-history.schema';
import {
  CLAIM_LETTER_EXEMPTION_REJECT_DEFAULT_REMARK,
  CLAIM_LETTER_FORM_NAMES,
  CLAIM_LETTER_RETURN_DEFAULT_REMARK,
} from '../constants/claim-letter.constants';
import type { ClaimLetterReturnSummary } from '../types/claim-letter.types';

/**
 * A claim letter sent back for correction: by the SO (16) or, once that step exists, by MoHUA (6).
 *
 * A returned letter is also flagged `isAbandoned` (that frees its batch slot and ULB locks), but it is not a
 * discarded draft: MoHUA still lists it, the State sees it by its status, and its amount and ULBs are not
 * "claimed". Ask this helper rather than re-deriving it from `isAbandoned` in each reader.
 */
export const RETURNED_CLAIM_LETTER_STATUSES: readonly number[] = [
  FORM_STATUS.RETURNED_BY_SO,
  FORM_STATUS.RETURNED_BY_MOHUA,
];

export function isReturnedClaimLetter(currentFormStatus: number | null | undefined): boolean {
  return currentFormStatus != null && RETURNED_CLAIM_LETTER_STATUSES.includes(currentFormStatus);
}

/** A State form the SO returned with another letter (ADR 0009): stored on that State's other letters. */
export interface ClaimLetterStateFormReturnInfo {
  /** "Claim Letter 2" or "Claim Letter 2-R1": the letter the SO returned. */
  letterName: string;
  formNames: readonly string[];
  /** Drafts only: their uploaded signed letter was removed. */
  signedFileRemoved?: boolean;
}

/** The name the State's screens and messages use for a letter. */
export function claimLetterName(batchNumber: number, resubmissionNumber: number): string {
  return `Claim Letter ${batchNumber}${resubmissionNumber > 0 ? `-R${resubmissionNumber}` : ''}`;
}

/** "SFC Status", "SFC Status and GTC", "A, B and C". */
export function joinNames(names: readonly string[]): string {
  if (names.length <= 1) return names[0] ?? '';
  return `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`;
}

const wasOrWere = (names: readonly string[]) => (names.length > 1 ? 'were' : 'was');
const itOrThey = (names: readonly string[]) => (names.length > 1 ? 'they are' : 'it is');

/** A letter under SO review that came back because another letter's State form was returned. */
export function returnedWithMessage(info: ClaimLetterStateFormReturnInfo): string {
  const forms = joinNames(info.formNames);
  return (
    `Returned because ${forms} ${wasOrWere(info.formNames)} returned for correction with ${info.letterName}. ` +
    `Its ULBs are free again: once ${itOrThey(info.formNames)} corrected and verified, add them to a new claim letter.`
  );
}

/** A draft's banner after another letter's State form return. */
export function draftStateFormReturnMessage(info: ClaimLetterStateFormReturnInfo): string {
  const forms = joinNames(info.formNames);
  const returned = `${forms} ${wasOrWere(info.formNames)} returned for correction by MoHUA with ${info.letterName}`;
  return info.signedFileRemoved
    ? `Your signed letter was removed because ${returned}. Once ${itOrThey(info.formNames)} corrected and verified, ` +
        'download this letter again, get it signed by the concerned authority and upload it.'
    : `${returned}. You can download, sign and submit this letter once ${itOrThey(info.formNames)} corrected and ` +
        'verified.';
}

/** Download, signed upload and submit are refused while the State-level conditions fail. */
export function stateConditionsBlockMessage(failingForms: readonly string[]): string {
  const single = failingForms.length === 1;
  const forms = failingForms.length ? joinNames(failingForms) : 'The State-level conditions';
  return (
    `${forms} ${single ? 'is' : 'are'} not verified yet. This claim letter can be downloaded, signed and submitted ` +
    `once ${single ? 'it is' : 'they are'} verified.`
  );
}

/** The State forms a failed gate names, as the checklist does. */
export function failingStateFormNames(sources: readonly EligibilityEvaluationResult[]): string[] {
  return sources.filter((s) => s.result === 'FAILED').map((s) => s.displayLabel ?? s.formType);
}

/** A returned ULB's claim row, as `getDetail` reads it for the return summary: its name, and its SO mark for history
 *  rows written before the return froze the mark onto its refs. */
export interface ReturnedClaimUlbRow {
  ulbId: Types.ObjectId;
  ulbSnapshot?: { name?: string | null } | null;
  soDecision?: { remark?: string | null; rejectExemptionFormIds?: number[] } | null;
}

const formLabel = (formId: number) => CLAIM_LETTER_FORM_NAMES[formId] ?? `Form ${formId}`;

/** What the writers store when the SO gave no remark, read here as no remark. */
const PLACEHOLDER_REMARKS = new Set([CLAIM_LETTER_RETURN_DEFAULT_REMARK, CLAIM_LETTER_EXEMPTION_REJECT_DEFAULT_REMARK]);

/**
 * What a return reopened, from its history refs: a ref without a ULB is a State form, one with a row is that State
 * form's row for one ULB, and one with a ULB but no row is the ULB's own form, or its exemption when the SO rejected
 * that exemption. The refs carry what the return decided (the exemption flag and the remark), so a mark changed in
 * the same moment as the return can't alter the summary; a history row from before that falls back to the ULB's
 * mark. Each ULB's name comes from its claim row.
 */
export function buildReturnSummary(
  refs: readonly (Pick<ClaimLetterRejectedSourceRef, 'formId' | 'ulbId' | 'rowDocumentId'> &
    Partial<Pick<ClaimLetterRejectedSourceRef, 'remark' | 'exemption'>>)[],
  ulbRows: readonly ReturnedClaimUlbRow[],
): ClaimLetterReturnSummary {
  const rowByUlb = new Map(ulbRows.map((row) => [String(row.ulbId), row]));
  const rowCountByForm = new Map<number, number>();
  const itemsByUlb = new Map<string, string[]>();
  const remarkByUlb = new Map<string, string>();
  const stateFormIds = new Set<number>();

  for (const ref of refs) {
    if (!ref.ulbId) {
      stateFormIds.add(ref.formId);
      continue;
    }
    if (ref.rowDocumentId) rowCountByForm.set(ref.formId, (rowCountByForm.get(ref.formId) ?? 0) + 1);
    const ulbId = String(ref.ulbId);
    const exemption =
      ref.exemption ??
      (!ref.rowDocumentId && !!rowByUlb.get(ulbId)?.soDecision?.rejectExemptionFormIds?.includes(ref.formId));
    const item = `${formLabel(ref.formId)}${exemption ? ' exemption' : ''}`;
    const items = itemsByUlb.get(ulbId) ?? [];
    if (!items.includes(item)) items.push(item);
    itemsByUlb.set(ulbId, items);
    if (ref.remark && !PLACEHOLDER_REMARKS.has(ref.remark) && !remarkByUlb.has(ulbId)) {
      remarkByUlb.set(ulbId, ref.remark);
    }
  }

  return {
    stateForms: [...stateFormIds].map((formId) => ({
      formId,
      name: formLabel(formId),
      ulbCount: rowCountByForm.get(formId) ?? 0,
    })),
    ulbs: [...itemsByUlb]
      .map(([ulbId, items]) => {
        const row = rowByUlb.get(ulbId);
        const remark = remarkByUlb.get(ulbId) ?? row?.soDecision?.remark ?? null;
        return { ulbId, ulbName: row?.ulbSnapshot?.name ?? 'ULB', items, remark };
      })
      .sort((a, b) => a.ulbName.localeCompare(b.ulbName)),
  };
}
