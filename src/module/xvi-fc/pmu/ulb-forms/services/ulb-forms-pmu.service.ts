import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Inject,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { randomUUID } from 'crypto';
import { Model, Types } from 'mongoose';
import { FORM_STATUS } from 'src/common/constants/form-status.constants';
import { FormJsonService } from 'src/master/form-json/form-json.service';
import type { AuthUser } from 'src/module/auth/auth-user.interface';
import { Permission, Scope } from 'src/module/auth/enum/roles-xvi-fc.enum';
import { getEffectivePermissions } from 'src/module/auth/permissions.map';
import { FormReturnedNotificationService } from 'src/module/xvi-fc/common/reminders/form-returned-notification.service';
import { xviFcSuccess } from 'src/module/xvi-fc/common/response/xvi-fc-response.util';
import { getNationalUlbStatusLabel } from 'src/module/xvi-fc/common/ulb-form-workflow/ulb-form-workflow.constants';
import { UlbFormWorkflowService } from 'src/module/xvi-fc/common/ulb-form-workflow/ulb-form-workflow.service';
import {
  ULB_FORM_WORKFLOW_ADAPTERS,
  type UlbFormActor,
  type UlbFormRecord,
  type UlbFormRunInput,
  type UlbFormWorkflowAction,
  type UlbFormWorkflowAdapter,
} from 'src/module/xvi-fc/common/ulb-form-workflow/ulb-form-workflow.types';
import { resolveDeciderName } from 'src/module/xvi-fc/common/utils/xvi-fc-decision.util';
import {
  assertPmuOrMohuaViewerAccess,
  assertPmuReviewerAccess,
} from 'src/module/xvi-fc/common/utils/xvi-fc-reviewer-access.util';
import { Ulb, type UlbDocument } from 'src/schemas/ulb.schema';
import { User, type UserDocument } from 'src/schemas/user/user.schema';
import type {
  UlbFormPmuActionDto,
  UlbFormPmuDecideDto,
  UlbFormPmuReturnDto,
  UlbFormsPmuBulkApproveDto,
  UlbFormsPmuWorklistQueryDto,
} from '../dto/ulb-forms-pmu.dto';
import { PMU_REVIEW_OFF_MESSAGE, PMU_SELECT_ALL_CAP } from '../ulb-forms-pmu.constants';
import { UlbFormsPmuWorklistService } from './ulb-forms-pmu-worklist.service';

const PMU_ACTIONS = { approve: 'pmuApprove', return: 'pmuReturn', undo: 'pmuUndo' } as const;
const VIEW_ONLY_MESSAGE = 'You can view this form but not decide it.';

/** Only PMU users decide ULB forms; a Portal Admin can view but not act as PMU here. */
function assertPmuActor(user: AuthUser): void {
  if (user.scope !== Scope.PMU) throw new ForbiddenException('Only PMU users may approve or return ULB forms.');
}

type DecisionLike = { status?: string; note?: string | null; decidedAt?: Date; decidedBy?: { name?: string | null } };

/** PMU review of ULB forms (approve 8 -> 15, return 8 -> 14, undo). Writes go through UlbFormWorkflowService. */
@Injectable()
export class UlbFormsPmuService {
  private readonly adapters: Map<number, UlbFormWorkflowAdapter>;

  constructor(
    @Inject(ULB_FORM_WORKFLOW_ADAPTERS) adapters: UlbFormWorkflowAdapter[],
    private readonly workflow: UlbFormWorkflowService,
    private readonly worklist: UlbFormsPmuWorklistService,
    private readonly formJson: FormJsonService,
    private readonly notifications: FormReturnedNotificationService,
    @InjectModel(User.name) private readonly userModel: Model<UserDocument>,
    @InjectModel(Ulb.name) private readonly ulbModel: Model<UlbDocument>,
  ) {
    this.adapters = new Map(adapters.map((a) => [a.formId, a]));
  }

  /** The forms in PMU review for a year: registered here and switched on by their gate (D16). */
  async getForms(yearId: string, user: AuthUser) {
    assertPmuOrMohuaViewerAccess(user);
    const on = await this.reviewOnFormIds(yearId);
    const forms = [...this.adapters.values()]
      .filter((a) => on.has(a.formId))
      .map((a) => ({ formId: a.formId, label: a.label }));
    return xviFcSuccess('PMU ULB forms fetched.', forms);
  }

  async getWorklist(yearId: string, dto: UlbFormsPmuWorklistQueryDto, user: AuthUser) {
    assertPmuReviewerAccess(user);
    const list = await this.worklist.list(this.adapterOf(dto.formId), yearId, dto);
    return xviFcSuccess('PMU ULB worklist fetched.', { ...list, canApprove: this.canAct(user) });
  }

  /** Everything the review page needs about one ULB's forms; content comes from each form's own GET. */
  async getUlbReview(ulbId: string, yearId: string, user: AuthUser) {
    assertPmuOrMohuaViewerAccess(user);
    const ulbOid = new Types.ObjectId(ulbId);
    const yearOid = new Types.ObjectId(yearId);
    const [ulb, on] = await Promise.all([
      this.ulbModel.findById(ulbOid, { name: 1, code: 1, censusCode: 1, sbCode: 1, state: 1 }).lean().exec(),
      this.reviewOnFormIds(yearId),
    ]);
    if (!ulb) throw new NotFoundException('ULB not found.');
    const canAct = this.canAct(user);

    const forms = await Promise.all(
      [...this.adapters.values()].map(async (adapter) => {
        const reviewOn = on.has(adapter.formId);
        const record = await this.workflow.load(adapter, { ulb: ulbOid, ...adapter.yearFilter(yearOid) });
        if (!record) return { formId: adapter.formId, label: adapter.label, reviewOn, id: null, status: null };

        const offReason = !canAct ? VIEW_ONLY_MESSAGE : !reviewOn ? PMU_REVIEW_OFF_MESSAGE : null;
        const reasons = await this.actionReasons(adapter, record, offReason);
        return {
          formId: adapter.formId,
          label: adapter.label,
          reviewOn,
          id: String(record._id),
          status: record.status,
          statusLabel: getNationalUlbStatusLabel(record.status),
          stateDecision: this.decisionView(record.raw['stateDecision'] as DecisionLike | null),
          pmuDecision: record.pmuDecision
            ? { ...this.decisionView(record.pmuDecision), docIds: record.pmuDecision.docIds ?? [] }
            : null,
          // A settings read failure shows none here; the return itself is then refused.
          pickableDocIds:
            record.status === FORM_STATUS.APPROVED_BY_STATE
              ? ((await adapter.pickableDocIds(record).catch(() => null)) ?? [])
              : [],
          permissions: {
            canApprove: reasons.approve === null,
            canReturn: reasons.return === null,
            canUndo: reasons.undo === null,
          },
          blockedReasons: reasons,
        };
      }),
    );
    return xviFcSuccess('PMU ULB review fetched.', {
      ulbId,
      ulbName: ulb.name,
      ulbCode: ulb.code ?? null,
      censusCode: ulb.censusCode ?? null,
      sbCode: ulb.sbCode ?? null,
      stateId: String(ulb.state),
      forms,
    });
  }

  async approve(formId: number, id: string, dto: UlbFormPmuDecideDto, user: AuthUser, ip: string, ua: string) {
    const { adapter, result } = await this.act(
      formId,
      id,
      'pmuApprove',
      { expectedStatus: dto.expectedStatus, expectedStateDecidedAt: dto.expectedStateDecidedAt },
      user,
      ip,
      ua,
    );
    return xviFcSuccess(`${adapter.label} approved.`, this.statusView(result.toStatus));
  }

  async returnForm(formId: number, id: string, dto: UlbFormPmuReturnDto, user: AuthUser, ip: string, ua: string) {
    const note = dto.remark.trim();
    const { adapter, result } = await this.act(
      formId,
      id,
      'pmuReturn',
      {
        expectedStatus: dto.expectedStatus,
        expectedStateDecidedAt: dto.expectedStateDecidedAt,
        note,
        docIds: dto.docIds,
      },
      user,
      ip,
      ua,
    );
    void this.notifications.notifyReturnedByMohua({ ulbId: result.record.ulb, formName: adapter.label, note });
    return xviFcSuccess(`${adapter.label} returned to the ULB.`, this.statusView(result.toStatus));
  }

  async undo(formId: number, id: string, dto: UlbFormPmuActionDto, user: AuthUser, ip: string, ua: string) {
    const { adapter, result } = await this.act(
      formId,
      id,
      'pmuUndo',
      { expectedStatus: dto.expectedStatus },
      user,
      ip,
      ua,
    );
    return xviFcSuccess(`${adapter.label} decision undone.`, this.statusView(result.toStatus));
  }

  async bulkApprove(dto: UlbFormsPmuBulkApproveDto, user: AuthUser, ip: string, ua: string) {
    assertPmuActor(user);
    const adapter = this.adapterOf(dto.formId);
    if (!dto.ids === !dto.selectAllMatching) {
      throw new BadRequestException('Send either ids or selectAllMatching, not both.');
    }
    if (dto.excludeIds?.length && !dto.selectAllMatching) {
      throw new BadRequestException('excludeIds only works with selectAllMatching.');
    }
    if (!(await this.reviewOnFormIds(dto.yearId)).has(adapter.formId))
      throw new ConflictException(PMU_REVIEW_OFF_MESSAGE);

    const yearOid = new Types.ObjectId(dto.yearId);
    const offYears = await this.offRecordYears(adapter, yearOid);
    // In `$and` so PFMS's own year `$or` survives the merge.
    const extra = {
      $and: [
        // Only forms the State approved before the list loaded: a later approval may carry files PMU never saw. Every
        // approval writes a date, so a form at 8 without one (moved there by a data fix) is older than the list.
        {
          $or: [
            { 'stateDecision.decidedAt': { $lte: new Date(dto.listedAt) } },
            { 'stateDecision.decidedAt': { $not: { $type: 'date' } } },
          ],
        },
        // A single approve checks the record's own year, so bulk skips records whose year has review off.
        ...(offYears.length ? [{ [adapter.yearField]: { $nin: offYears } }] : []),
      ],
    };
    let ids: Types.ObjectId[];
    let remaining = 0;
    if (dto.ids) {
      ids = [...new Set(dto.ids)].map((id) => new Types.ObjectId(id));
    } else {
      const found = await this.worklist.pendingIds(
        adapter,
        dto.yearId,
        dto.selectAllMatching ?? {},
        dto.excludeIds ?? [],
        PMU_SELECT_ALL_CAP,
        extra,
      );
      ids = found.ids;
      remaining = found.total - ids.length;
    }

    const batchId = randomUUID();
    const result = await this.workflow.runBulkPmuApprove(adapter, ids, await this.actor(user, ip, ua), batchId, {
      ...adapter.yearFilter(yearOid),
      ...extra,
    });
    return xviFcSuccess(`${result.approved} form(s) approved.`, { ...result, remaining, batchId });
  }

  private async act(
    formId: number,
    id: string,
    action: UlbFormWorkflowAction,
    input: UlbFormRunInput,
    user: AuthUser,
    ip: string,
    ua: string,
  ) {
    assertPmuActor(user);
    const adapter = this.adapterOf(formId);
    const oid = new Types.ObjectId(id);
    const record = await this.workflow.load(adapter, { _id: oid });
    if (!record) throw new NotFoundException(`${adapter.label} form not found.`);
    if (!(await this.reviewOnFormIds(String(record.yearId))).has(formId)) {
      throw new ConflictException(PMU_REVIEW_OFF_MESSAGE);
    }
    const result = await this.workflow.run(adapter, oid, action, input, await this.actor(user, ip, ua));
    return { adapter, result };
  }

  /** Null means allowed. `offReason` (view-only user, or review switched off) refuses every action. */
  private async actionReasons(
    adapter: UlbFormWorkflowAdapter,
    record: UlbFormRecord,
    offReason: string | null,
  ): Promise<Record<keyof typeof PMU_ACTIONS, string | null>> {
    if (offReason) return { approve: offReason, return: offReason, undo: offReason };
    const [approve, ret, undo] = await Promise.all(
      Object.values(PMU_ACTIONS).map((action) => this.workflow.refusal(adapter, record, action)),
    );
    return { approve, return: ret, undo };
  }

  /** Other years whose records this year's list shows (once-ever PFMS) and whose PMU review is off. */
  private async offRecordYears(adapter: UlbFormWorkflowAdapter, yearOid: Types.ObjectId): Promise<Types.ObjectId[]> {
    const years = (await adapter.model
      .distinct(adapter.yearField, { ...adapter.baseFilter, ...adapter.yearFilter(yearOid) })
      .exec()) as Types.ObjectId[];
    const others = years.filter((y) => y && !y.equals(yearOid));
    const on = await Promise.all(others.map(async (y) => (await this.reviewOnFormIds(String(y))).has(adapter.formId)));
    return others.filter((_, i) => !on[i]);
  }

  private async reviewOnFormIds(yearId: string): Promise<Set<number>> {
    const sources = await this.formJson.findEnabledClaimEligibilitySources(yearId);
    return new Set(
      sources
        .filter((s) => s.formId !== undefined && this.adapters.has(s.formId))
        .filter((s) => s.claimEligibility?.acceptedFormStatuses?.includes(FORM_STATUS.UNDER_REVIEW_BY_SO))
        .map((s) => s.formId as number),
    );
  }

  /** PMU reviewer or admin with the approve permission; viewers, MoHUA and DoE only read. */
  /** A PMU reviewer or admin subrole (approve permission). Portal Admins and viewers only read. */
  private canAct(user: AuthUser): boolean {
    return user.scope === Scope.PMU && getEffectivePermissions(user).includes(Permission.APPROVE_STATE_SUBMISSIONS_PMU);
  }

  private adapterOf(formId: number): UlbFormWorkflowAdapter {
    const adapter = this.adapters.get(formId);
    if (!adapter) throw new BadRequestException(`Form ${formId} is not in PMU review.`);
    return adapter;
  }

  private async actor(user: AuthUser, ip: string, ua: string): Promise<UlbFormActor> {
    return {
      user,
      name: await resolveDeciderName(this.userModel, user._id),
      ipAddress: ip ?? null,
      userAgent: ua ?? null,
    };
  }

  private decisionView(decision: DecisionLike | null | undefined) {
    return decision
      ? {
          status: decision.status,
          note: decision.note ?? null,
          decidedAt: decision.decidedAt ?? null,
          decidedBy: { name: decision.decidedBy?.name ?? null },
        }
      : null;
  }

  private statusView(status: number) {
    return { currentFormStatus: status, currentFormStatusLabel: getNationalUlbStatusLabel(status) };
  }
}
