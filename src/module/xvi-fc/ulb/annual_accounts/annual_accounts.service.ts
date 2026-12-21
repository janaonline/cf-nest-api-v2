import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
  OnModuleInit,
} from '@nestjs/common';
import { FormJsonService } from '../../../../master/form-json/form-json.service';
import { InjectQueue } from '@nestjs/bullmq';
import { InjectModel } from '@nestjs/mongoose';
import { createHash } from 'crypto';
import { Queue } from 'bullmq';
import { Model, PipelineStage, Types } from 'mongoose';
import { v4 as uuidv4 } from 'uuid';
import { S3Service } from '../../../../core/s3/s3.service';
import { S3UploadService } from '../../../file/s3-upload.service';
import { FileTokenService } from '../../../../core/file-token/file-token.service';
import { assertValidFormStatusTransition } from '../../../../common/utils/form-status-transitions';
import {
  AnnualAccountFormStatus,
  AnnualAccountSectionType,
  DecisionInfo,
  FORM_STATUS_ID,
  PmuDecisionInfo,
  XviFcAnnualAccount,
  XviFcAnnualAccountDocument,
} from '../../../../schemas/xvi-fc/annual-account.schema';
import {
  XviFcAnnualAccountUploadHistory,
  XviFcAnnualAccountUploadHistoryDocument,
} from '../../../../schemas/xvi-fc/annual-account-upload-history.schema';
import {
  FormLogDocumentEntry,
  buildFormLogDocumentEntry,
  XviFcAnnualAccountFormLog,
  XviFcAnnualAccountFormLogDocument,
} from '../../../../schemas/xvi-fc/annual-account-form-log.schema';
import { Ulb, UlbDocument } from '../../../../schemas/ulb.schema';
import {
  EXEMPT_DOC_CONFLICT_MESSAGE,
  type ExemptableDocField,
  isDocExemptForState,
} from './annual-account-doc-exemption.util';
import { Year } from '../../../../schemas/year.schema';
import { User, UserDocument } from '../../../../schemas/user/user.schema';
import {
  DiscretionaryExemptionEntry,
  DISCRETIONARY_APPROVED_STATUS,
  DISCRETIONARY_PENDING_STATUS,
  DISCRETIONARY_REJECTED_STATUS,
  ExemptionResolution,
  ExemptionResolverService,
} from '../../common/services/exemption-resolver.service';
import { YearAccessService, type UlbAccessInput } from '../../common/services/year-access.service';
import { FormReturnedNotificationService } from '../../common/reminders/form-returned-notification.service';
import { UlbEligibilityService } from '../../../ulb-eligibility/ulb-eligibility.service';
import { CANTONMENT_BOARD_XVIFC_INELIGIBLE_MESSAGE } from '../../../ulb-eligibility/ulb-eligibility.constants';
import {
  DocumentActionGateDocument,
  XviFcDocumentActionGate,
} from '../../../../schemas/xvi-fc/document-action-gate.schema';
import {
  AUDITORS_REPORT_DOC_ID,
  AUDITORS_REPORT_MIN_PAGES,
  DOC_TYPE_MAP,
  NO_OCR_DOC_IDS,
} from './constants/doc-type-map.constant';
import { UploadDocumentDto } from './dto/upload-document.dto';
import { PresignUploadDto } from './dto/presign-upload.dto';
import { ConfirmUploadDto } from './dto/confirm-upload.dto';
import { DocumentDecisionDto } from './dto/document-decision.dto';
import { SectionDecisionDto } from './dto/section-decision.dto';
import { BulkSectionDecisionDto } from './dto/bulk-section-decision.dto';
import { UlbSubmissionsQueryDto } from './dto/ulb-submissions-query.dto';
import type { AnnualAccountOcrJobData } from './dto/annual-account-ocr-job.dto';
import type { AuthUser } from '../../../auth/auth-user.interface';
import { Scope, Permission } from '../../../auth/enum/roles-xvi-fc.enum';
import { getEffectivePermissions } from '../../../auth/permissions.map';
import { ANNUAL_ACCOUNT_PROCESSING_QUEUE } from '../../../../core/constants/queues';
import {
  canUlbEditForm,
  canUlbSubmitForm,
  ULB_EDITABLE_STATUS_IDS,
} from '../../common/utils/xvi-fc-form-status-access.util';
import {
  decisionActor,
  getNationalUlbStatusLabel,
  getUlbAudienceStatusLabel,
  seesPmu,
  logActorFor,
  pmuReturnInfo,
  ULB_FORM_CHANGED_MESSAGE,
} from '../../common/ulb-form-workflow/ulb-form-workflow.constants';
import { UlbFormWorkflowService } from '../../common/ulb-form-workflow/ulb-form-workflow.service';
import { ANNUAL_ACCOUNT_WORKFLOW_ADAPTERS, AnnualAccountWorkflowAdapter } from './annual-account-workflow.adapter';
import { escapeRegex } from 'src/common/utils/regex.util';
import {
  resolveAdcScopeFilter,
  resolveStateScopeFilter,
} from 'src/module/xvi-fc/common/utils/xvi-fc-scope-filter.util';
import {
  canDecideUlb,
  canViewUlb,
  hasUlbDecideAccess,
  loadUlbOwnership,
  type UlbOwnership,
} from 'src/module/xvi-fc/common/utils/xvi-fc-state-access.util';
import { attachAdcOwnership } from 'src/module/xvi-fc/common/utils/xvi-fc-adc-rows.util';
import { Adc, AdcDocument } from 'src/schemas/adc.schema';
import { isNationalDashboardScope } from 'src/module/xvi-fc/common/utils/xvi-fc-scope.util';
import {
  buildDecisionRecord,
  resolveDeciderName,
  runBulkDecision,
  withoutClientInfo,
  type BulkDecisionResult,
} from 'src/module/xvi-fc/common/utils/xvi-fc-decision.util';
import {
  AnnualAccountPermissions,
  canMohuaDecideAnnualAccount,
  canMohuaReviewAnnualAccount,
  canStateDecideAnnualAccount,
  canStateReviewAnnualAccount,
  canStateUndoSectionApproval,
  canUlbReuploadDocument,
  isAwaitingManualReviewDecision,
  isUploadBlocked,
  UPLOAD_BLOCKED_MESSAGE,
} from './annual-account-status-access.util';
import {
  DOCUMENT_CHANGED_MESSAGE,
  nextPassedReplacements,
  PASSED_REPLACEMENTS_EXHAUSTED_MESSAGE,
  unchangedSlotMatch,
} from 'src/common/utils/manual-review-cooldown.util';

/** The document slot as assertCanUlbUpload read it (null: no slot yet) and its new passedReplacementsUsed. */
type UploadSlotGuard = { slot: Parameters<typeof unchangedSlotMatch>[1]; passedReplacementsUsed: number | null };

/** 'auditedData' | 'unauditedData' section keys as they appear in DTOs/query params, mapped to
 *  the physical-document discriminator (XviFcAnnualAccount.sectionType) below. */
export type AnnualAccountSectionKey = 'auditedData' | 'unauditedData';

const SECTION_KEY_TO_TYPE: Record<AnnualAccountSectionKey, AnnualAccountSectionType> = {
  auditedData: 'audited',
  unauditedData: 'unaudited',
};

/** formId for each section, per the active upload-config formjson documents (30 = audited, 31 = provisional). */
const SECTION_FORM_IDS: Record<AnnualAccountSectionKey, number> = { auditedData: 30, unauditedData: 31 };
const UNDER_REVIEW_BY_STATE_ID = FORM_STATUS_ID[AnnualAccountFormStatus.UNDER_REVIEW_BY_STATE];

/**
 * How long a document may sit at PROCESSING before it's treated as stuck (e.g. the worker
 * died mid-job on a server restart, with nothing left to ever mark it FAILED). Past this
 * threshold, the ULB gets Retry/Re-upload instead of an infinite spinner.
 */
const STALE_PROCESSING_THRESHOLD_MS = 5 * 60 * 1000;

/** Shared with AnnualAccountManualReviewService's email-notification copy. */
export const SECTION_LABELS: Record<AnnualAccountSectionKey, string> = {
  auditedData: 'Audited',
  unauditedData: 'Provisional',
};

/** Display-only status from the Request Exemption flow, not a real form_status.
 *  EXEMPTION_APPROVED and AUTO_EXEMPTED both map to EXEMPTED_ACKNOWLEDGED(12);
 *  only the exemption lookup distinguishes them.
 */
export type ExemptionDisplayStatus =
  | 'EXEMPTION_PENDING'
  | 'EXEMPTION_REJECTED'
  | 'EXEMPTION_APPROVED'
  | 'AUTO_EXEMPTED';

interface UlbSubmissionRow {
  ulbId: Types.ObjectId;
  ulbCode: string;
  censusCode: string;
  ulbName: string;
  formStatus: AnnualAccountFormStatus | ExemptionDisplayStatus;
  formStatusId: number;
  lastUpdatedAt: Date | null;
  /** When this section entered UNDER_REVIEW_BY_STATE (sectionAccount.declaredAt) — the precise
   *  anchor the frontend's "Pending Since" column uses for review-bucket rows, distinct from
   *  lastUpdatedAt which reflects any write, not specifically the review-entry moment. */
  enteredReviewAt: Date | null;
  annualAccountId: Types.ObjectId | null;
  hasManualReviewRequests: boolean;
  /** The ULB's owning ADC (null = the State DMA reviews it). */
  adcId: Types.ObjectId | null;
}

interface UlbSubmissionsFacetResult {
  data: UlbSubmissionRow[];
  totalCount: Array<{ count: number }>;
  counts: Array<{ _id: AnnualAccountFormStatus | ExemptionDisplayStatus; count: number }>;
}

@Injectable()
export class AnnualAccountsService implements OnModuleInit {
  private readonly logger = new Logger(AnnualAccountsService.name);

  constructor(
    @InjectModel(XviFcAnnualAccount.name)
    private readonly annualAccountModel: Model<XviFcAnnualAccountDocument>,

    @InjectModel(XviFcAnnualAccountUploadHistory.name)
    private readonly uploadHistoryModel: Model<XviFcAnnualAccountUploadHistoryDocument>,

    @InjectModel(XviFcAnnualAccountFormLog.name)
    private readonly formLogModel: Model<XviFcAnnualAccountFormLogDocument>,

    @InjectModel(Ulb.name)
    private readonly ulbModel: Model<UlbDocument>,

    @InjectModel(Year.name)
    private readonly yearModel: Model<Year>,

    @InjectModel(User.name)
    private readonly userModel: Model<UserDocument>,

    @InjectModel(XviFcDocumentActionGate.name)
    private readonly actionGateModel: Model<DocumentActionGateDocument>,

    @InjectModel(Adc.name)
    private readonly adcModel: Model<AdcDocument>,

    private readonly s3Service: S3Service,

    private readonly s3UploadService: S3UploadService,

    @InjectQueue(ANNUAL_ACCOUNT_PROCESSING_QUEUE)
    private readonly ocrQueue: Queue<AnnualAccountOcrJobData>,

    private readonly formJsonService: FormJsonService,

    private readonly fileTokenService: FileTokenService,

    private readonly ulbEligibilityService: UlbEligibilityService,

    private readonly formReturnedNotification: FormReturnedNotificationService,

    private readonly exemptionResolverService: ExemptionResolverService,
    private readonly yearAccessService: YearAccessService,
    private readonly workflow: UlbFormWorkflowService,
    @Inject(ANNUAL_ACCOUNT_WORKFLOW_ADAPTERS) private readonly workflowAdapters: AnnualAccountWorkflowAdapter[],
  ) {}

  async onModuleInit() {
    // Drop legacy requirementId-based indexes replaced by docId indexes.
    // Mongoose autoIndex creates new indexes but never drops renamed ones.
    try {
      await this.uploadHistoryModel.collection.dropIndex('annualAccountId_1_section_1_requirementId_1_version_1');
      this.logger.log('Dropped legacy requirementId+version unique index from upload history');
    } catch {
      /* already gone — ignore */
    }
    try {
      await this.uploadHistoryModel.collection.dropIndex('annualAccountId_1_section_1_requirementId_1');
      this.logger.log('Dropped legacy requirementId compound index from upload history');
    } catch {
      /* already gone — ignore */
    }
  }

  // ─── Presign upload URL ──────────────────────────────────────────────────────

  async presignUpload(dto: PresignUploadDto, user: AuthUser) {
    await this.validateUploadPermission(user, { ulbId: dto.ulbId, section: dto.section } as UploadDocumentDto);

    const ext = dto.fileName.split('.').pop()?.toLowerCase();
    if (ext !== 'pdf') {
      throw new BadRequestException('Only PDF files are allowed');
    }

    if (!DOC_TYPE_MAP[dto.docId] && !NO_OCR_DOC_IDS.has(dto.docId)) {
      throw new BadRequestException(`Unknown docId: ${dto.docId}`);
    }

    const uploadId = uuidv4();
    const folder = `xvi-fc/annual-accounts/${dto.ulbId}/${dto.designYearId}/${dto.section}/${dto.docId}`;
    const expiresIn = 300;

    const result = await this.s3UploadService.generatePutSignedUrl({
      fileName: dto.fileName,
      folder,
      mimeType: 'application/pdf',
      uploadId,
      expiresIn,
    });

    this.logger.log(`Presign URL generated — uploadId=${uploadId} docId=${dto.docId}`);

    return { uploadId, presignedUrl: result.url, s3Key: result.path, expiresIn };
  }

  // ─── Confirm upload (presigned URL flow) ─────────────────────────────────────

  async confirmUpload(
    dto: ConfirmUploadDto,
    user: AuthUser,
    ipAddress: string | null = null,
    userAgent: string | null = null,
  ) {
    await this.validateUploadPermission(user, dto as unknown as UploadDocumentDto);
    const slotGuard = await this.assertCanUlbUpload(
      dto.ulbId,
      dto.designYearId,
      dto.section as AnnualAccountSectionKey,
      dto.docId,
    );

    const isNoOcrDoc = NO_OCR_DOC_IDS.has(dto.docId);
    const expectedDocType = isNoOcrDoc ? null : DOC_TYPE_MAP[dto.docId];
    if (!isNoOcrDoc && !expectedDocType) {
      throw new BadRequestException(`Unknown docId: ${dto.docId}`);
    }

    const expectedKeyPrefix = `xvi-fc/annual-accounts/${dto.ulbId}/${dto.designYearId}/${dto.section}/${dto.docId}/`;
    if (!dto.s3Key.startsWith(expectedKeyPrefix)) {
      throw new BadRequestException('Invalid s3Key for this upload');
    }

    try {
      await this.s3Service.headObject(dto.s3Key);
    } catch {
      throw new BadRequestException('File not found in S3 — upload may have failed or expired');
    }

    const pdfBuffer = await this.s3Service.getPdfBufferFromS3(dto.s3Key);
    const sha256 = createHash('sha256').update(pdfBuffer).digest('hex');
    const sizeKb = Math.round((dto.fileSize / 1024) * 100) / 100;
    const pages = await this.s3Service.getPdfPageCountFromBuffer(pdfBuffer);
    if (dto.docId === AUDITORS_REPORT_DOC_ID && pages < AUDITORS_REPORT_MIN_PAGES) {
      throw new BadRequestException(`This document must contain at least ${AUDITORS_REPORT_MIN_PAGES} pages.`);
    }

    // Always the 'audited' anchor document's id, regardless of which section is being
    // uploaded to — see resolveSectionDocument for why every external annualAccountId is
    // this id.
    const annualAccountId = await this.findOrInitialize(dto.ulbId, dto.stateId, dto.designYearId, user);

    const existingCount = await this.uploadHistoryModel.countDocuments({
      annualAccountId: new Types.ObjectId(annualAccountId),
      section: dto.section,
      docId: dto.docId,
    });
    const version = existingCount + 1;
    const versionLabel = `v${version}`;

    const now = new Date();

    const fileInfo = {
      originalName: dto.originalName,
      mimeType: 'application/pdf',
      extension: 'pdf',
      pageCount: pages,
      sizeKb,
      path: dto.s3Key,
      sha256,
    };

    const ocrInfoInit = {
      jobId: null,
      status: null,
      progressStep: null,
      submittedAt: null,
      completedAt: null,
      validationStatus: null,
      validationDetails: null,
      failedChecks: [],
    };

    const currentUpload = {
      uploadId: dto.uploadId,
      version,
      versionLabel,
      file: fileInfo,
      ocrInfo: ocrInfoInit,
      userInfo: {
        userId: new Types.ObjectId(user._id),
        role: user.role,
        ipAddress,
        userAgent,
      },
      uploadedAt: now,
      retryValidationCount: 0,
      retryValidationAt: null,
    };

    const initialProcessingStatus = isNoOcrDoc ? 'PASSED' : 'PROCESSING';

    await this.upsertDocumentSlot(
      annualAccountId,
      dto as unknown as UploadDocumentDto,
      currentUpload,
      user,
      initialProcessingStatus,
      slotGuard,
    );

    await this.uploadHistoryModel.create({
      annualAccountId: new Types.ObjectId(annualAccountId),
      ulb: new Types.ObjectId(dto.ulbId),
      designYear: new Types.ObjectId(dto.designYearId),
      section: dto.section,
      auditType: dto.auditType,
      docId: dto.docId,
      uploadId: dto.uploadId,
      version,
      versionLabel,
      file: fileInfo,
      processingStatus: initialProcessingStatus,
      ocrInfo: ocrInfoInit,
      queue: {
        name: ANNUAL_ACCOUNT_PROCESSING_QUEUE,
        bullJobId: null,
        status: isNoOcrDoc ? 'skipped' : 'waiting',
        attempts: 0,
        maxAttempts: 3,
      },
      error: null,
      startedAt: null,
      userInfo: {
        userId: new Types.ObjectId(user._id),
        role: user.role,
        ipAddress,
        userAgent,
      },
      uploadedAt: now,
    });

    if (!isNoOcrDoc) {
      await this.enqueueOcrJob({
        uploadId: dto.uploadId,
        annualAccountId,
        ulbId: dto.ulbId,
        section: dto.section,
        auditType: dto.auditType,
        docId: dto.docId,
        s3Key: dto.s3Key,
        expectedDocType: expectedDocType!,
        financialYear: dto.year,
      });
    }

    this.logger.log(`Upload confirmed — annualAccountId=${annualAccountId} uploadId=${dto.uploadId}`);

    return {
      annualAccountId,
      uploadId: dto.uploadId,
      section: dto.section,
      docId: dto.docId,
      version,
      versionLabel,
      processingStatus: initialProcessingStatus,
      uploadedAt: now,
    };
  }

  // ─── Retry failed upload ─────────────────────────────────────────────────────

  async retryUpload(id: string, uploadId: string, user: AuthUser) {
    const anchor = await this.annualAccountModel.findById(new Types.ObjectId(id)).lean().exec();
    if (!anchor) throw new NotFoundException('Annual account not found');
    await this.validateViewAccess(anchor, user);

    const historyDoc = await this.uploadHistoryModel
      .findOne({ annualAccountId: new Types.ObjectId(id), uploadId })
      .lean()
      .exec();

    if (!historyDoc) throw new NotFoundException('Upload not found');

    const isStalledProcessing =
      historyDoc.processingStatus === 'PROCESSING' &&
      !!historyDoc.startedAt &&
      Date.now() - historyDoc.startedAt.getTime() > STALE_PROCESSING_THRESHOLD_MS;

    if (historyDoc.processingStatus !== 'FAILED' && !isStalledProcessing) {
      throw new BadRequestException('Only FAILED or stalled uploads can be retried');
    }

    const expectedDocType = DOC_TYPE_MAP[historyDoc.docId];
    if (!expectedDocType) throw new BadRequestException(`Unknown docId: ${historyDoc.docId}`);
    if (
      await this.isDocExemptFor(
        anchor.design_year?.toString(),
        historyDoc.section as AnnualAccountSectionKey,
        historyDoc.docId,
        anchor.state,
      )
    ) {
      throw new ConflictException(EXEMPT_DOC_CONFLICT_MESSAGE);
    }

    const sectionDoc = await this.lookupSectionDoc(anchor, historyDoc.section as AnnualAccountSectionKey);
    if (!sectionDoc) throw new NotFoundException('Section not found');

    const docSlot = (sectionDoc.documents ?? []).find((d: any) => d.docId === historyDoc.docId);
    if (
      isAwaitingManualReviewDecision(
        docSlot?.currentUpload?.ocrInfo?.isManualReviewRequested,
        docSlot?.manualReviewDecision,
      )
    ) {
      throw new ForbiddenException(
        'This document is awaiting manual review and cannot be retried until an ADMIN makes a decision.',
      );
    }

    if (isUploadBlocked(docSlot?.uploadBlockedUntil)) {
      throw new ForbiddenException(UPLOAD_BLOCKED_MESSAGE);
    }

    // Only the slot's current upload can be retried: retrying an older upload from history would flip
    // a newer (possibly PASSED, so locked) upload to PROCESSING and unlock it.
    if (docSlot?.currentUpload?.uploadId !== uploadId) {
      throw new ConflictException('Only the latest upload of this document can be retried.');
    }
    if (docSlot.processingStatus === 'PASSED') {
      throw new BadRequestException('This document has already passed validation and cannot be retried.');
    }

    const retriedAt = new Date();

    // Slot first, conditional on it still holding this not-passed upload (compare-and-set); the
    // history row and the OCR job follow only once that held.
    const retried = await this.annualAccountModel.updateOne(
      {
        _id: sectionDoc._id,
        documents: {
          $elemMatch: {
            docId: historyDoc.docId,
            'currentUpload.uploadId': uploadId,
            processingStatus: { $ne: 'PASSED' },
          },
        },
      },
      {
        $set: {
          'documents.$.processingStatus': 'PROCESSING',
          'documents.$.currentUpload.ocrInfo.jobId': null,
          'documents.$.currentUpload.ocrInfo.status': null,
          'documents.$.currentUpload.ocrInfo.progressStep': null,
          'documents.$.currentUpload.ocrInfo.submittedAt': null,
          'documents.$.currentUpload.ocrInfo.completedAt': null,
          'documents.$.currentUpload.ocrInfo.validationStatus': null,
          'documents.$.currentUpload.ocrInfo.validationDetails': null,
          'documents.$.currentUpload.ocrInfo.failedChecks': [],
          'documents.$.currentUpload.ocrInfo.isManualReviewRequested': false,
          'documents.$.currentUpload.ocrInfo.manualReviewRequestedAt': null,
          'documents.$.currentUpload.retryValidationAt': retriedAt,
        },
        $inc: { 'documents.$.currentUpload.retryValidationCount': 1 },
      },
    );
    if (retried.modifiedCount === 0) throw new ConflictException(DOCUMENT_CHANGED_MESSAGE);

    await this.uploadHistoryModel.updateOne(
      { uploadId },
      {
        $set: {
          processingStatus: 'PROCESSING',
          error: null,
          startedAt: null,
          'ocrInfo.jobId': null,
          'ocrInfo.status': null,
          'ocrInfo.progressStep': null,
          'ocrInfo.submittedAt': null,
          'ocrInfo.completedAt': null,
          'ocrInfo.validationStatus': null,
          'ocrInfo.validationDetails': null,
          'ocrInfo.failedChecks': [],
          'ocrInfo.isManualReviewRequested': false,
          'ocrInfo.manualReviewRequestedAt': null,
          'queue.bullJobId': null,
          'queue.status': 'waiting',
          'queue.attempts': (historyDoc.queue?.attempts ?? 0) + 1,
        },
      },
    );

    await this.enqueueOcrJob({
      uploadId,
      annualAccountId: id,
      ulbId: anchor.ulb.toString(),
      section: historyDoc.section,
      auditType: historyDoc.auditType,
      docId: historyDoc.docId,
      s3Key: historyDoc.file.path,
      expectedDocType,
      financialYear: sectionDoc.year ?? '',
    });

    return { uploadId, status: 'PROCESSING', message: 'Retry queued successfully' };
  }

  // ─── Lookup by ULB + design year ─────────────────────────────────────────────

  async findByUlbAndYear(ulbId: string, designYearId: string, section: AnnualAccountSectionKey, user: AuthUser) {
    // Authorize before any read/write. materializeExemptionStubIfNeeded and
    // revalidateExemptionStubIfNeeded may create, update, reset, or delete documents,
    // so out-of-scope callers must be rejected first. validateViewAccess only reads
    // doc.ulb, so a synthetic object is safe before a document exists.
    const ulbOid = new Types.ObjectId(ulbId);
    await this.validateViewAccess({ ulb: ulbOid }, user);

    // Always look up the 'audited' anchor regardless of which section was requested — that's
    // the id resolveSectionDocument (via getProcessingStatus) expects to resolve against.
    let doc = await this.annualAccountModel
      .findOne({
        ulb: ulbOid,
        design_year: new Types.ObjectId(designYearId),
        sectionType: 'audited',
      })
      .lean()
      .exec();

    // xvi-fc dynamic year access: materialize always runs - it independently determines whether the
    // anchor is missing, exists only as an untouched NOT_STARTED placeholder (a byproduct of an
    // unaudited-only real upload, or of its own not-exempt branch), or needs no action, so gating it
    // on `!doc` alone would miss the placeholder case entirely. revalidate runs whenever a document
    // already exists, to catch an admin having since undone the exemption; it independently no-ops
    // when neither section is a stale stub. Both re-fetch/re-derive from a fresh read afterward.
    // MoHUA, DoE and PMU only view: both of these can write (create, reset or delete a stub), so they never run for them.
    if (!isNationalDashboardScope(user)) {
      await this.materializeExemptionStubIfNeeded(ulbId, designYearId, user);
      if (doc) {
        await this.revalidateExemptionStubIfNeeded(doc, ulbId, designYearId);
      }
    }
    doc = await this.annualAccountModel
      .findOne({
        ulb: ulbOid,
        design_year: new Types.ObjectId(designYearId),
        sectionType: 'audited',
      })
      .lean()
      .exec();

    if (!doc) {
      // Still nothing - the common case (returns plain null, exactly as before) unless there's a
      // discretionary exemption request to report; a PENDING one must still surface (and block)
      // even before the ULB has ever opened this section.
      const exemption = await this.resolveExemptionStatusForResponse(ulbOid, new Types.ObjectId(designYearId), section);
      if (!exemption.exemptionStatus) return null;
      return { annualAccountId: null, ulbName: null, ulbCode: null, data: null, ...exemption };
    }
    return this.getProcessingStatus(doc._id.toString(), section, user);
  }

  /**
   * Called on every findByUlbAndYear visit (not just when the anchor is missing) - checks AFS
   * (formId 30) / PFS (formId 31) exemptions for the current year and upserts stubs so
   * findByUlbAndYear returns an exempted form instead of a blank one. No-ops if neither is exempt.
   *
   * 'audited' is always ensured to exist (preserves findOrInitialize's anchor invariant); its
   * status reflects only formId 30. Because findOrInitialize (and this method's own not-exempt
   * branch below) can leave the anchor sitting as a genuinely untouched NOT_STARTED placeholder
   * long before formId 30 is ever exempt, an insert-only $setOnInsert upsert isn't enough - it
   * would silently no-op against that placeholder forever. So when auditedExempt, an existing
   * anchor is read first and, if it's still just that untouched placeholder (not a real
   * submission, not already a stub), upgraded in place. 'unaudited' is upserted only when formId
   * 31 is exempt, keeping its lazy first-touch behavior otherwise - it has no equivalent
   * placeholder-byproduct path, so a plain insert-only upsert remains correct for it.
   */
  private async materializeExemptionStubIfNeeded(ulbId: string, designYearId: string, user: AuthUser): Promise<void> {
    const ulbOid = new Types.ObjectId(ulbId);
    const designYearOid = new Types.ObjectId(designYearId);

    const ulb = await this.ulbModel.findById(ulbOid, { startYear: 1, yearAccess: 1, state: 1 }).lean().exec();
    if (!ulb) return;
    const year = await this.yearModel
      .findById(designYearOid, { year: 1 })
      .lean<{ _id: Types.ObjectId; year: string }>()
      .exec();
    if (!year) return;

    const exemptFormIds = await this.yearAccessService.getExemptFormIds(ulb, year, [
      SECTION_FORM_IDS.auditedData,
      SECTION_FORM_IDS.unauditedData,
    ]);
    if (exemptFormIds.size === 0) return; // nothing exempt - unchanged behavior, caller still sees a blank form

    const auditedExempt = exemptFormIds.has(SECTION_FORM_IDS.auditedData);
    const unauditedExempt = exemptFormIds.has(SECTION_FORM_IDS.unauditedData);
    const userOid = new Types.ObjectId(user._id);
    const common = {
      yearId: null,
      year: null,
      documents: [],
      state: ulb.state,
      createdBy: userOid,
      modifiedBy: userOid,
    };

    if (auditedExempt) {
      const existingAnchor = await this.annualAccountModel
        .findOne(
          { ulb: ulbOid, design_year: designYearOid, sectionType: 'audited' },
          { form_status: 1, isExemptionStub: 1 },
        )
        .lean()
        .exec();

      if (!existingAnchor) {
        await this.annualAccountModel.findOneAndUpdate(
          { ulb: ulbOid, design_year: designYearOid, sectionType: 'audited' },
          {
            $setOnInsert: {
              ...common,
              form_status: AnnualAccountFormStatus.EXEMPTED_ACKNOWLEDGED,
              form_status_id: FORM_STATUS_ID[AnnualAccountFormStatus.EXEMPTED_ACKNOWLEDGED],
              isExemptionStub: true,
              exemptionMaterializedAt: new Date(),
            },
          },
          { upsert: true },
        );
      } else if (
        existingAnchor.form_status === AnnualAccountFormStatus.NOT_STARTED &&
        existingAnchor.isExemptionStub !== true
      ) {
        // Untouched placeholder - upgrade in place. The filter re-checks the same two conditions
        // so a real upload landing between the read above and this write wins instead of being
        // silently overwritten.
        await this.annualAccountModel.updateOne(
          {
            _id: existingAnchor._id,
            form_status: AnnualAccountFormStatus.NOT_STARTED,
            isExemptionStub: { $ne: true },
          },
          {
            $set: {
              form_status: AnnualAccountFormStatus.EXEMPTED_ACKNOWLEDGED,
              form_status_id: FORM_STATUS_ID[AnnualAccountFormStatus.EXEMPTED_ACKNOWLEDGED],
              isExemptionStub: true,
              exemptionMaterializedAt: new Date(),
              modifiedBy: userOid,
            },
          },
        );
      }
      // else: real activity, or already a stub - leave alone.
    } else {
      // Audited not itself exempt - still must exist once either section is touched. A NOT_STARTED
      // target never needs "upgrading" from anything, so a plain insert-only upsert (no-op against
      // any existing document, whatever its status) is always correct here.
      await this.annualAccountModel.findOneAndUpdate(
        { ulb: ulbOid, design_year: designYearOid, sectionType: 'audited' },
        {
          $setOnInsert: {
            ...common,
            form_status: AnnualAccountFormStatus.NOT_STARTED,
            form_status_id: FORM_STATUS_ID[AnnualAccountFormStatus.NOT_STARTED],
          },
        },
        { upsert: true },
      );
    }

    if (unauditedExempt) {
      await this.annualAccountModel.findOneAndUpdate(
        { ulb: ulbOid, design_year: designYearOid, sectionType: 'unaudited' },
        {
          $setOnInsert: {
            ...common,
            form_status: AnnualAccountFormStatus.EXEMPTED_ACKNOWLEDGED,
            form_status_id: FORM_STATUS_ID[AnnualAccountFormStatus.EXEMPTED_ACKNOWLEDGED],
            isExemptionStub: true,
            exemptionMaterializedAt: new Date(),
          },
        },
        { upsert: true },
      );
    }
  }

  /**
   * Reverse of materializeExemptionStubIfNeeded. Called unconditionally whenever the audited anchor
   * already exists (not gated on the anchor's own isExemptionStub - the unaudited sibling can be a
   * stub needing revalidation even when the anchor itself is a real, non-stub document, and vice
   * versa). One extra lean query for the sibling's stub flag; bails immediately if neither document
   * is a stub. 'unaudited' has nothing else resolving against its _id, so it's always safe to delete
   * outright. 'audited' is the anchor other code requires to exist once either section is touched
   * (see findOrInitialize/resolveSectionDocument), so it can only be deleted once the sibling check
   * below confirms no sibling document remains - otherwise it's reset in place to the same non-stub
   * NOT_STARTED shape materializeExemptionStubIfNeeded already produces for an anchor that exists
   * only because the *other* section was touched first (buildSectionStatus already treats that
   * identically to "no document" - no downstream change needed for that case).
   */
  private async revalidateExemptionStubIfNeeded(
    anchorDoc: { _id: Types.ObjectId; isExemptionStub?: boolean },
    ulbId: string,
    designYearId: string,
  ): Promise<void> {
    const ulbOid = new Types.ObjectId(ulbId);
    const designYearOid = new Types.ObjectId(designYearId);

    const unauditedDoc = await this.annualAccountModel
      .findOne({ ulb: ulbOid, design_year: designYearOid, sectionType: 'unaudited' }, { isExemptionStub: 1 })
      .lean()
      .exec();
    const auditedIsStub = anchorDoc.isExemptionStub === true;
    const unauditedIsStub = unauditedDoc?.isExemptionStub === true;
    if (!auditedIsStub && !unauditedIsStub) return;

    const ulb = await this.ulbModel.findById(ulbOid, { startYear: 1, yearAccess: 1 }).lean().exec();
    const year = await this.yearModel
      .findById(designYearOid, { year: 1 })
      .lean<{ _id: Types.ObjectId; year: string }>()
      .exec();
    if (!ulb || !year) return;

    const stillExempt = await this.yearAccessService.getExemptFormIds(ulb, year, [
      SECTION_FORM_IDS.auditedData,
      SECTION_FORM_IDS.unauditedData,
    ]);

    if (unauditedIsStub && !stillExempt.has(SECTION_FORM_IDS.unauditedData)) {
      await this.annualAccountModel.deleteOne({ _id: unauditedDoc._id, isExemptionStub: true });
    }

    if (auditedIsStub && !stillExempt.has(SECTION_FORM_IDS.auditedData)) {
      // Re-check AFTER the delete above, so undoing both formIds together cleans up to complete
      // absence instead of leaving a stray reset anchor.
      const siblingStillExists = await this.annualAccountModel.exists({
        ulb: ulbOid,
        design_year: designYearOid,
        sectionType: 'unaudited',
      });
      if (siblingStillExists) {
        await this.annualAccountModel.updateOne(
          { _id: anchorDoc._id, isExemptionStub: true },
          {
            $set: {
              form_status: AnnualAccountFormStatus.NOT_STARTED,
              form_status_id: FORM_STATUS_ID[AnnualAccountFormStatus.NOT_STARTED],
              isExemptionStub: false,
              exemptionMaterializedAt: null,
            },
          },
        );
      } else {
        await this.annualAccountModel.deleteOne({ _id: anchorDoc._id, isExemptionStub: true });
      }
    }
  }

  // ─── State-scoped ULB submissions list ───────────────────────────────────────

  /**
   * Paginated list of every ULB in the requester's state for a given design year,
   * joined against that ULB's Annual Account status for the requested section.
   * ULB is the primary collection (left-joined to the account doc) so ULBs that
   * haven't started at all still appear, reported as NOT_STARTED.
   */
  async listUlbSubmissions(dto: UlbSubmissionsQueryDto, user: AuthUser) {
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
      sortField === 'formStatus' ? { formStatusId: sortDirection } : { name: sortDirection };

    const page = dto.page ?? 1;
    const pageSize = dto.pageSize ?? 20;
    const notStarted = AnnualAccountFormStatus.NOT_STARTED;
    const wantSectionType = SECTION_KEY_TO_TYPE[dto.section];
    const yearObjectId = new Types.ObjectId(dto.designYearId);
    const sectionFormId = SECTION_FORM_IDS[dto.section];

    // Resolve exemptions for all candidates before pagination so sorting, counts, and status filters
    // use the correct status. This also handles ULBs with no section document yet.
    // Sources:
    // - AUTOMATIC: year-access exemptions.
    // - DISCRETIONARY: state/request-exemption entries; Pending/Rejected override display status.
    //   Approved and Automatic exemptions both map to EXEMPTED_ACKNOWLEDGED(12), so the lookup
    //   distinguishes them for display.
    const yearDoc = await this.yearModel
      .findById(yearObjectId, { year: 1 })
      .lean<{ _id: Types.ObjectId; year: string }>()
      .exec();
    const candidateUlbs: UlbAccessInput[] = yearDoc
      ? await this.ulbModel.find(matchStage, { startYear: 1, yearAccess: 1 }).lean().exec()
      : [];
    const candidateUlbIds = candidateUlbs.map((ulb) => ulb._id as Types.ObjectId);

    const exemptionByUlbId: Map<string, ExemptionResolution> = yearDoc
      ? await this.exemptionResolverService.resolveBulk(candidateUlbs, yearDoc, sectionFormId)
      : new Map();
    const exemptUlbIds = candidateUlbIds.filter((id) => exemptionByUlbId.get(String(id))?.exempted);

    const discretionaryByUlbId: Map<string, DiscretionaryExemptionEntry> =
      await this.exemptionResolverService.resolveDiscretionaryBulk(candidateUlbIds, yearObjectId, sectionFormId);
    const pendingUlbIds: Types.ObjectId[] = [];
    const rejectedUlbIds: Types.ObjectId[] = [];
    const approvedUlbIds: Types.ObjectId[] = [];
    for (const id of candidateUlbIds) {
      const status = discretionaryByUlbId.get(String(id))?.currentFormStatus;
      if (status === DISCRETIONARY_PENDING_STATUS) pendingUlbIds.push(id);
      else if (status === DISCRETIONARY_REJECTED_STATUS) rejectedUlbIds.push(id);
      else if (status === DISCRETIONARY_APPROVED_STATUS) approvedUlbIds.push(id);
    }

    // Trust sectionAccount's own stored status only when it represents real, settled progress -
    // not when it's missing, a stale exemption stub (admin undid the exemption, nobody has
    // revisited the form yet), or an untouched NOT_STARTED placeholder (the 'audited' anchor
    // findOrInitialize creates the moment *either* section is touched, even when only 'unaudited'
    // was actually uploaded to - see materializeExemptionStubIfNeeded's own doc-comment). Any of
    // those three fall through to the same live exemptUlbIds check used when there's no document
    // at all.
    const trustsStoredSectionStatus = {
      $and: [
        { $ne: [{ $ifNull: ['$sectionAccount', null] }, null] },
        { $ne: ['$sectionAccount.form_status', notStarted] },
        { $ne: ['$sectionAccount.isExemptionStub', true] },
      ],
    };

    const pipeline: PipelineStage[] = [
      { $match: matchStage },
      // 'audited' is always the anchor doc's own id — every annualAccountId this endpoint
      // hands back must be that id regardless of which section tab is being listed.
      {
        $lookup: {
          from: 'xvifc_annualaccounts',
          let: { ulbId: '$_id' },
          pipeline: [
            {
              $match: {
                $expr: {
                  $and: [
                    { $eq: ['$ulb', '$$ulbId'] },
                    { $eq: ['$design_year', new Types.ObjectId(dto.designYearId)] },
                    { $eq: ['$sectionType', 'audited'] },
                  ],
                },
              },
            },
          ],
          as: 'anchorAccount',
        },
      },
      { $addFields: { anchorAccount: { $arrayElemAt: ['$anchorAccount', 0] } } },
      {
        $lookup: {
          from: 'xvifc_annualaccounts',
          let: { ulbId: '$_id' },
          pipeline: [
            {
              $match: {
                $expr: {
                  $and: [
                    { $eq: ['$ulb', '$$ulbId'] },
                    { $eq: ['$design_year', new Types.ObjectId(dto.designYearId)] },
                    { $eq: ['$sectionType', wantSectionType] },
                  ],
                },
              },
            },
          ],
          as: 'sectionAccount',
        },
      },
      { $addFields: { sectionAccount: { $arrayElemAt: ['$sectionAccount', 0] } } },
      {
        $addFields: {
          formStatus: {
            $cond: [
              trustsStoredSectionStatus,
              '$sectionAccount.form_status',
              { $cond: [{ $in: ['$_id', exemptUlbIds] }, AnnualAccountFormStatus.EXEMPTED_ACKNOWLEDGED, notStarted] },
            ],
          },
          formStatusId: {
            $cond: [
              trustsStoredSectionStatus,
              '$sectionAccount.form_status_id',
              {
                $cond: [
                  { $in: ['$_id', exemptUlbIds] },
                  FORM_STATUS_ID[AnnualAccountFormStatus.EXEMPTED_ACKNOWLEDGED],
                  FORM_STATUS_ID[notStarted],
                ],
              },
            ],
          },
          lastUpdatedAt: { $ifNull: ['$sectionAccount.updatedAt', null] },
          enteredReviewAt: { $ifNull: ['$sectionAccount.declaredAt', null] },
          hasManualReviewRequests: {
            $anyElementTrue: {
              $map: {
                input: { $ifNull: ['$sectionAccount.documents', []] },
                as: 'd',
                in: { $ifNull: ['$$d.currentUpload.ocrInfo.isManualReviewRequested', false] },
              },
            },
          },
        },
      },
      // Exemption overlay - applied after the real status is computed.
      // Pending/Rejected can override the display status, but formStatusId always keeps the real status.
      {
        $addFields: {
          formStatus: {
            $switch: {
              branches: [
                { case: { $in: ['$_id', pendingUlbIds] }, then: 'EXEMPTION_PENDING' },
                // Only genuinely untouched (NOT_STARTED) ULBs stay as "Exemption Rejected".
                // Other editable statuses mean work has resumed, so show their live status.
                {
                  case: {
                    $and: [{ $in: ['$_id', rejectedUlbIds] }, { $eq: ['$formStatusId', FORM_STATUS_ID[notStarted]] }],
                  },
                  then: 'EXEMPTION_REJECTED',
                },
                // Approved is display-only; MoHUA approval does not write status 12.
                // So approvedUlbIds alone is enough—no formStatusId check needed.
                { case: { $in: ['$_id', approvedUlbIds] }, then: 'EXEMPTION_APPROVED' },
                {
                  case: { $eq: ['$formStatusId', FORM_STATUS_ID[AnnualAccountFormStatus.EXEMPTED_ACKNOWLEDGED]] },
                  then: 'AUTO_EXEMPTED',
                },
              ],
              default: '$formStatus',
            },
          },
        },
      },
    ];

    const statusMatch: PipelineStage.FacetPipelineStage[] = dto.status?.length
      ? [{ $match: { formStatus: { $in: dto.status } } }]
      : [];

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
              formStatusId: 1,
              lastUpdatedAt: 1,
              enteredReviewAt: 1,
              annualAccountId: { $ifNull: ['$anchorAccount._id', null] },
              hasManualReviewRequests: 1,
              adcId: { $ifNull: ['$adc', null] },
            },
          },
        ],
        totalCount: [...statusMatch, { $count: 'count' }],
        // Counts every status bucket regardless of the status filter above, so stat-card
        // totals stay stable no matter which card/bucket is currently selected.
        counts: [{ $group: { _id: '$formStatus', count: { $sum: 1 } } }],
      },
    });

    const [result] = await this.ulbModel.aggregate<UlbSubmissionsFacetResult>(pipeline).exec();
    const rows = await attachAdcOwnership(result?.data ?? [], user, this.adcModel);
    const total = result?.totalCount?.[0]?.count ?? 0;

    // EXEMPTED_ACKNOWLEDGED itself never appears as a `formStatus` bucket anymore - the overlay
    // stage above always reclassifies it as EXEMPTION_APPROVED or AUTO_EXEMPTED - so its count
    // stays 0 here; both synthetic buckets are counted alongside the real statuses instead.
    const countKeys: (AnnualAccountFormStatus | ExemptionDisplayStatus)[] = [
      ...Object.values(AnnualAccountFormStatus),
      'EXEMPTION_PENDING',
      'EXEMPTION_REJECTED',
      'EXEMPTION_APPROVED',
      'AUTO_EXEMPTED',
    ];
    const counts = Object.fromEntries(
      countKeys.map((status) => [status, result?.counts.find((c) => c._id === status)?.count ?? 0]),
    ) as Record<AnnualAccountFormStatus | ExemptionDisplayStatus, number>;

    return { total, page, pageSize, rows, counts };
  }

  /** STATE users are always scoped to their own state; ADMIN may optionally pass one, else sees all. */
  // ─── Get full details ────────────────────────────────────────────────────────

  async getDetails(id: string, section: AnnualAccountSectionKey, user: AuthUser) {
    const { anchor, sectionDoc } = await this.resolveSectionDocument(id, section);
    await this.validateViewAccess(anchor, user);
    const exemption = await this.resolveExemptionStatusForResponse(anchor.ulb, anchor.design_year, section);

    return {
      annualAccountId: anchor._id,
      data: sectionDoc ? this.toDetailsView(sectionDoc, user) : null,
      ...exemption,
    };
  }

  /** The raw section without S3 keys, IPs or user agents; PMU's decision only as `returnInfo`, and its actor id
   *  (`modifiedBy` after a PMU action) only for readers who see PMU (S7). */
  private toDetailsView(sectionDoc: any, reader: AuthUser) {
    const { pmuDecision, modifiedBy, ...section } = this.stripS3Keys(sectionDoc);
    const view = (d: DecisionInfo | null | undefined) => (d ? this.toDocDecisionView(d, reader) : null);
    return {
      ...section,
      ...(seesPmu(reader) && { modifiedBy }),
      declaredBy: withoutClientInfo(section.declaredBy),
      stateDecision: view(section.stateDecision),
      mohuaDecision: view(section.mohuaDecision),
      returnInfo: pmuReturnInfo(section.form_status_id, pmuDecision),
      documents: (section.documents ?? []).map((d: any) => ({
        ...d,
        stateDecision: view(d.stateDecision),
        currentUpload: d.currentUpload
          ? { ...d.currentUpload, userInfo: withoutClientInfo(d.currentUpload.userInfo) }
          : null,
      })),
    };
  }

  /**
   * Read-only signal for the ULB page: is a discretionary Request Exemption pending or
   * decided for this section, and (for Rejected) why — lets the frontend show a status
   * banner and render read-only while Pending, instead of only hitting the block on the
   * next write (assertNotBlockedByPendingExemption). Approved is also surfaced explicitly
   * so the frontend never has to infer auto vs. discretionary EXEMPTED_ACKNOWLEDGED itself —
   * same distinction listUlbSubmissions' overlay makes.
   */
  private async resolveExemptionStatusForResponse(
    ulb: Types.ObjectId,
    designYear: Types.ObjectId,
    section: AnnualAccountSectionKey,
  ): Promise<{ exemptionStatus: 'PENDING' | 'APPROVED' | 'REJECTED' | null; exemptionMohuaRemarks: string | null }> {
    const entry = await this.exemptionResolverService.resolveDiscretionary(ulb, designYear, SECTION_FORM_IDS[section]);
    if (entry?.currentFormStatus === DISCRETIONARY_PENDING_STATUS)
      return { exemptionStatus: 'PENDING', exemptionMohuaRemarks: null };
    if (entry?.currentFormStatus === DISCRETIONARY_APPROVED_STATUS)
      return { exemptionStatus: 'APPROVED', exemptionMohuaRemarks: null };
    if (entry?.currentFormStatus === DISCRETIONARY_REJECTED_STATUS) {
      return { exemptionStatus: 'REJECTED', exemptionMohuaRemarks: entry.mohuaRemarks };
    }
    return { exemptionStatus: null, exemptionMohuaRemarks: null };
  }

  // ─── Polling status ───────────────────────────────────────────────────────────

  async getProcessingStatus(id: string, section: AnnualAccountSectionKey, user: AuthUser) {
    const { anchor, sectionDoc } = await this.resolveSectionDocument(id, section);
    const owner = await this.validateViewAccess(anchor, user);

    // Drives canReview/canApprove/canUndoApproval — the owner (ADC, or the State for a ULB with no ADC) only.
    const hasStateAccess = owner ? canDecideUlb(user, owner) : await this.hasDecideAccessToUlb(user, anchor.ulb);

    // Batch-fetch startedAt for every currently-PROCESSING document in this section, so a
    // long-stuck upload (e.g. the worker died mid-job on a server restart) can be flagged stale
    // instead of spinning forever with no way out.
    const processingUploadIds: string[] = (sectionDoc?.documents ?? [])
      .filter((d: any) => d.processingStatus === 'PROCESSING' && d.currentUpload?.uploadId)
      .map((d: any) => d.currentUpload.uploadId);

    const startedAtByUploadId = new Map<string, Date>();
    if (processingUploadIds.length) {
      const histories = await this.uploadHistoryModel
        .find({ uploadId: { $in: processingUploadIds } }, 'uploadId startedAt')
        .lean()
        .exec();
      histories.forEach((h) => {
        if (h.startedAt) startedAtByUploadId.set(h.uploadId, h.startedAt);
      });
    }

    const isDocStale = (d: any): boolean => {
      if (d.processingStatus !== 'PROCESSING' || !d.currentUpload?.uploadId) return false;
      const startedAt = startedAtByUploadId.get(d.currentUpload.uploadId);
      return !!startedAt && Date.now() - startedAt.getTime() > STALE_PROCESSING_THRESHOLD_MS;
    };

    const buildSectionStatus = (section: any) => {
      // A section is "not started" either because its document doesn't exist yet (unaudited,
      // never touched) or because it exists only as the anchor placeholder created by the
      // very first upload to *either* section (audited, materialized but never itself
      // uploaded to) — both cases render identically.
      if (!section || section.form_status === AnnualAccountFormStatus.NOT_STARTED) {
        const status = AnnualAccountFormStatus.NOT_STARTED;
        return {
          form_status: status,
          form_status_id: FORM_STATUS_ID[status],
          documents: [],
          permissions: this.buildAnnualAccountPermissions(user, hasStateAccess, status),
          stateDecision: null,
          mohuaDecision: null,
        };
      }
      const fs = (section.form_status ?? AnnualAccountFormStatus.IN_PROGRESS) as AnnualAccountFormStatus;
      return {
        form_status: fs,
        form_status_id: FORM_STATUS_ID[fs] ?? 2,
        yearId: section.yearId,
        year: section.year,
        permissions: this.buildAnnualAccountPermissions(user, hasStateAccess, fs),
        stateDecision: section.stateDecision
          ? {
              status: section.stateDecision.status,
              note: section.stateDecision.note,
              decidedAt: section.stateDecision.decidedAt,
              decidedBy: { name: section.stateDecision.decidedBy?.name ?? null },
            }
          : null,
        mohuaDecision: section.mohuaDecision
          ? {
              status: section.mohuaDecision.status,
              note: section.mohuaDecision.note,
              decidedAt: section.mohuaDecision.decidedAt,
              decidedBy: { name: section.mohuaDecision.decidedBy?.name ?? null },
            }
          : null,
        returnInfo: pmuReturnInfo(FORM_STATUS_ID[fs], section.pmuDecision as PmuDecisionInfo | null),
        documents: (section.documents ?? []).map((d: any) => ({
          docId: d.docId,
          uploadStatus: d.uploadStatus,
          processingStatus: d.processingStatus,
          isStale: isDocStale(d),
          currentUpload: d.currentUpload
            ? {
                uploadId: d.currentUpload.uploadId,
                version: d.currentUpload.version,
                versionLabel: d.currentUpload.versionLabel,
                file: {
                  originalName: d.currentUpload.file?.originalName,
                  mimeType: d.currentUpload.file?.mimeType,
                  pages: d.currentUpload.file?.pages,
                  sizeKb: d.currentUpload.file?.sizeKb,
                  fileUrl: d.currentUpload.file?.path
                    ? this.fileTokenService.signFileUrl(d.currentUpload.file.path, 'inline')
                    : null,
                },
                ocrInfo: d.currentUpload.ocrInfo,
                userInfo: d.currentUpload.userInfo,
                uploadedAt: d.currentUpload.uploadedAt,
                retryValidationCount: d.currentUpload.retryValidationCount ?? 0,
                retryValidationAt: d.currentUpload.retryValidationAt ?? null,
              }
            : null,
          stateDecision: d.stateDecision ? this.toDocDecisionView(d.stateDecision, user) : null,
          manualReviewDecision: d.manualReviewDecision
            ? {
                status: d.manualReviewDecision.status,
                note: d.manualReviewDecision.note,
                decidedAt: d.manualReviewDecision.decidedAt,
                decidedBy: { name: d.manualReviewDecision.decidedBy?.name ?? null },
              }
            : null,
          postRejectionAttemptsUsed: d.postRejectionAttemptsUsed ?? 0,
          passedReplacementsUsed: d.passedReplacementsUsed ?? 0,
          failedUploadsInARow: d.failedUploadsInARow ?? 0,
          manualReviewRejectionCount: d.manualReviewRejectionCount ?? 0,
          uploadBlockedUntil: d.uploadBlockedUntil ?? null,
        })),
      };
    };

    const [ulb, exemption] = await Promise.all([
      this.ulbModel.findById(anchor.ulb).select('name code').lean().exec(),
      this.resolveExemptionStatusForResponse(anchor.ulb, anchor.design_year, section),
    ]);

    const data = buildSectionStatus(sectionDoc);
    // buildAnnualAccountPermissions only knows the section's own status - it has no concept of
    // exemptions. A Pending or Approved exemption blocks the ULB's own write actions
    // (confirmUpload/submitSection/removal - assertNotBlockedByPendingExemption) regardless of
    // section status, so canUpload must reflect that here too. STATE/MoHUA review permissions
    // (canReview/canApprove/canMohuaReview/...) are untouched - a separate question from whether
    // the ULB can write to a section, not addressed by this exemption.
    if (exemption.exemptionStatus === 'PENDING' || exemption.exemptionStatus === 'APPROVED') {
      data.permissions = { ...data.permissions, canUpload: false };
    }
    if (data.permissions.canUndoApproval && sectionDoc) {
      const adapter = this.workflowAdapterFor(section);
      const record = await this.workflow.load(adapter, { _id: sectionDoc._id });
      const reason = record ? await this.workflow.refusal(adapter, record, 'stateUndo') : null;
      if (reason) data.permissions = { ...data.permissions, canUndoApproval: false, undoBlockedReason: reason };
    }

    return {
      annualAccountId: anchor._id,
      ulbName: ulb?.name ?? null,
      ulbCode: ulb?.code ?? null,
      data,
      ...exemption,
    };
  }

  // ─── Form status audit log ────────────────────────────────────────────────────

  async getFormLogs(id: string, section: AnnualAccountSectionKey | undefined, user: AuthUser) {
    const doc = await this.annualAccountModel.findById(new Types.ObjectId(id)).lean().exec();
    if (!doc) throw new NotFoundException('Annual account not found');
    await this.validateViewAccess(doc, user);

    // Every form-log entry (either section) is stamped with the anchor id — see
    // resolveSectionDocument.
    const filter: Record<string, unknown> = { annualAccountId: new Types.ObjectId(id) };
    if (section) filter.section = section;

    const logs = await this.formLogModel.find(filter).sort({ createdAt: -1, _id: -1 }).lean().exec();

    return logs.map((log) => ({
      section: log.section,
      action: log.action,
      toStatus: log.toStatus,
      ...logActorFor(user, log.actorStage, log.userInfo.role),
      note: log.note ?? null,
      batchId: log.batchId ?? null,
      documents: log.documents ?? [],
      createdAt: (log as unknown as { createdAt: Date }).createdAt,
    }));
  }

  // ─── Remove (hard-delete) a document slot ────────────────────────────────────

  async removeDocument(id: string, section: AnnualAccountSectionKey, docId: string, user: AuthUser) {
    const { anchor, sectionDoc } = await this.resolveSectionDocument(id, section);
    await this.validateViewAccess(anchor, user);
    if (!sectionDoc) throw new NotFoundException('Section not found');
    await this.assertNotBlockedByPendingExemption(anchor.ulb, anchor.design_year, section);

    const docSlot = (sectionDoc.documents ?? []).find((d: any) => d.docId === docId);
    if (!docSlot) throw new NotFoundException('Document not found in this section');

    if (!canUlbReuploadDocument(sectionDoc.form_status_id, docSlot.stateDecision)) {
      throw new ConflictException('This document has already been approved and cannot be removed.');
    }

    if (
      isAwaitingManualReviewDecision(
        docSlot.currentUpload?.ocrInfo?.isManualReviewRequested,
        docSlot.manualReviewDecision,
      )
    ) {
      throw new ForbiddenException(
        'This document is awaiting manual review and cannot be removed until an ADMIN makes a decision.',
      );
    }

    if (isUploadBlocked(docSlot.uploadBlockedUntil)) {
      throw new ForbiddenException(UPLOAD_BLOCKED_MESSAGE);
    }

    const passedReplacementsUsed = this.passedReplacementsAfterDiscard(docSlot);

    // Compare-and-set (see upsertDocumentSlot): never removes an upload that changed since the checks.
    const removed = await this.annualAccountModel.updateOne(
      {
        _id: sectionDoc._id,
        form_status_id: { $in: ULB_EDITABLE_STATUS_IDS },
        documents: { $elemMatch: unchangedSlotMatch(docId, docSlot) },
      },
      {
        $set: {
          'documents.$.currentUpload': null,
          'documents.$.uploadStatus': 'NOT_UPLOADED',
          'documents.$.processingStatus': 'NOT_STARTED',
          ...(passedReplacementsUsed !== null ? { 'documents.$.passedReplacementsUsed': passedReplacementsUsed } : {}),
          updatedAt: new Date(),
        },
      },
    );
    if (removed.modifiedCount === 0) throw new ConflictException(DOCUMENT_CHANGED_MESSAGE);

    this.logger.log(`Document removed — annualAccountId=${id} section=${section} docId=${docId} by user=${user._id}`);
    return { annualAccountId: id, section, docId, message: 'Document removed successfully' };
  }

  // ─── Submit section to State DMA ─────────────────────────────────────────────

  async submitSection(
    id: string,
    section: AnnualAccountSectionKey,
    user: AuthUser,
    ipAddress: string | null = null,
    userAgent: string | null = null,
  ) {
    const { anchor, sectionDoc } = await this.resolveSectionDocument(id, section);
    this.validateSubmitAccess(anchor, user);
    await this.assertNotBlockedByPendingExemption(anchor.ulb, anchor.design_year, section);
    await this.ulbEligibilityService.assertUlbEligibleForGrantCycle(
      anchor.ulb,
      'XVIFC',
      CANTONMENT_BOARD_XVIFC_INELIGIBLE_MESSAGE,
    );

    if (!sectionDoc?.documents?.length) {
      throw new BadRequestException('No documents found in this section');
    }

    if (!canUlbSubmitForm(sectionDoc.form_status_id)) {
      throw new ConflictException(
        `This section cannot be submitted while its status is ${getUlbAudienceStatusLabel(sectionDoc.form_status_id)}.`,
      );
    }

    // Resolve which docIds are currently required by the active upload config.
    // This means documents that were previously uploaded but are now hidden in the
    // config (e.g. receipts-payments while temporarily hidden) are not blocking.
    const requiredDocIds = await this.resolveRequiredDocIds(anchor.design_year?.toString(), section, anchor.state);

    const docsToCheck = requiredDocIds
      ? sectionDoc.documents.filter((d: any) => requiredDocIds.includes(d.docId))
      : sectionDoc.documents;

    if (!docsToCheck.length) {
      throw new BadRequestException('No documents found in this section');
    }

    const allPassed = docsToCheck.every((d: any) => d.processingStatus === 'PASSED');
    if (!allPassed) {
      throw new BadRequestException('All documents must pass verification before submitting');
    }

    // A document the state returned stays blocking until the ULB re-uploads a corrected file —
    // OCR passing again doesn't clear a live RETURNED decision on its own.
    const stillReturned = docsToCheck
      .filter((d: any) => this.resolveEffectiveDecision(d)?.status === 'RETURNED')
      .map((d: any) => d.docId as string);
    if (stillReturned.length > 0) {
      throw new BadRequestException(
        `Cannot submit - these documents were returned and must be re-uploaded first: ${stillReturned.join(', ')}`,
      );
    }

    // Also pinned on the files checked above, so a replaced or re-run upload can't slip in.
    const submitted = await this.annualAccountModel.updateOne(
      {
        _id: sectionDoc._id,
        form_status_id: sectionDoc.form_status_id,
        $and: docsToCheck.map((d: any) => ({ documents: { $elemMatch: unchangedSlotMatch(d.docId, d) } })),
      },
      {
        $set: {
          form_status: AnnualAccountFormStatus.UNDER_REVIEW_BY_STATE,
          form_status_id: FORM_STATUS_ID[AnnualAccountFormStatus.UNDER_REVIEW_BY_STATE],
          selfDeclared: true,
          declaredBy: { userId: new Types.ObjectId(user._id), role: user.role, ipAddress, userAgent },
          declaredAt: new Date(),
          lastReminderSentAt: null,
          pmuDecision: null,
          modifiedBy: new Types.ObjectId(user._id),
        },
      },
    );
    if (submitted.matchedCount === 0) throw new ConflictException(ULB_FORM_CHANGED_MESSAGE);

    await this.formLogModel.create({
      annualAccountId: new Types.ObjectId(id),
      ulb: anchor.ulb,
      designYear: anchor.design_year,
      section,
      formId: SECTION_FORM_IDS[section],
      action: 'SUBMITTED',
      toStatus: AnnualAccountFormStatus.UNDER_REVIEW_BY_STATE,
      actorStage: 'ULB',
      userInfo: { userId: new Types.ObjectId(user._id), role: user.role, ipAddress, userAgent },
      // No note, no batch, and no decisions exist yet at submission — the upload-history
      // collection already covers "what documents existed at this point in time".
    });

    this.logger.log(`Section ${section} submitted with self-declaration — annualAccountId=${id} by user=${user._id}`);

    return {
      annualAccountId: id,
      section,
      form_status: AnnualAccountFormStatus.UNDER_REVIEW_BY_STATE,
      form_status_id: FORM_STATUS_ID[AnnualAccountFormStatus.UNDER_REVIEW_BY_STATE],
    };
  }

  // ─── State review decisions ───────────────────────────────────────────────────

  /** Per-document approve/return. Informational only — does not change the section's overall status. */
  async decideDocument(
    id: string,
    docId: string,
    dto: DocumentDecisionDto,
    user: AuthUser,
    ipAddress: string | null = null,
    userAgent: string | null = null,
  ) {
    const { anchor, sectionDoc } = await this.resolveSectionDocument(id, dto.section);
    if (!sectionDoc) throw new NotFoundException('Section not found');
    await this.assertCanDecide(anchor, user, sectionDoc.form_status);

    const docSlot = (sectionDoc.documents ?? []).find((d: any) => d.docId === docId);
    if (!docSlot) throw new NotFoundException('Document not found in this section');

    if (await this.isDocExemptFor(anchor.design_year?.toString(), dto.section, docId, anchor.state)) {
      throw new ConflictException(EXEMPT_DOC_CONFLICT_MESSAGE);
    }
    const requiredDocIds = await this.resolveRequiredDocIds(anchor.design_year?.toString(), dto.section, anchor.state);
    if (requiredDocIds && !requiredDocIds.includes(docId)) {
      throw new BadRequestException('This document is optional and cannot be approved or returned.');
    }

    const deciderName = await resolveDeciderName(this.userModel, user._id);
    const decision = buildDecisionRecord(dto.decision, dto.note, user, ipAddress, userAgent, deciderName);

    // Per-document decisions are informational only — the section's form_status and the
    // form-log audit trail only change on the explicit final "Approve Section"/"Return Section"
    // action (decideSection), not the moment any one document is approved or returned.
    // Provisional until then — STATE can undo it (see undoDocumentDecision) any time before.
    // Pinned on the section still being under State review, so it can't land after Approve/Return Section.
    const decided = await this.annualAccountModel.updateOne(
      { _id: sectionDoc._id, form_status_id: UNDER_REVIEW_BY_STATE_ID, 'documents.docId': docId },
      { $set: { 'documents.$.stateDecision': decision, updatedAt: new Date() } },
    );
    if (decided.matchedCount === 0) throw new ConflictException(ULB_FORM_CHANGED_MESSAGE);

    this.logger.log(
      `Document ${dto.decision.toLowerCase()} — annualAccountId=${id} section=${dto.section} docId=${docId} by user=${user._id}`,
    );

    return this.getProcessingStatus(id, dto.section, user);
  }

  /**
   * Reverts a single document's decision back to undecided. Reuses the exact same gate as
   * decideDocument (assertCanDecide) — so once the section itself is finalized (Approve
   * Section/Return Section moves it past UNDER_REVIEW_BY_STATE), undo is no longer possible,
   * same as making a new decision wouldn't be either. No form-log entry — per-document
   * decisions are provisional until the section is finalized, so undoing one isn't an
   * audit-worthy event on its own.
   */
  async undoDocumentDecision(id: string, section: AnnualAccountSectionKey, docId: string, user: AuthUser) {
    const { anchor, sectionDoc } = await this.resolveSectionDocument(id, section);
    if (!sectionDoc) throw new NotFoundException('Section not found');
    await this.assertCanDecide(anchor, user, sectionDoc.form_status);

    const docSlot = (sectionDoc.documents ?? []).find((d: any) => d.docId === docId);
    if (!docSlot) throw new NotFoundException('Document not found in this section');
    // An exempt document (TS-1398) has no decision to undo: it is not reviewed at all.
    if (await this.isDocExemptFor(anchor.design_year?.toString(), section, docId, anchor.state)) {
      throw new ConflictException(EXEMPT_DOC_CONFLICT_MESSAGE);
    }

    const undone = await this.annualAccountModel.updateOne(
      { _id: sectionDoc._id, form_status_id: UNDER_REVIEW_BY_STATE_ID, 'documents.docId': docId },
      { $set: { 'documents.$.stateDecision': null, updatedAt: new Date() } },
    );
    if (undone.matchedCount === 0) throw new ConflictException(ULB_FORM_CHANGED_MESSAGE);

    this.logger.log(
      `Document decision undone — annualAccountId=${id} section=${section} docId=${docId} by user=${user._id}`,
    );

    return this.getProcessingStatus(id, section, user);
  }

  /**
   * State's final call on a section.
   *
   * APPROVED: legal any time no document currently has a live RETURNED decision. Any
   * document that hasn't been individually decided yet (or whose decision has gone stale
   * because the ULB re-uploaded since) is auto-approved as part of this action, getting its
   * own proper APPROVED entry in stateDecision — the same as if STATE had approved it by hand.
   * Already-approved documents are left untouched.
   *
   * RETURNED: always legal. Only documents with no live decision yet are auto-marked
   * RETURNED (using this same reason) — already-APPROVED documents stay approved and locked
   * (an approved document is never undone by a section-level return), and documents already
   * individually RETURNED keep their own original reason rather than being overwritten.
   */
  async decideSection(
    id: string,
    dto: SectionDecisionDto,
    user: AuthUser,
    ipAddress: string | null = null,
    userAgent: string | null = null,
    batchId: string | null = null,
  ) {
    const { anchor, sectionDoc } = await this.resolveSectionDocument(id, dto.section);
    if (!sectionDoc) throw new NotFoundException('Section not found');
    await this.assertCanDecide(anchor, user, sectionDoc.form_status);

    // Optional documents (e.g. notes-to-accounts) are never approved/returned — individually
    // or via this section-wide sweep — so exclude them from every check below.
    const requiredDocIds = await this.resolveRequiredDocIds(anchor.design_year?.toString(), dto.section, anchor.state);
    const isRequired = (docId: string) => !requiredDocIds || requiredDocIds.includes(docId);

    const documents: any[] = (sectionDoc.documents ?? []).filter((d: any) => isRequired(d.docId as string));
    const effectiveByDoc = documents.map((d) => ({
      docId: d.docId as string,
      effective: this.resolveEffectiveDecision(d),
      filePath: (d.currentUpload?.file?.path as string | undefined) ?? null,
    }));

    if (dto.decision === 'APPROVED') {
      const stillReturned = effectiveByDoc.filter((d) => d.effective?.status === 'RETURNED').map((d) => d.docId);
      if (stillReturned.length > 0) {
        throw new BadRequestException(
          `Cannot approve — these documents are currently returned and must be resolved first: ${stillReturned.join(', ')}`,
        );
      }
    }

    // State approval now lands on APPROVED_BY_STATE first — STATE can still undo it from
    // there before the (separately-built) Generate Claim Letter feature moves it onward.
    const newStatus =
      dto.decision === 'APPROVED'
        ? AnnualAccountFormStatus.APPROVED_BY_STATE
        : AnnualAccountFormStatus.RETURNED_BY_STATE;

    assertValidFormStatusTransition(sectionDoc.form_status_id, FORM_STATUS_ID[newStatus]);

    const deciderName = await resolveDeciderName(this.userModel, user._id);
    const decision = buildDecisionRecord(dto.decision, dto.note, user, ipAddress, userAgent, deciderName);

    // Only documents with no live decision (never decided, or stale after a re-upload) are
    // swept into this bulk action — already-decided documents are left exactly as they are.
    const toBulkDecide = effectiveByDoc.filter((d) => d.effective === null).map((d) => d.docId);

    const decided = await this.annualAccountModel.updateOne(
      { _id: sectionDoc._id, form_status_id: sectionDoc.form_status_id },
      {
        $set: {
          form_status: newStatus,
          form_status_id: FORM_STATUS_ID[newStatus],
          stateDecision: decision,
          modifiedBy: new Types.ObjectId(user._id),
          // RETURNED_BY_STATE is outside the ULB in-progress reminder's IN_PROGRESS gate, so
          // inProgressSince is moot here either way — cleared anyway so a stale value doesn't
          // linger while the section isn't IN_PROGRESS. It's set fresh again the moment the ULB
          // re-touches a document and the section flips back to IN_PROGRESS (see uploadDocument).
          ...(newStatus === AnnualAccountFormStatus.RETURNED_BY_STATE && { inProgressSince: null }),
          ...(toBulkDecide.length > 0 && {
            'documents.$[elem].stateDecision': decision,
          }),
        },
      },
      toBulkDecide.length > 0 ? { arrayFilters: [{ 'elem.docId': { $in: toBulkDecide } }] } : undefined,
    );
    if (decided.matchedCount === 0) throw new ConflictException(ULB_FORM_CHANGED_MESSAGE);

    // Only a RETURNED event can end up with genuinely mixed per-document outcomes (some still
    // individually APPROVED, others RETURNED) — an APPROVED event always has every document
    // APPROVED (enforced by the stillReturned guard above), so the breakdown is omitted there.
    const documentsBreakdown: FormLogDocumentEntry[] | undefined =
      dto.decision === 'RETURNED'
        ? effectiveByDoc.map((d) =>
            buildFormLogDocumentEntry(
              d.docId,
              toBulkDecide.includes(d.docId) ? dto.decision : (d.effective?.status ?? null),
              toBulkDecide.includes(d.docId) ? (dto.note ?? null) : (d.effective?.note ?? null),
              d.filePath,
            ),
          )
        : undefined;

    await this.formLogModel.create({
      annualAccountId: new Types.ObjectId(id),
      ulb: anchor.ulb,
      designYear: anchor.design_year,
      section: dto.section,
      formId: SECTION_FORM_IDS[dto.section],
      action: dto.decision,
      toStatus: newStatus,
      actorStage: 'STATE',
      userInfo: { userId: new Types.ObjectId(user._id), role: user.role, ipAddress, userAgent },
      ...(dto.note != null && { note: dto.note }),
      ...(batchId != null && { batchId }),
      ...(documentsBreakdown && { documents: documentsBreakdown }),
    });

    this.logger.log(
      `Section ${dto.decision.toLowerCase()} — annualAccountId=${id} section=${dto.section} by user=${user._id}` +
        (toBulkDecide.length > 0 ? ` — bulk-decided ${toBulkDecide.length} document(s)` : ''),
    );

    if (newStatus === AnnualAccountFormStatus.RETURNED_BY_STATE) {
      void this.formReturnedNotification.notifyReturned({
        ulbId: anchor.ulb,
        formName: `${SECTION_LABELS[dto.section]} Statements`,
        note: dto.note ?? null,
      });
    }

    return this.getProcessingStatus(id, dto.section, user);
  }

  /**
   * Reverses a STATE-level Approve Section decision — only legal while the section is exactly
   * APPROVED_BY_STATE. Once Generate Claim Letter (built separately) moves it on to
   * AWAITING_CLAIM_LETTER, this door closes for good — mirrors the shared ALLOWED_TRANSITIONS
   * table, which has no entry taking AWAITING_CLAIM_LETTER back to UNDER_REVIEW_BY_STATE.
   *
   * The live document only ever gets ONE atomic write, straight back to UNDER_REVIEW_BY_STATE —
   * status UNDO (10) never actually lives on the main record. It appears only as the `toStatus`
   * of the first of two form-log entries this writes (UNDO, then UNDER_REVIEW_BY_STATE), giving
   * a complete, literal 8→10→3 audit trail without ever persisting an unsupported live state.
   */
  async undoSectionApproval(
    id: string,
    section: AnnualAccountSectionKey,
    user: AuthUser,
    ipAddress: string | null = null,
    userAgent: string | null = null,
  ) {
    const { anchor, sectionDoc } = await this.resolveSectionDocument(id, section);
    if (!sectionDoc) throw new NotFoundException('Section not found');
    await this.assertCanUndoSectionApproval(anchor, user, sectionDoc.form_status);

    // The engine refuses while the ULB is in a claim letter and logs 8 -> 10 -> 3.
    await this.workflow.run(
      this.workflowAdapterFor(section),
      sectionDoc._id,
      'stateUndo',
      { expectedStatus: FORM_STATUS_ID[AnnualAccountFormStatus.APPROVED_BY_STATE] },
      { user, name: await resolveDeciderName(this.userModel, user._id), ipAddress, userAgent },
    );

    this.logger.log(`Section approval undone — annualAccountId=${id} section=${section} by user=${user._id}`);

    return this.getProcessingStatus(id, section, user);
  }

  /** A State, PMU or SO decision as `reader` may see it: never the decider's id, IP or user agent, and no PMU or SO
   *  name for ULB/State readers. */
  private toDocDecisionView(decision: DecisionInfo, reader: AuthUser) {
    const by = decisionActor(decision);
    const name = decision.decidedBy?.name ?? null;
    return {
      status: decision.status,
      note: decision.note,
      decidedAt: decision.decidedAt,
      by,
      decidedBy: { name: by === 'STATE' || seesPmu(reader) ? name : null },
    };
  }

  private workflowAdapterFor(section: AnnualAccountSectionKey): AnnualAccountWorkflowAdapter {
    const formId = SECTION_FORM_IDS[section];
    const adapter = this.workflowAdapters.find((a) => a.formId === formId);
    if (!adapter) throw new Error(`No workflow adapter for formId ${formId}`);
    return adapter;
  }

  private async assertCanUndoSectionApproval(
    doc: any,
    user: AuthUser,
    sectionStatus: AnnualAccountFormStatus,
  ): Promise<void> {
    const hasAccess = await this.hasDecideAccessToUlb(user, doc.ulb);
    if (!hasAccess) {
      throw new ForbiddenException('Access denied');
    }
    const perms = getEffectivePermissions(user);
    if (!perms.includes(Permission.APPROVE_ULB_SUBMISSIONS)) {
      throw new ForbiddenException('You do not have permission to approve ULB submissions');
    }
    if (sectionStatus !== AnnualAccountFormStatus.APPROVED_BY_STATE) {
      // 409: a stale page (e.g. PMU acted meanwhile); a 403 would log the user out.
      throw new ConflictException(
        `This section's approval cannot be undone while its status is ${getUlbAudienceStatusLabel(FORM_STATUS_ID[sectionStatus])}.`,
      );
    }
  }

  /**
   * A document's latest decision only counts against the file it was made on. If the ULB
   * re-uploaded a corrected file after that decision, the old verdict is stale — the document
   * is effectively undecided again until STATE reviews the new file. Mirrors the identical
   * staleness rule the frontend applies when rendering each document's status.
   */
  private resolveEffectiveDecision(docSlot: any): { status: 'APPROVED' | 'RETURNED'; note: string | null } | null {
    const latest = docSlot.stateDecision ?? null;
    if (!latest) return null;

    const uploadedAt = docSlot.currentUpload?.uploadedAt ? new Date(docSlot.currentUpload.uploadedAt).getTime() : null;
    const decidedAt = new Date(latest.decidedAt).getTime();
    if (uploadedAt !== null && uploadedAt > decidedAt) return null;

    return { status: latest.status, note: latest.note };
  }

  /**
   * docIds currently marked required (`required !== false`) in the active upload config for
   * this section, or null if the formjson lookup fails — callers should then treat every
   * document as required (existing safe default). Optional docs (e.g. notes-to-accounts) are
   * excluded so they never block submission, get swept into a bulk section decision, or
   * count against a state reviewer's approve/return gate.
   */
  private async resolveRequiredDocIds(
    designYearId: string | undefined,
    section: AnnualAccountSectionKey,
    stateId?: Types.ObjectId | string | null,
  ): Promise<string[] | null> {
    const fields = await this.loadSectionFields(designYearId, section);
    if (!fields) return null;
    // A document the ULB's State is exempt from (TS-1398) is never required, even if a slot was uploaded earlier.
    return fields.filter((f) => f.required !== false && !isDocExemptForState(f, stateId)).map((f) => f.key);
  }

  /** The section's formjson document entries, or null when the formjson cannot be read. */
  private async loadSectionFields(
    designYearId: string | undefined,
    section: AnnualAccountSectionKey,
  ): Promise<ExemptableDocField[] | null> {
    if (!designYearId) return null;
    try {
      const formJson = await this.formJsonService.findActiveByDesignYearAndFormId(
        designYearId,
        SECTION_FORM_IDS[section],
      );
      return (formJson.data ?? []) as ExemptableDocField[];
    } catch {
      return null;
    }
  }

  /**
   * True when ULBs of `stateId` are exempt from `docId` in this section and design year (formjson exemptStateIds).
   * Guards a write, so it fails closed: a failure to read the configuration (Redis / MongoDB) is thrown, never read as
   * "not exempt". Only a year that has no formjson for this form at all (404) means there are no exemptions.
   */
  private async isDocExemptFor(
    designYearId: string | undefined,
    section: AnnualAccountSectionKey,
    docId: string,
    stateId: Types.ObjectId | string | null | undefined,
  ): Promise<boolean> {
    if (!stateId || !designYearId) return false;
    let fields: ExemptableDocField[];
    try {
      const formJson = await this.formJsonService.findActiveByDesignYearAndFormId(
        designYearId,
        SECTION_FORM_IDS[section],
      );
      fields = (formJson?.data ?? []) as ExemptableDocField[];
    } catch (err) {
      if (err instanceof NotFoundException) return false;
      throw err;
    }
    return isDocExemptForState(
      fields.find((f) => f.key === docId),
      stateId,
    );
  }

  /**
   * Gmail-style bulk approve/return across many ULB submissions in one action.
   * Reuses decideSection per id (same permission + all-or-nothing document check applies
   * to each one individually) rather than a blind bulkWrite — an APPROVED decision still
   * depends on that specific document's own state, which can't be collapsed into one query.
   * Every row succeeds or fails independently; a shared batchId correlates the resulting
   * log entries. Runs sequentially, not queued — fine at the ids cap of 500; revisit only
   * if bulk batches grow large enough to matter.
   */
  async bulkDecideSection(
    dto: BulkSectionDecisionDto,
    user: AuthUser,
    ipAddress: string | null = null,
    userAgent: string | null = null,
  ): Promise<BulkDecisionResult> {
    const result = await runBulkDecision(dto.ids, (id, batchId) =>
      this.decideSection(
        id,
        { section: dto.section, decision: dto.decision, note: dto.note },
        user,
        ipAddress,
        userAgent,
        batchId,
      ),
    );

    this.logger.log(
      `Bulk section decision — batchId=${result.batchId} section=${dto.section} decision=${dto.decision} succeeded=${result.succeeded}/${dto.ids.length} by user=${user._id}`,
    );

    return result;
  }

  /**
   * Guards both decision endpoints: requester must have state access to the ULB,
   * hold APPROVE_ULB_SUBMISSIONS, and the section must currently be under review.
   */
  private async assertCanDecide(doc: any, user: AuthUser, sectionStatus: AnnualAccountFormStatus): Promise<void> {
    const hasAccess = await this.hasDecideAccessToUlb(user, doc.ulb);
    if (!hasAccess) {
      throw new ForbiddenException('Access denied');
    }
    const perms = getEffectivePermissions(user);
    if (!perms.includes(Permission.APPROVE_ULB_SUBMISSIONS)) {
      throw new ForbiddenException('You do not have permission to approve ULB submissions');
    }
    // 409, not 403: the page is just stale, and the UI logs out on 403.
    if (!canStateDecideAnnualAccount(sectionStatus)) {
      throw new ConflictException(
        `This section cannot be decided while its status is ${getUlbAudienceStatusLabel(FORM_STATUS_ID[sectionStatus])}.`,
      );
    }
  }

  /**
   * Blocks ULB write actions on a section while a discretionary Request Exemption entry for this
   * ULB+year+formId is UNDER_REVIEW_BY_MOHUA or already SUBMISSION_ACKNOWLEDGED_BY_MOHUA (Approved) -
   * the section's own real `form_status`/`form_status_id` is never touched by either outcome
   * (RequestExemptionMohuaService deliberately only writes to its own collections; see its own
   * doc-comment), so the ordinary canUlbEditForm/canUlbSubmitForm/canUlbReuploadDocument gates would
   * otherwise still allow editing straight through both states - this is the only place that blocks
   * them. Once Rejected, the section's real status governs normally again - no separate check for
   * that case; the ULB regains access the moment this entry leaves UNDER_REVIEW_BY_MOHUA/APPROVED.
   * Public so AnnualAccountManualReviewService.requestManualReview (a ULB action with no existing
   * section-status gate at all today) can reuse it too.
   *
   * Throws ConflictException (409), deliberately not ForbiddenException (403): the frontend's
   * global HTTP interceptor treats *any* 403 as an invalid/expired session and force-logs the user
   * out - correct for a genuine access violation, but wrong here, same reasoning as
   * `SfcStatusService.assertNotBlockedByExemption` (this method's own mirror) and
   * `request-exemption.service.ts`'s "already has a request for..." conflict.
   */
  async assertNotBlockedByPendingExemption(
    ulb: Types.ObjectId,
    designYear: Types.ObjectId,
    section: AnnualAccountSectionKey,
  ): Promise<void> {
    const entry = await this.exemptionResolverService.resolveDiscretionary(ulb, designYear, SECTION_FORM_IDS[section]);
    if (entry?.currentFormStatus === DISCRETIONARY_PENDING_STATUS) {
      throw new ConflictException(
        `This section cannot be edited while a discretionary exemption request for ${SECTION_LABELS[section]} is pending MoHUA review.`,
      );
    }
    if (entry?.currentFormStatus === DISCRETIONARY_APPROVED_STATUS) {
      throw new ConflictException(
        `This section is exempted per a MoHUA-approved discretionary exemption request for ${SECTION_LABELS[section]}; no submission is required.`,
      );
    }
  }

  // ─── MOHUA review decisions ───────────────────────────────────────────────────

  /**
   * MOHUA's final call on a section state has already approved and handed off.
   * MOHUA decides on the section as a whole — there is no per-document MOHUA
   * decision layer, since every document is already individually STATE-approved
   * by the time a section reaches UNDER_REVIEW_BY_MOHUA.
   */
  async decideMohuaSection(
    id: string,
    dto: SectionDecisionDto,
    user: AuthUser,
    ipAddress: string | null = null,
    userAgent: string | null = null,
  ) {
    const { anchor, sectionDoc } = await this.resolveSectionDocument(id, dto.section);
    if (!sectionDoc) throw new NotFoundException('Section not found');
    this.assertCanMohuaDecide(user, sectionDoc.form_status);

    const newStatus =
      dto.decision === 'APPROVED'
        ? AnnualAccountFormStatus.SUBMISSION_ACKNOWLEDGED_BY_MOHUA
        : AnnualAccountFormStatus.RETURNED_BY_MOHUA;

    const deciderName = await resolveDeciderName(this.userModel, user._id);
    const decision = buildDecisionRecord(dto.decision, dto.note, user, ipAddress, userAgent, deciderName);

    await this.annualAccountModel.updateOne(
      { _id: sectionDoc._id },
      {
        $set: {
          form_status: newStatus,
          form_status_id: FORM_STATUS_ID[newStatus],
          mohuaDecision: decision,
          modifiedBy: new Types.ObjectId(user._id),
        },
      },
    );

    // MOHUA has no per-document decision layer — every document is already individually
    // STATE-approved by this point, regardless of MOHUA's own APPROVED/RETURNED verdict here —
    // so there's no per-document breakdown worth recording for either outcome.
    await this.formLogModel.create({
      annualAccountId: new Types.ObjectId(id),
      ulb: anchor.ulb,
      designYear: anchor.design_year,
      section: dto.section,
      formId: SECTION_FORM_IDS[dto.section],
      action: dto.decision,
      toStatus: newStatus,
      actorStage: 'MOHUA',
      userInfo: { userId: new Types.ObjectId(user._id), role: user.role, ipAddress, userAgent },
      ...(dto.note != null && { note: dto.note }),
    });

    this.logger.log(
      `Section ${dto.decision.toLowerCase()} by MOHUA — annualAccountId=${id} section=${dto.section} by user=${user._id}`,
    );

    return this.getProcessingStatus(id, dto.section, user);
  }

  /** Guards the MOHUA decision endpoint: requester must hold MOHUA/ADMIN scope and APPROVE_STATE_SUBMISSIONS. */
  private assertCanMohuaDecide(user: AuthUser, sectionStatus: AnnualAccountFormStatus): void {
    if (!this.hasMohuaAccess(user)) {
      throw new ForbiddenException('Access denied');
    }
    const perms = getEffectivePermissions(user);
    if (!perms.includes(Permission.APPROVE_STATE_SUBMISSIONS)) {
      throw new ForbiddenException('You do not have permission to review state submissions');
    }
    if (!canMohuaDecideAnnualAccount(sectionStatus)) {
      throw new ConflictException(
        `This section cannot be decided while its status is ${getNationalUlbStatusLabel(FORM_STATUS_ID[sectionStatus])}.`,
      );
    }
  }

  /** MOHUA is a central role — unlike STATE, access isn't scoped to a matching state. */
  private hasMohuaAccess(user: AuthUser): boolean {
    return user.scope === Scope.MOHUA || user.scope === Scope.ADMIN;
  }

  // ─── Private helpers ─────────────────────────────────────────────────────────

  private async enqueueOcrJob(data: AnnualAccountOcrJobData) {
    const bullJob = await this.ocrQueue.add(`ocr-${data.section}-${data.docId}-${data.uploadId}`, data, {
      attempts: 3,
      backoff: { type: 'exponential', delay: 5000 },
    });
    await this.uploadHistoryModel.updateOne(
      { uploadId: data.uploadId },
      { $set: { 'queue.bullJobId': String(bullJob.id), 'queue.status': 'waiting' } },
    );
  }

  /**
   * Resolves the physical document for {id, section}: `id` always names the 'audited' anchor
   * document (every code path that hands out an annualAccountId returns that id — see
   * findOrInitialize/getProcessingStatus/listUlbSubmissions/getManualReviewQueue), so
   * 'auditedData' resolves to the anchor itself, and 'unauditedData' is looked up by the
   * anchor's own {ulb, design_year}. `sectionDoc` is null when that section hasn't been
   * touched yet (matches the old "embedded sub-object is null" NOT_STARTED semantics) — throws
   * only when `id` itself doesn't resolve to any document at all.
   *
   * Not private — AnnualAccountManualReviewService also resolves section documents ahead of a
   * manual-review request/decision, and reuses this instead of duplicating the lookup.
   */
  async resolveSectionDocument(
    id: string,
    section: AnnualAccountSectionKey,
  ): Promise<{ anchor: any; sectionDoc: any }> {
    const anchor = await this.annualAccountModel.findById(new Types.ObjectId(id)).lean().exec();
    if (!anchor) throw new NotFoundException('Annual account not found');
    const sectionDoc = section === 'auditedData' ? anchor : await this.lookupSectionDoc(anchor, section);
    return { anchor, sectionDoc };
  }

  /** Looks up `section`'s physical document given an already-fetched anchor, or returns it directly when `section` is the anchor's own type. */
  private async lookupSectionDoc(anchor: any, section: AnnualAccountSectionKey): Promise<any> {
    const wantType = SECTION_KEY_TO_TYPE[section];
    if (anchor.sectionType === wantType) return anchor;
    return this.annualAccountModel
      .findOne({ ulb: anchor.ulb, design_year: anchor.design_year, sectionType: wantType })
      .lean()
      .exec();
  }

  private async findOrInitialize(
    ulbId: string,
    stateId: string,
    designYearId: string,
    user: AuthUser,
  ): Promise<string> {
    const ulb = await this.ulbModel.findById(new Types.ObjectId(ulbId)).select('state').lean().exec();
    if (!ulb) throw new NotFoundException('ULB not found');
    if (ulb.state?.toString() !== stateId) {
      throw new BadRequestException("stateId does not match this ULB's state");
    }

    const filter = {
      ulb: new Types.ObjectId(ulbId),
      design_year: new Types.ObjectId(designYearId),
      sectionType: 'audited' as const,
    };

    // Atomic upsert — eliminates the find→create race condition that caused
    // duplicate-key 11000 errors when multiple uploads arrived simultaneously. The anchor is
    // created here regardless of which section the caller is actually uploading to (it's the
    // stable {ulb, design_year} identity both sections resolve against) — its own yearId/year
    // stay null (NOT_STARTED) until an audited document is actually uploaded.
    const doc = await this.annualAccountModel
      .findOneAndUpdate(
        filter,
        {
          $setOnInsert: {
            state: new Types.ObjectId(stateId),
            yearId: null,
            year: null,
            form_status: AnnualAccountFormStatus.NOT_STARTED,
            form_status_id: FORM_STATUS_ID[AnnualAccountFormStatus.NOT_STARTED],
            documents: [],
            createdBy: new Types.ObjectId(user._id),
            modifiedBy: new Types.ObjectId(user._id),
          },
        },
        { upsert: true, new: true },
      )
      .select('_id')
      .lean()
      .exec();

    return doc._id.toString();
  }

  private async upsertDocumentSlot(
    annualAccountId: string,
    dto: UploadDocumentDto,
    currentUpload: Record<string, unknown>,
    user: AuthUser,
    processingStatus: string = 'PROCESSING',
    slotGuard: UploadSlotGuard | null = null,
  ) {
    const { section, docId, yearId, year } = dto;
    const wantType = SECTION_KEY_TO_TYPE[section as AnnualAccountSectionKey];

    const anchor = await this.annualAccountModel
      .findById(new Types.ObjectId(annualAccountId))
      .select('ulb state design_year sectionType')
      .lean()
      .exec();
    if (!anchor) throw new NotFoundException('Annual account not found');

    // Lazily create the unaudited sibling on its own first touch — mirrors the anchor's own
    // NOT_STARTED-until-touched initialization in findOrInitialize.
    const target =
      anchor.sectionType === wantType
        ? anchor
        : await this.annualAccountModel
            .findOneAndUpdate(
              { ulb: anchor.ulb, design_year: anchor.design_year, sectionType: wantType },
              {
                $setOnInsert: {
                  state: anchor.state,
                  yearId: null,
                  year: null,
                  form_status: AnnualAccountFormStatus.NOT_STARTED,
                  form_status_id: FORM_STATUS_ID[AnnualAccountFormStatus.NOT_STARTED],
                  documents: [],
                  createdBy: new Types.ObjectId(user._id),
                  modifiedBy: new Types.ObjectId(user._id),
                },
              },
              { upsert: true, new: true },
            )
            .select('_id')
            .lean()
            .exec();

    const targetObjId = target._id;

    // Status flips are limited to editable statuses: a PMU undo landing after the checks must not be overwritten.
    await this.annualAccountModel.updateOne(
      { _id: targetObjId, yearId: null, form_status_id: { $in: ULB_EDITABLE_STATUS_IDS } },
      {
        $set: {
          yearId: new Types.ObjectId(yearId),
          year,
          form_status: AnnualAccountFormStatus.IN_PROGRESS,
          form_status_id: FORM_STATUS_ID[AnnualAccountFormStatus.IN_PROGRESS],
        },
      },
    );

    // Ensure form_status is IN_PROGRESS even if the document was already touched before. Also
    // re-stamps the dwell-time anchor here (not just via the inProgressSince:null guard below) so
    // a section the state returned, and which is now being re-touched, restarts its reminder clock
    // instead of keeping the stale one from whenever it first ever went IN_PROGRESS.
    await this.annualAccountModel.updateOne(
      {
        _id: targetObjId,
        form_status: { $ne: AnnualAccountFormStatus.IN_PROGRESS },
        form_status_id: { $in: ULB_EDITABLE_STATUS_IDS },
      },
      {
        $set: {
          form_status: AnnualAccountFormStatus.IN_PROGRESS,
          form_status_id: FORM_STATUS_ID[AnnualAccountFormStatus.IN_PROGRESS],
          inProgressSince: new Date(),
          lastReminderSentAt: null,
        },
      },
    );

    // Stamp the IN_PROGRESS dwell-time anchor the very first time this section ever enters
    // IN_PROGRESS — used by the ULB "please submit to state" reminder cron, not by form_status
    // itself. Guarded on inProgressSince still being null so a later re-touch never resets it here
    // (the return→resubmit case is already handled by the update above).
    await this.annualAccountModel.updateOne(
      { _id: targetObjId, inProgressSince: null },
      { $set: { inProgressSince: new Date() } },
    );

    // Compare-and-set: write only over the slot exactly as assertCanUlbUpload read it, so a slot that
    // changed meanwhile (OCR passed it, a concurrent upload replaced it) is never overwritten. No
    // slot when checked -> push one, but only if a concurrent request hasn't created it since.
    const passedReplacementsUsed = slotGuard?.passedReplacementsUsed ?? null;
    if (slotGuard?.slot) {
      const updated = await this.annualAccountModel.updateOne(
        {
          _id: targetObjId,
          form_status_id: { $in: ULB_EDITABLE_STATUS_IDS },
          documents: { $elemMatch: unchangedSlotMatch(docId, slotGuard.slot) },
        },
        {
          $set: {
            'documents.$.currentUpload': currentUpload,
            'documents.$.uploadStatus': 'UPLOADED',
            'documents.$.processingStatus': processingStatus,
            ...(passedReplacementsUsed !== null
              ? { 'documents.$.passedReplacementsUsed': passedReplacementsUsed }
              : {}),
            updatedAt: new Date(),
          },
        },
      );
      if (updated.modifiedCount === 0) throw new ConflictException(DOCUMENT_CHANGED_MESSAGE);
    } else {
      const pushed = await this.annualAccountModel.updateOne(
        { _id: targetObjId, form_status_id: { $in: ULB_EDITABLE_STATUS_IDS }, 'documents.docId': { $ne: docId } },
        {
          $push: {
            documents: {
              docId,
              uploadStatus: 'UPLOADED',
              processingStatus,
              currentUpload,
            },
          },
          $set: { updatedAt: new Date() },
        },
      );
      if (pushed.modifiedCount === 0) throw new ConflictException(DOCUMENT_CHANGED_MESSAGE);
    }
  }

  private async validateUploadPermission(user: AuthUser, dto: UploadDocumentDto): Promise<void> {
    if (user.accessLevel === 'VIEWER') {
      throw new ForbiddenException('Viewers cannot upload documents');
    }

    if (user.scope === 'ULB') {
      const userUlbId = user.ulb?.toString();
      if (userUlbId !== dto.ulbId) {
        throw new ForbiddenException('You can only upload documents for your own ULB');
      }
    }

    await this.ulbEligibilityService.assertUlbEligibleForGrantCycle(
      dto.ulbId,
      'XVIFC',
      CANTONMENT_BOARD_XVIFC_INELIGIBLE_MESSAGE,
    );
  }

  /**
   * Two-layer upload gate: the section must be ULB-editable (shared FORM_STATUS gate), and
   * this specific document must not already be individually APPROVED by STATE. Uploading over a
   * PASSED document also counts against its replacement cap. Returns the slot as read plus its new
   * `passedReplacementsUsed` (null = unchanged): the caller's write is conditional on that slot
   * being unchanged (upsertDocumentSlot), which closes the race with OCR or a concurrent upload.
   */
  async assertCanUlbUpload(
    ulbId: string,
    designYearId: string,
    section: AnnualAccountSectionKey,
    docId: string,
  ): Promise<UploadSlotGuard | null> {
    const ulbOid = new Types.ObjectId(ulbId);
    const designYearOid = new Types.ObjectId(designYearId);

    // An exempt document (TS-1398) is never uploaded: 409 so the UI shows the message instead of logging out.
    const ulb = await this.ulbModel.findById(ulbOid, { state: 1 }).lean().exec();
    if (await this.isDocExemptFor(designYearId, section, docId, ulb?.state)) {
      throw new ConflictException(EXEMPT_DOC_CONFLICT_MESSAGE);
    }

    // Checked even when no sectionDoc exists yet (early-return below) - a pending discretionary
    // exemption blocks the ULB before they've ever started this section, not just afterward.
    await this.assertNotBlockedByPendingExemption(ulbOid, designYearOid, section);

    const sectionDoc = await this.annualAccountModel
      .findOne({
        ulb: ulbOid,
        design_year: designYearOid,
        sectionType: SECTION_KEY_TO_TYPE[section],
      })
      .lean()
      .exec();
    if (!sectionDoc) return null;

    if (!canUlbEditForm(sectionDoc.form_status_id)) {
      throw new ConflictException(
        `This section cannot be edited while its status is ${getUlbAudienceStatusLabel(sectionDoc.form_status_id)}.`,
      );
    }

    const docSlot = sectionDoc.documents.find((d) => d.docId === docId);
    if (!canUlbReuploadDocument(sectionDoc.form_status_id, docSlot?.stateDecision)) {
      throw new ConflictException('This document has already been approved and cannot be re-uploaded.');
    }

    if (
      isAwaitingManualReviewDecision(
        docSlot?.currentUpload?.ocrInfo?.isManualReviewRequested,
        docSlot?.manualReviewDecision,
      )
    ) {
      throw new ForbiddenException(
        'This document is awaiting manual review and cannot be re-uploaded until an ADMIN makes a decision.',
      );
    }

    if (isUploadBlocked(docSlot?.uploadBlockedUntil)) {
      throw new ForbiddenException(UPLOAD_BLOCKED_MESSAGE);
    }

    if (!docSlot) return null;
    return { slot: docSlot, passedReplacementsUsed: this.passedReplacementsAfterDiscard(docSlot) };
  }

  /**
   * Throwing away this slot's current upload (remove, or upload over it): refuses once a PASSED
   * document has used its MAX_PASSED_REPLACEMENTS, else returns the new `passedReplacementsUsed`
   * (null when the upload had not passed, so nothing is counted). A document the State or SO
   * returned is always replaceable and starts the count again.
   */
  private passedReplacementsAfterDiscard(docSlot: any): number | null {
    const next = nextPassedReplacements(docSlot, this.resolveEffectiveDecision(docSlot ?? {})?.status === 'RETURNED');
    if (!next) return null;
    if (!next.allowed) throw new ConflictException(PASSED_REPLACEMENTS_EXHAUSTED_MESSAGE);
    return next.value;
  }

  /**
   * ULB users may only view their own ULB's account. STATE users may only view ULBs
   * belonging to their own state. ADMIN and MOHUA are unrestricted, matching prior behavior.
   *
   * Not private — also called by AnnualAccountManualReviewService. Returns the ULB ownership it loaded (STATE
   * scope only) so a caller can reuse it instead of re-querying.
   */
  async validateViewAccess(doc: any, user: AuthUser): Promise<UlbOwnership | null> {
    if (user.scope === Scope.ULB) {
      if (doc.ulb?.toString() !== user.ulb?.toString()) {
        throw new ForbiddenException('Access denied');
      }
      return null;
    }
    if (user.scope === Scope.STATE) {
      const ulb = await loadUlbOwnership(this.ulbModel, doc.ulb);
      if (!ulb || !canViewUlb(user, ulb)) {
        throw new ForbiddenException('Access denied');
      }
      return ulb;
    }
    return null;
  }

  /** The owner decides (approve/return/undo): an ADC user for their own ADC's ULBs, the State for ULBs with no ADC. */
  private hasDecideAccessToUlb(user: AuthUser, ulbId: unknown): Promise<boolean> {
    return hasUlbDecideAccess(user, this.ulbModel, ulbId);
  }

  /**
   * Derives status-aware capability flags for one section (auditedData/unauditedData).
   * canReview/canApprove are false whenever the section status does not allow it,
   * regardless of the user's role — mirrors SfcStatusService.buildFormPermissions.
   */
  private buildAnnualAccountPermissions(
    user: AuthUser,
    hasStateAccess: boolean,
    status: AnnualAccountFormStatus,
  ): AnnualAccountPermissions {
    const perms = new Set(getEffectivePermissions(user));
    const hasMohuaAccess = this.hasMohuaAccess(user);
    return {
      canView: perms.has(Permission.VIEW_STATUS_REPORTS),
      canUpload: user.scope === Scope.ULB && perms.has(Permission.UPLOAD_DOCUMENTS),
      canReview: hasStateAccess && perms.has(Permission.REVIEW_ULB_SUBMISSIONS) && canStateReviewAnnualAccount(status),
      canApprove:
        hasStateAccess && perms.has(Permission.APPROVE_ULB_SUBMISSIONS) && canStateDecideAnnualAccount(status),
      canUndoApproval:
        hasStateAccess && perms.has(Permission.APPROVE_ULB_SUBMISSIONS) && canStateUndoSectionApproval(status),
      canMohuaReview:
        hasMohuaAccess && perms.has(Permission.REVIEW_STATE_SUBMISSIONS) && canMohuaReviewAnnualAccount(status),
      canMohuaApprove:
        hasMohuaAccess && perms.has(Permission.APPROVE_STATE_SUBMISSIONS) && canMohuaDecideAnnualAccount(status),
    };
  }

  // No FINAL_SUBMIT_TO_STATE_DMA check: no role is granted it (permissions.map.ts), which is why ba8b0038 disabled the call.
  private validateSubmitAccess(doc: any, user: AuthUser) {
    if (user.scope !== Scope.ULB) {
      throw new ForbiddenException('Only ULB users can submit annual accounts');
    }
    if (doc.ulb?.toString() !== user.ulb?.toString()) {
      throw new ForbiddenException('Access denied');
    }
  }

  private stripS3Keys(doc: any): any {
    if (!doc?.documents) return doc;
    return {
      ...doc,
      documents: doc.documents.map((d: any) => ({
        ...d,
        currentUpload: d.currentUpload
          ? {
              ...d.currentUpload,
              file: d.currentUpload.file ? { ...d.currentUpload.file, s3Key: undefined } : d.currentUpload.file,
            }
          : null,
      })),
    };
  }

  /**
   * The Audited / Provisional document list for a design year. `exemptStateIds` is never sent. With `ulbId`, the
   * documents that ULB's State is exempt from come back as `exempted: true, required: false` (TS-1398); a ULB user
   * may only ask about its own ULB and a State user about its own State's ULBs.
   */
  async getUploadConfig(type: 'audited' | 'provisional', yearId: string, ulbId?: string, user?: AuthUser) {
    const FORM_IDS: Record<string, number> = { audited: 30, provisional: 31 };
    const formId = FORM_IDS[type];
    if (!formId) throw new NotFoundException(`Unknown upload config type: ${type}`);
    const [formJson, actionGates, ulb] = await Promise.all([
      this.formJsonService.findActiveByDesignYearAndFormId(yearId, formId),
      this.getActionGates(formId),
      ulbId && Types.ObjectId.isValid(ulbId)
        ? this.ulbModel.findById(new Types.ObjectId(ulbId), { state: 1 }).lean().exec()
        : Promise.resolve(null),
    ]);
    if (ulbId && user) this.assertCanReadUlbConfig(user, ulbId, ulb?.state);

    // Which States are exempt is admin data: only "is this ULB exempt" is ever sent (TS-1398).
    const data = (formJson.data ?? []).map(({ exemptStateIds, exemptStateLetters: _letters, ...field }) =>
      ulbId && isDocExemptForState({ exemptStateIds }, ulb?.state) ? { ...field, required: false, exempted: true } : field,
    );
    return { meta: formJson.meta ?? {}, data, actionGates };
  }

  /** A ULB user may read only its own ULB's config, a State user only its own State's ULBs; national roles any. */
  private assertCanReadUlbConfig(
    user: AuthUser,
    ulbId: string,
    ulbState: Types.ObjectId | string | null | undefined,
  ): void {
    if (user.scope === Scope.ULB && String(user.ulb ?? '') !== ulbId) {
      throw new ForbiddenException('You can only view your own ULB.');
    }
    if (user.scope === Scope.STATE && String(user.state ?? '') !== String(ulbState ?? '')) {
      throw new ForbiddenException('You can only view ULBs of your own State.');
    }
  }

  /**
   * UI-visibility gates for document/section action buttons — which (role, action) pairs are
   * reachable, and in which section statuses. Not an authorization check; see
   * XviFcDocumentActionGate for why. Returns every active gate scoped to this form (or the
   * module-wide wildcard), across all roles — the caller filters by the viewing user's role.
   */
  private async getActionGates(formId: number) {
    const gates = await this.actionGateModel
      .find({ module: 'XVI-FC', formId: { $in: [null, formId] }, isActive: true })
      .lean()
      .exec();

    return gates.map((g) => ({
      docKey: g.docKey,
      scope: g.scope,
      role: g.role,
      action: g.action,
      statusIds: g.statusIds,
    }));
  }
}
