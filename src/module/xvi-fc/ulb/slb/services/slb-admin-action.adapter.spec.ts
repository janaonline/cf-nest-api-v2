import { Types } from 'mongoose';
import { FORM_STATUS, getFormStatusLabel } from 'src/common/constants/form-status.constants';
import type { AuthUser } from 'src/module/auth/auth-user.interface';
import { Scope } from 'src/module/auth/enum/roles-xvi-fc.enum';
import {
  ADMIN_NO_STATE_MESSAGE,
  type AdminActionApplyInput,
  type AdminActionBulkApplyInput,
  type AdminFormRecord,
  type AdminWorkflowAction,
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
  let notifications: { notifyReturnedForCorrection: jest.Mock; notifyReturnedForCorrectionBulk: jest.Mock };
  let submissionsList: { listForStatuses: jest.Mock };
  let ulbModel: { find: jest.Mock };
  let exemptionResolver: { resolveDiscretionary: jest.Mock; resolveDiscretionaryBulk: jest.Mock };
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
      find: jest.fn(() => chain([])),
      bulkWrite: jest.fn((ops: unknown[]) => Promise.resolve({ matchedCount: ops.length })),
    };
    logModel = {
      create: jest.fn().mockResolvedValue([{}]),
      find: jest.fn(() => chain([])),
      insertMany: jest.fn().mockResolvedValue([]),
    };
    lockModel = { find: jest.fn(() => chain([])) };
    batchModel = { find: jest.fn(() => chain([])) };
    slbService = { listUlbSlbForms: jest.fn() };
    notifications = {
      notifyReturnedForCorrection: jest.fn().mockResolvedValue(undefined),
      notifyReturnedForCorrectionBulk: jest.fn().mockResolvedValue(undefined),
    };
    submissionsList = { listForStatuses: jest.fn().mockResolvedValue([]) };
    ulbModel = { find: jest.fn(() => chain([])) };
    exemptionResolver = {
      resolveDiscretionary: jest.fn().mockResolvedValue(null),
      resolveDiscretionaryBulk: jest.fn().mockResolvedValue(new Map()),
    };
    adapter = new SlbAdminActionAdapter(
      model as never,
      logModel as never,
      new UlbClaimLockService(lockModel as never, batchModel as never),
      slbService as never,
      notifications as never,
      submissionsList as never,
      ulbModel as never,
      exemptionResolver as never,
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

    it("blocks while the State's exemption request for the ULB's SLB is pending or approved, not once rejected", async () => {
      exemptionResolver.resolveDiscretionary.mockResolvedValueOnce({ currentFormStatus: 5 });
      await expect(adapter.getBlockReason('RETURN_TO_ULB', rec)).resolves.toBe(
        "The State's request to exempt this ULB from SLB is pending MoHUA review, so its SLB can't be returned.",
      );

      exemptionResolver.resolveDiscretionary.mockResolvedValueOnce({ currentFormStatus: 7 });
      await expect(adapter.getBlockReason('RETURN_TO_ULB', rec)).resolves.toBe(
        "The State's request to exempt this ULB from SLB was approved by MoHUA, so its SLB can't be returned.",
      );

      exemptionResolver.resolveDiscretionary.mockResolvedValueOnce({ currentFormStatus: 6 });
      await expect(adapter.getBlockReason('RETURN_TO_ULB', rec)).resolves.toBeNull();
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
          batchId: 'batch-1',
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
      batchId: 'batch-1',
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
      expect.objectContaining({
        ulbId: String(ulbOid),
        stateId: null,
        formStatusLabel: 'Returned',
        recordId: null,
        blockedReason: null,
      }),
    );
    // Nothing on the page can be returned, so no claim-letter lookup.
    expect(model.find).not.toHaveBeenCalled();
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

  describe('bulk', () => {
    const stateA = oid();
    const yearId = oid();
    const recordOf = (overrides: Partial<AdminFormRecord> = {}): AdminFormRecord => ({
      recordId: oid(),
      ulbId: oid(),
      stateId: stateA,
      yearId,
      status: FORM_STATUS.APPROVED_BY_STATE,
      ...overrides,
    });
    const bulkInput: AdminActionBulkApplyInput = {
      action: returnAction,
      formJsonId: 'fj-1',
      remark: 'Please correct the water supply coverage.',
      requestedBy: 'S. Das, Nodal Officer',
      labelOf: input.labelOf,
      batchId: 'batch-1',
    };

    it("lets a form saved without `state` borrow its ULB's, in one read, and leaves it null if the ULB has none", async () => {
      const [withState, borrows, orphan] = [oid(), oid(), oid()];
      model.find.mockReturnValue(
        chain([
          { _id: oid(), ulb: withState, state: stateA, year: yearId, currentFormStatus: 8 },
          { _id: oid(), ulb: borrows, year: yearId, currentFormStatus: 8 },
          { _id: oid(), ulb: orphan, state: null, year: yearId, currentFormStatus: 8 },
        ]),
      );
      const ulbState = oid();
      ulbModel.find.mockReturnValue(chain([{ _id: borrows, state: ulbState }, { _id: orphan }]));

      const records = await adapter.findRecords([withState, borrows, orphan], String(yearId), session);

      expect(ulbModel.find).toHaveBeenCalledTimes(1);
      expect((ulbModel.find.mock.calls[0] as [Record<string, unknown>])[0]).toEqual({
        _id: { $in: [borrows, orphan] },
      });
      expect(records.get(String(withState))?.stateId).toBe(stateA);
      expect(records.get(String(borrows))?.stateId).toBe(ulbState);
      expect(records.get(String(orphan))?.stateId).toBeNull();
    });

    it('skips the ULB read when every form has its own `state`, and the single lookup borrows the same way', async () => {
      model.find.mockReturnValue(
        chain([{ _id: oid(), ulb: oid(), state: stateA, year: yearId, currentFormStatus: 8 }]),
      );
      await adapter.findRecords([oid()], String(yearId));
      expect(ulbModel.find).not.toHaveBeenCalled();

      const ulb = oid();
      model.findOne.mockReturnValue(chain({ _id: oid(), ulb, year: yearId, currentFormStatus: 8 }));
      ulbModel.find.mockReturnValue(chain([{ _id: ulb, state: stateA }]));
      expect((await adapter.findRecord(String(ulb), String(yearId)))?.stateId).toBe(stateA);
    });

    it("reads every ULB's form in one query, keyed by ULB", async () => {
      const ulbA = oid();
      const ulbB = oid();
      const docA = { _id: oid(), ulb: ulbA, state: stateA, year: yearId, currentFormStatus: 8 };
      const docB = { _id: oid(), ulb: ulbB, state: null, year: yearId, currentFormStatus: 4 };
      model.find.mockReturnValue(chain([docA, docB]));

      const records = await adapter.findRecords([ulbA, ulbB], String(yearId), session);

      expect(model.find).toHaveBeenCalledTimes(1);
      expect((model.find.mock.calls[0] as [Record<string, unknown>])[0]).toEqual({
        ulb: { $in: [ulbA, ulbB] },
        year: yearId,
        formType: 'SLB',
        isDeleted: false,
      });
      expect(records.get(String(ulbA))).toEqual({
        recordId: docA._id,
        ulbId: ulbA,
        stateId: stateA,
        yearId,
        status: 8,
      });
      expect(records.get(String(ulbB))?.stateId).toBeNull();
    });

    it('gives each locked ULB its own reason in two queries, ignoring a lock of another State', async () => {
      const draftUlb = recordOf();
      const submittedUlb = recordOf();
      const freeUlb = recordOf();
      const draftLetter = oid();
      const submittedLetter = oid();
      lockModel.find.mockReturnValue(
        chain([
          { state: stateA, year: yearId, ulbId: draftUlb.ulbId, claimLetter: draftLetter },
          { state: stateA, year: yearId, ulbId: submittedUlb.ulbId, claimLetter: submittedLetter },
          // Same ULB id under another State: not this record's lock.
          { state: oid(), year: yearId, ulbId: freeUlb.ulbId, claimLetter: draftLetter },
        ]),
      );
      batchModel.find.mockReturnValue(
        chain([
          { _id: draftLetter, installment: 1, batchNumber: 2, currentFormStatus: 2 },
          { _id: submittedLetter, installment: 1, batchNumber: 1, currentFormStatus: 15 },
        ]),
      );

      const reasons = await adapter.getBlockReasons('RETURN_TO_ULB', [draftUlb, submittedUlb, freeUlb], session);

      expect(lockModel.find).toHaveBeenCalledTimes(1);
      expect(batchModel.find).toHaveBeenCalledTimes(1);
      expect(reasons.get(String(draftUlb.ulbId))).toContain("claim letter the State hasn't submitted yet");
      expect(reasons.get(String(submittedUlb.ulbId))).toContain('submitted claim letter (Installment 1, Batch 1');
      expect(reasons.has(String(freeUlb.ulbId))).toBe(false);
    });

    it('gives an exempt ULB the exemption reason in one lookup per year, and a claim-letter lock wins over it', async () => {
      const exempt = recordOf();
      const lockedAndExempt = recordOf();
      const letter = oid();
      exemptionResolver.resolveDiscretionaryBulk.mockResolvedValue(
        new Map([
          [String(exempt.ulbId), { currentFormStatus: 7 }],
          [String(lockedAndExempt.ulbId), { currentFormStatus: 5 }],
        ]),
      );
      lockModel.find.mockReturnValue(
        chain([{ state: stateA, year: yearId, ulbId: lockedAndExempt.ulbId, claimLetter: letter }]),
      );
      batchModel.find.mockReturnValue(chain([{ _id: letter, installment: 1, batchNumber: 1, currentFormStatus: 2 }]));

      const reasons = await adapter.getBlockReasons('RETURN_TO_ULB', [exempt, lockedAndExempt]);

      expect(exemptionResolver.resolveDiscretionaryBulk).toHaveBeenCalledTimes(1);
      expect(reasons.get(String(exempt.ulbId))).toContain('was approved by MoHUA');
      expect(reasons.get(String(lockedAndExempt.ulbId))).toContain("claim letter the State hasn't submitted yet");
    });

    it('runs no query when no record has a State', async () => {
      const reasons = await adapter.getBlockReasons('RETURN_TO_ULB', [recordOf({ stateId: null })]);
      expect(reasons.size).toBe(0);
      expect(lockModel.find).not.toHaveBeenCalled();
    });

    it("writes each form pinned on its own id and status, and each log row from that form's own data", async () => {
      const a = recordOf();
      const b = recordOf();
      const dataA = { ind1_actual: 1 };
      const dataB = { ind1_actual: 2 };
      // Returned in the opposite order, so a row could only match its form by id.
      model.find.mockReturnValue(
        chain([
          { _id: b.recordId, data: dataB },
          { _id: a.recordId, data: dataA },
        ]),
      );

      await expect(adapter.applyActionBulk([a, b], bulkInput, actor, session)).resolves.toBe(true);

      type UpdateOp = { updateOne: { filter: unknown; update: { $set: unknown } } };
      const [ops, options] = model.bulkWrite.mock.calls[0] as [UpdateOp[], unknown];
      expect(options).toEqual({ session, ordered: true });
      expect(ops.map((op) => op.updateOne.filter)).toEqual([
        { _id: a.recordId, currentFormStatus: 8 },
        { _id: b.recordId, currentFormStatus: 8 },
      ]);
      const decision: unknown = expect.objectContaining({ note: bulkInput.remark, fromStatus: 8, batchId: 'batch-1' });
      expect(ops[0].updateOne.update.$set).toEqual({ currentFormStatus: 4, adminDecision: decision });

      const [rows, logOptions] = logModel.insertMany.mock.calls[0] as [Record<string, unknown>[], unknown];
      expect(logOptions).toEqual({ session });
      expect(rows).toEqual([
        expect.objectContaining({ slbFormId: a.recordId, ulb: a.ulbId, data: dataA, batchId: 'batch-1' }),
        expect.objectContaining({ slbFormId: b.recordId, ulb: b.ulbId, data: dataB, batchId: 'batch-1' }),
      ]);
      expect(rows[0]).toMatchObject({ action: 'RETURNED', fromStatus: 8, toStatus: 4, toStatusLabel: 'Returned' });
    });

    it('returns false and writes no log rows when a form moved before its write', async () => {
      model.bulkWrite.mockResolvedValue({ matchedCount: 1 });

      await expect(adapter.applyActionBulk([recordOf(), recordOf()], bulkInput, actor, session)).resolves.toBe(false);
      expect(logModel.insertMany).not.toHaveBeenCalled();
    });

    it('emails every returned ULB in one batched call, only when the action says so', async () => {
      const a = recordOf();
      const b = recordOf();
      await adapter.notifyUlbBulk([a, b], bulkInput);
      expect(notifications.notifyReturnedForCorrectionBulk).toHaveBeenCalledWith({
        ulbIds: [a.ulbId, b.ulbId],
        formName: 'Service Level Benchmarks',
        note: bulkInput.remark,
      });

      notifications.notifyReturnedForCorrectionBulk.mockClear();
      await adapter.notifyUlbBulk([a], { ...bulkInput, action: { ...returnAction, notifyUlb: false } });
      await adapter.notifyUlbBulk([], bulkInput);
      expect(notifications.notifyReturnedForCorrectionBulk).not.toHaveBeenCalled();
    });

    it("finds a State's candidates through the list's own scope", async () => {
      const match = {
        formId: oid(),
        ulbId: oid(),
        ulbName: 'Agartala',
        censusCode: '800001',
        stateId: stateA,
        yearId,
        status: 8,
      };
      submissionsList.listForStatuses.mockResolvedValue([match]);

      const [candidate] = await adapter.findCandidates(String(yearId), String(stateA), [8]);

      expect(submissionsList.listForStatuses).toHaveBeenCalledWith({
        designYearId: String(yearId),
        stateId: stateA,
        statuses: [8],
      });
      expect(candidate).toEqual({
        recordId: match.formId,
        ulbId: match.ulbId,
        ulbName: 'Agartala',
        censusCode: '800001',
        stateId: stateA,
        yearId,
        status: 8,
      });
    });

    it('marks the returnable rows on a page that are blocked, so the list can disable them', async () => {
      const lockedUlb = oid();
      const noStateUlb = oid();
      const freeUlb = oid();
      const letter = oid();
      const row = (ulbId: Types.ObjectId) => ({
        ulbId,
        ulbName: 'X',
        ulbCode: 'C',
        censusCode: '1',
        formStatus: 8,
        formStatusLabel: 'Approved by State',
        lastUpdatedAt: null,
        slbFormId: oid(),
      });
      slbService.listUlbSlbForms.mockResolvedValue({
        data: {
          total: 3,
          page: 1,
          pageSize: 10,
          counts: {},
          statusLabels: {},
          rows: [row(lockedUlb), row(noStateUlb), row(freeUlb)],
        },
      });
      model.find.mockReturnValue(
        chain([
          { _id: oid(), ulb: lockedUlb, state: stateA, year: yearId, currentFormStatus: 8 },
          { _id: oid(), ulb: noStateUlb, state: null, year: yearId, currentFormStatus: 8 },
          { _id: oid(), ulb: freeUlb, state: stateA, year: yearId, currentFormStatus: 8 },
        ]),
      );
      lockModel.find.mockReturnValue(chain([{ state: stateA, year: yearId, ulbId: lockedUlb, claimLetter: letter }]));
      batchModel.find.mockReturnValue(chain([{ _id: letter, installment: 1, batchNumber: 1, currentFormStatus: 2 }]));

      const list = await adapter.listUlbs({ yearId: String(yearId), status: [8] }, admin);

      const reasonOf = (ulbId: Types.ObjectId) => list.rows.find((r) => r.ulbId === String(ulbId))?.blockedReason;
      expect(reasonOf(lockedUlb)).toContain("claim letter the State hasn't submitted yet");
      expect(reasonOf(noStateUlb)).toBe(ADMIN_NO_STATE_MESSAGE);
      expect(reasonOf(freeUlb)).toBeNull();
    });
  });
});
