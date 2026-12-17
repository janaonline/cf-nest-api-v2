import { Types } from 'mongoose';
import { FORM_STATUS, getFormStatusLabel } from 'src/common/constants/form-status.constants';
import type { AuthUser } from 'src/module/auth/auth-user.interface';
import { Scope } from 'src/module/auth/enum/roles-xvi-fc.enum';
import type {
  AdminActionApplyInput,
  AdminFormRecord,
  AdminWorkflowAction,
} from 'src/module/xvi-fc/common/admin-workflow/admin-workflow.types';
import { UlbClaimLockService } from 'src/module/xvi-fc/common/services/ulb-claim-lock.service';
import { SlbAdminActionAdapter } from './slb-admin-action.adapter';

function chain<T>(value: T) {
  const c: Record<string, jest.Mock> = {};
  for (const m of ['session', 'lean', 'sort', 'limit', 'select']) c[m] = jest.fn(() => c);
  c['exec'] = jest.fn().mockResolvedValue(value);
  return c;
}

const oid = () => new Types.ObjectId();
const admin = { _id: oid().toString(), role: 'ADMIN', scope: Scope.ADMIN } as unknown as AuthUser;
const session = {} as never;

const returnAction: AdminWorkflowAction = {
  action: 'RETURN_TO_ULB',
  label: 'Return to ULB',
  fromStatuses: [FORM_STATUS.APPROVED_BY_STATE],
  toStatus: FORM_STATUS.RETURNED_BY_STATE,
  confirmText: null,
  remark: { label: 'Remark', minLength: 10, maxLength: 200 },
  requestedBy: { label: 'Requested by', minLength: 3, maxLength: 200 },
  notifyUlb: true,
};

describe('SlbAdminActionAdapter', () => {
  let model: Record<string, jest.Mock>;
  let logModel: Record<string, jest.Mock>;
  let lockModel: Record<string, jest.Mock>;
  let batchModel: Record<string, jest.Mock>;
  let slbService: { listUlbSlbForms: jest.Mock };
  let notifications: { notifyReturnedForCorrection: jest.Mock };
  let adapter: SlbAdminActionAdapter;

  const rec: AdminFormRecord = {
    recordId: oid(),
    ulbId: oid(),
    stateId: oid(),
    yearId: oid(),
    status: FORM_STATUS.APPROVED_BY_STATE,
  };
  const input: AdminActionApplyInput = {
    action: returnAction,
    formJsonId: 'fj-1',
    fromStatus: FORM_STATUS.APPROVED_BY_STATE,
    remark: 'Please correct the water supply coverage.',
    requestedBy: 'S. Das, Nodal Officer',
    labelOf: (s) => (s === 4 ? 'Returned' : getFormStatusLabel(s)),
  };
  const actor = { user: admin, name: 'A. Kumar', ipAddress: '10.0.0.1', userAgent: 'jest' };
  // The values the form held when it was returned.
  const returnedData = { ind1_actual: 1200, ind1_target: 100 };

  beforeEach(() => {
    model = {
      findOne: jest.fn(() => chain(null)),
      findOneAndUpdate: jest.fn(() => chain({ _id: rec.recordId, data: returnedData })),
    };
    logModel = { create: jest.fn().mockResolvedValue([{}]), find: jest.fn(() => chain([])) };
    lockModel = { find: jest.fn(() => chain([])) };
    batchModel = { find: jest.fn(() => chain([])) };
    slbService = { listUlbSlbForms: jest.fn() };
    notifications = { notifyReturnedForCorrection: jest.fn().mockResolvedValue(undefined) };
    adapter = new SlbAdminActionAdapter(
      model as never,
      logModel as never,
      new UlbClaimLockService(lockModel as never, batchModel as never),
      slbService as never,
      notifications as never,
    );
  });

  it('only ever allows a return from APPROVED_BY_STATE, to RETURNED_BY_STATE', () => {
    expect(adapter.limits).toEqual({ RETURN_TO_ULB: { fromStatuses: [8], toStatuses: [4] } });
  });

  describe('getBlockReason (claim letters)', () => {
    it('allows the return when the ULB is in no claim letter', async () => {
      await expect(adapter.getBlockReason('RETURN_TO_ULB', rec)).resolves.toBeNull();
      expect(lockModel.find.mock.calls[0][0]).toEqual({ ulbId: rec.ulbId, state: rec.stateId, year: rec.yearId });
      expect(batchModel.find).not.toHaveBeenCalled();
    });

    it('blocks while its letter is still a draft, telling the admin what the State must do', async () => {
      const letterId = oid();
      lockModel.find.mockReturnValue(chain([{ claimLetter: letterId }]));
      batchModel.find.mockReturnValue(chain([{ installment: 1, batchNumber: 2, currentFormStatus: 2 }]));

      await expect(adapter.getBlockReason('RETURN_TO_ULB', rec)).resolves.toBe(
        "This ULB is in a claim letter the State hasn't submitted yet (Installment 1, Batch 2). Ask the State to " +
          'remove it from the letter, or discard the letter, before returning its SLB.',
      );
      expect(batchModel.find.mock.calls[0][0]).toEqual({ _id: { $in: [letterId] } });
    });

    it('names the submitted letter when the ULB is in a draft and a submitted one', async () => {
      lockModel.find.mockReturnValue(chain([{ claimLetter: oid() }, { claimLetter: oid() }]));
      batchModel.find.mockReturnValue(
        chain([
          { installment: 2, batchNumber: 1, currentFormStatus: 2 },
          { installment: 1, batchNumber: 2, currentFormStatus: 15 },
        ]),
      );

      await expect(adapter.getBlockReason('RETURN_TO_ULB', rec)).resolves.toBe(
        "This ULB is in a submitted claim letter (Installment 1, Batch 2, Under Review by SO), so its SLB can't be returned while it is in that letter.",
      );
    });

    it('still checks locks, by year and ULB, for an SLB with no State recorded', async () => {
      lockModel.find.mockReturnValue(chain([{ claimLetter: oid() }]));

      await expect(adapter.getBlockReason('RETURN_TO_ULB', { ...rec, stateId: null } as never)).resolves.toBe(
        "This ULB is in a claim letter, so its SLB can't be returned now.",
      );
      expect(lockModel.find.mock.calls[0][0]).toEqual({ ulbId: rec.ulbId, year: rec.yearId });
    });

    it('still blocks on a lock whose letter is missing', async () => {
      lockModel.find.mockReturnValue(chain([{ claimLetter: oid() }]));

      await expect(adapter.getBlockReason('RETURN_TO_ULB', rec)).resolves.toBe(
        "This ULB is in a claim letter, so its SLB can't be returned now.",
      );
    });
  });

  describe('applyAction', () => {
    it('moves 8 -> 4 pinned on the status, stores the decision and writes the log row with the returned values', async () => {
      await expect(adapter.applyAction(rec, input, actor, session)).resolves.toBe(true);

      const [filter, update, options] = model.findOneAndUpdate.mock.calls[0];
      expect(filter).toEqual({ _id: rec.recordId, currentFormStatus: 8 });
      expect(options).toEqual({ session, projection: { data: 1 } });
      expect(update.$set).toEqual({
        currentFormStatus: 4,
        adminDecision: expect.objectContaining({
          status: 'RETURNED',
          note: input.remark,
          action: 'RETURN_TO_ULB',
          fromStatus: 8,
          toStatus: 4,
          requestedBy: 'S. Das, Nodal Officer',
          decidedBy: expect.objectContaining({ role: 'ADMIN', name: 'A. Kumar', ipAddress: '10.0.0.1' }),
        }),
      });
      expect(update.$set).not.toHaveProperty('updatedBy');

      expect(logModel.create).toHaveBeenCalledWith(
        [
          expect.objectContaining({
            slbFormId: rec.recordId,
            ulb: rec.ulbId,
            designYear: rec.yearId,
            action: 'RETURNED',
            actorStage: 'ADMIN',
            fromStatus: 8,
            fromStatusLabel: 'Approved by State',
            toStatus: 4,
            toStatusLabel: 'Returned',
            note: input.remark,
            requestedBy: 'S. Das, Nodal Officer',
            adminActionType: 'RETURN_TO_ULB',
            configSnapshot: { formJsonId: 'fj-1', action: returnAction },
            data: returnedData,
          }),
        ],
        { session },
      );
    });

    it('writes no log when the status moved (nothing matched)', async () => {
      model.findOneAndUpdate.mockReturnValue(chain(null));

      await expect(adapter.applyAction(rec, input, actor, session)).resolves.toBe(false);
      expect(logModel.create).not.toHaveBeenCalled();
    });
  });

  it('maps log rows to the admin timeline, newest first', async () => {
    const createdAt = new Date();
    logModel.find.mockReturnValue(
      chain([
        {
          _id: oid(),
          action: 'RETURNED',
          actorStage: 'ADMIN',
          userInfo: { name: 'A. Kumar', role: 'ADMIN' },
          fromStatus: 8,
          fromStatusLabel: 'Approved by State',
          toStatus: 4,
          toStatusLabel: 'Returned',
          note: 'Fix it please.',
          requestedBy: 'S. Das',
          createdAt,
        },
      ]),
    );

    const [entry] = await adapter.getHistory(rec.recordId);

    expect(logModel.find).toHaveBeenCalledWith({ slbFormId: rec.recordId });
    expect(entry).toMatchObject({
      actorName: 'A. Kumar',
      fromStatus: 8,
      toStatusLabel: 'Returned',
      requestedBy: 'S. Das',
      createdAt,
    });
  });

  it('emails the ULB with the neutral template only when the action says so', async () => {
    await adapter.notifyUlb(rec, input);
    expect(notifications.notifyReturnedForCorrection).toHaveBeenCalledWith({
      ulbId: rec.ulbId,
      formName: 'Service Level Benchmarks',
      note: input.remark,
    });

    notifications.notifyReturnedForCorrection.mockClear();
    await adapter.notifyUlb(rec, { ...input, action: { ...returnAction, notifyUlb: false } });
    expect(notifications.notifyReturnedForCorrection).not.toHaveBeenCalled();
  });

  it('maps the SLB list rows to the common shape, keeping the configured label', async () => {
    const ulbOid = oid();
    slbService.listUlbSlbForms.mockResolvedValue({
      data: {
        total: 1,
        page: 1,
        pageSize: 20,
        counts: { 4: 1 },
        statusLabels: { 4: 'Returned' },
        rows: [
          {
            ulbId: ulbOid,
            ulbName: 'Khowai',
            ulbCode: 'TR001',
            censusCode: '800001',
            formStatus: 4,
            formStatusLabel: 'Returned',
            lastUpdatedAt: null,
            slbFormId: null,
          },
        ],
      },
    });

    const list = await adapter.listUlbs({ yearId: 'y', stateId: 's', page: 1, pageSize: 20 }, admin);

    expect(slbService.listUlbSlbForms.mock.calls[0][0]).toMatchObject({ designYearId: 'y', stateId: 's' });
    expect(list.statusLabels).toEqual({ 4: 'Returned' });
    expect(list.rows[0]).toEqual(
      expect.objectContaining({ ulbId: String(ulbOid), formStatusLabel: 'Returned', recordId: null }),
    );
  });

  it('lists newest-updated first, 10 a page, unless the caller picks a sort', async () => {
    slbService.listUlbSlbForms.mockResolvedValue({
      data: { total: 0, page: 1, pageSize: 10, counts: {}, statusLabels: {}, rows: [] },
    });

    await adapter.listUlbs({ yearId: 'y', status: [8] }, admin);
    await adapter.listUlbs({ yearId: 'y', sortField: 'ulbName' }, admin);

    expect(slbService.listUlbSlbForms.mock.calls[0][0]).toMatchObject({
      sortField: 'lastUpdatedAt',
      sortDirection: 'desc',
      status: [8],
      page: 1,
      pageSize: 10,
    });
    expect(slbService.listUlbSlbForms.mock.calls[1][0]).toMatchObject({ sortField: 'ulbName', sortDirection: 'asc' });
  });
});
