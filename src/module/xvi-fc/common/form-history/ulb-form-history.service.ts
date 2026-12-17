import { BadRequestException, Inject, Injectable, NotFoundException } from '@nestjs/common';
import { Types } from 'mongoose';
import { FORM_STATUS } from 'src/common/constants/form-status.constants';
import type { AuthUser } from 'src/module/auth/auth-user.interface';
import { xviFcSuccess } from '../response/xvi-fc-response.util';
import type { XviFcApiResponse } from '../response/xvi-fc-api-response';
import { logStageFor, seesPmu, ulbFormStatusLabelFor } from '../ulb-form-workflow/ulb-form-workflow.constants';
import { UlbFormWorkflowService } from '../ulb-form-workflow/ulb-form-workflow.service';
import {
  ULB_FORM_WORKFLOW_ADAPTERS,
  type UlbFormHistoryLog,
  type UlbFormWorkflowAdapter,
} from '../ulb-form-workflow/ulb-form-workflow.types';
import { assertCanViewUlbForm } from '../utils/xvi-fc-ulb-form-access.util';
import type { StateFormHistoryActorRole } from './state-form-history.constants';
import type { StateFormHistoryData, StateFormHistoryEntry } from './state-form-history.service';
import {
  historyPageSize,
  historyStepLabel,
  isReturnedStatus,
  olderThanCursor,
  toHistoryPage,
} from './state-form-history.util';

const ACTOR_ROLES: Readonly<Record<string, StateFormHistoryActorRole>> = {
  ULB: 'ULB',
  STATE: 'State',
  PMU: 'PMU',
  MOHUA: 'MoHUA',
  ADMIN: 'Admin',
};

/** On a ULB form only the claim letter's Section Officer moves it to 5 or 16; MoHUA's own decision is 6 or 7. */
const SO_STATUSES: ReadonlySet<number> = new Set([FORM_STATUS.UNDER_REVIEW_BY_MOHUA, FORM_STATUS.RETURNED_BY_SO]);

/** Who took the step, as `user` may see it: ULB and State users read PMU and the SO as MoHUA. */
function actorFor(user: AuthUser, row: UlbFormHistoryLog): StateFormHistoryActorRole {
  if (row.actorStage === 'MOHUA' && SO_STATUSES.has(row.toStatus) && seesPmu(user)) return 'SO';
  return ACTOR_ROLES[logStageFor(user, row.actorStage)] ?? 'ULB';
}

/**
 * Status history of one ULB form (AFS, PFS, PFMS, DUR) for any role allowed to view it, in the State forms' page
 * shape. ULB and State users read PMU's and the SO's steps as MoHUA. Never returns who/where or the documents.
 */
@Injectable()
export class UlbFormHistoryService {
  private readonly adapters: Map<number, UlbFormWorkflowAdapter>;

  constructor(
    @Inject(ULB_FORM_WORKFLOW_ADAPTERS) adapters: UlbFormWorkflowAdapter[],
    private readonly workflow: UlbFormWorkflowService,
  ) {
    this.adapters = new Map(adapters.map((a) => [a.formId, a]));
  }

  async getHistory(
    formId: number,
    id: string,
    user: AuthUser,
    paging: { limit?: number; cursor?: string } = {},
  ): Promise<XviFcApiResponse<StateFormHistoryData>> {
    const adapter = this.adapters.get(formId);
    if (!adapter) throw new BadRequestException(`Form ${formId} has no status history.`);

    const record = await this.workflow.load(adapter, { _id: new Types.ObjectId(id) });
    if (!record) throw new NotFoundException('Form not found.');
    assertCanViewUlbForm(user, record);

    const pageSize = historyPageSize(paging.limit);
    const olderThan = paging.cursor ? olderThanCursor(paging.cursor, 'createdAt') : undefined;
    const fetched = await adapter.historyLogs(record, { limit: pageSize + 1, olderThan, skipUndoMarkers: true });
    const { rows, hasMore, nextCursor } = toHistoryPage(fetched, pageSize, (row) => row.createdAt);

    const readerSeesPmu = seesPmu(user);
    const entries = rows.map<StateFormHistoryEntry>((row, i) => {
      // The extra row fetched for paging gives the last entry's previous status.
      const previous = fetched[i + 1];
      const undo = row.action === 'UNDO';
      const entry: StateFormHistoryEntry = {
        id: row._id.toString(),
        fromStatusLabel: previous ? ulbFormStatusLabelFor(user, previous.toStatus) : null,
        toStatus: row.toStatus,
        // An undo names the queue the form went back to, in the reader's table wording.
        toStatusLabel: undo ? ulbFormStatusLabelFor(user, row.toStatus) : historyStepLabel(row.toStatus, readerSeesPmu),
        actorRole: actorFor(user, row),
        changedAt: row.createdAt.toISOString(),
        ...(undo && { undo: true as const }),
      };
      const remarks = row.note?.trim();
      if (remarks && isReturnedStatus(row.toStatus)) entry.remarks = remarks;
      return entry;
    });

    return xviFcSuccess('Form history fetched.', { entries, hasMore, nextCursor });
  }
}
