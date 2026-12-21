import { Types } from 'mongoose';
import { FORM_STATUS } from 'src/common/constants/form-status.constants';
import { AnnualAccountWorkflowAdapter } from '../../ulb/annual_accounts/annual-account-workflow.adapter';
import { BankAccountWorkflowAdapter } from '../../ulb/bank-account/bank-account-workflow.adapter';
import { DurWorkflowAdapter } from '../../ulb/dur/dur-workflow.adapter';
import type { UlbFormRecord, UlbFormWorkflowAdapter } from './ulb-form-workflow.types';

/** Chainable stand-in for `logModel.find().sort().limit().session().lean().exec()`. */
function logModel(rows: unknown[]) {
  const chain = {
    sort: jest.fn(),
    limit: jest.fn(),
    session: jest.fn(),
    lean: jest.fn(),
    exec: jest.fn().mockResolvedValue(rows),
  };
  for (const k of ['sort', 'limit', 'session', 'lean'] as const) chain[k].mockReturnValue(chain);
  return { find: jest.fn().mockReturnValue(chain), chain };
}

const record = {
  _id: new Types.ObjectId(),
  ulb: new Types.ObjectId(),
  yearId: new Types.ObjectId(),
} as UlbFormRecord;
const createdAt = new Date('2026-12-01T10:00:00Z');

describe('ULB form adapters: historyLogs', () => {
  // [name, build, stored status, own filter, status as a number, stored undo marker]
  const cases: [string, (m: unknown) => UlbFormWorkflowAdapter, unknown, Record<string, unknown>, number, unknown][] = [
    [
      'Audited Annual Accounts',
      (m) => new AnnualAccountWorkflowAdapter('audited', {} as never, m as never, {} as never, {} as never),
      'RETURNED_BY_PMU',
      { ulb: record.ulb, designYear: record.yearId, section: 'auditedData' },
      FORM_STATUS.RETURNED_BY_PMU,
      'UNDO',
    ],
    [
      'PFMS Bank Account',
      (m) => new BankAccountWorkflowAdapter({} as never, m as never),
      FORM_STATUS.RETURNED_BY_PMU,
      { bankAccountId: record._id },
      FORM_STATUS.RETURNED_BY_PMU,
      FORM_STATUS.UNDO,
    ],
    [
      'DUR',
      (m) => new DurWorkflowAdapter({} as never, m as never),
      FORM_STATUS.RETURNED_BY_PMU,
      { durId: record._id },
      FORM_STATUS.RETURNED_BY_PMU,
      FORM_STATUS.UNDO,
    ],
  ];

  it.each(cases)('%s reads its own log rows, newest first, as numbers', async (_, build, stored, filter, status) => {
    const id = new Types.ObjectId();
    const model = logModel([
      { _id: id, toStatus: stored, actorStage: 'PMU', action: 'RETURNED', note: 'Fix it', createdAt },
    ]);
    const olderThan = { $or: [{ createdAt: { $lt: createdAt } }] };

    const rows = await build(model).historyLogs(record, { limit: 21, olderThan });

    expect(model.find).toHaveBeenCalledWith(
      { ...filter, ...olderThan },
      { toStatus: 1, actorStage: 1, action: 1, note: 1, createdAt: 1 },
    );
    expect(model.chain.sort).toHaveBeenCalledWith({ createdAt: -1, _id: -1 });
    expect(model.chain.limit).toHaveBeenCalledWith(21);
    expect(rows).toEqual([
      { _id: id, toStatus: status, actorStage: 'PMU', action: 'RETURNED', note: 'Fix it', createdAt },
    ]);
  });

  it.each(cases)('%s leaves out undo markers only when asked', async (_, build, _s, filter, _n, marker) => {
    const model = logModel([]);
    await build(model).historyLogs(record, { limit: 5, skipUndoMarkers: true });
    expect(model.find).toHaveBeenCalledWith({ ...filter, toStatus: { $ne: marker } }, expect.any(Object));
  });

  it('reads with no cursor filter and a null note when none was written', async () => {
    const model = logModel([{ _id: new Types.ObjectId(), toStatus: 3, actorStage: 'ULB', createdAt }]);
    const [row] = await new DurWorkflowAdapter({} as never, model as never).historyLogs(record, { limit: 1 });
    expect(model.find).toHaveBeenCalledWith({ durId: record._id }, expect.any(Object));
    expect(row.note).toBeNull();
  });
});
