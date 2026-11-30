import { Injectable } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model, PipelineStage, Types } from 'mongoose';
import { FORM_STATUS, getFormStatusLabel, type FormStatusType } from 'src/common/constants/form-status.constants';
import { escapeRegex } from 'src/common/utils/regex.util';
import { UlbEligibilityService } from 'src/module/ulb-eligibility/ulb-eligibility.service';
import { AdminWorkflowConfigService } from 'src/module/xvi-fc/common/admin-workflow/admin-workflow-config.service';
import { ExemptionResolverService } from 'src/module/xvi-fc/common/services/exemption-resolver.service';
import type { UlbAccessInput } from 'src/module/xvi-fc/common/services/year-access.service';
import { SLB_FORM_ID, SlbForm, type SlbFormDocument } from 'src/schemas/xvi-fc/ulb/slb-form.schema';
import { Ulb, type UlbDocument } from 'src/schemas/ulb.schema';
import { Year } from 'src/schemas/year.schema';

export type SlbSubmissionsSortField = 'ulbName' | 'formStatus' | 'lastUpdatedAt';

export interface SlbSubmissionsListQuery {
  designYearId: string;
  /** Already scope-resolved: a STATE user's own state, or the admin's filter, or null for all. */
  stateId: Types.ObjectId | null;
  /** An ADC user's own ADC (only its ULBs are listed); null for everyone else. */
  adcId?: Types.ObjectId | null;
  search?: string;
  status?: number[];
  sortField?: SlbSubmissionsSortField;
  sortDirection?: 'asc' | 'desc';
  page: number;
  pageSize: number;
}

export interface SlbSubmissionRow {
  ulbId: Types.ObjectId;
  ulbCode: string;
  censusCode: string;
  ulbName: string;
  formStatus: FormStatusType;
  formStatusLabel: string;
  lastUpdatedAt: Date | null;
  slbFormId: Types.ObjectId | null;
  /** The ULB's owning ADC (null = the State DMA), for `attachAdcOwnership`. */
  adcId: Types.ObjectId | null;
}

export interface SlbSubmissionsList {
  total: number;
  page: number;
  pageSize: number;
  rows: SlbSubmissionRow[];
  counts: Record<FormStatusType, number>;
  statusLabels: Record<number, string>;
}

type RawRow = Omit<SlbSubmissionRow, 'formStatusLabel'>;
type YearDoc = { _id: Types.ObjectId; year: string };
type PageFormDoc = { _id: Types.ObjectId; ulb: Types.ObjectId; currentFormStatus: FormStatusType; updatedAt?: Date };
type PageUlbDoc = {
  _id: Types.ObjectId;
  name?: string;
  code?: string;
  censusCode?: string | null;
  sbCode?: string;
  adc?: Types.ObjectId | null;
};

/** Statuses a ULB can have without an SLB document; every other status exists only as a real document. */
const ULB_DERIVED_STATUSES: ReadonlySet<number> = new Set([FORM_STATUS.NOT_STARTED, FORM_STATUS.EXEMPTED_ACKNOWLEDGED]);
const COUNTED_STATUSES = Object.values(FORM_STATUS).filter(
  (status): status is FormStatusType => status !== FORM_STATUS.NO_STATUS,
);
/** Excludes exemption stubs: a stub may be stale, so those ULBs get the live exemption check instead. */
const NOT_A_STUB = { isExemptionStub: { $ne: true } };

/** One default for both paging paths: newest first by last update, A-Z otherwise. */
function sortDirection(query: SlbSubmissionsListQuery): 1 | -1 {
  const direction = query.sortDirection ?? (query.sortField === 'lastUpdatedAt' ? 'desc' : 'asc');
  return direction === 'desc' ? -1 : 1;
}

/**
 * The ULB-wise SLB list behind the State's ULB Submissions page and the Portal Admin's. Rows are paged in one of two
 * ways (see ulb/slb/CLAUDE.md "ULB-wise list"): sorted by last update with only document statuses selected, it pages
 * the SLB documents and then reads just that page's ULBs; otherwise it starts from the ULBs with an indexed join.
 * Tile counts come from one grouped query on the documents plus a ULB count, never from the full join.
 */
@Injectable()
export class SlbSubmissionsListService {
  constructor(
    @InjectModel(SlbForm.name) private readonly formModel: Model<SlbFormDocument>,
    @InjectModel(Ulb.name) private readonly ulbModel: Model<UlbDocument>,
    @InjectModel(Year.name) private readonly yearModel: Model<Year>,
    private readonly ulbEligibilityService: UlbEligibilityService,
    private readonly exemptionResolverService: ExemptionResolverService,
    private readonly adminWorkflowConfig: AdminWorkflowConfigService,
  ) {}

  async list(query: SlbSubmissionsListQuery): Promise<SlbSubmissionsList> {
    const yearOid = new Types.ObjectId(query.designYearId);
    const statuses = query.status?.length ? [...new Set(query.status)] : null;
    const search = query.search?.trim() || null;

    const [ineligibleTypeIds, yearDoc, statusLabels] = await Promise.all([
      this.ulbEligibilityService.getIneligibleUlbTypeIds('XVIFC'),
      this.yearModel.findById(yearOid, { year: 1 }).lean<YearDoc>().exec(),
      this.adminWorkflowConfig.getStatusLabels(SLB_FORM_ID, query.designYearId),
    ]);

    const scope: Record<string, unknown> = {
      isActive: true,
      ...(ineligibleTypeIds.length ? { ulbType: { $nin: ineligibleTypeIds } } : {}),
      ...(query.stateId ? { state: query.stateId } : {}),
      ...(query.adcId ? { adc: query.adcId } : {}),
    };
    if (search) {
      const regex = new RegExp(escapeRegex(search), 'i');
      // The rows show censusCode || sbCode, so both are searchable, as are the name and the ULB code.
      scope.$or = [{ name: regex }, { code: regex }, { censusCode: regex }, { sbCode: regex }];
    }

    const [eligibleTotal, formUlbFilter, exemptIds] = await Promise.all([
      this.ulbModel.countDocuments(scope).exec(),
      this.buildFormUlbFilter(scope, search !== null || !!query.adcId, query.stateId, ineligibleTypeIds),
      yearDoc ? this.resolveExemptUlbIds(scope, yearDoc) : Promise.resolve<Types.ObjectId[]>([]),
    ]);

    const formMatch = { year: yearOid, ...NOT_A_STUB, ...formUlbFilter };
    const pageFromForms =
      query.sortField === 'lastUpdatedAt' && statuses !== null && statuses.every((s) => !ULB_DERIVED_STATUSES.has(s));

    const [formCounts, exemptWithForm, rawRows] = await Promise.all([
      this.formModel
        .aggregate<{
          _id: number;
          count: number;
        }>([{ $match: formMatch }, { $group: { _id: '$currentFormStatus', count: { $sum: 1 } } }])
        .exec(),
      exemptIds.length
        ? this.formModel.distinct('ulb', { year: yearOid, ...NOT_A_STUB, ulb: { $in: exemptIds } }).exec()
        : Promise.resolve([]),
      pageFromForms
        ? this.pageFromForms(query, formMatch, statuses)
        : this.pageFromUlbs(query, scope, yearOid, exemptIds, statuses),
    ]);

    const counts = this.buildCounts(formCounts, eligibleTotal, exemptIds.length - exemptWithForm.length);
    const total = statuses ? statuses.reduce((sum, s) => sum + (counts[s as FormStatusType] ?? 0), 0) : eligibleTotal;
    const rows = rawRows.map((row) => ({
      ...row,
      formStatusLabel: statusLabels[row.formStatus] ?? getFormStatusLabel(row.formStatus),
    }));

    return { total, page: query.page, pageSize: query.pageSize, rows, counts, statusLabels };
  }

  /**
   * Restricts SLB documents to the ULBs in scope without joining them. With a search or an ADC the matched ids are
   * few, so `$in`; otherwise the inactive and ineligible ULBs (the only ones scope drops besides state) are few, so
   * `$nin`.
   */
  private async buildFormUlbFilter(
    scope: Record<string, unknown>,
    narrowed: boolean,
    stateId: Types.ObjectId | null,
    ineligibleTypeIds: Types.ObjectId[],
  ): Promise<Record<string, unknown>> {
    if (narrowed) {
      const matched = await this.ulbModel.find(scope, { _id: 1 }).lean<{ _id: Types.ObjectId }[]>().exec();
      return { ulb: { $in: matched.map((u) => u._id) } };
    }
    const excluded = await this.ulbModel
      .find(
        {
          ...(stateId ? { state: stateId } : {}),
          $or: [
            { isActive: { $ne: true } },
            ...(ineligibleTypeIds.length ? [{ ulbType: { $in: ineligibleTypeIds } }] : []),
          ],
        },
        { _id: 1 },
      )
      .lean<{ _id: Types.ObjectId }[]>()
      .exec();
    return {
      ...(stateId ? { state: stateId } : {}),
      ...(excluded.length ? { ulb: { $nin: excluded.map((u) => u._id) } } : {}),
    };
  }

  /** Only a ULB with a start year (or a materialised entry naming SLB) can be exempt, so only those are read. */
  private async resolveExemptUlbIds(scope: Record<string, unknown>, yearDoc: YearDoc): Promise<Types.ObjectId[]> {
    const candidates = await this.ulbModel
      .find(
        {
          $and: [
            scope,
            {
              $or: [{ startYear: { $ne: null } }, { [`yearAccess.${yearDoc.year}.disabledFormIds`]: SLB_FORM_ID }],
            },
          ],
        },
        { startYear: 1, yearAccess: 1 },
      )
      .lean<UlbAccessInput[]>()
      .exec();
    if (!candidates.length) return [];
    const resolution = await this.exemptionResolverService.resolveBulk(candidates, yearDoc, SLB_FORM_ID);
    return candidates
      .filter((ulb) => resolution.get(String(ulb._id))?.exempted)
      .map((ulb) => ulb._id as Types.ObjectId);
  }

  /** Pages the SLB documents on the `{ year, currentFormStatus, updatedAt, _id }` index, then reads only that page's ULBs. */
  private async pageFromForms(
    query: SlbSubmissionsListQuery,
    formMatch: Record<string, unknown>,
    statuses: number[],
  ): Promise<RawRow[]> {
    const dir = sortDirection(query);
    const forms = await this.formModel
      .find({ ...formMatch, currentFormStatus: { $in: statuses } }, { ulb: 1, currentFormStatus: 1, updatedAt: 1 })
      .sort({ updatedAt: dir, _id: dir })
      .skip((query.page - 1) * query.pageSize)
      .limit(query.pageSize)
      .lean<PageFormDoc[]>()
      .exec();
    if (!forms.length) return [];

    const ulbs = await this.ulbModel
      .find({ _id: { $in: forms.map((f) => f.ulb) } }, { name: 1, code: 1, censusCode: 1, sbCode: 1, adc: 1 })
      .lean<PageUlbDoc[]>()
      .exec();
    const ulbById = new Map(ulbs.map((u) => [String(u._id), u]));
    return forms.map((form) => {
      const ulb = ulbById.get(String(form.ulb));
      return {
        ulbId: form.ulb,
        ulbCode: ulb?.code ?? '',
        censusCode: ulb?.censusCode || ulb?.sbCode || '',
        ulbName: ulb?.name ?? '',
        formStatus: form.currentFormStatus,
        lastUpdatedAt: form.updatedAt ?? null,
        slbFormId: form._id,
        adcId: ulb?.adc ?? null,
      };
    });
  }

  /**
   * Starts from the ULBs in scope (needed for Not Started and Exempted, which may have no document). The join is an
   * indexed equality on `ulb` returning only this year's non-stub document with two fields, and rows are projected
   * before the sort, so no SLB `data` is held in memory.
   */
  private async pageFromUlbs(
    query: SlbSubmissionsListQuery,
    scope: Record<string, unknown>,
    yearOid: Types.ObjectId,
    exemptIds: Types.ObjectId[],
    statuses: number[] | null,
  ): Promise<RawRow[]> {
    const dir = sortDirection(query);
    const sortField = query.sortField ?? 'ulbName';
    const sort: Record<string, 1 | -1> =
      sortField === 'formStatus'
        ? { formStatus: dir, ulbName: 1, ulbId: 1 }
        : sortField === 'lastUpdatedAt'
          ? // No-document rows have no date: they sort after the dated ones (descending), then A-Z.
            { lastUpdatedAt: dir, ulbName: 1, ulbId: 1 }
          : { ulbName: dir, ulbId: 1 };

    const pipeline: PipelineStage[] = [
      { $match: scope },
      {
        $lookup: {
          from: 'xvifc_slb_forms',
          localField: '_id',
          foreignField: 'ulb',
          pipeline: [
            { $match: { year: yearOid, ...NOT_A_STUB } },
            { $project: { currentFormStatus: 1, updatedAt: 1 } },
          ],
          as: 'slbForm',
        },
      },
      { $set: { slbForm: { $first: '$slbForm' } } },
      {
        $project: {
          _id: 0,
          ulbId: '$_id',
          ulbCode: '$code',
          // censusCode || sbCode: an empty census code falls back too, not only a missing one.
          censusCode: {
            $cond: [{ $eq: [{ $ifNull: ['$censusCode', ''] }, ''] }, { $ifNull: ['$sbCode', ''] }, '$censusCode'],
          },
          ulbName: '$name',
          formStatus: {
            $ifNull: [
              '$slbForm.currentFormStatus',
              { $cond: [{ $in: ['$_id', exemptIds] }, FORM_STATUS.EXEMPTED_ACKNOWLEDGED, FORM_STATUS.NOT_STARTED] },
            ],
          },
          lastUpdatedAt: { $ifNull: ['$slbForm.updatedAt', null] },
          slbFormId: { $ifNull: ['$slbForm._id', null] },
          adcId: { $ifNull: ['$adc', null] },
        },
      },
      ...(statuses ? [{ $match: { formStatus: { $in: statuses } } }] : []),
      { $sort: sort },
      { $skip: (query.page - 1) * query.pageSize },
      { $limit: query.pageSize },
    ];
    return this.ulbModel.aggregate<RawRow>(pipeline).exec();
  }

  /**
   * Document statuses come straight from the grouped query. Exempt ULBs without a real document are Exempted, and
   * every other ULB in scope without one is Not Started. Clamped at 0 in case a document's ULB is missing.
   */
  private buildCounts(
    formCounts: { _id: number; count: number }[],
    eligibleTotal: number,
    exemptNoForm: number,
  ): Record<FormStatusType, number> {
    const byStatus = new Map(formCounts.map((c) => [c._id, c.count]));
    const withForm = formCounts.reduce((sum, c) => sum + c.count, 0);
    const counts = Object.fromEntries(COUNTED_STATUSES.map((s) => [s, byStatus.get(s) ?? 0])) as Record<
      FormStatusType,
      number
    >;
    counts[FORM_STATUS.EXEMPTED_ACKNOWLEDGED] += exemptNoForm;
    counts[FORM_STATUS.NOT_STARTED] += Math.max(0, eligibleTotal - withForm - exemptNoForm);
    return counts;
  }
}
