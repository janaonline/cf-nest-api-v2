import { Types } from 'mongoose';
import { AutoExemptionDetailsService } from './auto-exemption-details.service';

const [ULB_A, ULB_B, ULB_C] = [new Types.ObjectId(), new Types.ObjectId(), new Types.ObjectId()];

const chain = <T>(value: T) => {
  const q = { select: () => q, lean: () => q, exec: () => Promise.resolve(value) };
  return q;
};
const ulb = (_id: Types.ObjectId, overrides = {}) => ({
  _id,
  dateOfConstitution: new Date('2025-12-13T00:00:00.000Z'),
  gazetteNotificationNumber: '462',
  gazetteNotificationFile: { originalName: 'Gaz. No. 462.pdf', name: '', path: 'ulb/gazette-notifications/462.pdf' },
  ...overrides,
});

describe('AutoExemptionDetailsService', () => {
  let ulbModel: { find: jest.Mock };
  let service: AutoExemptionDetailsService;

  beforeEach(() => {
    ulbModel = { find: jest.fn().mockReturnValue(chain([])) };
    service = new AutoExemptionDetailsService(
      ulbModel as never,
      { signFileUrlForSession: jest.fn((path: string, how: string) => `signed:${path}:${how}`) } as never,
    );
  });

  it('reads nothing when no ULB is automatically exempt', async () => {
    expect((await service.resolve([])).size).toBe(0);
    expect((await service.resolve([{ ulbId: String(ULB_A), formIds: [] }])).size).toBe(0);
    expect(ulbModel.find).not.toHaveBeenCalled();
  });

  it("returns each exempt ULB's gazette and forms in one query, named as on the admin approval screen", async () => {
    ulbModel.find.mockReturnValue(chain([ulb(ULB_B, { gazetteNotificationNumber: ' 209/2024 ' }), ulb(ULB_A)]));

    const result = await service.resolve([
      // Any order, and a form listed twice, reads the same on both pages.
      { ulbId: String(ULB_A), formIds: [36, 30, 36] },
      { ulbId: String(ULB_B), formIds: [32, 31] },
      { ulbId: String(ULB_C), formIds: [] },
    ]);

    expect([...result.keys()]).toEqual([String(ULB_A), String(ULB_B)]);
    expect(result.get(String(ULB_A))).toEqual({
      constitutedOn: '2025-12-13T00:00:00.000Z',
      gazetteNumber: '462',
      forms: ['Audited Financial Statements', 'DUR'],
      document: { name: 'Gaz. No. 462.pdf', url: 'signed:ulb/gazette-notifications/462.pdf:inline' },
    });
    expect(result.get(String(ULB_B))).toMatchObject({
      gazetteNumber: '209/2024',
      forms: ['Provisional Financial Statements', 'SLB'],
    });
    expect(ulbModel.find).toHaveBeenCalledTimes(1);
    expect(ulbModel.find).toHaveBeenCalledWith({ _id: { $in: [ULB_A, ULB_B] } });
  });

  it('still lists the forms when the date, number or file is missing, or the ULB is gone', async () => {
    ulbModel.find.mockReturnValue(
      chain([
        ulb(ULB_A, { dateOfConstitution: null, gazetteNotificationNumber: '', gazetteNotificationFile: null }),
        ulb(ULB_B, { gazetteNotificationFile: { originalName: 'no path.pdf' } }),
      ]),
    );

    const result = await service.resolve([ULB_A, ULB_B, ULB_C].map((id) => ({ ulbId: String(id), formIds: [36] })));

    const empty = { constitutedOn: null, gazetteNumber: null, forms: ['DUR'], document: null };
    expect(result.get(String(ULB_A))).toEqual(empty);
    expect(result.get(String(ULB_B))?.document).toBeNull();
    expect(result.get(String(ULB_C))).toEqual(empty);
  });

  it('reads a file saved in the older shape, and names one that has no name', async () => {
    ulbModel.find.mockReturnValue(
      chain([
        ulb(ULB_A, { gazetteNotificationFile: { fileName: 'old.pdf', fileUrl: 'ulb/old.pdf' } }),
        ulb(ULB_B, { gazetteNotificationFile: { path: 'ulb/unnamed.pdf' } }),
      ]),
    );

    const result = await service.resolve([ULB_A, ULB_B].map((id) => ({ ulbId: String(id), formIds: [30] })));

    expect(result.get(String(ULB_A))?.document).toEqual({ name: 'old.pdf', url: 'signed:ulb/old.pdf:inline' });
    expect(result.get(String(ULB_B))?.document?.name).toBe('Gazette notification');
  });
});
