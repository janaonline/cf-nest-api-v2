import { Injectable } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import type { ClientSession, Model, Types } from 'mongoose';
import { getFormStatusLabel } from 'src/common/constants/form-status.constants';
import { XviFcDur, type XviFcDurDocument } from 'src/schemas/xvi-fc/dur.schema';
import { XviFcDurFormLog, type XviFcDurFormLogDocument } from 'src/schemas/xvi-fc/dur-form-log.schema';
import { getUlbAudienceStatusLabel } from '../../common/ulb-form-workflow/ulb-form-workflow.constants';
import type {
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

  async latestLog(record: UlbFormRecord, session?: ClientSession) {
    const row = await this.logModel
      .findOne({ durId: record._id }, { actorStage: 1, toStatus: 1 })
      .sort({ createdAt: -1, _id: -1 })
      .session(session ?? null)
      .lean()
      .exec();
    return row ? { actorStage: row.actorStage, toStatus: row.toStatus } : null;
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
