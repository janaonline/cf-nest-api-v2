import { Injectable } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model, PipelineStage, Types } from 'mongoose';
import { FORM_STATUS } from 'src/common/constants/form-status.constants';
import { escapeRegex } from 'src/common/utils/regex.util';
import { UlbEligibilityService } from 'src/module/ulb-eligibility/ulb-eligibility.service';
import { UlbClaimLockService } from 'src/module/xvi-fc/common/services/ulb-claim-lock.service';
import { getNationalUlbStatusLabel } from 'src/module/xvi-fc/common/ulb-form-workflow/ulb-form-workflow.constants';
import type { UlbFormWorkflowAdapter } from 'src/module/xvi-fc/common/ulb-form-workflow/ulb-form-workflow.types';
import { State, type StateDocument } from 'src/schemas/state.schema';
import { Ulb, type UlbDocument } from 'src/schemas/ulb.schema';
import {
  XviFcEligibilityExemption,
  type XviFcEligibilityExemptionDocument,
} from 'src/schemas/xvi-fc/state/xvi-fc-eligibility-exemption.schema';
import type { UlbFormsPmuSelectAllDto, UlbFormsPmuWorklistQueryDto } from '../dto/ulb-forms-pmu.dto';

const SORT_FIELDS = {
  ulbName: 'u.name',
  stateName: 'stateRank',
  stateApprovedAt: 'stateApprovedAt',
  pmuDecidedAt: 'pmuDecidedAt',
} as const;

const DATE_SORTS: ReadonlySet<string> = new Set(['stateApprovedAt', 'pmuDecidedAt']);

const EXEMPTION_LABELS: Readonly<Record<number, string>> = {
  [FORM_STATUS.UNDER_REVIEW_BY_MOHUA]: 'Exemption Under Review',
  [FORM_STATUS.RETURNED_BY_MOHUA]: 'Exemption Rejected',
  [FORM_STATUS.SUBMISSION_ACKNOWLEDGED_BY_MOHUA]: 'Exemption Approved',
};

function rowStatusLabel(row: Pick<WorklistRow, 'status' | 'exemptionStatus'>): string {
  if (row.exemptionStatus !== null) return EXEMPTION_LABELS[row.exemptionStatus] ?? 'Exemption';
  if (row.status === FORM_STATUS.EXEMPTED_ACKNOWLEDGED) return 'Exempted (Auto)';
  return getNationalUlbStatusLabel(row.status ?? FORM_STATUS.NOT_STARTED);
}

const NAME_JOINS: PipelineStage.FacetPipelineStage[] = [
  {
    $lookup: {
      from: 'ulbs',
      localField: 'ulb',
      foreignField: '_id',
      as: 'u',
      pipeline: [{ $project: { name: 1, code: 1, censusCode: 1, sbCode: 1 } }],
    },
  },
  { $unwind: { path: '$u', preserveNullAndEmptyArrays: true } },
  {
    $lookup: {
      from: 'states',
      localField: 'state',
      foreignField: '_id',
      as: 's',
      pipeline: [{ $project: { name: 1 } }],
    },
  },
  { $addFields: { stateName: { $first: '$s.name' } } },
];

interface WorklistRow {
  /** A form's id, or `<requestId>_<formId>` for an exemption request. */
  _id: Types.ObjectId | string;
  ulb: Types.ObjectId;
  state: Types.ObjectId;
  status: number | null;
  exemptionStatus: number | null;
  ulbName: string;
  ulbCode: string | null;
  censusCode: string | null;
  sbCode: string | null;
  stateName: string | null;
  stateApprovedAt: Date | null;
  pmuDecidedAt: Date | null;
}

/** The PMU ULB-form worklist: one row per form, active and grant-eligible ULBs only (as the State lists). */
@Injectable()
export class UlbFormsPmuWorklistService {
  constructor(
    @InjectModel(Ulb.name) private readonly ulbModel: Model<UlbDocument>,
    @InjectModel(State.name) private readonly stateModel: Model<StateDocument>,
    @InjectModel(XviFcEligibilityExemption.name)
    private readonly exemptionModel: Model<XviFcEligibilityExemptionDocument>,
    private readonly eligibility: UlbEligibilityService,
    private readonly claimLocks: UlbClaimLockService,
  ) {}

  async list(adapter: UlbFormWorkflowAdapter, yearId: string, dto: UlbFormsPmuWorklistQueryDto) {
    // Taken before the reads: a bulk approve sends it back and skips forms the State approved after it.
    const asOf = new Date();
    const yearOid = new Types.ObjectId(yearId);
    const exemptionStatuses = dto.exemptionStatus ?? [];
    // Neither filter means pending PMU; exemption requests alone list no forms.
    const statuses = dto.status?.length ? dto.status : exemptionStatuses.length ? [] : [FORM_STATUS.APPROVED_BY_STATE];
    const page = dto.page ?? 1;
    const limit = dto.limit ?? 20;
    const sortBy = dto.sortBy ?? 'stateApprovedAt';
    const dir = (dto.sortDir ?? 'asc') === 'asc' ? 1 : -1;
    // Sorting by ULB name needs the join before paging; every other order joins only the page.
    const joinFirst = sortBy === 'ulbName';

    const scope = await this.ulbScope(dto.stateId, dto.search);
    const listMatch = this.formMatch(adapter, yearOid, statuses, dto.stateId, scope.list);
    const summaryMatch = this.formMatch(adapter, yearOid, null, dto.stateId, scope.summary);
    const rank = sortBy === 'stateName' ? await this.stateRankStage() : [];

    const sortField = SORT_FIELDS[sortBy];
    // Rows without the sorted date go last either way, so a mixed list still leads with dated forms.
    const noDateFirst = DATE_SORTS.has(sortBy)
      ? [{ $addFields: { noDate: { $cond: [{ $eq: [{ $ifNull: [`$${sortField}`, null] }, null] }, 1, 0] } } }]
      : [];

    const [[facet], counts] = await Promise.all([
      adapter.model.aggregate<{ total: { n: number }[]; rows: WorklistRow[] }>([
        { $match: listMatch },
        {
          $project: {
            ulb: 1,
            state: 1,
            status: `$${adapter.statusField}`,
            exemptionStatus: { $literal: null },
            // A State return also sets stateDecision; only an approval counts here.
            stateApprovedAt: {
              $cond: [{ $eq: ['$stateDecision.status', 'APPROVED'] }, '$stateDecision.decidedAt', null],
            },
            pmuDecidedAt: { $ifNull: ['$pmuDecision.decidedAt', null] },
          },
        },
        ...(exemptionStatuses.length
          ? [this.exemptionRows(adapter.formId, yearOid, exemptionStatuses, dto.stateId, scope.list)]
          : []),
        ...rank,
        ...(joinFirst ? NAME_JOINS : []),
        {
          $facet: {
            total: [{ $count: 'n' }],
            rows: [
              ...noDateFirst,
              { $sort: { ...(noDateFirst.length && { noDate: 1 }), [sortField]: dir, _id: 1 } },
              { $skip: (page - 1) * limit },
              { $limit: limit },
              ...(joinFirst ? [] : NAME_JOINS),
              {
                $project: {
                  ulb: 1,
                  state: 1,
                  status: 1,
                  exemptionStatus: 1,
                  ulbName: '$u.name',
                  ulbCode: '$u.code',
                  censusCode: '$u.censusCode',
                  sbCode: '$u.sbCode',
                  stateName: 1,
                  stateApprovedAt: 1,
                  pmuDecidedAt: 1,
                },
              },
            ],
          },
        },
      ]),
      adapter.model.aggregate<{ _id: number; n: number }>([
        { $match: summaryMatch },
        { $group: { _id: `$${adapter.statusField}`, n: { $sum: 1 } } },
      ]),
    ]);

    const rows = facet?.rows ?? [];
    const letters = await this.claimLocks.letterByUlb(
      rows.map((r) => r.ulb),
      yearOid,
    );
    const count = new Map(counts.map((c) => [c._id, c.n]));
    const at = (s: number) => count.get(s) ?? 0;
    const summary = {
      pending: at(FORM_STATUS.APPROVED_BY_STATE),
      approved: at(FORM_STATUS.UNDER_REVIEW_BY_SO),
      returned: at(FORM_STATUS.RETURNED_BY_PMU),
      withMohua: at(FORM_STATUS.UNDER_REVIEW_BY_MOHUA) + at(FORM_STATUS.SUBMISSION_ACKNOWLEDGED_BY_MOHUA),
      soReturned: at(FORM_STATUS.RETURNED_BY_SO),
    };

    return {
      formId: adapter.formId,
      formLabel: adapter.label,
      asOf,
      total: facet?.total[0]?.n ?? 0,
      page,
      limit,
      summary: { ...summary, total: Object.values(summary).reduce((a, b) => a + b, 0) },
      rows: rows.map((r) => {
        const letter = letters.get(String(r.ulb));
        return {
          id: String(r._id),
          formId: adapter.formId,
          ulbId: String(r.ulb),
          ulbName: r.ulbName,
          ulbCode: r.ulbCode ?? null,
          censusCode: r.censusCode ?? null,
          sbCode: r.sbCode ?? null,
          stateId: String(r.state),
          stateName: r.stateName ?? null,
          status: r.status ?? null,
          exemptionStatus: r.exemptionStatus ?? null,
          statusLabel: rowStatusLabel({ status: r.status ?? null, exemptionStatus: r.exemptionStatus ?? null }),
          stateApprovedAt: r.stateApprovedAt ?? null,
          pmuDecidedAt: r.pmuDecidedAt ?? null,
          letter: letter
            ? {
                id: letter.id,
                stateId: letter.stateId,
                installment: letter.installment,
                batchNumber: letter.batchNumber,
                status: letter.status,
                submitted: letter.submitted,
              }
            : null,
        };
      }),
    };
  }

  /** Ids of the forms "select all matching" covers: pending PMU review (8), in scope, minus the excluded ones. */
  async pendingIds(
    adapter: UlbFormWorkflowAdapter,
    yearId: string,
    select: UlbFormsPmuSelectAllDto,
    excludeIds: string[],
    cap: number,
    extra: Record<string, unknown> = {},
  ): Promise<{ ids: Types.ObjectId[]; total: number }> {
    const scope = await this.ulbScope(select.stateId, select.search);
    const match = this.formMatch(
      adapter,
      new Types.ObjectId(yearId),
      [FORM_STATUS.APPROVED_BY_STATE],
      select.stateId,
      scope.list,
    );
    if (excludeIds.length) match['_id'] = { $nin: excludeIds.map((id) => new Types.ObjectId(id)) };
    Object.assign(match, extra);
    const [facet] = await adapter.model.aggregate<{ ids: { _id: Types.ObjectId }[]; total: { n: number }[] }>([
      { $match: match },
      { $facet: { ids: [{ $sort: { _id: 1 } }, { $limit: cap }, { $project: { _id: 1 } }], total: [{ $count: 'n' }] } },
    ]);
    return { ids: (facet?.ids ?? []).map((r) => r._id), total: facet?.total[0]?.n ?? 0 };
  }

  /** The form's exemption requests (one `data[]` entry each) as worklist rows. They live apart from the form, which
   *  a ULB with a request may not even have. */
  private exemptionRows(
    formId: number,
    yearOid: Types.ObjectId,
    statuses: number[],
    stateId: string | undefined,
    ulb: Record<string, unknown>,
  ): PipelineStage.UnionWith {
    return {
      $unionWith: {
        coll: this.exemptionModel.collection.name,
        pipeline: [
          {
            $match: {
              year: yearOid,
              ulb: { ...ulb, $ne: null },
              ...(stateId && { state: new Types.ObjectId(stateId) }),
              isActive: true,
              isDeleted: false,
              'data.formId': formId,
            },
          },
          { $unwind: '$data' },
          { $match: { 'data.formId': formId, 'data.currentFormStatus': { $in: statuses } } },
          {
            $project: {
              _id: { $concat: [{ $toString: '$_id' }, '_', { $toString: '$data.formId' }] },
              ulb: 1,
              state: 1,
              status: { $literal: null },
              exemptionStatus: '$data.currentFormStatus',
              stateApprovedAt: { $literal: null },
              pmuDecidedAt: { $literal: null },
            },
          },
        ],
      },
    };
  }

  /** Form filter on its own index; inactive and ineligible ULBs are left out by id, so no join is needed. */
  private formMatch(
    adapter: UlbFormWorkflowAdapter,
    yearOid: Types.ObjectId,
    statuses: number[] | null,
    stateId: string | undefined,
    ulb: Record<string, unknown>,
  ): Record<string, unknown> {
    const match: Record<string, unknown> = { ...adapter.baseFilter, ...adapter.yearFilter(yearOid), ulb };
    if (statuses) match[adapter.statusField] = { $in: statuses };
    if (stateId) match['state'] = new Types.ObjectId(stateId);
    return match;
  }

  /** The ULB filters for one request, read once: the list's (exclusions and search) and the summary's (exclusions). */
  private async ulbScope(stateId?: string, search?: string) {
    const [excluded, found] = await Promise.all([this.excludedUlbIds(), this.searchUlbIds(search, stateId)]);
    return { list: { $nin: excluded, ...(found && { $in: found }) }, summary: { $nin: excluded } };
  }

  /** Each form's State as its place in the States sorted by name, so a State-name sort needs no join. */
  private async stateRankStage(): Promise<PipelineStage[]> {
    const order = (await this.stateModel.find({}, { _id: 1 }).sort({ name: 1 }).lean().exec()).map((s) => s._id);
    return [{ $addFields: { stateRank: { $indexOfArray: [order, '$state'] } } }];
  }

  private async excludedUlbIds(): Promise<Types.ObjectId[]> {
    const ineligibleTypes = await this.eligibility.getIneligibleUlbTypeIds('XVIFC');
    const ulbs = await this.ulbModel
      .find(
        {
          $or: [
            { isActive: { $ne: true } },
            ...(ineligibleTypes.length ? [{ ulbType: { $in: ineligibleTypes } }] : []),
          ],
        },
        { _id: 1 },
      )
      .lean()
      .exec();
    return ulbs.map((u) => u._id);
  }

  private async searchUlbIds(search: string | undefined, stateId?: string): Promise<Types.ObjectId[] | null> {
    if (!search?.trim()) return null;
    const rx = new RegExp(escapeRegex(search.trim()), 'i');
    const ulbs = await this.ulbModel
      .find(
        {
          $or: [{ name: rx }, { code: rx }, { censusCode: rx }, { sbCode: rx }],
          ...(stateId && { state: new Types.ObjectId(stateId) }),
        },
        { _id: 1 },
      )
      .lean()
      .exec();
    return ulbs.map((u) => u._id);
  }
}
