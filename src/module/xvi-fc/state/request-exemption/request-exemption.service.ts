import { ConflictException, ForbiddenException, Injectable } from '@nestjs/common';
import { InjectConnection, InjectModel } from '@nestjs/mongoose';
import { Connection, Model, Types } from 'mongoose';
import type { AuthUser } from 'src/module/auth/auth-user.interface';
import { Permission } from 'src/module/auth/enum/roles-xvi-fc.enum';
import { getEffectivePermissions } from 'src/module/auth/permissions.map';
import { FORM_STATUS, getFormStatusLabel } from 'src/common/constants/form-status.constants';
import { getUlbAudienceStatusLabel } from 'src/module/xvi-fc/common/ulb-form-workflow/ulb-form-workflow.constants';
import { escapeRegex } from 'src/common/utils/regex.util';
import {
  canStateFinalSubmitForm,
  STATE_EDITABLE_STATUS_IDS,
  ULB_EDITABLE_STATUS_IDS,
} from 'src/module/xvi-fc/common/utils/xvi-fc-form-status-access.util';
import { assertStateAccess, hasStateAccess } from 'src/module/xvi-fc/common/utils/xvi-fc-state-access.util';
import { ExemptionResolverService } from 'src/module/xvi-fc/common/services/exemption-resolver.service';
import { FileInfoNormalizerService } from 'src/module/xvi-fc/common/services/file-info-normalizer.service';
import type { UlbAccessInput } from 'src/module/xvi-fc/common/services/year-access.service';
import type { HydratedFieldConfig } from 'src/module/xvi-fc/common/types/field-config.type';
import type { XviFcApiResponse, XviFcValidationErrorMap } from 'src/module/xvi-fc/common/response/xvi-fc-api-response';
import { throwXviFcValidationError, xviFcSuccess } from 'src/module/xvi-fc/common/response/xvi-fc-response.util';
import type { FileInfo } from 'src/schemas/common/file.schema';
import { State, StateDocument } from 'src/schemas/state.schema';
import { Ulb, UlbDocument } from 'src/schemas/ulb.schema';
import { Year } from 'src/schemas/year.schema';
import {
  REASON_FIELD_KEY_STATE,
  REASON_FIELD_KEY_ULB,
  XviFcEligibilityExemption,
  XviFcEligibilityExemptionDocument,
} from 'src/schemas/xvi-fc/state/xvi-fc-eligibility-exemption.schema';
import {
  XviFcEligibilityExemptionFormLog,
  XviFcEligibilityExemptionFormLogDocument,
} from 'src/schemas/xvi-fc/state/xvi-fc-eligibility-exemption-form-log.schema';
import { XviFcAnnualAccount, XviFcAnnualAccountDocument } from 'src/schemas/xvi-fc/annual-account.schema';
import {
  SFC_FORM_ID,
  SFC_STATUS_FORM_TYPE,
  XviFcSfcStatus,
  XviFcSfcStatusDocument,
} from 'src/schemas/xvi-fc/state/sfc-status.schema';
import {
  ElectedUrbanLocalBodiesForm,
  EulbFormDocument,
} from 'src/schemas/xvi-fc/state/elected-urban-local-bodies-form.schema';
import {
  ElectedUrbanLocalBodiesRow,
  EulbRowDocument,
} from 'src/schemas/xvi-fc/state/elected-urban-local-bodies-row.schema';
import { EULB_FORM_ID } from 'src/module/xvi-fc/state/elected-urban-local-bodies/constants/elected-urban-local-bodies.constants';
import { XviFcDur, XviFcDurDocument } from 'src/schemas/xvi-fc/dur.schema';
import { SlbForm, SlbFormDocument } from 'src/schemas/xvi-fc/ulb/slb-form.schema';
import { XviFcBankAccount, XviFcBankAccountDocument } from 'src/schemas/xvi-fc/ulb/xvi-fc-bank-account.schema';
import {
  XviFcUnspentStateFormRow,
  XviFcUnspentStateFormRowDocument,
} from 'src/schemas/xvi-fc/state/fc-unspent-state-form-row.schema';
import {
  findUlbTargetFormStatuses,
  ULB_TARGET_FORM_IDS,
  type UlbTargetFormModels,
} from 'src/module/xvi-fc/common/utils/ulb-target-form-status.util';
import {
  isMongoDuplicateKeyError,
  isMongoWriteConflict,
} from 'src/module/xvi-fc/common/utils/xvi-fc-concurrent-write.util';
import { FC_UNSPENT_FORM_ID } from 'src/module/xvi-fc/state/fc-unspent-declaration/constants/fc-unspent-declaration.constants';
import { FormJsonService } from 'src/master/form-json/form-json.service';
import { UlbEligibilityService } from 'src/module/ulb-eligibility/ulb-eligibility.service';
import { CANTONMENT_BOARD_XVIFC_INELIGIBLE_MESSAGE } from 'src/module/ulb-eligibility/ulb-eligibility.constants';
import type { ClaimEligibilityRowMatchConfig } from 'src/module/xvi-fc/common/types/claim-eligibility.type';
import { MAX_ULBS_PER_REQUEST } from './constants/request-exemption.constants';
import { getFieldsByType } from './helpers/request-exemption-form-json.helpers';
import { RequestExemptionFormJsonConfigService } from './services/form-json/request-exemption-form-json.service';
import { RequestExemptionDataDto, SaveRequestExemptionDto } from './dto/save-request-exemption.dto';
import type { GetRequestExemptionListQueryDto } from './dto/get-request-exemption-list-query.dto';
import type {
  RequestExemptionGetResponseData,
  RequestExemptionListItem,
  RequestExemptionListResponseData,
  RequestExemptionPermissions,
  RequestExemptionReasonOption,
  RequestExemptionSaveResponseData,
} from './request-exemption.types';
import { isEndedTermBlocked, readRowExpiryPolicy } from 'src/module/xvi-fc/common/utils/row-expiry.util';

/** Maps a per-ULB reason formId to its Annual Accounts section type; formId 23 (Elected Body) is
 *  checked separately by `assertElectedBodyRowNotAlreadyEligible`. See CLAUDE.md's Invariants
 *  section for why this stays a small local copy rather than a shared export. */
const AFS_SECTION_TYPE_BY_FORM_ID: Record<number, 'audited' | 'unaudited'> = { 30: 'audited', 31: 'unaudited' };

/** Whole-state reasons with a real target form to check - only SFC Status today. Extend this (and
 *  assertTargetStateFormsEligible's dispatch) the day a second whole-state reason is added. */
const STATE_FORM_IDS_WITH_REAL_PROGRESS_CHECK: ReadonlySet<number> = new Set([SFC_FORM_ID]);

/** Plain-object shape of one `data[]` entry — used both for what's read back (`.lean()`) and for
 *  what `finalSubmit` constructs fresh; kept distinct from the Mongoose schema class itself since
 *  nothing here needs its decorator metadata, just the field shape. */
type ExemptionEntryData = {
  formId: number;
  currentFormStatus: number;
  supportingDetails: string;
  supportingFile: FileInfo | null;
  submittedBy: Types.ObjectId;
  submittedAt: Date;
  decidedBy: Types.ObjectId | null;
  decidedAt: Date | null;
  mohuaRemarks: string | null;
  batchId?: Types.ObjectId | null;
};

type SanitizedSubmission = {
  exemptionFor: 'ULB' | 'STATE';
  /** Deduplicated, in the order sent; empty on the STATE branch. */
  ulbs: Types.ObjectId[];
  reasonForExemption: number[];
  supportingDetails: string;
  supportingFile: FileInfo | null;
};

type ExistingDocLean = {
  _id: Types.ObjectId;
  state: Types.ObjectId;
  year: Types.ObjectId;
  ulb: Types.ObjectId | null;
  data: ExemptionEntryData[];
  updatedAt: Date;
};

/** Everything the per-ULB filing checks need, loaded once for all selected ULBs (keys: ULB id). */
type UlbFilingContext = {
  existingByUlb: Map<string, ExistingDocLean>;
  /** Annual Accounts sections (30/31) and DUR / SLB / PFMS (36/32/33): the ULB's own form status. */
  formStatusByFormId: Map<number, Map<string, number>>;
  /** Per reason, the ULBs already exempt from that form as new ULBs (Dynamic Year Access). */
  automaticUlbsByFormId: Map<number, Set<string>>;
  electedBody: {
    eligibleValues: unknown[];
    statusByUlb: Map<string, string>;
    /** ULBs with a row on the active dataset, whatever its value or term. */
    ulbsWithRow: Set<string>;
  } | null;
  unspent: {
    rowField: string;
    eligibleValues: unknown[];
    noRowIsEligible: boolean;
    rowByUlb: Map<string, Record<string, unknown>>;
  } | null;
};

type ListRowLean = {
  _id: Types.ObjectId;
  ulb: Types.ObjectId | null;
  data: ExemptionEntryData[];
  createdAt: Date;
};

/** A target form's status for a "real progress" message; an automatic new-ULB stub reads clearly. */
function describeTargetStatus(statusId: number): string {
  return statusId === FORM_STATUS.EXEMPTED_ACKNOWLEDGED
    ? 'already exempted automatically as a new ULB'
    : getUlbAudienceStatusLabel(statusId);
}

@Injectable()
export class RequestExemptionService {
  constructor(
    @InjectModel(XviFcEligibilityExemption.name)
    private readonly model: Model<XviFcEligibilityExemptionDocument>,
    @InjectModel(XviFcEligibilityExemptionFormLog.name)
    private readonly formLogModel: Model<XviFcEligibilityExemptionFormLogDocument>,
    @InjectModel(State.name)
    private readonly stateModel: Model<StateDocument>,
    @InjectModel(Ulb.name)
    private readonly ulbModel: Model<UlbDocument>,
    @InjectModel(XviFcAnnualAccount.name)
    private readonly annualAccountModel: Model<XviFcAnnualAccountDocument>,
    @InjectModel(XviFcSfcStatus.name)
    private readonly sfcStatusModel: Model<XviFcSfcStatusDocument>,
    @InjectModel(ElectedUrbanLocalBodiesForm.name)
    private readonly electedBodyFormModel: Model<EulbFormDocument>,
    @InjectModel(ElectedUrbanLocalBodiesRow.name)
    private readonly electedBodyRowModel: Model<EulbRowDocument>,
    @InjectModel(XviFcDur.name)
    private readonly durModel: Model<XviFcDurDocument>,
    @InjectModel(SlbForm.name)
    private readonly slbModel: Model<SlbFormDocument>,
    @InjectModel(XviFcBankAccount.name)
    private readonly bankAccountModel: Model<XviFcBankAccountDocument>,
    @InjectModel(XviFcUnspentStateFormRow.name)
    private readonly unspentRowModel: Model<XviFcUnspentStateFormRowDocument>,
    @InjectModel(Year.name)
    private readonly yearModel: Model<Year>,
    @InjectConnection()
    private readonly connection: Connection,
    private readonly fileInfoNormalizer: FileInfoNormalizerService,
    private readonly formJsonConfig: RequestExemptionFormJsonConfigService,
    private readonly formJsonService: FormJsonService,
    private readonly ulbEligibilityService: UlbEligibilityService,
    private readonly exemptionResolver: ExemptionResolverService,
  ) {}

  /**
   * Returns the (always blank) Request Exemption field config for starting a new request, plus
   * status-agnostic permissions. This is a "start a new request" page, not a "resume the one
   * request for this ULB+year" page — the backend transparently resolves the right document by
   * `{ulb, year}` at submit time (see `finalSubmit`), so there's nothing to resolve up front here.
   */
  async getForm(
    stateId: string,
    yearId: string,
    user: AuthUser,
  ): Promise<XviFcApiResponse<RequestExemptionGetResponseData>> {
    assertStateAccess(user, stateId);

    const state = await this.stateModel.findById(stateId, { name: 1 }).lean<{ name?: string }>().exec();
    const permissions = this.buildFormPermissions(user, stateId);
    const rawFields = await this.formJsonConfig.loadFields(yearId);
    const fields: HydratedFieldConfig[] = getFieldsByType(rawFields, 'RE_MAIN_FORM_FIELDS').map((field) => ({
      ...field,
      value: field.value ?? null,
    }));

    return xviFcSuccess('Request Exemption form fetched.', {
      stateId,
      yearId,
      stateName: state?.name ?? '',
      fields,
      permissions,
    });
  }

  /**
   * The union of both reason fields' `{id, label}` options for `yearId`, for the "Exemption Status"
   * list's filter dropdown — exposed separately from `getForm` so callers don't need its unrelated
   * fields/permissions. IDs are disjoint by construction, so a flat merge is safe.
   */
  async getReasonOptions(
    stateId: string,
    yearId: string,
    user: AuthUser,
  ): Promise<XviFcApiResponse<RequestExemptionReasonOption[]>> {
    assertStateAccess(user, stateId);

    const [ulbReasons, stateReasons] = await Promise.all([
      this.formJsonConfig.loadReasonOptions(yearId, REASON_FIELD_KEY_ULB),
      this.formJsonConfig.loadReasonOptions(yearId, REASON_FIELD_KEY_STATE, false),
    ]);
    return xviFcSuccess('Request Exemption reason options fetched.', [...ulbReasons, ...stateReasons]);
  }

  /**
   * Final-submits one or more `formId`s at once — the only write path for this form (no draft
   * step). See docs/adr/0001-document-shape-and-write-concurrency.md for the document shape,
   * wholesale-replace semantics, and write-concurrency mechanics.
   */
  async finalSubmit(
    dto: SaveRequestExemptionDto,
    user: AuthUser,
    ip: string,
    userAgent: string,
  ): Promise<XviFcApiResponse<RequestExemptionSaveResponseData>> {
    assertStateAccess(user, dto.stateId);

    const [ulbReasonOptions, stateReasonOptions] = await Promise.all([
      this.formJsonConfig.loadReasonOptions(dto.yearId, REASON_FIELD_KEY_ULB),
      this.formJsonConfig.loadReasonOptions(dto.yearId, REASON_FIELD_KEY_STATE, false),
    ]);
    const reasonLabelById = new Map(
      [...ulbReasonOptions, ...stateReasonOptions].map((option) => [option.id, option.label]),
    );

    const sanitized = this.validateAndSanitize(
      dto.data,
      ulbReasonOptions.map((option) => option.id),
      stateReasonOptions.map((option) => option.id),
    );

    if (sanitized.exemptionFor === 'ULB') {
      await this.assertUlbsEligible(dto.stateId, sanitized.ulbs);
    }

    // One document per ULB, or the single whole-state document (`ulb: null`).
    const targets: (Types.ObjectId | null)[] = sanitized.exemptionFor === 'ULB' ? sanitized.ulbs : [null];
    const existingDocs = await this.assertEveryTargetCanFile(targets, dto, sanitized, reasonLabelById);

    const userOid = new Types.ObjectId(user._id);
    const now = new Date();
    const batchId = new Types.ObjectId();

    const newEntries: ExemptionEntryData[] = sanitized.reasonForExemption.map((formId) => ({
      formId,
      currentFormStatus: FORM_STATUS.UNDER_REVIEW_BY_MOHUA,
      supportingDetails: sanitized.supportingDetails,
      supportingFile: sanitized.supportingFile,
      submittedBy: userOid,
      submittedAt: now,
      decidedBy: null,
      decidedAt: null,
      mohuaRemarks: null,
      batchId,
    }));
    const submittedFormIds = new Set(sanitized.reasonForExemption);

    const session = await this.connection.startSession();
    const savedIds: Types.ObjectId[] = [];
    try {
      session.startTransaction();

      // Sequential on purpose: operations sharing one transaction's session must not run in parallel.
      for (const [i, ulb] of targets.entries()) {
        const existingDoc = existingDocs[i];
        const mergedData: ExemptionEntryData[] = [
          ...(existingDoc?.data ?? []).filter((entry) => !submittedFormIds.has(entry.formId)),
          ...newEntries,
        ];

        if (existingDoc) {
          const updated = await this.model
            .findOneAndUpdate(
              { _id: existingDoc._id, updatedAt: existingDoc.updatedAt },
              { $set: { data: mergedData, updatedBy: userOid } },
              { session },
            )
            .exec();
          if (!updated) {
            throw new ConflictException('This request changed while you were submitting. Reload and try again.');
          }
          savedIds.push(existingDoc._id);
        } else {
          const created = await this.model.create(
            [
              {
                state: new Types.ObjectId(dto.stateId),
                year: new Types.ObjectId(dto.yearId),
                ulb,
                data: mergedData,
                createdBy: userOid,
                updatedBy: userOid,
                isActive: true,
                isDeleted: false,
              },
            ],
            { session },
          );
          savedIds.push(created[0]._id);
        }
      }

      await this.formLogModel.insertMany(
        targets.flatMap((ulb, i) =>
          newEntries.map((entry) => ({
            requestId: savedIds[i],
            ulb,
            year: new Types.ObjectId(dto.yearId),
            formId: entry.formId,
            action: 'SUBMITTED' as const,
            toStatus: FORM_STATUS.UNDER_REVIEW_BY_MOHUA,
            toStatusLabel: getFormStatusLabel(FORM_STATUS.UNDER_REVIEW_BY_MOHUA),
            actorStage: 'STATE' as const,
            userInfo: { userId: userOid, role: user.role, ipAddress: ip ?? null, userAgent: userAgent ?? null },
            snapshot: { supportingDetails: sanitized.supportingDetails, supportingFile: sanitized.supportingFile },
            batchId,
          })),
        ),
        { session },
      );

      await session.commitTransaction();
    } catch (err) {
      await session.abortTransaction();
      // A concurrent filing for the same ULB: a create loses on the unique index, an update on a write conflict.
      if (isMongoDuplicateKeyError(err) || isMongoWriteConflict(err)) {
        throw new ConflictException('Another request for this ULB was just filed. Reload and try again.');
      }
      throw err;
    } finally {
      await session.endSession();
    }

    return xviFcSuccess('Exemption request submitted successfully.', {
      _id: String(savedIds[0]),
      requestIds: savedIds.map(String),
      batchId: String(batchId),
      currentFormStatus: FORM_STATUS.UNDER_REVIEW_BY_MOHUA,
      currentFormStatusLabel: getFormStatusLabel(FORM_STATUS.UNDER_REVIEW_BY_MOHUA),
    });
  }

  /**
   * Every named ULB must be an active, grant-eligible ULB of this state. A ULB of another state (or an
   * unknown id) is an access violation (403); an inactive or excluded ULB of this state is a 409 naming
   * it, since the UI logs the user out on any 403.
   */
  private async assertUlbsEligible(stateId: string, ulbs: Types.ObjectId[]): Promise<void> {
    const eligibleUlbFilter = await this.ulbEligibilityService.getEligibleUlbFilter(stateId, 'XVIFC');
    const eligibleCount = await this.ulbModel.countDocuments({ ...eligibleUlbFilter, _id: { $in: ulbs } });
    if (eligibleCount === ulbs.length) return;

    const [eligible, ownState] = await Promise.all([
      this.ulbModel
        .find({ ...eligibleUlbFilter, _id: { $in: ulbs } }, { _id: 1 })
        .lean<{ _id: Types.ObjectId }[]>()
        .exec(),
      this.ulbModel
        .find({ _id: { $in: ulbs }, state: new Types.ObjectId(stateId) }, { name: 1 })
        .lean<{ _id: Types.ObjectId; name: string }[]>()
        .exec(),
    ]);
    if (ownState.length !== ulbs.length) {
      throw new ForbiddenException(CANTONMENT_BOARD_XVIFC_INELIGIBLE_MESSAGE);
    }
    const eligibleIds = new Set(eligible.map((ulb) => String(ulb._id)));
    const names = ownState.filter((ulb) => !eligibleIds.has(String(ulb._id))).map((ulb) => ulb.name);
    throw new ConflictException(
      `These ULBs are inactive or not eligible for XVI-FC grants: ${names.join(', ')}. Remove them and submit again.`,
    );
  }

  /**
   * Runs every filing check for each target before anything is written, and returns each target's
   * existing document (same order). The per-ULB checks read each form once for all ULBs, then check in
   * memory. One ULB keeps its own 409; with several, one 409 names each blocked ULB and why.
   */
  private async assertEveryTargetCanFile(
    targets: (Types.ObjectId | null)[],
    dto: SaveRequestExemptionDto,
    sanitized: SanitizedSubmission,
    reasonLabelById: Map<number, string>,
  ): Promise<(ExistingDocLean | null)[]> {
    const reasons = sanitized.reasonForExemption;
    if (sanitized.exemptionFor === 'STATE') {
      const existingDoc = await this.resolveExistingDocument(dto.stateId, dto.yearId, null);
      this.assertNoOpenRequest(existingDoc, null, reasons, reasonLabelById);
      await this.assertTargetStateFormsEligible(dto.stateId, dto.yearId, reasons, reasonLabelById);
      return [existingDoc];
    }

    const ulbs = targets as Types.ObjectId[];
    const context = await this.loadUlbFilingContext(ulbs, dto.stateId, dto.yearId, reasons);
    const failures: { ulb: Types.ObjectId; error: ConflictException }[] = [];
    for (const ulb of ulbs) {
      try {
        this.assertUlbCanFile(ulb, context, reasons, reasonLabelById);
      } catch (err) {
        if (!(err instanceof ConflictException)) throw err;
        failures.push({ ulb, error: err });
      }
    }
    if (failures.length === 0) return ulbs.map((ulb) => context.existingByUlb.get(String(ulb)) ?? null);
    if (ulbs.length === 1) throw failures[0].error;

    const ulbInfoById = await this.resolveUlbNames(failures.map((failure) => failure.ulb));
    const details = failures
      .map(
        (failure) => `${ulbInfoById.get(String(failure.ulb))?.name ?? String(failure.ulb)}: ${failure.error.message}`,
      )
      .join(' | ');
    throw new ConflictException(
      `${failures.length} of ${ulbs.length} selected ULBs can't be requested for the chosen reasons. ` +
        `Remove them and submit again. ${details}`,
    );
  }

  /** 409 when the target already has an open (pending or approved) request for one of these reasons. */
  private assertNoOpenRequest(
    existingDoc: ExistingDocLean | null,
    ulb: Types.ObjectId | null,
    reasonForExemption: number[],
    reasonLabelById: Map<number, string>,
  ): void {
    const existingByFormId = new Map((existingDoc?.data ?? []).map((entry) => [entry.formId, entry]));
    const blocked = reasonForExemption
      .map((formId) => existingByFormId.get(formId))
      .filter((entry): entry is ExemptionEntryData => !!entry && !canStateFinalSubmitForm(entry.currentFormStatus));
    if (blocked.length === 0) return;

    const details = blocked
      .map(
        (entry) =>
          `${reasonLabelById.get(entry.formId) ?? `Reason #${entry.formId}`} (${getFormStatusLabel(entry.currentFormStatus)})`,
      )
      .join(', ');
    // ConflictException (409), not ForbiddenException (403) - see
    // docs/adr/0002-eligibility-gating-and-race-window.md for why.
    const subject = ulb ? 'This ULB' : 'This state';
    throw new ConflictException(
      `${subject} already has a request for: ${details}. Check the Exemption Status list, and resubmit ` +
        `that request if it needs revising, rather than filing a new one for the same reason.`,
    );
  }

  /**
   * Paginated, flattened list of this state's own requests for the year — one row per
   * `(document, data[] entry)` pair, newest document first. Backs the "Exemption Status" landing
   * table. Filters and pagination are applied in memory - see CLAUDE.md's "list() filters and
   * paginates in memory" section for why.
   */
  async list(
    stateId: string,
    yearId: string,
    query: GetRequestExemptionListQueryDto,
    user: AuthUser,
  ): Promise<XviFcApiResponse<RequestExemptionListResponseData>> {
    assertStateAccess(user, stateId);

    const page = query.page ?? 1;
    const limit = Math.min(query.limit ?? 10, 100);
    const filter = { state: new Types.ObjectId(stateId), year: new Types.ObjectId(yearId) };

    const [state, docs, ulbReasonOptions, stateReasonOptions] = await Promise.all([
      this.stateModel.findById(stateId, { name: 1 }).lean<{ name?: string }>().exec(),
      this.model.find(filter, { ulb: 1, data: 1, createdAt: 1 }).sort({ createdAt: -1 }).lean<ListRowLean[]>().exec(),
      this.formJsonConfig.loadReasonOptions(yearId, REASON_FIELD_KEY_ULB),
      this.formJsonConfig.loadReasonOptions(yearId, REASON_FIELD_KEY_STATE, false),
    ]);
    const reasonLabelById = new Map(
      [...ulbReasonOptions, ...stateReasonOptions].map((option) => [option.id, option.label]),
    );

    const ulbIds = docs.map((doc) => doc.ulb).filter((id): id is Types.ObjectId => !!id);
    const ulbInfoById = await this.resolveUlbNames(ulbIds);

    let allItems: RequestExemptionListItem[] = docs.flatMap((doc) => {
      const ulbInfo = doc.ulb ? ulbInfoById.get(String(doc.ulb)) : undefined;
      return (doc.data ?? []).map((entry) => ({
        _id: `${String(doc._id)}_${entry.formId}`,
        requestId: String(doc._id),
        formId: entry.formId,
        ulb: doc.ulb
          ? { _id: String(doc.ulb), name: ulbInfo?.name ?? '', censusCode: ulbInfo?.censusCode ?? null }
          : null,
        reasonForExemptionLabel: reasonLabelById.get(entry.formId) ?? `Reason #${entry.formId}`,
        currentFormStatus: entry.currentFormStatus,
        currentFormStatusLabel: getFormStatusLabel(entry.currentFormStatus),
        submittedAt: entry.submittedAt ? new Date(entry.submittedAt).toISOString() : null,
        createdAt: doc.createdAt.toISOString(),
        batchId: entry.batchId ? String(entry.batchId) : null,
      }));
    });

    if (query.reasonForExemption != null) {
      allItems = allItems.filter((item) => item.formId === query.reasonForExemption);
    }
    if (query.status != null) {
      allItems = allItems.filter((item) => item.currentFormStatus === query.status);
    }
    const search = query.search?.trim();
    if (search) {
      const regex = new RegExp(escapeRegex(search), 'i');
      allItems = allItems.filter((item) => regex.test(item.ulb?.name ?? '') || regex.test(item.ulb?.censusCode ?? ''));
    }

    const total = allItems.length;
    const skip = (page - 1) * limit;
    const items = allItems.slice(skip, skip + limit);

    return xviFcSuccess('Request Exemption list fetched.', {
      stateName: state?.name ?? '',
      items,
      page,
      limit,
      total,
      pages: Math.ceil(total / limit),
      canCreate: this.buildFormPermissions(user, stateId).canEdit,
    });
  }

  /** Batch-resolves `{ulbId -> {name, censusCode}}` for a page of list rows. `censusCode` falls back
   *  to `sbCode`, same convention as `listUlbSlbForms`/`listUlbSubmissions`. */
  private async resolveUlbNames(
    ulbIds: Types.ObjectId[],
  ): Promise<Map<string, { name: string; censusCode: string | null }>> {
    if (ulbIds.length === 0) return new Map();

    const ulbs = await this.ulbModel
      .find({ _id: { $in: ulbIds } }, { name: 1, censusCode: 1, sbCode: 1 })
      .lean<{ _id: Types.ObjectId; name: string; censusCode: string | null; sbCode: string | null }[]>()
      .exec();
    return new Map(
      ulbs.map((ulb) => [String(ulb._id), { name: ulb.name, censusCode: ulb.censusCode ?? ulb.sbCode ?? null }]),
    );
  }

  // ─── Helpers ─────────────────────────────────────────────────────────────────

  /** Loads the one document for `{ulb, year}` (per-ULB branch, scoped to this state though the
   *  partial unique `{ulb, year}` index alone already guarantees at most one exists regardless of
   *  state) — or, when `ulb` is `null`, the one whole-state document for `{state, year}` (DB-
   *  enforced by the second partial unique index). `null` if no such document exists yet. */
  private async resolveExistingDocument(
    stateId: string,
    yearId: string,
    ulb: Types.ObjectId | null,
  ): Promise<ExistingDocLean | null> {
    return this.model
      .findOne(
        { state: new Types.ObjectId(stateId), year: new Types.ObjectId(yearId), ulb },
        { state: 1, year: 1, ulb: 1, data: 1, updatedAt: 1 },
      )
      .lean<ExistingDocLean>()
      .exec();
  }

  /** Reads, once for all `ulbs`, every document the requested reasons' checks need. */
  private async loadUlbFilingContext(
    ulbs: Types.ObjectId[],
    stateId: string,
    yearId: string,
    reasonForExemption: number[],
  ): Promise<UlbFilingContext> {
    const state = new Types.ObjectId(stateId);
    const year = new Types.ObjectId(yearId);
    const ulbIn = { $in: ulbs };
    const models: UlbTargetFormModels = { dur: this.durModel, slb: this.slbModel, bankAccount: this.bankAccountModel };
    const sectionFormIds = reasonForExemption.filter((formId) => formId in AFS_SECTION_TYPE_BY_FORM_ID);
    const ulbFormIds = reasonForExemption.filter((formId) => ULB_TARGET_FORM_IDS.includes(formId));

    const [existingDocs, sectionDocs, ulbFormStatuses, electedBody, unspent, automatic] = await Promise.all([
      this.model
        .find({ state, year, ulb: ulbIn }, { state: 1, year: 1, ulb: 1, data: 1, updatedAt: 1 })
        .lean<ExistingDocLean[]>()
        .exec(),
      sectionFormIds.length === 0
        ? Promise.resolve([])
        : this.annualAccountModel
            .find(
              {
                ulb: ulbIn,
                design_year: year,
                sectionType: { $in: sectionFormIds.map((formId) => AFS_SECTION_TYPE_BY_FORM_ID[formId]) },
              },
              { ulb: 1, sectionType: 1, form_status_id: 1 },
            )
            .lean<{ ulb: Types.ObjectId; sectionType: 'audited' | 'unaudited'; form_status_id: number }[]>()
            .exec(),
      Promise.all(ulbFormIds.map((formId) => findUlbTargetFormStatuses(models, formId, ulbs, year))),
      reasonForExemption.includes(EULB_FORM_ID) ? this.loadElectedBodyStatuses(ulbs, state, year, yearId) : null,
      reasonForExemption.includes(FC_UNSPENT_FORM_ID) ? this.loadUnspentRows(ulbs, state, year, yearId) : null,
      this.loadAutomaticExemptions(ulbs, year, reasonForExemption),
    ]);

    const formStatusByFormId = new Map<number, Map<string, number>>();
    for (const formId of sectionFormIds) {
      const sectionType = AFS_SECTION_TYPE_BY_FORM_ID[formId];
      formStatusByFormId.set(
        formId,
        new Map(
          sectionDocs
            .filter((doc) => doc.sectionType === sectionType)
            .map((doc) => [String(doc.ulb), doc.form_status_id]),
        ),
      );
    }
    ulbFormIds.forEach((formId, i) => formStatusByFormId.set(formId, ulbFormStatuses[i]));

    return {
      existingByUlb: new Map(existingDocs.map((doc) => [String(doc.ulb), doc])),
      formStatusByFormId,
      automaticUlbsByFormId: automatic,
      electedBody,
      unspent,
    };
  }

  /** Read from each ULB's own exemption list, since its exempt form record may not exist until someone opens the form. */
  private async loadAutomaticExemptions(
    ulbs: Types.ObjectId[],
    yearId: Types.ObjectId,
    reasonForExemption: number[],
  ): Promise<Map<number, Set<string>>> {
    const [year, ulbDocs] = await Promise.all([
      this.yearModel.findById(yearId, { year: 1 }).lean<{ _id: Types.ObjectId; year: string }>().exec(),
      this.ulbModel
        .find({ _id: { $in: ulbs } }, { startYear: 1, yearAccess: 1 })
        .lean<UlbAccessInput[]>()
        .exec(),
    ]);
    if (!year) return new Map();

    const resolved = await Promise.all(
      reasonForExemption.map((formId) => this.exemptionResolver.resolveBulk(ulbDocs, year, formId)),
    );
    return new Map(
      reasonForExemption.map((formId, i) => [
        formId,
        new Set([...resolved[i]].filter(([, r]) => r.exempted).map(([ulbId]) => ulbId)),
      ]),
    );
  }

  /** Elected Body (23): each ULB's value on the active dataset, and the values that already count as
   *  eligible (Elected Body's own live claim config). A row whose term has ended is left out, so it can be
   *  exempted (state/claim-letter ADR 0012). Null when nothing has been uploaded yet. */
  private async loadElectedBodyStatuses(
    ulbs: Types.ObjectId[],
    state: Types.ObjectId,
    year: Types.ObjectId,
    yearId: string,
  ): Promise<UlbFilingContext['electedBody']> {
    const form = await this.electedBodyFormModel
      .findOne({ state, year }, { activeDatasetVersion: 1 })
      .lean<{ activeDatasetVersion: number }>()
      .exec();
    if (!form) return null;

    // The formjson first: the expiry date field it names is part of the row projection.
    const formJson = await this.formJsonService.findActiveByDesignYearAndFormId(yearId, EULB_FORM_ID);
    const rowMatch = formJson.claimEligibility?.evaluator?.config as ClaimEligibilityRowMatchConfig | undefined;
    const expiryPolicy = readRowExpiryPolicy(formJson.claimEligibility);
    const projection: Record<string, 1> = { ulbId: 1, electedBodyStatus: 1, rowStatus: 1 };
    if (expiryPolicy) projection[expiryPolicy.dateField] = 1;
    const rows = await this.electedBodyRowModel
      .find({ ulbId: { $in: ulbs }, year, datasetVersion: form.activeDatasetVersion, isActive: true }, projection)
      .lean<(Record<string, unknown> & { ulbId: Types.ObjectId; electedBodyStatus?: string })[]>()
      .exec();

    // An SO-approved row is never "ended" (skipRowStatuses), as in MoHUA's decide-time check.
    const asOf = new Date();
    const counted = rows.filter(
      (row) =>
        row.electedBodyStatus &&
        !isEndedTermBlocked(
          expiryPolicy,
          row.electedBodyStatus,
          expiryPolicy ? row[expiryPolicy.dateField] : null,
          asOf,
          row['rowStatus'],
        ),
    );
    return {
      eligibleValues: rowMatch?.rowEligibleValues ?? [],
      statusByUlb: new Map(counted.map((row) => [String(row.ulbId), row.electedBodyStatus!])),
      ulbsWithRow: new Set(rows.map((row) => String(row.ulbId))),
    };
  }

  /** FC Unspent (25): each ULB's active row in the State's declaration, read with formjson 25's own
   *  claim config (the row field, its eligible values, and whether no row counts as eligible). */
  private async loadUnspentRows(
    ulbs: Types.ObjectId[],
    state: Types.ObjectId,
    year: Types.ObjectId,
    yearId: string,
  ): Promise<UlbFilingContext['unspent']> {
    const formJson = await this.formJsonService.findActiveByDesignYearAndFormId(yearId, FC_UNSPENT_FORM_ID);
    const rowMatch = formJson.claimEligibility?.evaluator?.config as ClaimEligibilityRowMatchConfig | undefined;
    const rowField = rowMatch?.rowStatusField ?? 'eligibility';
    const rows = await this.unspentRowModel
      .find({ state, year, ulbId: { $in: ulbs }, isActive: true }, { ulbId: 1, [rowField]: 1 })
      .lean<(Record<string, unknown> & { ulbId: Types.ObjectId })[]>()
      .exec();
    return {
      rowField,
      eligibleValues: rowMatch?.rowEligibleValues ?? [],
      noRowIsEligible: rowMatch?.defaultWhenNoRow === 'ELIGIBLE',
      rowByUlb: new Map(rows.map((row) => [String(row.ulbId), row])),
    };
  }

  /**
   * The filing checks for one ULB, in memory: no open request for the same reason, and each reason's
   * target still has something to exempt (409 otherwise). See
   * docs/adr/0002-eligibility-gating-and-race-window.md for why each reason is checked differently.
   */
  private assertUlbCanFile(
    ulb: Types.ObjectId,
    context: UlbFilingContext,
    reasonForExemption: number[],
    reasonLabelById: Map<number, string>,
  ): void {
    const key = String(ulb);
    this.assertNoOpenRequest(context.existingByUlb.get(key) ?? null, ulb, reasonForExemption, reasonLabelById);

    // The claim check's own rule: an automatic exemption counts only with no form record, or the exempt one. For
    // Elected Body and FC Unspent the record is the ULB's row, so a ULB with a row is judged on it and may need the
    // request.
    const automatic = reasonForExemption.filter((formId) => {
      if (!context.automaticUlbsByFormId.get(formId)?.has(key)) return false;
      if (formId === EULB_FORM_ID) return !context.electedBody?.ulbsWithRow.has(key);
      if (formId === FC_UNSPENT_FORM_ID) return !context.unspent?.rowByUlb.has(key);
      const statusId = context.formStatusByFormId.get(formId)?.get(key);
      return statusId === undefined || statusId === FORM_STATUS.EXEMPTED_ACKNOWLEDGED;
    });
    if (automatic.length > 0) {
      const labels = automatic.map((formId) => reasonLabelById.get(formId) ?? `Reason #${formId}`).join(', ');
      throw new ConflictException(
        `This ULB is already exempt as a new ULB from: ${labels}. No request is needed. ` +
          `Remove this reason and submit again.`,
      );
    }

    // No document at all = NOT_STARTED-equivalent = eligible; only a present, non-editable status blocks.
    const ineligible = reasonForExemption.flatMap((formId) => {
      const statusId = context.formStatusByFormId.get(formId)?.get(key);
      return statusId !== undefined && !ULB_EDITABLE_STATUS_IDS.includes(statusId) ? [{ formId, statusId }] : [];
    });
    if (ineligible.length > 0) {
      const details = ineligible
        .map((x) => `${reasonLabelById.get(x.formId) ?? `Reason #${x.formId}`} (${describeTargetStatus(x.statusId)})`)
        .join(', ');
      throw new ConflictException(
        `This ULB already has real progress on: ${details}. An exemption can only be requested before the ` +
          `ULB has submitted that form for state review.`,
      );
    }

    const electedBodyStatus = context.electedBody?.statusByUlb.get(key);
    if (electedBodyStatus && context.electedBody!.eligibleValues.includes(electedBodyStatus)) {
      throw new ConflictException(
        `This ULB's Elected Body status is already "${electedBodyStatus}" - ` +
          `${reasonLabelById.get(EULB_FORM_ID) ?? 'Election / ULB constitution status'} can only be ` +
          `requested when the ULB's current status doesn't already meet the requirement.`,
      );
    }

    if (context.unspent) {
      const label = reasonLabelById.get(FC_UNSPENT_FORM_ID) ?? 'Unspent balance';
      const row = context.unspent.rowByUlb.get(key);
      if (!row && context.unspent.noRowIsEligible) {
        throw new ConflictException(
          `This ULB has no unspent balance in the State's declaration, so it already meets the ${label} ` +
            `condition and there is nothing to exempt.`,
        );
      }
      if (row && context.unspent.eligibleValues.includes(row[context.unspent.rowField])) {
        throw new ConflictException(
          `This ULB's row in the State's unspent balance declaration already meets the ${label} condition, ` +
            `so there is nothing to exempt.`,
        );
      }
    }
  }

  /** Whole-state counterpart of `assertUlbCanFile` - only formId 22 (SFC Status) has a
   *  real target form to check today. See docs/adr/0002-eligibility-gating-and-race-window.md. */
  private async assertTargetStateFormsEligible(
    stateId: string,
    yearId: string,
    reasonForExemptionState: number[],
    reasonLabelById: Map<number, string>,
  ): Promise<void> {
    const checkedFormIds = reasonForExemptionState.filter((formId) =>
      STATE_FORM_IDS_WITH_REAL_PROGRESS_CHECK.has(formId),
    );
    if (checkedFormIds.length === 0) return;

    // Only SFC Status (formId 22) is checked today - one query, no per-formId dispatch needed yet.
    const sfcDoc = await this.sfcStatusModel
      .findOne(
        {
          state: new Types.ObjectId(stateId),
          year: new Types.ObjectId(yearId),
          formType: SFC_STATUS_FORM_TYPE,
          isDeleted: false,
        },
        { currentFormStatus: 1 },
      )
      .lean<{ currentFormStatus: number }>()
      .exec();

    // No document at all = NOT_STARTED-equivalent = eligible; only a present, non-editable status blocks.
    if (sfcDoc && !STATE_EDITABLE_STATUS_IDS.includes(sfcDoc.currentFormStatus)) {
      throw new ConflictException(
        `This state already has real progress on: ${reasonLabelById.get(SFC_FORM_ID) ?? 'SFC Status'} ` +
          `(${getFormStatusLabel(sfcDoc.currentFormStatus)}). An exemption can only be requested before ` +
          `SFC Status has been submitted to MoHUA.`,
      );
    }
  }

  /** Validates the `'ULB'`/`'STATE'` branches of `data` separately, not as a union - see CLAUDE.md's
   *  "exemptionFor branching" section for why this split is load-bearing. */
  private validateAndSanitize(
    data: RequestExemptionDataDto,
    allowedUlbReasonFormIds: readonly number[],
    allowedStateReasonFormIds: readonly number[],
  ): SanitizedSubmission {
    const errors: XviFcValidationErrorMap = {};
    const exemptionFor: 'ULB' | 'STATE' = data.exemptionFor === 'STATE' ? 'STATE' : 'ULB';

    let ulbs: Types.ObjectId[] = [];
    let reasonForExemption: number[];

    if (exemptionFor === 'ULB') {
      // The DTO already turns one id into an array; also accept the bare string from internal callers.
      const ulbIds = [...new Set(Array.isArray(data.ulb) ? data.ulb : data.ulb ? [data.ulb] : [])];
      if (ulbIds.length === 0) {
        errors['ulb'] = [{ field: 'ulb', message: 'This field is required.', code: 'required' }];
      } else if (ulbIds.length > MAX_ULBS_PER_REQUEST) {
        errors['ulb'] = [
          {
            field: 'ulb',
            message: `Select at most ${MAX_ULBS_PER_REQUEST} ULBs in one request.`,
            code: 'maxItems',
          },
        ];
      } else {
        ulbs = ulbIds.map((id) => new Types.ObjectId(id));
      }

      reasonForExemption = data.reasonForExemption ?? [];
      if (reasonForExemption.length === 0) {
        errors['reasonForExemption'] = [
          { field: 'reasonForExemption', message: 'This field is required.', code: 'required' },
        ];
      } else {
        const invalid = reasonForExemption.filter((id) => !allowedUlbReasonFormIds.includes(id));
        if (invalid.length > 0) {
          errors['reasonForExemption'] = [
            {
              field: 'reasonForExemption',
              message: `These formIds are not valid exemption reasons: ${invalid.join(', ')}.`,
              code: 'invalidOption',
            },
          ];
        }
      }
    } else {
      reasonForExemption = data.reasonForExemptionState ?? [];
      if (reasonForExemption.length === 0) {
        errors['reasonForExemptionState'] = [
          { field: 'reasonForExemptionState', message: 'This field is required.', code: 'required' },
        ];
      } else {
        const invalid = reasonForExemption.filter((id) => !allowedStateReasonFormIds.includes(id));
        if (invalid.length > 0) {
          errors['reasonForExemptionState'] = [
            {
              field: 'reasonForExemptionState',
              message: `These formIds are not valid exemption reasons: ${invalid.join(', ')}.`,
              code: 'invalidOption',
            },
          ];
        }
      }
    }

    const supportingDetails = data.supportingDetails ?? '';
    if (!supportingDetails) {
      errors['supportingDetails'] = [
        { field: 'supportingDetails', message: 'This field is required.', code: 'required' },
      ];
    } else if (supportingDetails.length < 3 || supportingDetails.length > 500) {
      errors['supportingDetails'] = [
        {
          field: 'supportingDetails',
          message: supportingDetails.length < 3 ? 'Minimum 3 characters required.' : 'Maximum 500 characters allowed.',
          code: supportingDetails.length < 3 ? 'minlength' : 'maxlength',
        },
      ];
    }

    // No "existing" file to diff against - every submission wholesale-builds a fresh entry (see
    // this form's own no-partial-patch design), so there's nothing to preserve/compare here.
    const { file: supportingFile, errors: fileErrors } = this.fileInfoNormalizer.normalizeInboundFileInfo(
      data.supportingFile as unknown as Record<string, unknown> | null,
      null,
      { fieldKey: 'supportingFile', allowedExtensions: ['pdf'], maxSizeKb: 5 * 1024 },
    );
    if (fileErrors.length > 0) errors['supportingFile'] = fileErrors;

    if (Object.keys(errors).length > 0) throwXviFcValidationError(errors);

    return {
      exemptionFor,
      ulbs,
      reasonForExemption,
      supportingDetails,
      supportingFile: supportingFile ?? null,
    };
  }

  private buildFormPermissions(user: AuthUser, stateId: string): RequestExemptionPermissions {
    const perms = new Set(getEffectivePermissions(user));
    const hasAccess = hasStateAccess(user, stateId);
    return {
      canView: perms.has(Permission.VIEW_STATE_FORMS) && hasAccess,
      canEdit: perms.has(Permission.RECOMMEND_EXEMPTIONS) && hasAccess,
      canFinalSubmit: perms.has(Permission.RECOMMEND_EXEMPTIONS) && hasAccess,
    };
  }
}
