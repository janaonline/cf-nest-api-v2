import { Injectable } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model, PipelineStage, Types } from 'mongoose';
import { FORM_STATUS, getFormStatusLabel, type FormStatusType } from 'src/common/constants/form-status.constants';
import { escapeRegex } from 'src/common/utils/regex.util';
import { UlbEligibilityService } from 'src/module/ulb-eligibility/ulb-eligibility.service';
import { AdminWorkflowConfigService } from 'src/module/xvi-fc/common/admin-workflow/admin-workflow-config.service';
import {
  discretionaryOverlayExpr,
  ExemptionResolverService,
  splitDiscretionaryByStatus,
  statusOrExemptionMatch,
  type DiscretionaryExemptionStatus,
  type DiscretionaryOverlayIds,
} from 'src/module/xvi-fc/common/services/exemption-resolver.service';
import type { UlbAccessInput } from 'src/module/xvi-fc/common/services/year-access.service';
import { SLB_FORM_ID, SlbForm, type SlbFormDocument } from 'src/schemas/xvi-fc/ulb/slb-form.schema';
import { State, type StateDocument } from 'src/schemas/state.schema';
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
  /** OR-ed with `status`: ULBs whose State exemption request shows with this status. */
  exemptionStatus?: DiscretionaryExemptionStatus[];
  sortField?: SlbSubmissionsSortField;
  sortDirection?: 'asc' | 'desc';
  page: number;
  pageSize: number;
}

export interface SlbSubmissionRow {
  ulbId: Types.ObjectId;
  /** The ULB's State (from the ULB, not the form). */
  stateId: Types.ObjectId | null;
  ulbCode: string;
  censusCode: string;
  ulbName: string;
  formStatus: FormStatusType;
  formStatusLabel: string;
  lastUpdatedAt: Date | null;
  slbFormId: Types.ObjectId | null;
  /** The ULB's owning ADC (null = the State DMA), for `attachAdcOwnership`. */
  adcId: Types.ObjectId | null;
  /** The State's discretionary exemption for this ULB's SLB, if shown (display only). */
  exemptionStatus: DiscretionaryExemptionStatus | null;
}

export interface SlbSubmissionsList {
  total: number;
  page: number;
  pageSize: number;
  rows: SlbSubmissionRow[];
  /** Rows with an exemption shown are counted in `exemptionCounts`, not under their real status. */
  counts: Record<FormStatusType, number>;
  exemptionCounts: Record<DiscretionaryExemptionStatus, number>;
  statusLabels: Record<number, string>;
}

/** One SLB document matched by `listForStatuses`. */
export interface SlbStatusMatch {
  formId: Types.ObjectId;
  ulbId: Types.ObjectId;
  ulbName: string;
  /** censusCode || sbCode, as on the list rows. */
  censusCode: string;
  stateId: Types.ObjectId | null;
  yearId: Types.ObjectId;
  status: number;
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
  state?: Types.ObjectId | null;
  adc?: Types.ObjectId | null;
};

/** Statuses a ULB can have without an SLB document; every other status exists only as a real document. */
const ULB_DERIVED_STATUSES: ReadonlySet<number> = new Set([FORM_STATUS.NOT_STARTED, FORM_STATUS.EXEMPTED_ACKNOWLEDGED]);
const COUNTED_STATUSES = Object.values(FORM_STATUS).filter(
  (status): status is FormStatusType => status !== FORM_STATUS.NO_STATUS,
);
/** Excludes exemption stubs: a stub may be stale, so those ULBs get the live exemption check instead. */
const NOT_A_STUB = { isExemptionStub: { $ne: true } };

/**
 * The ULBs in the XVI-FC grants: active, an eligible type (no Cantonment Boards) and not in a UT, optionally of one
 * State. A UT `stateId` matches nothing. `$nin` also matches a ULB with no `state`, as before.
 */
function ulbScope(
  stateId: Types.ObjectId | null,
  ineligibleTypeIds: Types.ObjectId[],
  utStateIds: Types.ObjectId[],
): Record<string, unknown> {
  const notUt = utStateIds.length ? { $nin: utStateIds } : null;
  const state = stateId ? (notUt ? { $eq: stateId, ...notUt } : stateId) : notUt;
  return {
    isActive: true,
    ...(ineligibleTypeIds.length ? { ulbType: { $nin: ineligibleTypeIds } } : {}),
    ...(state ? { state } : {}),
  };
}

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
    @InjectModel(State.name) private readonly stateModel: Model<StateDocument>,
    private readonly ulbEligibilityService: UlbEligibilityService,
    private readonly exemptionResolverService: ExemptionResolverService,
    private readonly adminWorkflowConfig: AdminWorkflowConfigService,
  ) {}

  async list(query: SlbSubmissionsListQuery): Promise<SlbSubmissionsList> {
    const yearOid = new Types.ObjectId(query.designYearId);
    const statuses = query.status?.length ? [...new Set(query.status)] : null;
    const exemptionStatuses = query.exemptionStatus?.length ? [...new Set(query.exemptionStatus)] : null;
    const search = query.search?.trim() || null;

    const [ineligibleTypeIds, utStateIds, yearDoc, statusLabels] = await Promise.all([
      this.ulbEligibilityService.getIneligibleUlbTypeIds('XVIFC'),
      this.utStateIds(),
      this.yearModel.findById(yearOid, { year: 1 }).lean<YearDoc>().exec(),
      this.adminWorkflowConfig.getStatusLabels(SLB_FORM_ID, query.designYearId),
    ]);

    const scope: Record<string, unknown> = {
      ...ulbScope(query.stateId, ineligibleTypeIds, utStateIds),
      ...(query.adcId ? { adc: query.adcId } : {}),
    };
    if (search) {
      const regex = new RegExp(escapeRegex(search), 'i');
      // The rows show censusCode || sbCode, so both are searchable, as are the name and the ULB code.
      scope.$or = [{ name: regex }, { code: regex }, { censusCode: regex }, { sbCode: regex }];
    }

    const [eligibleTotal, formUlbFilter, exemptIds, discretionaryIds] = await Promise.all([
      this.ulbModel.countDocuments(scope).exec(),
      this.buildFormUlbFilter(
        scope,
        search !== null || query.stateId !== null || !!query.adcId,
        ineligibleTypeIds,
        utStateIds,
      ),
      yearDoc ? this.resolveExemptUlbIds(scope, yearDoc) : Promise.resolve<Types.ObjectId[]>([]),
      this.resolveDiscretionaryIds(scope, yearOid, query.stateId),
    ]);

    const formMatch = { year: yearOid, ...NOT_A_STUB, ...formUlbFilter };
    const pageFromForms =
      query.sortField === 'lastUpdatedAt' &&
      statuses !== null &&
      exemptionStatuses === null &&
      statuses.every((s) => !ULB_DERIVED_STATUSES.has(s));

    const [formCounts, exemptWithForm, rawRows, overlaidRealStatus] = await Promise.all([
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
        ? this.pageFromForms(query, formMatch, statuses, discretionaryIds)
        : this.pageFromUlbs(query, scope, yearOid, exemptIds, statuses, exemptionStatuses, discretionaryIds),
      this.realStatusOf(discretionaryIds, yearOid, exemptIds),
    ]);

    const counts = this.buildCounts(formCounts, eligibleTotal, exemptIds.length - exemptWithForm.length);
    const exemptionCounts = this.moveOverlaidCounts(counts, discretionaryIds, overlaidRealStatus);
    const total =
      statuses || exemptionStatuses
        ? (statuses ?? []).reduce((sum, s) => sum + (counts[s as FormStatusType] ?? 0), 0) +
          (exemptionStatuses ?? []).reduce((sum, e) => sum + exemptionCounts[e], 0)
        : eligibleTotal;
    const rows = rawRows.map((row) => ({
      ...row,
      formStatusLabel: statusLabels[row.formStatus] ?? getFormStatusLabel(row.formStatus),
    }));

    return { total, page: query.page, pageSize: query.pageSize, rows, counts, exemptionCounts, statusLabels };
  }

  /** The State's discretionary SLB requests for this year, limited to the ULBs in scope. */
  private async resolveDiscretionaryIds(
    scope: Record<string, unknown>,
    yearOid: Types.ObjectId,
    stateId: Types.ObjectId | null,
  ): Promise<DiscretionaryOverlayIds> {
    const entries = await this.exemptionResolverService.resolveDiscretionaryForYear(yearOid, SLB_FORM_ID, stateId);
    if (!entries.size) return { pending: [], approved: [], rejected: [] };
    const inScope = await this.ulbModel
      .find({ $and: [scope, { _id: { $in: [...entries.keys()].map((id) => new Types.ObjectId(id)) } }] }, { _id: 1 })
      .lean<{ _id: Types.ObjectId }[]>()
      .exec();
    const keep = new Set(inScope.map((u) => String(u._id)));
    return splitDiscretionaryByStatus(new Map([...entries].filter(([ulbId]) => keep.has(ulbId))));
  }

  /** Each ULB with a discretionary request: its real status (document, else 12 if auto-exempt, else 1). */
  private async realStatusOf(
    ids: DiscretionaryOverlayIds,
    yearOid: Types.ObjectId,
    exemptIds: Types.ObjectId[],
  ): Promise<Map<string, number>> {
    const all = [...ids.pending, ...ids.approved, ...ids.rejected];
    if (!all.length) return new Map();
    const forms = await this.formModel
      .find({ year: yearOid, ...NOT_A_STUB, ulb: { $in: all } }, { ulb: 1, currentFormStatus: 1 })
      .lean<{ ulb: Types.ObjectId; currentFormStatus: number }[]>()
      .exec();
    const byUlb = new Map(forms.map((f) => [String(f.ulb), f.currentFormStatus]));
    const exempt = new Set(exemptIds.map(String));
    return new Map(
      all.map((id) => [
        String(id),
        byUlb.get(String(id)) ?? (exempt.has(String(id)) ? FORM_STATUS.EXEMPTED_ACKNOWLEDGED : FORM_STATUS.NOT_STARTED),
      ]),
    );
  }

  /**
   * Moves each ULB whose exemption shows (pending, approved, or rejected while Not Started) out of its
   * real-status count into `exemptionCounts`, matching the rows' overlay.
   */
  private moveOverlaidCounts(
    counts: Record<FormStatusType, number>,
    ids: DiscretionaryOverlayIds,
    realStatus: Map<string, number>,
  ): Record<DiscretionaryExemptionStatus, number> {
    const exemptionCounts: Record<DiscretionaryExemptionStatus, number> = { PENDING: 0, APPROVED: 0, REJECTED: 0 };
    const move = (id: Types.ObjectId, to: DiscretionaryExemptionStatus): void => {
      const real = realStatus.get(String(id)) as FormStatusType | undefined;
      if (real === undefined) return;
      counts[real] = Math.max(0, (counts[real] ?? 0) - 1);
      exemptionCounts[to] += 1;
    };
    ids.pending.forEach((id) => move(id, 'PENDING'));
    ids.approved.forEach((id) => move(id, 'APPROVED'));
    ids.rejected
      .filter((id) => realStatus.get(String(id)) === FORM_STATUS.NOT_STARTED)
      .forEach((id) => move(id, 'REJECTED'));
    return exemptionCounts;
  }

  /**
   * Every SLB document of one State at the given statuses, within this list's ULB scope (`ulbScope`, not a stub), so
   * the count matches that State's tile. Sorted by ULB name. Backs the admin's State-wide preview.
   */
  async listForStatuses(query: {
    designYearId: string;
    stateId: Types.ObjectId;
    statuses: number[];
  }): Promise<SlbStatusMatch[]> {
    const [ineligibleTypeIds, utStateIds] = await Promise.all([
      this.ulbEligibilityService.getIneligibleUlbTypeIds('XVIFC'),
      this.utStateIds(),
    ]);
    // The State's ULBs in scope, read once: they restrict the forms (never the form's own `state`) and name the rows.
    const ulbs = await this.ulbModel
      .find(ulbScope(query.stateId, ineligibleTypeIds, utStateIds), { name: 1, censusCode: 1, sbCode: 1 })
      .lean<PageUlbDoc[]>()
      .exec();
    if (!ulbs.length) return [];

    const forms = await this.formModel
      .find(
        {
          year: new Types.ObjectId(query.designYearId),
          ...NOT_A_STUB,
          isDeleted: { $ne: true },
          ulb: { $in: ulbs.map((u) => u._id) },
          currentFormStatus: { $in: query.statuses },
        },
        { ulb: 1, state: 1, year: 1, currentFormStatus: 1 },
      )
      .lean<
        {
          _id: Types.ObjectId;
          ulb: Types.ObjectId;
          state?: Types.ObjectId | null;
          year: Types.ObjectId;
          currentFormStatus: number;
        }[]
      >()
      .exec();

    const ulbById = new Map(ulbs.map((u) => [String(u._id), u]));
    return forms
      .map((form) => {
        const ulb = ulbById.get(String(form.ulb));
        return {
          formId: form._id,
          ulbId: form.ulb,
          ulbName: ulb?.name ?? '',
          censusCode: ulb?.censusCode || ulb?.sbCode || '',
          // The form's own State, as the return itself uses for the lock check; else the ULB's.
          stateId: form.state ?? query.stateId,
          yearId: form.year,
          status: form.currentFormStatus,
        };
      })
      .sort((a, b) => a.ulbName.localeCompare(b.ulbName));
  }

  /**
   * Restricts SLB documents to the ULBs in scope without joining them. With a search, a State or an ADC the in-scope
   * ULBs are few (a State has under 800), so `$in`; across all States the inactive, ineligible and UT ULBs are few, so
   * `$nin`. Never the form's own `state`: forms saved before that field may not have it.
   */
  private async buildFormUlbFilter(
    scope: Record<string, unknown>,
    narrowed: boolean,
    ineligibleTypeIds: Types.ObjectId[],
    utStateIds: Types.ObjectId[],
  ): Promise<Record<string, unknown>> {
    if (narrowed) {
      const matched = await this.ulbModel.find(scope, { _id: 1 }).lean<{ _id: Types.ObjectId }[]>().exec();
      return { ulb: { $in: matched.map((u) => u._id) } };
    }
    // The complement of `ulbScope` without a State.
    const excluded = await this.ulbModel
      .find(
        {
          $or: [
            { isActive: { $ne: true } },
            ...(ineligibleTypeIds.length ? [{ ulbType: { $in: ineligibleTypeIds } }] : []),
            ...(utStateIds.length ? [{ state: { $in: utStateIds } }] : []),
          ],
        },
        { _id: 1 },
      )
      .lean<{ _id: Types.ObjectId }[]>()
      .exec();
    return excluded.length ? { ulb: { $nin: excluded.map((u) => u._id) } } : {};
  }

  /** UTs are outside the XVI-FC grants, like Cantonment Boards. */
  private async utStateIds(): Promise<Types.ObjectId[]> {
    const uts = await this.stateModel.find({ isUT: true }, { _id: 1 }).lean<{ _id: Types.ObjectId }[]>().exec();
    return uts.map((s) => s._id);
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
    discretionaryIds: DiscretionaryOverlayIds,
  ): Promise<RawRow[]> {
    const dir = sortDirection(query);
    // A pending or approved exemption shows in place of the real status, so those ULBs are not real-status rows.
    const overlaid = [...discretionaryIds.pending, ...discretionaryIds.approved];
    const forms = await this.formModel
      .find(
        {
          ...(overlaid.length ? { $and: [formMatch, { ulb: { $nin: overlaid } }] } : formMatch),
          currentFormStatus: { $in: statuses },
        },
        { ulb: 1, currentFormStatus: 1, updatedAt: 1 },
      )
      .sort({ updatedAt: dir, _id: dir })
      .skip((query.page - 1) * query.pageSize)
      .limit(query.pageSize)
      .lean<PageFormDoc[]>()
      .exec();
    if (!forms.length) return [];

    const ulbs = await this.ulbModel
      .find({ _id: { $in: forms.map((f) => f.ulb) } }, { name: 1, code: 1, censusCode: 1, sbCode: 1, state: 1, adc: 1 })
      .lean<PageUlbDoc[]>()
      .exec();
    const ulbById = new Map(ulbs.map((u) => [String(u._id), u]));
    return forms.map((form) => {
      const ulb = ulbById.get(String(form.ulb));
      return {
        ulbId: form.ulb,
        stateId: ulb?.state ?? null,
        ulbCode: ulb?.code ?? '',
        censusCode: ulb?.censusCode || ulb?.sbCode || '',
        ulbName: ulb?.name ?? '',
        formStatus: form.currentFormStatus,
        lastUpdatedAt: form.updatedAt ?? null,
        slbFormId: form._id,
        adcId: ulb?.adc ?? null,
        exemptionStatus: null,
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
    exemptionStatuses: DiscretionaryExemptionStatus[] | null,
    discretionaryIds: DiscretionaryOverlayIds,
  ): Promise<RawRow[]> {
    const filter = statusOrExemptionMatch(statuses, exemptionStatuses);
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
          stateId: { $ifNull: ['$state', null] },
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
      { $set: { exemptionStatus: discretionaryOverlayExpr(discretionaryIds, '$ulbId', '$formStatus') } },
      ...(filter ? [{ $match: filter }] : []),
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
