import { BadRequestException, ConflictException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { InjectConnection, InjectModel } from '@nestjs/mongoose';
import { ClientSession, Connection, Model, Types } from 'mongoose';
import { FORM_STATUS } from 'src/common/constants/form-status.constants';
import { RedisService } from 'src/core/services/redis/redis.service';
import { Year, type YearDocument } from 'src/schemas/year.schema';
import {
  clearMohuaUlbEligibilityCache,
  mohuaUlbEligibilityCacheEnv,
} from 'src/module/xvi-fc/mohua/claim-letters/mohua-ulb-eligibility.cache';
import { isWithinXvifcCycle } from '../constants/xvifc-cycle.constants';
import { ClaimGuardBusyException, PmuUndoEligibilityService } from '../services/pmu-undo-eligibility.service';
import { UlbClaimLockService } from '../services/ulb-claim-lock.service';
import { runInTransaction } from '../utils/run-in-transaction';
import { isMongoWriteConflict } from '../utils/xvi-fc-concurrent-write.util';
import { buildDecisionRecord, type DecisionRecord } from '../utils/xvi-fc-decision.util';
import { ULB_FORM_ACTIONS, type UlbFormActionDef } from './ulb-form-workflow.actions';
import { BULK_CHUNK_SIZE, getUlbAudienceStatusLabel, ULB_FORM_CHANGED_MESSAGE } from './ulb-form-workflow.constants';
import type {
  UlbFormActor,
  UlbFormLogEntry,
  UlbFormRecord,
  UlbFormRunInput,
  UlbFormRunResult,
  UlbFormWorkflowAction,
  UlbFormWorkflowAdapter,
} from './ulb-form-workflow.types';

export interface UlbFormBulkResult {
  approved: number;
  /** Not at 8 any more (someone acted first) or not found. */
  skipped: number;
  /** In a chunk that kept conflicting; safe to send again. */
  failed: number;
}

/**
 * Runs one State or PMU action on one ULB form through its adapter, in a transaction: re-read, status pin,
 * claim-lock guard, write, log rows. See docs/adr/0001-ulb-form-workflow-engine.md.
 */
/** The files on a form, as {docId, uploadId}. */
function uploadsOf(record: UlbFormRecord): { docId: string; uploadId: string }[] {
  return record.documents.flatMap((d) =>
    d.currentUpload?.uploadId ? [{ docId: d.docId, uploadId: d.currentUpload.uploadId }] : [],
  );
}

const uploadKey = (uploads: { docId: string; uploadId: string }[]) =>
  uploads
    .map((u) => `${u.docId}:${u.uploadId}`)
    .sort()
    .join('|');

const stateDecidedAt = (record: UlbFormRecord) =>
  (record.raw['stateDecision'] as { decidedAt?: Date | string | null } | null | undefined)?.decidedAt ?? null;

/** Epoch ms, or null; compares a stored Date with the ISO string a page sent. */
const timeOf = (value: Date | string | null | undefined): number | null => (value ? new Date(value).getTime() : null);

/** Tries per action when another transaction holds the same form or State guard (4 at once all get through). */
const RUN_ATTEMPTS = 5;
const pause = (attempt: number) => new Promise((resolve) => setTimeout(resolve, (20 + Math.random() * 60) * attempt));

@Injectable()
export class UlbFormWorkflowService {
  private readonly logger = new Logger(UlbFormWorkflowService.name);
  private readonly env: string;

  constructor(
    @InjectConnection() private readonly connection: Connection,
    private readonly undoGuard: PmuUndoEligibilityService,
    private readonly claimLocks: UlbClaimLockService,
    private readonly redis: RedisService,
    config: ConfigService,
    @InjectModel(Year.name) private readonly yearModel: Model<YearDocument>,
  ) {
    this.env = mohuaUlbEligibilityCacheEnv(config);
  }

  async load(
    adapter: UlbFormWorkflowAdapter,
    filter: Record<string, unknown>,
    session?: ClientSession,
  ): Promise<UlbFormRecord | null> {
    const raw = await adapter.model
      .findOne({ ...adapter.baseFilter, ...filter }, this.projection(adapter))
      .session(session ?? null)
      .lean<Record<string, unknown>>()
      .exec();
    return raw ? this.toRecord(adapter, raw) : null;
  }

  async run(
    adapter: UlbFormWorkflowAdapter,
    id: Types.ObjectId,
    action: UlbFormWorkflowAction,
    input: UlbFormRunInput,
    actor: UlbFormActor,
  ): Promise<UlbFormRunResult> {
    const def = ULB_FORM_ACTIONS[action];
    const note = input.note?.trim() || null;
    if (def.log === 'RETURNED' && !note) throw new BadRequestException('A remark is required to return a form.');

    // A clash on the form or the State guard re-runs the whole transaction; the status pins refuse a real change.
    for (let attempt = 1; ; attempt++) {
      try {
        const result = await runInTransaction(this.connection, (session) =>
          this.runInSession(adapter, id, action, def, input, note, actor, session),
        );
        this.clearCache([result.record], result.otherYears);
        return result;
      } catch (err) {
        const busy = isMongoWriteConflict(err) || err instanceof ClaimGuardBusyException;
        if (!busy) throw err;
        if (attempt >= RUN_ATTEMPTS) {
          throw err instanceof ConflictException ? err : new ConflictException(ULB_FORM_CHANGED_MESSAGE);
        }
        await pause(attempt);
      }
    }
  }

  /**
   * PMU bulk approve: 8 -> 15 in chunks, one transaction each. Forms that left 8 (or fall outside `scope`, e.g. another
   * design year) are skipped, so a re-run is safe.
   */
  async runBulkPmuApprove(
    adapter: UlbFormWorkflowAdapter,
    ids: Types.ObjectId[],
    actor: UlbFormActor,
    batchId: string,
    scope: Record<string, unknown> = {},
  ): Promise<UlbFormBulkResult> {
    const def = ULB_FORM_ACTIONS.pmuApprove;
    const moved: UlbFormRecord[] = [];
    let failed = 0;
    try {
      for (let i = 0; i < ids.length; i += BULK_CHUNK_SIZE) {
        const chunk = ids.slice(i, i + BULK_CHUNK_SIZE);
        let done: UlbFormRecord[] | null = null;
        try {
          for (let attempt = 0; attempt < 2 && done === null; attempt++) {
            try {
              done = await runInTransaction(this.connection, (session) =>
                this.approveChunk(adapter, def, chunk, actor, batchId, scope, session),
              );
            } catch (err) {
              if (!isMongoWriteConflict(err) && !(err instanceof ConflictException)) throw err;
            }
          }
        } catch (err) {
          // Earlier chunks stay approved; this one and the rest count as failed, so the caller reports it.
          this.logger.error(`Bulk approve ${batchId} stopped at chunk ${i / BULK_CHUNK_SIZE + 1}`, err as Error);
          failed += ids.length - i;
          break;
        }
        if (done) moved.push(...done);
        else failed += chunk.length;
      }
    } finally {
      const onceEver = moved.some((r) => adapter.lockYearOf(r) === null);
      this.clearCache(moved, onceEver ? await this.cycleYearIds().catch(() => []) : []);
    }
    return { approved: moved.length, skipped: ids.length - moved.length - failed, failed };
  }

  private async runInSession(
    adapter: UlbFormWorkflowAdapter,
    id: Types.ObjectId,
    action: UlbFormWorkflowAction,
    def: UlbFormActionDef,
    input: UlbFormRunInput,
    note: string | null,
    actor: UlbFormActor,
    session: ClientSession,
  ): Promise<UlbFormRunResult> {
    const record = await this.load(adapter, { _id: id }, session);
    if (!record) throw new NotFoundException(`${adapter.label} form not found.`);
    if (input.expectedStatus !== undefined && record.status !== input.expectedStatus) {
      throw new ConflictException(ULB_FORM_CHANGED_MESSAGE);
    }
    // Same status but a newer State approval means the files may have changed since the page loaded.
    if (
      input.expectedStateDecidedAt !== undefined &&
      timeOf(stateDecidedAt(record)) !== timeOf(input.expectedStateDecidedAt)
    ) {
      throw new ConflictException(ULB_FORM_CHANGED_MESSAGE);
    }
    // Serialises with claim-letter lock inserts for this State + year before the lock read.
    if (def.lock !== 'NONE') await this.undoGuard.touchClaimUndoGuard(record.state, record.yearId, session);
    const reason = await this.refusal(adapter, record, action, session);
    if (reason) throw new ConflictException(reason);
    // A once-ever form counts in every year, so it serialises with a letter build in any of them (ADR 0001).
    const otherYears = adapter.lockYearOf(record) === null ? await this.onceEverYears(record, session) : [];
    if (def.lock !== 'NONE') {
      for (const year of otherYears) await this.undoGuard.touchClaimUndoGuard(record.state, year, session);
    }

    const userOid = new Types.ObjectId(actor.user._id);
    const decision = (status: 'APPROVED' | 'RETURNED'): DecisionRecord => ({
      ...buildDecisionRecord(status, note, actor.user, actor.ipAddress, actor.userAgent, actor.name),
      stage: def.stage,
    });
    const set: Record<string, unknown> = { ...adapter.statusSet(def.to), ...adapter.auditSet(userOid) };
    const pin: Record<string, unknown> = {};
    const arrayFilters: Record<string, unknown>[] = [];
    let logDocuments: UlbFormLogEntry['documents'];

    switch (action) {
      case 'stateApprove':
      case 'stateReturn':
        set['stateDecision'] = decision(def.log as 'APPROVED' | 'RETURNED');
        break;
      case 'stateUndo':
        Object.assign(set, adapter.stateUndoSet());
        break;
      case 'pmuApprove':
        set['pmuDecision'] = { ...decision('APPROVED'), docIds: [], previousDocDecisions: [] };
        break;
      case 'pmuReturn': {
        const docIds = await this.resolveReturnDocIds(adapter, record, input.docIds ?? []);
        const returned = decision('RETURNED');
        set['pmuDecision'] = {
          ...returned,
          docIds,
          previousDocDecisions: docIds.map((docId) => ({
            docId,
            decision: record.documents.find((d) => d.docId === docId)?.stateDecision ?? null,
          })),
          uploadsAtReturn: uploadsOf(record),
        };
        if (docIds.length) {
          set['documents.$[picked].stateDecision'] = returned;
          arrayFilters.push({ 'picked.docId': { $in: docIds } });
          logDocuments = this.returnBreakdown(record, docIds, note);
        }
        break;
      }
      case 'pmuUndo':
        set['pmuDecision'] = null;
        if (record.status === FORM_STATUS.RETURNED_BY_PMU) {
          // Any ULB write since the read bumps updatedAt, so it can't slip in before this write.
          pin['updatedAt'] = record.updatedAt;
          (record.pmuDecision?.previousDocDecisions ?? []).forEach((prev, i) => {
            set[`documents.$[d${i}].stateDecision`] = prev.decision;
            arrayFilters.push({ [`d${i}.docId`]: prev.docId });
          });
        }
        break;
    }

    const written = await adapter.model.updateOne(
      { _id: record._id, [adapter.statusField]: record.status, ...pin },
      { $set: set },
      { session, ...(arrayFilters.length && { arrayFilters }) },
    );
    if (written.matchedCount === 0) throw new ConflictException(ULB_FORM_CHANGED_MESSAGE);

    const userInfo = {
      userId: userOid,
      role: actor.user.role,
      name: actor.name,
      ipAddress: actor.ipAddress,
      userAgent: actor.userAgent,
    };
    const entries: UlbFormLogEntry[] =
      def.log === 'UNDO'
        ? [
            // The undone decision's remark stays on the first row, so its reason survives in history.
            {
              action: 'UNDO',
              toStatus: FORM_STATUS.UNDO,
              actorStage: def.stage,
              userInfo,
              ...(record.pmuDecision?.note && action === 'pmuUndo' && { note: record.pmuDecision.note }),
            },
            { action: 'UNDO', toStatus: def.to, actorStage: def.stage, userInfo },
          ]
        : [
            {
              action: def.log,
              toStatus: def.to,
              actorStage: def.stage,
              userInfo,
              ...(note && { note }),
              ...(logDocuments && { documents: logDocuments }),
            },
          ];
    await adapter.writeLogs([{ record, entries }], session);

    return { record, fromStatus: record.status, toStatus: def.to, otherYears };
  }

  private async approveChunk(
    adapter: UlbFormWorkflowAdapter,
    def: UlbFormActionDef,
    chunk: Types.ObjectId[],
    actor: UlbFormActor,
    batchId: string,
    scope: Record<string, unknown>,
    session: ClientSession,
  ): Promise<UlbFormRecord[]> {
    const filter = { ...adapter.baseFilter, ...scope, _id: { $in: chunk }, [adapter.statusField]: def.from[0] };
    const raws = await adapter.model
      .find(filter, this.projection(adapter))
      .session(session)
      .lean<Record<string, unknown>[]>()
      .exec();
    if (!raws.length) return [];
    const records = raws.map((raw) => this.toRecord(adapter, raw));

    const userOid = new Types.ObjectId(actor.user._id);
    const decision = buildDecisionRecord('APPROVED', null, actor.user, actor.ipAddress, actor.userAgent, actor.name);
    const written = await adapter.model.updateMany(
      { ...filter, _id: { $in: records.map((r) => r._id) } },
      {
        $set: {
          ...adapter.statusSet(def.to),
          ...adapter.auditSet(userOid),
          pmuDecision: { ...decision, stage: def.stage, docIds: [], previousDocDecisions: [] },
        },
      },
      { session },
    );
    // Snapshot isolation: anything else that touched these forms aborts the chunk, which is retried.
    if (written.modifiedCount !== records.length) throw new ConflictException(ULB_FORM_CHANGED_MESSAGE);

    const userInfo = {
      userId: userOid,
      role: actor.user.role,
      name: actor.name,
      ipAddress: actor.ipAddress,
      userAgent: actor.userAgent,
    };
    await adapter.writeLogs(
      records.map((record) => ({
        record,
        entries: [{ action: 'APPROVED' as const, toStatus: def.to, actorStage: 'PMU' as const, userInfo, batchId }],
      })),
      session,
    );
    return records;
  }

  private async resolveReturnDocIds(
    adapter: UlbFormWorkflowAdapter,
    record: UlbFormRecord,
    docIds: string[],
  ): Promise<string[]> {
    const pickable = await adapter.pickableDocIds(record);
    const unique = [...new Set(docIds)];
    if (pickable === null) {
      if (unique.length) throw new BadRequestException('This form has no documents to pick.');
      return [];
    }
    if (!unique.length) throw new BadRequestException('Pick at least one document to re-open.');
    const allowed = new Set(pickable);
    const invalid = unique.filter((docId) => !allowed.has(docId));
    if (invalid.length) throw new BadRequestException(`These documents can't be returned: ${invalid.join(', ')}`);
    return unique;
  }

  private returnBreakdown(record: UlbFormRecord, docIds: string[], note: string | null): UlbFormLogEntry['documents'] {
    const picked = new Set(docIds);
    return record.documents.map((doc) => {
      const decisionStatus = picked.has(doc.docId) ? 'RETURNED' : doc.stateDecision?.status;
      const filePath = doc.currentUpload?.file?.path;
      return {
        docId: doc.docId,
        ...(decisionStatus && { decision: decisionStatus }),
        ...(picked.has(doc.docId) && note && { comment: note }),
        ...(filePath && { filePath }),
      };
    });
  }

  /**
   * Why `action` is refused for this form right now, or null. Read-only: `run` calls it in its transaction,
   * the review GETs call it without a session to explain a disabled button.
   */
  async refusal(
    adapter: UlbFormWorkflowAdapter,
    record: UlbFormRecord,
    action: UlbFormWorkflowAction,
    session?: ClientSession,
  ): Promise<string | null> {
    const def = ULB_FORM_ACTIONS[action];
    if (!def.from.includes(record.status)) {
      return `This action isn't available while the form is ${getUlbAudienceStatusLabel(record.status)}.`;
    }
    if (def.lock !== 'NONE' && def.wording) {
      const locks = await this.claimLocks.find(record.state, adapter.lockYearOf(record), record.ulb, session);
      const reason = UlbClaimLockService.blockReason(locks, def.wording, {
        submittedOnly: def.lock === 'SUBMITTED',
        labelOf: getUlbAudienceStatusLabel,
      });
      if (reason) return reason;
    }
    if (action !== 'pmuUndo') return null;

    const [latest] = await adapter.historyLogs(record, { limit: 1 }, session);
    if (latest?.actorStage !== 'PMU' || latest.toStatus !== record.status) {
      return 'This form was not decided by PMU, so there is no PMU decision to undo.';
    }
    if (record.status !== FORM_STATUS.RETURNED_BY_PMU) return null;

    // A return stays undoable only while the form holds exactly the files it had at the return: any upload, removal
    // or replacement means the ULB started correcting it. Returns made before the snapshot fall back to new uploads.
    const snapshot = record.pmuDecision?.uploadsAtReturn;
    const returnedAt = record.pmuDecision?.decidedAt ? new Date(record.pmuDecision.decidedAt).getTime() : 0;
    const changed = snapshot
      ? uploadKey(snapshot) !== uploadKey(uploadsOf(record))
      : record.documents.some(
          (d) => d.currentUpload?.uploadedAt && new Date(d.currentUpload.uploadedAt).getTime() > returnedAt,
        );
    if (changed) return "The ULB has started correcting this form, so the return can't be undone.";
    return (await adapter.pmuUndoBlockReason?.(record, session)) ?? null;
  }

  private projection(adapter: UlbFormWorkflowAdapter): Record<string, 1> {
    return {
      ulb: 1,
      state: 1,
      [adapter.yearField]: 1,
      [adapter.statusField]: 1,
      updatedAt: 1,
      stateDecision: 1,
      pmuDecision: 1,
      'documents.docId': 1,
      'documents.stateDecision': 1,
      'documents.currentUpload.uploadId': 1,
      'documents.currentUpload.uploadedAt': 1,
      'documents.currentUpload.file.path': 1,
      ...adapter.extraProjection,
    };
  }

  private toRecord(adapter: UlbFormWorkflowAdapter, raw: Record<string, unknown>): UlbFormRecord {
    return {
      _id: raw['_id'] as Types.ObjectId,
      ulb: raw['ulb'] as Types.ObjectId,
      state: raw['state'] as Types.ObjectId,
      yearId: raw[adapter.yearField] as Types.ObjectId,
      status: (raw[adapter.statusField] as number | undefined) ?? FORM_STATUS.NOT_STARTED,
      updatedAt: (raw['updatedAt'] as Date | undefined) ?? null,
      documents: (raw['documents'] as UlbFormRecord['documents'] | undefined) ?? [],
      pmuDecision: (raw['pmuDecision'] as UlbFormRecord['pmuDecision'] | undefined) ?? null,
      raw,
    };
  }

  /** After commit, never awaited (see mohua-ulb-eligibility.cache.ts). */
  /** Every active cycle year plus any year already holding a lock on the ULB, except the record's own, sorted. */
  private async onceEverYears(record: UlbFormRecord, session: ClientSession): Promise<Types.ObjectId[]> {
    const cycle = await this.cycleYearIds();
    const locked = await this.claimLocks.lockYears(record.state, record.ulb, session);
    const byId = new Map([...cycle, ...locked].map((y) => [String(y), y]));
    byId.delete(String(record.yearId));
    return [...byId.keys()].sort().map((key) => byId.get(key) as Types.ObjectId);
  }

  private async cycleYearIds(): Promise<Types.ObjectId[]> {
    const years = await this.yearModel
      .find({ isActive: true }, { _id: 1, year: 1 })
      .lean<{ _id: Types.ObjectId; year: string }[]>()
      .exec();
    return years.filter((y) => isWithinXvifcCycle(y.year)).map((y) => y._id);
  }

  private clearCache(records: UlbFormRecord[], otherYears: Types.ObjectId[] = []): void {
    const seen = new Set<string>();
    for (const r of records) {
      for (const year of [r.yearId, ...otherYears]) {
        const key = `${String(r.state)}:${String(year)}`;
        if (seen.has(key)) continue;
        seen.add(key);
        clearMohuaUlbEligibilityCache(this.redis, this.env, String(r.state), String(year));
      }
    }
  }
}
