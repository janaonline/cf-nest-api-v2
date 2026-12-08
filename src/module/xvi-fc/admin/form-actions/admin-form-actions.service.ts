import { ConflictException, ForbiddenException, Inject, Injectable, NotFoundException } from '@nestjs/common';
import { InjectConnection, InjectModel } from '@nestjs/mongoose';
import type { Request } from 'express';
import { Connection, Model } from 'mongoose';
import { FORM_STATUS } from 'src/common/constants/form-status.constants';
import type { AuthUser } from 'src/module/auth/auth-user.interface';
import { Scope } from 'src/module/auth/enum/roles-xvi-fc.enum';
import { AdminWorkflowConfigService } from 'src/module/xvi-fc/common/admin-workflow/admin-workflow-config.service';
import {
  ADMIN_FORM_ACTION_ADAPTERS,
  type AdminActionApplyInput,
  type AdminActionTextRule,
  type AdminFormActionAdapter,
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
import { User, type UserDocument } from 'src/schemas/user/user.schema';
import type { AdminFormActionDto, AdminFormUlbsQueryDto } from './dto/admin-form-actions.dto';
import type { AdminFormDetail, AdminFormOption, AdminFormActionView } from './admin-form-actions.types';

const FORM_CHANGED_MESSAGE = 'This form changed since you opened it. Please reload the page.';
const NO_STATE_MESSAGE = "This form has no State recorded, so it can't be changed. Please contact the tech team.";

/**
 * Portal Admin actions on ULB forms, driven by `formjsons.adminWorkflow` and bounded by each form's adapter.
 * A form without an adapter, or without valid config, offers nothing.
 */
@Injectable()
export class AdminFormActionsService {
  private readonly adapters: ReadonlyMap<number, AdminFormActionAdapter>;

  constructor(
    @Inject(ADMIN_FORM_ACTION_ADAPTERS) adapters: AdminFormActionAdapter[],
    private readonly config: AdminWorkflowConfigService,
    private readonly claimGuard: PmuUndoEligibilityService,
    @InjectModel(User.name) private readonly userModel: Model<UserDocument>,
    @InjectConnection() private readonly connection: Connection,
  ) {
    this.adapters = new Map(adapters.map((a) => [a.formId, a]));
  }

  async listForms(yearId: string, user: AuthUser): Promise<XviFcApiResponse<AdminFormOption[]>> {
    this.assertAdmin(user);
    const forms = await Promise.all(
      [...this.adapters.values()].map(async (adapter) => {
        const { actions } = await this.config.getActions(adapter.formId, yearId, adapter.limits);
        return actions.length ? { formId: adapter.formId, formName: adapter.formName } : null;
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
          record?.stateId ? adapter.getBlockReason(a.action, record) : Promise.resolve(NO_STATE_MESSAGE),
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
      if (!record.stateId) throw new ConflictException(NO_STATE_MESSAGE);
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
