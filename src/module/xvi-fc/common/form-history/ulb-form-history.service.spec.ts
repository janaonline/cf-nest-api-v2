import { BadRequestException, ForbiddenException, NotFoundException } from '@nestjs/common';
import { Types } from 'mongoose';
import { FORM_STATUS } from 'src/common/constants/form-status.constants';
import type { AuthUser } from 'src/module/auth/auth-user.interface';
import { AccessLevel, Scope, UserRole } from 'src/module/auth/enum/roles-xvi-fc.enum';
import type { UlbFormHistoryLog } from '../ulb-form-workflow/ulb-form-workflow.types';
import { encodeHistoryCursor } from './state-form-history.util';
import { UlbFormHistoryService } from './ulb-form-history.service';

const ulb = new Types.ObjectId();
const state = new Types.ObjectId();
const formId = 30;
const id = new Types.ObjectId().toString();

const user = (role: string, scope: Scope, extra: Partial<AuthUser> = {}): AuthUser => ({
  _id: 'u1',
  role,
  scope,
  accessLevel: AccessLevel.VIEWER,
  xviFcSubrole: 'viewer',
  ...extra,
});
const pmu = user(UserRole.PMU, Scope.PMU);
const stateUser = user(UserRole.STATE, Scope.STATE, { state, xviFcSubrole: 'reviewer' });

const ACTIONS: Readonly<Record<string, string>> = { ULB: 'SUBMITTED', STATE: 'APPROVED', PMU: 'RETURNED' };
const log = (
  toStatus: number,
  actorStage: string,
  iso: string,
  note?: string,
  action = ACTIONS[actorStage] ?? 'APPROVED',
): UlbFormHistoryLog => ({
  _id: new Types.ObjectId(),
  toStatus,
  actorStage,
  action,
  note: note ?? null,
  createdAt: new Date(iso),
});

// Newest first: ULB submitted, State approved, PMU returned.
const LOGS = [
  log(FORM_STATUS.RETURNED_BY_PMU, 'PMU', '2026-12-03T00:00:00Z', '  Balance sheet is unsigned.  '),
  log(FORM_STATUS.APPROVED_BY_STATE, 'STATE', '2026-12-02T00:00:00Z', 'Looks fine'),
  log(FORM_STATUS.UNDER_REVIEW_BY_STATE, 'ULB', '2026-12-01T00:00:00Z'),
];

// Newest first: the SO returned it after PMU approved; earlier the State undid an approval.
const SO_LOGS = [
  log(FORM_STATUS.RETURNED_BY_SO, 'MOHUA', '2026-12-09T00:00:00Z', 'Seal missing', 'RETURNED'),
  log(FORM_STATUS.UNDER_REVIEW_BY_SO, 'PMU', '2026-12-08T00:00:00Z', undefined, 'APPROVED'),
  log(FORM_STATUS.APPROVED_BY_STATE, 'STATE', '2026-12-07T00:00:00Z'),
  log(FORM_STATUS.UNDER_REVIEW_BY_STATE, 'STATE', '2026-12-06T00:00:00Z', undefined, 'UNDO'),
  log(FORM_STATUS.APPROVED_BY_STATE, 'STATE', '2026-12-05T00:00:00Z'),
];

describe('UlbFormHistoryService', () => {
  const build = (logs: UlbFormHistoryLog[] = LOGS, record: unknown = { _id: id, ulb, state }) => {
    const adapter = { formId, historyLogs: jest.fn().mockResolvedValue(logs) };
    const workflow = { load: jest.fn().mockResolvedValue(record) };
    const service = new UlbFormHistoryService([adapter as never], workflow as never);
    return { service, adapter, workflow };
  };

  it('refuses a form with no history and a form that does not exist', async () => {
    await expect(build().service.getHistory(99, id, pmu)).rejects.toThrow(BadRequestException);
    await expect(build(LOGS, null).service.getHistory(formId, id, pmu)).rejects.toThrow(NotFoundException);
  });

  it("checks the viewer's access to the form's ULB and State", async () => {
    const outsider = user(UserRole.STATE, Scope.STATE, { state: new Types.ObjectId() });
    await expect(build().service.getHistory(formId, id, outsider)).rejects.toThrow(ForbiddenException);
  });

  it('shows PMU its own stages, newest first, with from-labels and the return reason only on returns', async () => {
    const res = await build().service.getHistory(formId, id, pmu);
    expect(res.data!.entries).toEqual([
      {
        id: LOGS[0]._id.toString(),
        fromStatusLabel: 'Pending PMU Review',
        toStatus: FORM_STATUS.RETURNED_BY_PMU,
        toStatusLabel: 'Returned for Correction',
        actorRole: 'PMU',
        changedAt: '2026-12-03T00:00:00.000Z',
        remarks: 'Balance sheet is unsigned.',
      },
      expect.objectContaining({ toStatusLabel: 'Approved by State', actorRole: 'State' }),
      expect.objectContaining({ fromStatusLabel: null, toStatusLabel: 'Under Review by State', actorRole: 'ULB' }),
    ]);
    expect(res.data!.entries[1]).not.toHaveProperty('remarks');
  });

  it('shows ULB and State users PMU steps as MoHUA', async () => {
    const res = await build().service.getHistory(formId, id, stateUser);
    expect(res.data!.entries[0]).toMatchObject({ toStatusLabel: 'Returned for Correction', actorRole: 'MoHUA' });
    expect(JSON.stringify(res.data)).not.toMatch(/PMU/);
  });

  it("names the claim letter's Section Officer to PMU, and lists an undo as one entry in table wording", async () => {
    const res = await build(SO_LOGS).service.getHistory(formId, id, pmu);
    const [returned, approved, stateApproved, undone] = res.data!.entries;
    expect(returned).toMatchObject({
      toStatusLabel: 'Returned for Correction',
      actorRole: 'SO',
      remarks: 'Seal missing',
    });
    expect(approved).toMatchObject({ toStatusLabel: 'Approved by PMU', actorRole: 'PMU' });
    expect(stateApproved).toMatchObject({ toStatusLabel: 'Approved by State', actorRole: 'State' });
    expect(undone).toMatchObject({ toStatusLabel: 'Under Review by State', actorRole: 'State', undo: true });
    expect(returned.undo).toBeUndefined();
  });

  it('shows State users the SO as MoHUA and PMU approval as MoHUA review', async () => {
    const res = await build(SO_LOGS).service.getHistory(formId, id, stateUser);
    const [returned, approved] = res.data!.entries;
    expect(returned).toMatchObject({ toStatusLabel: 'Returned for Correction', actorRole: 'MoHUA' });
    expect(approved).toMatchObject({ toStatusLabel: 'Under Review by MoHUA', actorRole: 'MoHUA' });
    expect(JSON.stringify(res.data)).not.toMatch(/PMU|"SO"/);
  });

  it("names a PMU undo by the queue it went back to, in the reader's wording", async () => {
    const logs = [log(FORM_STATUS.APPROVED_BY_STATE, 'PMU', '2026-12-04T00:00:00Z', undefined, 'UNDO'), ...LOGS];
    const forPmu = await build(logs).service.getHistory(formId, id, pmu);
    expect(forPmu.data!.entries[0]).toMatchObject({
      toStatusLabel: 'Pending PMU Review',
      actorRole: 'PMU',
      undo: true,
    });
    const forState = await build(logs).service.getHistory(formId, id, stateUser);
    expect(forState.data!.entries[0]).toMatchObject({
      toStatusLabel: 'Approved by State',
      actorRole: 'MoHUA',
      undo: true,
    });
  });

  it("keeps MoHUA's own decision (7) as MoHUA for PMU", async () => {
    const logs = [log(FORM_STATUS.SUBMISSION_ACKNOWLEDGED_BY_MOHUA, 'MOHUA', '2026-12-04T00:00:00Z'), ...LOGS];
    const res = await build(logs).service.getHistory(formId, id, pmu);
    expect(res.data!.entries[0]).toMatchObject({ actorRole: 'MoHUA' });
  });

  it('fetches one extra row to page, and takes the last entry’s from-label from it', async () => {
    const { service, adapter } = build();
    const res = await service.getHistory(formId, id, pmu, { limit: 2 });

    expect(adapter.historyLogs).toHaveBeenCalledWith(expect.anything(), {
      limit: 3,
      olderThan: undefined,
      skipUndoMarkers: true,
    });
    expect(res.data!.entries).toHaveLength(2);
    expect(res.data!.entries[1].fromStatusLabel).toBe('Under Review by State');
    expect(res.data).toMatchObject({ hasMore: true, nextCursor: encodeHistoryCursor(LOGS[1].createdAt, LOGS[1]._id) });
  });

  it('passes the cursor on as an "older than" filter on createdAt and rejects a malformed one', async () => {
    const { service, adapter } = build([]);
    const at = new Date('2026-12-02T00:00:00.000Z');
    const rowId = new Types.ObjectId();
    await service.getHistory(formId, id, pmu, { cursor: encodeHistoryCursor(at, rowId) });
    expect(adapter.historyLogs).toHaveBeenCalledWith(expect.anything(), {
      limit: 21,
      olderThan: { $or: [{ createdAt: { $lt: at } }, { createdAt: at, _id: { $lt: rowId } }] },
      skipUndoMarkers: true,
    });

    await expect(service.getHistory(formId, id, pmu, { cursor: 'garbage' })).rejects.toThrow(BadRequestException);
  });
});
