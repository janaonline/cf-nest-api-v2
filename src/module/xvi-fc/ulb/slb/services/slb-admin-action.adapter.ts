import { Injectable } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { ClientSession, Model, Types } from 'mongoose';
import { FORM_STATUS, getFormStatusLabel } from 'src/common/constants/form-status.constants';
import type { AuthUser } from 'src/module/auth/auth-user.interface';
import { FormReturnedNotificationService } from 'src/module/xvi-fc/common/reminders/form-returned-notification.service';
import { buildDecisionRecord } from 'src/module/xvi-fc/common/utils/xvi-fc-decision.util';
import {
  DISCRETIONARY_COUNTED_STATUSES,
  DISCRETIONARY_PENDING_STATUS,
  ExemptionResolverService,
} from 'src/module/xvi-fc/common/services/exemption-resolver.service';
import {
  ADMIN_NO_STATE_MESSAGE,
  type AdminActionActor,
  type AdminActionApplyInput,
  type AdminActionBulkApplyInput,
  type AdminActionLimits,
  type AdminFormActionAdapter,
  type AdminFormActionType,
  type AdminFormCandidate,
  type AdminFormHistoryEntry,
  type AdminFormRecord,
  type AdminFormUlbList,
  type AdminFormUlbListQuery,
} from 'src/module/xvi-fc/common/admin-workflow/admin-workflow.types';
import { ClaimLetterBatch, type ClaimLetterBatchDocument } from 'src/schemas/xvi-fc/state/claim-letter-batch.schema';
import {
  ClaimLetterUlbLock,
  type ClaimLetterUlbLockDocument,
} from 'src/schemas/xvi-fc/state/claim-letter-ulb-lock.schema';
import {
  SLB_FORM_ID,
  SLB_FORM_TYPE,
  SlbForm,
  type SlbAdminDecision,
  type SlbFormDocument,
} from 'src/schemas/xvi-fc/ulb/slb-form.schema';
import { SlbFormLog, type SlbFormLogAction, type SlbFormLogDocument } from 'src/schemas/xvi-fc/ulb/slb-form-log.schema';
import { Ulb, type UlbDocument } from 'src/schemas/ulb.schema';
import { SlbService, type SlbSubmissionsListParams } from '../slb.service';
import { SlbSubmissionsListService } from './slb-submissions-list.service';

export const SLB_FORM_NAME = 'Service Level Benchmarks';

/** Only picks the message: any lock blocks, see `getBlockReason`. */
const SUBMITTED_LETTER_STATUSES: ReadonlySet<number> = new Set([
  FORM_STATUS.UNDER_REVIEW_BY_SO,
  FORM_STATUS.UNDER_REVIEW_BY_MOHUA,
  FORM_STATUS.SUBMISSION_ACKNOWLEDGED_BY_MOHUA,
]);

const LOG_ACTION: Record<AdminFormActionType, SlbFormLogAction> = { RETURN_TO_ULB: 'RETURNED' };
const HISTORY_LIMIT = 200;

type SlbRecordDoc = {
  _id: Types.ObjectId;
  ulb: Types.ObjectId;
  state?: Types.ObjectId | null;
  year: Types.ObjectId;
  currentFormStatus?: number;
};
type SlbLogDoc = SlbFormLog & { _id: Types.ObjectId };
type LetterDoc = { _id: Types.ObjectId; installment: number; batchNumber: number; currentFormStatus: number };
type LockDoc = { state: Types.ObjectId; year: Types.ObjectId; ulbId: Types.ObjectId; claimLetter: Types.ObjectId };

const uniqueIds = (ids: Types.ObjectId[]): Types.ObjectId[] => [...new Map(ids.map((id) => [String(id), id])).values()];
const lockKey = (state: Types.ObjectId, year: Types.ObjectId, ulb: Types.ObjectId): string =>
  `${String(state)}|${String(year)}|${String(ulb)}`;

/**
 * SLB's piece behind the config-driven admin actions. Only an SLB at APPROVED_BY_STATE (deemed approved) can be
 * returned: 5/7 are in MoHUA's hands and 12 is an exemption, so config can never reach them. The target is only 4,
 * the one status with a remark, banner and bell for the ULB.
 */
@Injectable()
export class SlbAdminActionAdapter implements AdminFormActionAdapter {
  readonly formId = SLB_FORM_ID;
  readonly formName = SLB_FORM_NAME;
  readonly limits: AdminActionLimits = {
    RETURN_TO_ULB: {
      fromStatuses: [FORM_STATUS.APPROVED_BY_STATE],
      toStatuses: [FORM_STATUS.RETURNED_BY_STATE],
    },
  };

  constructor(
    @InjectModel(SlbForm.name) private readonly model: Model<SlbFormDocument>,
    @InjectModel(SlbFormLog.name) private readonly logModel: Model<SlbFormLogDocument>,
    @InjectModel(ClaimLetterUlbLock.name) private readonly lockModel: Model<ClaimLetterUlbLockDocument>,
    @InjectModel(ClaimLetterBatch.name) private readonly batchModel: Model<ClaimLetterBatchDocument>,
    private readonly slbService: SlbService,
    private readonly notifications: FormReturnedNotificationService,
    private readonly submissionsList: SlbSubmissionsListService,
    @InjectModel(Ulb.name) private readonly ulbModel: Model<UlbDocument>,
    private readonly exemptionResolver: ExemptionResolverService,
  ) {}

  async listUlbs(query: AdminFormUlbListQuery, user: AuthUser): Promise<AdminFormUlbList> {
    // Newest update first unless the caller picks a sort: the admin works through recent submissions.
    const params: SlbSubmissionsListParams = {
      designYearId: query.yearId,
      stateId: query.stateId,
      search: query.search,
      status: query.status,
      sortField: query.sortField ?? 'lastUpdatedAt',
      sortDirection: query.sortDirection ?? (query.sortField ? 'asc' : 'desc'),
      page: query.page ?? 1,
      pageSize: query.pageSize ?? 10,
    };
    const { data } = await this.slbService.listUlbSlbForms(params, user);
    if (!data) {
      return { total: 0, page: params.page, pageSize: params.pageSize, counts: {}, rows: [], statusLabels: {} };
    }
    const blocked = await this.pageBlockReasons(data.rows, query.yearId);
    return {
      total: data.total,
      page: data.page,
      pageSize: data.pageSize,
      counts: data.counts,
      statusLabels: data.statusLabels,
      rows: data.rows.map((row) => ({
        ulbId: String(row.ulbId),
        stateId: row.stateId ? String(row.stateId) : null,
        ulbName: row.ulbName,
        ulbCode: row.ulbCode,
        censusCode: row.censusCode,
        formStatus: row.formStatus,
        formStatusLabel: row.formStatusLabel,
        lastUpdatedAt: row.lastUpdatedAt,
        recordId: row.slbFormId ? String(row.slbFormId) : null,
        blockedReason: blocked.get(String(row.ulbId)) ?? null,
      })),
    };
  }

  /** Why each returnable row on the page can't be returned right now, so the list can disable its checkbox. */
  private async pageBlockReasons(
    rows: { ulbId: Types.ObjectId; formStatus: number; slbFormId: Types.ObjectId | null }[],
    yearId: string,
  ): Promise<Map<string, string>> {
    const returnable = new Set<number>(this.limits.RETURN_TO_ULB?.fromStatuses ?? []);
    const ulbIds = rows.filter((r) => r.slbFormId && returnable.has(r.formStatus)).map((r) => r.ulbId);
    if (!ulbIds.length) return new Map();

    const records = [...(await this.findRecords(ulbIds, yearId)).values()];
    const reasons = await this.getBlockReasons('RETURN_TO_ULB', records);
    for (const record of records) {
      if (!record.stateId) reasons.set(String(record.ulbId), ADMIN_NO_STATE_MESSAGE);
    }
    return reasons;
  }

  async findRecord(ulbId: string, yearId: string, session?: ClientSession): Promise<AdminFormRecord | null> {
    const doc = await this.model
      .findOne(
        { ulb: new Types.ObjectId(ulbId), year: new Types.ObjectId(yearId), formType: SLB_FORM_TYPE, isDeleted: false },
        { ulb: 1, state: 1, year: 1, currentFormStatus: 1 },
      )
      .session(session ?? null)
      .lean<SlbRecordDoc>()
      .exec();
    if (!doc) return null;
    const [filled] = await this.fillMissingStates([doc], session);
    return this.toRecord(filled);
  }

  async findRecords(
    ulbIds: Types.ObjectId[],
    yearId: string,
    session?: ClientSession,
  ): Promise<Map<string, AdminFormRecord>> {
    if (!ulbIds.length) return new Map();
    const docs = await this.model
      .find(
        { ulb: { $in: ulbIds }, year: new Types.ObjectId(yearId), formType: SLB_FORM_TYPE, isDeleted: false },
        { ulb: 1, state: 1, year: 1, currentFormStatus: 1 },
      )
      .session(session ?? null)
      .lean<SlbRecordDoc[]>()
      .exec();
    const filled = await this.fillMissingStates(docs, session);
    return new Map(filled.map((doc) => [String(doc.ulb), this.toRecord(doc)]));
  }

  /**
   * A form saved before `state` existed borrows its ULB's, the same value the SLB State backfill sets. One read, and
   * only when some form lacks it. A ULB with no State leaves it null, and the action is then refused.
   */
  private async fillMissingStates(docs: SlbRecordDoc[], session?: ClientSession): Promise<SlbRecordDoc[]> {
    const missing = docs.filter((doc) => !doc.state);
    if (!missing.length) return docs;
    const ulbs = await this.ulbModel
      .find({ _id: { $in: missing.map((doc) => doc.ulb) } }, { state: 1 })
      .session(session ?? null)
      .lean<{ _id: Types.ObjectId; state?: Types.ObjectId | null }[]>()
      .exec();
    const stateByUlb = new Map(ulbs.map((ulb) => [String(ulb._id), ulb.state ?? null]));
    return docs.map((doc) => (doc.state ? doc : { ...doc, state: stateByUlb.get(String(doc.ulb)) ?? null }));
  }

  private toRecord(doc: SlbRecordDoc): AdminFormRecord {
    return {
      recordId: doc._id,
      ulbId: doc.ulb,
      stateId: doc.state ?? null,
      yearId: doc.year,
      status: doc.currentFormStatus ?? FORM_STATUS.NOT_STARTED,
    };
  }

  /**
   * Blocked while the ULB is in any live claim letter, draft included: a return landing between a letter submit's
   * eligibility re-check and its commit would leave a submitted letter with this SLB at 4. Abandon releases the
   * locks, and lock inserts touch the same claim guard as the return. Two queries at most, never one per lock.
   * Also blocked while the State's SLB exemption request is under MoHUA review or approved (the ULB couldn't edit it).
   */
  async getBlockReason(
    _action: AdminFormActionType,
    record: AdminFormRecord,
    session?: ClientSession,
  ): Promise<string | null> {
    const locks = await this.lockModel
      .find({ state: record.stateId, year: record.yearId, ulbId: record.ulbId }, { claimLetter: 1 })
      .session(session ?? null)
      .lean()
      .exec();
    if (!locks.length) {
      const entry = await this.exemptionResolver.resolveDiscretionary(record.ulbId, record.yearId, SLB_FORM_ID);
      return entry ? this.exemptionBlockMessage(entry.currentFormStatus) : null;
    }

    const letters = await this.batchModel
      .find({ _id: { $in: locks.map((l) => l.claimLetter) } }, { installment: 1, batchNumber: 1, currentFormStatus: 1 })
      .session(session ?? null)
      .lean<LetterDoc[]>()
      .exec();
    return this.blockMessage(letters);
  }

  /** `getBlockReason` for many records, in two queries. A lock counts only for the record's own State and year. */
  async getBlockReasons(
    _action: AdminFormActionType,
    records: AdminFormRecord[],
    session?: ClientSession,
  ): Promise<Map<string, string>> {
    const reasons = await this.exemptionBlockReasons(records);
    const withState = records.filter((r): r is AdminFormRecord & { stateId: Types.ObjectId } => !!r.stateId);
    if (!withState.length) return reasons;

    const locks = await this.lockModel
      .find(
        {
          state: { $in: uniqueIds(withState.map((r) => r.stateId)) },
          year: { $in: uniqueIds(withState.map((r) => r.yearId)) },
          ulbId: { $in: withState.map((r) => r.ulbId) },
        },
        { state: 1, year: 1, ulbId: 1, claimLetter: 1 },
      )
      .session(session ?? null)
      .lean<LockDoc[]>()
      .exec();
    if (!locks.length) return reasons;

    const letters = await this.batchModel
      .find(
        { _id: { $in: uniqueIds(locks.map((l) => l.claimLetter)) } },
        { installment: 1, batchNumber: 1, currentFormStatus: 1 },
      )
      .session(session ?? null)
      .lean<LetterDoc[]>()
      .exec();
    const letterById = new Map(letters.map((l) => [String(l._id), l]));
    const ownKeys = new Set(withState.map((r) => lockKey(r.stateId, r.yearId, r.ulbId)));

    const lettersByUlb = new Map<string, LetterDoc[]>();
    for (const lock of locks) {
      if (!ownKeys.has(lockKey(lock.state, lock.year, lock.ulbId))) continue;
      const ulbLetters = lettersByUlb.get(String(lock.ulbId)) ?? [];
      const letter = letterById.get(String(lock.claimLetter));
      if (letter) ulbLetters.push(letter);
      lettersByUlb.set(String(lock.ulbId), ulbLetters);
    }
    for (const [ulbId, ulbLetters] of lettersByUlb) reasons.set(ulbId, this.blockMessage(ulbLetters));
    return reasons;
  }

  /** Records whose ULB has a live SLB exemption request; a claim-letter reason, set after, wins. One query per year. */
  private async exemptionBlockReasons(records: AdminFormRecord[]): Promise<Map<string, string>> {
    const reasons = new Map<string, string>();
    for (const yearId of uniqueIds(records.map((r) => r.yearId))) {
      const ulbIds = records.filter((r) => String(r.yearId) === String(yearId)).map((r) => r.ulbId);
      const entries = await this.exemptionResolver.resolveDiscretionaryBulk(ulbIds, yearId, SLB_FORM_ID);
      for (const [ulbId, entry] of entries) {
        const message = this.exemptionBlockMessage(entry.currentFormStatus);
        if (message) reasons.set(ulbId, message);
      }
    }
    return reasons;
  }

  /** Null for a rejected request, which no longer locks the ULB's SLB. */
  private exemptionBlockMessage(exemptionStatus: number): string | null {
    if (!DISCRETIONARY_COUNTED_STATUSES.includes(exemptionStatus)) return null;
    const stage =
      exemptionStatus === DISCRETIONARY_PENDING_STATUS ? 'is pending MoHUA review' : 'was approved by MoHUA';
    return `The State's request to exempt this ULB from SLB ${stage}, so its SLB can't be returned.`;
  }

  /** The wording for a ULB that holds locks: a submitted letter wins over a draft. */
  private blockMessage(letters: LetterDoc[]): string {
    const submitted = letters.find((l) => SUBMITTED_LETTER_STATUSES.has(l.currentFormStatus));
    if (submitted) {
      return (
        `This ULB is in a submitted claim letter (Installment ${submitted.installment}, Batch ${submitted.batchNumber}, ` +
        `${getFormStatusLabel(submitted.currentFormStatus)}), so its SLB can't be returned while it is in that letter.`
      );
    }
    const draft = letters[0];
    if (!draft) return "This ULB is in a claim letter, so its SLB can't be returned now.";
    return (
      `This ULB is in a claim letter the State hasn't submitted yet (Installment ${draft.installment}, ` +
      `Batch ${draft.batchNumber}). Ask the State to remove it from the letter, or discard the letter, ` +
      'before returning its SLB.'
    );
  }

  async applyAction(
    record: AdminFormRecord,
    input: AdminActionApplyInput,
    actor: AdminActionActor,
    session: ClientSession,
  ): Promise<boolean> {
    const { action, fromStatus } = input;
    const decision = this.buildDecision(input, fromStatus, actor);

    // updatedBy is left alone: the ULB's actor list labels it "ULB Officer". The same write hands back the values
    // being returned, for the log row (a return doesn't change them).
    const returned = await this.model
      .findOneAndUpdate(
        { _id: record.recordId, currentFormStatus: fromStatus },
        { $set: { currentFormStatus: action.toStatus, adminDecision: decision } },
        { session, projection: { data: 1 } },
      )
      .lean<{ data?: Record<string, unknown> | null }>()
      .exec();
    if (!returned) return false;

    await this.logModel.create([this.buildLogRow(record, fromStatus, input, decision, returned.data ?? null)], {
      session,
    });
    return true;
  }

  /**
   * One transaction for many records. Each record's write is pinned on its own id and the status just checked, and
   * its log row is built from that record alone (its ids, its From, its values read in the same transaction).
   */
  async applyActionBulk(
    records: AdminFormRecord[],
    input: AdminActionBulkApplyInput,
    actor: AdminActionActor,
    session: ClientSession,
  ): Promise<boolean> {
    if (!records.length) return true;
    const docs = await this.model
      .find({ _id: { $in: records.map((r) => r.recordId) } }, { data: 1 })
      .session(session)
      .lean<{ _id: Types.ObjectId; data?: Record<string, unknown> | null }[]>()
      .exec();
    const dataById = new Map(docs.map((d) => [String(d._id), d.data ?? null]));
    const decisions = records.map((record) => this.buildDecision(input, record.status, actor, input.batchId));

    const result = await this.model.bulkWrite(
      records.map((record, i) => ({
        updateOne: {
          filter: { _id: record.recordId, currentFormStatus: record.status },
          update: { $set: { currentFormStatus: input.action.toStatus, adminDecision: decisions[i] } },
        },
      })),
      { session, ordered: true },
    );
    if (result.matchedCount !== records.length) return false;

    await this.logModel.insertMany(
      records.map((record, i) =>
        this.buildLogRow(record, record.status, input, decisions[i], dataById.get(String(record.recordId)) ?? null),
      ),
      { session },
    );
    return true;
  }

  private buildDecision(
    input: Pick<AdminActionApplyInput, 'action' | 'remark' | 'requestedBy'>,
    fromStatus: number,
    actor: AdminActionActor,
    batchId?: string,
  ): SlbAdminDecision {
    const base = buildDecisionRecord(
      'RETURNED',
      input.remark,
      actor.user,
      actor.ipAddress,
      actor.userAgent,
      actor.name,
    );
    return {
      ...base,
      action: input.action.action,
      fromStatus,
      toStatus: input.action.toStatus,
      requestedBy: input.requestedBy,
      ...(batchId ? { batchId } : {}),
    };
  }

  private buildLogRow(
    record: AdminFormRecord,
    fromStatus: number,
    input: Pick<AdminActionApplyInput, 'action' | 'remark' | 'requestedBy' | 'labelOf' | 'formJsonId'>,
    decision: SlbAdminDecision,
    data: Record<string, unknown> | null,
  ): Partial<SlbFormLog> {
    const { action, remark, requestedBy, labelOf } = input;
    return {
      slbFormId: record.recordId,
      ulb: record.ulbId,
      designYear: record.yearId,
      action: LOG_ACTION[action.action],
      actorStage: 'ADMIN',
      fromStatus,
      fromStatusLabel: labelOf(fromStatus),
      toStatus: action.toStatus,
      toStatusLabel: labelOf(action.toStatus),
      userInfo: decision.decidedBy,
      note: remark,
      ...(requestedBy ? { requestedBy } : {}),
      adminActionType: action.action,
      configSnapshot: { formJsonId: input.formJsonId, action },
      data,
      ...(decision.batchId ? { batchId: decision.batchId } : {}),
    };
  }

  async getHistory(recordId: Types.ObjectId): Promise<AdminFormHistoryEntry[]> {
    const rows = await this.logModel
      .find({ slbFormId: recordId })
      .sort({ createdAt: -1, _id: -1 })
      .limit(HISTORY_LIMIT)
      .lean<SlbLogDoc[]>()
      .exec();
    return rows.map((row) => ({
      id: String(row._id),
      action: row.action,
      actorStage: row.actorStage,
      actorName: row.userInfo?.name ?? null,
      actorRole: row.userInfo?.role ?? null,
      fromStatus: row.fromStatus ?? null,
      fromStatusLabel: row.fromStatusLabel ?? null,
      toStatus: row.toStatus,
      toStatusLabel: row.toStatusLabel,
      note: row.note ?? null,
      requestedBy: row.requestedBy ?? null,
      batchId: row.batchId ?? null,
      createdAt: row.createdAt ?? null,
    }));
  }

  async notifyUlb(record: AdminFormRecord, input: AdminActionApplyInput): Promise<void> {
    if (!input.action.notifyUlb) return;
    await this.notifications.notifyReturnedForCorrection({
      ulbId: record.ulbId,
      formName: SLB_FORM_NAME,
      note: input.remark,
    });
  }

  async notifyUlbBulk(records: AdminFormRecord[], input: AdminActionBulkApplyInput): Promise<void> {
    if (!input.action.notifyUlb || !records.length) return;
    await this.notifications.notifyReturnedForCorrectionBulk({
      ulbIds: records.map((r) => r.ulbId),
      formName: SLB_FORM_NAME,
      note: input.remark,
    });
  }

  async findCandidates(yearId: string, stateId: string, statuses: number[]): Promise<AdminFormCandidate[]> {
    const matches = await this.submissionsList.listForStatuses({
      designYearId: yearId,
      stateId: new Types.ObjectId(stateId),
      statuses,
    });
    return matches.map((m) => ({
      recordId: m.formId,
      ulbId: m.ulbId,
      ulbName: m.ulbName,
      censusCode: m.censusCode,
      stateId: m.stateId,
      yearId: m.yearId,
      status: m.status,
    }));
  }
}
