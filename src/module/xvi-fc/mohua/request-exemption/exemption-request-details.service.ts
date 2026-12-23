import { Injectable, Logger } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model, Types } from 'mongoose';
import { FileTokenService } from 'src/core/file-token/file-token.service';
import { CLAIM_LETTER_FORM_NAMES } from 'src/module/xvi-fc/state/claim-letter/constants/claim-letter.constants';
import { RequestExemptionFormJsonConfigService } from 'src/module/xvi-fc/state/request-exemption/services/form-json/request-exemption-form-json.service';
import type { FileInfo } from 'src/schemas/common/file.schema';
import {
  REASON_FIELD_KEY_ULB,
  XviFcEligibilityExemption,
  XviFcEligibilityExemptionDocument,
} from 'src/schemas/xvi-fc/state/xvi-fc-eligibility-exemption.schema';
import {
  XviFcEligibilityExemptionFormLog,
  XviFcEligibilityExemptionFormLogDocument,
} from 'src/schemas/xvi-fc/state/xvi-fc-eligibility-exemption-form-log.schema';
import type { ExemptionRequestDetails } from './request-exemption-mohua.types';

/** One ULB's request for one form. */
export interface ExemptionRequestRef {
  ulbId: string;
  formId: number;
}

type FiledRequest = { supportingDetails?: string; supportingFile?: FileInfo | null };
type ExemptionLean = { ulb: Types.ObjectId; data: (FiledRequest & { formId: number; submittedAt: Date })[] };
type SubmittedLogLean = { ulb: Types.ObjectId; formId: number; snapshot?: FiledRequest | null };

export const exemptionRequestKey = (ulbId: string, formId: number): string => `${ulbId}:${formId}`;

/** What the State wrote and attached when it asked MoHUA to exempt a ULB from a form. Read-only. */
@Injectable()
export class ExemptionRequestDetailsService {
  private readonly logger = new Logger(ExemptionRequestDetailsService.name);

  constructor(
    @InjectModel(XviFcEligibilityExemption.name)
    private readonly exemptionModel: Model<XviFcEligibilityExemptionDocument>,
    @InjectModel(XviFcEligibilityExemptionFormLog.name)
    private readonly exemptionLogModel: Model<XviFcEligibilityExemptionFormLogDocument>,
    private readonly formJsonConfig: RequestExemptionFormJsonConfigService,
    private readonly fileTokenService: FileTokenService,
  ) {}

  /**
   * `exemptionRequestKey` -> the request, for the refs that have one. With `asOf` it is the request as filed by then: a
   * State can file again after a rejection, which overwrites the entry, so a newer entry is replaced by the last
   * SUBMITTED snapshot up to that date. One query, plus one only when such an entry is found.
   */
  async resolve(
    yearId: string,
    refs: readonly ExemptionRequestRef[],
    asOf?: Date | null,
  ): Promise<Map<string, ExemptionRequestDetails>> {
    if (!refs.length) return new Map();
    const year = new Types.ObjectId(yearId);

    const [docs, groundByFormId] = await Promise.all([
      this.exemptionModel
        .find({ ulb: { $in: toObjectIds(refs) }, year })
        .select('ulb data.formId data.submittedAt data.supportingDetails data.supportingFile')
        .lean<ExemptionLean[]>()
        .exec(),
      this.loadGrounds(yearId),
    ]);
    const filed = new Map<string, FiledRequest & { submittedAt?: Date }>(
      docs.flatMap((doc) => doc.data.map((entry) => [exemptionRequestKey(String(doc.ulb), entry.formId), entry])),
    );

    if (asOf) {
      const refiled = refs.filter((ref) => {
        const submittedAt = filed.get(exemptionRequestKey(ref.ulbId, ref.formId))?.submittedAt;
        return !submittedAt || submittedAt > asOf;
      });
      const snapshots = await this.loadSnapshots(year, refiled, asOf);
      for (const { ulbId, formId } of refiled) {
        const key = exemptionRequestKey(ulbId, formId);
        const snapshot = snapshots.get(key);
        // No history: show nothing rather than a request filed later.
        if (snapshot) filed.set(key, snapshot);
        else filed.delete(key);
      }
    }

    const result = new Map<string, ExemptionRequestDetails>();
    for (const { ulbId, formId } of refs) {
      const key = exemptionRequestKey(ulbId, formId);
      const request = filed.get(key);
      if (!request) continue;
      result.set(key, {
        ground: groundByFormId.get(formId) ?? CLAIM_LETTER_FORM_NAMES[formId] ?? `Form ${formId}`,
        details: request.supportingDetails ?? '',
        document: this.toDocument(request.supportingFile),
      });
    }
    return result;
  }

  private async loadSnapshots(
    year: Types.ObjectId,
    refs: readonly ExemptionRequestRef[],
    asOf: Date,
  ): Promise<Map<string, FiledRequest>> {
    if (!refs.length) return new Map();
    const logs = await this.exemptionLogModel
      .find({
        ulb: { $in: toObjectIds(refs) },
        year,
        formId: { $in: [...new Set(refs.map((ref) => ref.formId))] },
        action: 'SUBMITTED',
        createdAt: { $lte: asOf },
      })
      .select('ulb formId snapshot')
      .sort({ createdAt: 1 })
      .lean<SubmittedLogLean[]>()
      .exec();
    // Oldest first, so the last one filed by then wins.
    return new Map(
      logs.flatMap((log) => (log.snapshot ? [[exemptionRequestKey(String(log.ulb), log.formId), log.snapshot]] : [])),
    );
  }

  /** The grounds as the State's form lists them. A config problem must not close MoHUA's page: form names stand in. */
  private async loadGrounds(yearId: string): Promise<Map<number, string>> {
    try {
      const options = await this.formJsonConfig.loadReasonOptions(yearId, REASON_FIELD_KEY_ULB);
      return new Map(options.map((option) => [option.id, option.label]));
    } catch (error) {
      this.logger.warn(`Exemption grounds could not be read for year ${yearId}: ${(error as Error).message}`);
      return new Map();
    }
  }

  private toDocument(file: FileInfo | null | undefined): ExemptionRequestDetails['document'] {
    if (!file?.path) return null;
    return {
      name: file.originalName || file.name || 'Supporting document',
      url: this.fileTokenService.signFileUrlForSession(file.path, 'inline'),
    };
  }
}

const toObjectIds = (refs: readonly ExemptionRequestRef[]): Types.ObjectId[] =>
  [...new Set(refs.map((ref) => ref.ulbId))].map((id) => new Types.ObjectId(id));
