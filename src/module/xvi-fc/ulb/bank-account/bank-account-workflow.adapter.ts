import { Injectable } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import type { ClientSession, Model, Types } from 'mongoose';
import { FORM_STATUS, getFormStatusLabel } from 'src/common/constants/form-status.constants';
import { XviFcBankAccount, type XviFcBankAccountDocument } from 'src/schemas/xvi-fc/ulb/xvi-fc-bank-account.schema';
import {
  XviFcBankAccountFormLog,
  type XviFcBankAccountFormLogDocument,
} from 'src/schemas/xvi-fc/ulb/xvi-fc-bank-account-form-log.schema';
import { getUlbAudienceStatusLabel } from '../../common/ulb-form-workflow/ulb-form-workflow.constants';
import type {
  UlbFormHistoryQuery,
  UlbFormLogEntry,
  UlbFormRecord,
  UlbFormWorkflowAdapter,
} from '../../common/ulb-form-workflow/ulb-form-workflow.types';
import { BANK_ACCOUNT_FORM_ID } from './constants/bank-account-form.constants';

/** Bank Account / PFMS in the ULB form workflow engine. A once-ever record serves every year. */
@Injectable()
export class BankAccountWorkflowAdapter implements UlbFormWorkflowAdapter {
  readonly formId = BANK_ACCOUNT_FORM_ID;
  readonly label = 'PFMS Bank Account';
  readonly statusField = 'currentFormStatus';
  readonly yearField = 'designYear';
  readonly baseFilter = {};
  readonly extraProjection = { submissionScope: 1, 'proofFile.s3Key': 1, ifscCode: 1, accountNumberMasked: 1 } as const;

  constructor(
    @InjectModel(XviFcBankAccount.name) readonly model: Model<XviFcBankAccountDocument>,
    @InjectModel(XviFcBankAccountFormLog.name) private readonly logModel: Model<XviFcBankAccountFormLogDocument>,
  ) {}

  statusSet(status: number): Record<string, unknown> {
    return { currentFormStatus: status, currentFormStatusLabel: getUlbAudienceStatusLabel(status) };
  }

  auditSet(): Record<string, unknown> {
    return {};
  }

  stateUndoSet(): Record<string, unknown> {
    return { stateDecision: null, submittedAt: new Date(), lastReminderSentAt: null };
  }

  yearFilter(yearId: Types.ObjectId): Record<string, unknown> {
    return { $or: [{ designYear: yearId }, { submissionScope: 'ONCE_EVER' }] };
  }

  lockYearOf(record: UlbFormRecord): Types.ObjectId | null {
    return record.raw['submissionScope'] === 'ONCE_EVER' ? null : record.yearId;
  }

  pickableDocIds(): Promise<null> {
    return Promise.resolve(null);
  }

  async historyLogs(
    record: UlbFormRecord,
    { limit, olderThan, skipUndoMarkers }: UlbFormHistoryQuery,
    session?: ClientSession,
  ) {
    const rows = await this.logModel
      .find(
        {
          ...{ bankAccountId: record._id },
          ...(skipUndoMarkers && { toStatus: { $ne: FORM_STATUS.UNDO } }),
          ...olderThan,
        },
        { toStatus: 1, actorStage: 1, action: 1, note: 1, createdAt: 1 },
      )
      .sort({ createdAt: -1, _id: -1 })
      .limit(limit)
      .session(session ?? null)
      .lean()
      .exec();
    return rows.map((row) => ({
      _id: row._id,
      toStatus: row.toStatus,
      actorStage: row.actorStage,
      action: row.action,
      note: row.note ?? null,
      createdAt: (row as unknown as { createdAt: Date }).createdAt,
    }));
  }

  async writeLogs(items: { record: UlbFormRecord; entries: UlbFormLogEntry[] }[], session: ClientSession) {
    const docs = items.flatMap(({ record, entries }) => {
      const proofFile = record.raw['proofFile'] as { s3Key?: string } | undefined;
      return entries.map((e) => ({
        bankAccountId: record._id,
        ulb: record.ulb,
        designYear: record.yearId,
        action: e.action,
        toStatus: e.toStatus,
        toStatusLabel: getFormStatusLabel(e.toStatus),
        actorStage: e.actorStage,
        userInfo: e.userInfo,
        ...(e.note && { note: e.note }),
        ...(e.batchId && { batchId: e.batchId }),
        ...(proofFile?.s3Key && { filePath: proofFile.s3Key }),
        ifscCode: record.raw['ifscCode'],
        accountNumberMasked: record.raw['accountNumberMasked'],
      }));
    });
    await this.logModel.insertMany(docs, { session });
  }
}
