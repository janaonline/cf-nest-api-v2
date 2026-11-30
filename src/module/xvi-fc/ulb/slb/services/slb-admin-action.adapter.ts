import { Injectable } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { ClientSession, Model, Types } from 'mongoose';
import { FORM_STATUS, getFormStatusLabel } from 'src/common/constants/form-status.constants';
import type { AuthUser } from 'src/module/auth/auth-user.interface';
import { FormReturnedNotificationService } from 'src/module/xvi-fc/common/reminders/form-returned-notification.service';
import { buildDecisionRecord } from 'src/module/xvi-fc/common/utils/xvi-fc-decision.util';
import type {
  AdminActionActor,
  AdminActionApplyInput,
  AdminActionLimits,
  AdminFormActionAdapter,
  AdminFormActionType,
  AdminFormHistoryEntry,
  AdminFormRecord,
  AdminFormUlbList,
  AdminFormUlbListQuery,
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
import { SlbService, type SlbSubmissionsListParams } from '../slb.service';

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
    return {
      total: data.total,
      page: data.page,
      pageSize: data.pageSize,
      counts: data.counts,
      statusLabels: data.statusLabels,
      rows: data.rows.map((row) => ({
        ulbId: String(row.ulbId),
        ulbName: row.ulbName,
        ulbCode: row.ulbCode,
        censusCode: row.censusCode,
        formStatus: row.formStatus,
        formStatusLabel: row.formStatusLabel,
        lastUpdatedAt: row.lastUpdatedAt,
        recordId: row.slbFormId ? String(row.slbFormId) : null,
      })),
    };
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
    if (!locks.length) return null;

    const letters = await this.batchModel
      .find({ _id: { $in: locks.map((l) => l.claimLetter) } }, { installment: 1, batchNumber: 1, currentFormStatus: 1 })
      .session(session ?? null)
      .lean()
      .exec();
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
    const { action, fromStatus, remark, requestedBy, labelOf } = input;
    const base = buildDecisionRecord('RETURNED', remark, actor.user, actor.ipAddress, actor.userAgent, actor.name);
    const decision: SlbAdminDecision = {
      ...base,
      action: action.action,
      fromStatus,
      toStatus: action.toStatus,
      requestedBy,
    };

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

    await this.logModel.create(
      [
        {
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
          data: returned.data ?? null,
        },
      ],
      { session },
    );
    return true;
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
}
