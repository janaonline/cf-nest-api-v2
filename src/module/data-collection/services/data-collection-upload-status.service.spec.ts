import { ForbiddenException, NotFoundException } from '@nestjs/common';
import { getModelToken } from '@nestjs/mongoose';
import { Test, TestingModule } from '@nestjs/testing';
import { Types } from 'mongoose';
import { S3Service } from 'src/core/s3/s3.service';
import type { AuthUser } from 'src/module/auth/auth-user.interface';
import { User } from 'src/schemas/user/user.schema';
import { Ulb } from 'src/schemas/ulb.schema';
import { Year } from 'src/schemas/year.schema';
import { DataCollection } from '../entities/data-collection.schema';
import { DataCollectionUploadLog } from '../entities/data-collection-upload-log.schema';
import { DataCollectionAuthorizationService } from './data-collection-authorization.service';
import { DataCollectionExcelService } from './data-collection-excel.service';
import { DataCollectionUploadStatusService } from './data-collection-upload-status.service';

const id = () => new Types.ObjectId();
const stateId = id();
const ulbA = { _id: id(), name: 'Alpha Municipality', censusCode: '800001', sbCode: null };
const ulbB = { _id: id(), name: 'Beta Municipality', censusCode: null, sbCode: '900002' };
const ulbNoCode = { _id: id(), name: 'No Code', censusCode: null, sbCode: null };
const y2425 = { _id: id(), year: '2024-25' };
const y2324 = { _id: id(), year: '2023-24' };
const editorId = id();

const ulbUser: AuthUser = {
  _id: id().toString(),
  role: 'ULB',
  scope: null,
  accessLevel: null,
  ulb: ulbA._id.toString(),
  state: stateId.toString(),
};
const stateUser: AuthUser = { ...ulbUser, _id: id().toString(), role: 'STATE', ulb: null };

/** Chainable query stub: find/findOne/findById(...).sort(...).lean() → result. */
const query = (result: unknown) => {
  const chain = { sort: jest.fn(), lean: jest.fn().mockResolvedValue(result) };
  chain.sort.mockReturnValue(chain);
  return chain;
};

describe('DataCollectionUploadStatusService', () => {
  let service: DataCollectionUploadStatusService;
  const dataCollectionModel = { find: jest.fn() };
  const uploadLogModel = { findOne: jest.fn(), findById: jest.fn() };
  const ulbModel = { find: jest.fn() };
  const yearModel = { find: jest.fn() };
  const userModel = { find: jest.fn() };
  const authorizationService = { getAllowedUlbFilter: jest.fn() };
  const s3Service = { presignGet: jest.fn() };
  const excelService = { getTemplateYears: jest.fn() };

  const makeLog = (overrides: Record<string, unknown> = {}) => ({
    _id: id(),
    userId: new Types.ObjectId(stateUser._id),
    actorType: 'STATE',
    stateId,
    fileName: 'march.xlsx',
    fileS3Key: 'data-collection/uploads/x/original.xlsx',
    errorReportS3Key: 'data-collection/uploads/x/errors.xlsx',
    status: 'VALIDATION_FAILED',
    period: 'Q3',
    templateVersion: '2026.1',
    rowsRead: 2,
    errorCount: 3,
    createdAt: new Date('2026-11-29T10:00:00Z'),
    ...overrides,
  });

  beforeEach(async () => {
    jest.clearAllMocks();
    yearModel.find.mockReturnValue(query([y2324, y2425]));
    ulbModel.find.mockReturnValue(query([ulbA, ulbB, ulbNoCode]));
    dataCollectionModel.find.mockReturnValue(
      query([
        {
          ulbId: ulbA._id,
          yearId: y2425._id,
          templateVersion: '2026.1',
          source: 'EXCEL_UPLOAD',
          updatedAt: new Date('2026-11-28T00:00:00Z'),
          lastModifiedBy: editorId,
          period: 'Q2',
        },
        { ulbId: ulbB._id, yearId: y2324._id, templateVersion: '2026.1', updatedAt: new Date('2026-01-01T00:00:00Z') },
      ]),
    );
    userModel.find.mockReturnValue(query([{ _id: editorId, name: 'Editor One' }]));
    uploadLogModel.findOne.mockReturnValue(query(null));
    authorizationService.getAllowedUlbFilter.mockReturnValue({ state: stateId, isActive: true });
    excelService.getTemplateYears.mockResolvedValue(['2021-22', '2022-23', '2023-24', '2024-25']);
    s3Service.presignGet.mockImplementation((key: string) => Promise.resolve(`https://signed/${key}`));

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        DataCollectionUploadStatusService,
        { provide: getModelToken(DataCollection.name), useValue: dataCollectionModel },
        { provide: getModelToken(DataCollectionUploadLog.name), useValue: uploadLogModel },
        { provide: getModelToken(Ulb.name), useValue: ulbModel },
        { provide: getModelToken(Year.name), useValue: yearModel },
        { provide: getModelToken(User.name), useValue: userModel },
        { provide: DataCollectionAuthorizationService, useValue: authorizationService },
        { provide: S3Service, useValue: s3Service },
        { provide: DataCollectionExcelService, useValue: excelService },
      ],
    }).compile();
    service = module.get(DataCollectionUploadStatusService);
  });

  describe('getStatus', () => {
    it('builds the ULB × year grid, latest year first, skipping ULBs without a public code', async () => {
      const result = await service.getStatus(stateUser);

      expect(result.years).toEqual(['2024-25', '2023-24']);
      expect(result.ulbs.map((u) => u.ulbCode)).toEqual(['800001', '900002']);
      expect(result.ulbs[0].years).toEqual([
        {
          yearCode: '2024-25',
          status: 'SUBMITTED',
          period: 'Q2',
          periodLabel: 'Up to Q2 (Apr–Sep)',
          allowedPeriods: ['Q2', 'Q3', 'ANNUAL'],
          templateVersion: '2026.1',
          lastUpdatedAt: new Date('2026-11-28T00:00:00Z'),
          source: 'EXCEL_UPLOAD',
          lastUpdatedBy: 'Editor One',
        },
        { yearCode: '2023-24', status: 'NOT_SUBMITTED', allowedPeriods: ['Q1', 'Q2', 'Q3', 'ANNUAL'] },
      ]);
      expect(result.periods.map((p) => p.value)).toEqual(['Q1', 'Q2', 'Q3', 'ANNUAL']);
      // Records written before uploads existed have no source: they came through the API
      expect(result.ulbs[1].years[1]).toEqual(
        expect.objectContaining({
          status: 'SUBMITTED',
          source: 'API',
          lastUpdatedBy: null,
          period: null,
          allowedPeriods: ['Q1', 'Q2', 'Q3', 'ANNUAL'],
        }),
      );
      expect(result.lastUpload).toBeNull();
    });

    it('scopes ULBs with the same filter as submit/modify authorization', async () => {
      await service.getStatus(ulbUser);
      expect(authorizationService.getAllowedUlbFilter).toHaveBeenCalledWith(
        expect.objectContaining({ actorType: 'ULB', ulbId: ulbUser.ulb }),
      );
    });

    it('limits the grid to one year when yearCode is given', async () => {
      yearModel.find.mockReturnValue(query([y2425]));
      const result = await service.getStatus(stateUser, '2024-25');
      expect(yearModel.find).toHaveBeenCalledWith({ isActive: true, year: { $in: ['2024-25'] } }, expect.anything());
      expect(result.years).toEqual(['2024-25']);
    });

    it('404s for a year that is not open', async () => {
      yearModel.find.mockReturnValue(query([]));
      await expect(service.getStatus(stateUser, '1999-00')).rejects.toThrow(NotFoundException);
    });

    it('offers only the years the current template lists (and that are active)', async () => {
      await service.getStatus(stateUser);
      expect(yearModel.find).toHaveBeenCalledWith(
        { isActive: true, year: { $in: ['2021-22', '2022-23', '2023-24', '2024-25'] } },
        expect.anything(),
      );
    });

    it("returns the user's last upload with short-lived signed links", async () => {
      const log = makeLog();
      uploadLogModel.findOne.mockReturnValue(query(log));
      const result = await service.getStatus(stateUser);

      expect(uploadLogModel.findOne).toHaveBeenCalledWith({ userId: new Types.ObjectId(stateUser._id) });
      expect(result.lastUpload).toEqual(
        expect.objectContaining({
          uploadId: log._id.toString(),
          status: 'VALIDATION_FAILED',
          period: 'Q3',
          periodLabel: 'Up to Q3 (Apr–Dec)',
          errorCount: 3,
          files: {
            original: 'https://signed/data-collection/uploads/x/original.xlsx',
            errorReport: 'https://signed/data-collection/uploads/x/errors.xlsx',
          },
          linksExpireInSeconds: 900,
        }),
      );
      expect(s3Service.presignGet).toHaveBeenCalledWith(expect.any(String), 900);
    });

    it('rejects users who cannot upload', async () => {
      await expect(service.getStatus({ ...stateUser, role: 'MoHUA' })).rejects.toThrow(ForbiddenException);
    });
  });

  describe('getUploadFiles', () => {
    it('lets the State read uploads made by its users', async () => {
      const log = makeLog({ userId: id() });
      uploadLogModel.findById.mockReturnValue(query(log));
      await expect(service.getUploadFiles(stateUser, log._id.toString())).resolves.toEqual(
        expect.objectContaining({ uploadId: log._id.toString() }),
      );
    });

    it('lets users of the same ULB read each other’s uploads', async () => {
      const log = makeLog({ userId: id(), actorType: 'ULB', ulbId: ulbA._id });
      uploadLogModel.findById.mockReturnValue(query(log));
      await expect(service.getUploadFiles(ulbUser, log._id.toString())).resolves.toBeDefined();
    });

    it("forbids another ULB's upload", async () => {
      const log = makeLog({ userId: id(), actorType: 'ULB', ulbId: ulbB._id });
      uploadLogModel.findById.mockReturnValue(query(log));
      await expect(service.getUploadFiles(ulbUser, log._id.toString())).rejects.toThrow(ForbiddenException);
    });

    it("forbids another State's upload", async () => {
      const log = makeLog({ userId: id(), stateId: id() });
      uploadLogModel.findById.mockReturnValue(query(log));
      await expect(service.getUploadFiles(stateUser, log._id.toString())).rejects.toThrow(ForbiddenException);
    });

    it('404s for an unknown upload', async () => {
      uploadLogModel.findById.mockReturnValue(query(null));
      await expect(service.getUploadFiles(stateUser, id().toString())).rejects.toThrow(NotFoundException);
    });

    it('returns null links when a file is missing or signing fails', async () => {
      const log = makeLog({ errorReportS3Key: undefined });
      uploadLogModel.findById.mockReturnValue(query(log));
      s3Service.presignGet.mockRejectedValueOnce(new Error('no creds'));
      const result = await service.getUploadFiles(stateUser, log._id.toString());
      expect(result.files).toEqual({ original: null, errorReport: null });
    });
  });
});
