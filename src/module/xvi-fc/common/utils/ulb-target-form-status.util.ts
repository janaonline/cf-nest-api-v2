import type { Model, Types } from 'mongoose';
import type { XviFcDurDocument } from 'src/schemas/xvi-fc/dur.schema';
import { SLB_FORM_ID, SLB_FORM_TYPE, type SlbFormDocument } from 'src/schemas/xvi-fc/ulb/slb-form.schema';
import type { XviFcBankAccountDocument } from 'src/schemas/xvi-fc/ulb/xvi-fc-bank-account.schema';
import { DUR_FORM_ID } from 'src/module/xvi-fc/ulb/dur/constants/dur-form.constants';
import { BANK_ACCOUNT_FORM_ID } from 'src/module/xvi-fc/ulb/bank-account/constants/bank-account-form.constants';

/** Per-ULB exemption reasons decided by the ULB's own form (DUR, SLB, PFMS bank account). */
export const ULB_TARGET_FORM_IDS: readonly number[] = [DUR_FORM_ID, SLB_FORM_ID, BANK_ACCOUNT_FORM_ID];

export type UlbTargetFormModels = {
  dur: Model<XviFcDurDocument>;
  slb: Model<SlbFormDocument>;
  bankAccount: Model<XviFcBankAccountDocument>;
};

/**
 * `ulbId -> currentFormStatus` of each ULB's own form for `formId`; a ULB with no form is absent.
 * Shared by the State's filing check and MoHUA's decide-time check so both read the same documents.
 * PFMS is one record for all years (ONCE_EVER), so it is found by ULB alone, as the claim evaluator does.
 */
export async function findUlbTargetFormStatuses(
  models: UlbTargetFormModels,
  formId: number,
  ulbs: readonly Types.ObjectId[],
  year: Types.ObjectId,
): Promise<Map<string, number>> {
  if (ulbs.length === 0) return new Map();
  const ulb = { $in: [...ulbs] };
  const projection = { ulb: 1, currentFormStatus: 1 };
  type StatusDoc = { ulb: Types.ObjectId; currentFormStatus: number };

  let docs: StatusDoc[];
  if (formId === DUR_FORM_ID) {
    docs = await models.dur.find({ ulb, design_year: year }, projection).lean<StatusDoc[]>().exec();
  } else if (formId === SLB_FORM_ID) {
    docs = await models.slb
      .find({ ulb, year, formType: SLB_FORM_TYPE, isDeleted: false }, projection)
      .lean<StatusDoc[]>()
      .exec();
  } else if (formId === BANK_ACCOUNT_FORM_ID) {
    docs = await models.bankAccount.find({ ulb }, projection).lean<StatusDoc[]>().exec();
  } else {
    return new Map();
  }
  return new Map(docs.map((doc) => [String(doc.ulb), doc.currentFormStatus]));
}
