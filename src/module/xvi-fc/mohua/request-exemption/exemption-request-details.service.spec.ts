import { Types } from 'mongoose';
import { ExemptionRequestDetailsService, exemptionRequestKey } from './exemption-request-details.service';

const YEAR = new Types.ObjectId().toString();
const [ULB_A, ULB_B] = [new Types.ObjectId(), new Types.ObjectId()];
const LETTER_SUBMITTED = new Date('2026-12-10T10:00:00.000Z');
const BEFORE = new Date('2026-12-01T10:00:00.000Z');
const AFTER = new Date('2026-12-20T10:00:00.000Z');

const chain = <T>(value: T) => {
  const q = { select: () => q, sort: () => q, lean: () => q, exec: () => Promise.resolve(value) };
  return q;
};
const pdf = (name: string) => ({ originalName: name, path: `ulb/${name}` });
const entry = (formId: number, submittedAt: Date, text: string) => ({
  formId,
  submittedAt,
  supportingDetails: text,
  supportingFile: pdf(`${text}.pdf`),
});

describe('ExemptionRequestDetailsService', () => {
  let exemptionModel: { find: jest.Mock };
  let logModel: { find: jest.Mock };
  let formJson: { loadReasonOptions: jest.Mock };
  let service: ExemptionRequestDetailsService;

  const refs = (...pairs: [Types.ObjectId, number][]) => pairs.map(([ulb, formId]) => ({ ulbId: String(ulb), formId }));

  beforeEach(() => {
    exemptionModel = { find: jest.fn().mockReturnValue(chain([])) };
    logModel = { find: jest.fn().mockReturnValue(chain([])) };
    formJson = {
      loadReasonOptions: jest.fn().mockResolvedValue([
        { id: 23, label: 'Election / ULB constitution status' },
        { id: 31, label: 'Provisional Financial Statement' },
      ]),
    };
    service = new ExemptionRequestDetailsService(
      exemptionModel as never,
      logModel as never,
      formJson as never,
      { signFileUrlForSession: jest.fn((path: string, how: string) => `signed:${path}:${how}`) } as never,
    );
  });

  it('reads nothing when there is nothing to show', async () => {
    expect((await service.resolve(YEAR, [], LETTER_SUBMITTED)).size).toBe(0);
    expect(exemptionModel.find).not.toHaveBeenCalled();
    expect(formJson.loadReasonOptions).not.toHaveBeenCalled();
  });

  it("returns each ULB's own request per form, in one query, with a signed link", async () => {
    exemptionModel.find.mockReturnValue(
      chain([
        { ulb: ULB_A, data: [entry(23, BEFORE, 'A election'), entry(31, BEFORE, 'A accounts')] },
        { ulb: ULB_B, data: [entry(31, BEFORE, 'B accounts')] },
      ]),
    );

    const result = await service.resolve(YEAR, refs([ULB_A, 23], [ULB_A, 31], [ULB_B, 31], [ULB_B, 23]));

    expect(result.get(exemptionRequestKey(String(ULB_A), 23))).toEqual({
      ground: 'Election / ULB constitution status',
      details: 'A election',
      document: { name: 'A election.pdf', url: 'signed:ulb/A election.pdf:inline' },
    });
    expect(result.get(exemptionRequestKey(String(ULB_A), 31))?.details).toBe('A accounts');
    expect(result.get(exemptionRequestKey(String(ULB_B), 31))?.details).toBe('B accounts');
    // B never asked for form 23.
    expect(result.size).toBe(3);
    expect(exemptionModel.find).toHaveBeenCalledTimes(1);
    expect(exemptionModel.find).toHaveBeenCalledWith({
      ulb: { $in: [ULB_A, ULB_B] },
      year: new Types.ObjectId(YEAR),
    });
    expect(logModel.find).not.toHaveBeenCalled();
  });

  it('shows the request as filed when the letter was submitted, not one filed after a rejection', async () => {
    exemptionModel.find.mockReturnValue(
      chain([{ ulb: ULB_A, data: [entry(23, AFTER, 'second try'), entry(31, BEFORE, 'accounts')] }]),
    );
    logModel.find.mockReturnValue(
      chain([
        { ulb: ULB_A, formId: 23, snapshot: { supportingDetails: 'oldest', supportingFile: null } },
        { ulb: ULB_A, formId: 23, snapshot: { supportingDetails: 'first try', supportingFile: pdf('first.pdf') } },
      ]),
    );

    const atLetter = await service.resolve(YEAR, refs([ULB_A, 23], [ULB_A, 31]), LETTER_SUBMITTED);

    expect(atLetter.get(exemptionRequestKey(String(ULB_A), 23))).toMatchObject({
      details: 'first try',
      document: { name: 'first.pdf' },
    });
    expect(atLetter.get(exemptionRequestKey(String(ULB_A), 31))?.details).toBe('accounts');
    // Only the refiled one is looked up in the history.
    expect(logModel.find).toHaveBeenCalledTimes(1);
    expect(logModel.find).toHaveBeenCalledWith({
      ulb: { $in: [ULB_A] },
      year: new Types.ObjectId(YEAR),
      formId: { $in: [23] },
      action: 'SUBMITTED',
      createdAt: { $lte: LETTER_SUBMITTED },
    });

    // Without a date (the live ULB Eligibility page) it is the current request.
    const live = await service.resolve(YEAR, refs([ULB_A, 23]));
    expect(live.get(exemptionRequestKey(String(ULB_A), 23))?.details).toBe('second try');
  });

  it('skips the history when nothing was refiled, and shows nothing when the history is missing', async () => {
    exemptionModel.find.mockReturnValue(chain([{ ulb: ULB_A, data: [entry(23, BEFORE, 'first')] }]));
    expect((await service.resolve(YEAR, refs([ULB_A, 23]), LETTER_SUBMITTED)).size).toBe(1);
    expect(logModel.find).not.toHaveBeenCalled();

    exemptionModel.find.mockReturnValue(chain([{ ulb: ULB_A, data: [entry(23, AFTER, 'later')] }]));
    expect((await service.resolve(YEAR, refs([ULB_A, 23]), LETTER_SUBMITTED)).size).toBe(0);
  });

  it('falls back to form names when the grounds cannot be read, and allows a request with no document', async () => {
    formJson.loadReasonOptions.mockRejectedValue(new Error('no config'));
    exemptionModel.find.mockReturnValue(
      chain([
        {
          ulb: ULB_A,
          data: [
            { formId: 23, submittedAt: BEFORE, supportingDetails: 'x', supportingFile: null },
            entry(99, BEFORE, 'y'),
          ],
        },
      ]),
    );

    const result = await service.resolve(YEAR, refs([ULB_A, 23], [ULB_A, 99]));

    expect(result.get(exemptionRequestKey(String(ULB_A), 23))).toEqual({
      ground: 'Elected Body Status',
      details: 'x',
      document: null,
    });
    expect(result.get(exemptionRequestKey(String(ULB_A), 99))?.ground).toBe('Form 99');
  });
});
