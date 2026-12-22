import { Types } from 'mongoose';
import { DigitizationV3Statuses } from 'src/schemas/afs/enums';
import { AfsDigitizationV3Service } from './afs-digitization-v3.service';

const D = DigitizationV3Statuses;
const DOC_TYPES = ['bal_sheet', 'bal_sheet_schedules', 'inc_exp', 'inc_exp_schedules'];

const ulbA = new Types.ObjectId();
const ulbB = new Types.ObjectId();
const ulbC = new Types.ObjectId();

const row = (ulb: Types.ObjectId, ulbName: string, pdfUrl: string | null = 'x.pdf') => ({
  _id: null,
  ulb,
  ulbName,
  ulbCode: ulbName,
  stateId: new Types.ObjectId(),
  stateName: 'State',
  pdfUrl,
  pdfPageCount: null,
  pdfSizeBytes: null,
  isDuplicate: false,
});

/** A service whose per-statement selection is stubbed: `statuses[docType][ulb]` is that ULB's record status */
function serviceWith(statuses: Record<string, Map<Types.ObjectId, DigitizationV3Statuses>>) {
  const service = Object.create(AfsDigitizationV3Service.prototype) as any;
  service.fileTokenService = { signFileUrl: (url: string) => `signed:${url}` };
  service.loadSelection = jest.fn(async ({ docType }: { docType: string }) => {
    const map = statuses[docType];
    return {
      rows: [row(ulbC, 'C'), row(ulbA, 'A'), row(ulbB, 'B')],
      records: new Map([...map].map(([ulb, status]) => [ulb.toString(), { status, excelUrl: 'out.xlsx' }])),
      afsPdfs: new Map(),
      afsRecords: new Map(),
    };
  });
  return service as AfsDigitizationV3Service & { loadSelection: jest.Mock };
}

const allDigitized = () => new Map([[ulbA, D.DIGITIZED], [ulbB, D.DIGITIZED], [ulbC, D.DIGITIZED]]);

const query = (extra: object = {}) =>
  ({ yearId: new Types.ObjectId().toString(), auditType: 'audited', page: 1, limit: 100, ...extra }) as any;

describe('AfsDigitizationV3Service.listStandardization', () => {
  it('groups the four statements into one row per ULB, sorted by name', async () => {
    const service = serviceWith(Object.fromEntries(DOC_TYPES.map((d) => [d, allDigitized()])));
    const res = await service.listStandardization(query());

    expect(service.loadSelection).toHaveBeenCalledTimes(4);
    expect(res.data.map((r) => r.ulbName)).toEqual(['A', 'B', 'C']);
    expect(Object.keys(res.data[0].documents)).toEqual(DOC_TYPES);
    expect(res.totalCount).toBe(3);
  });

  it('is eligible only when all four statements are digitized', async () => {
    const statuses = Object.fromEntries(DOC_TYPES.map((d) => [d, allDigitized()]));
    statuses['inc_exp'] = new Map([[ulbA, D.DIGITIZED], [ulbB, D.FAILED], [ulbC, D.DIGITIZED]]);
    statuses['bal_sheet'] = new Map([[ulbA, D.DIGITIZED], [ulbB, D.DIGITIZED], [ulbC, D.QUEUED]]);
    const res = await serviceWith(statuses).listStandardization(query());

    expect(Object.fromEntries(res.data.map((r) => [r.ulbName, r.eligible]))).toEqual({ A: true, B: false, C: false });
    expect(res.metrics).toEqual({ total: 3, eligible: 1, notEligible: 2 });
  });

  it('treats a statement with no record as not digitized', async () => {
    const statuses = Object.fromEntries(DOC_TYPES.map((d) => [d, allDigitized()]));
    statuses['inc_exp_schedules'] = new Map([[ulbA, D.DIGITIZED]]); // B and C have no record
    const res = await serviceWith(statuses).listStandardization(query());
    const b = res.data.find((r) => r.ulbName === 'B');

    expect(b?.eligible).toBe(false);
    expect(b?.documents.inc_exp_schedules.status).toBe(D.NOT_DIGITIZED);
  });

  it('filters by eligibility and pages by ULB after grouping', async () => {
    const statuses = Object.fromEntries(DOC_TYPES.map((d) => [d, allDigitized()]));
    statuses['bal_sheet'] = new Map([[ulbA, D.FAILED], [ulbB, D.DIGITIZED], [ulbC, D.DIGITIZED]]);
    const service = serviceWith(statuses);

    const eligible = await service.listStandardization(query({ eligibility: 'eligible' }));
    expect(eligible.data.map((r) => r.ulbName)).toEqual(['B', 'C']);
    expect(eligible.metrics.total).toBe(3); // metrics ignore the eligibility filter

    const page2 = await service.listStandardization(query({ page: 2, limit: 2 }));
    expect(page2.data.map((r) => r.ulbName)).toEqual(['C']);
    expect(page2.totalCount).toBe(3);
  });

  it('returns the PDF and Excel paths, with signed links; the Excel only once digitized', async () => {
    const statuses = Object.fromEntries(DOC_TYPES.map((d) => [d, allDigitized()]));
    statuses['bal_sheet'] = new Map([[ulbA, D.FAILED], [ulbB, D.DIGITIZED], [ulbC, D.DIGITIZED]]);
    const res = await serviceWith(statuses).listStandardization(query());
    const [a, b] = res.data;

    expect(b.documents.bal_sheet).toMatchObject({
      pdfUrl: 'x.pdf',
      pdfUrlSigned: 'signed:x.pdf',
      excelUrl: 'out.xlsx',
      excelUrlSigned: 'signed:out.xlsx',
      afsPdfUrl: null,
      afsExcelUrlSigned: null,
    });
    expect(a.documents.bal_sheet).toMatchObject({ pdfUrl: 'x.pdf', excelUrl: null, excelUrlSigned: null });
  });

  it('requires an audit type', async () => {
    const service = serviceWith({});
    await expect(service.listStandardization(query({ auditType: undefined }))).rejects.toThrow('auditType is required');
  });
});
