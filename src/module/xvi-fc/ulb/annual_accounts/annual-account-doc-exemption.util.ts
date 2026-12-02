/**
 * State-wise document exemptions (TS-1398). A document entry in formjson 30 / 31 `data[]` may carry
 * `exemptStateIds`: ULBs of those States are not asked for that document in that design year (e.g. Karnataka holds
 * MoHUA's written exemption from the Cash Flow Statement). An exempt document cannot be uploaded, is never required
 * to submit, and is not reviewed by the State. Set by an ADMIN through `xvi-fc/admin/document-exemptions`.
 */

/** Shown to the ULB and the State in place of an exempt document's upload / review controls. */
export const EXEMPT_DOC_MESSAGE = 'Exempted by request';

/** Refusal for an upload or decision on a document the ULB's State is exempt from (409, not 403). */
export const EXEMPT_DOC_CONFLICT_MESSAGE = 'This document is exempted for this State and is not required.';

/** The part of a formjson 30 / 31 `data[]` entry this feature reads. */
export interface ExemptableDocField {
  key: string;
  required?: boolean;
  exemptStateIds?: Array<string | { toString(): string }> | null;
}

/** True when ULBs of `stateId` are exempt from this document. No State, or no list, means not exempt. */
export function isDocExemptForState(
  field: Pick<ExemptableDocField, 'exemptStateIds'> | null | undefined,
  stateId: string | { toString(): string } | null | undefined,
): boolean {
  if (!field || !stateId) return false;
  const state = String(stateId);
  return (field.exemptStateIds ?? []).some((id) => String(id) === state);
}
