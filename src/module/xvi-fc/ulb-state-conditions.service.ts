import { Injectable } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { FilterQuery, Model, Types } from 'mongoose';
import { FORM_STATUS, getFormStatusKey } from 'src/common/constants/form-status.constants';
import { FormJsonService } from 'src/master/form-json/form-json.service';
import { DevolutionFormulaForm } from 'src/schemas/xvi-fc/state/devolution-formula-form.schema';
import { DevolutionFormulaRow } from 'src/schemas/xvi-fc/state/devolution-formula-row.schema';
import {
  ElectedUrbanLocalBodiesForm,
  EULB_FORM_TYPE,
} from 'src/schemas/xvi-fc/state/elected-urban-local-bodies-form.schema';
import { ElectedUrbanLocalBodiesRow } from 'src/schemas/xvi-fc/state/elected-urban-local-bodies-row.schema';
import {
  FC_UNSPENT_STATE_FORM_TYPE,
  XviFcUnspentStateForm,
} from 'src/schemas/xvi-fc/state/fc-unspent-state-form.schema';
import { XviFcUnspentStateFormRow } from 'src/schemas/xvi-fc/state/fc-unspent-state-form-row.schema';
import { XviFcGtc } from 'src/schemas/xvi-fc/state/gtc-form.schema';
import { SFC_FORM_ID, SFC_STATUS_FORM_TYPE, XviFcSfcStatus } from 'src/schemas/xvi-fc/state/sfc-status.schema';
import { ExemptionResolverService } from './common/services/exemption-resolver.service';
import {
  classifyRowExpiry,
  expiredLabel,
  readRowExpiryPolicy,
  resolveExpiryWindow,
  type RowExpiryPolicy,
} from './common/utils/row-expiry.util';
import { EULB_FORM_ID } from './state/elected-urban-local-bodies/constants/elected-urban-local-bodies.constants';
import { DF_FORM_TYPE } from './state/devolution-formula/constants/devolution-formula.constants';
import { resolveSfcExemptionStatus } from './state/claim-letter/helpers/claim-letter-sfc-exemption.helpers';
import {
  MOHUA_OVERVIEW_INSTALMENT,
  MOHUA_STATE_FORM_APPROVED_STATUSES,
} from './mohua/overview/mohua-overview.constants';

/**
 * State-form statuses that count as "approved by PMU": PMU approved it (under SO review, 15) or it went further (under
 * MoHUA review 5, acknowledged 7). An approved form's value reaches the ULB, but only once PMU has acted on all five
 * forms (see ULB_PMU_DECIDED_STATE_FORM_STATUSES). A whole-State SFC exemption (under review or approved) counts as SFC
 * approved.
 */
export const ULB_VISIBLE_STATE_FORM_STATUSES: readonly number[] = [...MOHUA_STATE_FORM_APPROVED_STATUSES];

/** Returned to the State for correction: by PMU (14), the SO (16) or MoHUA (6). */
export const ULB_RETURNED_STATE_FORM_STATUSES: readonly number[] = [
  FORM_STATUS.RETURNED_BY_PMU,
  FORM_STATUS.RETURNED_BY_SO,
  FORM_STATUS.RETURNED_BY_MOHUA,
];

/**
 * PMU has acted on the form: approved (or further) or returned. Until all five State forms (SFC, Elected Body,
 * Devolution, FC Unspent, GTC) are here, every row reads "Awaiting State Upload" and no value is sent; after that each
 * form shows its own outcome - its value if approved, `returned` (and `ineligible`) if not.
 */
export const ULB_PMU_DECIDED_STATE_FORM_STATUSES: readonly number[] = [
  ...ULB_VISIBLE_STATE_FORM_STATUSES,
  ...ULB_RETURNED_STATE_FORM_STATUSES,
];

/** Shown as the SFC value when the State is exempt from SFC rather than filing it. */
const SFC_EXEMPTED_VALUE = 'Exempted';

/** The ULB sees only whether it has a 14th FC unspent balance, never the amount the State filed. */
const FC_UNSPENT_YES = 'Yes';
const FC_UNSPENT_NO = 'No';

/** One State-supplied condition as the ULB sees it. `value`/`amount` are null unless `visible`. */
export interface UlbStateCondition {
  form_status: string;
  form_status_id: number;
  /** PMU has acted on all five State forms and approved this one. */
  visible: boolean;
  /** PMU has acted on all five State forms and this one went back to the State (14/16/6). */
  returned: boolean;
  /** `returned` and PMU ticked "Mark ineligible" (TS-1490). */
  ineligible: boolean;
  /** Text answer (SFC, Elected Body, FC Unspent Yes / No). */
  value: string | null;
  /** Whole rupees (ULB-wise allocation). */
  amount: number | null;
}

export interface UlbStateConditions {
  sfcStatus: UlbStateCondition;
  electedBody: UlbStateCondition;
  devolution: UlbStateCondition;
  fcUnspent: UlbStateCondition;
  /**
   * State forms PMU returned with "Mark ineligible" ticked (TS-1490), until the State resubmits (still at 14, or a
   * draft at 2). An exempt SFC Status is left out. Not gated by `visible`.
   */
  ineligibleForms: UlbIneligibleStateForm[];
}

/** One State form PMU marked ineligible, with PMU's remark; shown to every ULB of the State. */
export interface UlbIneligibleStateForm {
  formName: string;
  remarks: string | null;
}

/** Fields every State form carries for the "marked ineligible" notice. */
type IneligibleFields = { currentFormStatus?: number; markedIneligible?: boolean; rejectionRemarks?: string | null };
type LeanForm = IneligibleFields & { _id: Types.ObjectId; activeDatasetVersion?: number };
type LeanUnspentForm = LeanForm & { isFcUnspent?: boolean | null };
type LeanSfc = IneligibleFields & { data?: Record<string, unknown> };

const INELIGIBLE_FIELDS = 'markedIneligible rejectionRemarks';

/**
 * What the State has filed for one ULB — SFC, Elected Body, FC Unspent and the ULB-wise allocation —
 * for the ULB's "Conditions" page. Read-only; every row lookup is scoped to the one ULB so no other
 * ULB's figure is ever returned. Nothing shows until PMU has acted on all five State forms; then each
 * shows its own outcome (see ULB_PMU_DECIDED_STATE_FORM_STATUSES).
 */
@Injectable()
export class UlbStateConditionsService {
  constructor(
    @InjectModel(XviFcSfcStatus.name) private readonly sfcModel: Model<XviFcSfcStatus>,
    @InjectModel(ElectedUrbanLocalBodiesForm.name) private readonly ebFormModel: Model<ElectedUrbanLocalBodiesForm>,
    @InjectModel(ElectedUrbanLocalBodiesRow.name) private readonly ebRowModel: Model<ElectedUrbanLocalBodiesRow>,
    @InjectModel(DevolutionFormulaForm.name) private readonly dfFormModel: Model<DevolutionFormulaForm>,
    @InjectModel(DevolutionFormulaRow.name) private readonly dfRowModel: Model<DevolutionFormulaRow>,
    @InjectModel(XviFcUnspentStateForm.name) private readonly unspentFormModel: Model<XviFcUnspentStateForm>,
    @InjectModel(XviFcUnspentStateFormRow.name) private readonly unspentRowModel: Model<XviFcUnspentStateFormRow>,
    @InjectModel(XviFcGtc.name) private readonly gtcModel: Model<XviFcGtc>,
    private readonly formJsonService: FormJsonService,
    private readonly exemptionResolver: ExemptionResolverService,
  ) {}

  async resolve(stateId: Types.ObjectId, ulbId: Types.ObjectId, yearId: Types.ObjectId): Promise<UlbStateConditions> {
    const live = { state: stateId, year: yearId };
    const [sfcForm, ebForm, dfForm, unspentForm, gtcForm, sfcExemption] = await Promise.all([
      this.sfcModel
        .findOne({ ...live, formType: SFC_STATUS_FORM_TYPE, isActive: true, isDeleted: { $ne: true } })
        .select(`currentFormStatus data ${INELIGIBLE_FIELDS}`)
        .lean<LeanSfc>()
        .exec(),
      this.findForm(this.ebFormModel, { ...live, formType: EULB_FORM_TYPE, isActive: true, isDeleted: { $ne: true } }),
      this.findForm(this.dfFormModel, {
        ...live,
        installment: MOHUA_OVERVIEW_INSTALMENT,
        formType: DF_FORM_TYPE,
        isActive: true,
      }),
      this.unspentFormModel
        .findOne({ ...live, formType: FC_UNSPENT_STATE_FORM_TYPE, isDeleted: false })
        .select(`_id currentFormStatus isFcUnspent ${INELIGIBLE_FIELDS}`)
        .lean<LeanUnspentForm>()
        .exec(),
      this.findForm(this.gtcModel, {
        ...live,
        installment: MOHUA_OVERVIEW_INSTALMENT,
        isActive: true,
        isDeleted: { $ne: true },
      }),
      resolveSfcExemptionStatus(this.exemptionResolver, stateId, yearId),
    ]);

    const approved = (form: IneligibleFields | null) => inStatuses(ULB_VISIBLE_STATE_FORM_STATUSES, form);
    const decided = (form: IneligibleFields | null) => inStatuses(ULB_PMU_DECIDED_STATE_FORM_STATUSES, form);
    const sfcExempt = sfcExemption !== null;
    // Nothing shows until PMU has acted on every State form (SFC may be exempt instead); then each form on its own.
    const pmuDone =
      (decided(sfcForm) || sfcExempt) && decided(ebForm) && decided(dfForm) && decided(unspentForm) && decided(gtcForm);
    const show = (form: IneligibleFields | null) => pmuDone && approved(form);
    const withOutcome = (condition: UlbStateCondition, form: IneligibleFields | null): UlbStateCondition => {
      const returned = pmuDone && !condition.visible && inStatuses(ULB_RETURNED_STATE_FORM_STATUSES, form);
      return { ...condition, returned, ineligible: returned && isMarkedIneligible(form) };
    };

    const [sfcStatus, electedBody, devolution, fcUnspent] = await Promise.all([
      this.sfc(sfcForm, yearId, pmuDone && (approved(sfcForm) || sfcExempt), sfcExempt).then((c) =>
        withOutcome(c, sfcForm),
      ),
      this.electedBody(ebForm, ulbId, yearId, show(ebForm)).then((c) => withOutcome(c, ebForm)),
      this.devolution(dfForm, ulbId, show(dfForm)).then((c) => withOutcome(c, dfForm)),
      this.fcUnspent(unspentForm, ulbId, show(unspentForm)).then((c) => withOutcome(c, unspentForm)),
    ]);
    const ineligibleForms = (
      [
        ['SFC Status', sfcForm],
        ['Elected Body Status', ebForm],
        ['ULB-wise Allocation', dfForm],
        ['14th FC Unspent Balance', unspentForm],
        ['Grant Transfer Certificate', gtcForm],
      ] as const
    )
      // An approved or pending SFC exemption replaces the SFC answer, so its old return is no longer a warning.
      .filter(([formName, form]) => isMarkedIneligible(form) && !(formName === 'SFC Status' && sfcExempt))
      .map(([formName, form]) => ({ formName, remarks: form?.rejectionRemarks?.trim() || null }));

    return { sfcStatus, electedBody, devolution, fcUnspent, ineligibleForms };
  }

  private async sfc(
    form: LeanSfc | null,
    yearId: Types.ObjectId,
    visible: boolean,
    exempt: boolean,
  ): Promise<UlbStateCondition> {
    const condition = this.base(form?.currentFormStatus, visible);
    if (!visible) return condition;
    // An exempt State has no SFC answer to show (or one it filed before asking for the exemption).
    if (exempt && !approvedSfcAnswer(form)) return { ...condition, value: SFC_EXEMPTED_VALUE };

    const raw = form?.data?.['isActiveSfc'];
    return { ...condition, value: typeof raw === 'string' && raw ? await this.sfcLabel(yearId, raw) : null };
  }

  /** The stored answer is an option id; show its configured label, falling back to the id itself. */
  private async sfcLabel(yearId: Types.ObjectId, optionId: string): Promise<string> {
    try {
      const formJson = await this.formJsonService.findActiveByDesignYearAndFormId(String(yearId), SFC_FORM_ID);
      const field = formJson.data?.find((q) => q.key === 'isActiveSfc');
      const option = (field?.options as { id: string; label: string }[] | undefined)?.find((o) => o.id === optionId);
      return option?.label ?? optionId;
    } catch {
      return optionId;
    }
  }

  /** An ended term (formjson `rowExpiry`) reads "Expired (20 Dec 2026)" instead of the stored status. */
  private async electedBody(
    form: LeanForm | null,
    ulbId: Types.ObjectId,
    yearId: Types.ObjectId,
    visible: boolean,
  ): Promise<UlbStateCondition> {
    const condition = this.base(form?.currentFormStatus, visible);
    if (!form || !visible) return condition;

    const policy = await this.electedBodyExpiryPolicy(yearId);
    const row = await this.ebRowModel
      .findOne({ form: form._id, datasetVersion: form.activeDatasetVersion ?? 0, isActive: true, ulbId })
      .select(policy ? `electedBodyStatus rowStatus ${policy.dateField}` : 'electedBodyStatus')
      .lean<Record<string, unknown> & { electedBodyStatus?: string }>()
      .exec();
    const value = row?.electedBodyStatus || null;
    if (!value || !policy) return { ...condition, value };
    const expiry = classifyRowExpiry(
      value,
      row?.[policy.dateField],
      policy,
      resolveExpiryWindow(policy),
      row?.['rowStatus'],
    );
    return { ...condition, value: expiry.state === 'ENDED' ? expiredLabel(expiry.expiresOn) : value };
  }

  /** Null when the config can't be read: the stored status is shown as before. */
  private async electedBodyExpiryPolicy(yearId: Types.ObjectId): Promise<RowExpiryPolicy | null> {
    try {
      const formJson = await this.formJsonService.findActiveByDesignYearAndFormId(String(yearId), EULB_FORM_ID);
      return readRowExpiryPolicy(formJson.claimEligibility);
    } catch {
      return null;
    }
  }

  private async devolution(form: LeanForm | null, ulbId: Types.ObjectId, visible: boolean): Promise<UlbStateCondition> {
    const condition = this.base(form?.currentFormStatus, visible);
    if (!form || !visible) return condition;

    const row = await this.dfRowModel
      .findOne({ form: form._id, datasetVersion: form.activeDatasetVersion ?? 0, isActive: true, ulbId })
      .select('totalGrantAllocation')
      .lean<{ totalGrantAllocation?: number }>()
      .exec();
    return { ...condition, amount: typeof row?.totalGrantAllocation === 'number' ? row.totalGrantAllocation : null };
  }

  /**
   * Yes when the State declared an unspent balance (isFcUnspent) and listed this ULB with an amount above 0; No
   * otherwise (a nil declaration, the ULB not listed, or no amount). The amount itself is never sent to the ULB.
   */
  private async fcUnspent(
    form: LeanUnspentForm | null,
    ulbId: Types.ObjectId,
    visible: boolean,
  ): Promise<UlbStateCondition> {
    const condition = this.base(form?.currentFormStatus, visible);
    if (!form || !visible) return condition;
    if (form.isFcUnspent !== true) return { ...condition, value: FC_UNSPENT_NO };

    const row = await this.unspentRowModel
      .findOne({ form: form._id, isActive: true, ulbId })
      .select('unspentAmount')
      .lean<{ unspentAmount?: number | null }>()
      .exec();
    return { ...condition, value: (row?.unspentAmount ?? 0) > 0 ? FC_UNSPENT_YES : FC_UNSPENT_NO };
  }

  private findForm<T>(model: Model<T>, filter: FilterQuery<T>): Promise<LeanForm | null> {
    return model
      .findOne(filter)
      .select(`_id currentFormStatus activeDatasetVersion ${INELIGIBLE_FIELDS}`)
      .lean<LeanForm>()
      .exec();
  }

  /** Status fields plus `visible`; no form yet reads as NO_STATUS, i.e. "Awaiting State Upload". */
  private base(statusCode: number | undefined, visible: boolean): UlbStateCondition {
    const status = statusCode ?? FORM_STATUS.NO_STATUS;
    return {
      form_status: getFormStatusKey(status),
      form_status_id: status,
      visible,
      returned: false,
      ineligible: false,
      value: null,
      amount: null,
    };
  }
}

function inStatuses(statuses: readonly number[], form: IneligibleFields | null): boolean {
  return form?.currentFormStatus !== undefined && statuses.includes(form.currentFormStatus);
}

/**
 * PMU returned the form with "Mark ineligible" ticked and the State hasn't resubmitted yet: still at 14, or saved as a
 * draft (2). The flag is reset by PMU's next decision, so a draft with it set is always that return being revised.
 */
function isMarkedIneligible(form: IneligibleFields | null): boolean {
  return (
    form?.markedIneligible === true &&
    (form.currentFormStatus === FORM_STATUS.RETURNED_BY_PMU || form.currentFormStatus === FORM_STATUS.IN_PROGRESS)
  );
}

/** True when the State filed an SFC answer that PMU approved, so it can be shown rather than "Exempted". */
function approvedSfcAnswer(form: LeanSfc | null): boolean {
  return (
    form?.currentFormStatus !== undefined &&
    ULB_VISIBLE_STATE_FORM_STATUSES.includes(form.currentFormStatus) &&
    typeof form.data?.['isActiveSfc'] === 'string'
  );
}
