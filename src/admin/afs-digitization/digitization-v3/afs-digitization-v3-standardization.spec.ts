import { Types } from 'mongoose';
import { DigitizationV3Statuses } from 'src/schemas/afs/enums';
import { AfsDigitizationV3Service } from './afs-digitization-v3.service';

const D = DigitizationV3Statuses;
const DOC_TYPES = ['bal_sheet', 'bal_sheet_schedules', 'inc_exp', 'inc_exp_schedules'];

const ulbA = new Types.ObjectId();
const ulbB = new Types.ObjectId();
const ulbC = new Types.ObjectId();

/** The annual account id every stubbed row carries */
const accountId = new Types.ObjectId();

const row = (ulb: Types.ObjectId, ulbName: string, pdfUrl: string | null = 'x.pdf') => ({
  _id: accountId,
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

  it('says which files exist and gives the row id, without signing any links; the Excel only once digitized', async () => {
    const statuses = Object.fromEntries(DOC_TYPES.map((d) => [d, allDigitized()]));
    statuses['bal_sheet'] = new Map([[ulbA, D.FAILED], [ulbB, D.DIGITIZED], [ulbC, D.DIGITIZED]]);
    const service = serviceWith(statuses);
    const sign = jest.fn();
    (service as any).fileTokenService = { signFileUrl: sign };
    const res = await service.listStandardization(query());
    const [a, b] = res.data;

    expect(b.id).toEqual(accountId);
    expect(b.documents.bal_sheet).toMatchObject({
      hasPdf: true,
      hasExcel: true,
      hasAfsPdf: false,
      hasAfsExcel: false,
    });
    // The paths are bucket keys, null when the file is absent (the Excel of a failed statement is not offered)
    expect(b.documents.bal_sheet).toMatchObject({ pdfUrl: 'x.pdf', excelUrl: 'out.xlsx', afsPdfUrl: null, afsExcelUrl: null });
    expect(a.documents.bal_sheet).toMatchObject({ hasPdf: true, hasExcel: false, pdfUrl: 'x.pdf', excelUrl: null });
    expect(JSON.stringify(res)).not.toMatch(/Signed|signature/);
    expect(sign).not.toHaveBeenCalled();
  });

  it('requires an audit type', async () => {
    const service = serviceWith({});
    await expect(service.listStandardization(query({ auditType: undefined }))).rejects.toThrow('auditType is required');
  });
});

describe('AfsDigitizationV3Service.getStandardizationFileUrl', () => {
  const year = new Types.ObjectId();
  const account = {
    ulb: ulbA,
    audited: { year, provisional_data: { bal_sheet: { pdf: { url: 'ulb.pdf' } } } },
  };

  /** `xl` is the afs_xl_files record found for the ULB, year, audit type and statement; null = none */
  function fetchService(found: object | null, xl: object | null = null) {
    const service = Object.create(AfsDigitizationV3Service.prototype) as any;
    const chain = (value: unknown) => ({ lean: () => ({ exec: async () => value }) });
    service.fileTokenService = { signFileUrl: (url: string) => `signed:${url}` };
    service.annualAccountModel = { findById: jest.fn(() => chain(found)) };
    service.afsExcelFileModel = { findOne: jest.fn(() => chain(xl)) };
    return service as AfsDigitizationV3Service & { afsExcelFileModel: { findOne: jest.Mock } };
  }

  const id = new Types.ObjectId().toString();

  it('signs the ULB PDF found through the annual account', async () => {
    const res = await fetchService(account).getStandardizationFileUrl(id, 'bal_sheet', 'pdf', 'audited');
    expect(res).toEqual({ url: 'signed:ulb.pdf' });
  });

  it('finds the Excel and the admin upload on the afs_xl_files record of the same ULB, year and statement', async () => {
    const xl = { ulbFile: { excelUrl: 'out.xlsx' }, afsFile: { pdfUrl: 'afs.pdf', excelUrl: 'afs.xlsx' } };
    const service = fetchService(account, xl);

    await expect(service.getStandardizationFileUrl(id, 'bal_sheet', 'excel', 'audited')).resolves.toEqual({ url: 'signed:out.xlsx' });
    await expect(service.getStandardizationFileUrl(id, 'bal_sheet', 'afsPdf', 'audited')).resolves.toEqual({ url: 'signed:afs.pdf' });
    await expect(service.getStandardizationFileUrl(id, 'bal_sheet', 'afsExcel', 'audited')).resolves.toEqual({ url: 'signed:afs.xlsx' });
    expect(service.afsExcelFileModel.findOne.mock.calls[0][0]).toEqual({
      ulb: ulbA,
      year,
      auditType: 'audited',
      docType: 'bal_sheet',
    });
  });

  it('answers not found when the account or the file is missing', async () => {
    await expect(fetchService(null).getStandardizationFileUrl(id, 'bal_sheet', 'pdf', 'audited')).rejects.toThrow('Annual account not found');
    await expect(fetchService(account, null).getStandardizationFileUrl(id, 'bal_sheet', 'excel', 'audited')).rejects.toThrow('File not found');
    await expect(fetchService(account).getStandardizationFileUrl(id, 'inc_exp', 'pdf', 'audited')).rejects.toThrow('File not found');
  });

  it('rejects an id, statement, file kind or audit type it does not know', async () => {
    const service = fetchService(account);
    await expect(service.getStandardizationFileUrl('nope', 'bal_sheet', 'pdf', 'audited')).rejects.toThrow('id must be a valid id');
    await expect(service.getStandardizationFileUrl(id, 'cash_flow', 'pdf', 'audited')).rejects.toThrow('docType must be one of');
    await expect(service.getStandardizationFileUrl(id, 'bal_sheet', 'zip', 'audited')).rejects.toThrow('kind must be one of');
    await expect(service.getStandardizationFileUrl(id, 'bal_sheet', 'pdf', 'bogus.field')).rejects.toThrow('auditType must be one of');
  });
});
