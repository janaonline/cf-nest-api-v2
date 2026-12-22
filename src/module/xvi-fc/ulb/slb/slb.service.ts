import { BadRequestException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model, Types } from 'mongoose';
import type { AuthUser } from 'src/module/auth/auth-user.interface';
import { AccessLevel, Permission, Scope } from 'src/module/auth/enum/roles-xvi-fc.enum';
import { getEffectivePermissions } from 'src/module/auth/permissions.map';
import { FORM_STATUS } from 'src/common/constants/form-status.constants';
import {
  resolveAdcScopeFilter,
  resolveStateScopeFilter,
} from 'src/module/xvi-fc/common/utils/xvi-fc-scope-filter.util';
import { hasUlbViewAccess } from 'src/module/xvi-fc/common/utils/xvi-fc-state-access.util';
import { attachAdcOwnership } from 'src/module/xvi-fc/common/utils/xvi-fc-adc-rows.util';
import { Adc, AdcDocument } from 'src/schemas/adc.schema';
import { isNationalDashboardScope } from 'src/module/xvi-fc/common/utils/xvi-fc-scope.util';
import {
  assertCanUlbEditForm,
  assertCanUlbSubmitForm,
  canUlbEditForm,
  canUlbSubmitForm,
} from 'src/module/xvi-fc/common/utils/xvi-fc-form-status-access.util';
import { toObjectIdString } from 'src/common/utils/objectid.util';
import { FileTokenService } from 'src/core/file-token/file-token.service';
import { DynamicFormValidationService } from 'src/module/xvi-fc/common/dynamic-form-validation/dynamic-form-validation.service';
import type {
  FieldConfig,
  FormData,
  HydratedFieldConfig,
} from 'src/module/xvi-fc/common/dynamic-form-validation/dynamic-form-validation.types';
import type { UploadedFileValue } from 'src/module/xvi-fc/common/types/field-config.type';
import type { XvifcFormActor } from 'src/module/xvi-fc/common/types/xvifc-form-actors.type';
import {
  buildXviFcFolderPath,
  type XviFcFolderPathContext,
} from 'src/module/xvi-fc/common/folder-paths/xvi-fc-folder-path.resolver';
import { YearIdToLabel, getPreviousYearLabel } from 'src/core/constants/years';
import type { XviFcApiResponse } from 'src/module/xvi-fc/common/response/xvi-fc-api-response';
import { throwXviFcValidationError, xviFcSuccess } from 'src/module/xvi-fc/common/response/xvi-fc-response.util';
import {
  SLB_FORM_ID,
  SLB_FORM_TYPE,
  SlbForm,
  SlbFormDocument,
  type SlbAdminDecision,
} from 'src/schemas/xvi-fc/ulb/slb-form.schema';
import { SlbFormLog, type SlbFormLogDocument } from 'src/schemas/xvi-fc/ulb/slb-form-log.schema';
import { AdminWorkflowConfigService } from 'src/module/xvi-fc/common/admin-workflow/admin-workflow-config.service';
import type { StatusLabelResolver } from 'src/module/xvi-fc/common/admin-workflow/admin-workflow.types';
import { runInTransaction } from 'src/module/xvi-fc/common/utils/run-in-transaction';
import { extractIpAndUserAgent } from 'src/module/xvi-fc/common/utils/xvi-fc-request-meta.util';
import {
  isMongoDuplicateKeyError,
  isMongoWriteConflict,
  throwXviFcConflictError,
} from 'src/module/xvi-fc/common/utils/xvi-fc-concurrent-write.util';
import { resolveDeciderName } from 'src/module/xvi-fc/common/utils/xvi-fc-decision.util';
import { User, type UserDocument } from 'src/schemas/user/user.schema';
import type { Request } from 'express';
import { Ulb, UlbDocument } from 'src/schemas/ulb.schema';
import { Year } from 'src/schemas/year.schema';
import { UlbEligibilityService } from 'src/module/ulb-eligibility/ulb-eligibility.service';
import { CANTONMENT_BOARD_XVIFC_INELIGIBLE_MESSAGE } from 'src/module/ulb-eligibility/ulb-eligibility.constants';
import { YearAccessService } from 'src/module/xvi-fc/common/services/year-access.service';
import { ExemptionResolverService } from 'src/module/xvi-fc/common/services/exemption-resolver.service';
import { SlbFormJsonConfigService } from './services/slb-form-json.service';
import { getSlbFieldsByType } from './helpers/slb-form-json.helpers';
import type { SaveSlbDto } from './dto/save-slb.dto';
import type { SlbUlbSubmissionsQueryDto } from './dto/slb-ulb-submissions-query.dto';
import type { SlbFormGetResponseData, SlbFormPermissions, SlbReturnInfo } from './slb.types';
import {
  SlbSubmissionsListService,
  type SlbSubmissionsList,
  type SlbSubmissionsSortField,
} from './services/slb-submissions-list.service';

/** The State page's query DTO, or the admin adapter's equivalent, which can also sort by last update. */
export type SlbSubmissionsListParams = Omit<SlbUlbSubmissionsQueryDto, 'sortField' | 'status'> & {
  sortField?: SlbSubmissionsSortField;
  status?: number[];
};

type PopulatedNameRef = { _id?: Types.ObjectId; name?: string };

const SLB_FORM_LABEL = 'The Service Level Benchmarks form';

type SlbFormLeanDoc = {
  _id: Types.ObjectId;
  ulb?: Types.ObjectId | PopulatedNameRef;
  createdBy?: Types.ObjectId | PopulatedNameRef;
  updatedBy?: Types.ObjectId | PopulatedNameRef;
  submittedBy?: Types.ObjectId | PopulatedNameRef;
  createdAt?: Date;
  updatedAt?: Date;
  submittedAt?: Date;
  currentFormStatus?: number;
  data?: unknown;
  isExemptionStub?: boolean;
  adminDecision?: SlbAdminDecision | null;
};

@Injectable()
export class SlbService {
  constructor(
    @InjectModel(SlbForm.name)
    private readonly model: Model<SlbFormDocument>,
    @InjectModel(Ulb.name)
    private readonly ulbModel: Model<UlbDocument>,
    @InjectModel(Year.name)
    private readonly yearModel: Model<Year>,
    @InjectModel(Adc.name)
    private readonly adcModel: Model<AdcDocument>,
    private readonly validator: DynamicFormValidationService,
    private readonly fileTokenService: FileTokenService,
    private readonly slbFormJsonConfig: SlbFormJsonConfigService,
    private readonly ulbEligibilityService: UlbEligibilityService,
    private readonly yearAccessService: YearAccessService,
    private readonly submissionsList: SlbSubmissionsListService,
    @InjectModel(SlbFormLog.name)
    private readonly logModel: Model<SlbFormLogDocument>,
    @InjectModel(User.name)
    private readonly userModel: Model<UserDocument>,
    private readonly adminWorkflowConfig: AdminWorkflowConfigService,
    private readonly exemptionResolverService: ExemptionResolverService,
  ) {}

  /** Returns the SLB question config array from the DB for frontend rendering. */
  async getQuestions(): Promise<XviFcApiResponse<FieldConfig[]>> {
    const fields = await this.slbFormJsonConfig.loadFields();
    return xviFcSuccess('SLB questions fetched.', getSlbFieldsByType(fields, 'SLB_MAIN_FORM_FIELDS'));
  }

  /**
   * Returns the hydrated SLB form for a given ULB and year.
   * ULB users may only fetch their own ULB's form; STATE users may fetch any ULB within
   * their own state (read-only); MOHUA may fetch any ULB (read-only, never writes); ADMIN may fetch any ULB.
   */
  async getForm(ulbId: string, yearId: string, user: AuthUser): Promise<XviFcApiResponse<SlbFormGetResponseData>> {
    const effectiveUlbId = await this.resolveEffectiveUlbId(user, ulbId);
    await this.assertCanReadSlb(user, effectiveUlbId);

    const ulbOid = new Types.ObjectId(effectiveUlbId);
    const yearOid = new Types.ObjectId(yearId);
    const designYear = YearIdToLabel[yearId];
    if (!designYear) throw new NotFoundException(`Design year not found for yearId: ${yearId}`);
    const actualYearLabel = getPreviousYearLabel(designYear);

    let doc = await this.model
      .findOne({ ulb: ulbOid, year: yearOid, formType: SLB_FORM_TYPE, isDeleted: false })
      .populate('ulb', 'name')
      .populate('createdBy', 'name')
      .populate('updatedBy', 'name')
      .populate('submittedBy', 'name')
      .lean<SlbFormLeanDoc>()
      .exec();

    // xvi-fc dynamic year access: no record yet - if this ULB is exempted, materialize a stub
    // instead of showing a blank form. Never touches an existing record (see `if (!doc)` above).
    // MoHUA, DoE, PMU and the Portal Admin only view: both of these can write (create or delete a stub), so they
    // never run for them; the ULB's or the State's own view materializes it.
    const viewOnly = isNationalDashboardScope(user) || user.scope === Scope.ADMIN;
    if (!doc) {
      if (!viewOnly) doc = await this.materializeExemptionStubIfNeeded(ulbOid, yearOid, user);
    } else if (doc.isExemptionStub && !viewOnly) {
      // Existing doc is a stub - an admin may have since undone the exemption. Re-check live state.
      doc = await this.revalidateExemptionStubIfNeeded(doc, ulbOid, yearOid);
    }

    const [fields, labelOf, exemption] = await Promise.all([
      this.slbFormJsonConfig.loadFields(yearId),
      this.adminWorkflowConfig.getStatusLabelResolver(SLB_FORM_ID, yearId),
      this.exemptionResolverService.resolveDiscretionaryDisplay(ulbOid, yearOid, SLB_FORM_ID),
    ]);
    const mainFields = getSlbFieldsByType(fields, 'SLB_MAIN_FORM_FIELDS');

    const currentFormStatus = doc?.currentFormStatus ?? FORM_STATUS.NOT_STARTED;
    const savedData: FormData = (doc?.data ?? {}) as FormData;
    const folderPathContext: XviFcFolderPathContext = { _id: effectiveUlbId, designYear, role: 'ulb' };
    const questions = this.hydrateQuestions(mainFields, savedData, folderPathContext);
    const permissions = this.buildFormPermissions(user, effectiveUlbId, currentFormStatus);
    // A pending or approved exemption locks the form (saveDraft / finalSubmit refuse it too).
    if (exemption.exemptionStatus === 'PENDING' || exemption.exemptionStatus === 'APPROVED') {
      permissions.canEdit = false;
      permissions.canFinalSubmit = false;
    }
    const { actors, ulbName } = this.buildActorsAndUlbName(doc);

    const responseData: SlbFormGetResponseData = {
      _id: doc ? String(doc._id) : null,
      formName: SLB_FORM_TYPE,
      formId: SLB_FORM_ID,
      ulbName,
      ulbId: effectiveUlbId,
      yearId,
      designYear,
      actualYearLabel,
      currentFormStatus,
      currentFormStatusLabel: labelOf(currentFormStatus),
      questions,
      permissions,
      actors,
      returnInfo: this.buildReturnInfo(currentFormStatus, doc?.adminDecision),
      ...exemption,
      meta: { version: 1 },
    };

    return xviFcSuccess('SLB form fetched.', responseData);
  }

  /**
   * Saves the SLB form as a draft.
   * Runs partial validation — absent required fields are allowed. Unlike
   * `DynamicFormValidationService`'s default (which still enforces `requiredTrue`, e.g. a
   * confirmation checkbox, even in draft mode), SLB drafts allow the self-declaration
   * checkbox to stay unchecked too — a draft is work in progress, not a certification.
   * All other format validators are still enforced on any provided value.
   * Upserts by ulb + year + formType. Sets status to IN_PROGRESS.
   */
  async saveDraft(dto: SaveSlbDto, user: AuthUser): Promise<XviFcApiResponse> {
    const effectiveUlbId = await this.resolveEffectiveUlbId(user, dto.ulbId);
    await this.assertCanSubmitSlb(user, effectiveUlbId);
    await this.assertNotBlockedByExemption(new Types.ObjectId(effectiveUlbId), new Types.ObjectId(dto.yearId));

    const [fields, labelOf] = await Promise.all([
      this.slbFormJsonConfig.loadFields(dto.yearId),
      this.adminWorkflowConfig.getStatusLabelResolver(SLB_FORM_ID, dto.yearId),
    ]);
    const mainFields = getSlbFieldsByType(fields, 'SLB_MAIN_FORM_FIELDS');
    const draftFields = this.withoutRequiredTrue(mainFields);
    const result = this.validator.validateDraftAndBuildPayload(draftFields, dto.data as FormData);
    if (!result.isValid) throwXviFcValidationError(result.errors);

    const sanitizedPayload = result.sanitizedPayload;

    const ulbOid = new Types.ObjectId(effectiveUlbId);
    const yearOid = new Types.ObjectId(dto.yearId);
    const userOid = new Types.ObjectId(user._id);
    const filter = { ulb: ulbOid, year: yearOid, formType: SLB_FORM_TYPE };

    const existing = await this.model.findOne(filter, { _id: 1, currentFormStatus: 1 }).lean().exec();

    if (existing) {
      assertCanUlbEditForm(existing.currentFormStatus);
      // A returned form stays "Returned" (with its remark) until the ULB resubmits, like DUR.
      const nextStatus =
        existing.currentFormStatus === FORM_STATUS.RETURNED_BY_STATE
          ? FORM_STATUS.RETURNED_BY_STATE
          : FORM_STATUS.IN_PROGRESS;

      // Pinned on the status read above, so a draft save can never undo a submit that landed in between.
      const updated = await this.model
        .findOneAndUpdate(
          { ...filter, currentFormStatus: existing.currentFormStatus },
          { $set: { data: sanitizedPayload, currentFormStatus: nextStatus, updatedBy: userOid } },
          { new: true },
        )
        .lean()
        .exec();
      if (!updated) throwXviFcConflictError();

      return xviFcSuccess('SLB form saved as draft.', this.draftResponse(updated, labelOf, nextStatus));
    }

    const created = await this.model
      .create({
        ulb: ulbOid,
        state: await this.resolveUlbState(ulbOid),
        year: yearOid,
        formType: SLB_FORM_TYPE,
        data: sanitizedPayload,
        currentFormStatus: FORM_STATUS.IN_PROGRESS,
        createdBy: userOid,
        updatedBy: userOid,
        isActive: true,
        isDeleted: false,
      })
      .catch((err: unknown) => {
        // Another first save (a double click, or a submit) created the form after it was read.
        if (isMongoDuplicateKeyError(err)) throwXviFcConflictError();
        throw err;
      });

    return xviFcSuccess(
      'SLB form saved as draft.',
      this.draftResponse(created.toObject(), labelOf, FORM_STATUS.IN_PROGRESS),
    );
  }

  /** Both draft paths answer alike. adminDecision (the admin's IP, user agent and requester) is admin-only. */
  private draftResponse(
    doc: { adminDecision?: unknown },
    labelOf: StatusLabelResolver,
    status: number,
  ): Record<string, unknown> {
    const { adminDecision: _adminDecision, ...safe } = doc;
    return { ...safe, currentFormStatusLabel: labelOf(status) };
  }

  /**
   * Final-submits the SLB form for a given ULB and year.
   * Supports one-shot submit: creates the record if none exists yet.
   * Runs full validation — all visible required fields must be present and valid.
   * SLB has no State review: a submit (first time, or after a Portal Admin return) goes straight to
   * APPROVED_BY_STATE. The status write and its SUBMITTED log row commit together.
   */
  async finalSubmit(dto: SaveSlbDto, user: AuthUser, req?: Request): Promise<XviFcApiResponse> {
    const effectiveUlbId = await this.resolveEffectiveUlbId(user, dto.ulbId);
    await this.assertCanSubmitSlb(user, effectiveUlbId);
    await this.assertNotBlockedByExemption(new Types.ObjectId(effectiveUlbId), new Types.ObjectId(dto.yearId));

    const [fields, labelOf] = await Promise.all([
      this.slbFormJsonConfig.loadFields(dto.yearId),
      this.adminWorkflowConfig.getStatusLabelResolver(SLB_FORM_ID, dto.yearId),
    ]);
    const mainFields = getSlbFieldsByType(fields, 'SLB_MAIN_FORM_FIELDS');

    const ulbOid = new Types.ObjectId(effectiveUlbId);
    const yearOid = new Types.ObjectId(dto.yearId);
    const userOid = new Types.ObjectId(user._id);
    const filter = { ulb: ulbOid, year: yearOid, formType: SLB_FORM_TYPE };

    const existing = await this.model.findOne(filter, { _id: 1, currentFormStatus: 1 }).lean().exec();
    const fromStatus = existing?.currentFormStatus ?? FORM_STATUS.NOT_STARTED;

    assertCanUlbSubmitForm(fromStatus);

    const validation = this.validator.validateFinalSubmitAndBuildPayload(mainFields, dto.data as FormData);
    if (!validation.isValid) throwXviFcValidationError(validation.errors);

    const sanitizedPayload = validation.sanitizedPayload;
    const toStatus = FORM_STATUS.APPROVED_BY_STATE;
    const now = new Date();
    const [state, actorName] = await Promise.all([
      existing ? null : this.resolveUlbState(ulbOid),
      resolveDeciderName(this.userModel, user._id),
    ]);
    const { ipAddress, userAgent } = req ? extractIpAndUserAgent(req) : { ipAddress: null, userAgent: null };

    const result = await runInTransaction(this.model.db, async (session) => {
      let saved: Record<string, unknown> & { adminDecision?: unknown };
      if (existing) {
        const updated = await this.model
          .findOneAndUpdate(
            { _id: existing._id, currentFormStatus: fromStatus },
            {
              $set: {
                data: sanitizedPayload,
                currentFormStatus: toStatus,
                submittedBy: userOid,
                submittedAt: now,
                updatedBy: userOid,
              },
            },
            { new: true, session },
          )
          .lean()
          .exec();
        if (!updated) throwXviFcConflictError();
        saved = updated as Record<string, unknown>;
      } else {
        const [created] = await this.model.create(
          [
            {
              ulb: ulbOid,
              state,
              year: yearOid,
              formType: SLB_FORM_TYPE,
              data: sanitizedPayload,
              currentFormStatus: toStatus,
              submittedBy: userOid,
              submittedAt: now,
              createdBy: userOid,
              updatedBy: userOid,
              isActive: true,
              isDeleted: false,
            },
          ],
          { session },
        );
        saved = created.toObject() as unknown as Record<string, unknown>;
      }

      await this.logModel.create(
        [
          {
            slbFormId: saved['_id'],
            ulb: ulbOid,
            designYear: yearOid,
            action: 'SUBMITTED',
            actorStage: user.scope === Scope.ADMIN ? 'ADMIN' : 'ULB',
            fromStatus,
            fromStatusLabel: labelOf(fromStatus),
            toStatus,
            toStatusLabel: labelOf(toStatus),
            userInfo: { userId: userOid, role: user.role, name: actorName, ipAddress, userAgent },
            data: sanitizedPayload,
          },
        ],
        { session },
      );
      return saved;
    }).catch((err: unknown) => {
      // Two submits (or a submit and an admin return) on the same form at once; a duplicate key means another first
      // save created the form after it was read.
      if (isMongoWriteConflict(err) || isMongoDuplicateKeyError(err)) throwXviFcConflictError();
      throw err;
    });

    const { adminDecision: _adminDecision, ...safe } = result;
    return xviFcSuccess('SLB form submitted successfully.', {
      ...safe,
      currentFormStatusLabel: labelOf(toStatus),
    });
  }

  // ─── State-scoped ULB submissions list ───────────────────────────────────────

  /**
   * Paginated list of every ULB in scope (the STATE user's own state, or the admin's filter) for a design year, with
   * its SLB status; ULBs that haven't started appear as NOT_STARTED. Read-only: the State never decides an SLB, only
   * the Portal Admin can return one (admin/form-actions reuses this list). The query is `SlbSubmissionsListService`.
   */
  async listUlbSlbForms(dto: SlbSubmissionsListParams, user: AuthUser): Promise<XviFcApiResponse<SlbSubmissionsList>> {
    if (user.scope !== Scope.STATE && user.scope !== Scope.ADMIN) {
      throw new ForbiddenException('Only STATE or ADMIN users may list ULB submissions');
    }
    if (!getEffectivePermissions(user).includes(Permission.REVIEW_ULB_SUBMISSIONS)) {
      throw new ForbiddenException('You do not have permission to review ULB submissions');
    }

    const data = await this.submissionsList.list({
      designYearId: dto.designYearId,
      stateId: resolveStateScopeFilter(user, dto.stateId),
      // An ADC user sees only its own ADC's ULBs.
      adcId: resolveAdcScopeFilter(user),
      search: dto.search,
      status: dto.status,
      exemptionStatus: dto.exemptionStatus,
      sortField: dto.sortField,
      sortDirection: dto.sortDirection,
      page: dto.page ?? 1,
      pageSize: dto.pageSize ?? 20,
    });
    // SLB has no approve/return step, so no row is ever reviewable.
    const rows = await attachAdcOwnership(data.rows, user, this.adcModel, { decidable: false });
    return xviFcSuccess('ULB SLB submissions fetched.', { ...data, rows });
  }

  // ─── xvi-fc dynamic year access ────────────────────────────────────────────

  /**
   * Called only when no SLB record exists yet for (ulb, year). Checks whether this ULB is
   * exempted from SLB this year (dynamic year access) and, if so, upserts an automatic stub
   * (never a real answer, never a ULB action) so getForm returns an already-exempted form
   * instead of a blank one. Returns null (unchanged flow) when not exempted.
   * This is the worked reference implementation for the mechanism documented in
   * src/module/xvi-fc/common/services/CLAUDE.md - copy this pattern when wiring a new form in.
   */
  private async materializeExemptionStubIfNeeded(
    ulbOid: Types.ObjectId,
    yearOid: Types.ObjectId,
    user: AuthUser,
  ): Promise<SlbFormLeanDoc | null> {
    const ulb = await this.ulbModel.findById(ulbOid, { startYear: 1, yearAccess: 1, state: 1 }).lean().exec();
    if (!ulb) return null;

    const year = await this.yearModel
      .findById(yearOid, { year: 1 })
      .lean<{ _id: Types.ObjectId; year: string }>()
      .exec();
    if (!year) return null;

    const exempt = await this.yearAccessService.isFormExempt(ulb, year, SLB_FORM_ID);
    if (!exempt) return null;

    const userOid = new Types.ObjectId(user._id);
    await this.model.findOneAndUpdate(
      { ulb: ulbOid, year: yearOid, formType: SLB_FORM_TYPE },
      {
        $setOnInsert: {
          state: ulb.state,
          data: {},
          currentFormStatus: FORM_STATUS.EXEMPTED_ACKNOWLEDGED,
          isExemptionStub: true,
          exemptionMaterializedAt: new Date(),
          createdBy: userOid,
          updatedBy: userOid,
          isActive: true,
          isDeleted: false,
        },
      },
      { upsert: true },
    );

    return this.model
      .findOne({ ulb: ulbOid, year: yearOid, formType: SLB_FORM_TYPE, isDeleted: false })
      .populate('ulb', 'name')
      .populate('createdBy', 'name')
      .populate('updatedBy', 'name')
      .populate('submittedBy', 'name')
      .lean<SlbFormLeanDoc>()
      .exec();
  }

  /**
   * Reverse of materializeExemptionStubIfNeeded - runs whenever an existing doc is a stub, to catch
   * an admin having since undone the exemption. Still-exempt is a no-op; no-longer-exempt deletes
   * the stub (never rewritten to NOT_STARTED - that status is never persisted, see ulb.service.ts's
   * assertNoRealSubmissionsForExemptedForms) so getForm falls back to the same blank-form path a
   * never-visited ULB gets. isExemptionStub:true in the delete filter guards against a real
   * submission racing in between the live check and the delete.
   */
  private async revalidateExemptionStubIfNeeded(
    doc: SlbFormLeanDoc,
    ulbOid: Types.ObjectId,
    yearOid: Types.ObjectId,
  ): Promise<SlbFormLeanDoc | null> {
    const ulb = await this.ulbModel.findById(ulbOid, { startYear: 1, yearAccess: 1 }).lean().exec();
    const year = await this.yearModel
      .findById(yearOid, { year: 1 })
      .lean<{ _id: Types.ObjectId; year: string }>()
      .exec();
    if (ulb && year && (await this.yearAccessService.isFormExempt(ulb, year, SLB_FORM_ID))) return doc;

    await this.model.deleteOne({ _id: doc._id, isExemptionStub: true });
    return null;
  }

  // ─── Draft validation helpers ──────────────────────────────────────────────

  /** Strips `requiredTrue` validations so `saveDraft` never blocks on an unchecked confirmation checkbox. */
  private withoutRequiredTrue(fields: FieldConfig[]): FieldConfig[] {
    return fields.map((field) =>
      field.validations?.some((v) => v.name === 'requiredTrue')
        ? { ...field, validations: field.validations.filter((v) => v.name !== 'requiredTrue') }
        : field,
    );
  }

  // ─── Hydration helpers ─────────────────────────────────────────────────────

  private hydrateQuestions(
    questions: FieldConfig[],
    savedData: FormData,
    folderPathContext: XviFcFolderPathContext,
  ): HydratedFieldConfig[] {
    return questions.map((question) => {
      const value = Object.prototype.hasOwnProperty.call(savedData, question.key)
        ? savedData[question.key]
        : question.value;

      if (question.formFieldType === 'file') {
        const resolvedFolderPath = question.folderPathKey
          ? buildXviFcFolderPath(question.folderPathKey, folderPathContext)
          : question.folderPath;

        // Accepts both the `UploadedFileValue` contract (`fileUrl`) and the `CommonFile`
        // contract (`path`, e.g. supportingDocumentFile) — see normalizeFileForPayload/
        // validateFileField, which already read both shapes for the same field.
        const fileVal = value as (UploadedFileValue & { path?: string }) | null | undefined;
        const rawUrl = fileVal?.fileUrl ?? fileVal?.path;
        if (rawUrl) {
          try {
            const signedUrl = this.fileTokenService.signFileUrl(rawUrl);
            return { ...question, folderPath: resolvedFolderPath, value: { ...fileVal, fileUrl: signedUrl } };
          } catch {
            // keep raw if signing fails
          }
        }
        return { ...question, folderPath: resolvedFolderPath, value };
      }

      return { ...question, value };
    });
  }

  /** The admin's remark, only while the form sits at RETURNED_BY_STATE; the requester stays in the admin log. */
  private buildReturnInfo(status: number, decision: SlbAdminDecision | null | undefined): SlbReturnInfo | null {
    if (status !== FORM_STATUS.RETURNED_BY_STATE || !decision) return null;
    const returnedAt = decision.decidedAt ? new Date(decision.decidedAt).toISOString() : null;
    return { remark: decision.note ?? null, returnedAt };
  }

  /** Builds the audit-actor timeline and resolves the ULB name from a lean populated form document. */
  private buildActorsAndUlbName(doc: SlbFormLeanDoc | null): { actors: XvifcFormActor[]; ulbName: string } {
    const getPopulatedName = (value: unknown): string | undefined => {
      if (value === null || value === undefined || typeof value !== 'object') return undefined;
      const name = (value as Record<string, unknown>)['name'];
      return typeof name === 'string' ? name : undefined;
    };
    const toIsoStringOrNull = (value: unknown): string | null => {
      if (!(value instanceof Date)) return null;
      return Number.isNaN(value.getTime()) ? null : value.toISOString();
    };

    const ulbName = getPopulatedName(doc?.ulb) ?? '';
    const actors: XvifcFormActor[] = [
      {
        action: 'Created by',
        designation: 'ULB Officer',
        by: getPopulatedName(doc?.createdBy) ?? null,
        date: toIsoStringOrNull(doc?.createdAt),
      },
      {
        action: 'Updated by',
        designation: 'ULB Officer',
        by: getPopulatedName(doc?.updatedBy) ?? null,
        date: toIsoStringOrNull(doc?.updatedAt),
      },
      {
        action: 'Submitted by',
        designation: 'ULB Officer',
        by: getPopulatedName(doc?.submittedBy) ?? null,
        date: toIsoStringOrNull(doc?.submittedAt),
      },
    ];
    return { actors, ulbName };
  }

  private buildFormPermissions(user: AuthUser, ulbId: string, status: number): SlbFormPermissions {
    const hasAccess = this.hasReadAccess(user, ulbId);
    const canSubmit = user.scope === Scope.ADMIN || (user.scope === Scope.ULB && this.isOwnUlb(user, ulbId));
    const isViewerOnly = user.scope === Scope.ULB && user.accessLevel === AccessLevel.VIEWER;
    return {
      canView: hasAccess,
      canEdit: canSubmit && !isViewerOnly && canUlbEditForm(status),
      canFinalSubmit: canSubmit && !isViewerOnly && canUlbSubmitForm(status),
    };
  }

  // ─── Scope enforcement ────────────────────────────────────────────────────

  private isOwnUlb(user: AuthUser, ulbId: string): boolean {
    const userUlbId = toObjectIdString(user.ulb);
    return !!userUlbId && userUlbId === ulbId;
  }

  /**
   * Resolves which ULB a request should operate on.
   * ULB users always operate on their own ULB (an explicit different ulbId is rejected).
   * STATE/ADMIN users must supply ulbId explicitly.
   */
  async resolveEffectiveUlbId(user: AuthUser, requestedUlbId?: string): Promise<string> {
    const normalizedRequestedUlbId = requestedUlbId?.trim();
    if (normalizedRequestedUlbId && !Types.ObjectId.isValid(normalizedRequestedUlbId)) {
      throw new BadRequestException('Invalid ulbId.');
    }

    if (user.scope === Scope.ULB) {
      const userUlbId = toObjectIdString(user.ulb);
      if (!userUlbId || !Types.ObjectId.isValid(userUlbId)) {
        throw new ForbiddenException('Your account is not mapped to any ULB.');
      }
      if (normalizedRequestedUlbId && normalizedRequestedUlbId !== userUlbId) {
        throw new ForbiddenException('You can only access your own ULB SLB form.');
      }
      return userUlbId;
    }

    if (user.scope === Scope.STATE || user.scope === Scope.ADMIN || isNationalDashboardScope(user)) {
      if (!normalizedRequestedUlbId) {
        throw new BadRequestException('ulbId is required.');
      }
      return normalizedRequestedUlbId;
    }

    throw new ForbiddenException('Access denied.');
  }

  private hasReadAccess(user: AuthUser, ulbId: string): boolean {
    if (user.scope === Scope.ADMIN) return true;
    if (user.scope === Scope.ULB) return this.isOwnUlb(user, ulbId);
    // STATE access is verified asynchronously in assertCanReadSlb; assume checked by caller.
    return user.scope === Scope.STATE || isNationalDashboardScope(user);
  }

  async assertCanReadSlb(user: AuthUser, ulbId: string): Promise<void> {
    this.assertValidUlbId(ulbId);

    if (user.scope === Scope.ADMIN) return;

    // MoHUA, DoE and PMU are central roles (not scoped to a state) and only ever view the SLB form
    // (PMU from its Overview, which is the MoHUA dashboard).
    if (isNationalDashboardScope(user)) {
      if (!getEffectivePermissions(user).includes(Permission.VIEW_STATUS_REPORTS)) {
        throw new ForbiddenException('You do not have permission to view SLB forms.');
      }
      return;
    }

    if (user.scope === Scope.ULB) {
      if (!this.isOwnUlb(user, ulbId)) {
        throw new ForbiddenException('You can only access your own ULB SLB form.');
      }
      return;
    }

    if (user.scope === Scope.STATE) {
      const userStateId = toObjectIdString(user.state);
      if (!userStateId || !Types.ObjectId.isValid(userStateId)) {
        throw new ForbiddenException('Your account is not mapped to any state.');
      }

      if (!(await hasUlbViewAccess(user, this.ulbModel, ulbId))) {
        throw new ForbiddenException('You can only access ULB SLB forms you have access to.');
      }
      return;
    }

    throw new ForbiddenException('Access denied.');
  }

  async assertCanSubmitSlb(user: AuthUser, ulbId: string): Promise<void> {
    this.assertValidUlbId(ulbId);
    await this.ulbEligibilityService.assertUlbEligibleForGrantCycle(
      ulbId,
      'XVIFC',
      CANTONMENT_BOARD_XVIFC_INELIGIBLE_MESSAGE,
    );

    if (user.scope === Scope.ADMIN) return;

    if (user.scope === Scope.ULB) {
      if (user.accessLevel === AccessLevel.VIEWER) {
        throw new ForbiddenException('Viewers cannot submit SLB forms.');
      }
      if (!this.isOwnUlb(user, ulbId)) {
        throw new ForbiddenException('You can only submit your own ULB SLB form.');
      }
      return;
    }

    if (user.scope === Scope.STATE) {
      throw new ForbiddenException('STATE users cannot submit ULB SLB forms.');
    }

    throw new ForbiddenException('Access denied.');
  }

  /** Blocks a save while the State's SLB exemption request is under MoHUA review or approved (409). */
  private async assertNotBlockedByExemption(ulb: Types.ObjectId, year: Types.ObjectId): Promise<void> {
    await this.exemptionResolverService.assertNoLiveDiscretionary(ulb, year, SLB_FORM_ID, SLB_FORM_LABEL);
  }

  /** The state a new SLB document is stamped with — taken from the ULB, never from the request. */
  private async resolveUlbState(ulbOid: Types.ObjectId): Promise<Types.ObjectId> {
    const ulb = await this.ulbModel.findById(ulbOid, { state: 1 }).lean<{ state?: Types.ObjectId }>().exec();
    if (!ulb?.state) throw new NotFoundException('ULB or its state not found.');
    return ulb.state;
  }

  private assertValidUlbId(ulbId: string): void {
    if (!ulbId || !Types.ObjectId.isValid(ulbId)) {
      throw new BadRequestException('Invalid ulbId.');
    }
  }
}
