import { ConflictException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { InjectConnection, InjectModel } from '@nestjs/mongoose';
import { ClientSession, Connection, Model, Types } from 'mongoose';
import type { AuthUser } from 'src/module/auth/auth-user.interface';
import { Scope } from 'src/module/auth/enum/roles-xvi-fc.enum';
import { FORM_STATUS, getFormStatusLabel } from 'src/common/constants/form-status.constants';
import {
  STATE_EDITABLE_STATUS_IDS,
  ULB_EDITABLE_STATUS_IDS,
} from 'src/module/xvi-fc/common/utils/xvi-fc-form-status-access.util';
import type { XviFcApiResponse } from 'src/module/xvi-fc/common/response/xvi-fc-api-response';
import { throwXviFcValidationError, xviFcSuccess } from 'src/module/xvi-fc/common/response/xvi-fc-response.util';
import {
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
import { SLB_FORM_ID, SlbForm, SlbFormDocument } from 'src/schemas/xvi-fc/ulb/slb-form.schema';
import { XviFcBankAccount, XviFcBankAccountDocument } from 'src/schemas/xvi-fc/ulb/xvi-fc-bank-account.schema';
import {
  XviFcUnspentStateFormRow,
  XviFcUnspentStateFormRowDocument,
} from 'src/schemas/xvi-fc/state/fc-unspent-state-form-row.schema';
import { DUR_FORM_ID } from 'src/module/xvi-fc/ulb/dur/constants/dur-form.constants';
import { BANK_ACCOUNT_FORM_ID } from 'src/module/xvi-fc/ulb/bank-account/constants/bank-account-form.constants';
import { FC_UNSPENT_FORM_ID } from 'src/module/xvi-fc/state/fc-unspent-declaration/constants/fc-unspent-declaration.constants';
import { FormJsonService } from 'src/master/form-json/form-json.service';
import {
  findUlbTargetFormStatuses,
  type UlbTargetFormModels,
} from 'src/module/xvi-fc/common/utils/ulb-target-form-status.util';
import type { ClaimEligibilityRowMatchConfig } from 'src/module/xvi-fc/common/types/claim-eligibility.type';
import { ConfigService } from '@nestjs/config';
import { RedisService } from 'src/core/services/redis/redis.service';
import {
  clearMohuaUlbEligibilityCache,
  mohuaUlbEligibilityCacheEnv,
} from 'src/module/xvi-fc/mohua/claim-letters/mohua-ulb-eligibility.cache';
import type { RequestExemptionDecideResponseData } from './request-exemption-mohua.types';
import { isEndedTermBlocked, readRowExpiryPolicy } from 'src/module/xvi-fc/common/utils/row-expiry.util';

type ExemptionEntryLean = { formId: number; currentFormStatus: number };
type ExemptionDocLean = {
  _id: Types.ObjectId;
  state: Types.ObjectId;
  year: Types.ObjectId;
  /** `null` for a whole-state (SFC etc.) request — see `XviFcEligibilityExemption.ulb`'s own
   *  doc-comment. `assertSectionStillEligible` below branches on `formId` (not on this field) to
   *  pick which target form to check, so approve/reject pass the whole doc through unconditionally. */
  ulb: Types.ObjectId | null;
  data: ExemptionEntryLean[];
};

/** The two discretionary-exemption reasons that map to a real, per-ULB Annual Accounts section
 *  document - used only to read-check eligibility before approving (see `assertSectionStillEligible`).
 *  formId 23 (Elected Body) is checked separately there, by row eligibility rather than a per-ULB
 *  document - see that method's own `formId === EULB_FORM_ID` branch. */
const AFS_SECTION_TYPE_BY_FORM_ID: Record<number, 'audited' | 'unaudited'> = { 30: 'audited', 31: 'unaudited' };
const AFS_SECTION_LABEL_BY_FORM_ID: Record<number, string> = {
  30: 'Audited Financial Statement',
  31: 'Provisional Financial Statement',
};

/** Per-ULB reasons whose own ULB form must still be editable (same rule as 30/31). FC Unspent (25)
 *  is checked by row instead, like Elected Body. */
const ULB_FORM_LABEL_BY_FORM_ID: Record<number, string> = {
  [DUR_FORM_ID]: 'Detailed Utilisation Report',
  [SLB_FORM_ID]: 'Service Level Benchmarks',
  [BANK_ACCOUNT_FORM_ID]: 'PFMS bank account',
};

/**
 * MoHUA-side decide (approve/reject) for the discretionary Request Exemption flow
 * (`state/request-exemption`) — a separate module, decoupled from the STATE-side one, mirroring
 * `mohua/fc-unspent-declaration`'s split. Much simpler than that module: one `data[]` entry per
 * decide call, addressed by `{requestId, formId}` — no bulk-row/eligibility machinery.
 *
 * Deliberately never writes to `xvifc_annualaccounts`/a target form's own collection - both approve
 * and reject only ever touch this module's own collections. See
 * `docs/adr/0001-display-only-overlay-no-target-form-writes.md` for why (a real architecture change
 * after an earlier version's writes conflicted with the target collections' own invariants).
 */
@Injectable()
export class RequestExemptionMohuaService {
  /** For the ULB Eligibility page's cache key. */
  private readonly env: string;

  constructor(
    @InjectModel(XviFcEligibilityExemption.name)
    private readonly exemptionModel: Model<XviFcEligibilityExemptionDocument>,
    @InjectModel(XviFcEligibilityExemptionFormLog.name)
    private readonly exemptionLogModel: Model<XviFcEligibilityExemptionFormLogDocument>,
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
    @InjectConnection()
    private readonly connection: Connection,
    private readonly formJsonService: FormJsonService,
    private readonly redis: RedisService,
    config: ConfigService,
  ) {
    this.env = mohuaUlbEligibilityCacheEnv(config);
  }

  /**
   * Approves one `data[]` entry. For formId 30/31 (Audited/Provisional AFS) and formId 22 (SFC
   * Status), first does a read-only eligibility check against the real target form: blocks with a
   * ConflictException if that form already has real progress beyond what ULB_EDITABLE_STATUS_IDS/
   * STATE_EDITABLE_STATUS_IDS covers - approving an exemption for a form the ULB/state has
   * substantially already submitted would be nonsensical. Nothing is written to that form either
   * way; only the exemption entry itself changes.
   */
  async approve(
    requestId: string,
    formId: number,
    user: AuthUser,
    ip: string,
    userAgent: string,
    /** The caller's transaction (the SO approving a claim letter): the decision commits or rolls back with it. */
    session?: ClientSession,
  ): Promise<XviFcApiResponse<RequestExemptionDecideResponseData>> {
    this.assertReviewAccess(user);

    const requestOid = new Types.ObjectId(requestId);
    const doc = await this.exemptionModel
      .findById(requestOid, { state: 1, year: 1, ulb: 1, data: 1 })
      .lean<ExemptionDocLean>()
      .exec();
    if (!doc) throw new NotFoundException('Exemption request not found.');

    const entry = doc.data.find((e) => e.formId === formId);
    if (!entry) throw new NotFoundException(`No exemption entry for formId ${formId} on this request.`);
    this.assertPending(entry);

    await this.assertSectionStillEligible(doc, formId);

    const userOid = new Types.ObjectId(user._id);
    const now = new Date();

    await this.inTransaction(session, async (s) => {
      const updateResult = await this.exemptionModel
        .findOneAndUpdate(
          { _id: requestOid, data: { $elemMatch: { formId, currentFormStatus: FORM_STATUS.UNDER_REVIEW_BY_MOHUA } } },
          {
            $set: {
              'data.$.currentFormStatus': FORM_STATUS.SUBMISSION_ACKNOWLEDGED_BY_MOHUA,
              'data.$.decidedBy': userOid,
              'data.$.decidedAt': now,
              'data.$.mohuaRemarks': null,
              updatedBy: userOid,
            },
          },
          { session: s },
        )
        .exec();
      this.assertUpdateMatched(updateResult);

      await this.exemptionLogModel.create(
        [
          {
            requestId: requestOid,
            ulb: doc.ulb,
            year: doc.year,
            formId,
            action: 'APPROVED',
            toStatus: FORM_STATUS.SUBMISSION_ACKNOWLEDGED_BY_MOHUA,
            toStatusLabel: getFormStatusLabel(FORM_STATUS.SUBMISSION_ACKNOWLEDGED_BY_MOHUA),
            actorStage: 'MOHUA',
            userInfo: { userId: userOid, role: user.role, ipAddress: ip ?? null, userAgent: userAgent ?? null },
          },
        ],
        { session: s },
      );
    });
    this.clearEligibilityCacheIfOwnTransaction(doc, session);

    return xviFcSuccess(
      'Exemption request approved.',
      this.buildDecideResponse(requestId, formId, FORM_STATUS.SUBMISSION_ACKNOWLEDGED_BY_MOHUA),
    );
  }

  /**
   * Rejects one `data[]` entry (requires a non-empty `mohuaRemarks`). Only the exemption request
   * itself is touched — same as approve, this never writes to the target form's own status or log:
   * nothing about that form actually happened (its real status is left exactly as it was before
   * this request existed), so there's nothing true to record in its audit trail. The ULB is expected
   * to regain normal edit access on its own the moment this entry leaves UNDER_REVIEW_BY_MOHUA — that
   * gate reads the entry's live status directly, not a copy, so there's nothing to unwind here.
   */
  async reject(
    requestId: string,
    formId: number,
    mohuaRemarksRaw: string,
    user: AuthUser,
    ip: string,
    userAgent: string,
    /** The caller's transaction (the SO returning a claim letter): the decision commits or rolls back with it. */
    session?: ClientSession,
  ): Promise<XviFcApiResponse<RequestExemptionDecideResponseData>> {
    this.assertReviewAccess(user);

    const mohuaRemarks = mohuaRemarksRaw?.trim();
    if (!mohuaRemarks) {
      throwXviFcValidationError({
        mohuaRemarks: [{ field: 'mohuaRemarks', message: 'A rejection remark is required.', code: 'required' }],
      });
    }

    const requestOid = new Types.ObjectId(requestId);
    const doc = await this.exemptionModel
      .findById(requestOid, { state: 1, ulb: 1, year: 1, data: 1 })
      .lean<ExemptionDocLean>()
      .exec();
    if (!doc) throw new NotFoundException('Exemption request not found.');

    const entry = doc.data.find((e) => e.formId === formId);
    if (!entry) throw new NotFoundException(`No exemption entry for formId ${formId} on this request.`);
    this.assertPending(entry);

    const userOid = new Types.ObjectId(user._id);
    const now = new Date();

    await this.inTransaction(session, async (s) => {
      const updateResult = await this.exemptionModel
        .findOneAndUpdate(
          { _id: requestOid, data: { $elemMatch: { formId, currentFormStatus: FORM_STATUS.UNDER_REVIEW_BY_MOHUA } } },
          {
            $set: {
              'data.$.currentFormStatus': FORM_STATUS.RETURNED_BY_MOHUA,
              'data.$.decidedBy': userOid,
              'data.$.decidedAt': now,
              'data.$.mohuaRemarks': mohuaRemarks,
              updatedBy: userOid,
            },
          },
          { session: s },
        )
        .exec();
      this.assertUpdateMatched(updateResult);

      await this.exemptionLogModel.create(
        [
          {
            requestId: requestOid,
            ulb: doc.ulb,
            year: doc.year,
            formId,
            action: 'RETURNED',
            toStatus: FORM_STATUS.RETURNED_BY_MOHUA,
            toStatusLabel: getFormStatusLabel(FORM_STATUS.RETURNED_BY_MOHUA),
            actorStage: 'MOHUA',
            userInfo: { userId: userOid, role: user.role, ipAddress: ip ?? null, userAgent: userAgent ?? null },
            mohuaRemarks,
          },
        ],
        { session: s },
      );
    });
    this.clearEligibilityCacheIfOwnTransaction(doc, session);

    return xviFcSuccess(
      'Exemption request rejected.',
      this.buildDecideResponse(requestId, formId, FORM_STATUS.RETURNED_BY_MOHUA),
    );
  }

  // ─── Helpers ─────────────────────────────────────────────────────────────────

  /** A decision made on its own refreshes the State's ULB Eligibility page (not awaited); inside the SO's transaction,
   *  the SO's approve or return does it after that transaction commits. */
  private clearEligibilityCacheIfOwnTransaction(
    doc: Pick<ExemptionDocLean, 'state' | 'year'>,
    session: ClientSession | undefined,
  ): void {
    if (session) return;
    clearMohuaUlbEligibilityCache(this.redis, this.env, String(doc.state), String(doc.year));
  }

  /** Runs `work` in the caller's transaction when given one (it commits or aborts), else in a transaction of its own. */
  private async inTransaction(
    session: ClientSession | undefined,
    work: (s: ClientSession) => Promise<void>,
  ): Promise<void> {
    if (session) return work(session);
    const own = await this.connection.startSession();
    try {
      own.startTransaction();
      await work(own);
      await own.commitTransaction();
    } catch (err) {
      await own.abortTransaction();
      throw err;
    } finally {
      await own.endSession();
    }
  }

  /** Fast pre-transaction check - not a full race guard on its own, see `assertUpdateMatched`. */
  private assertPending(entry: ExemptionEntryLean): void {
    if (entry.currentFormStatus !== FORM_STATUS.UNDER_REVIEW_BY_MOHUA) {
      // ConflictException (409), not ForbiddenException — see state/request-exemption's ADR 0002
      // for why.
      throw new ConflictException(
        `This entry cannot be decided while its status is ${getFormStatusLabel(entry.currentFormStatus)}.`,
      );
    }
  }

  /** Null means the entry was no longer UNDER_REVIEW_BY_MOHUA when the write ran - raced by
   *  another decision. Closes the gap assertPending's pre-transaction read can't. */
  private assertUpdateMatched(updateResult: unknown): void {
    if (!updateResult) {
      throw new ConflictException(
        "This entry's status changed before your decision could be saved (likely already decided " +
          'by another reviewer). Refresh and try again.',
      );
    }
  }

  /**
   * Read-only eligibility check re-run at decide time — the decide-time half of the same check
   * `RequestExemptionService.assertTargetFormsEligible`/`assertTargetStateFormsEligible` run at
   * filing time. See CLAUDE.md's "assertSectionStillEligible branches by formId, not by doc.ulb"
   * section.
   */
  private async assertSectionStillEligible(doc: ExemptionDocLean, formId: number): Promise<void> {
    const sectionType = AFS_SECTION_TYPE_BY_FORM_ID[formId];
    if (sectionType) {
      const existing = await this.annualAccountModel
        .findOne({ ulb: doc.ulb, design_year: doc.year, sectionType }, { form_status_id: 1 })
        .lean()
        .exec();
      if (existing && !ULB_EDITABLE_STATUS_IDS.includes(existing.form_status_id)) {
        throw new ConflictException(
          `This ULB's ${AFS_SECTION_LABEL_BY_FORM_ID[formId]} already has real progress (status: ` +
            `${getFormStatusLabel(existing.form_status_id)}) and cannot be exempted. Reject this request ` +
            `instead, or ask the state to withdraw it.`,
        );
      }
      return;
    }

    if (formId === SFC_FORM_ID) {
      const existing = await this.sfcStatusModel
        .findOne(
          { state: doc.state, year: doc.year, formType: SFC_STATUS_FORM_TYPE, isDeleted: false },
          { currentFormStatus: 1 },
        )
        .lean<{ currentFormStatus: number }>()
        .exec();
      if (existing && !STATE_EDITABLE_STATUS_IDS.includes(existing.currentFormStatus)) {
        throw new ConflictException(
          `This state's SFC Status already has real progress (status: ` +
            `${getFormStatusLabel(existing.currentFormStatus)}) and cannot be exempted. Reject this request ` +
            `instead, or ask the state to withdraw it.`,
        );
      }
      return;
    }

    if (formId in ULB_FORM_LABEL_BY_FORM_ID) {
      await this.assertUlbFormStillEditable(doc, formId);
      return;
    }

    if (formId === EULB_FORM_ID) {
      await this.assertElectedBodyRowNotAlreadyEligible(doc);
      return;
    }

    if (formId === FC_UNSPENT_FORM_ID) {
      await this.assertUnspentRowNotAlreadyEligible(doc);
    }
  }

  /** DUR / SLB / PFMS: blocks once the ULB's own form is past the editable statuses (shared lookup:
   *  common/utils/ulb-target-form-status.util.ts, the same one the State's filing check uses). */
  private async assertUlbFormStillEditable(doc: ExemptionDocLean, formId: number): Promise<void> {
    if (!doc.ulb) return; // always a per-ULB request; defensive.
    const models: UlbTargetFormModels = { dur: this.durModel, slb: this.slbModel, bankAccount: this.bankAccountModel };
    const statusId = (await findUlbTargetFormStatuses(models, formId, [doc.ulb], doc.year)).get(String(doc.ulb));
    if (statusId !== undefined && !ULB_EDITABLE_STATUS_IDS.includes(statusId)) {
      throw new ConflictException(
        `This ULB's ${ULB_FORM_LABEL_BY_FORM_ID[formId]} already has real progress (status: ` +
          `${getFormStatusLabel(statusId)}) and cannot be exempted. Reject this request ` +
          `instead, or ask the state to withdraw it.`,
      );
    }
  }

  /**
   * FC Unspent's decide-time counterpart to `RequestExemptionService`'s own check: blocks when the
   * ULB already meets the condition (no active row, or a row value in rowEligibleValues), read live
   * from formjson 25.
   */
  private async assertUnspentRowNotAlreadyEligible(doc: ExemptionDocLean): Promise<void> {
    if (!doc.ulb) return; // per-ULB only; defensive.

    const formJson = await this.formJsonService.findActiveByDesignYearAndFormId(String(doc.year), FC_UNSPENT_FORM_ID);
    const rowMatch = formJson.claimEligibility?.evaluator?.config as ClaimEligibilityRowMatchConfig | undefined;
    const rowField = rowMatch?.rowStatusField ?? 'eligibility';

    const row = await this.unspentRowModel
      .findOne({ state: doc.state, year: doc.year, ulbId: doc.ulb, isActive: true }, { [rowField]: 1 })
      .lean<Record<string, unknown>>()
      .exec();

    const alreadyEligible = row
      ? (rowMatch?.rowEligibleValues ?? []).includes(row[rowField])
      : rowMatch?.defaultWhenNoRow === 'ELIGIBLE';
    if (alreadyEligible) {
      throw new ConflictException(
        `This ULB no longer has an unspent balance that blocks its claim, so there is nothing to exempt. ` +
          `Reject this request instead, or ask the state to withdraw it.`,
      );
    }
  }

  /**
   * Elected Body's decide-time counterpart to `RequestExemptionService`'s own
   * `assertElectedBodyRowNotAlreadyEligible` — same question, same live `rowEligibleValues` read.
   * See `elected-urban-local-bodies/CLAUDE.md`'s "Row-level review status (`rowStatus`)" section for
   * why this checks `electedBodyStatus`, not a submission-status document the way 30/31 have.
   */
  private async assertElectedBodyRowNotAlreadyEligible(doc: ExemptionDocLean): Promise<void> {
    if (!doc.ulb) return; // formId 23 is always a per-ULB request; defensive, not reachable today.

    const form = await this.electedBodyFormModel
      .findOne({ state: doc.state, year: doc.year }, { activeDatasetVersion: 1 })
      .lean<{ activeDatasetVersion: number }>()
      .exec();
    if (!form) return; // nothing uploaded yet - nothing to check

    const formJson = await this.formJsonService.findActiveByDesignYearAndFormId(String(doc.year), EULB_FORM_ID);
    const rowMatch = formJson.claimEligibility?.evaluator?.config as ClaimEligibilityRowMatchConfig | undefined;
    const eligibleValues = rowMatch?.rowEligibleValues ?? [];
    const expiryPolicy = readRowExpiryPolicy(formJson.claimEligibility);

    const projection: Record<string, 1> = { electedBodyStatus: 1, rowStatus: 1 };
    if (expiryPolicy) projection[expiryPolicy.dateField] = 1;
    const row = await this.electedBodyRowModel
      .findOne({ ulbId: doc.ulb, year: doc.year, datasetVersion: form.activeDatasetVersion, isActive: true }, projection)
      .lean<Record<string, unknown> & { electedBodyStatus?: string }>()
      .exec();
    if (!row?.electedBodyStatus) return; // no row, or no value yet - nothing to check
    // A Constituted row whose term has ended is not eligible, so it can be exempted.
    const ended = isEndedTermBlocked(
      expiryPolicy,
      row.electedBodyStatus,
      expiryPolicy ? row[expiryPolicy.dateField] : null,
      undefined,
      row['rowStatus'],
    );
    if (ended) return;

    if (eligibleValues.includes(row.electedBodyStatus)) {
      throw new ConflictException(
        `This ULB's Elected Body status is already "${row.electedBodyStatus}" and cannot be exempted. Reject ` +
          `this request instead, or ask the state to withdraw it.`,
      );
    }
  }

  private buildDecideResponse(
    requestId: string,
    formId: number,
    currentFormStatus: number,
  ): RequestExemptionDecideResponseData {
    return { requestId, formId, currentFormStatus, currentFormStatusLabel: getFormStatusLabel(currentFormStatus) };
  }

  private assertReviewAccess(user: AuthUser): void {
    if (user.scope !== Scope.MOHUA && user.scope !== Scope.ADMIN) {
      throw new ForbiddenException('Only MoHUA or admin users may review discretionary exemption requests.');
    }
  }
}
