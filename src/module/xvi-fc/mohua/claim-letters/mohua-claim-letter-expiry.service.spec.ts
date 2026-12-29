import { Types } from 'mongoose';
import { MohuaClaimLetterExpiryService } from './mohua-claim-letter-expiry.service';

function q<T>(result: T) {
  const chain: Record<string, jest.Mock> = {};
  for (const m of ['select', 'lean']) chain[m] = jest.fn().mockReturnValue(chain);
  chain['exec'] = jest.fn().mockResolvedValue(result);
  return chain;
}

const policy = {
  dateField: 'dateOfExpiry',
  appliesToValues: ['Constituted'],
  excludeEnded: true,
  flagWithin: '1w',
  filterWindows: ['1w', '1m'],
  skipRowStatuses: [5, 7],
};

describe('MohuaClaimLetterExpiryService', () => {
  const batch = {
    _id: new Types.ObjectId(),
    year: new Types.ObjectId(),
    submittedAt: new Date('2026-12-10T06:00:00Z'),
  };
  const ulb = () => new Types.ObjectId();
  const [endedAfter, endedBefore, ending, fine, exempted] = [ulb(), ulb(), ulb(), ulb(), ulb()];
  const rowIds = [new Types.ObjectId(), new Types.ObjectId(), new Types.ObjectId(), new Types.ObjectId()];

  let batchUlbModel: { find: jest.Mock };
  let eulbRowModel: { find: jest.Mock };
  let formJson: { loadExpiryPolicy: jest.Mock };
  let service: MohuaClaimLetterExpiryService;

  beforeEach(() => {
    jest.useFakeTimers({ now: new Date('2026-12-22T06:00:00.000Z'), doNotFake: ['nextTick', 'setImmediate'] });
    const passed = (rowDocumentId: Types.ObjectId) => [{ formId: 23, result: 'PASSED', rowDocumentId }];
    batchUlbModel = {
      find: jest.fn().mockReturnValue(
        q([
          { ulbId: endedAfter, eligibilitySources: passed(rowIds[0]) },
          { ulbId: endedBefore, eligibilitySources: passed(rowIds[1]) },
          { ulbId: ending, eligibilitySources: passed(rowIds[2]) },
          { ulbId: fine, eligibilitySources: passed(rowIds[3]) },
          { ulbId: exempted, eligibilitySources: [{ formId: 23, result: 'EXEMPTED', rowDocumentId: null }] },
        ]),
      ),
    };
    eulbRowModel = {
      find: jest.fn().mockReturnValue(
        q([
          { _id: rowIds[0], electedBodyStatus: 'Constituted', dateOfExpiry: new Date('2026-12-20T00:00:00Z') },
          { _id: rowIds[1], electedBodyStatus: 'Constituted', dateOfExpiry: new Date('2026-12-01T00:00:00Z') },
          { _id: rowIds[2], electedBodyStatus: 'Constituted', dateOfExpiry: new Date('2026-12-27T00:00:00Z') },
          { _id: rowIds[3], electedBodyStatus: 'Constituted', dateOfExpiry: new Date('2031-11-22T00:00:00Z') },
        ]),
      ),
    };
    formJson = { loadExpiryPolicy: jest.fn().mockResolvedValue(policy) };
    service = new MohuaClaimLetterExpiryService(batchUlbModel as never, eulbRowModel as never, formJson as never);
  });
  afterEach(() => jest.useRealTimers());

  it("flags each ULB's Elected Body term the letter passed on, in two reads, and says which ended after submit", async () => {
    const { expiry, byUlb } = await service.describe(batch);

    expect(batchUlbModel.find).toHaveBeenCalledTimes(1);
    expect(eulbRowModel.find).toHaveBeenCalledWith({ _id: { $in: rowIds } });
    expect(byUlb.get(String(endedAfter))).toMatchObject({
      state: 'ENDED',
      expiresOn: '2026-12-20',
      afterSubmission: true,
    });
    expect(byUlb.get(String(endedBefore))).toMatchObject({ state: 'ENDED', afterSubmission: false });
    expect(byUlb.get(String(ending))).toMatchObject({ state: 'FLAGGED', daysLeft: 5, afterSubmission: false });
    expect(byUlb.has(String(fine))).toBe(false);
    expect(byUlb.has(String(exempted))).toBe(false);
    expect(expiry).toMatchObject({ today: '2026-12-22', cutoff: '2026-12-29', flaggedCount: 3 });
    expect(expiry?.flaggedUlbIds).toEqual([String(endedAfter), String(endedBefore), String(ending)]);
  });

  it('uses the cutoff the SO picked', async () => {
    const { expiry, byUlb } = await service.describe(batch, '2032-01-01');
    expect(expiry?.cutoff).toBe('2032-01-01');
    expect(byUlb.get(String(fine))).toMatchObject({ state: 'FLAGGED' });
  });

  it('reads no rows when the letter relied on none', async () => {
    batchUlbModel.find.mockReturnValue(q([{ ulbId: exempted, eligibilitySources: [] }]));
    const { expiry } = await service.describe(batch);
    expect(eulbRowModel.find).not.toHaveBeenCalled();
    expect(expiry?.flaggedCount).toBe(0);
  });

  it('shows no flags on a letter past SO approval, and reads nothing for it', async () => {
    for (const currentFormStatus of [5, 7]) {
      const { expiry, byUlb } = await service.describe({ ...batch, currentFormStatus });
      expect(expiry).toBeNull();
      expect(byUlb.size).toBe(0);
    }
    expect(batchUlbModel.find).not.toHaveBeenCalled();
  });

  it('does not flag a row the SO already approved, even on a letter still under review', async () => {
    eulbRowModel.find.mockReturnValue(
      q([
        {
          _id: rowIds[0],
          electedBodyStatus: 'Constituted',
          dateOfExpiry: new Date('2026-12-20T00:00:00Z'),
          rowStatus: 5,
        },
      ]),
    );
    const { expiry } = await service.describe({ ...batch, currentFormStatus: 15 });
    expect(expiry?.flaggedCount).toBe(0);
  });
});
