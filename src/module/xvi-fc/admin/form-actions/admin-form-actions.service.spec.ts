import { BadRequestException, ConflictException, ForbiddenException, NotFoundException } from '@nestjs/common';
import { Types } from 'mongoose';
import { FORM_STATUS, getFormStatusLabel } from 'src/common/constants/form-status.constants';
import type { AuthUser } from 'src/module/auth/auth-user.interface';
import { Scope } from 'src/module/auth/enum/roles-xvi-fc.enum';
import type {
  AdminFormActionAdapter,
  AdminFormRecord,
  AdminWorkflowAction,
} from 'src/module/xvi-fc/common/admin-workflow/admin-workflow.types';
import { AdminFormActionsService } from './admin-form-actions.service';
import type { AdminFormActionDto } from './dto/admin-form-actions.dto';

const admin = { _id: new Types.ObjectId().toString(), role: 'ADMIN', scope: Scope.ADMIN } as unknown as AuthUser;
const stateUser = { _id: new Types.ObjectId().toString(), role: 'STATE', scope: Scope.STATE } as unknown as AuthUser;
const req = { headers: { 'user-agent': 'jest' }, socket: { remoteAddress: '10.0.0.1' } } as never;
const yearId = new Types.ObjectId().toString();
const ulbId = new Types.ObjectId().toString();
const formJsonId = new Types.ObjectId().toString();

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
const labelOf = (s: number) => (s === 4 ? 'Returned' : getFormStatusLabel(s));

const record = (status: number = FORM_STATUS.APPROVED_BY_STATE): AdminFormRecord => ({
  recordId: new Types.ObjectId(),
  ulbId: new Types.ObjectId(ulbId),
  stateId: new Types.ObjectId(),
  yearId: new Types.ObjectId(yearId),
  status,
});

const validDto = (overrides: Partial<AdminFormActionDto> = {}): AdminFormActionDto => ({
  action: 'RETURN_TO_ULB',
  expectedStatus: FORM_STATUS.APPROVED_BY_STATE,
  remark: '  Please correct the water supply coverage.  ',
  requestedBy: ' S. Das, Nodal Officer ',
  ...overrides,
});

describe('AdminFormActionsService', () => {
  let adapter: AdminFormActionAdapter;
  let mocks: Record<
    'listUlbs' | 'findRecord' | 'getBlockReason' | 'applyAction' | 'getHistory' | 'notifyUlb',
    jest.Mock
  >;
  let config: { getActions: jest.Mock; getStatusLabels: jest.Mock };
  let claimGuard: { touchClaimUndoGuard: jest.Mock };
  let session: Record<string, jest.Mock>;
  let service: AdminFormActionsService;
  const calls: string[] = [];

  /** A mock that records its call order, so the test can assert guard -> check -> write -> commit -> email. */
  const tracked = (step: string, value?: unknown) =>
    jest.fn(() => {
      calls.push(step);
      return Promise.resolve(value);
    });

  beforeEach(() => {
    calls.length = 0;
    mocks = {
      listUlbs: jest
        .fn()
        .mockResolvedValue({ total: 0, page: 1, pageSize: 20, rows: [], counts: {}, statusLabels: { 4: 'Returned' } }),
      findRecord: jest.fn().mockResolvedValue(record()),
      getBlockReason: tracked('block', null),
      applyAction: tracked('apply', true),
      getHistory: jest.fn().mockResolvedValue([]),
      notifyUlb: tracked('notify'),
    };
    adapter = {
      formId: 32,
      formName: 'Service Level Benchmarks',
      limits: { RETURN_TO_ULB: { fromStatuses: [8], toStatuses: [4] } },
      ...mocks,
    } as unknown as AdminFormActionAdapter;
    config = {
      getActions: jest.fn().mockResolvedValue({ formJsonId, actions: [returnAction], labelOf }),
      getStatusLabels: jest.fn().mockResolvedValue({ 4: 'Returned' }),
    };
    claimGuard = { touchClaimUndoGuard: tracked('guard') };
    session = {
      startTransaction: jest.fn(),
      commitTransaction: tracked('commit'),
      inTransaction: jest.fn().mockReturnValue(true),
      abortTransaction: jest.fn().mockResolvedValue(undefined),
      endSession: jest.fn().mockResolvedValue(undefined),
    };
    const userModel = {
      findById: () => ({ select: () => ({ lean: () => ({ exec: () => Promise.resolve({ name: 'A. Kumar' }) }) }) }),
    };
    const connection = { startSession: jest.fn().mockResolvedValue(session) };
    service = new AdminFormActionsService(
      [adapter],
      config as never,
      claimGuard as never,
      userModel as never,
      connection as never,
    );
  });

  describe('access', () => {
    it('refuses anyone but the Portal Admin, on reads and writes', async () => {
      await expect(service.listForms(yearId, stateUser)).rejects.toThrow(ForbiddenException);
      await expect(service.getDetail(32, yearId, ulbId, stateUser)).rejects.toThrow(ForbiddenException);
      await expect(service.perform(32, yearId, ulbId, validDto(), stateUser, req)).rejects.toThrow(ForbiddenException);
    });

    it('404s a form that has no adapter', async () => {
      await expect(service.getDetail(99, yearId, ulbId, admin)).rejects.toThrow(NotFoundException);
    });
  });

  describe('listForms', () => {
    it('lists only forms whose config has at least one valid action', async () => {
      expect((await service.listForms(yearId, admin)).data).toEqual([
        { formId: 32, formName: 'Service Level Benchmarks' },
      ]);

      config.getActions.mockResolvedValue({ formJsonId: null, actions: [], labelOf });
      expect((await service.listForms(yearId, admin)).data).toEqual([]);
    });
  });

  describe('listUlbs', () => {
    it("returns the adapter's labels for the tiles without loading them again", async () => {
      const result = await service.listUlbs(32, yearId, { page: 1, pageSize: 20 }, admin);

      expect(mocks.listUlbs).toHaveBeenCalledWith(expect.objectContaining({ yearId, page: 1 }), admin);
      expect(config.getStatusLabels).not.toHaveBeenCalled();
      expect(result.data).toMatchObject({ statusLabels: { 4: 'Returned' }, formName: 'Service Level Benchmarks' });
    });
  });

  describe('getDetail', () => {
    it('offers the action from an allowed status, with its dialog rules', async () => {
      const { data } = await service.getDetail(32, yearId, ulbId, admin);

      expect(data?.currentStatusLabel).toBe('Approved by State');
      expect(data?.availableActions).toEqual([
        expect.objectContaining({
          action: 'RETURN_TO_ULB',
          toStatus: 4,
          toStatusLabel: 'Returned',
          requestedBy: returnAction.requestedBy,
        }),
      ]);
      expect(data?.blockedActions).toEqual([]);
      expect(mocks.getHistory).toHaveBeenCalled();
    });

    it('loads the history alongside the block reasons, not after them', async () => {
      let releaseBlock: (value: string | null) => void = () => undefined;
      mocks.getBlockReason.mockReturnValue(new Promise((resolve) => (releaseBlock = resolve)));

      const pending = service.getDetail(32, yearId, ulbId, admin);
      await new Promise((resolve) => setImmediate(resolve));
      expect(mocks.getHistory).toHaveBeenCalled();

      releaseBlock(null);
      await pending;
    });

    it('moves a guarded action to blockedActions with the reason', async () => {
      mocks.getBlockReason.mockResolvedValue('This ULB is in a submitted claim letter.');

      const { data } = await service.getDetail(32, yearId, ulbId, admin);

      expect(data?.availableActions).toEqual([]);
      expect(data?.blockedActions).toEqual([
        { action: 'RETURN_TO_ULB', label: 'Return to ULB', reason: 'This ULB is in a submitted claim letter.' },
      ]);
    });

    it('shows the action as blocked, without checking claim letters, when the form has no State', async () => {
      mocks.findRecord.mockResolvedValue({ ...record(), stateId: null });

      const { data } = await service.getDetail(32, yearId, ulbId, admin);

      expect(mocks.getBlockReason).not.toHaveBeenCalled();
      expect(data?.availableActions).toEqual([]);
      expect(data?.blockedActions).toEqual([
        {
          action: 'RETURN_TO_ULB',
          label: 'Return to ULB',
          reason: "This form has no State recorded, so it can't be changed. Please contact the tech team.",
        },
      ]);
    });

    it('offers nothing for a status outside the action, or when the ULB has no form yet', async () => {
      mocks.findRecord.mockResolvedValueOnce(record(FORM_STATUS.IN_PROGRESS));
      expect((await service.getDetail(32, yearId, ulbId, admin)).data?.availableActions).toEqual([]);

      mocks.findRecord.mockResolvedValueOnce(null);
      const { data } = await service.getDetail(32, yearId, ulbId, admin);
      expect(data).toMatchObject({
        recordId: null,
        currentStatus: FORM_STATUS.NOT_STARTED,
        availableActions: [],
        history: [],
      });
      expect(mocks.getHistory).toHaveBeenCalledTimes(1);
    });
  });

  describe('perform', () => {
    it('guards, checks, writes and commits in that order, then emails after commit', async () => {
      const result = await service.perform(32, yearId, ulbId, validDto(), admin, req);

      expect(calls).toEqual(['guard', 'block', 'apply', 'commit', 'notify']);
      const [, input, actor] = mocks.applyAction.mock.calls[0];
      expect(input).toMatchObject({
        fromStatus: FORM_STATUS.APPROVED_BY_STATE,
        remark: 'Please correct the water supply coverage.',
        requestedBy: 'S. Das, Nodal Officer',
        formJsonId,
      });
      expect(actor).toMatchObject({ name: 'A. Kumar', ipAddress: '10.0.0.1', userAgent: 'jest' });
      expect(result.data).toEqual({ status: 4, statusLabel: 'Returned' });
    });

    it('409s an action the config no longer offers', async () => {
      config.getActions.mockResolvedValue({ formJsonId, actions: [], labelOf });
      await expect(service.perform(32, yearId, ulbId, validDto(), admin, req)).rejects.toThrow(ConflictException);
    });

    it('400s a remark or requester outside the configured lengths, before any write', async () => {
      await expect(service.perform(32, yearId, ulbId, validDto({ remark: ' too short ' }), admin, req)).rejects.toThrow(
        BadRequestException,
      );
      await expect(
        service.perform(32, yearId, ulbId, validDto({ requestedBy: undefined }), admin, req),
      ).rejects.toThrow(BadRequestException);
      expect(mocks.applyAction).not.toHaveBeenCalled();
    });

    it('drops requestedBy when the action does not ask for it', async () => {
      config.getActions.mockResolvedValue({ formJsonId, actions: [{ ...returnAction, requestedBy: null }], labelOf });

      await service.perform(32, yearId, ulbId, validDto({ requestedBy: 'ignored' }), admin, req);

      expect(mocks.applyAction.mock.calls[0][1].requestedBy).toBeNull();
    });

    it('409s when the form changed since the page loaded, and writes nothing', async () => {
      mocks.findRecord.mockResolvedValue(record(FORM_STATUS.RETURNED_BY_STATE));

      await expect(service.perform(32, yearId, ulbId, validDto(), admin, req)).rejects.toThrow(ConflictException);
      expect(mocks.applyAction).not.toHaveBeenCalled();
      expect(session.abortTransaction).toHaveBeenCalled();
    });

    it('409s a status the action does not start from, even if the page sent it', async () => {
      mocks.findRecord.mockResolvedValue(record(FORM_STATUS.UNDER_REVIEW_BY_MOHUA));

      await expect(
        service.perform(32, yearId, ulbId, validDto({ expectedStatus: FORM_STATUS.UNDER_REVIEW_BY_MOHUA }), admin, req),
      ).rejects.toThrow('Return to ULB is not allowed while the form is Under Review by MoHUA.');
    });

    it('409s with the guard reason (e.g. a submitted claim letter) and sends no email', async () => {
      mocks.getBlockReason.mockResolvedValue('This ULB is in a submitted claim letter.');

      await expect(service.perform(32, yearId, ulbId, validDto(), admin, req)).rejects.toThrow(
        'This ULB is in a submitted claim letter.',
      );
      expect(mocks.applyAction).not.toHaveBeenCalled();
      expect(mocks.notifyUlb).not.toHaveBeenCalled();
    });

    it('409s a form with no State before the claim guard or the claim-letter check run (fails closed)', async () => {
      mocks.findRecord.mockResolvedValue({ ...record(), stateId: null });

      await expect(service.perform(32, yearId, ulbId, validDto(), admin, req)).rejects.toThrow(
        "This form has no State recorded, so it can't be changed. Please contact the tech team.",
      );
      expect(claimGuard.touchClaimUndoGuard).not.toHaveBeenCalled();
      expect(mocks.getBlockReason).not.toHaveBeenCalled();
      expect(mocks.applyAction).not.toHaveBeenCalled();
    });

    it('409s when the conditional write matched nothing', async () => {
      mocks.applyAction.mockResolvedValue(false);

      await expect(service.perform(32, yearId, ulbId, validDto(), admin, req)).rejects.toThrow(ConflictException);
      expect(session.commitTransaction).not.toHaveBeenCalled();
    });

    it('409s a Mongo write conflict (the ULB submitted at the same moment) instead of a 500', async () => {
      mocks.applyAction.mockRejectedValue(Object.assign(new Error('WriteConflict'), { code: 112 }));

      await expect(service.perform(32, yearId, ulbId, validDto(), admin, req)).rejects.toThrow(
        'This form changed since you opened it. Please reload the page.',
      );
      expect(mocks.notifyUlb).not.toHaveBeenCalled();
    });

    it('404s when the ULB has no form for the year', async () => {
      mocks.findRecord.mockResolvedValue(null);
      await expect(service.perform(32, yearId, ulbId, validDto(), admin, req)).rejects.toThrow(NotFoundException);
    });

    it('still succeeds when the email fails', async () => {
      mocks.notifyUlb.mockRejectedValue(new Error('smtp down'));
      await expect(service.perform(32, yearId, ulbId, validDto(), admin, req)).resolves.toMatchObject({
        success: true,
      });
    });
  });
});
