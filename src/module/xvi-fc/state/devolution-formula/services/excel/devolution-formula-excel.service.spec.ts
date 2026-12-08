import { Test, TestingModule } from '@nestjs/testing';
import { getModelToken } from '@nestjs/mongoose';
import { MongoServerError } from 'mongodb';
import { Types } from 'mongoose';
import * as XLSX from 'xlsx';
import { DevolutionFormulaExcelService } from './devolution-formula-excel.service';
import { DF_ERROR_EXCEL_HEADERS, DF_TEMPLATE_HEADERS } from '../../constants/devolution-formula.constants';
import { DevolutionFormulaValidator } from '../../validators/devolution-formula.validator';
import { DevolutionFormulaForm } from 'src/schemas/xvi-fc/state/devolution-formula-form.schema';
import { DevolutionFormulaRow } from 'src/schemas/xvi-fc/state/devolution-formula-row.schema';
import { DevolutionFormulaFormHistory } from 'src/schemas/xvi-fc/state/devolution-formula-form-history.schema';
import { Ulb } from 'src/schemas/ulb.schema';
import { ClaimLetterUlbLock } from 'src/schemas/xvi-fc/state/claim-letter-ulb-lock.schema';
import { S3Service } from 'src/core/s3/s3.service';
import { ExcelService } from 'src/services/excel/excel.service';
import { FileTokenService } from 'src/core/file-token/file-token.service';
import { FileUrlNormalizerService } from 'src/module/xvi-fc/common/services/file-url-normalizer.service';
import { FileInfoNormalizerService } from 'src/module/xvi-fc/common/services/file-info-normalizer.service';
import { DevolutionFormulaService } from '../main/devolution-formula.service';
import { DfFormJsonConfigService } from '../form-json/devolution-formula-form-json.service';
import { FORM_STATUS, FormHistoryAction } from 'src/common/constants/form-status.constants';
import { Scope, UserRole, AccessLevel } from 'src/module/auth/enum/roles-xvi-fc.enum';
import { UlbEligibilityService } from 'src/module/ulb-eligibility/ulb-eligibility.service';
import type { AuthUser } from 'src/module/auth/auth-user.interface';

// ─── Helpers ─────────────────────────────────────────────────────────────────

function q<T>(value: T) {
  const chain: Record<string, unknown> = {};
  for (const m of ['lean', 'select', 'sort', 'skip', 'limit', 'populate', 'session']) {
    chain[m] = jest.fn().mockReturnValue(chain);
  }
  chain['exec'] = jest.fn().mockResolvedValue(value);
  chain['then'] = (onFulfilled: (v: T) => unknown, onRejected?: (e: unknown) => unknown) =>
    Promise.resolve(value).then(onFulfilled, onRejected);
  chain['catch'] = (onRejected: (e: unknown) => unknown) => Promise.resolve(value).catch(onRejected);
  chain['finally'] = (onFinally: () => void) => Promise.resolve(value).finally(onFinally);
  return chain;
}

/** No ULB of the installment is in a claim letter unless a test says so (claim-letter ADR 0009). */
const mockClaimLetterUlbLockModel = { countDocuments: jest.fn(() => q(0)) };

const EXCEL_HEADERS = [
  'Census Code',
  'ULB Name',
  'Total Grant Allocation',
  'Installment 1 Amount',
  'Installment 2 Amount',
  'Allocation Formula',
];

function makeXlsxBuffer(dataRows: unknown[][]): Buffer {
  return makeXlsxBufferWithHeaders(EXCEL_HEADERS, dataRows);
}

function makeXlsxBufferWithHeaders(headers: string[], dataRows: unknown[][]): Buffer {
  const wb = XLSX.utils.book_new();
  const ws = XLSX.utils.aoa_to_sheet([headers, ...dataRows]);
  XLSX.utils.book_append_sheet(wb, ws, 'Sheet1');
  return XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' }) as Buffer;
}

// ─── Fixtures ─────────────────────────────────────────────────────────────────

const YEAR_ID = '606aafc14dff55e6c075d3ec';

const stateOid = new Types.ObjectId();
const yearOid = new Types.ObjectId(YEAR_ID);
const formOid = new Types.ObjectId();
const ulbOid = new Types.ObjectId();
const allocOid = new Types.ObjectId();

const adminUser: AuthUser = {
  _id: new Types.ObjectId().toString(),
  role: UserRole.ADMIN,
  scope: Scope.ADMIN,
  accessLevel: AccessLevel.ADMIN,
  state: null,
};

const mockGrantAlloc = { _id: allocOid, basic: 400_000, performance: 100_000 };

const mockExistingForm = {
  _id: formOid,
  state: stateOid,
  year: yearOid,
  installment: 1,
  currentFormStatus: FORM_STATUS.IN_PROGRESS,
  validationStatus: 'INVALID',
  activeDatasetVersion: 1,
  excelRowCount: 2,
  errorRowCount: 1,
  totalMoHUAAllocation: 500_000,
  totalAllocatedSum: 300_000,
  excelFile: {
    originalName: 'test.xlsx',
    path: 'state/path/test.xlsx',
    mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    sizeKb: 1,
    createdAt: '2026-01-01T00:00:00.000Z',
  },
  errorExcelFile: {
    originalName: 'errors.xlsx',
    path: 'state/path/errors.xlsx',
    mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    sizeKb: 0.5,
    createdAt: '2026-01-01T00:00:00.000Z',
  },
};

const mockActiveRows = [
  {
    _id: new Types.ObjectId(),
    rowNumber: 1,
    ulbId: ulbOid,
    censusCode: 'C001',
    sbCode: '',
    ulbName: 'Alpha City',
    totalGrantAllocation: 300_000,
    installment1Amount: 200_000,
    installment2Amount: 100_000,
    devolutionFormula: 'population',
    validationStatus: 'VALID',
    validationErrors: [],
  },
  {
    _id: new Types.ObjectId(),
    rowNumber: 2,
    ulbId: null,
    censusCode: 'UNKNOWN',
    sbCode: '',
    ulbName: 'Ghost City',
    totalGrantAllocation: 200_000,
    installment1Amount: 100_000,
    installment2Amount: 100_000,
    devolutionFormula: 'area',
    validationStatus: 'INVALID',
    validationErrors: [{ field: 'censusCode', code: 'unknownUlb', message: 'ULB not found.' }],
  },
];

const mockDbUlbs = [{ _id: ulbOid, name: 'Alpha City', censusCode: 'C001', sbCode: '' }];

// DB-driven field config — single source of truth for excelFile's allowed types/size and
// devolutionFormula's max length, replacing what used to be hardcoded DF_* constants.
const mockDfTypedFields = [
  {
    fieldTypes: ['DF_MAIN_FORM_FIELDS'],
    formFieldType: 'file',
    key: 'excelFile',
    label: 'Upload Devolution Formula Excel',
    allowedFileTypes: ['xlsx', 'xls'],
    maxFileSize: 20,
    validations: [{ name: 'required', validator: null, message: 'Excel file is required.' }],
  },
  {
    fieldTypes: ['DF_ROW_EDIT_FIELDS'],
    formFieldType: 'text',
    key: 'devolutionFormula',
    label: 'Devolution Formula',
    validations: [
      { name: 'required', validator: null, message: 'Devolution Formula is required.' },
      { name: 'maxlength', validator: 250, message: 'Devolution Formula cannot exceed 250 characters.' },
    ],
  },
];

// ─── Transaction session mock ────────────────────────────────────────────────
// commitTransaction/abortTransaction/endSession resolve permanently at creation time —
// jest.clearAllMocks() only clears call history, it does not remove mockResolvedValue.

const mockSession = {
  startTransaction: jest.fn(),
  commitTransaction: jest.fn().mockResolvedValue(undefined),
  abortTransaction: jest.fn().mockResolvedValue(undefined),
  endSession: jest.fn().mockResolvedValue(undefined),
};

/** Builds the `findOneAndUpdate` upsert result for the atomic version-allocation call. */
function mockUpsertedForm(overrides: { _id?: Types.ObjectId; activeDatasetVersion: number }) {
  return q({ _id: overrides._id ?? formOid, activeDatasetVersion: overrides.activeDatasetVersion });
}

// ─── Model mocks ──────────────────────────────────────────────────────────────

const mockFormModel = {
  findOne: jest.fn(),
  findById: jest.fn(),
  findByIdAndUpdate: jest.fn(),
  findOneAndUpdate: jest.fn(),
  create: jest.fn(),
  db: { startSession: jest.fn().mockResolvedValue(mockSession) },
};

const mockRowModel = {
  find: jest.fn(),
  insertMany: jest.fn(),
  findByIdAndUpdate: jest.fn(),
  updateMany: jest.fn(),
  deleteMany: jest.fn(),
  countDocuments: jest.fn(),
  bulkWrite: jest.fn(),
  // No row is frozen by a claim letter unless a test says so (survives clearAllMocks).
  exists: jest.fn().mockReturnValue({ exec: () => Promise.resolve(null) }),
};

const mockHistoryModel = { create: jest.fn().mockResolvedValue(undefined) };

const mockUlbModel = { find: jest.fn() };
const mockUlbEligibilityService = {
  getEligibleUlbFilter: jest
    .fn()
    .mockImplementation((stateOid: unknown) => Promise.resolve({ state: stateOid, isActive: true })),
};

// ─── Service mocks ────────────────────────────────────────────────────────────

const mockS3Service = { getBuffer: jest.fn(), uploadPublic: jest.fn(), uploadPrivate: jest.fn() };
const mockExcelService = { generateExcel: jest.fn().mockResolvedValue(Buffer.from('')) };
const mockFileTokenService = { signFileUrl: jest.fn((url: string) => `signed::${url}`) };
const mockFileUrlNormalizer = { toRawStoragePath: jest.fn((url: string) => url) };
const mockDfService = {
  resolveGrantAllocation: jest.fn(),
  // ULBs a claim letter holds: none unless a test says otherwise.
  findClaimHeldUlbIds: jest.fn().mockResolvedValue(new Set<string>()),
};
const mockDfFormJsonConfig = { loadFields: jest.fn() };

// ─── 1 · Safe dataset replace ────────────────────────────────────────────────

describe('DevolutionFormulaExcelService — safe dataset replace', () => {
  let service: DevolutionFormulaExcelService;

  beforeEach(async () => {
    jest.clearAllMocks();
    mockDfFormJsonConfig.loadFields.mockResolvedValue(mockDfTypedFields);

    mockDfService.resolveGrantAllocation.mockResolvedValue(mockGrantAlloc);
    mockUlbModel.find.mockReturnValue(q(mockDbUlbs));
    mockFormModel.findByIdAndUpdate.mockReturnValue(q(null));
    mockFormModel.findOneAndUpdate.mockReturnValue(mockUpsertedForm({ activeDatasetVersion: 2 }));

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        DevolutionFormulaExcelService,
        DevolutionFormulaValidator,
        { provide: getModelToken(DevolutionFormulaForm.name), useValue: mockFormModel },
        { provide: getModelToken(DevolutionFormulaRow.name), useValue: mockRowModel },
        { provide: getModelToken(DevolutionFormulaFormHistory.name), useValue: mockHistoryModel },
        { provide: getModelToken(Ulb.name), useValue: mockUlbModel },
        { provide: getModelToken(ClaimLetterUlbLock.name), useValue: mockClaimLetterUlbLockModel },
        { provide: UlbEligibilityService, useValue: mockUlbEligibilityService },
        { provide: S3Service, useValue: mockS3Service },
        { provide: ExcelService, useValue: mockExcelService },
        { provide: FileTokenService, useValue: mockFileTokenService },
        { provide: FileUrlNormalizerService, useValue: mockFileUrlNormalizer },
        FileInfoNormalizerService,
        { provide: DevolutionFormulaService, useValue: mockDfService },
        { provide: DfFormJsonConfigService, useValue: mockDfFormJsonConfig },
      ],
    }).compile();

    service = module.get<DevolutionFormulaExcelService>(DevolutionFormulaExcelService);
  });

  describe('re-checks inside the replace transaction, since the file is read after the first checks', () => {
    const upload = () =>
      service.validateExcel(
        {
          stateId: stateOid.toString(),
          yearId: YEAR_ID,
          installment: 1,
          excelFile: {
            originalName: 'test.xlsx',
            path: 'state/path/test.xlsx',
            mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
            sizeKb: 1,
            createdAt: '2026-01-01T00:00:00.000Z',
          },
        },
        adminUser,
      );

    beforeEach(() => {
      mockS3Service.getBuffer.mockResolvedValue(
        makeXlsxBuffer([['C001', 'Alpha City', 500_000, 300_000, 200_000, 'population']]),
      );
    });

    it('refuses, replacing nothing, when the form was submitted meanwhile', async () => {
      const read = q(mockExistingForm);
      // Only the read inside the transaction carries the session: there the form is already with PMU (13).
      (read['session'] as jest.Mock).mockReturnValue(q({ currentFormStatus: FORM_STATUS.UNDER_REVIEW_BY_PMU }));
      mockFormModel.findOne.mockReturnValue(read);

      await expect(upload()).rejects.toThrow();

      expect(mockFormModel.findOneAndUpdate).not.toHaveBeenCalled();
      expect(mockSession.abortTransaction).toHaveBeenCalled();
    });

    it('refuses, replacing nothing, when a claim letter locked a ULB meanwhile', async () => {
      mockFormModel.findOne.mockReturnValue(q(mockExistingForm));
      mockClaimLetterUlbLockModel.countDocuments.mockReturnValueOnce(q(0)).mockReturnValueOnce(q(1));

      await expect(upload()).rejects.toMatchObject({
        response: expect.objectContaining({
          errors: { excelFile: [expect.objectContaining({ code: 'ulbsInClaimLetters' })] },
        }) as unknown,
      });

      expect(mockFormModel.findOneAndUpdate).not.toHaveBeenCalled();
      expect(mockSession.abortTransaction).toHaveBeenCalled();
    });
  });

  it('aborts the transaction (no commit, no manual reactivation) when insertMany fails on an existing form', async () => {
    const insertError = new Error('insertMany failed');
    mockFormModel.findOne.mockReturnValue(q(mockExistingForm));
    mockFormModel.findOneAndUpdate.mockReturnValue(mockUpsertedForm({ activeDatasetVersion: 2 }));
    mockRowModel.updateMany.mockReturnValue(q({ modifiedCount: 2 }));
    mockRowModel.insertMany.mockRejectedValue(insertError);
    mockRowModel.deleteMany.mockReturnValue(q(null));

    const buffer = makeXlsxBuffer([['C001', 'Alpha City', 500_000, 300_000, 200_000, 'population']]);
    mockS3Service.getBuffer.mockResolvedValue(buffer);

    await expect(
      service.validateExcel(
        {
          stateId: stateOid.toString(),
          yearId: YEAR_ID,
          installment: 1,
          excelFile: {
            originalName: 'test.xlsx',
            path: 'state/path/test.xlsx',
            mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
            sizeKb: 1,
            createdAt: '2026-01-01T00:00:00.000Z',
          },
        },
        adminUser,
      ),
    ).rejects.toThrow();

    // Deactivation must have been attempted inside the transaction (old rows set isActive: false)
    const deactivateCalls = mockRowModel.updateMany.mock.calls as unknown[][][];
    expect(deactivateCalls.some((c) => (c[1] as Record<string, unknown>)?.['$set'] !== undefined)).toBe(true);

    // Transaction abort replaces the old manual rollback — no reactivation call is issued.
    const reactivateCalls = deactivateCalls.filter(
      (c) => ((c[1] as Record<string, unknown>)?.['$set'] as Record<string, unknown>)?.['isActive'] === true,
    );
    expect(reactivateCalls.length).toBe(0);
    expect(mockRowModel.deleteMany).not.toHaveBeenCalled();

    expect(mockSession.abortTransaction).toHaveBeenCalled();
    expect(mockSession.commitTransaction).not.toHaveBeenCalled();
    expect(mockSession.endSession).toHaveBeenCalled();
  });

  it('aborts the transaction (no orphan cleanup needed) when insertMany fails on a brand-new form', async () => {
    // No existing form doc
    mockFormModel.findOne.mockReturnValue(q(null));
    mockFormModel.findOneAndUpdate.mockReturnValue(mockUpsertedForm({ activeDatasetVersion: 1 }));
    mockRowModel.insertMany.mockRejectedValue(new Error('DB write failed'));
    mockRowModel.deleteMany.mockReturnValue(q(null));

    const buffer = makeXlsxBuffer([['C001', 'Alpha City', 500_000, 300_000, 200_000, 'population']]);
    mockS3Service.getBuffer.mockResolvedValue(buffer);

    await expect(
      service.validateExcel(
        {
          stateId: stateOid.toString(),
          yearId: YEAR_ID,
          installment: 1,
          excelFile: {
            originalName: 'test.xlsx',
            path: 'state/path/test.xlsx',
            mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
            sizeKb: 1,
            createdAt: '2026-01-01T00:00:00.000Z',
          },
        },
        adminUser,
      ),
    ).rejects.toThrow();

    // No prior version to deactivate on a brand-new form
    expect(mockRowModel.updateMany).not.toHaveBeenCalled();
    // No manual orphan cleanup — transaction abort undoes the upsert + insert atomically
    expect(mockRowModel.deleteMany).not.toHaveBeenCalled();

    expect(mockSession.abortTransaction).toHaveBeenCalled();
    expect(mockSession.commitTransaction).not.toHaveBeenCalled();
  });

  it('deletes old-version rows inside the transaction, before commit, on a successful replacement', async () => {
    mockFormModel.findOne.mockReturnValue(q(mockExistingForm));
    mockFormModel.findOneAndUpdate.mockReturnValue(mockUpsertedForm({ activeDatasetVersion: 2 }));
    mockRowModel.updateMany.mockReturnValue(q({ modifiedCount: 2 }));
    mockRowModel.insertMany.mockResolvedValue([]);
    mockFormModel.findByIdAndUpdate.mockReturnValue(q(null));
    mockRowModel.deleteMany.mockReturnValue(q(null));

    const buffer = makeXlsxBuffer([['C001', 'Alpha City', 500_000, 300_000, 200_000, 'population']]);
    mockS3Service.getBuffer.mockResolvedValue(buffer);

    await service.validateExcel(
      {
        stateId: stateOid.toString(),
        yearId: YEAR_ID,
        installment: 1,
        excelFile: {
          originalName: 'test.xlsx',
          path: 'state/path/test.xlsx',
          mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
          sizeKb: 1,
          createdAt: '2026-01-01T00:00:00.000Z',
        },
      },
      adminUser,
    );

    // deleteMany for the old version (currentVersion = 1) must have been called
    const deleteCalls = mockRowModel.deleteMany.mock.calls as unknown[][][];
    const oldVersionDelete = deleteCalls.find(
      (c) => (c[0] as Record<string, unknown>)?.['datasetVersion'] === mockExistingForm.activeDatasetVersion,
    );
    expect(oldVersionDelete).toBeDefined();

    // ...and it must have happened before the transaction committed, not fire-and-forget after.
    const deleteOrder = mockRowModel.deleteMany.mock.invocationCallOrder[0];
    const commitOrder = mockSession.commitTransaction.mock.invocationCallOrder[0];
    expect(deleteOrder).toBeLessThan(commitOrder);
  });

  // ─── form history logging (the real transition happens here, not in saveDraft) ─────────────

  it("logs a CREATE_DRAFT history row on a brand-new form's first validateExcel call, inside the transaction", async () => {
    mockFormModel.findOne.mockReturnValue(q(null)); // brand-new form
    mockFormModel.findOneAndUpdate.mockReturnValue(mockUpsertedForm({ activeDatasetVersion: 1 }));
    mockRowModel.insertMany.mockResolvedValue([]);
    mockFormModel.findByIdAndUpdate.mockReturnValue(q(null));
    mockRowModel.deleteMany.mockReturnValue(q(null));

    const buffer = makeXlsxBuffer([['C001', 'Alpha City', 500_000, 300_000, 200_000, 'population']]);
    mockS3Service.getBuffer.mockResolvedValue(buffer);

    await service.validateExcel(
      {
        stateId: stateOid.toString(),
        yearId: YEAR_ID,
        installment: 1,
        excelFile: {
          originalName: 'test.xlsx',
          path: 'state/path/test.xlsx',
          mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
          sizeKb: 1,
          createdAt: '2026-01-01T00:00:00.000Z',
        },
      },
      adminUser,
      '1.2.3.4',
      'jest-agent',
    );

    expect(mockHistoryModel.create).toHaveBeenCalledWith(
      [
        expect.objectContaining({
          action: FormHistoryAction.CREATE_DRAFT,
          fromStatus: FORM_STATUS.NOT_STARTED,
          toStatus: FORM_STATUS.IN_PROGRESS,
          ip: '1.2.3.4',
          userAgent: 'jest-agent',
        }),
      ],
      { session: mockSession },
    );
  });

  it('writes no history row when the form is already IN_PROGRESS (re-upload while still a draft)', async () => {
    mockFormModel.findOne.mockReturnValue(q(mockExistingForm)); // already IN_PROGRESS
    mockFormModel.findOneAndUpdate.mockReturnValue(mockUpsertedForm({ activeDatasetVersion: 2 }));
    mockRowModel.updateMany.mockReturnValue(q({ modifiedCount: 2 }));
    mockRowModel.insertMany.mockResolvedValue([]);
    mockFormModel.findByIdAndUpdate.mockReturnValue(q(null));
    mockRowModel.deleteMany.mockReturnValue(q(null));

    const buffer = makeXlsxBuffer([['C001', 'Alpha City', 500_000, 300_000, 200_000, 'population']]);
    mockS3Service.getBuffer.mockResolvedValue(buffer);

    await service.validateExcel(
      {
        stateId: stateOid.toString(),
        yearId: YEAR_ID,
        installment: 1,
        excelFile: {
          originalName: 'test.xlsx',
          path: 'state/path/test.xlsx',
          mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
          sizeKb: 1,
          createdAt: '2026-01-01T00:00:00.000Z',
        },
      },
      adminUser,
    );

    expect(mockHistoryModel.create).not.toHaveBeenCalled();
  });

  // Whole Rupees only — a fractional cell is rejected outright, not rounded.
  it('rejects a fractional Excel cell value rather than accepting or rounding it', async () => {
    mockFormModel.findOne.mockReturnValue(q(mockExistingForm));
    mockFormModel.findOneAndUpdate.mockReturnValue(mockUpsertedForm({ activeDatasetVersion: 2 }));
    mockRowModel.updateMany.mockReturnValue(q({ modifiedCount: 2 }));
    mockRowModel.insertMany.mockResolvedValue([]);
    mockFormModel.findByIdAndUpdate.mockReturnValue(q(null));
    mockRowModel.deleteMany.mockReturnValue(q(null));
    mockDfService.resolveGrantAllocation.mockResolvedValue({ _id: allocOid, basic: 141_792_453, performance: 0 });

    const buffer = makeXlsxBuffer([['C001', 'Alpha City', 141_792_452.83, 141_792_452.83, 0, 'population']]);
    mockS3Service.getBuffer.mockResolvedValue(buffer);

    await service.validateExcel(
      {
        stateId: stateOid.toString(),
        yearId: YEAR_ID,
        installment: 1,
        excelFile: {
          originalName: 'test.xlsx',
          path: 'state/path/test.xlsx',
          mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
          sizeKb: 1,
          createdAt: '2026-01-01T00:00:00.000Z',
        },
      },
      adminUser,
    );

    const insertCalls = mockRowModel.insertMany.mock.calls as unknown[][][];
    const rowDocs = insertCalls[0][0] as Array<Record<string, unknown>>;
    expect(rowDocs).toHaveLength(1);
    const errors = rowDocs[0]['validationErrors'] as Array<{ code: string; field: string }>;
    expect(errors.some((e) => e.code === 'notWholeNumber' && e.field === 'totalGrantAllocation')).toBe(true);
    // Instalments are derived from the Total, never validated themselves.
    expect(errors.some((e) => e.field === 'installment1Amount' || e.field === 'installment2Amount')).toBe(false);
    expect(rowDocs[0]['validationStatus']).toBe('INVALID');
    // Stored as-uploaded (for redisplay/error-sheet purposes), not rounded away.
    expect(rowDocs[0]['totalGrantAllocation']).toBe(141_792_452.83);
  });

  // Companion to the fractional-rejection test above: a cell that only *looks* fractional because of
  // IEEE-754 formula noise (e.g. a 50/50 installment split), invisible in Excel's own display
  // formatting, must be accepted and normalized — not rejected like a genuine decimal.
  it('accepts a near-integer Excel cell value (IEEE-754 formula noise) and stores it as the exact whole Rupee', async () => {
    mockFormModel.findOne.mockReturnValue(q(mockExistingForm));
    mockFormModel.findOneAndUpdate.mockReturnValue(mockUpsertedForm({ activeDatasetVersion: 2 }));
    mockRowModel.updateMany.mockReturnValue(q({ modifiedCount: 2 }));
    mockRowModel.insertMany.mockResolvedValue([]);
    mockFormModel.findByIdAndUpdate.mockReturnValue(q(null));
    mockRowModel.deleteMany.mockReturnValue(q(null));
    mockDfService.resolveGrantAllocation.mockResolvedValue({ _id: allocOid, basic: 88_715_340, performance: 0 });

    // total/inst1/inst2 each individually within FLOAT_EQUALITY_EPSILON of their true whole-Rupee
    // value, exactly as a formula-computed 50/50 split would leave them.
    const buffer = makeXlsxBuffer([
      ['C001', 'Alpha City', 88_715_339.9999999, 44_357_669.9999999, 44_357_670.0000001, 'population'],
    ]);
    mockS3Service.getBuffer.mockResolvedValue(buffer);

    await service.validateExcel(
      {
        stateId: stateOid.toString(),
        yearId: YEAR_ID,
        installment: 1,
        excelFile: {
          originalName: 'test.xlsx',
          path: 'state/path/test.xlsx',
          mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
          sizeKb: 1,
          createdAt: '2026-01-01T00:00:00.000Z',
        },
      },
      adminUser,
    );

    const insertCalls = mockRowModel.insertMany.mock.calls as unknown[][][];
    const rowDocs = insertCalls[0][0] as Array<Record<string, unknown>>;
    expect(rowDocs).toHaveLength(1);
    expect(rowDocs[0]['validationErrors']).toEqual([]);
    expect(rowDocs[0]['validationStatus']).toBe('VALID');
    // Snapped to the exact whole Rupee, not stored with the float residue.
    expect(rowDocs[0]['totalGrantAllocation']).toBe(88_715_340);
    expect(rowDocs[0]['installment1Amount']).toBe(44_357_670);
    expect(rowDocs[0]['installment2Amount']).toBe(44_357_670);
  });

  it('ignores typed instalment values and stores Total / 2 (x.50 for an odd Total)', async () => {
    mockFormModel.findOne.mockReturnValue(q(mockExistingForm));
    mockFormModel.findOneAndUpdate.mockReturnValue(mockUpsertedForm({ activeDatasetVersion: 2 }));
    mockRowModel.updateMany.mockReturnValue(q({ modifiedCount: 2 }));
    mockRowModel.insertMany.mockResolvedValue([]);
    mockFormModel.findByIdAndUpdate.mockReturnValue(q(null));
    mockRowModel.deleteMany.mockReturnValue(q(null));
    mockDfService.resolveGrantAllocation.mockResolvedValue({ _id: allocOid, basic: 38_971_963, performance: 0 });

    // A 70/30 split typed into an old template.
    const buffer = makeXlsxBuffer([['C001', 'Alpha City', 38_971_963, 27_280_374, 11_691_589, 'population']]);
    mockS3Service.getBuffer.mockResolvedValue(buffer);

    await service.validateExcel(
      {
        stateId: stateOid.toString(),
        yearId: YEAR_ID,
        installment: 1,
        excelFile: {
          originalName: 'test.xlsx',
          path: 'state/path/test.xlsx',
          mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
          sizeKb: 1,
          createdAt: '2026-01-01T00:00:00.000Z',
        },
      },
      adminUser,
    );

    const rowDocs = (mockRowModel.insertMany.mock.calls as unknown[][][])[0][0] as Array<Record<string, unknown>>;
    expect(rowDocs[0]['validationStatus']).toBe('VALID');
    expect(rowDocs[0]['installment1Amount']).toBe(19_485_981.5);
    expect(rowDocs[0]['installment2Amount']).toBe(19_485_981.5);
  });

  it('splits a Total stored as text in Excel the same as a number', async () => {
    mockFormModel.findOne.mockReturnValue(q(mockExistingForm));
    mockFormModel.findOneAndUpdate.mockReturnValue(mockUpsertedForm({ activeDatasetVersion: 2 }));
    mockRowModel.updateMany.mockReturnValue(q({ modifiedCount: 2 }));
    mockRowModel.insertMany.mockResolvedValue([]);
    mockFormModel.findByIdAndUpdate.mockReturnValue(q(null));
    mockRowModel.deleteMany.mockReturnValue(q(null));
    mockDfService.resolveGrantAllocation.mockResolvedValue({ _id: allocOid, basic: 500_001, performance: 0 });

    const buffer = makeXlsxBuffer([['C001', 'Alpha City', '500001', '', '', 'population']]);
    mockS3Service.getBuffer.mockResolvedValue(buffer);

    await service.validateExcel(
      {
        stateId: stateOid.toString(),
        yearId: YEAR_ID,
        installment: 1,
        excelFile: {
          originalName: 'test.xlsx',
          path: 'state/path/test.xlsx',
          mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
          sizeKb: 1,
          createdAt: '2026-01-01T00:00:00.000Z',
        },
      },
      adminUser,
    );

    const rowDocs = (mockRowModel.insertMany.mock.calls as unknown[][][])[0][0] as Array<Record<string, unknown>>;
    expect(rowDocs[0]['validationStatus']).toBe('VALID');
    expect(rowDocs[0]['totalGrantAllocation']).toBe(500_001);
    expect(rowDocs[0]['installment1Amount']).toBe(250_000.5);
    expect(rowDocs[0]['installment2Amount']).toBe(250_000.5);
  });

  // Number(true) is 1: without this the row would pass as Total 1 with 0 / 0 instalments and count in the form total.
  it('rejects a TRUE cell in the Total column as a row error', async () => {
    mockFormModel.findOne.mockReturnValue(q(mockExistingForm));
    mockFormModel.findOneAndUpdate.mockReturnValue(mockUpsertedForm({ activeDatasetVersion: 2 }));
    mockRowModel.updateMany.mockReturnValue(q({ modifiedCount: 2 }));
    mockRowModel.insertMany.mockResolvedValue([]);
    mockFormModel.findByIdAndUpdate.mockReturnValue(q(null));
    mockRowModel.deleteMany.mockReturnValue(q(null));
    mockDfService.resolveGrantAllocation.mockResolvedValue({ _id: allocOid, basic: 500_000, performance: 0 });

    const buffer = makeXlsxBuffer([['C001', 'Alpha City', true, '', '', 'population']]);
    mockS3Service.getBuffer.mockResolvedValue(buffer);

    await service.validateExcel(
      {
        stateId: stateOid.toString(),
        yearId: YEAR_ID,
        installment: 1,
        excelFile: {
          originalName: 'test.xlsx',
          path: 'state/path/test.xlsx',
          mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
          sizeKb: 1,
          createdAt: '2026-01-01T00:00:00.000Z',
        },
      },
      adminUser,
    );

    const rowDocs = (mockRowModel.insertMany.mock.calls as unknown[][][])[0][0] as Array<Record<string, unknown>>;
    expect(rowDocs[0]['validationStatus']).toBe('INVALID');
    expect(rowDocs[0]['validationErrors']).toEqual([
      expect.objectContaining({ field: 'totalGrantAllocation', code: 'number' }),
    ]);
  });

  it('accepts an upload without the instalment columns', async () => {
    mockFormModel.findOne.mockReturnValue(q(mockExistingForm));
    mockFormModel.findOneAndUpdate.mockReturnValue(mockUpsertedForm({ activeDatasetVersion: 2 }));
    mockRowModel.updateMany.mockReturnValue(q({ modifiedCount: 2 }));
    mockRowModel.insertMany.mockResolvedValue([]);
    mockFormModel.findByIdAndUpdate.mockReturnValue(q(null));
    mockRowModel.deleteMany.mockReturnValue(q(null));
    mockDfService.resolveGrantAllocation.mockResolvedValue({ _id: allocOid, basic: 500_000, performance: 0 });

    const buffer = makeXlsxBufferWithHeaders(
      ['Census Code', 'ULB Name', 'Total Grant Allocation', 'Allocation Formula'],
      [['C001', 'Alpha City', 500_000, 'population']],
    );
    mockS3Service.getBuffer.mockResolvedValue(buffer);

    await service.validateExcel(
      {
        stateId: stateOid.toString(),
        yearId: YEAR_ID,
        installment: 1,
        excelFile: {
          originalName: 'test.xlsx',
          path: 'state/path/test.xlsx',
          mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
          sizeKb: 1,
          createdAt: '2026-01-01T00:00:00.000Z',
        },
      },
      adminUser,
    );

    const rowDocs = (mockRowModel.insertMany.mock.calls as unknown[][][])[0][0] as Array<Record<string, unknown>>;
    expect(rowDocs[0]['validationStatus']).toBe('VALID');
    expect(rowDocs[0]['installment1Amount']).toBe(250_000);
    expect(rowDocs[0]['installment2Amount']).toBe(250_000);
  });

  it('accepts excelFile.pageCount: null and persists it on the form excelFile', async () => {
    mockFormModel.findOne.mockReturnValue(q(mockExistingForm));
    mockFormModel.findOneAndUpdate.mockReturnValue(mockUpsertedForm({ activeDatasetVersion: 2 }));
    mockRowModel.updateMany.mockReturnValue(q({ modifiedCount: 2 }));
    mockRowModel.insertMany.mockResolvedValue([]);
    mockFormModel.findByIdAndUpdate.mockReturnValue(q(null));
    mockRowModel.deleteMany.mockReturnValue(q(null));

    const buffer = makeXlsxBuffer([['C001', 'Alpha City', 500_000, 300_000, 200_000, 'population']]);
    mockS3Service.getBuffer.mockResolvedValue(buffer);

    // Different path than mockExistingForm.excelFile — a replacement upload, so the
    // incoming pageCount is used rather than the (unset) pageCount on the existing file.
    await service.validateExcel(
      {
        stateId: stateOid.toString(),
        yearId: YEAR_ID,
        installment: 1,
        excelFile: {
          originalName: 'test2.xlsx',
          path: 'state/path/test2.xlsx',
          mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
          sizeKb: 1,
          createdAt: '2026-01-01T00:00:00.000Z',
          pageCount: null,
        },
      },
      adminUser,
    );

    // The atomic version-allocation call must carry the excelFile metadata with pageCount preserved
    const updateCalls = mockFormModel.findOneAndUpdate.mock.calls as unknown[][][];
    const setWithExcelFile = updateCalls
      .map((c) => (c[1] as Record<string, unknown>)?.['$set'] as Record<string, unknown> | undefined)
      .find((s) => s?.['excelFile'] !== undefined);
    expect(setWithExcelFile).toBeDefined();
    expect((setWithExcelFile?.['excelFile'] as { pageCount?: number | null }).pageCount).toBeNull();
  });

  it('generated errorExcelFile metadata has pageCount: null', async () => {
    mockFormModel.findOne.mockReturnValue(q(mockExistingForm));
    mockRowModel.updateMany.mockReturnValue(q({ modifiedCount: 2 }));
    mockRowModel.insertMany.mockResolvedValue([]);
    mockFormModel.findByIdAndUpdate.mockReturnValue(q(null));
    mockRowModel.deleteMany.mockReturnValue(q(null));

    // Known-registry ULB with a negative Total → row error → error sheet generated
    const buffer = makeXlsxBuffer([['C001', 'Alpha City', -500_000, 300_000, 200_000, 'population']]);
    mockS3Service.getBuffer.mockResolvedValue(buffer);

    await service.validateExcel(
      {
        stateId: stateOid.toString(),
        yearId: YEAR_ID,
        installment: 1,
        excelFile: {
          originalName: 'test.xlsx',
          path: 'state/path/test.xlsx',
          mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
          sizeKb: 1,
          createdAt: '2026-01-01T00:00:00.000Z',
          pageCount: null,
        },
      },
      adminUser,
    );

    const updateCalls = mockFormModel.findByIdAndUpdate.mock.calls as unknown[][][];
    const errorFileSet = updateCalls
      .map((c) => (c[1] as Record<string, unknown>)?.['$set'] as Record<string, unknown> | undefined)
      .find((s) => s?.['errorExcelFile'] !== undefined);
    expect(errorFileSet).toBeDefined();
    expect((errorFileSet?.['errorExcelFile'] as { pageCount?: number | null }).pageCount).toBeNull();
  });
});

// ─── 2 · Revalidate behavior ─────────────────────────────────────────────────

describe('DevolutionFormulaExcelService — revalidateExcel', () => {
  let service: DevolutionFormulaExcelService;

  beforeEach(async () => {
    jest.clearAllMocks();
    mockDfFormJsonConfig.loadFields.mockResolvedValue(mockDfTypedFields);

    mockDfService.resolveGrantAllocation.mockResolvedValue(mockGrantAlloc);
    mockUlbModel.find.mockReturnValue(q(mockDbUlbs));
    mockRowModel.findByIdAndUpdate.mockReturnValue(q(null));
    mockRowModel.bulkWrite.mockResolvedValue({ modifiedCount: 0 });
    mockFormModel.findByIdAndUpdate.mockReturnValue(q(null));

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        DevolutionFormulaExcelService,
        DevolutionFormulaValidator,
        { provide: getModelToken(DevolutionFormulaForm.name), useValue: mockFormModel },
        { provide: getModelToken(DevolutionFormulaRow.name), useValue: mockRowModel },
        { provide: getModelToken(DevolutionFormulaFormHistory.name), useValue: mockHistoryModel },
        { provide: getModelToken(Ulb.name), useValue: mockUlbModel },
        { provide: getModelToken(ClaimLetterUlbLock.name), useValue: mockClaimLetterUlbLockModel },
        { provide: UlbEligibilityService, useValue: mockUlbEligibilityService },
        { provide: S3Service, useValue: mockS3Service },
        { provide: ExcelService, useValue: mockExcelService },
        { provide: FileTokenService, useValue: mockFileTokenService },
        { provide: FileUrlNormalizerService, useValue: mockFileUrlNormalizer },
        FileInfoNormalizerService,
        { provide: DevolutionFormulaService, useValue: mockDfService },
        { provide: DfFormJsonConfigService, useValue: mockDfFormJsonConfig },
      ],
    }).compile();

    service = module.get<DevolutionFormulaExcelService>(DevolutionFormulaExcelService);
  });

  it('refuses while any ULB of the installment is in a claim letter, drafts included (claim-letter ADR 0009)', async () => {
    mockFormModel.findOne.mockReturnValue(q(mockExistingForm));
    mockClaimLetterUlbLockModel.countDocuments.mockReturnValueOnce(q(2));

    await expect(service.revalidateExcel(stateOid.toString(), YEAR_ID, 1, adminUser)).rejects.toMatchObject({
      response: expect.objectContaining({
        errors: { excelFile: [expect.objectContaining({ code: 'ulbsInClaimLetters' })] },
      }) as unknown,
    });
    expect(mockClaimLetterUlbLockModel.countDocuments).toHaveBeenCalledWith(
      expect.objectContaining({ installment: 1, lockState: { $in: ['ACTIVE', 'ACKNOWLEDGED'] } }),
    );
    expect(mockFormModel.findByIdAndUpdate).not.toHaveBeenCalled();
  });

  it('does NOT increment activeDatasetVersion when revalidating active rows (Case A)', async () => {
    mockFormModel.findOne.mockReturnValue(q(mockExistingForm));
    mockRowModel.find.mockReturnValue(q([mockActiveRows[0]])); // single known-registry row; no null-ulbId row to avoid newUlbsAdded throw

    await service.revalidateExcel(stateOid.toString(), YEAR_ID, 1, adminUser);

    const formUpdateCalls = mockFormModel.findByIdAndUpdate.mock.calls as unknown[][][];
    expect(formUpdateCalls.length).toBeGreaterThan(0);
    const updateArg = formUpdateCalls[0][1] as { $set: Record<string, unknown> };
    expect(Object.keys(updateArg.$set)).not.toContain('activeDatasetVersion');
  });

  it('rewrites an old uneven split as Total / 2 when revalidating (Case A)', async () => {
    const unevenRow = {
      ...mockActiveRows[0],
      totalGrantAllocation: 500_001,
      installment1Amount: 300_000,
      installment2Amount: 200_001,
    };
    mockFormModel.findOne.mockReturnValue(q({ ...mockExistingForm }));
    mockRowModel.find.mockReturnValue(q([unevenRow]));

    await service.revalidateExcel(stateOid.toString(), YEAR_ID, 1, adminUser);

    const ops = (mockRowModel.bulkWrite.mock.calls as unknown[][])[0][0] as Array<{
      updateOne: { update: { $set: Record<string, unknown> } };
    }>;
    expect(ops[0].updateOne.update.$set['installment1Amount']).toBe(250_000.5);
    expect(ops[0].updateOne.update.$set['installment2Amount']).toBe(250_000.5);
  });

  it('keeps the stored split on a ULB a claim letter holds when revalidating (Case A)', async () => {
    const heldRow = {
      ...mockActiveRows[0],
      totalGrantAllocation: 500_001,
      installment1Amount: 300_000,
      installment2Amount: 200_001,
    };
    mockFormModel.findOne.mockReturnValue(q({ ...mockExistingForm }));
    mockRowModel.find.mockReturnValue(q([heldRow]));
    mockDfService.findClaimHeldUlbIds.mockResolvedValueOnce(new Set([String(heldRow.ulbId)]));

    await service.revalidateExcel(stateOid.toString(), YEAR_ID, 1, adminUser);

    const ops = (mockRowModel.bulkWrite.mock.calls as unknown[][])[0][0] as Array<{
      updateOne: { update: { $set: Record<string, unknown> } };
    }>;
    expect(ops[0].updateOne.update.$set['installment1Amount']).toBe(300_000);
    expect(ops[0].updateOne.update.$set['installment2Amount']).toBe(200_001);
  });

  it('unsets errorExcelFile when revalidation produces zero row errors (Case A)', async () => {
    // One valid row whose totalGrantAllocation equals grantAlloc.basic + performance (500_000)
    // so allocationBalanced is true → formValidationStatus VALID → $unset is applied
    const balancedRow = {
      ...mockActiveRows[0],
      totalGrantAllocation: 500_000,
      installment1Amount: 300_000,
      installment2Amount: 200_000,
    };
    mockFormModel.findOne.mockReturnValue(q({ ...mockExistingForm }));
    mockRowModel.find.mockReturnValue(q([balancedRow]));

    await service.revalidateExcel(stateOid.toString(), YEAR_ID, 1, adminUser);

    const formUpdateCalls = mockFormModel.findByIdAndUpdate.mock.calls as unknown[][][];
    const allArgs = formUpdateCalls.map((c) => c[1] as Record<string, unknown>);
    const hasUnset = allArgs.some((a) => a['$unset'] !== undefined);
    expect(hasUnset).toBe(true);
  });

  it('does NOT unset errorExcelFile when revalidation has allocation imbalance (Case A)', async () => {
    // Single known-registry row whose totalAllocatedSum (300_000) ≠ totalMoHUAAllocation (500_000)
    // → formValidationStatus stays INVALID → no $unset
    mockFormModel.findOne.mockReturnValue(q(mockExistingForm));
    mockRowModel.find.mockReturnValue(q([mockActiveRows[0]]));

    await service.revalidateExcel(stateOid.toString(), YEAR_ID, 1, adminUser);

    const formUpdateCalls = mockFormModel.findByIdAndUpdate.mock.calls as unknown[][][];
    const allArgs = formUpdateCalls.map((c) => c[1] as Record<string, unknown>);
    const hasUnset = allArgs.some((a) => a['$unset'] !== undefined);
    expect(hasUnset).toBe(false);
  });

  // Every rupee of totalMoHUAAllocation must be accounted for — a small real gap across several
  // rows is not reconciliation noise to forgive, it's unaccounted-for government money. See
  // devolution-formula-tolerance.helpers.ts.
  it('does NOT unset errorExcelFile when the multi-row sum is off by a small but real amount (Case A)', async () => {
    const ulb2 = new Types.ObjectId();
    const ulb3 = new Types.ObjectId();
    const threeRows = [
      {
        ...mockActiveRows[0],
        ulbId: ulbOid,
        censusCode: 'C001',
        totalGrantAllocation: 166_667,
        installment1Amount: 166_667, // inst1 + inst2 === total per row, installment 1 → inst2 may be 0
        installment2Amount: 0,
      },
      {
        ...mockActiveRows[0],
        _id: new Types.ObjectId(),
        ulbId: ulb2,
        censusCode: 'C002',
        totalGrantAllocation: 166_667,
        installment1Amount: 166_667,
        installment2Amount: 0,
      },
      {
        ...mockActiveRows[0],
        _id: new Types.ObjectId(),
        ulbId: ulb3,
        censusCode: 'C003',
        totalGrantAllocation: 166_667,
        installment1Amount: 166_667,
        installment2Amount: 0,
      },
    ]; // sums to 500,001 — a real ₹1 gap from totalMoHUAAllocation (500_000)
    mockFormModel.findOne.mockReturnValue(q(mockExistingForm));
    mockUlbModel.find.mockReturnValue(
      q([
        { _id: ulbOid, name: 'Alpha City', censusCode: 'C001', sbCode: '' },
        { _id: ulb2, name: 'Beta City', censusCode: 'C002', sbCode: '' },
        { _id: ulb3, name: 'Gamma City', censusCode: 'C003', sbCode: '' },
      ]),
    );
    mockRowModel.find.mockReturnValue(q(threeRows));

    await service.revalidateExcel(stateOid.toString(), YEAR_ID, 1, adminUser);

    const formUpdateCalls = mockFormModel.findByIdAndUpdate.mock.calls as unknown[][][];
    const allArgs = formUpdateCalls.map((c) => c[1] as Record<string, unknown>);
    const hasUnset = allArgs.some((a) => a['$unset'] !== undefined);
    expect(hasUnset).toBe(false);
  });

  it('unsets errorExcelFile when the multi-row sum matches totalMoHUAAllocation exactly (Case A)', async () => {
    const ulb2 = new Types.ObjectId();
    const ulb3 = new Types.ObjectId();
    const threeRows = [
      {
        ...mockActiveRows[0],
        ulbId: ulbOid,
        censusCode: 'C001',
        totalGrantAllocation: 166_667,
        installment1Amount: 166_667,
        installment2Amount: 0,
      },
      {
        ...mockActiveRows[0],
        _id: new Types.ObjectId(),
        ulbId: ulb2,
        censusCode: 'C002',
        totalGrantAllocation: 166_667,
        installment1Amount: 166_667,
        installment2Amount: 0,
      },
      {
        ...mockActiveRows[0],
        _id: new Types.ObjectId(),
        ulbId: ulb3,
        censusCode: 'C003',
        totalGrantAllocation: 166_666,
        installment1Amount: 166_666,
        installment2Amount: 0,
      },
    ]; // sums to exactly 500,000 — matches totalMoHUAAllocation (500_000) exactly
    mockFormModel.findOne.mockReturnValue(q(mockExistingForm));
    mockUlbModel.find.mockReturnValue(
      q([
        { _id: ulbOid, name: 'Alpha City', censusCode: 'C001', sbCode: '' },
        { _id: ulb2, name: 'Beta City', censusCode: 'C002', sbCode: '' },
        { _id: ulb3, name: 'Gamma City', censusCode: 'C003', sbCode: '' },
      ]),
    );
    mockRowModel.find.mockReturnValue(q(threeRows));

    await service.revalidateExcel(stateOid.toString(), YEAR_ID, 1, adminUser);

    const formUpdateCalls = mockFormModel.findByIdAndUpdate.mock.calls as unknown[][][];
    const allArgs = formUpdateCalls.map((c) => c[1] as Record<string, unknown>);
    const hasUnset = allArgs.some((a) => a['$unset'] !== undefined);
    expect(hasUnset).toBe(true);
  });

  it('throws excelFile.newUlbsAdded when stored rows include rows without ulbId (Case A)', async () => {
    mockFormModel.findOne.mockReturnValue(q(mockExistingForm));
    mockRowModel.find.mockReturnValue(q(mockActiveRows)); // includes null-ulbId row

    let caught: unknown;
    try {
      await service.revalidateExcel(stateOid.toString(), YEAR_ID, 1, adminUser);
    } catch (e) {
      caught = e;
    }

    const response = (caught as { response: { errors: Record<string, unknown> } }).response;
    expect(response.errors['excelFile']).toEqual([expect.objectContaining({ code: 'newUlbsAdded' })]);
  });

  it('includes newUlbCount in the findByIdAndUpdate $set when unknown rows are present (Case A)', async () => {
    mockFormModel.findOne.mockReturnValue(q(mockExistingForm));
    mockRowModel.find.mockReturnValue(q(mockActiveRows)); // 1 null-ulbId row → newUlbCount = 1

    try {
      await service.revalidateExcel(stateOid.toString(), YEAR_ID, 1, adminUser);
    } catch {
      // expected throw
    }

    const formUpdateCalls = mockFormModel.findByIdAndUpdate.mock.calls as unknown[][][];
    const updateArg = formUpdateCalls[0][1] as { $set: Record<string, unknown> };
    expect(updateArg.$set['newUlbCount']).toBe(1);
  });

  it('attributes the correct rowNumber to an error when a valid row precedes it (Case A)', async () => {
    // Regression test: rowErrors used to be built by filtering rowUpdates down to only the
    // invalid rows FIRST, then indexing back into the full (unfiltered) activeRows array using
    // the filtered array's position — misattributing rowNumber whenever a valid row preceded an
    // invalid one. mockActiveRows[0] is VALID (rowNumber 1), mockActiveRows[1] is INVALID
    // (rowNumber 2) — the old bug would have reported rowNumber 1 (the valid row) instead of 2.
    mockFormModel.findOne.mockReturnValue(q(mockExistingForm));
    mockRowModel.find.mockReturnValue(q(mockActiveRows));

    let caught: unknown;
    try {
      await service.revalidateExcel(stateOid.toString(), YEAR_ID, 1, adminUser);
    } catch (e) {
      caught = e;
    }

    const response = (caught as { response: { data: Record<string, unknown> } }).response;
    const rowErrors = response.data['rowErrors'] as Array<{ rowNumber: number; code: string }>;
    const unknownUlbError = rowErrors.find((r) => r.code === 'unknownUlb');
    expect(unknownUlbError?.rowNumber).toBe(2);
  });

  it('newUlbsAdded message reports the correct count (Case A)', async () => {
    mockFormModel.findOne.mockReturnValue(q(mockExistingForm));
    mockRowModel.find.mockReturnValue(q(mockActiveRows));

    let caught: unknown;
    try {
      await service.revalidateExcel(stateOid.toString(), YEAR_ID, 1, adminUser);
    } catch (e) {
      caught = e;
    }

    const response = (caught as { response: { errors: Record<string, unknown> } }).response;
    const error = (response.errors['excelFile'] as Array<{ message: string }>)[0];
    expect(error.message).toBe('You have added 1 ULB(s). Please register before proceeding.');
  });

  it('validationSummary.newUlbCount in the throw data uses the freshly computed count, not the stale form value (Case A)', async () => {
    mockFormModel.findOne.mockReturnValue(q({ ...mockExistingForm, newUlbCount: 99 })); // stale value on form
    mockRowModel.find.mockReturnValue(q(mockActiveRows)); // 1 null-ulbId row → actual count = 1

    let caught: unknown;
    try {
      await service.revalidateExcel(stateOid.toString(), YEAR_ID, 1, adminUser);
    } catch (e) {
      caught = e;
    }

    const response = (caught as { response: { data: Record<string, unknown> } }).response;
    const summary = response.data['validationSummary'] as { newUlbCount: number };
    expect(summary.newUlbCount).toBe(1); // freshly computed, not 99
  });

  it('returns success without throwing when all stored rows have ulbId and allocation balances (Case A)', async () => {
    const balancedRow = {
      ...mockActiveRows[0],
      totalGrantAllocation: 500_000,
      installment1Amount: 300_000,
      installment2Amount: 200_000,
    };
    mockFormModel.findOne.mockReturnValue(q({ ...mockExistingForm }));
    mockRowModel.find.mockReturnValue(q([balancedRow]));

    const result = await service.revalidateExcel(stateOid.toString(), YEAR_ID, 1, adminUser);

    expect(result).toBeDefined();
    const summary = result.data?.validationSummary as { newUlbCount: number };
    expect(summary.newUlbCount).toBe(0);
  });
});

// ─── 3 · Template generation ─────────────────────────────────────────────────

describe('DevolutionFormulaExcelService — generateTemplate', () => {
  let service: DevolutionFormulaExcelService;

  beforeEach(async () => {
    jest.clearAllMocks();
    mockDfFormJsonConfig.loadFields.mockResolvedValue(mockDfTypedFields);

    mockFormModel.findOne.mockReturnValue(q(null)); // no saved form → fallback to master ULBs
    mockUlbModel.find.mockReturnValue(q(mockDbUlbs));
    mockDfService.resolveGrantAllocation.mockResolvedValue(mockGrantAlloc);

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        DevolutionFormulaExcelService,
        DevolutionFormulaValidator,
        { provide: getModelToken(DevolutionFormulaForm.name), useValue: mockFormModel },
        { provide: getModelToken(DevolutionFormulaRow.name), useValue: mockRowModel },
        { provide: getModelToken(DevolutionFormulaFormHistory.name), useValue: mockHistoryModel },
        { provide: getModelToken(Ulb.name), useValue: mockUlbModel },
        { provide: getModelToken(ClaimLetterUlbLock.name), useValue: mockClaimLetterUlbLockModel },
        { provide: UlbEligibilityService, useValue: mockUlbEligibilityService },
        { provide: S3Service, useValue: mockS3Service },
        { provide: ExcelService, useValue: mockExcelService },
        { provide: FileTokenService, useValue: mockFileTokenService },
        { provide: FileUrlNormalizerService, useValue: mockFileUrlNormalizer },
        FileInfoNormalizerService,
        { provide: DevolutionFormulaService, useValue: mockDfService },
        { provide: DfFormJsonConfigService, useValue: mockDfFormJsonConfig },
      ],
    }).compile();

    service = module.get<DevolutionFormulaExcelService>(DevolutionFormulaExcelService);
  });

  it('orders template columns as Census Code, ULB Name, Installment 1, Installment 2, Total Grant Allocation, Allocation Formula', () => {
    expect(DF_TEMPLATE_HEADERS.map((h) => h.key)).toEqual([
      'censusCode',
      'ulbName',
      'installment1Amount',
      'installment2Amount',
      'totalGrantAllocation',
      'devolutionFormula',
    ]);
  });

  it('queries active ULBs scoped to the requesting state with isActive: true', async () => {
    await service.generateTemplate(stateOid.toString(), YEAR_ID, 1, adminUser);

    expect(mockUlbModel.find).toHaveBeenCalledWith({ state: stateOid, isActive: true });
  });

  it('builds template rows from the registry ulbName and censusCode (not user-suppliable values)', async () => {
    await service.generateTemplate(stateOid.toString(), YEAR_ID, 1, adminUser);

    const calls = mockExcelService.generateExcel.mock.calls as unknown[][];
    const rows = calls[0][1] as Array<{ censusCode: string; ulbName: string }>;
    expect(rows).toEqual([expect.objectContaining({ censusCode: 'C001', ulbName: 'Alpha City' })]);
  });

  // The instalment columns' read-only rule comes from their `readOnly` header in ExcelService, not from here.
  it('passes 2 column validations (Total and devolutionFormula)', async () => {
    await service.generateTemplate(stateOid.toString(), YEAR_ID, 1, adminUser);

    const calls = mockExcelService.generateExcel.mock.calls as unknown[][];
    const columnValidations = calls[0][3] as Array<{ key: string; mode: string }>;
    expect(columnValidations.map((v) => v.key)).toEqual(['totalGrantAllocation', 'devolutionFormula']);
    expect(columnValidations[0].mode).toBe('perRow');
    // devolutionFormula is perRow/custom with allowBlank:false so Excel blocks a blank cell
    // (a static textLength rule with allowBlank:true never flags an empty cell).
    expect(columnValidations[1].mode).toBe('perRow');
  });

  it('keeps the error sheet plain: no read-only look or comment on its fixed instalment values', () => {
    expect(DF_ERROR_EXCEL_HEADERS.map((h) => h.key)).toEqual([...DF_TEMPLATE_HEADERS.map((h) => h.key), 'errors']);
    for (const header of DF_ERROR_EXCEL_HEADERS) {
      expect(header.readOnly).toBeUndefined();
      expect(header.note).toBeUndefined();
    }
  });

  it('builds a hard-stop Total validation: whole, >= 0, <= MoHUA allocation, no instalment sum clause', async () => {
    await service.generateTemplate(stateOid.toString(), YEAR_ID, 1, adminUser);

    const calls = mockExcelService.generateExcel.mock.calls as unknown[][];
    const columnValidations = calls[0][3] as Array<{
      key: string;
      buildValidation: (row: number, keyToLetter: Map<string, string>) => Record<string, unknown>;
    }>;
    const totalValidation = columnValidations.find((v) => v.key === 'totalGrantAllocation')!;
    const built = totalValidation.buildValidation(2, new Map([['totalGrantAllocation', 'E']]));
    const [formula] = built['formulae'] as string[];

    expect(built['errorStyle']).toBe('stop');
    expect(formula).toContain('MOD(E2,1)=0');
    expect(formula).toContain('E2>=0');
    expect(formula).toContain('E2<=');
    expect(formula).not.toMatch(/[CD]2/);
  });

  it('fills both instalment cells with a Total / 2 formula, without protecting the sheet', async () => {
    await service.generateTemplate(stateOid.toString(), YEAR_ID, 1, adminUser);

    const calls = mockExcelService.generateExcel.mock.calls as unknown[][];
    const rows = calls[0][1] as Array<Record<string, unknown>>;
    expect(calls[0]).toHaveLength(4);
    // First data row is Excel row 2; the Total sits in column E. Blank Total -> blank cached result.
    expect(rows[0]['installment1Amount']).toEqual({ formula: 'IF(E2="","",E2/2)', result: '' });
    expect(rows[0]['installment2Amount']).toEqual({ formula: 'IF(E2="","",E2/2)', result: '' });
  });

  it('marks only the instalment template columns as read-only, with a 2-decimal number format and a header comment', () => {
    const readOnly = DF_TEMPLATE_HEADERS.filter((h) => h.readOnly);
    expect(readOnly.map((h) => h.key)).toEqual(['installment1Amount', 'installment2Amount']);
    for (const header of readOnly) {
      expect(header.numFmt).toBe('#,##0.00');
      expect(header.note).toBe('Calculated automatically as half of the Total Allocation.');
    }
  });

  it('builds a required, non-blank-blocking validation formula for devolutionFormula', async () => {
    await service.generateTemplate(stateOid.toString(), YEAR_ID, 1, adminUser);

    const calls = mockExcelService.generateExcel.mock.calls as unknown[][];
    const columnValidations = calls[0][3] as Array<{
      key: string;
      mode: string;
      buildValidation: (row: number, keyToLetter: Map<string, string>) => Record<string, unknown>;
    }>;
    const devolutionFormulaValidation = columnValidations.find((v) => v.key === 'devolutionFormula')!;
    const keyToLetter = new Map([['devolutionFormula', 'F']]);
    const built = devolutionFormulaValidation.buildValidation(2, keyToLetter);

    expect(built['type']).toBe('custom');
    expect(built['allowBlank']).toBe(false);
    expect(built['formulae']).toEqual([expect.stringContaining('F2<>""')]);
    expect(built['formulae']).toEqual([expect.stringContaining('LEN(F2)<=')]);
  });

  it('pre-fills rows from the active dataset when form.activeDatasetVersion > 0', async () => {
    const savedRow = {
      _id: new Types.ObjectId(),
      rowNumber: 1,
      ulbId: ulbOid, // matched registry ULB — overlay pattern uses this to join
      censusCode: 'C001',
      ulbName: 'Alpha City',
      totalGrantAllocation: 500_001,
      // An old uneven split: the template shows Total / 2 instead.
      installment1Amount: 300_000,
      installment2Amount: 200_001,
      devolutionFormula: 'Population-based',
      isActive: true,
    };
    mockFormModel.findOne.mockReturnValue(q({ _id: formOid, activeDatasetVersion: 1 }));
    mockRowModel.find.mockReturnValue(q([savedRow]));

    await service.generateTemplate(stateOid.toString(), YEAR_ID, 1, adminUser);

    // registry is always loaded (even with a dataset) so unknown rows are excluded and new ULBs appear
    expect(mockUlbModel.find).toHaveBeenCalledWith({ state: stateOid, isActive: true });
    // only registry-matched rows fetched — ulbId: { $ne: null } excludes unknown-ULB rows
    expect(mockRowModel.find).toHaveBeenCalledWith({
      form: formOid,
      datasetVersion: 1,
      isActive: true,
      ulbId: { $ne: null },
    });

    const calls = mockExcelService.generateExcel.mock.calls as unknown[][];
    const rows = calls[0][1] as Array<Record<string, unknown>>;
    const halfCell = { formula: 'IF(E2="","",E2/2)', result: 250_000.5 };
    expect(rows).toEqual([
      expect.objectContaining({
        censusCode: 'C001',
        ulbName: 'Alpha City',
        totalGrantAllocation: 500_001,
        installment1Amount: halfCell,
        installment2Amount: halfCell,
        devolutionFormula: 'Population-based',
      }),
    ]);
  });
});

// ─── 4 · Upload ULB identity validation ──────────────────────────────────────

describe('DevolutionFormulaExcelService — validateExcel ULB identity guard', () => {
  let service: DevolutionFormulaExcelService;

  beforeEach(async () => {
    jest.clearAllMocks();
    mockDfFormJsonConfig.loadFields.mockResolvedValue(mockDfTypedFields);

    mockDfService.resolveGrantAllocation.mockResolvedValue(mockGrantAlloc);
    mockUlbModel.find.mockReturnValue(q(mockDbUlbs));
    mockFormModel.findOne.mockReturnValue(q(null));
    mockFormModel.findOneAndUpdate.mockReturnValue(mockUpsertedForm({ activeDatasetVersion: 1 }));
    mockFormModel.findByIdAndUpdate.mockReturnValue(q(null));
    mockRowModel.insertMany.mockResolvedValue([]);
    mockRowModel.deleteMany.mockReturnValue(q(null));

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        DevolutionFormulaExcelService,
        DevolutionFormulaValidator,
        { provide: getModelToken(DevolutionFormulaForm.name), useValue: mockFormModel },
        { provide: getModelToken(DevolutionFormulaRow.name), useValue: mockRowModel },
        { provide: getModelToken(DevolutionFormulaFormHistory.name), useValue: mockHistoryModel },
        { provide: getModelToken(Ulb.name), useValue: mockUlbModel },
        { provide: getModelToken(ClaimLetterUlbLock.name), useValue: mockClaimLetterUlbLockModel },
        { provide: UlbEligibilityService, useValue: mockUlbEligibilityService },
        { provide: S3Service, useValue: mockS3Service },
        { provide: ExcelService, useValue: mockExcelService },
        { provide: FileTokenService, useValue: mockFileTokenService },
        { provide: FileUrlNormalizerService, useValue: mockFileUrlNormalizer },
        FileInfoNormalizerService,
        { provide: DevolutionFormulaService, useValue: mockDfService },
        { provide: DfFormJsonConfigService, useValue: mockDfFormJsonConfig },
      ],
    }).compile();

    service = module.get<DevolutionFormulaExcelService>(DevolutionFormulaExcelService);
  });

  it('passes when uploaded censusCode and ulbName match the active registry/template values', async () => {
    const buffer = makeXlsxBuffer([['C001', 'Alpha City', 500_000, 300_000, 200_000, 'population']]);
    mockS3Service.getBuffer.mockResolvedValue(buffer);

    const result = await service.validateExcel(
      {
        stateId: stateOid.toString(),
        yearId: YEAR_ID,
        installment: 1,
        excelFile: {
          originalName: 'test.xlsx',
          path: 'state/path/test.xlsx',
          mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
          sizeKb: 1,
          createdAt: '2026-01-01T00:00:00.000Z',
        },
      },
      adminUser,
    );

    expect(result.data?.rowErrors).toEqual([]);
  });

  it('accepts the headers exactly as produced by the downloadable template (with the "(Cr.)" unit suffix)', async () => {
    // Regression test: DF_TEMPLATE_HEADERS' labels ("Total Grant Allocation (Cr.)", etc.)
    // must resolve via DF_EXCEL_HEADER_MAP the same way the un-suffixed labels do, or every
    // unmodified template re-upload falsely fails with "Missing required columns".
    // Row values are positioned to match DF_TEMPLATE_HEADERS' current column order
    // (Census Code, ULB Name, Installment 1, Installment 2, Total Grant Allocation, Devolution
    // Formula) — total (500,000) must equal installment1 + installment2 and totalMoHUAAllocation.
    const templateHeaderLabels = DF_TEMPLATE_HEADERS.map((h) => h.label);
    const buffer = makeXlsxBufferWithHeaders(templateHeaderLabels, [
      ['C001', 'Alpha City', 300_000, 200_000, 500_000, 'population'],
    ]);
    mockS3Service.getBuffer.mockResolvedValue(buffer);

    const result = await service.validateExcel(
      {
        stateId: stateOid.toString(),
        yearId: YEAR_ID,
        installment: 1,
        excelFile: {
          originalName: 'test.xlsx',
          path: 'state/path/test.xlsx',
          mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
          sizeKb: 1,
          createdAt: '2026-01-01T00:00:00.000Z',
        },
      },
      adminUser,
    );

    expect(result.data?.rowErrors).toEqual([]);
  });

  it('returns a row error keyed to ulbName when the uploaded name diverges from the registry value, and skips business validation for that row', async () => {
    // Installment amounts intentionally do not sum to totalGrantAllocation — if business
    // validation ran, an additional allocation-mismatch error would also be present.
    const buffer = makeXlsxBuffer([['C001', 'Alpha City Renamed', 500_000, 100_000, 100_000, 'population']]);
    mockS3Service.getBuffer.mockResolvedValue(buffer);

    const result = await service.validateExcel(
      {
        stateId: stateOid.toString(),
        yearId: YEAR_ID,
        installment: 1,
        excelFile: {
          originalName: 'test.xlsx',
          path: 'state/path/test.xlsx',
          mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
          sizeKb: 1,
          createdAt: '2026-01-01T00:00:00.000Z',
        },
      },
      adminUser,
    );

    expect(result.data?.rowErrors).toEqual([expect.objectContaining({ field: 'ulbName', code: 'identityModified' })]);
  });

  it('still detects an unknown/unregistered censusCode via the existing registry-first row error, now escalated to a blocking excelFile control error, with no register-link content added', async () => {
    const buffer = makeXlsxBuffer([['ZZZZ', 'New Town', 500_000, 300_000, 200_000, 'population']]);
    mockS3Service.getBuffer.mockResolvedValue(buffer);

    let caught: unknown;
    try {
      await service.validateExcel(
        {
          stateId: stateOid.toString(),
          yearId: YEAR_ID,
          installment: 1,
          excelFile: {
            originalName: 'test.xlsx',
            path: 'state/path/test.xlsx',
            mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
            sizeKb: 1,
            createdAt: '2026-01-01T00:00:00.000Z',
          },
        },
        adminUser,
      );
    } catch (e) {
      caught = e;
    }

    const response = (caught as { response: { errors: Record<string, unknown>; data: Record<string, unknown> } })
      .response;
    expect(response.errors['excelFile']).toEqual([expect.objectContaining({ code: 'newUlbsAdded' })]);
    expect(response.data['rowErrors']).toEqual([expect.objectContaining({ field: 'censusCode', code: 'unknownUlb' })]);

    const serialized = JSON.stringify(response);
    expect(serialized.toLowerCase()).not.toContain('register-ulb');
    expect(serialized.toLowerCase()).not.toContain('supportingaction');
  });

  it('still enforces file-level allocation-sum validation unchanged', async () => {
    // Row totalGrantAllocation (400,000) does not match totalMoHUAAllocation (500,000)
    const buffer = makeXlsxBuffer([['C001', 'Alpha City', 400_000, 300_000, 100_000, 'population']]);
    mockS3Service.getBuffer.mockResolvedValue(buffer);

    await expect(
      service.validateExcel(
        {
          stateId: stateOid.toString(),
          yearId: YEAR_ID,
          installment: 1,
          excelFile: {
            originalName: 'test.xlsx',
            path: 'state/path/test.xlsx',
            mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
            sizeKb: 1,
            createdAt: '2026-01-01T00:00:00.000Z',
          },
        },
        adminUser,
      ),
    ).rejects.toMatchObject({
      response: { errors: { excelFile: [expect.objectContaining({ code: 'allocationMismatch' })] } },
    });
  });
});

// ─── 5 · New/extra ULB detection (Phase 4) ───────────────────────────────────

describe('DevolutionFormulaExcelService — validateExcel new/extra ULB detection', () => {
  let service: DevolutionFormulaExcelService;

  beforeEach(async () => {
    jest.clearAllMocks();
    mockDfFormJsonConfig.loadFields.mockResolvedValue(mockDfTypedFields);

    mockDfService.resolveGrantAllocation.mockResolvedValue(mockGrantAlloc);
    mockUlbModel.find.mockReturnValue(q(mockDbUlbs));
    mockFormModel.findOne.mockReturnValue(q(null));
    mockFormModel.findOneAndUpdate.mockReturnValue(mockUpsertedForm({ activeDatasetVersion: 1 }));
    mockFormModel.findByIdAndUpdate.mockReturnValue(q(null));
    mockRowModel.insertMany.mockResolvedValue([]);
    mockRowModel.deleteMany.mockReturnValue(q(null));

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        DevolutionFormulaExcelService,
        DevolutionFormulaValidator,
        { provide: getModelToken(DevolutionFormulaForm.name), useValue: mockFormModel },
        { provide: getModelToken(DevolutionFormulaRow.name), useValue: mockRowModel },
        { provide: getModelToken(DevolutionFormulaFormHistory.name), useValue: mockHistoryModel },
        { provide: getModelToken(Ulb.name), useValue: mockUlbModel },
        { provide: getModelToken(ClaimLetterUlbLock.name), useValue: mockClaimLetterUlbLockModel },
        { provide: UlbEligibilityService, useValue: mockUlbEligibilityService },
        { provide: S3Service, useValue: mockS3Service },
        { provide: ExcelService, useValue: mockExcelService },
        { provide: FileTokenService, useValue: mockFileTokenService },
        { provide: FileUrlNormalizerService, useValue: mockFileUrlNormalizer },
        FileInfoNormalizerService,
        { provide: DevolutionFormulaService, useValue: mockDfService },
        { provide: DfFormJsonConfigService, useValue: mockDfFormJsonConfig },
      ],
    }).compile();

    service = module.get<DevolutionFormulaExcelService>(DevolutionFormulaExcelService);
  });

  async function expectRejection(buffer: Buffer) {
    mockS3Service.getBuffer.mockResolvedValue(buffer);
    let caught: unknown;
    try {
      await service.validateExcel(
        {
          stateId: stateOid.toString(),
          yearId: YEAR_ID,
          installment: 1,
          excelFile: {
            originalName: 'test.xlsx',
            path: 'state/path/test.xlsx',
            mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
            sizeKb: 1,
            createdAt: '2026-01-01T00:00:00.000Z',
          },
        },
        adminUser,
      );
    } catch (e) {
      caught = e;
    }
    return caught as { response: { errors: Record<string, unknown[]>; data: Record<string, unknown> } };
  }

  it('creates the existing row-level unknownUlb error and also a file-level newUlbsAdded error for an unregistered row', async () => {
    const buffer = makeXlsxBuffer([['ZZZZ', 'New Town', 500_000, 300_000, 200_000, 'population']]);
    const caught = await expectRejection(buffer);

    expect(caught.response.data['rowErrors']).toEqual([
      expect.objectContaining({ field: 'censusCode', code: 'unknownUlb' }),
    ]);
    expect(caught.response.errors['excelFile']).toEqual([expect.objectContaining({ code: 'newUlbsAdded' })]);
  });

  it('message reports the correct count for a single new ULB', async () => {
    const buffer = makeXlsxBuffer([['ZZZZ', 'New Town', 500_000, 300_000, 200_000, 'population']]);
    const caught = await expectRejection(buffer);

    const error = caught.response.errors['excelFile'][0] as { message: string };
    expect(error.message).toBe('You have added 1 ULB(s). Please register before proceeding.');
  });

  it('message reports the correct count for multiple new ULBs', async () => {
    const buffer = makeXlsxBuffer([
      ['ZZZZ1', 'New Town 1', 500_000, 300_000, 200_000, 'population'],
      ['ZZZZ2', 'New Town 2', 500_000, 300_000, 200_000, 'population'],
    ]);
    const caught = await expectRejection(buffer);

    const error = caught.response.errors['excelFile'][0] as { message: string; code: string };
    expect(error.code).toBe('newUlbsAdded');
    expect(error.message).toBe('You have added 2 ULB(s). Please register before proceeding.');
  });

  it('skips required/type/business row validation for unknown ULB rows (no extra row error beyond unknownUlb)', async () => {
    // Installment amounts deliberately do not sum to totalGrantAllocation — if business
    // validation ran for this row, an additional row-level error would also appear.
    const buffer = makeXlsxBuffer([['ZZZZ', 'New Town', 500_000, 100_000, 100_000, 'population']]);
    const caught = await expectRejection(buffer);

    expect(caught.response.data['rowErrors']).toEqual([
      expect.objectContaining({ field: 'censusCode', code: 'unknownUlb' }),
    ]);
  });

  it('merges newUlbsAdded with allocationMismatch in errors.excelFile rather than overwriting', async () => {
    // One valid, registered row whose totalGrantAllocation (300,000) does not equal
    // totalMoHUAAllocation (500,000), plus one unregistered row.
    const buffer = makeXlsxBuffer([
      ['C001', 'Alpha City', 300_000, 200_000, 100_000, 'population'],
      ['ZZZZ', 'New Town', 200_000, 100_000, 100_000, 'population'],
    ]);
    const caught = await expectRejection(buffer);

    expect(caught.response.errors['excelFile']).toEqual([
      expect.objectContaining({ code: 'newUlbsAdded' }),
      expect.objectContaining({ code: 'allocationMismatch' }),
    ]);
  });

  it('persists newUlbCount on the form document for GET-time Register ULB supporting content (Phase 5)', async () => {
    const buffer = makeXlsxBuffer([['ZZZZ', 'New Town', 500_000, 300_000, 200_000, 'population']]);
    await expectRejection(buffer);

    const updateCallArg = (mockFormModel.findOneAndUpdate.mock.calls as unknown[][])[0][1] as {
      $set: { newUlbCount: number };
    };
    expect(updateCallArg.$set.newUlbCount).toBe(1);
  });

  it('snapshots the unregistered row into excludedRows so getErrorSheet can still surface it', async () => {
    const buffer = makeXlsxBuffer([['ZZZZ', 'New Town', 500_000, 300_000, 200_000, 'population']]);
    await expectRejection(buffer);

    const updateCallArg = (mockFormModel.findOneAndUpdate.mock.calls as unknown[][])[0][1] as {
      $set: {
        excludedRows: Array<{ censusCode: string; ulbName: string; validationErrors: Array<{ code: string }> }>;
      };
    };
    expect(updateCallArg.$set.excludedRows).toHaveLength(1);
    expect(updateCallArg.$set.excludedRows[0].censusCode).toBe('ZZZZ');
    expect(updateCallArg.$set.excludedRows[0].ulbName).toBe('New Town');
    expect(updateCallArg.$set.excludedRows[0].validationErrors.some((e) => e.code === 'unknownUlb')).toBe(true);
  });

  it('does not include any register-link or supporting-content payload in the validateExcel response itself', async () => {
    const buffer = makeXlsxBuffer([['ZZZZ', 'New Town', 500_000, 300_000, 200_000, 'population']]);
    const caught = await expectRejection(buffer);

    const serialized = JSON.stringify(caught.response).toLowerCase();
    expect(serialized).not.toContain('register-ulb');
    expect(serialized).not.toContain('supportingaction');
    expect(serialized).not.toContain('actionlink');
  });

  // ─── validationSummary.newUlbCount (Phase 6) ─────────────────────────────

  it('includes data.validationSummary.newUlbCount on the failed-validation response when new ULBs are detected', async () => {
    const buffer = makeXlsxBuffer([['ZZZZ', 'New Town', 500_000, 300_000, 200_000, 'population']]);
    const caught = await expectRejection(buffer);

    const validationSummary = caught.response.data['validationSummary'] as { newUlbCount: number };
    expect(validationSummary.newUlbCount).toBe(1);
  });

  it('summary.newUlbCount is 0 on a clean upload with no new ULBs', async () => {
    const buffer = makeXlsxBuffer([['C001', 'Alpha City', 500_000, 300_000, 200_000, 'population']]);
    mockS3Service.getBuffer.mockResolvedValue(buffer);

    const result = await service.validateExcel(
      {
        stateId: stateOid.toString(),
        yearId: YEAR_ID,
        installment: 1,
        excelFile: {
          originalName: 'test.xlsx',
          path: 'state/path/test.xlsx',
          mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
          sizeKb: 1,
          createdAt: '2026-01-01T00:00:00.000Z',
        },
      },
      adminUser,
    );

    expect(result.data?.summary.newUlbCount).toBe(0);

    // Clean upload replaces any prior excludedRows snapshot with an empty one.
    const updateCallArg = (mockFormModel.findOneAndUpdate.mock.calls as unknown[][])[0][1] as {
      $set: { excludedRows: unknown[] };
    };
    expect(updateCallArg.$set.excludedRows).toEqual([]);
  });

  it('resets persisted newUlbCount to 0 on a clean re-upload after a previous invalid upload had added new ULBs', async () => {
    mockFormModel.findOne.mockReturnValue(
      q({ _id: formOid, currentFormStatus: FORM_STATUS.IN_PROGRESS, activeDatasetVersion: 1, newUlbCount: 2 }),
    );
    const buffer = makeXlsxBuffer([['C001', 'Alpha City', 500_000, 300_000, 200_000, 'population']]);
    mockS3Service.getBuffer.mockResolvedValue(buffer);

    await service.validateExcel(
      {
        stateId: stateOid.toString(),
        yearId: YEAR_ID,
        installment: 1,
        excelFile: {
          originalName: 'test.xlsx',
          path: 'state/path/test.xlsx',
          mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
          sizeKb: 1,
          createdAt: '2026-01-01T00:00:00.000Z',
        },
      },
      adminUser,
    );

    const updateCallArg = (mockFormModel.findOneAndUpdate.mock.calls as unknown[][])[0][1] as {
      $set: { newUlbCount: number };
    };
    expect(updateCallArg.$set.newUlbCount).toBe(0);
  });

  // ─── missingUlbCount / duplicateUlbCount persistence ─────────────────────

  it('persists missingUlbCount on the form document (previously computed but never written)', async () => {
    // mockDbUlbs has one active registry ULB (C001). Uploading a row for a different,
    // unregistered ULB leaves C001 uncovered — missingUlbCount should be 1.
    mockS3Service.getBuffer.mockResolvedValue(
      makeXlsxBuffer([['ZZZZ', 'New Town', 500_000, 300_000, 200_000, 'population']]),
    );

    let caught: { response: { data: Record<string, unknown> } } | undefined;
    try {
      await service.validateExcel(
        {
          stateId: stateOid.toString(),
          yearId: YEAR_ID,
          installment: 1,
          excelFile: {
            originalName: 'test.xlsx',
            path: 'state/path/test.xlsx',
            mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
            sizeKb: 1,
            createdAt: '2026-01-01T00:00:00.000Z',
          },
        },
        adminUser,
      );
    } catch (e) {
      caught = e as { response: { data: Record<string, unknown> } };
    }

    // Unregistered-row upload throws (newUlbsAdded), but the form write already happened —
    // missingUlbCount (C001 uncovered) must be on that write, not silently dropped.
    expect(caught).toBeDefined();
    const updateCallArg = (mockFormModel.findOneAndUpdate.mock.calls as unknown[][])[0][1] as {
      $set: { missingUlbCount: number };
    };
    expect(updateCallArg.$set.missingUlbCount).toBe(1);
    const summary = caught!.response.data['validationSummary'] as { missingUlbCount: number };
    expect(summary.missingUlbCount).toBe(1);
  });

  it('detects an intra-batch duplicate ULB and persists/returns duplicateUlbCount', async () => {
    const buffer = makeXlsxBuffer([
      ['C001', 'Alpha City', 500_000, 300_000, 200_000, 'population'],
      ['C001', 'Alpha City', 500_000, 300_000, 200_000, 'population'],
    ]);
    mockS3Service.getBuffer.mockResolvedValue(buffer);

    const result = await service.validateExcel(
      {
        stateId: stateOid.toString(),
        yearId: YEAR_ID,
        installment: 1,
        excelFile: {
          originalName: 'test.xlsx',
          path: 'state/path/test.xlsx',
          mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
          sizeKb: 1,
          createdAt: '2026-01-01T00:00:00.000Z',
        },
      },
      adminUser,
    );

    expect(result.data?.summary.duplicateUlbCount).toBe(1);
    expect(result.data?.rowErrors.some((e) => e.rowNumber === 2 && e.code === 'duplicate')).toBe(true);

    const updateCallArg = (mockFormModel.findOneAndUpdate.mock.calls as unknown[][])[0][1] as {
      $set: { duplicateUlbCount: number };
    };
    expect(updateCallArg.$set.duplicateUlbCount).toBe(1);
  });
});

// ─── 6 · Atomic version allocation & write-conflict classification ──────────

describe('DevolutionFormulaExcelService — atomic version allocation & write-conflict classification', () => {
  let service: DevolutionFormulaExcelService;

  beforeEach(async () => {
    jest.clearAllMocks();
    mockDfFormJsonConfig.loadFields.mockResolvedValue(mockDfTypedFields);

    mockDfService.resolveGrantAllocation.mockResolvedValue(mockGrantAlloc);
    mockUlbModel.find.mockReturnValue(q(mockDbUlbs));
    mockFormModel.findOne.mockReturnValue(q(null));
    mockFormModel.findByIdAndUpdate.mockReturnValue(q(null));
    mockRowModel.insertMany.mockResolvedValue([]);
    mockRowModel.updateMany.mockReturnValue(q({ modifiedCount: 0 }));
    mockRowModel.deleteMany.mockReturnValue(q(null));

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        DevolutionFormulaExcelService,
        DevolutionFormulaValidator,
        { provide: getModelToken(DevolutionFormulaForm.name), useValue: mockFormModel },
        { provide: getModelToken(DevolutionFormulaRow.name), useValue: mockRowModel },
        { provide: getModelToken(DevolutionFormulaFormHistory.name), useValue: mockHistoryModel },
        { provide: getModelToken(Ulb.name), useValue: mockUlbModel },
        { provide: getModelToken(ClaimLetterUlbLock.name), useValue: mockClaimLetterUlbLockModel },
        { provide: UlbEligibilityService, useValue: mockUlbEligibilityService },
        { provide: S3Service, useValue: mockS3Service },
        { provide: ExcelService, useValue: mockExcelService },
        { provide: FileTokenService, useValue: mockFileTokenService },
        { provide: FileUrlNormalizerService, useValue: mockFileUrlNormalizer },
        FileInfoNormalizerService,
        { provide: DevolutionFormulaService, useValue: mockDfService },
        { provide: DfFormJsonConfigService, useValue: mockDfFormJsonConfig },
      ],
    }).compile();

    service = module.get<DevolutionFormulaExcelService>(DevolutionFormulaExcelService);
  });

  function buildRequest() {
    return {
      stateId: stateOid.toString(),
      yearId: YEAR_ID,
      installment: 1 as const,
      excelFile: {
        originalName: 'test.xlsx',
        path: 'state/path/test.xlsx',
        mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        sizeKb: 1,
        createdAt: '2026-01-01T00:00:00.000Z',
      },
    };
  }

  it('hands two concurrent uploads distinct, monotonically increasing dataset versions (simulated real $inc semantics)', async () => {
    // A shared counter stands in for MongoDB's real atomic $inc: every call to the mocked
    // findOneAndUpdate increments it exactly once, so two "concurrent" callers can never observe
    // (or be handed) the same activeDatasetVersion — the exact race the old read-then-increment
    // code was vulnerable to.
    let sharedVersionCounter = 0;
    mockFormModel.findOneAndUpdate.mockImplementation(() => {
      sharedVersionCounter += 1;
      return q({ _id: formOid, activeDatasetVersion: sharedVersionCounter });
    });

    const buffer = makeXlsxBuffer([['C001', 'Alpha City', 500_000, 300_000, 200_000, 'population']]);
    mockS3Service.getBuffer.mockResolvedValue(buffer);

    const [first, second] = await Promise.all([
      service.validateExcel(buildRequest(), adminUser),
      service.validateExcel(buildRequest(), adminUser),
    ]);

    const firstVersion = first.data?.summary.activeDatasetVersion;
    const secondVersion = second.data?.summary.activeDatasetVersion;
    expect(firstVersion).not.toBe(secondVersion);
    expect([firstVersion, secondVersion].sort()).toEqual([1, 2]);
  });

  it('surfaces a row-level duplicate-key conflict with the existing "Duplicate ULB entries" message', async () => {
    mockFormModel.findOneAndUpdate.mockReturnValue(mockUpsertedForm({ activeDatasetVersion: 1 }));
    mockRowModel.insertMany.mockRejectedValue(
      new MongoServerError({
        message: 'E11000 duplicate key error',
        code: 11000,
        keyValue: { form: formOid, datasetVersion: 1, ulbId: ulbOid },
      }),
    );

    const buffer = makeXlsxBuffer([['C001', 'Alpha City', 500_000, 300_000, 200_000, 'population']]);
    mockS3Service.getBuffer.mockResolvedValue(buffer);

    await expect(service.validateExcel(buildRequest(), adminUser)).rejects.toMatchObject({
      response: {
        errors: {
          excelFile: [expect.objectContaining({ code: 'duplicate', message: 'Duplicate ULB entries detected.' })],
        },
      },
    });
  });

  it('surfaces a form-level duplicate-key conflict (two requests racing to create the same form) with an honest refresh message', async () => {
    mockFormModel.findOneAndUpdate.mockReturnValue({
      exec: jest.fn().mockRejectedValue(
        new MongoServerError({
          message: 'E11000 duplicate key error',
          code: 11000,
          keyValue: { state: stateOid, year: yearOid, installment: 1 },
        }),
      ),
    });

    const buffer = makeXlsxBuffer([['C001', 'Alpha City', 500_000, 300_000, 200_000, 'population']]);
    mockS3Service.getBuffer.mockResolvedValue(buffer);

    await expect(service.validateExcel(buildRequest(), adminUser)).rejects.toMatchObject({
      response: {
        errors: {
          excelFile: [
            expect.objectContaining({
              code: 'conflict',
              message: 'This form was just updated by another request. Please refresh and try again.',
            }),
          ],
        },
      },
    });

    expect(mockSession.abortTransaction).toHaveBeenCalled();
  });

  it('surfaces a transaction write-conflict (TransientTransactionError) with the same honest refresh message', async () => {
    mockFormModel.findOneAndUpdate.mockReturnValue(mockUpsertedForm({ activeDatasetVersion: 1 }));
    mockRowModel.insertMany.mockRejectedValue(
      new MongoServerError({ message: 'WriteConflict', code: 112, errorLabels: ['TransientTransactionError'] }),
    );

    const buffer = makeXlsxBuffer([['C001', 'Alpha City', 500_000, 300_000, 200_000, 'population']]);
    mockS3Service.getBuffer.mockResolvedValue(buffer);

    await expect(service.validateExcel(buildRequest(), adminUser)).rejects.toMatchObject({
      response: {
        errors: {
          excelFile: [
            expect.objectContaining({
              code: 'conflict',
              message: 'This form was just updated by another request. Please refresh and try again.',
            }),
          ],
        },
      },
    });
  });
});
