import {
  BadRequestException,
  ForbiddenException,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { getModelToken } from '@nestjs/mongoose';
import { Test, TestingModule } from '@nestjs/testing';
import { Types } from 'mongoose';
import { S3Service } from 'src/core/s3/s3.service';
import ExcelJS from 'exceljs';
import type { AuthUser } from 'src/module/auth/auth-user.interface';
import { LineItemsLegendService } from 'src/module/line-items-legends/line-items-legend.service';
import type { LineItemLegendForValidation } from 'src/module/line-items-legends/types';
import { DATA_COLLECTION_SOURCE } from '../constant';
import { DataCollectionUploadLog } from '../entities/data-collection-upload-log.schema';
import { buildTemplateWorkbook, type Cells } from '../excel/data-collection-excel.test-utils';
import type { DataCollectionValidationIssue } from '../types/data-collection.types';
import { DataCollectionExcelService } from './data-collection-excel.service';
import { DataCollectionService } from './data-collection.service';

const ulbUser: AuthUser = {
  _id: '64b000000000000000000001',
  role: 'ULB',
  scope: null,
  accessLevel: null,
  ulb: '64b000000000000000000002',
  state: '64b000000000000000000003',
};
const stateUser: AuthUser = { ...ulbUser, role: 'STATE', ulb: null };

/** Rule book matching the test workbook: 110 = 11001 + 11002, 110 must be > 0. */
const legends: LineItemLegendForValidation[] = [
  {
    nmamCode: '110',
    name: 'Tax Revenue',
    accountHead: 'INCOME',
    level: 1,
    parentCode: null,
    rules: [
      { type: 'formula', operation: 'sum', operands: ['11001', '11002'] },
      { type: 'comparison', operator: '>', value: 0 },
    ],
  },
  { nmamCode: '11001', name: 'Property Tax', accountHead: 'INCOME', level: 2, parentCode: '110', rules: [] },
  { nmamCode: '11002', name: 'Water tax', accountHead: 'INCOME', level: 2, parentCode: '110', rules: [] },
  {
    nmamCode: 'computed.totIncome',
    name: 'Total Income',
    accountHead: 'COMPUTED',
    level: 1,
    parentCode: null,
    isComputed: true,
    rules: [{ type: 'formula', operation: 'sum', operands: ['110'] }],
  },
];

const file = (cells: Cells, originalname = 'filled.xlsx') => ({ buffer: buildTemplateWorkbook(cells), originalname });

const readReportRows = async (base64: string): Promise<string[][]> => {
  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.load(Buffer.from(base64, 'base64') as unknown as ArrayBuffer);
  const rows: string[][] = [];
  workbook
    .getWorksheet('Errors')
    ?.eachRow((row) => rows.push((row.values as unknown[]).slice(1).map((v) => String(v))));
  return rows;
};

/** In-memory stand-in for an upload log document: create() returns it, save() snapshots its state. */
type FakeLog = Record<string, unknown> & { _id: Types.ObjectId; createdAt: Date; save: jest.Mock };

describe('DataCollectionExcelService', () => {
  let service: DataCollectionExcelService;
  const dataCollectionService = { validateSubmission: jest.fn(), upsert: jest.fn() };
  const legendService = { getActiveLegendsForValidation: jest.fn() };
  const s3Service = { uploadPrivate: jest.fn() };
  let log: FakeLog;
  const uploadLogModel = {
    create: jest.fn((data: Record<string, unknown>) => {
      log = { ...data, _id: new Types.ObjectId(), createdAt: new Date('2026-11-29T10:00:00Z'), save: jest.fn() };
      return Promise.resolve(log);
    }),
  };

  beforeEach(async () => {
    jest.clearAllMocks();
    dataCollectionService.validateSubmission.mockResolvedValue({ exists: false, errors: [] });
    dataCollectionService.upsert.mockResolvedValue('SUBMITTED');
    legendService.getActiveLegendsForValidation.mockResolvedValue(legends);
    s3Service.uploadPrivate.mockImplementation((key: string) => Promise.resolve(key));

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        DataCollectionExcelService,
        { provide: DataCollectionService, useValue: dataCollectionService },
        { provide: LineItemsLegendService, useValue: legendService },
        { provide: S3Service, useValue: s3Service },
        { provide: getModelToken(DataCollectionUploadLog.name), useValue: uploadLogModel },
      ],
    }).compile();
    service = module.get(DataCollectionExcelService);
  });

  /** Every upload sends a period; Q2 unless a test says otherwise. */
  const upload = (...args: Parameters<DataCollectionExcelService['upload']>) =>
    service.upload(args[0], args[1], { period: 'Q2', ...args[2] });

  describe('getTemplate', () => {
    it('returns the approved template for the default version', async () => {
      const { buffer, fileName } = await service.getTemplate();
      expect(fileName).toBe('ULB_Financial_Data_Template_v2026.1.xlsx');
      expect(buffer.length).toBeGreaterThan(0);
    });

    it('404s for a version without a template file', async () => {
      await expect(service.getTemplate('2099.1')).rejects.toThrow(NotFoundException);
    });

    it('reads the year dropdown of the bundled template once', async () => {
      await expect(service.getTemplateYears()).resolves.toEqual(['2021-22', '2022-23', '2023-24', '2024-25']);
      await expect(service.getTemplateYears('2099.1')).resolves.toEqual([]);
    });

    it('rejects a malformed version (no path traversal)', async () => {
      await expect(service.getTemplate('../../etc/passwd')).rejects.toThrow(BadRequestException);
    });
  });

  describe('upload — request checks', () => {
    it('requires a file', async () => {
      await expect(upload(undefined, ulbUser)).rejects.toThrow(BadRequestException);
    });

    it('accepts only .xlsx files', async () => {
      await expect(upload(file({}, 'data.csv'), ulbUser)).rejects.toThrow(BadRequestException);
    });

    it.each(['MoHUA', 'ADMIN', 'PARTNER'])('rejects a %s user', async (role) => {
      await expect(upload(file({ A10: 'C1', C10: '2022-23', G10: 5 }), { ...ulbUser, role })).rejects.toThrow(
        ForbiddenException,
      );
    });
  });

  describe('upload — validation failures (nothing saved)', () => {
    it('returns an error report for a file that is not the template', async () => {
      const result = await upload({ buffer: Buffer.from('nope'), originalname: 'x.xlsx' }, ulbUser);
      expect(result.status).toBe('VALIDATION_FAILED');
      expect(result.errorReport?.fileName).toBe('Upload_Errors_x.xlsx');
      expect(dataCollectionService.upsert).not.toHaveBeenCalled();
    });

    it('reports a template version that has no active rule book', async () => {
      legendService.getActiveLegendsForValidation.mockResolvedValue([]);
      const result = await upload(file({ A10: 'C1', C10: '2022-23', G10: 5 }), ulbUser);
      expect(result.issues[0].message).toContain('Template version 2026.1 is not active');
    });

    it('reports template codes that are not in the rule book', async () => {
      legendService.getActiveLegendsForValidation.mockResolvedValue(legends.filter((l) => l.nmamCode !== '11002'));
      const result = await upload(file({ A10: 'C1', C10: '2022-23', G10: 5 }), ulbUser);
      expect(result.issues).toEqual([expect.objectContaining({ cell: 'H6', lineItemCode: '11002', ruleId: 'G04' })]);
    });

    it('reports an empty file', async () => {
      const result = await upload(file({}), ulbUser);
      expect(result.issues[0].message).toContain('No data found');
    });

    it('combines parser issues and dry-run issues, locates them and saves nothing', async () => {
      const comparisonIssue: DataCollectionValidationIssue = {
        lineItemCode: '110',
        value: 0,
        severity: 'ERROR',
        message: 'lineItemCode: 110 must be > 0. Received: 0.',
        validationRule: { type: 'comparison', operator: '>', value: 0 },
        received: 0,
      };
      dataCollectionService.validateSubmission.mockResolvedValueOnce({ exists: false, errors: [comparisonIssue] });

      const result = await upload(
        file({ A10: 'C1', C10: '2022-23', G10: 0, A11: 'C2', C11: '2022-23', G11: 'NA' }),
        ulbUser,
      );

      expect(result.status).toBe('VALIDATION_FAILED');
      expect(result.summary).toEqual(expect.objectContaining({ rowsRead: 2, rowsWithErrors: 2, errorCount: 2 }));
      expect(result.issues).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ rowNumber: 11, cell: 'G11', ruleId: 'S05', lineItemName: 'Property Tax' }),
          expect.objectContaining({
            rowNumber: 10,
            cell: 'F10',
            lineItemCode: '110',
            lineItemName: 'Tax Revenue',
            ruleId: 'V01',
            message: 'Tax Revenue must be more than 0. Received 0.',
          }),
        ]),
      );
      // Rows with only cell-level problems are still rule-checked so every error shows at once
      expect(dataCollectionService.validateSubmission).toHaveBeenCalledTimes(2);
      expect(dataCollectionService.upsert).not.toHaveBeenCalled();

      const rows = await readReportRows(result.errorReport!.base64);
      expect(rows[0]).toEqual(expect.arrayContaining(['Excel Row', 'Cell', 'Rule ID']));
      expect(rows.slice(1).map((r) => [r[1], r[4], r[8]])).toEqual([
        ['10', 'F10', 'V01'],
        ['11', 'G11', 'S05'],
      ]);
    });

    it('does not rule-check a row whose ULB code is missing', async () => {
      await upload(file({ C10: '2022-23', G10: 5 }), ulbUser);
      expect(dataCollectionService.validateSubmission).not.toHaveBeenCalled();
    });

    it('words a missing mandatory total as "fill its sub-items"', async () => {
      dataCollectionService.validateSubmission.mockResolvedValueOnce({
        exists: false,
        errors: [
          {
            lineItemCode: '110',
            value: undefined,
            severity: 'ERROR',
            message:
              'Business validation for lineItemCode 110 cannot be validated because the line item was not submitted.',
            validationRule: { type: 'comparison', operator: '>', value: 0 },
          },
        ],
      });
      const result = await upload(file({ A10: 'C1', C10: '2022-23', G10: 5 }), ulbUser);
      expect(result.issues[0].message).toBe(
        'Tax Revenue is required and must be more than 0. Enter the amounts of its sub-items; this total is calculated from them.',
      );
    });

    it.each([
      ["Year '1999-00' not found.", 'C10', 'S02'],
      ['Client is not allowed to access this ULB.', 'A10', 'S03'],
    ])('maps the record-level issue "%s" to %s / %s', async (message, cell, ruleId) => {
      dataCollectionService.validateSubmission.mockResolvedValueOnce({
        exists: false,
        errors: [{ lineItemCode: '', value: null, severity: 'ERROR', message }],
      });
      const result = await upload(file({ A10: 'C1', C10: '2022-23', G10: 5 }), ulbUser);
      expect(result.issues[0]).toEqual(expect.objectContaining({ cell, ruleId }));
    });
  });

  describe('upload — success', () => {
    it('dry-runs then upserts every row in REPLACE mode with derived totals, as the uploading user', async () => {
      dataCollectionService.upsert.mockResolvedValueOnce('SUBMITTED').mockResolvedValueOnce('MODIFIED');

      const result = await upload(
        file({ A10: 802992, C10: '2022-23', G10: 500, H10: 20, A11: 'C2', C11: '2022-23', G11: 1 }),
        stateUser,
        { ip: '1.2.3.4', userAgent: 'jest' },
      );

      expect(result.status).toBe('SUCCESS');
      expect(result.summary).toEqual(expect.objectContaining({ submitted: 1, modified: 1, failed: 0 }));
      const [payload, actor, meta, options] = dataCollectionService.upsert.mock.calls[0] as unknown[];
      expect(payload).toEqual({
        ulbCode: '802992',
        yearCode: '2022-23',
        templateVersion: '2026.1',
        lineItems: { '11001': 500, '11002': 20, '110': 520 },
      });
      expect(actor).toEqual({ actorType: 'STATE', stateId: stateUser.state, userId: stateUser._id });
      expect(meta).toEqual({
        ip: '1.2.3.4',
        userAgent: 'jest',
        source: DATA_COLLECTION_SOURCE.EXCEL_UPLOAD,
        uploadLogId: log._id.toString(),
        period: 'Q2',
      });
      expect(options).toEqual({ lineItemsMode: 'REPLACE' });
      expect(dataCollectionService.validateSubmission).toHaveBeenCalledWith(payload, actor, options);
    });

    it('scopes a ULB user to their own ULB', async () => {
      await upload(file({ A10: 'C1', C10: '2022-23', G10: 5 }), ulbUser);
      const actor = (dataCollectionService.upsert.mock.calls[0] as unknown[])[1];
      expect(actor).toEqual({ actorType: 'ULB', ulbId: ulbUser.ulb, stateId: ulbUser.state, userId: ulbUser._id });
    });

    it('reports PARTIALLY_SAVED when a row fails after validation passed', async () => {
      dataCollectionService.upsert
        .mockResolvedValueOnce('SUBMITTED')
        .mockRejectedValueOnce(new Error('version conflict'));
      const result = await upload(
        file({ A10: 'C1', C10: '2022-23', G10: 5, A11: 'C2', C11: '2022-23', G11: 6 }),
        ulbUser,
      );
      expect(result.status).toBe('PARTIALLY_SAVED');
      expect(result.rows[1]).toEqual(
        expect.objectContaining({ rowNumber: 11, outcome: 'FAILED', message: 'version conflict' }),
      );
    });
  });

  describe('upload — S3 first and upload log', () => {
    const goodFile = () => file({ A10: 'C1', C10: '2022-23', G10: 5 });

    it('logs the upload and stores the original in S3 before parsing', async () => {
      const result = await upload(goodFile(), ulbUser, { ip: '1.2.3.4' });

      expect(uploadLogModel.create).toHaveBeenCalledWith(
        expect.objectContaining({ actorType: 'ULB', fileName: 'filled.xlsx', status: 'PROCESSING', ip: '1.2.3.4' }),
      );
      const folder = `data-collection/uploads/${String(ulbUser.state)}/2026-11-29/${log._id.toString()}`;
      expect(s3Service.uploadPrivate).toHaveBeenCalledWith(
        `${folder}/original.xlsx`,
        expect.any(Buffer),
        expect.any(String),
      );
      expect(s3Service.uploadPrivate.mock.invocationCallOrder[0]).toBeLessThan(
        legendService.getActiveLegendsForValidation.mock.invocationCallOrder[0],
      );
      expect(result.uploadId).toBe(log._id.toString());
      expect(log).toEqual(
        expect.objectContaining({
          status: 'SUCCESS',
          fileS3Key: `${folder}/original.xlsx`,
          rowsRead: 1,
          errorCount: 0,
        }),
      );
      expect(log.rows).toEqual([expect.objectContaining({ rowNumber: 10, outcome: 'SUBMITTED' })]);
      expect(log.save).toHaveBeenCalled();
    });

    it('stores the error report in S3 for a failed upload', async () => {
      await upload(file({ A10: 'C1', C10: '2022-23', G10: 'NA' }), ulbUser);
      expect(log.status).toBe('VALIDATION_FAILED');
      expect(log.errorReportS3Key).toMatch(/\/errors\.xlsx$/);
      expect(s3Service.uploadPrivate).toHaveBeenCalledTimes(2);
    });

    it('does not process the file when S3 is unavailable, and marks the upload FAILED', async () => {
      s3Service.uploadPrivate.mockRejectedValueOnce(new Error('S3 down'));
      await expect(upload(goodFile(), ulbUser)).rejects.toThrow(ServiceUnavailableException);
      expect(log).toEqual(expect.objectContaining({ status: 'FAILED', failureReason: 'S3_UPLOAD_FAILED' }));
      expect(legendService.getActiveLegendsForValidation).not.toHaveBeenCalled();
      expect(dataCollectionService.upsert).not.toHaveBeenCalled();
    });

    it('marks the upload FAILED when processing throws', async () => {
      legendService.getActiveLegendsForValidation.mockRejectedValueOnce(new Error('db down'));
      await expect(upload(goodFile(), ulbUser)).rejects.toThrow('db down');
      expect(log).toEqual(expect.objectContaining({ status: 'FAILED', failureReason: 'PROCESSING_ERROR' }));
    });

    it('still returns the error report when storing it in S3 fails', async () => {
      s3Service.uploadPrivate
        .mockImplementationOnce((key: string) => Promise.resolve(key))
        .mockRejectedValueOnce(new Error('S3 down'));
      const result = await upload(file({ A10: 'C1', C10: '2022-23', G10: 'NA' }), ulbUser);
      expect(result.errorReport?.base64).toBeTruthy();
      expect(log.errorReportS3Key).toBeUndefined();
      expect(log.status).toBe('VALIDATION_FAILED');
    });
  });

  describe('upload — period', () => {
    const goodFile = () => file({ A10: 'C1', C10: '2022-23', G10: 5 });

    it('requires a valid period', async () => {
      await expect(service.upload(goodFile(), ulbUser, {})).rejects.toThrow(BadRequestException);
      await expect(service.upload(goodFile(), ulbUser, { period: 'Q5' as never })).rejects.toThrow(BadRequestException);
      expect(uploadLogModel.create).not.toHaveBeenCalled();
    });

    it('records the period on the upload log and in the result', async () => {
      const result = await upload(goodFile(), ulbUser, { period: 'Q3' });
      expect(uploadLogModel.create).toHaveBeenCalledWith(expect.objectContaining({ period: 'Q3' }));
      expect(result.period).toBe('Q3');
      expect((dataCollectionService.upsert.mock.calls[0] as unknown[])[2]).toEqual(
        expect.objectContaining({ period: 'Q3' }),
      );
    });

    it.each([
      ['Q2', 'Q1'],
      ['ANNUAL', 'Q3'],
    ])('rejects an earlier period over stored %s (uploading %s) and saves nothing', async (stored, selected) => {
      dataCollectionService.validateSubmission.mockResolvedValueOnce({
        exists: true,
        existingPeriod: stored,
        errors: [],
      });
      const result = await upload(goodFile(), ulbUser, { period: selected as never });
      expect(result.status).toBe('VALIDATION_FAILED');
      expect(result.issues).toEqual([expect.objectContaining({ ruleId: 'P01', cell: 'C10', rowNumber: 10 })]);
      expect(result.issues[0].message).toContain('already has data for');
      expect(dataCollectionService.upsert).not.toHaveBeenCalled();
    });

    it.each([
      ['Q2', 'Q2'],
      ['Q2', 'ANNUAL'],
      [undefined, 'Q1'],
    ])('allows stored %s → %s (correction, later period, or API record without a period)', async (stored, selected) => {
      dataCollectionService.validateSubmission.mockResolvedValueOnce({
        exists: true,
        existingPeriod: stored,
        errors: [],
      });
      const result = await upload(goodFile(), ulbUser, { period: selected as never });
      expect(result.status).toBe('SUCCESS');
    });
  });
});
