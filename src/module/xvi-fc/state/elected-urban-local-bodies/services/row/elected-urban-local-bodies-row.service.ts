import {
  BadRequestException,
  Injectable,
  InternalServerErrorException,
  NotFoundException,
  Logger,
} from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { FilterQuery, Model, Types } from 'mongoose';
import { ExcelService, RowHeader } from 'src/services/excel/excel.service';
import type { AuthUser } from 'src/module/auth/auth-user.interface';
import { escapeRegex } from 'src/common/utils/regex.util';
import { FORM_STATUS, FormHistoryAction } from 'src/common/constants/form-status.constants';
import {
  assertCanStateEditForm,
  assertCanStateEditRow,
  canStateEditForm,
} from 'src/module/xvi-fc/common/utils/xvi-fc-form-status-access.util';
import { assertStateAccess } from 'src/module/xvi-fc/common/utils/xvi-fc-state-access.util';
import { PmuRowReviewHelper } from 'src/module/xvi-fc/common/services/pmu-row-review.helper';
import {
  throwXviFcValidationErrorWithData,
  xviFcSuccess,
} from 'src/module/xvi-fc/common/response/xvi-fc-response.util';
import type { XviFcApiResponse, XviFcValidationErrorMap } from 'src/module/xvi-fc/common/response/xvi-fc-api-response';
import {
  EULB_FORM_TYPE,
  ElectedUrbanLocalBodiesForm,
  EulbFormDocument,
} from 'src/schemas/xvi-fc/state/elected-urban-local-bodies-form.schema';
import {
  ElectedUrbanLocalBodiesFormHistory,
  EulbFormHistoryDocument,
} from 'src/schemas/xvi-fc/state/elected-urban-local-bodies-form-history.schema';
import {
  ElectedUrbanLocalBodiesRow,
  EulbRowDocument,
} from 'src/schemas/xvi-fc/state/elected-urban-local-bodies-row.schema';
import {
  ElectedUrbanLocalBodiesRowHistory,
  EulbRowHistoryDocument,
} from 'src/schemas/xvi-fc/state/elected-urban-local-bodies-row-history.schema';
import { Ulb, UlbDocument } from 'src/schemas/ulb.schema';
import { UlbEligibilityService } from 'src/module/ulb-eligibility/ulb-eligibility.service';
import { CANTONMENT_BOARD_XVIFC_INELIGIBLE_MESSAGE } from 'src/module/ulb-eligibility/ulb-eligibility.constants';
import {
  ERROR_EXCEL_HEADERS,
  EULB_DEFAULT_TERM,
} from 'src/module/xvi-fc/state/elected-urban-local-bodies/constants/elected-urban-local-bodies.constants';
import type { GetElectedUrbanLocalBodiesRowsQueryDto } from 'src/module/xvi-fc/state/elected-urban-local-bodies/dto/get-elected-urban-local-bodies-rows-query.dto';
import type { UpdateElectedUrbanLocalBodiesRowDto } from 'src/module/xvi-fc/state/elected-urban-local-bodies/dto/update-elected-urban-local-bodies-row.dto';
import {
  ElectedUrbanLocalBodiesValidator,
  extractDateConfig,
} from 'src/module/xvi-fc/state/elected-urban-local-bodies/validators/elected-urban-local-bodies.validator';
import { EulbFormJsonConfigService } from 'src/module/xvi-fc/state/elected-urban-local-bodies/services/form-json/elected-urban-local-bodies-form-json.service';
import { getFieldsByType } from 'src/module/xvi-fc/state/elected-urban-local-bodies/helpers/elected-urban-local-bodies-form-json.helpers';
import type { EulbValidationSummary } from 'src/module/xvi-fc/state/elected-urban-local-bodies/types/elected-urban-local-bodies.types';
import type { EulbValidationStatus } from 'src/schemas/xvi-fc/state/elected-urban-local-bodies-form.schema';
import {
  buildExpiryBeforeFilter,
  classifyRowExpiry,
  flaggedExpiry,
  resolveScreenExpiryWindow,
} from 'src/module/xvi-fc/common/utils/row-expiry.util';

interface UlbLean {
  _id: Types.ObjectId;
  name: string;
  censusCode?: string | null;
  sbCode?: string | null;
}

const DUPLICATE_CENSUS_CODE_MESSAGE = 'A ULB with this census code already exists for the selected design year.';

function isMongoDuplicateKeyError(err: unknown): boolean {
  return typeof err === 'object' && err !== null && Reflect.get(err, 'code') === 11000;
}

@Injectable()
export class ElectedUrbanLocalBodiesRowService {
  private readonly logger = new Logger(ElectedUrbanLocalBodiesRowService.name);

  constructor(
    @InjectModel(ElectedUrbanLocalBodiesForm.name)
    private readonly formModel: Model<EulbFormDocument>,
    @InjectModel(ElectedUrbanLocalBodiesFormHistory.name)
    private readonly historyModel: Model<EulbFormHistoryDocument>,
    @InjectModel(ElectedUrbanLocalBodiesRow.name)
    private readonly rowModel: Model<EulbRowDocument>,
    @InjectModel(ElectedUrbanLocalBodiesRowHistory.name)
    private readonly rowHistoryModel: Model<EulbRowHistoryDocument>,
    @InjectModel(Ulb.name)
    private readonly ulbModel: Model<UlbDocument>,
    private readonly eulbValidator: ElectedUrbanLocalBodiesValidator,
    private readonly excelService: ExcelService,
    private readonly eulbFormJsonConfig: EulbFormJsonConfigService,
    private readonly ulbEligibilityService: UlbEligibilityService,
    private readonly pmuRowReviewHelper: PmuRowReviewHelper,
  ) {}

  async getRows(
    stateId: string,
    yearId: string,
    query: GetElectedUrbanLocalBodiesRowsQueryDto,
    user: AuthUser,
  ): Promise<XviFcApiResponse> {
    assertStateAccess(user, stateId);

    const formDoc = await this.findFormOrThrow(stateId, yearId);
    const activeVersion = formDoc.activeDatasetVersion ?? 0;

    const page = query.page ?? 1;
    const limit = Math.min(query.limit ?? 50, 200);
    const skip = (page - 1) * limit;

    const filter: FilterQuery<EulbRowDocument> = {
      form: formDoc._id,
      datasetVersion: activeVersion,
    };

    if (query.validationStatus) filter['validationStatus'] = query.validationStatus;
    if (query.errorField) filter['validationErrors.field'] = query.errorField;

    if (query.search) {
      const regex = new RegExp(escapeRegex(query.search), 'i');
      filter['$or'] = [{ censusCode: regex }, { ulbName: regex }];
    }

    const policy = await this.eulbFormJsonConfig.loadExpiryPolicy(yearId);
    const term = policy ?? EULB_DEFAULT_TERM;
    const { window, view } = resolveScreenExpiryWindow(policy, query.expiryBefore);
    const flaggedFilter = buildExpiryBeforeFilter(term, 'electedBodyStatus', window.cutoff);
    // Own $and: the expiry clause has a $or of its own, next to the search $or.
    if (query.flaggedOnly) filter['$and'] = [flaggedFilter];

    const [rawRows, total, flaggedCount] = await Promise.all([
      this.rowModel.find(filter).sort({ validationStatus: 1, rowNumber: 1 }).skip(skip).limit(limit).lean().exec(),
      this.rowModel.countDocuments(filter).exec(),
      this.rowModel.countDocuments({ form: formDoc._id, datasetVersion: activeVersion, $and: [flaggedFilter] }).exec(),
    ]);

    const rows = rawRows.map((row) => ({
      ...row,
      expiry: flaggedExpiry(
        classifyRowExpiry(
          row.electedBodyStatus,
          (row as Record<string, unknown>)[term.dateField],
          term,
          window,
          row.rowStatus,
        ),
      ),
    }));

    return xviFcSuccess('Rows fetched.', { rows, total, page, limit, expiry: { ...view, flaggedCount } });
  }

  async updateRow(
    stateId: string,
    yearId: string,
    rowId: string,
    dto: UpdateElectedUrbanLocalBodiesRowDto,
    user: AuthUser,
    ip: string,
    userAgent: string,
  ): Promise<XviFcApiResponse> {
    assertStateAccess(user, stateId);

    const formDoc = await this.findFormOrThrow(stateId, yearId);
    // Form-level gate is relaxed to also allow UNDER_REVIEW_BY_PMU here — once row-level PMU review
    // produces a mix of approved/rejected rows, individual rejected rows must stay editable even
    // while the form itself is mid-cycle (another row still pending, or this very save is what
    // reopens PMU review). `assertCanStateEditRow` below, keyed on THIS row's own status, is the
    // real authority; the form-level check only still blocks edits once the form has moved
    // definitively past PMU review (MoHUA stage or terminal).
    if (!canStateEditForm(formDoc.currentFormStatus) && formDoc.currentFormStatus !== FORM_STATUS.UNDER_REVIEW_BY_PMU) {
      assertCanStateEditForm(formDoc.currentFormStatus);
    }

    const activeVersion = formDoc.activeDatasetVersion ?? 0;
    const userOid = new Types.ObjectId(user._id);

    const row = await this.rowModel
      .findOne({ _id: new Types.ObjectId(rowId), form: formDoc._id, datasetVersion: activeVersion })
      .lean()
      .exec();

    if (!row) {
      throw new NotFoundException('Row not found in the active dataset.');
    }
    assertCanStateEditRow(row.rowStatus);
    // Defense-in-depth for rows created before this filter existed — new rows for ineligible
    // ULBs are already rejected at Excel-ingestion time (see elected-urban-local-bodies-row.service
    // extra-ULB validation), but an already-existing row could otherwise still be edited here.
    // `row.ulbId` can be null on an intra-batch duplicate-census-code row — nothing to check then.
    if (row.ulbId) {
      await this.ulbEligibilityService.assertUlbEligibleForGrantCycle(
        row.ulbId,
        'XVIFC',
        CANTONMENT_BOARD_XVIFC_INELIGIBLE_MESSAGE,
      );
    }

    const today = new Date();
    today.setHours(0, 0, 0, 0);

    const rowFormJsonFields = await this.eulbFormJsonConfig.loadFields(yearId);
    const rowEditFields = getFieldsByType(rowFormJsonFields, 'EULB_ROW_EDIT_FIELDS');
    const rowExtraUlbPortalFields = getFieldsByType(rowFormJsonFields, 'EULB_EXTRA_ULB_PORTAL_FIELDS');
    const rowDateConfig = extractDateConfig(rowEditFields, rowExtraUlbPortalFields);

    const effectiveStatus = dto.electedBodyStatus ?? row.electedBodyStatus ?? undefined;
    const isConstituted = effectiveStatus === 'Constituted';

    // For non-Constituted rows, exclude dates from DTO validation and clear them in DB.
    // Identity fields (censusCode/ulbName) belong to the ULB registry, never to a portal edit —
    // always ignored here to avoid spurious errors.
    const dtoForValidation = {
      ...(isConstituted ? dto : { ...dto, dateOfConstitution: undefined, dateOfExpiry: undefined }),
      censusCode: undefined,
      ulbName: undefined,
    };

    // Base for dateOfExpiry's FIELD-relative maxDate (e.g. dateOfConstitution + 5 years) when this
    // PATCH updates dateOfExpiry without also updating dateOfConstitution in the same request.
    const effectiveDateOfConstitution = isConstituted
      ? (dto.dateOfConstitution ?? row.dateOfConstitution ?? null)
      : null;

    // Validate submitted editable fields before applying — produce uniform 400 with field-keyed errors
    const dtoErrors = this.eulbValidator.validatePortalUpdateFields(
      dtoForValidation,
      today,
      rowDateConfig,
      effectiveDateOfConstitution,
    );
    if (dtoErrors.length > 0) {
      const errorMap: XviFcValidationErrorMap = {};
      for (const e of dtoErrors) {
        const key = e.field ?? '_form';
        (errorMap[key] ??= []).push({ field: e.field, code: e.code, message: e.message });
      }
      throwXviFcValidationErrorWithData(errorMap, {
        rowId: String(row._id),
        rowNumber: row.rowNumber,
        censusCode: row.censusCode,
        ulbName: row.ulbName,
      });
    }

    // Build update applying only editable fields; clear dates for non-Constituted rows
    const updateFields: Record<string, unknown> = { updatedBy: userOid, lastUpdatedSource: 'PORTAL' };
    if (dto.electedBodyStatus !== undefined) updateFields['electedBodyStatus'] = dto.electedBodyStatus;
    if (isConstituted) {
      if (dto.dateOfConstitution !== undefined) updateFields['dateOfConstitution'] = new Date(dto.dateOfConstitution);
      if (dto.dateOfExpiry !== undefined) updateFields['dateOfExpiry'] = new Date(dto.dateOfExpiry);
    } else {
      updateFields['dateOfConstitution'] = null;
      updateFields['dateOfExpiry'] = null;
    }
    if (dto.remarks !== undefined) updateFields['remarks'] = dto.remarks;

    const mergedRow = {
      censusCode: row.censusCode,
      ulbName: row.ulbName,
      electedBodyStatus: effectiveStatus,
      dateOfConstitution: isConstituted
        ? dto.dateOfConstitution
          ? new Date(dto.dateOfConstitution)
          : (row.dateOfConstitution ?? undefined)
        : undefined,
      dateOfExpiry: isConstituted
        ? dto.dateOfExpiry
          ? new Date(dto.dateOfExpiry)
          : (row.dateOfExpiry ?? undefined)
        : undefined,
      remarks: dto.remarks ?? row.remarks,
      rowNumber: row.rowNumber,
    };

    let dbUlb: UlbLean | null = null;
    if (row.ulbId) {
      dbUlb = (await this.ulbModel
        .findById(row.ulbId)
        .select('_id name censusCode sbCode')
        .lean()
        .exec()) as UlbLean | null;
    }

    const newErrors = this.eulbValidator.revalidateRow(mergedRow, dbUlb, today, rowDateConfig);
    updateFields['validationStatus'] = newErrors.length === 0 ? 'VALID' : 'INVALID';
    updateFields['validationErrors'] = newErrors;

    // A rejected row being saved is a resubmission: it reopens PMU review for this row specifically
    // (rowStatus -> UNDER_REVIEW_BY_PMU, rejectionRemark cleared) and, if the form itself had already
    // settled at RETURNED_BY_PMU, reopens the form too — with no PMU action required. Both the row
    // transition (+ its row-history entry, via the same `PmuRowReviewHelper.transitionRows` PMU's own
    // actions use) and the parent flip (+ its ROW_RESUBMIT form-history entry) commit atomically with
    // the content edit above, so a crash can never leave content updated but the status stale.
    const isResubmit = row.rowStatus === FORM_STATUS.RETURNED_BY_PMU || row.rowStatus === FORM_STATUS.RETURNED_BY_SO;
    const stateOid = new Types.ObjectId(stateId);
    const yearOid = new Types.ObjectId(yearId);

    let updatedRow: typeof row | null;
    try {
      if (!isResubmit) {
        updatedRow = await this.rowModel
          .findByIdAndUpdate(row._id, { $set: updateFields }, { new: true })
          .lean()
          .exec();
      } else {
        const session = await this.rowModel.db.startSession();
        try {
          session.startTransaction();

          updatedRow = await this.rowModel
            .findByIdAndUpdate(row._id, { $set: updateFields }, { new: true, session })
            .lean()
            .exec();

          await this.pmuRowReviewHelper.transitionRows<EulbRowDocument, EulbRowHistoryDocument, typeof row>({
            rowModel: this.rowModel,
            rowHistoryModel: this.rowHistoryModel,
            formId: formDoc._id,
            stateOid,
            yearOid,
            transitions: [{ row, newStatus: FORM_STATUS.UNDER_REVIEW_BY_PMU, rejectionRemark: null }],
            userOid,
            ip,
            userAgent,
            session,
          });
          if (updatedRow) {
            updatedRow.rowStatus = FORM_STATUS.UNDER_REVIEW_BY_PMU;
            updatedRow.rejectionRemark = null;
          }

          if (formDoc.currentFormStatus !== FORM_STATUS.UNDER_REVIEW_BY_PMU) {
            const fromStatus = formDoc.currentFormStatus;
            await this.formModel
              .findByIdAndUpdate(
                formDoc._id,
                {
                  $set: {
                    currentFormStatus: FORM_STATUS.UNDER_REVIEW_BY_PMU,
                    updatedBy: userOid,
                    stateUpdatedBy: userOid,
                    stateUpdatedAt: new Date(),
                  },
                },
                { session },
              )
              .exec();
            await this.historyModel.create(
              [
                {
                  eulbForm: formDoc._id,
                  state: stateOid,
                  year: yearOid,
                  action: FormHistoryAction.ROW_RESUBMIT,
                  fromStatus,
                  toStatus: FORM_STATUS.UNDER_REVIEW_BY_PMU,
                  changedBy: userOid,
                  ip,
                  userAgent,
                  snapshot: null,
                },
              ],
              { session },
            );
          }

          await session.commitTransaction();
        } catch (err) {
          await session.abortTransaction();
          throw err;
        } finally {
          await session.endSession();
        }
      }
    } catch (err: unknown) {
      if (isMongoDuplicateKeyError(err)) {
        throwXviFcValidationErrorWithData(
          {
            censusCode: [
              {
                field: 'censusCode',
                code: 'duplicate',
                message: DUPLICATE_CENSUS_CODE_MESSAGE,
              },
            ],
          },
          {
            rowId: String(row._id),
            rowNumber: row.rowNumber,
            censusCode: row.censusCode,
            ulbName: row.ulbName,
          },
        );
      }
      throw new InternalServerErrorException('Failed to update row.');
    }

    // Recalculate form validation summary and include it in the response
    const validationSummary = await this.recalculateFormSummary(formDoc._id, activeVersion);

    return xviFcSuccess('Row updated successfully.', { row: updatedRow, validationSummary });
  }

  /**
   * Generates an on-demand error sheet Excel from the latest active row dataset, merged with the
   * excludedRows snapshot (rows dropped at the last validate/revalidate-from-file call — unmatched
   * or intra-batch duplicates — which never became row documents). The DB-driven half keeps portal
   * row edits reflected immediately; the snapshot half restores visibility into excluded rows that
   * would otherwise be invisible once dropped from persistence.
   * No S3 upload — buffer is streamed directly to the caller.
   *
   * @param stateId - ObjectId string of the target state.
   * @param yearId  - ObjectId string of the target year.
   * @param user    - Authenticated user; scope-checked against stateId.
   */
  async getErrorSheet(stateId: string, yearId: string, user: AuthUser): Promise<ArrayBuffer> {
    assertStateAccess(user, stateId);

    const formDoc = await this.findFormOrThrow(stateId, yearId);
    const activeVersion = formDoc.activeDatasetVersion;

    if (!activeVersion) {
      throw new BadRequestException('No uploaded Elected Bodies data found to generate error sheet.');
    }

    const rows = await this.rowModel
      .find({ form: formDoc._id, datasetVersion: activeVersion, isActive: true })
      .sort({ rowNumber: 1 })
      .lean()
      .exec();

    const excludedRows = formDoc.excludedRows ?? [];

    if (rows.length === 0 && excludedRows.length === 0) {
      throw new BadRequestException('No uploaded Elected Bodies data found to generate error sheet.');
    }

    const dbExcelRows = rows.map((r) => ({
      rowNumber: r.rowNumber,
      censusCode: r.censusCode ?? '',
      ulbName: r.ulbName,
      electedBodyStatus: r.electedBodyStatus ?? '',
      dateOfConstitution:
        r.dateOfConstitution instanceof Date
          ? r.dateOfConstitution.toISOString().split('T')[0]
          : (r.dateOfConstitution ?? ''),
      dateOfExpiry:
        r.dateOfExpiry instanceof Date ? r.dateOfExpiry.toISOString().split('T')[0] : (r.dateOfExpiry ?? ''),
      remarks: r.remarks ?? '',
      errors: (r.validationErrors ?? []).map((e) => e.message).join('; '),
    }));

    const excludedExcelRows = excludedRows.map((r) => ({
      rowNumber: r.rowNumber,
      censusCode: r.censusCode ?? '',
      ulbName: r.ulbName,
      electedBodyStatus: r.electedBodyStatus ?? '',
      dateOfConstitution:
        r.dateOfConstitution instanceof Date
          ? r.dateOfConstitution.toISOString().split('T')[0]
          : (r.dateOfConstitution ?? ''),
      dateOfExpiry:
        r.dateOfExpiry instanceof Date ? r.dateOfExpiry.toISOString().split('T')[0] : (r.dateOfExpiry ?? ''),
      remarks: r.remarks ?? '',
      errors: (r.validationErrors ?? []).map((e) => e.message).join('; '),
    }));

    const excelRows = [...dbExcelRows, ...excludedExcelRows].sort((a, b) => a.rowNumber - b.rowNumber);

    const buf = await this.excelService.generateExcel(ERROR_EXCEL_HEADERS as RowHeader[], excelRows, 'Error Sheet');
    return buf as unknown as ArrayBuffer;
  }

  /**
   * Deletes the current uploaded Excel dataset for the given EULB form.
   * Hard-deletes all rows for the active dataset version, clears the file reference,
   * and resets the validation summary to NOT_VALIDATED.
   * Blocked when the form status does not allow editing.
   *
   * @param stateId    - ObjectId string of the target state.
   * @param yearId     - ObjectId string of the target year.
   * @param user       - Authenticated user; scope-checked against stateId.
   * @param _ip        - Client IP (reserved for future audit trail).
   * @param _userAgent - User-Agent header (reserved for future audit trail).
   */
  async deleteUploadedExcel(
    stateId: string,
    yearId: string,
    user: AuthUser,
    _ip: string,
    _userAgent: string,
  ): Promise<XviFcApiResponse> {
    assertStateAccess(user, stateId);

    const formDoc = await this.findFormOrThrow(stateId, yearId);

    // Enforce same edit status gate as save-draft
    assertCanStateEditForm(formDoc.currentFormStatus);

    const activeVersion = formDoc.activeDatasetVersion ?? 0;
    const formId = formDoc._id;
    const userOid = new Types.ObjectId(user._id);

    // Hard-delete current active rows
    if (activeVersion > 0) {
      await this.rowModel.deleteMany({ form: formId, datasetVersion: activeVersion }).exec();
    }

    // Clear file reference and reset validation summary
    await this.formModel.findByIdAndUpdate(formId, {
      $unset: { electedBodyExcelFile: '' },
      $set: {
        excelRowCount: 0,
        matchedDbUlbCount: 0,
        missingDbUlbCount: 0,
        extraExcelRowCount: 0,
        duplicateUlbCount: 0,
        errorRowCount: 0,
        validationStatus: 'NOT_VALIDATED',
        excludedRows: [],
        updatedBy: userOid,
        stateUpdatedBy: userOid,
        stateUpdatedAt: new Date(),
      },
    });

    this.logger.log(`EULB uploaded Excel deleted [form=${formId.toString()} version=${activeVersion}] by ${user._id}`);

    return xviFcSuccess('Uploaded Excel removed successfully.', {
      validationSummary: {
        dbUlbCount: formDoc.dbUlbCount ?? 0,
        maxAllowedExcelRows: formDoc.maxAllowedExcelRows ?? 0,
        excelRowCount: 0,
        matchedDbUlbCount: 0,
        missingDbUlbCount: 0,
        extraExcelRowCount: 0,
        duplicateUlbCount: 0,
        errorRowCount: 0,
        validationStatus: 'NOT_VALIDATED',
        activeDatasetVersion: activeVersion,
      },
    });
  }

  // ─── Helpers ─────────────────────────────────────────────────────────────────

  private async findFormOrThrow(stateId: string, yearId: string) {
    const formDoc = await this.formModel
      .findOne({
        state: new Types.ObjectId(stateId),
        year: new Types.ObjectId(yearId),
        formType: EULB_FORM_TYPE,
        isDeleted: false,
      })
      .lean()
      .exec();

    if (!formDoc) {
      throw new NotFoundException('Elected Urban Local Bodies form not found for this state and year.');
    }
    return formDoc;
  }

  /**
   * Recounts error rows in the active dataset, updates form validationStatus + errorRowCount,
   * and returns the full recalculated validation summary for inclusion in the PATCH response.
   * Marks form VALID only when errorRowCount === 0 and missingDbUlbCount === 0.
   */
  private async recalculateFormSummary(formId: Types.ObjectId, datasetVersion: number): Promise<EulbValidationSummary> {
    const [errorRowCount, form] = await Promise.all([
      this.rowModel.countDocuments({ form: formId, datasetVersion, validationStatus: 'INVALID' }),
      this.formModel
        .findById(formId, {
          dbUlbCount: 1,
          maxAllowedExcelRows: 1,
          excelRowCount: 1,
          matchedDbUlbCount: 1,
          missingDbUlbCount: 1,
          extraExcelRowCount: 1,
          duplicateUlbCount: 1,
          activeDatasetVersion: 1,
        })
        .lean()
        .exec(),
    ]);

    const missingDbUlbCount = form?.missingDbUlbCount ?? 0;
    const validationStatus: EulbValidationStatus = errorRowCount === 0 && missingDbUlbCount === 0 ? 'VALID' : 'INVALID';

    await this.formModel.findByIdAndUpdate(formId, { $set: { errorRowCount, validationStatus } });

    return {
      dbUlbCount: form?.dbUlbCount ?? 0,
      maxAllowedExcelRows: form?.maxAllowedExcelRows ?? 0,
      excelRowCount: form?.excelRowCount ?? 0,
      matchedDbUlbCount: form?.matchedDbUlbCount ?? 0,
      missingDbUlbCount,
      extraExcelRowCount: form?.extraExcelRowCount ?? 0,
      duplicateUlbCount: form?.duplicateUlbCount ?? 0,
      errorRowCount,
      validationStatus,
      activeDatasetVersion: form?.activeDatasetVersion ?? 0,
    };
  }
}
