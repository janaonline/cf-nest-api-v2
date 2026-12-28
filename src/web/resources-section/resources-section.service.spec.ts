import { getModelToken } from '@nestjs/mongoose';
import { Test, TestingModule } from '@nestjs/testing';
import { BadRequestException } from '@nestjs/common';
import { getQueueToken } from '@nestjs/bullmq';
import { PipelineStage, Types } from 'mongoose';
import { getBudgetPipeline, getPublicUlbsPipeline, getXviFcFilesPipeline } from './constants';
import { QueryResourcesSectionDto } from './dto/query-resources-section.dto';
import { ResourcesSectionService } from './resources-section.service';
import { Ulb } from 'src/schemas/ulb.schema';
import { DataCollectionForm } from 'src/schemas/data-collection-form-schema';
import { BudgetDocument } from 'src/schemas/budget-document.schema';
import { EmailList } from 'src/schemas/email-list';
import { OmUlb } from 'src/schemas/xvi-fc/mohua/om-ulb.schema';
import { YEARS } from 'src/shared/constants/years.constant';

describe('ResourcesSectionService', () => {
  let service: ResourcesSectionService;
  let mockUlbModel: any;
  let mockDataCollectionModel: any;
  let mockBudgetDocModel: any;
  let mockEmailListModel: any;
  let mockOmUlbModel: any;
  let mockQueue: any;
  // One ULB with a generated OM for design year 2026-27.
  const publicUlbs = [{ _id: new Types.ObjectId(YEARS['2026-27']), ulbs: [new Types.ObjectId()] }];

  beforeEach(async () => {
    mockUlbModel = {
      aggregate: jest.fn().mockReturnThis(),
      exec: jest.fn().mockResolvedValue([{ _id: 'ulb1', name: 'ULB 1' }]),
    };

    mockDataCollectionModel = {
      aggregate: jest.fn().mockReturnThis(),
      exec: jest.fn().mockResolvedValue([{ _id: 'dcf1', files: [] }]),
    };

    mockBudgetDocModel = {
      aggregate: jest.fn().mockReturnThis(),
      exec: jest.fn().mockResolvedValue([{ _id: 'budget1', files: [] }]),
    };

    mockEmailListModel = {
      findOne: jest.fn().mockReturnThis(),
      lean: jest.fn().mockResolvedValue({ email: 'test@example.com', isVerified: true }),
    };

    mockOmUlbModel = {
      aggregate: jest.fn().mockReturnThis(),
      exec: jest.fn().mockResolvedValue(publicUlbs),
    };

    mockQueue = {
      add: jest.fn().mockResolvedValue({ id: 'job-123' }),
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        ResourcesSectionService,
        {
          provide: getModelToken(Ulb.name),
          useValue: mockUlbModel,
        },
        {
          provide: getModelToken(DataCollectionForm.name),
          useValue: mockDataCollectionModel,
        },
        {
          provide: getModelToken(BudgetDocument.name),
          useValue: mockBudgetDocModel,
        },
        {
          provide: getModelToken(EmailList.name),
          useValue: mockEmailListModel,
        },
        {
          provide: getModelToken(OmUlb.name),
          useValue: mockOmUlbModel,
        },
        {
          provide: getQueueToken('zipResources'),
          useValue: mockQueue,
        },
      ],
    }).compile();

    service = module.get<ResourcesSectionService>(ResourcesSectionService);
  });

  it('should be defined', () => {
    expect(service).toBeDefined();
  });

  describe('getFiles()', () => {
    const payload: QueryResourcesSectionDto = {
      ulb: '5dd006d4ffbcc50cfd92c87c',
      state: '5dcf9d7316a06aed41c748ec',
      ulbType: '5dcfa67543263a0e75c71697',
      popCat: '500K-1M',
      auditType: 'audited',
      year: '2020-21',
      downloadType: 'Raw Data PDF',
    };

    it('should return bad request if either state or ulb is not present', async () => {
      const invalidQuery: QueryResourcesSectionDto = {
        downloadType: 'Raw Data PDF',
        year: '2020-21',
        ulb: '',
        state: '',
        ulbType: '',
        popCat: '',
        auditType: 'audited',
      };

      await expect(service.getFiles(invalidQuery)).rejects.toThrow(BadRequestException);
    });

    it('should handle Raw Data PDF download', async () => {
      const query: QueryResourcesSectionDto = {
        ...payload,
        year: '2020-21',
      };

      const spy = jest.spyOn(service, 'handleRawPdfDownload').mockResolvedValue({
        success: true,
        message: 'Files retrieved',
        data: [],
      });

      const result = await service.getFiles(query);

      expect(result).toBeDefined();
      spy.mockRestore();
    });

    it('should handle Budget PDF download', async () => {
      const query: QueryResourcesSectionDto = {
        ...payload,
        downloadType: 'Budget PDF',
      };

      const spy = jest.spyOn(service, 'getBudget').mockResolvedValue({
        success: true,
        message: 'Budget retrieved',
        data: [],
      });

      const result = await service.getFiles(query);

      expect(result).toBeDefined();
      spy.mockRestore();
    });
  });

  describe('handleRawPdfDownload()', () => {
    it('should call getRawFiles1920Onwards for year 2019-20 onwards', async () => {
      const query: QueryResourcesSectionDto = {
        ulb: 'ulb-123',
        state: 'state-456',
        downloadType: 'Raw Data PDF',
        year: '2020-21',
        ulbType: 'type-1',
        popCat: '100K-500K',
        auditType: 'audited',
      };

      const spy = jest.spyOn(service, 'getRawFiles1920Onwards').mockResolvedValue({
        success: true,
        message: '',
        data: [],
      });

      const result = await service.handleRawPdfDownload(query);

      expect(result).toBeDefined();
      spy.mockRestore();
    });

    it('should call getRawFilesBefore1920 for year before 2019-20', async () => {
      const query: QueryResourcesSectionDto = {
        ulb: 'ulb-123',
        state: 'state-456',
        downloadType: 'Raw Data PDF',
        year: '2018-19',
        ulbType: 'type-1',
        popCat: '100K-500K',
        auditType: 'audited',
      };

      const spy = jest.spyOn(service, 'getRawFilesBefore1920').mockResolvedValue({
        success: true,
        message: '',
        data: [],
      });

      const result = await service.handleRawPdfDownload(query);

      expect(result).toBeDefined();
      spy.mockRestore();
    });
  });

  describe('zipData()', () => {
    it('should enqueue a zip job', async () => {
      const validObjectId = new Types.ObjectId().toString();
      const query: QueryResourcesSectionDto = {
        ulb: validObjectId,
        state: validObjectId,
        downloadType: 'Raw Data PDF',
        year: '2021-22',
        ulbType: validObjectId,
        popCat: '100K-500K',
        auditType: 'audited',
        email: 'test@example.com',
      };

      // Mock the handleRawPdfDownload method to return data
      jest.spyOn(service, 'handleRawPdfDownload').mockResolvedValue({
        success: true,
        message: 'Files ready',
        data: [{ key: 'file1.pdf', size: 1000 }],
      });

      mockEmailListModel.lean.mockResolvedValue({ email: 'test@example.com', isVerified: true });
      mockQueue.add.mockResolvedValue({ id: 'job-123' });

      const result = await service.zipData(query);

      expect(result).toBeDefined();
      expect(mockQueue.add).toHaveBeenCalled();
    });

    it('should handle queue errors gracefully', async () => {
      const validObjectId = new Types.ObjectId().toString();
      const query: QueryResourcesSectionDto = {
        ulb: validObjectId,
        state: validObjectId,
        downloadType: 'Raw Data PDF',
        year: '2021-22',
        ulbType: validObjectId,
        popCat: '100K-500K',
        auditType: 'audited',
        email: 'test@example.com',
      };

      jest.spyOn(service, 'handleRawPdfDownload').mockResolvedValue({
        success: true,
        message: 'Files ready',
        data: [{ key: 'file1.pdf', size: 1000 }],
      });

      mockEmailListModel.lean.mockResolvedValue({ email: 'test@example.com', isVerified: true });
      mockQueue.add.mockRejectedValue(new Error('Queue error'));

      await expect(service.zipData(query)).rejects.toThrow('Queue error');
    });
  });

  describe('getRawFiles1920Onwards()', () => {
    const validObjectId = new Types.ObjectId().toString();
    const query = {
      ulb: validObjectId,
      state: validObjectId,
      downloadType: 'Raw Data PDF',
      year: '2024-25',
      ulbType: validObjectId,
      popCat: '100K-500K',
      auditType: 'audited',
    } as QueryResourcesSectionDto;

    // The $match applied to xvifc_annualaccounts.
    const getXviFcMatch = (q: QueryResourcesSectionDto) => {
      const lookup = getXviFcFilesPipeline(q, publicUlbs).find(
        (stage): stage is PipelineStage.Lookup => '$lookup' in stage && stage.$lookup.from === 'xvifc_annualaccounts',
      );
      return (lookup?.$lookup.pipeline?.[0] as PipelineStage.Match).$match;
    };

    it('should return XVI FC files first, then 15th FC files', async () => {
      const xviFc = { _id: 'ulb1', ulbId: 'ulb1', files: [{ name: 'Balance Sheet', url: 'xvi-fc/a.pdf' }] };
      const fifteenthFc = { _id: 'ulb2', ulbId: 'ulb2', files: [{ name: 'Balance Sheet', url: '/ULB/b.pdf' }] };
      mockUlbModel.exec.mockResolvedValueOnce([xviFc]).mockResolvedValueOnce([fifteenthFc]);

      const result = await service.getRawFiles1920Onwards(query);

      expect(result.data).toEqual([xviFc, fifteenthFc]);
      expect(result.message).toBe('2 ULB(s) found for selected filters.');
    });

    it('should keep both files apart when a ULB is in both sources', async () => {
      const xviFc = [
        { _id: 'ulb1', ulbId: 'ulb1', files: [{ name: 'Balance Sheet', url: 'xvi-fc/a.pdf' }] },
        { _id: 'ulb2', ulbId: 'ulb2', files: [{ name: 'Balance Sheet', url: 'xvi-fc/b.pdf' }] },
      ];
      const fifteenthFc = [{ _id: 'ulb1', ulbId: 'ulb1', files: [{ name: 'Balance Sheet', url: '/ULB/a.pdf' }] }];
      mockUlbModel.exec.mockResolvedValueOnce(xviFc).mockResolvedValueOnce(fifteenthFc);

      const result = await service.getRawFiles1920Onwards(query);

      expect(result.data.map((row) => [row._id, row.files[0].name, row.files[0].url])).toEqual([
        ['ulb1', 'Balance Sheet (XVI FC)', 'xvi-fc/a.pdf'],
        ['ulb2', 'Balance Sheet', 'xvi-fc/b.pdf'],
        ['ulb1', 'Balance Sheet (15th FC)', '/ULB/a.pdf'],
      ]);
      // Three rows, two ULBs.
      expect(result.message).toBe('2 ULB(s) found for selected filters.');
    });

    it('should return only 15th FC files when no OM is generated', async () => {
      const fifteenthFc = { _id: 'ulb2', files: [{ name: 'Balance Sheet', url: '/ULB/b.pdf' }] };
      mockOmUlbModel.exec.mockResolvedValueOnce([]);
      mockUlbModel.exec.mockResolvedValueOnce([fifteenthFc]);

      const result = await service.getRawFiles1920Onwards(query);

      expect(result.data).toEqual([fifteenthFc]);
      expect(mockUlbModel.aggregate).toHaveBeenCalledTimes(1);
    });

    it('should keep only the accounts whose ULB has a generated OM for the same design year', () => {
      expect(getXviFcFilesPipeline(query, publicUlbs)).toContainEqual({
        $match: { $or: [{ 'account.design_year': publicUlbs[0]._id, _id: { $in: publicUlbs[0].ulbs } }] },
      });
    });

    it('should count a ULB as public only when its OM is generated', () => {
      const ulbMatch = getPublicUlbsPipeline(query)[0];
      const stateMatch = getPublicUlbsPipeline({ ...query, ulb: '' })[0];

      expect(ulbMatch).toEqual({ $match: { om: { $ne: null }, ulbId: new Types.ObjectId(validObjectId) } });
      expect(stateMatch).toEqual({ $match: { om: { $ne: null }, state: new Types.ObjectId(validObjectId) } });
    });

    it('should match XVI FC accounts by accounts year and public statuses only', () => {
      const match = getXviFcMatch(query);

      expect(String(match.yearId)).toBe(YEARS['2024-25']);
      expect(match.design_year).toBeUndefined();
      expect(match.form_status_id).toEqual({ $in: [5, 7] });
    });

    it.each([
      ['audited', 'audited'],
      ['unAudited', 'unaudited'],
    ] as const)('should map auditType %s to sectionType %s', (auditType, sectionType) => {
      expect(getXviFcMatch({ ...query, auditType }).sectionType).toBe(sectionType);
    });
  });

  describe('getRawFilesBefore1920()', () => {
    it('should handle pre-1920 data retrieval', async () => {
      const validObjectId = new Types.ObjectId().toString();
      const query: QueryResourcesSectionDto = {
        ulb: validObjectId,
        state: validObjectId,
        downloadType: 'Raw Data PDF',
        year: '2018-19',
        ulbType: validObjectId,
        popCat: '100K-500K',
        auditType: 'audited',
      };

      mockDataCollectionModel.exec.mockResolvedValue([{ _id: 'dcf1', files: [] }]);

      const result = await service.getRawFilesBefore1920(query);

      expect(result).toBeDefined();
    });
  });

  describe('getBudget()', () => {
    it('should retrieve budget documents', async () => {
      const validObjectId = new Types.ObjectId().toString();
      const query: QueryResourcesSectionDto = {
        ulb: validObjectId,
        state: validObjectId,
        downloadType: 'Budget PDF',
        year: '2021-22',
        ulbType: validObjectId,
        popCat: '100K-500K',
        auditType: 'audited',
      };

      mockBudgetDocModel.exec.mockResolvedValue([{ _id: 'budget1', files: [] }]);

      const result = await service.getBudget(query);

      expect(result).toBeDefined();
      expect(mockBudgetDocModel.aggregate).toHaveBeenCalled();
    });

    it('should filter by both State and population category', () => {
      const state = new Types.ObjectId().toString();
      const query = { state, popCat: '500K-1M', year: '2025-26', downloadType: 'Budget PDF', auditType: 'audited' };

      expect(getBudgetPipeline(query as QueryResourcesSectionDto, publicUlbs)).toContainEqual({
        $match: {
          'ulbData.isActive': true,
          'ulbData.isPublish': true,
          'ulbData.state': new Types.ObjectId(state),
          popCat: '500K-1M',
        },
      });
    });

    it('should need a generated OM from 2026-27 only', () => {
      const ulb = new Types.ObjectId().toString();
      const getMatch = (year: string, ulbs = publicUlbs) => {
        const query = { ulb, year, downloadType: 'Budget PDF', auditType: 'audited' } as QueryResourcesSectionDto;
        return (getBudgetPipeline(query, ulbs)[1] as PipelineStage.Match).$match;
      };

      expect(getMatch('2025-26').ulb).toEqual({ $in: [new Types.ObjectId(ulb)] });
      expect(getMatch('2026-27').ulb).toEqual({ $in: publicUlbs[0].ulbs });
      expect(getMatch('2026-27', []).ulb).toEqual({ $in: [] });
    });
  });
});
