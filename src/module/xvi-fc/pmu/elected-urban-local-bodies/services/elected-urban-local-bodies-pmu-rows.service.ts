import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { FilterQuery, Model, PipelineStage, Types } from 'mongoose';
import type { AuthUser } from 'src/module/auth/auth-user.interface';
import { Permission } from 'src/module/auth/enum/roles-xvi-fc.enum';
import { getEffectivePermissions } from 'src/module/auth/permissions.map';
import { FORM_STATUS, getFormStatusLabel } from 'src/common/constants/form-status.constants';
import { escapeRegex } from 'src/common/utils/regex.util';
import { ROW_LIST_COLLATION, buildRowListSort } from 'src/module/xvi-fc/common/utils/row-list-sort.util';
import {
  assertCanPmuMutateForm,
  canPmuMutateForm,
} from 'src/module/xvi-fc/common/utils/xvi-fc-form-status-access.util';
import {
  assertPmuOrMohuaViewerAccess,
  assertPmuReviewerAccess,
} from 'src/module/xvi-fc/common/utils/xvi-fc-reviewer-access.util';
import { throwXviFcValidationError, xviFcSuccess } from 'src/module/xvi-fc/common/response/xvi-fc-response.util';
import { FormReturnedNotificationService } from 'src/module/xvi-fc/common/reminders/form-returned-notification.service';
import type { XviFcApiResponse } from 'src/module/xvi-fc/common/response/xvi-fc-api-response';
import {
  ElectedUrbanLocalBodiesRow,
  EulbRowDocument,
} from 'src/schemas/xvi-fc/state/elected-urban-local-bodies-row.schema';
import {
  EULB_PMU_PAGINATION_DEFAULT_LIMIT,
  EULB_PMU_PAGINATION_DEFAULT_PAGE,
} from '../constants/elected-urban-local-bodies-pmu-review.constants';
import { ElectedUrbanLocalBodiesPmuRowReviewDomainService } from './elected-urban-local-bodies-pmu-row-review-domain.service';
import { GetEulbPmuRowsQueryDto } from '../dto/get-eulb-pmu-rows-query.dto';
import {
  BulkApproveEulbPmuRowsDto,
  BulkRejectEulbPmuRowsDto,
  SelectAllMatchingEulbPmuRowsDto,
} from '../dto/eulb-pmu-bulk-rows.dto';
import { EulbFormJsonConfigService } from 'src/module/xvi-fc/state/elected-urban-local-bodies/services/form-json/elected-urban-local-bodies-form-json.service';
import { EULB_DEFAULT_TERM } from 'src/module/xvi-fc/state/elected-urban-local-bodies/constants/elected-urban-local-bodies.constants';
import {
  buildExpiryBeforeFilter,
  classifyRowExpiry,
  flaggedExpiry,
  istDay,
  pickedCutoffDay,
  resolveScreenExpiryWindow,
  type RowExpiryPolicy,
} from 'src/module/xvi-fc/common/utils/row-expiry.util';
import type {
  EulbPmuBulkActionData,
  EulbPmuFormLean,
  EulbPmuRow,
  EulbPmuRowLean,
  EulbPmuRowsData,
} from '../types/elected-urban-local-bodies-pmu-review.types';

const ROW_PROJECTION = {
  rowNumber: 1,
  ulbId: 1,
  censusCode: 1,
  ulbName: 1,
  electedBodyStatus: 1,
  dateOfConstitution: 1,
  dateOfExpiry: 1,
  remarks: 1,
  rowStatus: 1,
  rejectionRemark: 1,
};
const DATE_SORT_FIELDS: readonly string[] = ['dateOfConstitution', 'dateOfExpiry'];

/** Review status order for sorting: awaiting PMU, returned, approved. */
const ROW_STATUS_RANK = {
  $switch: {
    branches: [
      { case: { $eq: ['$rowStatus', FORM_STATUS.UNDER_REVIEW_BY_PMU] }, then: 0 },
      {
        case: {
          $in: ['$rowStatus', [FORM_STATUS.RETURNED_BY_PMU, FORM_STATUS.RETURNED_BY_SO, FORM_STATUS.RETURNED_BY_MOHUA]],
        },
        then: 1,
      },
      {
        case: {
          $in: [
            '$rowStatus',
            [
              FORM_STATUS.UNDER_REVIEW_BY_SO,
              FORM_STATUS.UNDER_REVIEW_BY_MOHUA,
              FORM_STATUS.SUBMISSION_ACKNOWLEDGED_BY_MOHUA,
            ],
          ],
        },
        then: 2,
      },
    ],
    default: 3,
  },
};

/** Sort stages: blank dates last in both directions, status by review order, rowNumber breaks ties. */
function buildSortStages(sortBy: string | undefined, sortDir: 'asc' | 'desc' | undefined): PipelineStage[] {
  const dir = sortDir === 'desc' ? -1 : 1;
  if (sortBy && DATE_SORT_FIELDS.includes(sortBy)) {
    return [
      { $addFields: { _blank: { $cond: [{ $eq: [{ $type: `$${sortBy}` }, 'date'] }, 0, 1] } } },
      { $sort: { _blank: 1, [sortBy]: dir, rowNumber: 1 } },
    ];
  }
  if (sortBy === 'rowStatus') {
    return [{ $addFields: { _rank: ROW_STATUS_RANK } }, { $sort: { _rank: dir, rowNumber: 1 } }];
  }
  return [{ $sort: buildRowListSort(sortBy, sortDir) }];
}

/**
 * Row-level PMU review concerns: the paginated row list and the two bulk row-decision endpoints.
 * Modeled on `FcUnspentPmuRowsService`, with every row query additionally scoped to the form's
 * `activeDatasetVersion` — EULB rows are dataset-versioned, unlike FC Unspent's.
 */
@Injectable()
export class ElectedUrbanLocalBodiesPmuRowsService {
  constructor(
    @InjectModel(ElectedUrbanLocalBodiesRow.name)
    private readonly rowModel: Model<EulbRowDocument>,
    private readonly domainService: ElectedUrbanLocalBodiesPmuRowReviewDomainService,
    private readonly formReturnedNotification: FormReturnedNotificationService,
    private readonly eulbFormJsonConfig: EulbFormJsonConfigService,
  ) {}

  /** Paginated, searchable, filterable list of a form's active (current dataset version) rows for
   *  PMU review. */
  async getRows(
    stateId: string,
    yearId: string,
    query: GetEulbPmuRowsQueryDto,
    user: AuthUser,
  ): Promise<XviFcApiResponse<EulbPmuRowsData>> {
    assertPmuOrMohuaViewerAccess(user);

    const form = await this.domainService.findForm(stateId, yearId);
    if (!form) throw new NotFoundException('Elected Urban Local Bodies form not found for this state and year.');

    const page = query.page ?? EULB_PMU_PAGINATION_DEFAULT_PAGE;
    const limit = query.limit ?? EULB_PMU_PAGINATION_DEFAULT_LIMIT;
    const skip = (page - 1) * limit;

    const policy = await this.eulbFormJsonConfig.loadExpiryPolicy(yearId);
    const term = policy ?? EULB_DEFAULT_TERM;
    const { window, view } = resolveScreenExpiryWindow(policy, query.expiryBefore);
    const flaggedFilter = buildExpiryBeforeFilter(term, 'electedBodyStatus', window.cutoff);

    const formScope: FilterQuery<EulbRowDocument> = {
      form: form._id,
      datasetVersion: form.activeDatasetVersion,
      isActive: true,
    };
    const baseFilter: FilterQuery<EulbRowDocument> = { ...formScope };
    if (query.search) {
      const regex = new RegExp(escapeRegex(query.search), 'i');
      baseFilter['$or'] = [{ ulbName: regex }, { censusCode: regex }];
    }
    if (query.electedBodyStatus) baseFilter['electedBodyStatus'] = query.electedBodyStatus;
    // The expiry clause has its own $or, so it goes under $and next to the search $or.
    if (query.flaggedOnly) baseFilter['$and'] = [flaggedFilter];

    const filter: FilterQuery<EulbRowDocument> = { ...baseFilter };
    if (query.rowStatus?.length) {
      filter['rowStatus'] = query.rowStatus.length === 1 ? query.rowStatus[0] : { $in: query.rowStatus };
    }

    // Always `UNDER_REVIEW_BY_PMU`, independent of `query.rowStatus` — what "select all matching"
    // resolves to server-side (`PmuRowReviewHelper.loadActiveRowsBySelectAllMatching`), as opposed
    // to `total` (every row matching the search, regardless of status).
    const pendingFilter: FilterQuery<EulbRowDocument> = { ...baseFilter, rowStatus: FORM_STATUS.UNDER_REVIEW_BY_PMU };
    const flaggedScope: FilterQuery<EulbRowDocument> = { ...formScope, $and: [flaggedFilter] };

    const pipeline: PipelineStage[] = [
      { $match: filter as Record<string, unknown> },
      ...buildSortStages(query.sortBy, query.sortDir),
      { $skip: skip },
      { $limit: limit },
      { $project: ROW_PROJECTION },
    ];
    const [rawRows, total, pendingTotal, flaggedCount, flaggedPendingCount] = await Promise.all([
      this.rowModel.aggregate<EulbPmuRowLean>(pipeline).collation(ROW_LIST_COLLATION).exec(),
      this.rowModel.countDocuments(filter).exec(),
      this.rowModel.countDocuments(pendingFilter).exec(),
      this.rowModel.countDocuments(flaggedScope).exec(),
      this.rowModel.countDocuments({ ...flaggedScope, rowStatus: FORM_STATUS.UNDER_REVIEW_BY_PMU }).exec(),
    ]);

    const canReview =
      getEffectivePermissions(user).includes(Permission.APPROVE_STATE_SUBMISSIONS_PMU) &&
      canPmuMutateForm(form.currentFormStatus);

    const rows: EulbPmuRow[] = rawRows.map((row) => ({
      ...this.mapRowToResponse(row, canReview),
      expiry: flaggedExpiry(
        classifyRowExpiry(
          row.electedBodyStatus,
          (row as unknown as Record<string, unknown>)[term.dateField],
          term,
          window,
          row.rowStatus,
        ),
      ),
    }));

    const data: EulbPmuRowsData = { rows, expiry: { ...view, flaggedCount, flaggedPendingCount } };
    return xviFcSuccess('Elected Urban Local Bodies rows fetched.', data, { page, limit, total, pendingTotal });
  }

  /** Pending-status requirement and auto-approve rule mirror `FcUnspentPmuRowsService.bulkApproveRows`. */
  async bulkApproveRows(
    dto: BulkApproveEulbPmuRowsDto,
    user: AuthUser,
    ip: string,
    userAgent: string,
  ): Promise<XviFcApiResponse<EulbPmuBulkActionData>> {
    assertPmuReviewerAccess(user);
    this.assertExactlyOneSelectionMode(dto.rowIds, dto.selectAllMatching, 'rowIds');

    const form = await this.domainService.findForm(dto.stateId, dto.yearId);
    if (!form) throw new NotFoundException('Elected Urban Local Bodies form not found for this state and year.');
    assertCanPmuMutateForm(form.currentFormStatus);

    const rows = dto.selectAllMatching
      ? await this.domainService.loadActiveRowsBySelectAllMatching(
          form._id,
          form.activeDatasetVersion,
          FORM_STATUS.UNDER_REVIEW_BY_PMU,
          dto.selectAllMatching.search,
          (dto.excludeRowIds ?? []).map((id) => new Types.ObjectId(id)),
          await this.selectAllConditions(dto.selectAllMatching, dto.yearId),
        )
      : await this.resolveExplicitRows(form, dto.rowIds!, 'rowIds');

    const stateOid = new Types.ObjectId(dto.stateId);
    const yearOid = new Types.ObjectId(dto.yearId);
    const userOid = new Types.ObjectId(user._id);

    const session = await this.rowModel.db.startSession();
    let approved = false;
    let currentFormStatus = form.currentFormStatus;
    try {
      session.startTransaction();

      await this.domainService.transitionRows(
        form._id,
        stateOid,
        yearOid,
        rows.map((row) => ({ row, newStatus: FORM_STATUS.UNDER_REVIEW_BY_SO, rejectionRemark: null })),
        userOid,
        ip,
        userAgent,
        session,
      );

      const result = await this.domainService.maybeSettleAfterBulkAction(form, userOid, ip, userAgent, session);
      approved = result.settled && result.currentFormStatus === FORM_STATUS.UNDER_REVIEW_BY_SO;
      currentFormStatus = result.currentFormStatus;

      await session.commitTransaction();
    } catch (err) {
      await session.abortTransaction();
      throw err;
    } finally {
      await session.endSession();
    }

    this.notifyIfReturned(currentFormStatus, stateOid);

    const rowSummary = await this.domainService.getRowSummary(form._id, form.activeDatasetVersion);

    return xviFcSuccess('Selected rows approved.', {
      updatedRowCount: rows.length,
      rowSummary,
      currentFormStatus,
      currentFormStatusLabel: getFormStatusLabel(currentFormStatus),
      parentAcknowledged: approved,
    });
  }

  /** Each row needs its own required remark; rejection never auto-approves the parent — mirrors
   *  `FcUnspentPmuRowsService.bulkRejectRows`. */
  async bulkRejectRows(
    dto: BulkRejectEulbPmuRowsDto,
    user: AuthUser,
    ip: string,
    userAgent: string,
  ): Promise<XviFcApiResponse<EulbPmuBulkActionData>> {
    assertPmuReviewerAccess(user);
    this.assertExactlyOneSelectionMode(dto.rows, dto.selectAllMatching, 'rows');

    let rows: EulbPmuRowLean[];
    let remarkByRowId: Map<string, string>;

    const form = await this.domainService.findForm(dto.stateId, dto.yearId);
    if (!form) throw new NotFoundException('Elected Urban Local Bodies form not found for this state and year.');
    assertCanPmuMutateForm(form.currentFormStatus);

    if (dto.selectAllMatching) {
      if (!dto.rejectionRemark?.trim()) {
        throwXviFcValidationError({
          rejectionRemark: [{ field: 'rejectionRemark', code: 'required', message: 'A rejection remark is required.' }],
        });
      }
      rows = await this.domainService.loadActiveRowsBySelectAllMatching(
        form._id,
        form.activeDatasetVersion,
        FORM_STATUS.UNDER_REVIEW_BY_PMU,
        dto.selectAllMatching.search,
        (dto.excludeRowIds ?? []).map((id) => new Types.ObjectId(id)),
        await this.selectAllConditions(dto.selectAllMatching, dto.yearId),
      );
      const sharedRemark = dto.rejectionRemark.trim();
      remarkByRowId = new Map(rows.map((row) => [String(row._id), sharedRemark]));
    } else {
      const rowIds = dto.rows!.map((r) => r.rowId);
      if (new Set(rowIds).size !== rowIds.length) {
        throwXviFcValidationError({
          rows: [{ field: 'rows', code: 'duplicateRowId', message: 'Duplicate row IDs are not allowed.' }],
        });
      }

      const remarkErrors: { field?: string; code?: string; message: string }[] = [];
      dto.rows!.forEach((r, i) => {
        if (!r.rejectionRemark?.trim()) {
          remarkErrors.push({
            field: `rows.${i}.rejectionRemark`,
            code: 'required',
            message: 'A rejection remark is required for every selected row.',
          });
        }
      });
      if (remarkErrors.length > 0) {
        throwXviFcValidationError({ 'rows.rejectionRemark': remarkErrors });
      }

      rows = await this.resolveExplicitRows(form, rowIds, 'rows');
      remarkByRowId = new Map(dto.rows!.map((r) => [r.rowId, r.rejectionRemark.trim()]));
    }

    const stateOid = new Types.ObjectId(dto.stateId);
    const yearOid = new Types.ObjectId(dto.yearId);
    const userOid = new Types.ObjectId(user._id);

    const session = await this.rowModel.db.startSession();
    let currentFormStatus = form.currentFormStatus;
    try {
      session.startTransaction();

      await this.domainService.transitionRows(
        form._id,
        stateOid,
        yearOid,
        rows.map((row) => ({
          row,
          newStatus: FORM_STATUS.RETURNED_BY_PMU,
          rejectionRemark: remarkByRowId.get(String(row._id)) ?? '',
        })),
        userOid,
        ip,
        userAgent,
        session,
      );

      // A reject can also *complete* row review — e.g. the last still-pending row, with earlier
      // rows already approved — in which case the form must settle just as readily as an approve
      // completing it does. See `maybeSettleAfterBulkAction`'s own docblock.
      const result = await this.domainService.maybeSettleAfterBulkAction(form, userOid, ip, userAgent, session);
      currentFormStatus = result.currentFormStatus;

      await session.commitTransaction();
    } catch (err) {
      await session.abortTransaction();
      throw err;
    } finally {
      await session.endSession();
    }

    this.notifyIfReturned(currentFormStatus, stateOid);

    const rowSummary = await this.domainService.getRowSummary(form._id, form.activeDatasetVersion);

    return xviFcSuccess('Selected rows rejected.', {
      updatedRowCount: rows.length,
      rowSummary,
      currentFormStatus,
      currentFormStatusLabel: getFormStatusLabel(currentFormStatus),
      parentAcknowledged: false,
    });
  }

  // ─── Helpers ─────────────────────────────────────────────────────────────────

  /** The list's Elected Body filters for "select all matching": status, and terms ending before a day. */
  private async selectAllConditions(
    selection: SelectAllMatchingEulbPmuRowsDto,
    yearId: string,
  ): Promise<Record<string, unknown>[]> {
    const conditions: Record<string, unknown>[] = [];
    if (selection.electedBodyStatus) conditions.push({ electedBodyStatus: selection.electedBodyStatus });
    if (selection.expiryBefore) {
      // Refused rather than dropped: without the condition a bulk action would reach every pending row.
      const before = pickedCutoffDay(selection.expiryBefore, istDay());
      if (!before) throw new BadRequestException('expiryBefore must be a date like 2026-12-29.');
      const policy: RowExpiryPolicy | null = await this.eulbFormJsonConfig.loadExpiryPolicy(yearId);
      conditions.push(buildExpiryBeforeFilter(policy ?? EULB_DEFAULT_TERM, 'electedBodyStatus', before));
    }
    return conditions;
  }

  /** Row review settles the form to `RETURNED_BY_PMU` once no row is pending and at least one was
   *  rejected — reachable from the last approve as well as the last reject, so both call this. One
   *  email per settle, never per row; remarks live per row, so none is quoted. */
  private notifyIfReturned(currentFormStatus: number, stateOid: Types.ObjectId): void {
    if (currentFormStatus !== FORM_STATUS.RETURNED_BY_PMU) return;
    void this.formReturnedNotification.notifyStateFormReturned({
      stateId: stateOid,
      formName: 'Elected Body Status',
      remarks: null,
    });
  }

  /** Exactly one of the explicit-array field or `selectAllMatching` must be given — see
   *  `BulkApprovePmuRowsDto`'s own docblock for why both exist. */
  private assertExactlyOneSelectionMode(
    explicit: unknown[] | undefined,
    selectAllMatching: unknown,
    explicitFieldName: 'rowIds' | 'rows',
  ): void {
    const hasExplicit = !!explicit;
    const hasSelectAllMatching = !!selectAllMatching;
    if (hasExplicit === hasSelectAllMatching) {
      throwXviFcValidationError({
        [explicitFieldName]: [
          {
            field: explicitFieldName,
            code: 'invalidSelection',
            message: `Provide exactly one of '${explicitFieldName}' or 'selectAllMatching'.`,
          },
        ],
      });
    }
  }

  /** Resolves the explicit-array selection mode: loads rows by id, validates none are missing or
   *  already decided. Shared by both bulk endpoints' non-`selectAllMatching` branch. */
  private async resolveExplicitRows(
    form: EulbPmuFormLean,
    rowIds: string[],
    fieldName: 'rowIds' | 'rows',
  ): Promise<EulbPmuRowLean[]> {
    const rowOids = rowIds.map((id) => new Types.ObjectId(id));
    const { rows, missingIds } = await this.domainService.loadActiveRowsByIds(
      form._id,
      form.activeDatasetVersion,
      rowOids,
    );
    if (missingIds.length > 0) {
      throwXviFcValidationError({
        [fieldName]: [
          { field: fieldName, code: 'notFound', message: 'One or more row IDs were not found on this form.' },
        ],
      });
    }

    const notPending = this.domainService.filterNotInStatus(rows, FORM_STATUS.UNDER_REVIEW_BY_PMU);
    if (notPending.length > 0) {
      throwXviFcValidationError({
        [fieldName]: [
          {
            field: fieldName,
            code: 'notPending',
            message: 'One or more selected rows are not awaiting review (already decided or not yet submitted).',
          },
        ],
      });
    }

    return rows;
  }

  private mapRowToResponse(row: EulbPmuRowLean, canReview: boolean): EulbPmuRow {
    const isPending = row.rowStatus === FORM_STATUS.UNDER_REVIEW_BY_PMU;
    return {
      _id: String(row._id),
      rowNumber: row.rowNumber,
      ulbId: row.ulbId ? String(row.ulbId) : null,
      censusCode: row.censusCode || null,
      ulbName: row.ulbName,
      electedBodyStatus: row.electedBodyStatus ?? null,
      dateOfConstitution: row.dateOfConstitution ?? null,
      dateOfExpiry: row.dateOfExpiry ?? null,
      remarks: row.remarks ?? null,
      rowStatus: row.rowStatus,
      rejectionRemark: row.rejectionRemark ?? null,
      expiry: null,
      permissions: {
        canApprove: canReview && isPending,
        canReject: canReview && isPending,
      },
    };
  }
}
