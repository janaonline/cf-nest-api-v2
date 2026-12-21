import { Injectable } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import type { ClientSession, Model, Types } from 'mongoose';
import { FORM_STATUS, getFormStatusLabel } from 'src/common/constants/form-status.constants';
import { XviFcDur, type XviFcDurDocument } from 'src/schemas/xvi-fc/dur.schema';
import { XviFcDurFormLog, type XviFcDurFormLogDocument } from 'src/schemas/xvi-fc/dur-form-log.schema';
import { getUlbAudienceStatusLabel } from '../../common/ulb-form-workflow/ulb-form-workflow.constants';
import type {
  UlbFormHistoryQuery,
  UlbFormLogEntry,
  UlbFormRecord,
  UlbFormWorkflowAdapter,
} from '../../common/ulb-form-workflow/ulb-form-workflow.types';
import { DUR_FORM_ID } from './constants/dur-form.constants';

/** DUR in the ULB form workflow engine. Decided as a whole form, so no document picks. */
@Injectable()
export class DurWorkflowAdapter implements UlbFormWorkflowAdapter {
  readonly formId = DUR_FORM_ID;
  readonly label = 'Detailed Utilisation Report';
  readonly statusField = 'currentFormStatus';
  readonly yearField = 'design_year';
  readonly baseFilter = {};
  readonly extraProjection = {};

  constructor(
    @InjectModel(XviFcDur.name) readonly model: Model<XviFcDurDocument>,
    @InjectModel(XviFcDurFormLog.name) private readonly logModel: Model<XviFcDurFormLogDocument>,
  ) {}

  statusSet(status: number): Record<string, unknown> {
    return { currentFormStatus: status, currentFormStatusLabel: getUlbAudienceStatusLabel(status) };
  }

  auditSet(userId: Types.ObjectId): Record<string, unknown> {
    return { modifiedBy: userId };
  }

  stateUndoSet(): Record<string, unknown> {
    return { stateDecision: null, declaredAt: new Date(), lastReminderSentAt: null };
  }

  yearFilter(yearId: Types.ObjectId): Record<string, unknown> {
    return { design_year: yearId };
  }

  lockYearOf(record: UlbFormRecord): Types.ObjectId {
    return record.yearId;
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
          ...{ durId: record._id },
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
    const docs = items.flatMap(({ record, entries }) =>
      entries.map((e) => ({
        durId: record._id,
        ulb: record.ulb,
        designYear: record.yearId,
        action: e.action,
        toStatus: e.toStatus,
        toStatusLabel: getFormStatusLabel(e.toStatus),
        actorStage: e.actorStage,
        userInfo: e.userInfo,
        ...(e.note && { note: e.note }),
        ...(e.batchId && { batchId: e.batchId }),
      })),
    );
    await this.logModel.insertMany(docs, { session });
  }
}
