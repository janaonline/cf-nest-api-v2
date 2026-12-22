import { ConflictException } from '@nestjs/common';
import { Types } from 'mongoose';
import type { EligibilityEvaluationResult } from 'src/module/xvi-fc/common/types/claim-eligibility.type';

/** One evaluated condition as a letter stores it (`ClaimLetterEligibilitySourceSnapshot`). Only an EXEMPTED entry may
 *  lack a source document. */
export function toEligibilitySourceSnapshot(result: EligibilityEvaluationResult): Record<string, unknown> {
  if (!result.formDocumentId && result.result !== 'EXEMPTED') {
    throw new ConflictException('Cannot snapshot an eligibility result with no source document. Please retry.');
  }
  return {
    formId: result.formId,
    formJsonId: new Types.ObjectId(result.formJsonId),
    ruleVersion: result.ruleVersion,
    formType: result.formType,
    formDocumentId: result.formDocumentId ? new Types.ObjectId(result.formDocumentId) : null,
    rowDocumentId: result.rowDocumentId ? new Types.ObjectId(result.rowDocumentId) : null,
    statusAtEvaluation: result.statusAtEvaluation,
    rowStatusAtEvaluation: result.rowStatusAtEvaluation ?? null,
    revision: result.revision ?? null,
    datasetVersion: result.datasetVersion ?? null,
    result: result.result,
    exemptionId: result.exemptionId ? new Types.ObjectId(result.exemptionId) : null,
    exemptionStatusAtEvaluation: result.exemptionStatus ?? null,
    exemptionKind: result.exemptionKind ?? null,
    reasonCode: result.reasonCode,
    evidence: result.evidence,
  };
}

/** A passing State gate's sources as the letter's `stateEligibilitySources`: what it qualified on, form or exemption. */
export function toStateEligibilitySources(sources: readonly EligibilityEvaluationResult[]): Record<string, unknown>[] {
  return sources.filter((s) => s.result === 'PASSED' || s.result === 'EXEMPTED').map(toEligibilitySourceSnapshot);
}
