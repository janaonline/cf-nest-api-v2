import { Injectable } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model, Types } from 'mongoose';
import { FileTokenService } from 'src/core/file-token/file-token.service';
import { getFormLabel } from 'src/master/form-json-config/constants/form-labels.constants';
import type { CommonFile } from 'src/schemas/common/file.schema';
import { Ulb, UlbDocument } from 'src/schemas/ulb.schema';
import type { AutoExemptionDetails } from './mohua-claim-letters.types';

/** A ULB and the forms it is automatically exempt from. */
export interface AutoExemptionRef {
  ulbId: string;
  formIds: readonly number[];
}

/** Records from before the common file shape keep the name and path in `fileName` / `fileUrl`. */
type GazetteFile = Partial<CommonFile> & { fileName?: string; fileUrl?: string };
type UlbLean = {
  _id: Types.ObjectId;
  dateOfConstitution?: Date | null;
  gazetteNotificationNumber?: string | null;
  gazetteNotificationFile?: GazetteFile | null;
};

/** Why a new ULB is automatically exempt: what Portal Admin approved it on, and the forms. Read-only. */
@Injectable()
export class AutoExemptionDetailsService {
  constructor(
    @InjectModel(Ulb.name) private readonly ulbModel: Model<UlbDocument>,
    private readonly fileTokenService: FileTokenService,
  ) {}

  /** ulbId -> its details, for the refs with a form. The gazette and date are the ULB's current ones. One query. */
  async resolve(refs: readonly AutoExemptionRef[]): Promise<Map<string, AutoExemptionDetails>> {
    const exempt = refs.filter((ref) => ref.formIds.length);
    if (!exempt.length) return new Map();

    const ulbs = await this.ulbModel
      .find({ _id: { $in: exempt.map((ref) => new Types.ObjectId(ref.ulbId)) } })
      .select('dateOfConstitution gazetteNotificationNumber gazetteNotificationFile')
      .lean<UlbLean[]>()
      .exec();
    const ulbById = new Map(ulbs.map((ulb) => [String(ulb._id), ulb]));

    return new Map(
      exempt.map(({ ulbId, formIds }) => {
        const ulb = ulbById.get(ulbId);
        return [
          ulbId,
          {
            constitutedOn: ulb?.dateOfConstitution?.toISOString() ?? null,
            gazetteNumber: ulb?.gazetteNotificationNumber?.trim() || null,
            // By form id, so both pages list them in one order.
            forms: [...new Set(formIds)].sort((a, b) => a - b).map(getFormLabel),
            document: this.toDocument(ulb?.gazetteNotificationFile),
          },
        ];
      }),
    );
  }

  private toDocument(file: GazetteFile | null | undefined): AutoExemptionDetails['document'] {
    const path = file?.path || file?.fileUrl;
    if (!path) return null;
    return {
      name: file?.originalName || file?.fileName || file?.name || 'Gazette notification',
      url: this.fileTokenService.signFileUrlForSession(path, 'inline'),
    };
  }
}
