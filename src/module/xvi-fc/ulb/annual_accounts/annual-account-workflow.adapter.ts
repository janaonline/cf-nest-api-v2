import { ServiceUnavailableException } from '@nestjs/common';
import type { ClientSession, Model, Types } from 'mongoose';
import type { FormJsonService } from 'src/master/form-json/form-json.service';
import {
  AnnualAccountFormStatus,
  FORM_STATUS_ID,
  type AnnualAccountSectionType,
  type XviFcAnnualAccountDocument,
} from 'src/schemas/xvi-fc/annual-account.schema';
import type { XviFcAnnualAccountFormLogDocument } from 'src/schemas/xvi-fc/annual-account-form-log.schema';
import {
  DISCRETIONARY_COUNTED_STATUSES,
  type ExemptionResolverService,
} from '../../common/services/exemption-resolver.service';
import type {
  UlbFormHistoryQuery,
  UlbFormLogEntry,
  UlbFormRecord,
  UlbFormWorkflowAdapter,
} from '../../common/ulb-form-workflow/ulb-form-workflow.types';

/** Both Annual Accounts adapters (formId 30, 31), provided by AnnualAccountsModule. */
export const ANNUAL_ACCOUNT_WORKFLOW_ADAPTERS = Symbol('ANNUAL_ACCOUNT_WORKFLOW_ADAPTERS');

const SECTIONS = {
  audited: { formId: 30, section: 'auditedData', label: 'Audited Annual Accounts' },
  unaudited: { formId: 31, section: 'unauditedData', label: 'Provisional Annual Accounts' },
} as const;

export const PICKABLE_DOCS_UNREADABLE_MESSAGE =
  "Couldn't read this form's document settings, so nothing was returned. Try again.";

const TEXT_BY_ID = new Map(Object.entries(FORM_STATUS_ID).map(([text, id]) => [id, text as AnnualAccountFormStatus]));

/** One Annual Accounts section in the ULB form workflow engine. Logs are keyed by the audited anchor's id. */
export class AnnualAccountWorkflowAdapter implements UlbFormWorkflowAdapter {
  readonly formId: number;
  readonly label: string;
  readonly statusField = 'form_status_id';
  readonly yearField = 'design_year';
  readonly baseFilter: Readonly<Record<string, unknown>>;
  readonly extraProjection = { sectionType: 1 } as const;
  private readonly section: 'auditedData' | 'unauditedData';

  constructor(
    private readonly sectionType: AnnualAccountSectionType,
    readonly model: Model<XviFcAnnualAccountDocument>,
    private readonly logModel: Model<XviFcAnnualAccountFormLogDocument>,
    private readonly formJson: FormJsonService,
    private readonly exemptions: ExemptionResolverService,
  ) {
    const meta = SECTIONS[sectionType];
    this.formId = meta.formId;
    this.label = meta.label;
    this.section = meta.section;
    this.baseFilter = { sectionType };
  }

  statusSet(status: number): Record<string, unknown> {
    return { form_status_id: status, form_status: TEXT_BY_ID.get(status) };
  }

  auditSet(userId: Types.ObjectId): Record<string, unknown> {
    return { modifiedBy: userId };
  }

  stateUndoSet(): Record<string, unknown> {
    // Every document's decision goes too, so a re-approval needs a real re-review.
    return {
      stateDecision: null,
      declaredAt: new Date(),
      lastReminderSentAt: null,
      'documents.$[].stateDecision': null,
    };
  }

  yearFilter(yearId: Types.ObjectId): Record<string, unknown> {
    return { design_year: yearId };
  }

  lockYearOf(record: UlbFormRecord): Types.ObjectId {
    return record.yearId;
  }

  /** Uploaded documents the section's form json marks required (optional ones, e.g. notes, are never picked). */
  async pickableDocIds(record: UlbFormRecord): Promise<string[]> {
    const uploaded = record.documents.filter((d) => d.currentUpload).map((d) => d.docId);
    try {
      const formJson = await this.formJson.findActiveByDesignYearAndFormId(String(record.yearId), this.formId);
      const required = new Set(
        ((formJson.data ?? []) as { key: string; required?: boolean }[])
          .filter((f) => f.required !== false)
          .map((f) => f.key),
      );
      return uploaded.filter((docId) => required.has(docId));
    } catch {
      // Without the settings we can't tell optional documents apart, so refuse rather than re-open them.
      throw new ServiceUnavailableException(PICKABLE_DOCS_UNREADABLE_MESSAGE);
    }
  }

  async pmuUndoBlockReason(record: UlbFormRecord): Promise<string | null> {
    const entry = await this.exemptions.resolveDiscretionary(record.ulb, record.yearId, this.formId);
    return entry && DISCRETIONARY_COUNTED_STATUSES.includes(entry.currentFormStatus)
      ? "An exemption request for this form is under review or approved, so the return can't be undone."
      : null;
  }

  async historyLogs(
    record: UlbFormRecord,
    { limit, olderThan, skipUndoMarkers }: UlbFormHistoryQuery,
    session?: ClientSession,
  ) {
    const rows = await this.logModel
      .find(
        {
          ...{ ulb: record.ulb, designYear: record.yearId, section: this.section },
          ...(skipUndoMarkers && { toStatus: { $ne: AnnualAccountFormStatus.UNDO } }),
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
      toStatus: FORM_STATUS_ID[row.toStatus],
      actorStage: row.actorStage,
      action: row.action,
      note: row.note ?? null,
      createdAt: (row as unknown as { createdAt: Date }).createdAt,
    }));
  }

  async writeLogs(items: { record: UlbFormRecord; entries: UlbFormLogEntry[] }[], session: ClientSession) {
    const anchorOf = await this.anchorIds(
      items.map((i) => i.record),
      session,
    );
    const docs = items.flatMap(({ record, entries }) =>
      entries.map((e) => ({
        annualAccountId: anchorOf.get(`${String(record.ulb)}:${String(record.yearId)}`) ?? record._id,
        ulb: record.ulb,
        designYear: record.yearId,
        section: this.section,
        formId: this.formId,
        action: e.action,
        toStatus: TEXT_BY_ID.get(e.toStatus),
        actorStage: e.actorStage,
        userInfo: e.userInfo,
        ...(e.note && { note: e.note }),
        ...(e.batchId && { batchId: e.batchId }),
        ...(e.documents && { documents: e.documents }),
      })),
    );
    await this.logModel.insertMany(docs, { session });
  }

  /** Audited anchor ids for each record's {ulb, year}; one query for the whole batch. */
  private async anchorIds(records: UlbFormRecord[], session: ClientSession): Promise<Map<string, Types.ObjectId>> {
    if (this.sectionType === 'audited') {
      return new Map(records.map((r) => [`${String(r.ulb)}:${String(r.yearId)}`, r._id]));
    }
    const anchors = await this.model
      .find(
        { sectionType: 'audited', $or: records.map((r) => ({ ulb: r.ulb, design_year: r.yearId })) },
        { ulb: 1, design_year: 1 },
      )
      .session(session)
      .lean()
      .exec();
    return new Map(anchors.map((a) => [`${String(a.ulb)}:${String(a.design_year)}`, a._id]));
  }
}
