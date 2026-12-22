import { randomUUID } from 'crypto';
import { BadRequestException, ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { InjectConnection, InjectModel } from '@nestjs/mongoose';
import { ClientSession, Connection, Model, Types } from 'mongoose';
import { FORM_STATUS, getFormStatusLabel } from 'src/common/constants/form-status.constants';
import type { AuthUser } from 'src/module/auth/auth-user.interface';
import { ExpectedUlbSetService } from 'src/module/xvi-fc/common/services/expected-ulb-set.service';
import { xviFcSuccess } from 'src/module/xvi-fc/common/response/xvi-fc-response.util';
import type { XviFcApiResponse } from 'src/module/xvi-fc/common/response/xvi-fc-api-response';
import { assertStateAccess } from 'src/module/xvi-fc/common/utils/xvi-fc-state-access.util';
import type { FileInfo } from 'src/schemas/common/file.schema';
import {
  ClaimLetterBatch,
  ClaimLetterBatchDocument,
  type ClaimLetterBatchNumber,
  type ClaimLetterFinalPdf,
  type ClaimLetterInstallment,
} from 'src/schemas/xvi-fc/state/claim-letter-batch.schema';
import { PmuUndoEligibilityService } from 'src/module/xvi-fc/common/services/pmu-undo-eligibility.service';
import {
  CLAIM_LETTER_ABANDONED_MESSAGE,
  CLAIM_LETTER_EDIT_LOCK_LEASE_MINUTES,
} from '../../constants/claim-letter.constants';
import {
  countOpenLetters,
  isLastDraft,
  openLettersFilter,
  type OpenLetterStatus,
  ulbsLeftOutMessage,
  ulbsLeftOutNotConfirmedError,
} from '../../helpers/claim-letter-cap.helpers';
import { abortIfActive, toClaimLetterBusyConflict } from '../../helpers/claim-letter-concurrency.helpers';
import { mapClaimLetterBatchDocToSummary } from '../../helpers/claim-letter-summary.helpers';
import type { ClaimLetterBatchSummary } from '../../types/claim-letter.types';
import { ClaimLetterEligibilityService } from '../eligibility/claim-letter-eligibility.service';
import { ClaimLetterFinalPdfService, finalPdfOutdatedError } from '../final-pdf/claim-letter-final-pdf.service';
import {
  ClaimLetterFormJsonService,
  type ClaimLetterLastLetterRules,
} from '../form-json/claim-letter-form-json.service';
import { ClaimLetterFormStatusService } from '../form-status/claim-letter-form-status.service';
import { ClaimLetterHistoryService } from '../history/claim-letter-history.service';
import { ClaimLetterLetterDetailsService } from '../letter-details/claim-letter-letter-details.service';

/** The batch as submit reads it (a lean full document; only these fields are used here). */
type SubmitBatch = {
  _id: Types.ObjectId;
  state: Types.ObjectId;
  year: Types.ObjectId;
  installment: ClaimLetterInstallment;
  batchNumber: ClaimLetterBatchNumber;
  version: number;
  currentFormStatus: number;
  isAbandoned: boolean;
  signedClaimFile?: FileInfo | null;
  finalClaimPdf?: ClaimLetterFinalPdf | null;
  letterDetails?: Record<string, unknown>;
  letterDetailsUpdatedAt?: Date | null;
  editLockToken?: string | null;
  editLockAcquiredAt?: Date | null;
};

/** Submitted already: with the SO (15), or moved on by the SO to MoHUA review (5) or approved (7). */
const ALREADY_SUBMITTED_STATUSES: number[] = [
  FORM_STATUS.UNDER_REVIEW_BY_SO,
  FORM_STATUS.UNDER_REVIEW_BY_MOHUA,
  FORM_STATUS.SUBMISSION_ACKNOWLEDGED_BY_MOHUA,
];

/** `IN_PROGRESS -> UNDER_REVIEW_BY_SO` and the checks that must pass first (ADR 0003). */
@Injectable()
export class ClaimLetterSubmitService {
  constructor(
    private readonly eligibilityService: ClaimLetterEligibilityService,
    private readonly expectedUlbSetService: ExpectedUlbSetService,
    private readonly historyService: ClaimLetterHistoryService,
    private readonly letterDetailsService: ClaimLetterLetterDetailsService,
    private readonly finalPdfService: ClaimLetterFinalPdfService,
    private readonly formJsonConfigService: ClaimLetterFormJsonService,
    private readonly formStatusService: ClaimLetterFormStatusService,
    private readonly undoEligibility: PmuUndoEligibilityService,
    @InjectConnection() private readonly connection: Connection,
    @InjectModel(ClaimLetterBatch.name)
    private readonly batchModel: Model<ClaimLetterBatchDocument>,
  ) {}

  /** Idempotent on retry (ADR 0001); the checks before the transaction are listed in ADR 0003. */
  async submit(
    claimLetterId: string,
    user: AuthUser,
    finalPdfSourceKey: string,
    ip?: string,
    userAgent?: string,
    /** How many ULBs left with no place the State accepted; only read while the last-letter rule is off (ADR 0010). */
    confirmedUlbsLeftOut = 0,
  ): Promise<XviFcApiResponse<ClaimLetterBatchSummary>> {
    const parent = await this.batchModel
      .findOne({ _id: claimLetterId, assemblyStatus: 'READY' })
      .lean<SubmitBatch | null>()
      .exec();
    if (!parent) throw new NotFoundException(`Claim letter ${claimLetterId} not found`);
    assertStateAccess(user, String(parent.state));

    if (ALREADY_SUBMITTED_STATUSES.includes(parent.currentFormStatus)) {
      return xviFcSuccess('Claim letter already submitted to MoHUA.', mapClaimLetterBatchDocToSummary(parent, user));
    }
    // Abandon keeps IN_PROGRESS and has already released the locks, so the flag is checked on its own.
    if (parent.isAbandoned) throw new ConflictException(CLAIM_LETTER_ABANDONED_MESSAGE);
    if (parent.currentFormStatus !== FORM_STATUS.IN_PROGRESS) {
      throw new ConflictException(
        `Claim letter cannot be submitted when status is ${getFormStatusLabel(parent.currentFormStatus)}.`,
      );
    }
    const signedFile = parent.signedClaimFile;
    if (!signedFile) {
      throw new BadRequestException('A signed claim letter file must be uploaded before submitting.');
    }
    await this.letterDetailsService.assertComplete(
      { state: parent.state, year: parent.year, letterDetails: parent.letterDetails },
      'submitting',
    );
    await this.assertBatchStillEligible(parent);
    await this.finalPdfService.assertReviewedKey(parent, finalPdfSourceKey);
    const rules = await this.assertNoUlbLeftOut(parent, confirmedUlbsLeftOut);

    const userOid = new Types.ObjectId(user._id);
    const session = await this.connection.startSession();
    let updated: SubmitBatch | null = null;
    try {
      session.startTransaction();

      // One State's submits and SO decisions run one at a time; a State form returned since the gate check above
      // refuses the submit here (ADR 0009).
      await this.undoEligibility.touchClaimUndoGuard(parent.state, parent.year, session);
      await this.formStatusService.assertStateFormsStillReady(parent._id, session);
      const ulbsLeftOut = await this.assertNoUlbLeftOutInTransaction(parent, rules, confirmedUlbsLeftOut, session);

      updated = await this.batchModel
        .findOneAndUpdate(
          {
            _id: claimLetterId,
            currentFormStatus: FORM_STATUS.IN_PROGRESS,
            isAbandoned: false,
            // Pinned as read: a re-upload or letter-details save in between makes this a conflict.
            'signedClaimFile.path': signedFile.path,
            letterDetailsUpdatedAt: parent.letterDetailsUpdatedAt ?? null,
            // A slower, older merge finishing after the key check must not be submitted.
            'finalClaimPdf.sourceKey': finalPdfSourceKey,
            // Same self-expiring edit-lock lease as ClaimLetterAssemblyService.
            $or: [{ editLockToken: null }, { editLockAcquiredAt: { $lt: this.editLockStaleBefore() } }],
          },
          {
            $set: {
              currentFormStatus: FORM_STATUS.UNDER_REVIEW_BY_SO,
              submittedAt: new Date(),
              submittedBy: userOid,
              updatedBy: userOid,
            },
          },
          { new: true, session },
        )
        .lean<SubmitBatch | null>()
        .exec();

      if (updated) {
        await this.historyService.recordTransition(
          {
            claimLetter: updated._id,
            state: updated.state,
            year: updated.year,
            installment: updated.installment,
            batchNumber: updated.batchNumber,
            version: updated.version,
            fromStatus: FORM_STATUS.IN_PROGRESS,
            toStatus: FORM_STATUS.UNDER_REVIEW_BY_SO,
            actionSource: 'DIRECT_STATE_REVIEW',
            // Both exist: the filter pinned both.
            submittedFiles: { signedClaimFile: updated.signedClaimFile!, finalClaimPdf: updated.finalClaimPdf! },
            ulbsLeftOut,
            changedBy: userOid,
            requestId: randomUUID(),
            ipAddress: ip ?? null,
            userAgent: userAgent ?? null,
          },
          session,
        );
      }

      await session.commitTransaction();
    } catch (err) {
      await abortIfActive(session);
      throw toClaimLetterBusyConflict(err);
    } finally {
      await session.endSession();
    }

    if (updated) {
      return xviFcSuccess('Claim letter submitted to MoHUA.', mapClaimLetterBatchDocToSummary(updated, user));
    }

    // Concurrent status change (or an in-flight `updateDraft`) between our initial read and the
    // guarded update.
    const current = await this.batchModel.findById(claimLetterId).lean<SubmitBatch | null>().exec();
    if (current && ALREADY_SUBMITTED_STATUSES.includes(current.currentFormStatus)) {
      return xviFcSuccess('Claim letter already submitted to MoHUA.', mapClaimLetterBatchDocToSummary(current, user));
    }
    if (current?.editLockToken && this.isEditLockActive(current.editLockAcquiredAt)) {
      throw new ConflictException('Claim letter is currently being edited. Please retry in a moment.');
    }
    // Still a draft, but an older merge replaced the reviewed one: the page reloads the final PDF.
    if (
      current?.currentFormStatus === FORM_STATUS.IN_PROGRESS &&
      !current.isAbandoned &&
      current.finalClaimPdf?.sourceKey !== finalPdfSourceKey
    ) {
      throw finalPdfOutdatedError();
    }
    throw new ConflictException(
      'The claim letter, its signed file or its letter details changed while submitting. Please reload and try again.',
    );
  }

  /** Fresh, never the display cache: the letter is built live, so it must still hold at submit. */
  private async assertBatchStillEligible(scope: {
    _id: Types.ObjectId;
    state: Types.ObjectId;
    year: Types.ObjectId;
    installment: ClaimLetterInstallment;
  }): Promise<void> {
    const { failedStateConditions, ineligibleUlbs } = await this.eligibilityService.recheckClaimLetter(scope);
    if (failedStateConditions.length) {
      throw new BadRequestException(
        `The State-level claim conditions are no longer met: ${failedStateConditions.join(', ')}. Resolve them before submitting.`,
      );
    }
    if (ineligibleUlbs.length === 0) return;
    const shown = ineligibleUlbs.slice(0, 10).map((u) => u.name);
    const suffix = ineligibleUlbs.length > shown.length ? ` and ${ineligibleUlbs.length - shown.length} more` : '';
    throw new BadRequestException(
      `${ineligibleUlbs.length} ULB(s) in this batch are no longer eligible: ${shown.join(', ')}${suffix}. ` +
        'Remove them from the batch before submitting.',
    );
  }

  /**
   * Once open letters (drafts, under review, approved) take every place under the cap, a ULB in no letter can only go
   * into a draft, so the last draft is not submitted while one remains, eligible or not (ADR 0009). A ULB a draft
   * holds counts as in a letter; if that draft later drops it, its own submit is refused here. With the rule switched
   * off it asks for the State's confirmation instead (ADR 0010).
   * The quick check before the transaction; returns the rules for the one inside it.
   */
  private async assertNoUlbLeftOut(parent: SubmitBatch, confirmed: number): Promise<ClaimLetterLastLetterRules> {
    const [rules, openLetters] = await Promise.all([
      this.formJsonConfigService.loadLastLetterRules(String(parent.year)),
      this.findOpenLetters(parent),
    ]);
    await this.refuseLastDraftWithUlbsLeft(parent, openLetters, rules, confirmed);
    return rules;
  }

  /**
   * The same rule inside the transaction, after the per-State guard, on every submit: another draft may have dropped a
   * ULB and been submitted since the check above, leaving this one the last. The guard serializes those writers, so
   * the ULB read needs no session. Returns the ULBs the State confirmed leaving out, for the history row.
   */
  private async assertNoUlbLeftOutInTransaction(
    parent: SubmitBatch,
    rules: ClaimLetterLastLetterRules,
    confirmed: number,
    session: ClientSession,
  ): Promise<Types.ObjectId[]> {
    const openLetters = await this.findOpenLetters(parent, session);
    return this.refuseLastDraftWithUlbsLeft(parent, openLetters, rules, confirmed);
  }

  private findOpenLetters(parent: SubmitBatch, session?: ClientSession): Promise<OpenLetterStatus[]> {
    let query = this.batchModel.find(openLettersFilter(parent)).select('_id currentFormStatus assemblyStatus');
    if (session) query = query.session(session);
    return query.lean<OpenLetterStatus[]>().exec();
  }

  /** The last draft, while an expected ULB is in no letter, is refused naming those ULBs; with the rule off, only
   *  while more are left out than the State confirmed. Returns the ULBs it lets the submit leave out. */
  private async refuseLastDraftWithUlbsLeft(
    parent: SubmitBatch,
    openLetters: OpenLetterStatus[],
    { maxClaimLetters, lastLetterNeedsAllUlbs }: ClaimLetterLastLetterRules,
    confirmed: number,
  ): Promise<Types.ObjectId[]> {
    const { openLetterCount, otherDraftCount } = countOpenLetters(openLetters, String(parent._id));
    if (!isLastDraft(openLetterCount, otherDraftCount, maxClaimLetters)) return [];

    const stateId = String(parent.state);
    const yearId = String(parent.year);
    const expectedUlbs = await this.expectedUlbSetService.resolve(stateId, yearId);
    const remainingUlbIds = await this.eligibilityService.resolveRemainingUlbIds(
      stateId,
      yearId,
      parent.installment,
      expectedUlbs.map((u) => u.ulbId),
    );
    if (!remainingUlbIds.length) return [];
    // A count, not a yes: the set may have grown since the page warned the State.
    if (!lastLetterNeedsAllUlbs && remainingUlbIds.length <= confirmed) {
      return remainingUlbIds.map((id) => new Types.ObjectId(id));
    }

    const remaining = new Set(remainingUlbIds);
    const names = expectedUlbs.filter((u) => remaining.has(u.ulbId)).map((u) => u.name);
    if (!lastLetterNeedsAllUlbs) throw ulbsLeftOutNotConfirmedError(maxClaimLetters, names);
    throw new BadRequestException(ulbsLeftOutMessage(maxClaimLetters, names));
  }

  /** Mirrors ClaimLetterAssemblyService's lease cutoff. */
  private editLockStaleBefore(): Date {
    return new Date(Date.now() - CLAIM_LETTER_EDIT_LOCK_LEASE_MINUTES * 60_000);
  }

  private isEditLockActive(acquiredAt: Date | null | undefined): boolean {
    if (!acquiredAt) return false;
    return new Date(acquiredAt) >= this.editLockStaleBefore();
  }
}
