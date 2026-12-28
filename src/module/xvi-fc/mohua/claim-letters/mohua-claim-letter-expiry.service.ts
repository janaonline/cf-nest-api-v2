import { Injectable } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model, Types } from 'mongoose';
import { ClaimLetterBatchUlb } from 'src/schemas/xvi-fc/state/claim-letter-batch-ulb.schema';
import {
  ElectedUrbanLocalBodiesRow,
  EulbRowDocument,
} from 'src/schemas/xvi-fc/state/elected-urban-local-bodies-row.schema';
import {
  EULB_DEFAULT_TERM,
  EULB_FORM_ID,
} from 'src/module/xvi-fc/state/elected-urban-local-bodies/constants/elected-urban-local-bodies.constants';
import { EulbFormJsonConfigService } from 'src/module/xvi-fc/state/elected-urban-local-bodies/services/form-json/elected-urban-local-bodies-form-json.service';
import {
  classifyRowExpiry,
  flaggedExpiry,
  isSkippedRowStatus,
  resolveExpiryWindow,
  resolveScreenExpiryWindow,
} from 'src/module/xvi-fc/common/utils/row-expiry.util';
import type { MohuaClaimLetterExpiry, MohuaClaimLetterUlbExpiry } from './mohua-claim-letters.types';

type ChildWithEulbSource = {
  ulbId: Types.ObjectId;
  eligibilitySources?: { formId: number; rowDocumentId?: Types.ObjectId | null; result: string }[];
};

/**
 * Elected Body term flags for the SO's ULB table: each ULB's Elected Body row the letter relied on, checked against
 * the cutoff the SO picked (default today + formjson `flagWithin`). Two reads per letter, whatever its size.
 */
@Injectable()
export class MohuaClaimLetterExpiryService {
  constructor(
    @InjectModel(ClaimLetterBatchUlb.name) private readonly batchUlbModel: Model<ClaimLetterBatchUlb>,
    @InjectModel(ElectedUrbanLocalBodiesRow.name) private readonly eulbRowModel: Model<EulbRowDocument>,
    private readonly eulbFormJsonConfig: EulbFormJsonConfigService,
  ) {}

  async describe(
    batch: { _id: Types.ObjectId; year: Types.ObjectId; submittedAt?: Date | null; currentFormStatus?: number },
    picked?: string,
  ): Promise<{ expiry: MohuaClaimLetterExpiry | null; byUlb: Map<string, MohuaClaimLetterUlbExpiry> }> {
    const policy = await this.eulbFormJsonConfig.loadExpiryPolicy(String(batch.year));
    const term = policy ?? EULB_DEFAULT_TERM;
    // Past SO approval the claim is settled, so the page drops the flags and the cutoff box.
    if (isSkippedRowStatus(term, batch.currentFormStatus)) return { expiry: null, byUlb: new Map() };
    const { window, view } = resolveScreenExpiryWindow(policy, picked);
    // What the letter was judged on (ADR 0012): a term that ended only after submit is the SO's call, not a refusal.
    const atSubmit = batch.submittedAt ? resolveExpiryWindow(policy, { asOf: batch.submittedAt }) : null;

    const children = await this.batchUlbModel
      .find({ claimLetter: batch._id })
      .select({ ulbId: 1, eligibilitySources: { $elemMatch: { formId: EULB_FORM_ID } } })
      .lean<ChildWithEulbSource[]>()
      .exec();
    // Only a row the letter passed on; an exempted Elected Body is never flagged.
    const ulbByRow = new Map<string, string>();
    for (const child of children) {
      const source = child.eligibilitySources?.[0];
      if (source?.result === 'PASSED' && source.rowDocumentId)
        ulbByRow.set(String(source.rowDocumentId), String(child.ulbId));
    }

    const byUlb = new Map<string, MohuaClaimLetterUlbExpiry>();
    if (ulbByRow.size) {
      const rows = await this.eulbRowModel
        .find({ _id: { $in: [...ulbByRow.keys()].map((id) => new Types.ObjectId(id)) } })
        .select(`electedBodyStatus rowStatus ${term.dateField}`)
        .lean<Record<string, unknown>[]>()
        .exec();
      for (const row of rows) {
        const flagged = flaggedExpiry(
          classifyRowExpiry(row['electedBodyStatus'], row[term.dateField], term, window, row['rowStatus']),
        );
        if (!flagged) continue;
        const endedAtSubmit =
          atSubmit !== null &&
          classifyRowExpiry(row['electedBodyStatus'], row[term.dateField], term, atSubmit).state === 'ENDED';
        byUlb.set(ulbByRow.get(String(row['_id']))!, {
          ...flagged,
          afterSubmission: flagged.state === 'ENDED' && atSubmit !== null && !endedAtSubmit,
        });
      }
    }

    return { expiry: { ...view, flaggedCount: byUlb.size, flaggedUlbIds: [...byUlb.keys()] }, byUlb };
  }
}
