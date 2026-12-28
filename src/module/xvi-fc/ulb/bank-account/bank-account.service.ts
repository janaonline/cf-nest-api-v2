import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import axios from 'axios';
import { Model, PipelineStage, Types } from 'mongoose';
import { FileTokenService } from 'src/core/file-token/file-token.service';
import type { AuthUser } from 'src/module/auth/auth-user.interface';
import { AccessLevel, Permission, Scope } from 'src/module/auth/enum/roles-xvi-fc.enum';
import { getEffectivePermissions } from 'src/module/auth/permissions.map';
import { FORM_STATUS, getFormStatusLabel, type FormStatusType } from 'src/common/constants/form-status.constants';
import { assertValidFormStatusTransition } from 'src/common/utils/form-status-transitions';
import type { XviFcApiResponse } from 'src/module/xvi-fc/common/response/xvi-fc-api-response';
import { xviFcSuccess } from 'src/module/xvi-fc/common/response/xvi-fc-response.util';
import { Ulb, UlbDocument } from 'src/schemas/ulb.schema';
import { User, UserDocument } from 'src/schemas/user/user.schema';
import { Year } from 'src/schemas/year.schema';
import { UlbEligibilityService } from 'src/module/ulb-eligibility/ulb-eligibility.service';
import { CANTONMENT_BOARD_XVIFC_INELIGIBLE_MESSAGE } from 'src/module/ulb-eligibility/ulb-eligibility.constants';
import { XviFcBankAccount, XviFcBankAccountDocument } from 'src/schemas/xvi-fc/ulb/xvi-fc-bank-account.schema';
import {
  XviFcBankAccountFormLog,
  XviFcBankAccountFormLogDocument,
} from 'src/schemas/xvi-fc/ulb/xvi-fc-bank-account-form-log.schema';
import { toObjectIdString } from 'src/common/utils/objectid.util';
import { escapeRegex } from 'src/common/utils/regex.util';
import {
  resolveAdcScopeFilter,
  resolveStateScopeFilter,
} from 'src/module/xvi-fc/common/utils/xvi-fc-scope-filter.util';
import {
  canDecideUlb,
  canViewUlb,
  hasUlbDecideAccess,
  hasUlbViewAccess,
  loadUlbOwnership,
  type UlbOwnership,
} from 'src/module/xvi-fc/common/utils/xvi-fc-state-access.util';
import { attachAdcOwnership } from 'src/module/xvi-fc/common/utils/xvi-fc-adc-rows.util';
import { Adc, AdcDocument } from 'src/schemas/adc.schema';
import { isNationalDashboardScope } from 'src/module/xvi-fc/common/utils/xvi-fc-scope.util';
import {
  canStateReviewForm,
  canStateUndoFormApproval,
  canUlbSubmitForm,
  ULB_EDITABLE_STATUS_IDS,
} from 'src/module/xvi-fc/common/utils/xvi-fc-form-status-access.util';
import {
  getNationalUlbStatusLabel,
  getUlbAudienceStatusLabel,
  logActorFor,
  statusLabelFor,
  ULB_FORM_CHANGED_MESSAGE,
} from 'src/module/xvi-fc/common/ulb-form-workflow/ulb-form-workflow.constants';
import { UlbFormWorkflowService } from 'src/module/xvi-fc/common/ulb-form-workflow/ulb-form-workflow.service';
import { BankAccountWorkflowAdapter } from './bank-account-workflow.adapter';
import {
  buildDecisionRecord,
  resolveDeciderName,
  runBulkDecision,
  type BulkDecisionResult,
} from 'src/module/xvi-fc/common/utils/xvi-fc-decision.util';
import { FormReturnedNotificationService } from 'src/module/xvi-fc/common/reminders/form-returned-notification.service';
import type { GetXviFcBankAccountQueryDto } from './dto/get-xvi-fc-bank-account-query.dto';
import { IFSC_REGEX } from './dto/submit-xvi-fc-bank-account.dto';
import type { SubmitXviFcBankAccountDto } from './dto/submit-xvi-fc-bank-account.dto';
import type { BankAccountDecisionDto } from './dto/bank-account-decision.dto';
import type { BulkBankAccountDecisionDto } from './dto/bulk-bank-account-decision.dto';
import type { BankAccountUlbSubmissionsQueryDto } from './dto/bank-account-ulb-submissions-query.dto';
import type {
  BankAccountFormLogEntry,
  VerifiedIfscDetails,
  XviFcBankAccountResponse,
  XviFcIfscLookupResponse,
} from './bank-account.types';
import {
  buildSafeBankAccountResponse,
  encryptAccountNumber,
  getAccountNumberLast4,
  hashAccountNumber,
  maskAccountNumber,
  type SafeBankAccountResponse,
} from './utils/bank-account-security.util';
import { FormJsonService } from 'src/master/form-json/form-json.service';
import { FormJsonConfigService } from 'src/master/form-json-config/form-json-config.service';
import type { SubmissionScope } from 'src/schemas/form-json-config.schema';
import { BANK_ACCOUNT_FORM_ID } from './constants/bank-account-form.constants';
import {
  discretionaryOverlayExpr,
  ExemptionResolverService,
  splitDiscretionaryByStatus,
  splitOverlayCounts,
  statusOrExemptionMatch,
  type DiscretionaryExemptionDisplay,
  type DiscretionaryExemptionStatus,
} from 'src/module/xvi-fc/common/services/exemption-resolver.service';

const BANK_ACCOUNT_FORM_LABEL = 'The PFMS bank account form';

export interface BankAccountPermissions {
  canReview: boolean;
  canApprove: boolean;
  /** True only while the form is Approved by State — the door STATE can still undo through. */
  canUndoApproval: boolean;
  /** Why undo is off at 8, e.g. the ULB is in a claim letter. */
  undoBlockedReason?: string;
}

interface BankAccountSubmissionRow {
  ulbId: Types.ObjectId;
  ulbCode: string;
  censusCode: string;
  ulbName: string;
  formStatus: FormStatusType;
  lastUpdatedAt: Date | null;
  /** When this form entered UNDER_REVIEW_BY_STATE (bankAccount.submittedAt) — see the identical
   *  field on AnnualAccountsService's UlbSubmissionRow for the full rationale. */
  enteredReviewAt: Date | null;
  bankAccountId: Types.ObjectId | null;
  /** The ULB's owning ADC (null = the State DMA reviews it). */
  adcId: Types.ObjectId | null;
  /** The State's discretionary exemption for this ULB's PFMS form, if shown (display only). */
  exemptionStatus: DiscretionaryExemptionStatus | null;
}

interface BankAccountSubmissionsFacetResult {
  data: BankAccountSubmissionRow[];
  totalCount: Array<{ count: number }>;
  counts: Array<{ _id: FormStatusType | DiscretionaryExemptionStatus; count: number }>;
}

interface RazorpayIfscResponse {
  BANK?: string;
  IFSC?: string;
  BRANCH?: string;
  ADDRESS?: string;
  CITY?: string;
  STATE?: string;
  MICR?: string | null;
}

@Injectable()
export class BankAccountService {
  private readonly logger = new Logger(BankAccountService.name);

  constructor(
    @InjectModel(XviFcBankAccount.name)
    private readonly bankAccountModel: Model<XviFcBankAccountDocument>,
    @InjectModel(XviFcBankAccountFormLog.name)
    private readonly formLogModel: Model<XviFcBankAccountFormLogDocument>,
    @InjectModel(Ulb.name)
    private readonly ulbModel: Model<UlbDocument>,
    @InjectModel(User.name)
    private readonly userModel: Model<UserDocument>,
    @InjectModel(Year.name)
    private readonly yearModel: Model<Year>,
    private readonly fileTokenService: FileTokenService,
    private readonly ulbEligibilityService: UlbEligibilityService,
    private readonly formJsonService: FormJsonService,
    private readonly formJsonConfigService: FormJsonConfigService,
    private readonly formReturnedNotification: FormReturnedNotificationService,
    @InjectModel(Adc.name)
    private readonly adcModel: Model<AdcDocument>,
    private readonly workflow: UlbFormWorkflowService,
    private readonly workflowAdapter: BankAccountWorkflowAdapter,
    private readonly exemptionResolverService: ExemptionResolverService,
  ) {}

  /** Signs a proof-file S3 key into a short-lived, inline-viewable download URL. */
  private signProofFileUrl(s3Key: string): string | null {
    return s3Key ? this.fileTokenService.signFileUrl(s3Key, 'inline') : null;
  }

  /**
   * Field-config for the bank-account form (formId 33), Redis-cached the same way as every other
   * formJson consumer via `findActiveByDesignYearAndFormId` — see AnnualAccountsService.getUploadConfig
   * for the identical pattern used by formId 30/31.
   */
  async getFormConfig(yearId: string) {
    const formJson = await this.formJsonService.findActiveByDesignYearAndFormId(yearId, BANK_ACCOUNT_FORM_ID);
    return { meta: formJson.meta ?? {}, data: formJson.data ?? [] };
  }

  async getBankAccount(
    query: GetXviFcBankAccountQueryDto,
    user: AuthUser,
  ): Promise<
    XviFcApiResponse<
      | ((
          | XviFcBankAccountResponse
          // No record yet, but a discretionary exemption to show (same idea as Annual Accounts / DUR).
          | { _id: null }
        ) & {
          permissions: BankAccountPermissions;
          submissionScope: SubmissionScope;
          designYearLabel: string | null;
        } & DiscretionaryExemptionDisplay)
      | null
    >
  > {
    const ulbId = await this.resolveEffectiveUlbId(user, query.ulbId);
    const owner = await this.checkReadAccess(user, ulbId);

    // XVI-FC dynamic year access: ONCE_EVER forms are submitted once and reused across all years.
    // Resolve by ULB only; the existing submission is the single source of truth for every year.
    const formConfig = await this.formJsonConfigService.findByFormId(BANK_ACCOUNT_FORM_ID);
    const submissionScope: SubmissionScope = formConfig?.submissionScope ?? 'PER_YEAR';
    const filter =
      submissionScope === 'ONCE_EVER'
        ? { ulb: new Types.ObjectId(ulbId) }
        : { ulb: new Types.ObjectId(ulbId), designYear: new Types.ObjectId(query.yearId) };

    const [record, exemption] = await Promise.all([
      this.bankAccountModel.findOne(filter).lean().exec(),
      // Exemptions are per year even though the record is once-ever.
      this.exemptionResolverService.resolveDiscretionaryDisplay(
        new Types.ObjectId(ulbId),
        new Types.ObjectId(query.yearId),
        BANK_ACCOUNT_FORM_ID,
      ),
    ]);

    const status = record?.currentFormStatus ?? FORM_STATUS.NOT_STARTED;
    const canDecide = owner ? canDecideUlb(user, owner) : await this.hasDecideAccessToUlb(user, ulbId);
    const permissions = this.buildBankAccountPermissions(user, status, canDecide);
    if (permissions.canUndoApproval && record) {
      const loaded = await this.workflow.load(this.workflowAdapter, { _id: record._id });
      const reason = loaded ? await this.workflow.refusal(this.workflowAdapter, loaded, 'stateUndo') : null;
      if (reason) Object.assign(permissions, { canUndoApproval: false, undoBlockedReason: reason });
    }

    const belongsToDifferentYear =
      !!record && submissionScope === 'ONCE_EVER' && String(record.designYear) !== query.yearId;
    const designYearLabel = belongsToDifferentYear
      ? ((await this.yearModel.findById(record.designYear, { year: 1 }).lean().exec())?.year ?? null)
      : null;

    return xviFcSuccess(
      'Bank account form fetched.',
      record
        ? {
            ...buildSafeBankAccountResponse(record, this.signProofFileUrl.bind(this)),
            permissions,
            submissionScope,
            designYearLabel,
            ...exemption,
          }
        : exemption.exemptionStatus
          ? { _id: null, permissions, submissionScope, designYearLabel: null, ...exemption }
          : null,
    );
  }

  /**
   * ONCE_EVER forms (e.g. PFMS) are submitted once and reused across every year - reject a second
   * submission for a different design year instead of silently creating an ambiguous duplicate.
   * Fast early rejection for the common case, but not the correctness guarantee: concurrent
   * submissions can both pass this preflight check.
   * The {ulb} partial unique index is the atomic backstop; duplicate-key errors from the race are * handled in submitBankAccount.
   * No-op for PER_YEAR forms, and for a same-year resubmission (e.g. STATE returned it for
   * correction), which still goes through the normal upsert below unchanged.
   */
  private async assertNoCrossYearBankAccountRecord(
    ulbObjectId: Types.ObjectId,
    designYearId: string,
    submissionScope: SubmissionScope,
  ): Promise<void> {
    if (submissionScope !== 'ONCE_EVER') return;

    const existing = await this.bankAccountModel.findOne({ ulb: ulbObjectId }, { designYear: 1 }).lean().exec();
    if (!existing || String(existing.designYear) === designYearId) return;

    throw new ConflictException({
      message:
        'Bank account details have already been submitted for a different design year. Edit them from that year instead.',
      existingDesignYearId: String(existing.designYear),
    });
  }

  private submitBlockedError(status: number): ConflictException {
    return new ConflictException(
      `This form cannot be submitted while its status is ${getUlbAudienceStatusLabel(status)}.`,
    );
  }

  /** True for MongoDB/Mongoose duplicate-key errors (E11000) - the code path that means the {ulb}
   *  partial unique index rejected a second ONCE_EVER doc for this ulb, i.e. the race window
   *  assertNoCrossYearBankAccountRecord's preflight check can't fully close on its own. */
  private isDuplicateKeyError(error: unknown): boolean {
    return typeof error === 'object' && error !== null && (error as { code?: number }).code === 11000;
  }

  /** Mirrors Annual Accounts' buildAnnualAccountPermissions — status-aware capability flags for the STATE reviewer UI. */
  private buildBankAccountPermissions(
    user: AuthUser,
    status: FormStatusType,
    /** The ULB's owner may decide (canDecideUlb) — a State user viewing an ADC-owned ULB may not. */
    hasStateAccess: boolean,
  ): BankAccountPermissions {
    const perms = getEffectivePermissions(user);
    const reviewable = canStateReviewForm(status);
    const undoable = canStateUndoFormApproval(status);

    return {
      canReview: hasStateAccess && perms.includes(Permission.REVIEW_ULB_SUBMISSIONS) && reviewable,
      canApprove: hasStateAccess && perms.includes(Permission.APPROVE_ULB_SUBMISSIONS) && reviewable,
      canUndoApproval: hasStateAccess && perms.includes(Permission.APPROVE_ULB_SUBMISSIONS) && undoable,
    };
  }

  private hasDecideAccessToUlb(user: AuthUser, ulbId: Types.ObjectId | string): Promise<boolean> {
    return hasUlbDecideAccess(user, this.ulbModel, ulbId);
  }

  async submitBankAccount(
    dto: SubmitXviFcBankAccountDto,
    user: AuthUser,
    ipAddress: string | null = null,
    userAgent: string | null = null,
  ): Promise<XviFcApiResponse<XviFcBankAccountResponse>> {
    const ulbId = await this.resolveEffectiveUlbId(user, dto.ulbId);
    await this.assertCanSubmitBankAccount(user, ulbId);

    const ulbObjectId = new Types.ObjectId(ulbId);
    const formConfig = await this.formJsonConfigService.findByFormId(BANK_ACCOUNT_FORM_ID);
    const submissionScope: SubmissionScope = formConfig?.submissionScope ?? 'PER_YEAR';
    await this.exemptionResolverService.assertNoLiveDiscretionary(
      ulbObjectId,
      new Types.ObjectId(dto.designYearId),
      BANK_ACCOUNT_FORM_ID,
      BANK_ACCOUNT_FORM_LABEL,
      { anyYear: submissionScope === 'ONCE_EVER' },
    );
    await this.assertNoCrossYearBankAccountRecord(ulbObjectId, dto.designYearId, submissionScope);

    // A resubmit is allowed only while the ULB may edit; never over a State, PMU or SO decision, so the State
    // always decides on what it opened.
    const existing = await this.bankAccountModel
      .findOne({ ulb: ulbObjectId, designYear: new Types.ObjectId(dto.designYearId) }, { currentFormStatus: 1 })
      .lean()
      .exec();
    if (existing?.currentFormStatus != null && !canUlbSubmitForm(existing.currentFormStatus)) {
      throw this.submitBlockedError(existing.currentFormStatus);
    }

    // A code Razorpay does not know yet (e.g. a newly opened branch) is accepted with the ULB-typed details and
    // flagged, so the State checks it against the proof file. Razorpay being unreachable still fails (503).
    const verifiedIfscDetails = await this.verifyIfscCode(dto.ifscCode);
    if (verifiedIfscDetails) this.assertBankDetailsMatchVerifiedIfsc(dto.bankDetails, verifiedIfscDetails);
    const ifscVerified = verifiedIfscDetails !== null;

    const ulb = await this.ulbModel.findById(ulbId, 'state').lean().exec();
    const ulbStateId = toObjectIdString(ulb?.state);
    if (!ulbStateId) {
      throw new BadRequestException('ULB is not mapped to any state.');
    }
    if (ulbStateId !== dto.stateId) {
      throw new ForbiddenException('stateId does not match the ULB state.');
    }

    const stateObjectId = new Types.ObjectId(ulbStateId);
    const designYearObjectId = new Types.ObjectId(dto.designYearId);
    const now = new Date();

    const submittedBy = this.getAuthenticatedUserObjectId(user);
    const secureAccountFields = this.buildSecureAccountFields(dto.accountNumber);
    const proofFileS3Key = this.normalizeS3Key(dto.proofFile.s3Key);
    this.assertProofFileS3Key(proofFileS3Key, ulbId, dto.designYearId);

    const payload = {
      ulb: ulbObjectId,
      state: stateObjectId,
      designYear: designYearObjectId,
      agencyUniqueId: dto.agencyUniqueId,
      agencyName: dto.agencyName,
      slsCode: dto.slsCode,
      ifscCode: dto.ifscCode,
      ifscVerified,
      bankDetails: {
        name: dto.bankDetails.name,
        branch: dto.bankDetails.branch,
        address: dto.bankDetails.address,
        city: dto.bankDetails.city,
        state: dto.bankDetails.state,
        micr: dto.bankDetails.micr ?? null,
      },
      ...secureAccountFields,
      proofFile: {
        originalName: dto.proofFile.originalName,
        mimeType: dto.proofFile.mimeType,
        pages: dto.proofFile.mimeType === 'application/pdf' ? dto.proofFile.pages : null,
        sizeKb: dto.proofFile.sizeKb,
        s3Key: proofFileS3Key,
        sha256: dto.proofFile.sha256,
      },
      submissionScope,
      currentFormStatus: FORM_STATUS.UNDER_REVIEW_BY_STATE,
      currentFormStatusLabel: getFormStatusLabel(FORM_STATUS.UNDER_REVIEW_BY_STATE),
      submittedBy,
      submittedAt: now,
      lastReminderSentAt: null,
      pmuDecision: null,
    };

    let record: (XviFcBankAccount & { _id: Types.ObjectId }) | null;
    try {
      // Pinned on the status read above; only a first submit upserts.
      record = await this.bankAccountModel
        .findOneAndUpdate(
          // A first submit replaces only a form the ULB may still submit: if a concurrent submit already put one
          // under review, it is not matched and the upsert's insert hits the {ulb, designYear} unique index.
          existing
            ? { _id: existing._id, currentFormStatus: existing.currentFormStatus }
            : {
                ulb: ulbObjectId,
                designYear: designYearObjectId,
                $or: [{ currentFormStatus: { $in: [...ULB_EDITABLE_STATUS_IDS] } }, { currentFormStatus: null }],
              },
          { $set: payload },
          { upsert: !existing, new: true, runValidators: true },
        )
        .lean()
        .exec();
    } catch (error) {
      // Backstop for the race assertNoCrossYearBankAccountRecord's preflight check can't fully
      // close on its own - two concurrent submissions for different design years both passing
      // that check before either commits. The {ulb} partial unique index (ONCE_EVER docs only)
      // is what actually enforces this atomically; translate its violation into the same
      // ConflictException shape the preflight check throws in the non-racing case.
      if (this.isDuplicateKeyError(error)) {
        // This year's form became protected after the check above (a concurrent submit): it stays unchanged.
        const sameYear = await this.bankAccountModel
          .findOne({ ulb: ulbObjectId, designYear: designYearObjectId }, { currentFormStatus: 1 })
          .lean()
          .exec();
        if (sameYear?.currentFormStatus != null && !canUlbSubmitForm(sameYear.currentFormStatus)) {
          throw this.submitBlockedError(sameYear.currentFormStatus);
        }
        const other = await this.bankAccountModel.findOne({ ulb: ulbObjectId }, { designYear: 1 }).lean().exec();
        throw new ConflictException({
          message:
            'Bank account details have already been submitted for a different design year. Edit them from that year instead.',
          existingDesignYearId: other ? String(other.designYear) : null,
        });
      }
      throw error;
    }
    if (!record) throw new ConflictException(ULB_FORM_CHANGED_MESSAGE);

    // ponytail: the form is already saved and now locked against resubmits, so a failed log write is reported, not
    // thrown (a retry could not repair it). Put both writes in one transaction if the log must never miss a submit.
    await this.formLogModel
      .create({
        bankAccountId: record._id,
        ulb: ulbObjectId,
        designYear: designYearObjectId,
        action: 'SUBMITTED',
        toStatus: FORM_STATUS.UNDER_REVIEW_BY_STATE,
        toStatusLabel: getFormStatusLabel(FORM_STATUS.UNDER_REVIEW_BY_STATE),
        actorStage: 'ULB',
        userInfo: { userId: new Types.ObjectId(user._id), role: user.role, ipAddress, userAgent },
        filePath: proofFileS3Key,
        ifscCode: record.ifscCode,
        accountNumberMasked: record.accountNumberMasked,
      })
      .catch((error: unknown) =>
        this.logger.error(
          `Bank account SUBMITTED log not written - id=${String(record._id)}`,
          error instanceof Error ? error.stack : String(error),
        ),
      );

    return xviFcSuccess(
      'Bank account form submitted.',
      buildSafeBankAccountResponse(record, this.signProofFileUrl.bind(this)),
    );
  }

  // ─── STATE review decision ───────────────────────────────────────────────────

  async decideBankAccount(
    id: string,
    dto: BankAccountDecisionDto,
    user: AuthUser,
    ipAddress: string | null = null,
    userAgent: string | null = null,
    batchId: string | null = null,
  ): Promise<XviFcApiResponse<XviFcBankAccountResponse>> {
    const record = await this.bankAccountModel.findById(new Types.ObjectId(id)).lean().exec();
    if (!record) throw new NotFoundException('Bank account form not found');
    await this.assertCanStateDecideBankAccount(user, record);
    // Bulk approval never covers an IFSC missing from the bank list: the ULB typed those bank details, so the
    // State must open the form and check them against the proof.
    if (batchId !== null && dto.decision === 'APPROVED' && record.ifscVerified === false) {
      throw new ConflictException(
        'IFSC not verified: open this form and check its bank details against the proof before approving.',
      );
    }

    // State approval now lands on APPROVED_BY_STATE first — STATE can still undo it from
    // there before the (separately-built) Generate Claim Letter feature moves it onward.
    const newStatus = dto.decision === 'APPROVED' ? FORM_STATUS.APPROVED_BY_STATE : FORM_STATUS.RETURNED_BY_STATE;

    assertValidFormStatusTransition(record.currentFormStatus, newStatus);

    const deciderName = await resolveDeciderName(this.userModel, user._id);
    const decision = buildDecisionRecord(dto.decision, dto.note, user, ipAddress, userAgent, deciderName);

    // Pinned on the status and last update read above: a form that changed in between is not decided.
    const updated = await this.bankAccountModel
      .findOneAndUpdate(
        {
          _id: record._id,
          currentFormStatus: record.currentFormStatus,
          ...(record.updatedAt && { updatedAt: record.updatedAt }),
        },
        {
          $set: {
            currentFormStatus: newStatus,
            currentFormStatusLabel: getFormStatusLabel(newStatus),
            stateDecision: decision,
          },
        },
        { new: true },
      )
      .lean()
      .exec();
    if (!updated) throw new ConflictException(ULB_FORM_CHANGED_MESSAGE);

    await this.formLogModel.create({
      bankAccountId: new Types.ObjectId(id),
      ulb: record.ulb,
      designYear: record.designYear,
      action: dto.decision,
      toStatus: newStatus,
      toStatusLabel: getFormStatusLabel(newStatus),
      actorStage: 'STATE',
      userInfo: { userId: new Types.ObjectId(user._id), role: user.role, ipAddress, userAgent },
      ...(dto.note != null && { note: dto.note }),
      ...(record.proofFile?.s3Key != null && { filePath: record.proofFile.s3Key }),
      ...(batchId != null && { batchId }),
      ifscCode: record.ifscCode,
      accountNumberMasked: record.accountNumberMasked,
    });

    this.logger.log(`Bank account ${dto.decision.toLowerCase()} by STATE — id=${id} by user=${user._id}`);

    if (newStatus === FORM_STATUS.RETURNED_BY_STATE) {
      void this.formReturnedNotification.notifyReturned({
        ulbId: record.ulb,
        formName: 'Bank Account',
        note: dto.note ?? null,
      });
    }

    return xviFcSuccess(
      'Bank account decision recorded.',
      buildSafeBankAccountResponse(updated, this.signProofFileUrl.bind(this)),
    );
  }

  /**
   * Reverses a STATE-level Approve decision — only legal while the form is exactly
   * APPROVED_BY_STATE. One atomic write straight back to UNDER_REVIEW_BY_STATE — status
   * UNDO (10) never actually lives on the main record, it appears only as the `toStatus`
   * of the first of two form-log entries this writes (UNDO, then UNDER_REVIEW_BY_STATE).
   */
  async undoApproval(
    id: string,
    user: AuthUser,
    ipAddress: string | null = null,
    userAgent: string | null = null,
  ): Promise<XviFcApiResponse<XviFcBankAccountResponse>> {
    const record = await this.bankAccountModel.findById(new Types.ObjectId(id)).lean().exec();
    if (!record) throw new NotFoundException('Bank account form not found');
    await this.assertCanUndoBankAccountApproval(user, record);

    // The engine refuses while the ULB is in a claim letter and logs 8 -> 10 -> 3.
    await this.workflow.run(
      this.workflowAdapter,
      record._id,
      'stateUndo',
      { expectedStatus: FORM_STATUS.APPROVED_BY_STATE },
      { user, name: await resolveDeciderName(this.userModel, user._id), ipAddress, userAgent },
    );
    const updated = await this.bankAccountModel.findById(record._id).lean().exec();

    this.logger.log(`Bank account approval undone by STATE — id=${id} by user=${user._id}`);
    return xviFcSuccess(
      'Bank account approval undone.',
      buildSafeBankAccountResponse(updated!, this.signProofFileUrl.bind(this)),
    );
  }

  private async assertCanUndoBankAccountApproval(
    user: AuthUser,
    record: { ulb: Types.ObjectId; currentFormStatus: FormStatusType },
  ): Promise<void> {
    if (user.scope !== Scope.STATE && user.scope !== Scope.ADMIN) {
      throw new ForbiddenException('Only STATE or ADMIN users may undo bank account decisions');
    }
    if (user.scope === Scope.STATE && !(await this.hasDecideAccessToUlb(user, record.ulb))) {
      throw new ForbiddenException('You can only decide bank account forms of ULBs you review');
    }
    const perms = getEffectivePermissions(user);
    if (!perms.includes(Permission.APPROVE_ULB_SUBMISSIONS)) {
      throw new ForbiddenException('You do not have permission to approve ULB submissions');
    }
    if (record.currentFormStatus !== FORM_STATUS.APPROVED_BY_STATE) {
      throw new ConflictException(
        `This form's approval cannot be undone while its status is ${getUlbAudienceStatusLabel(record.currentFormStatus)}.`,
      );
    }
  }

  // ─── MoHUA review decision ────────────────────────────────────────────────────

  async decideMohuaBankAccount(
    id: string,
    dto: BankAccountDecisionDto,
    user: AuthUser,
    ipAddress: string | null = null,
    userAgent: string | null = null,
  ): Promise<XviFcApiResponse<XviFcBankAccountResponse>> {
    const record = await this.bankAccountModel.findById(new Types.ObjectId(id)).lean().exec();
    if (!record) throw new NotFoundException('Bank account form not found');
    this.assertCanMohuaDecideBankAccount(user, record);

    const newStatus =
      dto.decision === 'APPROVED' ? FORM_STATUS.SUBMISSION_ACKNOWLEDGED_BY_MOHUA : FORM_STATUS.RETURNED_BY_MOHUA;

    const deciderName = await resolveDeciderName(this.userModel, user._id);
    const decision = buildDecisionRecord(dto.decision, dto.note, user, ipAddress, userAgent, deciderName);

    const updated = await this.bankAccountModel
      .findByIdAndUpdate(
        id,
        {
          $set: {
            currentFormStatus: newStatus,
            currentFormStatusLabel: getFormStatusLabel(newStatus),
            mohuaDecision: decision,
          },
        },
        { new: true },
      )
      .lean()
      .exec();

    await this.formLogModel.create({
      bankAccountId: new Types.ObjectId(id),
      ulb: record.ulb,
      designYear: record.designYear,
      action: dto.decision,
      toStatus: newStatus,
      toStatusLabel: getFormStatusLabel(newStatus),
      actorStage: 'MOHUA',
      userInfo: { userId: new Types.ObjectId(user._id), role: user.role, ipAddress, userAgent },
      ...(dto.note != null && { note: dto.note }),
      ...(record.proofFile?.s3Key != null && { filePath: record.proofFile.s3Key }),
      ifscCode: record.ifscCode,
      accountNumberMasked: record.accountNumberMasked,
    });

    this.logger.log(`Bank account ${dto.decision.toLowerCase()} by MoHUA — id=${id} by user=${user._id}`);
    return xviFcSuccess(
      'Bank account decision recorded.',
      buildSafeBankAccountResponse(updated!, this.signProofFileUrl.bind(this)),
    );
  }

  // ─── Form status audit log ────────────────────────────────────────────────────

  async getBankAccountFormLogs(id: string, user: AuthUser): Promise<XviFcApiResponse<BankAccountFormLogEntry[]>> {
    if (!Types.ObjectId.isValid(id)) {
      throw new BadRequestException('Invalid bank account id.');
    }

    const record = await this.bankAccountModel.findById(id, 'ulb').lean().exec();
    if (!record) throw new NotFoundException('Bank account form not found');
    await this.assertCanViewBankAccountFormLogs(user, record);

    const logs = await this.formLogModel
      .find({ bankAccountId: new Types.ObjectId(id) })
      .sort({ createdAt: -1, _id: -1 })
      .lean()
      .exec();

    return xviFcSuccess(
      'Bank account form log fetched.',
      logs.map((log) => ({
        action: log.action,
        toStatus: log.toStatus,
        toStatusLabel: statusLabelFor(user, log.toStatus, log.toStatusLabel),
        ...logActorFor(user, log.actorStage, log.userInfo.role),
        note: log.note ?? null,
        filePath: log.filePath ?? null,
        batchId: log.batchId ?? null,
        ifscCode: log.ifscCode ?? null,
        accountNumberMasked: log.accountNumberMasked ?? null,
        createdAt: (log as unknown as { createdAt: Date }).createdAt,
      })),
    );
  }

  /** Read-only history view — STATE/MOHUA/ADMIN reviewers only, no form-status gating (unlike decide). */
  private async assertCanViewBankAccountFormLogs(user: AuthUser, record: { ulb: Types.ObjectId }): Promise<void> {
    if (user.scope === Scope.ADMIN) return;

    const perms = getEffectivePermissions(user);

    if (user.scope === Scope.STATE) {
      if (!perms.includes(Permission.REVIEW_ULB_SUBMISSIONS)) {
        throw new ForbiddenException('You do not have permission to review ULB submissions');
      }
      if (!(await hasUlbViewAccess(user, this.ulbModel, record.ulb))) {
        throw new ForbiddenException('You can only view bank account forms of ULBs you have access to');
      }
      return;
    }

    if (user.scope === Scope.MOHUA) {
      if (!perms.includes(Permission.REVIEW_STATE_SUBMISSIONS)) {
        throw new ForbiddenException('You do not have permission to review state submissions');
      }
      return;
    }

    // PMU (reviews these forms) and DoE (read-only) read the same history.
    if (isNationalDashboardScope(user) && perms.includes(Permission.REVIEW_STATE_SUBMISSIONS_PMU)) return;

    throw new ForbiddenException('Access denied.');
  }

  // ─── Bulk STATE review decision ───────────────────────────────────────────────

  async bulkDecideBankAccount(
    dto: BulkBankAccountDecisionDto,
    user: AuthUser,
    ipAddress: string | null = null,
    userAgent: string | null = null,
  ): Promise<XviFcApiResponse<BulkDecisionResult>> {
    const result = await runBulkDecision(dto.ids, (id, batchId) =>
      this.decideBankAccount(id, { decision: dto.decision, note: dto.note }, user, ipAddress, userAgent, batchId),
    );

    this.logger.log(
      `Bulk bank account decision — batchId=${result.batchId} decision=${dto.decision} succeeded=${result.succeeded}/${dto.ids.length} by user=${user._id}`,
    );

    return xviFcSuccess('Bulk decision processed.', result);
  }

  // ─── State-scoped ULB submissions list ───────────────────────────────────────

  /**
   * Paginated list of every ULB in the requester's state for a given design year,
   * joined against that ULB's bank account status. ULB is the primary collection
   * (left-joined to the bank account doc) so ULBs that haven't started still appear,
   * reported as NOT_STARTED.
   */
  async listUlbBankAccounts(
    dto: BankAccountUlbSubmissionsQueryDto,
    user: AuthUser,
  ): Promise<
    XviFcApiResponse<{
      total: number;
      page: number;
      pageSize: number;
      rows: BankAccountSubmissionRow[];
      counts: Record<FormStatusType, number>;
      exemptionCounts: Record<DiscretionaryExemptionStatus, number>;
    }>
  > {
    if (user.scope !== Scope.STATE && user.scope !== Scope.ADMIN) {
      throw new ForbiddenException('Only STATE or ADMIN users may list ULB submissions');
    }
    const perms = getEffectivePermissions(user);
    if (!perms.includes(Permission.REVIEW_ULB_SUBMISSIONS)) {
      throw new ForbiddenException('You do not have permission to review ULB submissions');
    }

    const stateId = resolveStateScopeFilter(user, dto.stateId);
    const adcId = resolveAdcScopeFilter(user);

    const ineligibleUlbTypeIds = await this.ulbEligibilityService.getIneligibleUlbTypeIds('XVIFC');
    const matchStage: Record<string, unknown> = {
      isActive: true,
      ...(ineligibleUlbTypeIds.length ? { ulbType: { $nin: ineligibleUlbTypeIds } } : {}),
    };
    if (stateId) matchStage.state = stateId;
    if (adcId) matchStage.adc = adcId;
    if (dto.search?.trim()) {
      const regex = new RegExp(escapeRegex(dto.search.trim()), 'i');
      matchStage.$or = [{ name: regex }, { code: regex }];
    }

    const sortField = dto.sortField ?? 'ulbName';
    const sortDirection = dto.sortDirection === 'desc' ? -1 : 1;
    const sortStage: Record<string, 1 | -1> =
      sortField === 'formStatus' ? { formStatus: sortDirection } : { name: sortDirection };

    const page = dto.page ?? 1;
    const pageSize = dto.pageSize ?? 20;
    const designYearObjectId = new Types.ObjectId(dto.designYearId);

    // ONCE_EVER scope: join by ulb alone so records from earlier design years still resolve,
    // matching getBankAccount's ONCE_EVER branch. $arrayElemAt(..., 0) is safe because the
    // {ulb} partial unique index guarantees at most one ONCE_EVER match.
    const formConfig = await this.formJsonConfigService.findByFormId(BANK_ACCOUNT_FORM_ID);
    const submissionScope: SubmissionScope = formConfig?.submissionScope ?? 'PER_YEAR';
    // The State's discretionary requests for this year (few), shown over the real status.
    const discretionaryIds = splitDiscretionaryByStatus(
      await this.exemptionResolverService.resolveDiscretionaryForYear(
        designYearObjectId,
        BANK_ACCOUNT_FORM_ID,
        stateId,
      ),
    );

    const pipeline: PipelineStage[] = [
      { $match: matchStage },
      {
        $lookup: {
          from: 'xvifc_bankaccounts',
          let: { ulbId: '$_id' },
          pipeline: [
            {
              $match: {
                $expr:
                  submissionScope === 'ONCE_EVER'
                    ? { $eq: ['$ulb', '$$ulbId'] }
                    : { $and: [{ $eq: ['$ulb', '$$ulbId'] }, { $eq: ['$designYear', designYearObjectId] }] },
              },
            },
          ],
          as: 'bankAccount',
        },
      },
      { $addFields: { bankAccount: { $arrayElemAt: ['$bankAccount', 0] } } },
      {
        $addFields: {
          formStatus: { $ifNull: ['$bankAccount.currentFormStatus', FORM_STATUS.NOT_STARTED] },
          lastUpdatedAt: { $ifNull: ['$bankAccount.updatedAt', null] },
          enteredReviewAt: { $ifNull: ['$bankAccount.submittedAt', null] },
        },
      },
      { $addFields: { exemptionStatus: discretionaryOverlayExpr(discretionaryIds, '$_id', '$formStatus') } },
    ];

    const filter = statusOrExemptionMatch(dto.status, dto.exemptionStatus);
    const statusMatch: PipelineStage.FacetPipelineStage[] = filter ? [{ $match: filter }] : [];

    pipeline.push({
      $facet: {
        data: [
          ...statusMatch,
          { $sort: sortStage },
          { $skip: (page - 1) * pageSize },
          { $limit: pageSize },
          {
            $project: {
              _id: 0,
              ulbId: '$_id',
              ulbCode: '$code',
              censusCode: { $ifNull: ['$censusCode', '$sbCode'] },
              ulbName: '$name',
              formStatus: 1,
              lastUpdatedAt: 1,
              enteredReviewAt: 1,
              bankAccountId: { $ifNull: ['$bankAccount._id', null] },
              adcId: { $ifNull: ['$adc', null] },
              exemptionStatus: 1,
            },
          },
        ],
        totalCount: [...statusMatch, { $count: 'count' }],
        // A row with an exemption shown counts under it, not under its real status.
        counts: [{ $group: { _id: { $ifNull: ['$exemptionStatus', '$formStatus'] }, count: { $sum: 1 } } }],
      },
    });

    const [result] = await this.ulbModel.aggregate<BankAccountSubmissionsFacetResult>(pipeline).exec();
    const rows = await attachAdcOwnership(result?.data ?? [], user, this.adcModel);
    const total = result?.totalCount?.[0]?.count ?? 0;

    const { byStatus, exemptionCounts } = splitOverlayCounts(result?.counts ?? []);
    const counts = Object.fromEntries(
      Object.values(FORM_STATUS)
        .filter((status): status is FormStatusType => status !== FORM_STATUS.NO_STATUS)
        .map((status) => [status, byStatus.get(status) ?? 0]),
    ) as Record<FormStatusType, number>;

    return xviFcSuccess('ULB bank account submissions fetched.', {
      total,
      page,
      pageSize,
      rows,
      counts,
      exemptionCounts,
    });
  }

  /**
   * STATE users are always scoped to their own state; ADMIN may optionally pass one, else sees all.
   * Checks the ULB's current state live (same pattern as assertCanReadBankAccount) rather than the
   * `state` snapshot stored on the bank account record itself — that snapshot is captured once at
   * submission time and goes stale if the ULB's state mapping is corrected afterward.
   */
  private async assertCanStateDecideBankAccount(
    user: AuthUser,
    record: { ulb: Types.ObjectId; currentFormStatus: FormStatusType },
  ): Promise<void> {
    if (user.scope !== Scope.STATE && user.scope !== Scope.ADMIN) {
      throw new ForbiddenException('Only STATE or ADMIN users may decide bank account forms');
    }
    if (user.scope === Scope.STATE && !(await this.hasDecideAccessToUlb(user, record.ulb))) {
      throw new ForbiddenException('You can only decide bank account forms of ULBs you review');
    }
    const perms = getEffectivePermissions(user);
    if (!perms.includes(Permission.APPROVE_ULB_SUBMISSIONS)) {
      throw new ForbiddenException('You do not have permission to review ULB submissions');
    }
    // 409, not 403: the page is just stale, and the UI logs out on 403.
    if (record.currentFormStatus !== FORM_STATUS.UNDER_REVIEW_BY_STATE) {
      throw new ConflictException(
        `This form cannot be decided while its status is ${getUlbAudienceStatusLabel(record.currentFormStatus)}.`,
      );
    }
  }

  private assertCanMohuaDecideBankAccount(user: AuthUser, record: { currentFormStatus: FormStatusType }): void {
    if (user.scope !== Scope.MOHUA && user.scope !== Scope.ADMIN) {
      throw new ForbiddenException('Only MOHUA or ADMIN users may decide bank account forms');
    }
    const perms = getEffectivePermissions(user);
    if (!perms.includes(Permission.APPROVE_STATE_SUBMISSIONS)) {
      throw new ForbiddenException('You do not have permission to review state submissions');
    }
    if (record.currentFormStatus !== FORM_STATUS.UNDER_REVIEW_BY_MOHUA) {
      throw new ConflictException(
        `This form cannot be decided while its status is ${getNationalUlbStatusLabel(record.currentFormStatus)}.`,
      );
    }
  }

  async lookupIfsc(ifscCode: string): Promise<XviFcApiResponse<XviFcIfscLookupResponse>> {
    const normalizedIfsc = (ifscCode ?? '').trim().toUpperCase();
    if (!IFSC_REGEX.test(normalizedIfsc)) {
      throw new BadRequestException('ifscCode must be a valid Indian IFSC code.');
    }

    const data = await this.fetchRazorpayIfscDetails(normalizedIfsc);
    if (!data) {
      throw new NotFoundException('No bank details found for this IFSC code.');
    }

    return xviFcSuccess('IFSC details fetched.', {
      ifscCode: normalizedIfsc,
      bankDetails: {
        name: data.BANK,
        branch: data.BRANCH,
        address: data.ADDRESS ?? '',
        city: data.CITY ?? '',
        state: data.STATE,
        micr: data.MICR ?? null,
      },
    });
  }

  /** Fetches raw IFSC details from Razorpay's public lookup API. Returns null only for an unrecognized IFSC code. */
  private async fetchRazorpayIfscDetails(
    normalizedIfsc: string,
  ): Promise<(RazorpayIfscResponse & { BANK: string; BRANCH: string }) | null> {
    try {
      const { data } = await axios.get<RazorpayIfscResponse>(
        `https://ifsc.razorpay.com/${encodeURIComponent(normalizedIfsc)}`,
      );

      if (!data?.BANK || !data?.BRANCH) {
        return null;
      }
      return data as RazorpayIfscResponse & { BANK: string; BRANCH: string };
    } catch (error) {
      if (axios.isAxiosError(error) && error.response?.status === 404) {
        return null;
      }
      throw new ServiceUnavailableException('Unable to fetch IFSC details. Please try again.');
    }
  }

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
        throw new ForbiddenException('You can only access your own ULB bank account form.');
      }
      return userUlbId;
    }

    if (user.scope === Scope.STATE) {
      if (!normalizedRequestedUlbId) {
        throw new BadRequestException('ulbId is required for STATE users.');
      }
      return normalizedRequestedUlbId;
    }

    if (user.scope === Scope.ADMIN || isNationalDashboardScope(user)) {
      if (!normalizedRequestedUlbId) {
        throw new BadRequestException('ulbId is required for ADMIN, MoHUA, DoE and PMU users.');
      }
      return normalizedRequestedUlbId;
    }

    throw new ForbiddenException('Access denied.');
  }

  async assertCanReadBankAccount(user: AuthUser, ulbId: string): Promise<void> {
    await this.checkReadAccess(user, ulbId);
  }

  /** assertCanReadBankAccount that also returns the ULB ownership it loaded (STATE scope only), for reuse. */
  private async checkReadAccess(user: AuthUser, ulbId: string): Promise<UlbOwnership | null> {
    this.assertValidUlbId(ulbId);

    if (user.scope === Scope.ADMIN) return null;

    // MoHUA, DoE and PMU are central roles (not scoped to a state) and only ever view the bank account
    // (PMU from its Overview, which is the MoHUA dashboard).
    if (isNationalDashboardScope(user)) {
      if (!getEffectivePermissions(user).includes(Permission.VIEW_STATUS_REPORTS)) {
        throw new ForbiddenException('You do not have permission to view bank account forms.');
      }
      return null;
    }

    if (user.scope === Scope.ULB) {
      const userUlbId = toObjectIdString(user.ulb);
      if (!userUlbId || userUlbId !== ulbId) {
        throw new ForbiddenException('You can only access your own ULB bank account form.');
      }
      return null;
    }

    if (user.scope === Scope.STATE) {
      const userStateId = toObjectIdString(user.state);
      if (!userStateId || !Types.ObjectId.isValid(userStateId)) {
        throw new ForbiddenException('Your account is not mapped to any state.');
      }

      const ulb = await loadUlbOwnership(this.ulbModel, ulbId);
      if (!ulb || !canViewUlb(user, ulb)) {
        throw new ForbiddenException('You can only access ULB bank account forms you have access to.');
      }
      return ulb;
    }

    throw new ForbiddenException('Access denied.');
  }

  async assertCanSubmitBankAccount(user: AuthUser, ulbId: string): Promise<void> {
    this.assertValidUlbId(ulbId);
    await this.ulbEligibilityService.assertUlbEligibleForGrantCycle(
      ulbId,
      'XVIFC',
      CANTONMENT_BOARD_XVIFC_INELIGIBLE_MESSAGE,
    );

    if (user.scope === Scope.ADMIN) return;

    if (user.scope === Scope.ULB) {
      if (user.accessLevel === AccessLevel.VIEWER) {
        throw new ForbiddenException('Viewers cannot submit bank account forms.');
      }

      const userUlbId = toObjectIdString(user.ulb);
      if (!userUlbId || userUlbId !== ulbId) {
        throw new ForbiddenException('You can only submit your own ULB bank account form.');
      }
      return;
    }

    if (user.scope === Scope.STATE) {
      throw new ForbiddenException('STATE users cannot submit ULB bank account forms.');
    }

    throw new ForbiddenException('Access denied.');
  }

  private toSafeResponse(record: XviFcBankAccountDocument): SafeBankAccountResponse {
    return buildSafeBankAccountResponse(record, this.signProofFileUrl.bind(this));
  }

  private assertValidUlbId(ulbId: string): void {
    if (!ulbId || !Types.ObjectId.isValid(ulbId)) {
      throw new BadRequestException('Invalid ulbId.');
    }
  }

  private getAuthenticatedUserObjectId(user: AuthUser): Types.ObjectId {
    if (!user?._id || !Types.ObjectId.isValid(user._id)) {
      throw new ForbiddenException('Authenticated user id is missing or invalid.');
    }

    return new Types.ObjectId(user._id);
  }

  private buildSecureAccountFields(accountNumber: string): {
    accountNumberEncrypted: string;
    accountNumberHash: string;
    accountNumberMasked: string;
    accountNumberLast4: string;
  } {
    try {
      return {
        accountNumberEncrypted: encryptAccountNumber(accountNumber),
        accountNumberHash: hashAccountNumber(accountNumber),
        accountNumberMasked: maskAccountNumber(accountNumber),
        accountNumberLast4: getAccountNumberLast4(accountNumber),
      };
    } catch (error) {
      if (error instanceof Error && error.message.startsWith('BANK_ACCOUNT_')) {
        this.logger.error(error.message);
        throw new ServiceUnavailableException(
          'Bank account security configuration is invalid. Please contact support.',
        );
      }

      throw error;
    }
  }

  private normalizeS3Key(value: string): string {
    const trimmedValue = value.trim();
    if (!trimmedValue) return trimmedValue;

    if (/^https?:\/\//i.test(trimmedValue)) {
      try {
        return new URL(trimmedValue).pathname.replace(/^\/+/, '');
      } catch {
        return this.stripUrlQuery(trimmedValue).replace(/^\/+/, '');
      }
    }

    if (/^s3:\/\//i.test(trimmedValue)) {
      try {
        return new URL(trimmedValue).pathname.replace(/^\/+/, '');
      } catch {
        return this.stripUrlQuery(trimmedValue).replace(/^s3:\/\/[^/]+\/?/i, '');
      }
    }

    return this.stripUrlQuery(trimmedValue).replace(/^\/+/, '');
  }

  private assertProofFileS3Key(s3Key: string, ulbId: string, designYearId: string): void {
    const expectedPrefix = `xvi-fc/bank-account/${ulbId}/${designYearId}/proof/`;
    if (!s3Key.startsWith(expectedPrefix)) {
      throw new BadRequestException(
        'proofFile.s3Key must be a bank-account proof object key for this ULB and design year.',
      );
    }
  }

  private stripUrlQuery(fileUrl: string): string {
    return fileUrl.split('?')[0];
  }

  /** Null when Razorpay does not recognise the code; throws 503 (via fetchRazorpayIfscDetails) when it is unreachable. */
  private async verifyIfscCode(ifscCode: string): Promise<VerifiedIfscDetails | null> {
    const normalizedIfsc = (ifscCode ?? '').trim().toUpperCase();
    const data = await this.fetchRazorpayIfscDetails(normalizedIfsc);
    if (!data) return null;

    return {
      bank: data.BANK,
      branch: data.BRANCH,
      address: data.ADDRESS ?? '',
      city: data.CITY ?? '',
      state: data.STATE,
      micr: data.MICR ?? null,
    };
  }

  private assertBankDetailsMatchVerifiedIfsc(
    bankDetails: SubmitXviFcBankAccountDto['bankDetails'],
    verifiedIfscDetails: VerifiedIfscDetails,
  ): void {
    const comparisons: Array<[string, string | null | undefined, string | null | undefined]> = [
      ['bankDetails.name', bankDetails.name, verifiedIfscDetails.bank],
      ['bankDetails.branch', bankDetails.branch, verifiedIfscDetails.branch],
      ['bankDetails.address', bankDetails.address, verifiedIfscDetails.address],
      ['bankDetails.city', bankDetails.city, verifiedIfscDetails.city],
      ['bankDetails.state', bankDetails.state, verifiedIfscDetails.state],
      ['bankDetails.micr', bankDetails.micr ?? null, verifiedIfscDetails.micr ?? null],
    ];

    const mismatch = comparisons.find(([, submitted, verified]) => {
      if (verified === undefined || verified === null || verified === '') return false;
      return (
        String(submitted ?? '')
          .trim()
          .toUpperCase() !== String(verified).trim().toUpperCase()
      );
    });

    if (mismatch) {
      throw new BadRequestException(`${mismatch[0]} does not match the verified IFSC details.`);
    }
  }
}
