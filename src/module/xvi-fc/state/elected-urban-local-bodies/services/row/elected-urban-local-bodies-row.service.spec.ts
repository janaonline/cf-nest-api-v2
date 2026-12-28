import { Test, TestingModule } from '@nestjs/testing';
import { getModelToken } from '@nestjs/mongoose';
import { BadRequestException, ForbiddenException, NotFoundException } from '@nestjs/common';
import { Types } from 'mongoose';
import { ElectedUrbanLocalBodiesRowService } from 'src/module/xvi-fc/state/elected-urban-local-bodies/services/row/elected-urban-local-bodies-row.service';
import { ElectedUrbanLocalBodiesForm } from 'src/schemas/xvi-fc/state/elected-urban-local-bodies-form.schema';
import { ElectedUrbanLocalBodiesFormHistory } from 'src/schemas/xvi-fc/state/elected-urban-local-bodies-form-history.schema';
import { ElectedUrbanLocalBodiesRow } from 'src/schemas/xvi-fc/state/elected-urban-local-bodies-row.schema';
import { ElectedUrbanLocalBodiesRowHistory } from 'src/schemas/xvi-fc/state/elected-urban-local-bodies-row-history.schema';
import { Ulb } from 'src/schemas/ulb.schema';
import { PmuRowReviewHelper } from 'src/module/xvi-fc/common/services/pmu-row-review.helper';
import { ElectedUrbanLocalBodiesValidator } from 'src/module/xvi-fc/state/elected-urban-local-bodies/validators/elected-urban-local-bodies.validator';
import { EulbFormJsonConfigService } from 'src/module/xvi-fc/state/elected-urban-local-bodies/services/form-json/elected-urban-local-bodies-form-json.service';
import type { EulbTypedFieldConfig } from 'src/module/xvi-fc/state/elected-urban-local-bodies/helpers/elected-urban-local-bodies-form-json.helpers';
import { ExcelService } from 'src/services/excel/excel.service';
import type { AuthUser } from 'src/module/auth/auth-user.interface';
import { Scope } from 'src/module/auth/enum/roles-xvi-fc.enum';
import { FORM_STATUS, FormHistoryAction } from 'src/common/constants/form-status.constants';
import type { XviFcValidationErrorMap } from 'src/module/xvi-fc/common/response/xvi-fc-api-response';
import { UlbEligibilityService } from 'src/module/ulb-eligibility/ulb-eligibility.service';

// ─── Helpers ─────────────────────────────────────────────────────────────────

/** Creates a chainable Mongoose Query-like mock that resolves to `value`. */
function q<T>(value: T) {
  const chain: Record<string, unknown> = {};
  for (const m of ['lean', 'select', 'sort', 'skip', 'limit', 'populate']) {
    chain[m] = jest.fn().mockReturnValue(chain);
  }
  chain['exec'] = jest.fn().mockResolvedValue(value);
  // Make thenable so it can be awaited without .exec() (e.g. findByIdAndUpdate, countDocuments)
  chain['then'] = (onFulfilled: (v: T) => unknown, onRejected?: (e: unknown) => unknown) =>
    Promise.resolve(value).then(onFulfilled, onRejected);
  chain['catch'] = (onRejected: (e: unknown) => unknown) => Promise.resolve(value).catch(onRejected);
  chain['finally'] = (onFinally: () => void) => Promise.resolve(value).finally(onFinally);
  return chain;
}

// ─── Fixtures ────────────────────────────────────────────────────────────────

const stateOid = new Types.ObjectId();
const yearOid = new Types.ObjectId();
const rowOid = new Types.ObjectId();
const formOid = new Types.ObjectId();
const userOid = new Types.ObjectId();

const adminUser: AuthUser = {
  _id: userOid.toString(),
  scope: Scope.ADMIN,
  state: null,
} as unknown as AuthUser;

const stateUser = (state: Types.ObjectId): AuthUser =>
  ({
    _id: userOid.toString(),
    scope: Scope.STATE,
    state,
  }) as unknown as AuthUser;

const mockForm = {
  _id: formOid,
  state: stateOid,
  year: yearOid,
  currentFormStatus: FORM_STATUS.IN_PROGRESS,
  activeDatasetVersion: 1,
  dbUlbCount: 10,
  maxAllowedExcelRows: 20,
  excelRowCount: 10,
  matchedDbUlbCount: 10,
  missingDbUlbCount: 0,
  extraExcelRowCount: 0,
  duplicateUlbCount: 0,
  errorRowCount: 0,
  validationStatus: 'VALID' as const,
};

const mockRow = {
  _id: rowOid,
  form: formOid,
  rowNumber: 1,
  censusCode: '1234567',
  ulbName: 'Test City',
  electedBodyStatus: 'Constituted',
  datasetVersion: 1,
  validationErrors: [],
};

const mockDbUlbRow = {
  ...mockRow,
  censusCode: 'DB_CODE',
  ulbName: 'DB City',
  ulbId: new Types.ObjectId(),
};

const updatedRow = { ...mockRow, electedBodyStatus: 'Not Constituted', dateOfConstitution: null, dateOfExpiry: null };

const mockRowTypedFields: EulbTypedFieldConfig[] = [
  {
    key: 'dateOfConstitution',
    label: 'Date on which the elected body is in place',
    formFieldType: 'date',
    fieldTypes: ['EULB_ROW_EDIT_FIELDS'],
    validations: [
      {
        name: 'minDate',
        validator: '2021-05-31',
        message: 'Date on which the elected body is in place cannot be before 31 May 2021.',
      },
      {
        name: 'maxDate',
        validator: 'TODAY',
        message: 'Date on which the elected body is in place cannot be a future date.',
      },
    ],
  },
  {
    key: 'dateOfExpiry',
    label: 'Date of Expiry',
    formFieldType: 'date',
    fieldTypes: ['EULB_ROW_EDIT_FIELDS'],
    validations: [
      { name: 'minDate', validator: 'TODAY', message: 'Date of Expiry cannot be before today.' },
      { name: 'maxDate', validator: '2030-03-31', message: 'Date of Expiry cannot be after 31 March 2030.' },
    ],
  },
  {
    key: 'remarks',
    label: 'Remarks',
    formFieldType: 'text',
    fieldTypes: ['EULB_ROW_EDIT_FIELDS'],
    validations: [{ name: 'maxlength', validator: 250, message: 'Remarks must not exceed 250 characters.' }],
  },
  {
    key: 'electedBodyStatus',
    label: 'Elected Body Status',
    formFieldType: 'select',
    fieldTypes: ['EULB_ROW_EDIT_FIELDS'],
    options: [
      { id: 'Constituted', label: 'Constituted' },
      { id: 'Not Constituted', label: 'Not Constituted' },
      { id: '6th Schedule', label: '6th Schedule' },
    ],
    validations: [{ name: 'required', validator: null, message: 'Elected Body Status is required.' }],
  },
  {
    key: 'censusCode',
    label: 'Census Code',
    formFieldType: 'text',
    fieldTypes: ['EULB_EXTRA_ULB_PORTAL_FIELDS'],
    validations: [
      { name: 'required', validator: null, message: 'Census code is required.' },
      { name: 'maxlength', validator: 10, message: 'Census code must not exceed 10 characters.' },
    ],
  },
  {
    key: 'ulbName',
    label: 'ULB Name',
    formFieldType: 'text',
    fieldTypes: ['EULB_EXTRA_ULB_PORTAL_FIELDS'],
    validations: [
      { name: 'required', validator: null, message: 'ULB name is required.' },
      { name: 'maxlength', validator: 250, message: 'ULB name must not exceed 250 characters.' },
    ],
  },
];

const mockEulbFormJsonConfigService = {
  loadFields: jest.fn().mockResolvedValue(mockRowTypedFields),
  loadExpiryPolicy: jest.fn().mockResolvedValue(null),
};

// ─── Tests ───────────────────────────────────────────────────────────────────

describe('ElectedUrbanLocalBodiesRowService', () => {
  let service: ElectedUrbanLocalBodiesRowService;
  let formModel: Record<string, jest.Mock>;
  let historyModel: Record<string, jest.Mock>;
  let rowModel: Record<string, jest.Mock>;
  let rowHistoryModel: Record<string, jest.Mock>;
  let validator: ElectedUrbanLocalBodiesValidator;
  let excelService: { generateExcel: jest.Mock };
  let mockSession: Record<string, jest.Mock>;

  beforeEach(async () => {
    mockSession = {
      startTransaction: jest.fn(),
      commitTransaction: jest.fn().mockResolvedValue(undefined),
      abortTransaction: jest.fn().mockResolvedValue(undefined),
      endSession: jest.fn().mockResolvedValue(undefined),
    };

    formModel = {
      findOne: jest.fn().mockReturnValue(q(mockForm)),
      findById: jest.fn().mockReturnValue(q(mockForm)),
      findByIdAndUpdate: jest.fn().mockReturnValue(q(mockForm)),
      db: { startSession: jest.fn().mockResolvedValue(mockSession) } as unknown as Record<string, jest.Mock>,
    };
    historyModel = { create: jest.fn().mockResolvedValue([{}]) };
    rowModel = {
      findOne: jest.fn().mockReturnValue(q(mockRow)),
      findByIdAndUpdate: jest.fn().mockReturnValue(q(updatedRow)),
      find: jest.fn().mockReturnValue(q([])),
      countDocuments: jest.fn().mockReturnValue(q(0)),
      deleteMany: jest.fn().mockReturnValue(q({ deletedCount: 0 })),
      bulkWrite: jest.fn().mockResolvedValue({ upsertedIds: {} }),
      db: { startSession: jest.fn().mockResolvedValue(mockSession) } as unknown as Record<string, jest.Mock>,
    };
    rowHistoryModel = { insertMany: jest.fn().mockResolvedValue([]) };
    const ulbModel = { findById: jest.fn().mockReturnValue(q(null)) };
    const mockValidator = {
      validatePortalUpdateFields: jest.fn().mockReturnValue([]),
      revalidateRow: jest.fn().mockReturnValue([]),
    };
    excelService = { generateExcel: jest.fn().mockResolvedValue(new ArrayBuffer(0)) };
    const ulbEligibilityService = {
      assertUlbEligibleForGrantCycle: jest.fn().mockResolvedValue(undefined),
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        ElectedUrbanLocalBodiesRowService,
        { provide: getModelToken(ElectedUrbanLocalBodiesForm.name), useValue: formModel },
        { provide: getModelToken(ElectedUrbanLocalBodiesFormHistory.name), useValue: historyModel },
        { provide: getModelToken(ElectedUrbanLocalBodiesRow.name), useValue: rowModel },
        { provide: getModelToken(ElectedUrbanLocalBodiesRowHistory.name), useValue: rowHistoryModel },
        { provide: getModelToken(Ulb.name), useValue: ulbModel },
        { provide: ElectedUrbanLocalBodiesValidator, useValue: mockValidator },
        { provide: ExcelService, useValue: excelService },
        { provide: EulbFormJsonConfigService, useValue: mockEulbFormJsonConfigService },
        { provide: UlbEligibilityService, useValue: ulbEligibilityService },
        PmuRowReviewHelper,
      ],
    }).compile();

    service = module.get(ElectedUrbanLocalBodiesRowService);
    validator = module.get(ElectedUrbanLocalBodiesValidator);
  });

  // ─── updateRow ───────────────────────────────────────────────────────────

  describe('updateRow', () => {
    it('returns success:true with row and validationSummary on valid update', async () => {
      const result = await service.updateRow(
        stateOid.toString(),
        yearOid.toString(),
        rowOid.toString(),
        { electedBodyStatus: 'Not Constituted' },
        adminUser,
        '127.0.0.1',
        'jest',
      );
      expect(result).toMatchObject({
        success: true,
        message: expect.any(String),
        data: {
          row: expect.anything(),
          validationSummary: expect.objectContaining({ validationStatus: expect.any(String) }),
        },
      });
    });

    it('throws ForbiddenException for a state user accessing a different state', async () => {
      const wrongStateUser = stateUser(new Types.ObjectId()); // different from stateOid
      await expect(
        service.updateRow(
          stateOid.toString(),
          yearOid.toString(),
          rowOid.toString(),
          {},
          wrongStateUser,
          '127.0.0.1',
          'jest',
        ),
      ).rejects.toThrow(ForbiddenException);
    });

    it('throws NotFoundException when the row does not exist', async () => {
      rowModel['findOne'] = jest.fn().mockReturnValue(q(null));
      await expect(
        service.updateRow(
          stateOid.toString(),
          yearOid.toString(),
          rowOid.toString(),
          {},
          adminUser,
          '127.0.0.1',
          'jest',
        ),
      ).rejects.toThrow(NotFoundException);
    });

    it('throws BadRequestException with errors as Record<string, XviFcValidationError[]> on validation failure', async () => {
      jest.spyOn(validator, 'validatePortalUpdateFields').mockReturnValue([
        {
          field: 'electedBodyStatus',
          code: 'invalid_enum',
          message: 'Status must be one of: Constituted, Not Constituted, 6th Schedule.',
        },
      ]);

      let caught: unknown;
      try {
        await service.updateRow(
          stateOid.toString(),
          yearOid.toString(),
          rowOid.toString(),
          { electedBodyStatus: 'INVALID' },
          adminUser,
          '127.0.0.1',
          'jest',
        );
      } catch (e) {
        caught = e;
      }

      expect(caught).toBeInstanceOf(BadRequestException);
      const response = (caught as BadRequestException).getResponse() as Record<string, unknown>;
      expect(typeof response['message']).toBe('string');
      expect((response['message'] as string).length).toBeGreaterThan(0);

      const errors = response['errors'];
      // errors must be a plain object keyed by field name, NOT an array
      expect(Array.isArray(errors)).toBe(false);
      expect(typeof errors).toBe('object');
      expect(errors).not.toBeNull();

      const errMap = errors as XviFcValidationErrorMap;
      expect(errMap).toHaveProperty('electedBodyStatus');
      expect(Array.isArray(errMap['electedBodyStatus'])).toBe(true);
      expect(errMap['electedBodyStatus'][0]).toMatchObject({ message: expect.any(String) });
    });

    it('preserves row context in data when validation fails', async () => {
      jest
        .spyOn(validator, 'validatePortalUpdateFields')
        .mockReturnValue([{ field: 'electedBodyStatus', code: 'invalid_enum', message: 'Invalid status' }]);

      let caught: unknown;
      try {
        await service.updateRow(
          stateOid.toString(),
          yearOid.toString(),
          rowOid.toString(),
          { electedBodyStatus: 'INVALID' },
          adminUser,
          '127.0.0.1',
          'jest',
        );
      } catch (e) {
        caught = e;
      }

      const response = (caught as BadRequestException).getResponse() as Record<string, unknown>;
      const data = response['data'] as Record<string, unknown>;
      expect(data).toMatchObject({
        rowId: rowOid.toString(),
        rowNumber: mockRow.rowNumber,
        censusCode: mockRow.censusCode,
        ulbName: mockRow.ulbName,
      });
    });

    it('ignores censusCode and ulbName from DTO and preserves stored values — identity fields are never portal-editable', async () => {
      rowModel['findOne'] = jest.fn().mockReturnValue(q(mockDbUlbRow));
      const updatedDbRow = { ...mockDbUlbRow };
      rowModel['findByIdAndUpdate'] = jest.fn().mockReturnValue(q(updatedDbRow));

      await service.updateRow(
        stateOid.toString(),
        yearOid.toString(),
        rowOid.toString(),
        { censusCode: 'IGNORED', ulbName: 'Ignored Name', electedBodyStatus: 'Not Constituted' },
        adminUser,
        '127.0.0.1',
        'jest',
      );
      const setArg = rowModel['findByIdAndUpdate'].mock.calls[0][1].$set as Record<string, unknown>;
      expect(setArg).not.toHaveProperty('censusCode');
      expect(setArg).not.toHaveProperty('ulbName');
    });

    it('groups multiple field errors under their respective field keys', async () => {
      jest.spyOn(validator, 'validatePortalUpdateFields').mockReturnValue([
        { field: 'electedBodyStatus', code: 'invalid_enum', message: 'Invalid status' },
        { field: 'remarks', code: 'maxlength', message: 'Remarks too long' },
      ]);

      let caught: unknown;
      try {
        await service.updateRow(
          stateOid.toString(),
          yearOid.toString(),
          rowOid.toString(),
          {},
          adminUser,
          '127.0.0.1',
          'jest',
        );
      } catch (e) {
        caught = e;
      }

      const response = (caught as BadRequestException).getResponse() as Record<string, unknown>;
      const errMap = response['errors'] as XviFcValidationErrorMap;
      expect(errMap).toHaveProperty('electedBodyStatus');
      expect(errMap).toHaveProperty('remarks');
    });

    // censusCode/ulbName are never portal-editable (see the DB_ULB-preservation test above), so
    // the duplicate-census-code-on-portal-edit checks that used to live here no longer apply —
    // that whole code path was removed along with EXTRA_ULB row editing.

    it('converts a Mongo 11000 duplicate-key error to a clean censusCode validation error', async () => {
      // Simulates a write-time 11000 from some other constraint; the catch block reports it via
      // the same censusCode-labeled duplicate message regardless of which field actually raced.
      rowModel['findOne'] = jest.fn().mockReturnValueOnce(q(mockRow)).mockReturnValueOnce(q(null));
      rowModel['findByIdAndUpdate'] = jest.fn().mockReturnValue({
        lean: () => ({
          exec: () => Promise.reject(Object.assign(new Error('E11000'), { code: 11000 })),
        }),
      });

      let caught: unknown;
      try {
        await service.updateRow(
          stateOid.toString(),
          yearOid.toString(),
          rowOid.toString(),
          { remarks: 'trigger write' },
          adminUser,
          '127.0.0.1',
          'jest',
        );
      } catch (e) {
        caught = e;
      }

      expect(caught).toBeInstanceOf(BadRequestException);
      const response = (caught as BadRequestException).getResponse() as Record<string, unknown>;
      const errMap = response['errors'] as XviFcValidationErrorMap;
      expect(errMap).toHaveProperty('censusCode');
      expect(errMap['censusCode'][0]).toMatchObject({ code: 'duplicate' });
    });
  });

  // ─── updateRow — row-level edit lock + resubmit (mixed-approval deadlock fix) ──────────────

  describe('updateRow — row lock and resubmit', () => {
    it('403s when the row has already been approved by PMU, even though the form itself is editable', async () => {
      rowModel['findOne'] = jest.fn().mockReturnValue(q({ ...mockRow, rowStatus: FORM_STATUS.UNDER_REVIEW_BY_MOHUA }));

      await expect(
        service.updateRow(
          stateOid.toString(),
          yearOid.toString(),
          rowOid.toString(),
          {},
          adminUser,
          '127.0.0.1',
          'jest',
        ),
      ).rejects.toThrow(ForbiddenException);
      expect(rowModel['findByIdAndUpdate']).not.toHaveBeenCalled();
    });

    it('allows editing a rejected row even while the form itself is still UNDER_REVIEW_BY_PMU (another row still pending)', async () => {
      formModel['findOne'] = jest
        .fn()
        .mockReturnValue(q({ ...mockForm, currentFormStatus: FORM_STATUS.UNDER_REVIEW_BY_PMU }));
      rowModel['findOne'] = jest.fn().mockReturnValue(q({ ...mockRow, rowStatus: FORM_STATUS.RETURNED_BY_PMU }));
      rowModel['findByIdAndUpdate'] = jest
        .fn()
        .mockReturnValue(q({ ...updatedRow, rowStatus: FORM_STATUS.RETURNED_BY_PMU }));

      await service.updateRow(
        stateOid.toString(),
        yearOid.toString(),
        rowOid.toString(),
        { electedBodyStatus: 'Not Constituted' },
        adminUser,
        '127.0.0.1',
        'jest',
      );

      expect(rowHistoryModel['insertMany']).toHaveBeenCalled();
      // Form was already UNDER_REVIEW_BY_PMU — no parent-status flip/history needed (fromStatus ===
      // toStatus); formModel.findByIdAndUpdate is still called once, but only by the unconditional
      // recalculateFormSummary at the end of updateRow, never with a currentFormStatus field.
      const parentUpdateCalls = formModel['findByIdAndUpdate'].mock.calls as Array<
        [unknown, { $set: Record<string, unknown> }]
      >;
      expect(parentUpdateCalls.every(([, update]) => !('currentFormStatus' in update.$set))).toBe(true);
      expect(historyModel['create']).not.toHaveBeenCalled();
    });

    it('edits and resubmits a rejected row in one action: row flips to UNDER_REVIEW_BY_PMU with history, and reopens the form (RETURNED_BY_PMU -> UNDER_REVIEW_BY_PMU) with a ROW_RESUBMIT entry', async () => {
      rowModel['findOne'] = jest.fn().mockReturnValue(q({ ...mockRow, rowStatus: FORM_STATUS.RETURNED_BY_PMU }));
      rowModel['findByIdAndUpdate'] = jest
        .fn()
        .mockReturnValue(q({ ...updatedRow, rowStatus: FORM_STATUS.RETURNED_BY_PMU }));
      // form currentFormStatus defaults to IN_PROGRESS in mockForm — override to the settled outcome
      // this scenario starts from.
      formModel['findOne'] = jest
        .fn()
        .mockReturnValue(q({ ...mockForm, currentFormStatus: FORM_STATUS.RETURNED_BY_PMU }));

      const result = await service.updateRow(
        stateOid.toString(),
        yearOid.toString(),
        rowOid.toString(),
        { electedBodyStatus: 'Not Constituted' },
        adminUser,
        '127.0.0.1',
        'jest',
      );

      const rowHistoryDocs = rowHistoryModel['insertMany'].mock.calls[0][0] as Array<{
        previousStatus: number;
        currentStatus: number;
      }>;
      expect(rowHistoryDocs[0]).toMatchObject({
        previousStatus: FORM_STATUS.RETURNED_BY_PMU,
        currentStatus: FORM_STATUS.UNDER_REVIEW_BY_PMU,
      });

      const parentSetArg = formModel['findByIdAndUpdate'].mock.calls[0][1].$set as Record<string, unknown>;
      expect(parentSetArg).toMatchObject({ currentFormStatus: FORM_STATUS.UNDER_REVIEW_BY_PMU });

      const historyDocs = historyModel['create'].mock.calls[0][0] as Array<{
        action: string;
        fromStatus: number;
        toStatus: number;
      }>;
      expect(historyDocs[0]).toMatchObject({
        action: FormHistoryAction.ROW_RESUBMIT,
        fromStatus: FORM_STATUS.RETURNED_BY_PMU,
        toStatus: FORM_STATUS.UNDER_REVIEW_BY_PMU,
      });

      expect(mockSession.commitTransaction).toHaveBeenCalled();
      expect((result.data as { row: { rowStatus: number } }).row.rowStatus).toBe(FORM_STATUS.UNDER_REVIEW_BY_PMU);
    });

    it('rolls back the transaction if the row-history/parent writes fail mid-resubmit', async () => {
      rowModel['findOne'] = jest.fn().mockReturnValue(q({ ...mockRow, rowStatus: FORM_STATUS.RETURNED_BY_PMU }));
      rowModel['findByIdAndUpdate'] = jest
        .fn()
        .mockReturnValue(q({ ...updatedRow, rowStatus: FORM_STATUS.RETURNED_BY_PMU }));
      rowModel['bulkWrite'] = jest.fn().mockRejectedValue(new Error('db error'));

      await expect(
        service.updateRow(
          stateOid.toString(),
          yearOid.toString(),
          rowOid.toString(),
          {},
          adminUser,
          '127.0.0.1',
          'jest',
        ),
      ).rejects.toThrow();

      expect(mockSession.abortTransaction).toHaveBeenCalled();
      expect(mockSession.commitTransaction).not.toHaveBeenCalled();
    });
  });

  // ─── getRows ─────────────────────────────────────────────────────────────

  describe('getRows', () => {
    it('returns success:true with paginated rows', async () => {
      rowModel['find'] = jest.fn().mockReturnValue(q([mockRow]));
      rowModel['countDocuments'] = jest.fn().mockReturnValue(q(1));

      const result = await service.getRows(stateOid.toString(), yearOid.toString(), { page: 1, limit: 50 }, adminUser);
      expect(result).toMatchObject({
        success: true,
        data: { rows: expect.any(Array), total: 1, page: 1, limit: 50 },
      });
    });

    it('escapes regex metacharacters in search instead of passing the raw string to RegExp', async () => {
      rowModel['find'] = jest.fn().mockReturnValue(q([]));
      rowModel['countDocuments'] = jest.fn().mockReturnValue(q(0));

      // An unescaped `new RegExp('Alpha(', 'i')` throws (unterminated group) — this must not.
      await expect(
        service.getRows(stateOid.toString(), yearOid.toString(), { search: 'Alpha(' }, adminUser),
      ).resolves.toMatchObject({ success: true });

      const filter = rowModel['find'].mock.calls[0][0] as Record<string, unknown>;
      const orClauses = filter['$or'] as Array<Record<string, unknown>>;
      const ulbNameRegex = orClauses.find((c) => 'ulbName' in c)?.['ulbName'] as RegExp;
      expect(ulbNameRegex).toBeInstanceOf(RegExp);
      expect(ulbNameRegex.source).toBe('Alpha\\(');
    });

    describe('term expiry', () => {
      beforeEach(() => {
        jest.useFakeTimers({ now: new Date('2026-12-22T06:00:00.000Z'), doNotFake: ['nextTick', 'setImmediate'] });
      });
      afterEach(() => jest.useRealTimers());

      it('marks ended and ending terms and reports the cutoff and how many rows it flags', async () => {
        rowModel['find'] = jest.fn().mockReturnValue(
          q([
            { ...mockRow, dateOfExpiry: new Date('2026-12-21T00:00:00.000Z') },
            { ...mockRow, dateOfExpiry: '2026-12-28' },
            { ...mockRow, dateOfExpiry: new Date('2031-11-22T00:00:00.000Z') },
            { ...mockRow, electedBodyStatus: '6th Schedule', dateOfExpiry: null },
          ]),
        );
        rowModel['countDocuments'] = jest.fn().mockReturnValueOnce(q(4)).mockReturnValueOnce(q(2));

        const result = await service.getRows(stateOid.toString(), yearOid.toString(), {}, adminUser);
        const data = result.data as {
          rows: Array<{ expiry: { state: string; daysLeft: number } | null }>;
          expiry: unknown;
        };

        expect(data.rows.map((r) => r.expiry?.state ?? null)).toEqual(['ENDED', 'FLAGGED', null, null]);
        expect(data.rows[1].expiry?.daysLeft).toBe(6);
        expect(data.expiry).toMatchObject({ today: '2026-12-22', cutoff: '2026-12-29', flaggedCount: 2 });
      });

      it('lists only the flagged rows when asked, next to the search', async () => {
        rowModel['find'] = jest.fn().mockReturnValue(q([]));
        rowModel['countDocuments'] = jest.fn().mockReturnValue(q(0));

        await service.getRows(
          stateOid.toString(),
          yearOid.toString(),
          { search: 'City', flaggedOnly: true, expiryBefore: '2027-01-31' },
          adminUser,
        );

        const filter = rowModel['find'].mock.calls[0][0] as Record<string, unknown>;
        expect(filter['$or']).toBeDefined();
        expect(filter['$and']).toEqual([expect.objectContaining({ electedBodyStatus: { $in: ['Constituted'] } })]);
      });
    });
  });

  // ─── getErrorSheet ────────────────────────────────────────────────────────

  describe('getErrorSheet', () => {
    const excludedRow = {
      rowNumber: 2,
      censusCode: 'NOT_IN_DB',
      ulbName: 'Some New City',
      electedBodyStatus: 'Not Constituted',
      validationErrors: [{ field: 'censusCode', code: 'unknownUlb', message: 'Unknown ULB.' }],
    };

    it('merges live DB rows with the excludedRows snapshot, sorted by rowNumber', async () => {
      formModel['findOne'] = jest.fn().mockReturnValue(q({ ...mockForm, excludedRows: [excludedRow] }));
      rowModel['find'] = jest.fn().mockReturnValue(q([{ ...mockDbUlbRow, rowNumber: 1, validationErrors: [] }]));

      await service.getErrorSheet(stateOid.toString(), yearOid.toString(), adminUser);

      expect(excelService.generateExcel).toHaveBeenCalledTimes(1);
      const [, rows] = excelService.generateExcel.mock.calls[0] as [unknown, Array<{ rowNumber: number }>];
      expect(rows.map((r) => r.rowNumber)).toEqual([1, 2]);
    });

    it('still generates a sheet when there are no live rows but excludedRows has entries', async () => {
      formModel['findOne'] = jest.fn().mockReturnValue(q({ ...mockForm, excludedRows: [excludedRow] }));
      rowModel['find'] = jest.fn().mockReturnValue(q([]));

      await expect(service.getErrorSheet(stateOid.toString(), yearOid.toString(), adminUser)).resolves.toBeDefined();
      expect(excelService.generateExcel).toHaveBeenCalledTimes(1);
    });

    it('throws BadRequestException when both live rows and excludedRows are empty', async () => {
      formModel['findOne'] = jest.fn().mockReturnValue(q({ ...mockForm, excludedRows: [] }));
      rowModel['find'] = jest.fn().mockReturnValue(q([]));

      await expect(service.getErrorSheet(stateOid.toString(), yearOid.toString(), adminUser)).rejects.toThrow(
        BadRequestException,
      );
    });
  });

  // ─── deleteUploadedExcel ──────────────────────────────────────────────────

  describe('deleteUploadedExcel', () => {
    it('clears the excludedRows snapshot alongside the rest of the validation summary', async () => {
      await service.deleteUploadedExcel(stateOid.toString(), yearOid.toString(), adminUser, '127.0.0.1', 'jest');

      const [, update] = formModel['findByIdAndUpdate'].mock.calls[0] as [unknown, Record<string, unknown>];
      expect((update['$set'] as Record<string, unknown>)['excludedRows']).toEqual([]);
    });
  });
});
