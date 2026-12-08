import { randomUUID } from 'crypto';
import { ConflictException, ForbiddenException, Inject, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { InjectConnection, InjectModel } from '@nestjs/mongoose';
import type { Request } from 'express';
import { ClientSession, Connection, Model, Types } from 'mongoose';
import { FORM_STATUS } from 'src/common/constants/form-status.constants';
import type { AuthUser } from 'src/module/auth/auth-user.interface';
import { Scope } from 'src/module/auth/enum/roles-xvi-fc.enum';
import { AdminWorkflowConfigService } from 'src/module/xvi-fc/common/admin-workflow/admin-workflow-config.service';
import {
  ADMIN_FORM_ACTION_ADAPTERS,
  ADMIN_NO_STATE_MESSAGE,
  type AdminActionActor,
  type AdminActionApplyInput,
  type AdminActionBulkApplyInput,
  type AdminActionTextRule,
  type AdminFormActionAdapter,
  type AdminFormRecord,
  type AdminWorkflowAction,
  type StatusLabelResolver,
} from 'src/module/xvi-fc/common/admin-workflow/admin-workflow.types';
import type { XviFcApiResponse } from 'src/module/xvi-fc/common/response/xvi-fc-api-response';
import { throwXviFcValidationError, xviFcSuccess } from 'src/module/xvi-fc/common/response/xvi-fc-response.util';
import { PmuUndoEligibilityService } from 'src/module/xvi-fc/common/services/pmu-undo-eligibility.service';
import { runInTransaction } from 'src/module/xvi-fc/common/utils/run-in-transaction';
import { isMongoWriteConflict } from 'src/module/xvi-fc/common/utils/xvi-fc-concurrent-write.util';
import { resolveDeciderName } from 'src/module/xvi-fc/common/utils/xvi-fc-decision.util';
import { extractIpAndUserAgent } from 'src/module/xvi-fc/common/utils/xvi-fc-request-meta.util';
import { Ulb, type UlbDocument } from 'src/schemas/ulb.schema';
import { User, type UserDocument } from 'src/schemas/user/user.schema';
import type {
  AdminFormActionDto,
  AdminFormBulkActionDto,
  AdminFormBulkPreviewQueryDto,
  AdminFormUlbsQueryDto,
} from './dto/admin-form-actions.dto';
import type {
  AdminFormActionView,
  AdminFormBulkActionView,
  AdminFormBulkPreview,
  AdminFormBulkResult,
  AdminFormDetail,
  AdminFormOption,
} from './admin-form-actions.types';

const FORM_CHANGED_MESSAGE = 'This form changed since you opened it. Please reload the page.';
const CHANGED_TOGETHER_MESSAGE = 'This form changed at the same moment. Please try again.';
const BULK_FAILED_MESSAGE = 'Could not be changed because of a server error. Please try again.';
/** Forms written per transaction in a bulk request; each chunk shares one State (ADR 0002). */
const BULK_CHUNK_SIZE = 200;

/** A chunk's status-pinned write matched fewer forms than it sent: the whole chunk rolls back. */
class BulkChunkChangedError extends Error {}

/**
 * Portal Admin actions on ULB forms, driven by `formjsons.adminWorkflow` and bounded by each form's adapter.
 * A form without an adapter, or without valid config, offers nothing.
 */
@Injectable()
export class AdminFormActionsService {
  private readonly logger = new Logger(AdminFormActionsService.name);
  private readonly adapters: ReadonlyMap<number, AdminFormActionAdapter>;

  constructor(
    @Inject(ADMIN_FORM_ACTION_ADAPTERS) adapters: AdminFormActionAdapter[],
    private readonly config: AdminWorkflowConfigService,
    private readonly claimGuard: PmuUndoEligibilityService,
    @InjectModel(User.name) private readonly userModel: Model<UserDocument>,
    @InjectConnection() private readonly connection: Connection,
    @InjectModel(Ulb.name) private readonly ulbModel: Model<UlbDocument>,
  ) {
    this.adapters = new Map(adapters.map((a) => [a.formId, a]));
  }

  async listForms(yearId: string, user: AuthUser): Promise<XviFcApiResponse<AdminFormOption[]>> {
    this.assertAdmin(user);
    const forms = await Promise.all(
      [...this.adapters.values()].map(async (adapter) => {
        const { actions, labelOf } = await this.config.getActions(adapter.formId, yearId, adapter.limits);
        if (!actions.length) return null;
        return {
          formId: adapter.formId,
          formName: adapter.formName,
          actions: actions.map((a) => this.toBulkView(a, labelOf)),
        };
      }),
    );
    return xviFcSuccess(
      'Forms with admin actions fetched.',
      forms.filter((f): f is AdminFormOption => f !== null),
    );
  }

  async listUlbs(formId: number, yearId: string, query: AdminFormUlbsQueryDto, user: AuthUser) {
    this.assertAdmin(user);
    const adapter = this.getAdapter(formId);
    const list = await adapter.listUlbs({ ...query, yearId }, user);
    return xviFcSuccess('ULB submissions fetched.', { ...list, formName: adapter.formName });
  }

  async getDetail(
    formId: number,
    yearId: string,
    ulbId: string,
    user: AuthUser,
  ): Promise<XviFcApiResponse<AdminFormDetail>> {
    this.assertAdmin(user);
    const adapter = this.getAdapter(formId);
    const [{ actions, labelOf }, record] = await Promise.all([
      this.config.getActions(formId, yearId, adapter.limits),
      adapter.findRecord(ulbId, yearId),
    ]);

    const status = record?.status ?? FORM_STATUS.NOT_STARTED;
    const applicable = record ? actions.filter((a) => a.fromStatuses.includes(status)) : [];
    const [reasons, history] = await Promise.all([
      Promise.all(
        applicable.map((a) =>
          record?.stateId ? adapter.getBlockReason(a.action, record) : Promise.resolve(ADMIN_NO_STATE_MESSAGE),
        ),
      ),
      record ? adapter.getHistory(record.recordId) : Promise.resolve([]),
    ]);

    return xviFcSuccess('Form actions fetched.', {
      formId,
      formName: adapter.formName,
      recordId: record ? String(record.recordId) : null,
      currentStatus: status,
      currentStatusLabel: labelOf(status),
      availableActions: applicable.filter((_, i) => !reasons[i]).map((a) => this.toView(a, labelOf)),
      blockedActions: applicable
        .map((a, i) => ({ action: a.action, label: a.label, reason: reasons[i] }))
        .filter((b): b is { action: AdminWorkflowAction['action']; label: string; reason: string } => !!b.reason),
      history,
    });
  }

  async perform(
    formId: number,
    yearId: string,
    ulbId: string,
    dto: AdminFormActionDto,
    user: AuthUser,
    req: Request,
  ): Promise<XviFcApiResponse<{ status: number; statusLabel: string }>> {
    this.assertAdmin(user);
    const adapter = this.getAdapter(formId);
    const { actions, formJsonId, labelOf } = await this.config.getActions(formId, yearId, adapter.limits);
    const action = actions.find((a) => a.action === dto.action);
    if (!action) throw new ConflictException('This action is not available for this form. Please reload the page.');

    const remark = this.checkText('remark', dto.remark, action.remark);
    const requestedBy = action.requestedBy ? this.checkText('requestedBy', dto.requestedBy, action.requestedBy) : null;

    const { ipAddress, userAgent } = extractIpAndUserAgent(req);
    const actor = { user, name: await resolveDeciderName(this.userModel, user._id), ipAddress, userAgent };

    const applied = await runInTransaction(this.connection, async (session) => {
      const record = await adapter.findRecord(ulbId, yearId, session);
      if (!record) throw new NotFoundException(`No ${adapter.formName} form found for this ULB and year.`);
      if (record.status !== dto.expectedStatus) throw new ConflictException(FORM_CHANGED_MESSAGE);
      if (!action.fromStatuses.includes(record.status)) {
        throw new ConflictException(`${action.label} is not allowed while the form is ${labelOf(record.status)}.`);
      }
      // Fails closed: with no State, neither the claim guard nor the claim-letter lock check could find the ULB.
      if (!record.stateId) throw new ConflictException(ADMIN_NO_STATE_MESSAGE);
      // Serialises with claim-letter lock inserts for this State + year, so a letter can't take the ULB mid-action.
      await this.claimGuard.touchClaimUndoGuard(record.stateId, record.yearId, session);
      const reason = await adapter.getBlockReason(action.action, record, session);
      if (reason) throw new ConflictException(reason);

      const input: AdminActionApplyInput = {
        action,
        formJsonId,
        fromStatus: record.status,
        remark,
        requestedBy,
        labelOf,
      };
      if (!(await adapter.applyAction(record, input, actor, session))) {
        throw new ConflictException(FORM_CHANGED_MESSAGE);
      }
      return { record, input };
    }).catch((err: unknown) => {
      // The ULB submitted (or another admin acted) on the same form at the same moment.
      if (isMongoWriteConflict(err)) throw new ConflictException(FORM_CHANGED_MESSAGE);
      throw err;
    });

    // After commit; the adapter's email path never throws, the catch is a last guard.
    void adapter.notifyUlb(applied.record, applied.input).catch(() => undefined);

    const toStatus = action.toStatus;
    return xviFcSuccess(`${action.label}: done.`, { status: toStatus, statusLabel: labelOf(toStatus) });
  }

  /**
   * A State-wide bulk: every form of the State the action could reach (the list's own ULB scope), split into eligible
   * ones (with the status to send back as `expectedStatus`) and excluded ones with the reason. Writes nothing.
   */
  async previewBulk(
    formId: number,
    yearId: string,
    query: AdminFormBulkPreviewQueryDto,
    user: AuthUser,
  ): Promise<XviFcApiResponse<AdminFormBulkPreview>> {
    this.assertAdmin(user);
    const adapter = this.getAdapter(formId);
    const { action, labelOf } = await this.getAction(adapter, yearId, query.action);

    const candidates = await adapter.findCandidates(yearId, query.stateId, action.fromStatuses);
    const blocked = await adapter.getBlockReasons(action.action, candidates);
    const eligible: AdminFormBulkPreview['eligible'] = [];
    const excluded: AdminFormBulkPreview['excluded'] = [];
    for (const candidate of candidates) {
      const { ulbName, censusCode } = candidate;
      const ulbId = String(candidate.ulbId);
      const reason = candidate.stateId ? blocked.get(ulbId) : ADMIN_NO_STATE_MESSAGE;
      if (reason) excluded.push({ ulbId, ulbName, censusCode, reason });
      else eligible.push({ ulbId, ulbName, censusCode, expectedStatus: candidate.status });
    }
    return xviFcSuccess('Bulk preview fetched.', { action: this.toBulkView(action, labelOf), eligible, excluded });
  }

  /**
   * Runs one action on many ULBs (a selection, or a State-wide preview's eligible list). Every ULB gets the single
   * action's checks; one that fails is skipped with its reason and the rest go ahead. Chunks of one State commit
   * separately, each with its claim guard, status-pinned writes and log rows in one transaction (ADR 0002).
   */
  async performBulk(
    formId: number,
    yearId: string,
    dto: AdminFormBulkActionDto,
    user: AuthUser,
    req: Request,
  ): Promise<XviFcApiResponse<AdminFormBulkResult>> {
    this.assertAdmin(user);
    const adapter = this.getAdapter(formId);
    const { action, formJsonId, labelOf } = await this.getAction(adapter, yearId, dto.action);
    const remark = this.checkText('remark', dto.remark, action.remark);
    const requestedBy = action.requestedBy ? this.checkText('requestedBy', dto.requestedBy, action.requestedBy) : null;

    const { ipAddress, userAgent } = extractIpAndUserAgent(req);
    const actor: AdminActionActor = {
      user,
      name: await resolveDeciderName(this.userModel, user._id),
      ipAddress,
      userAgent,
    };
    const input: AdminActionBulkApplyInput = {
      action,
      formJsonId,
      remark,
      requestedBy,
      labelOf,
      batchId: randomUUID(),
    };
    const expected = new Map(dto.items.map((item) => [item.ulbId, item.expectedStatus]));
    const ulbOids = dto.items.map((item) => new Types.ObjectId(item.ulbId));
    const failures = new Map<string, string>();

    // Grouped by State first: the claim guard is per State + year, so each chunk takes one guard.
    const initial = await adapter.findRecords(ulbOids, yearId);
    const byState = new Map<string, Types.ObjectId[]>();
    for (const ulbOid of ulbOids) {
      const record = initial.get(String(ulbOid));
      if (!record) {
        failures.set(String(ulbOid), `No ${adapter.formName} form found for this ULB and year.`);
        continue;
      }
      if (!record.stateId) {
        failures.set(String(ulbOid), ADMIN_NO_STATE_MESSAGE);
        continue;
      }
      const stateKey = String(record.stateId);
      let stateUlbs = byState.get(stateKey);
      if (!stateUlbs) byState.set(stateKey, (stateUlbs = []));
      stateUlbs.push(ulbOid);
    }

    const returned: AdminFormRecord[] = [];
    for (const [stateKey, stateUlbs] of byState) {
      for (let i = 0; i < stateUlbs.length; i += BULK_CHUNK_SIZE) {
        const chunk = stateUlbs.slice(i, i + BULK_CHUNK_SIZE);
        try {
          const applied = await runInTransaction(this.connection, (session) =>
            this.applyChunk(adapter, chunk, stateKey, yearId, expected, input, actor, failures, session),
          );
          returned.push(...applied);
        } catch (err) {
          // Only this chunk rolled back; chunks before it stay committed.
          const changed = isMongoWriteConflict(err) || err instanceof BulkChunkChangedError;
          if (!changed) this.logger.error(`Bulk ${action.action} chunk failed (batchId=${input.batchId})`, err);
          for (const ulbOid of chunk) {
            if (!failures.has(String(ulbOid)))
              failures.set(String(ulbOid), changed ? CHANGED_TOGETHER_MESSAGE : BULK_FAILED_MESSAGE);
          }
        }
      }
    }

    // After commit; the adapter's email path never throws, the catch is a last guard.
    void adapter.notifyUlbBulk(returned, input).catch(() => undefined);

    const returnedIds = new Set(returned.map((r) => String(r.ulbId)));
    // The chunks have committed: a failed name lookup must not lose the batchId and outcomes, so names go blank.
    const names = await this.ulbNames(ulbOids).catch((err: unknown) => {
      this.logger.warn(`Bulk ${action.action} name lookup failed (batchId=${input.batchId})`, err);
      return new Map<string, string>();
    });
    const results = dto.items.map((item) => {
      const success = returnedIds.has(item.ulbId);
      return {
        ulbId: item.ulbId,
        ulbName: names.get(item.ulbId) ?? '',
        success,
        ...(success ? {} : { error: failures.get(item.ulbId) ?? BULK_FAILED_MESSAGE }),
      };
    });
    const succeeded = returnedIds.size;
    this.logger.log(
      `Bulk ${action.action} form=${formId} batchId=${input.batchId} succeeded=${succeeded}/${dto.items.length} by user=${user._id}`,
    );
    return xviFcSuccess(`${action.label}: ${succeeded} done, ${dto.items.length - succeeded} skipped.`, {
      batchId: input.batchId,
      total: dto.items.length,
      succeeded,
      failed: dto.items.length - succeeded,
      results,
    });
  }

  /** One transaction: re-read, check, guard, then write the eligible forms. Skipped ULBs land in `failures`. */
  private async applyChunk(
    adapter: AdminFormActionAdapter,
    ulbIds: Types.ObjectId[],
    stateKey: string,
    yearId: string,
    expected: ReadonlyMap<string, number>,
    input: AdminActionBulkApplyInput,
    actor: AdminActionActor,
    failures: Map<string, string>,
    session: ClientSession,
  ): Promise<AdminFormRecord[]> {
    const { action, labelOf } = input;
    const records = await adapter.findRecords(ulbIds, yearId, session);
    const candidates: AdminFormRecord[] = [];
    for (const ulbId of ulbIds) {
      const key = String(ulbId);
      const record = records.get(key);
      let reason: string | null = null;
      if (!record || record.status !== expected.get(key) || String(record.stateId) !== stateKey) {
        reason = FORM_CHANGED_MESSAGE;
      } else if (!action.fromStatuses.includes(record.status)) {
        reason = `${action.label} is not allowed while the form is ${labelOf(record.status)}.`;
      }
      if (reason) failures.set(key, reason);
      else if (record) candidates.push(record);
    }
    if (!candidates.length) return [];

    // Serialises with claim-letter lock inserts for this State + year, so a letter can't take a ULB mid-action.
    // The guard reports a write conflict as a ConflictException: here that means the State changed together.
    await this.claimGuard
      .touchClaimUndoGuard(new Types.ObjectId(stateKey), candidates[0].yearId, session)
      .catch((err: unknown) => {
        throw err instanceof ConflictException ? new BulkChunkChangedError() : err;
      });
    const blocked = await adapter.getBlockReasons(action.action, candidates, session);
    const eligible = candidates.filter((record) => {
      const reason = blocked.get(String(record.ulbId));
      if (reason) failures.set(String(record.ulbId), reason);
      return !reason;
    });
    if (eligible.length && !(await adapter.applyActionBulk(eligible, input, actor, session))) {
      throw new BulkChunkChangedError();
    }
    return eligible;
  }

  private async getAction(
    adapter: AdminFormActionAdapter,
    yearId: string,
    type: AdminWorkflowAction['action'],
  ): Promise<{ action: AdminWorkflowAction; formJsonId: string | null; labelOf: StatusLabelResolver }> {
    const { actions, formJsonId, labelOf } = await this.config.getActions(adapter.formId, yearId, adapter.limits);
    const action = actions.find((a) => a.action === type);
    if (!action) throw new ConflictException('This action is not available for this form. Please reload the page.');
    return { action, formJsonId, labelOf };
  }

  private async ulbNames(ulbIds: Types.ObjectId[]): Promise<Map<string, string>> {
    const ulbs = await this.ulbModel
      .find({ _id: { $in: ulbIds } }, { name: 1 })
      .lean<{ _id: Types.ObjectId; name?: string }[]>()
      .exec();
    return new Map(ulbs.map((u) => [String(u._id), u.name ?? '']));
  }

  private toBulkView(action: AdminWorkflowAction, labelOf: StatusLabelResolver): AdminFormBulkActionView {
    return { ...this.toView(action, labelOf), fromStatuses: action.fromStatuses };
  }

  private toView(action: AdminWorkflowAction, labelOf: StatusLabelResolver): AdminFormActionView {
    return {
      action: action.action,
      label: action.label,
      toStatus: action.toStatus,
      toStatusLabel: labelOf(action.toStatus),
      confirmText: action.confirmText,
      remark: action.remark,
      requestedBy: action.requestedBy,
    };
  }

  private checkText(field: 'remark' | 'requestedBy', value: string | undefined, rule: AdminActionTextRule): string {
    const text = (value ?? '').trim();
    if (text.length < rule.minLength || text.length > rule.maxLength) {
      throwXviFcValidationError({
        [field]: [
          {
            message: `${rule.label} must be ${rule.minLength}-${rule.maxLength} characters.`,
            code: 'length',
          },
        ],
      });
    }
    return text;
  }

  private getAdapter(formId: number): AdminFormActionAdapter {
    const adapter = this.adapters.get(formId);
    if (!adapter) throw new NotFoundException(`Form ${formId} has no admin actions.`);
    return adapter;
  }

  private assertAdmin(user: AuthUser): void {
    if (user.scope !== Scope.ADMIN) throw new ForbiddenException('Only the Portal Admin can use form actions.');
  }
}
