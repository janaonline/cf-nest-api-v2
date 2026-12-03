import { ForbiddenException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model, Types } from 'mongoose';
import { S3Service } from 'src/core/s3/s3.service';
import type { AuthUser } from 'src/module/auth/auth-user.interface';
import { User, type UserDocument } from 'src/schemas/user/user.schema';
import { Ulb, type UlbDocument } from 'src/schemas/ulb.schema';
import { Year, type YearDocument } from 'src/schemas/year.schema';
import {
  allowedNextPeriods,
  DATA_COLLECTION_EXCEL,
  DATA_COLLECTION_PERIOD_LABEL,
  DATA_COLLECTION_PERIOD_VALUES,
  DATA_COLLECTION_SOURCE,
} from '../constant';
import { DataCollection, type DataCollectionDocument } from '../entities/data-collection.schema';
import {
  DataCollectionUploadLog,
  type DataCollectionUploadLogDocument,
} from '../entities/data-collection-upload-log.schema';
import { buildPortalActor } from '../excel/data-collection-excel.actor';
import type { UploadStatusResponse, UploadStatusUlb, UploadSummary } from '../excel/data-collection-excel.types';
import type { DataCollectionActor } from '../types/data-collection.types';
import { DataCollectionAuthorizationService } from './data-collection-authorization.service';
import { DataCollectionExcelService } from './data-collection-excel.service';

type StoredRecord = Pick<DataCollection, 'templateVersion' | 'source' | 'updatedAt' | 'period'> & {
  ulbId: Types.ObjectId;
  yearId: Types.ObjectId;
  lastModifiedBy?: Types.ObjectId;
};

type UploadLogLean = Pick<
  DataCollectionUploadLog,
  | 'userId'
  | 'actorType'
  | 'stateId'
  | 'ulbId'
  | 'fileName'
  | 'fileS3Key'
  | 'errorReportS3Key'
  | 'status'
  | 'period'
  | 'templateVersion'
  | 'rowsRead'
  | 'errorCount'
  | 'rows'
  | 'createdAt'
> & { _id: Types.ObjectId };

/**
 * Read side of the portal Excel upload: which ULB + year combinations already have data
 * (the upload screen's grid), and signed links to re-download an earlier upload.
 */
@Injectable()
export class DataCollectionUploadStatusService {
  private readonly logger = new Logger(DataCollectionUploadStatusService.name);

  constructor(
    @InjectModel(DataCollection.name) private readonly dataCollectionModel: Model<DataCollectionDocument>,
    @InjectModel(DataCollectionUploadLog.name)
    private readonly uploadLogModel: Model<DataCollectionUploadLogDocument>,
    @InjectModel(Ulb.name) private readonly ulbModel: Model<UlbDocument>,
    @InjectModel(Year.name) private readonly yearModel: Model<YearDocument>,
    @InjectModel(User.name) private readonly userModel: Model<UserDocument>,
    private readonly authorizationService: DataCollectionAuthorizationService,
    private readonly excelService: DataCollectionExcelService,
    private readonly s3Service: S3Service,
  ) {}

  /**
   * One row per ULB the user may upload for (ULB user: their own; STATE user: every active ULB in
   * the state) × one cell per financial year the current template offers and that is active
   * (or just `yearCode`), plus the user's last upload.
   */
  async getStatus(user: AuthUser, yearCode?: string): Promise<UploadStatusResponse> {
    const actor = buildPortalActor(user);

    const templateYears = await this.excelService.getTemplateYears();
    const openYears = yearCode ? templateYears.filter((year) => year === yearCode) : templateYears;
    const years = await this.yearModel
      .find({ isActive: true, year: { $in: openYears } }, { _id: 1, year: 1 })
      .lean<Array<{ _id: Types.ObjectId; year: string }>>();
    if (yearCode && !years.length) throw new NotFoundException(`Financial year '${yearCode}' is not open for upload.`);
    years.sort((a, b) => b.year.localeCompare(a.year));

    const ulbs = await this.ulbModel
      .find(this.authorizationService.getAllowedUlbFilter(actor), { _id: 1, name: 1, censusCode: 1, sbCode: 1 })
      .sort({ name: 1 })
      .lean<Array<{ _id: Types.ObjectId; name: string; censusCode?: string | null; sbCode?: string | null }>>();
    const codedUlbs = ulbs.filter((ulb) => ulb.censusCode ?? ulb.sbCode);

    const records = codedUlbs.length
      ? await this.dataCollectionModel
          .find(
            {
              ulbId: { $in: codedUlbs.map((ulb) => ulb._id) },
              yearId: { $in: years.map((year) => year._id) },
              isActive: true,
              status: 'ACTIVE',
            },
            { ulbId: 1, yearId: 1, templateVersion: 1, source: 1, updatedAt: 1, lastModifiedBy: 1, period: 1 },
          )
          .lean<StoredRecord[]>()
      : [];
    const recordByKey = new Map(records.map((r) => [`${r.ulbId.toString()}|${r.yearId.toString()}`, r]));
    const nameById = await this.getUserNames(records.map((r) => r.lastModifiedBy));

    const grid: UploadStatusUlb[] = codedUlbs.map((ulb) => ({
      ulbCode: (ulb.censusCode ?? ulb.sbCode) as string,
      ulbName: ulb.name,
      years: years.map((year) => {
        const record = recordByKey.get(`${ulb._id.toString()}|${year._id.toString()}`);
        if (!record) {
          return { yearCode: year.year, status: 'NOT_SUBMITTED' as const, allowedPeriods: allowedNextPeriods() };
        }
        return {
          yearCode: year.year,
          status: 'SUBMITTED' as const,
          period: record.period ?? null,
          periodLabel: record.period ? DATA_COLLECTION_PERIOD_LABEL[record.period] : null,
          allowedPeriods: allowedNextPeriods(record.period),
          templateVersion: record.templateVersion,
          lastUpdatedAt: record.updatedAt,
          source: record.source ?? DATA_COLLECTION_SOURCE.API,
          lastUpdatedBy: record.lastModifiedBy ? (nameById.get(record.lastModifiedBy.toString()) ?? null) : null,
        };
      }),
    }));

    const lastLog = await this.uploadLogModel
      .findOne({ userId: new Types.ObjectId(actor.userId) })
      .sort({ createdAt: -1 })
      .lean<UploadLogLean | null>();

    return {
      periods: DATA_COLLECTION_PERIOD_VALUES.map((value) => ({ value, label: DATA_COLLECTION_PERIOD_LABEL[value] })),
      years: years.map((year) => year.year),
      ulbs: grid,
      lastUpload: lastLog ? await this.toSummary(lastLog) : null,
    };
  }

  /** Fresh signed links for an earlier upload; the uploader, their ULB's users or their State may read it. */
  async getUploadFiles(user: AuthUser, uploadId: string): Promise<UploadSummary> {
    const actor = buildPortalActor(user);
    const log = await this.uploadLogModel.findById(uploadId).lean<UploadLogLean | null>();
    if (!log) throw new NotFoundException('Upload not found.');
    if (!this.canRead(actor, log)) throw new ForbiddenException('You are not allowed to view this upload.');
    return this.toSummary(log);
  }

  private canRead(actor: DataCollectionActor, log: UploadLogLean): boolean {
    if (log.userId.toString() === actor.userId) return true;
    if (actor.actorType === 'STATE') return !!log.stateId && log.stateId.toString() === actor.stateId;
    return !!log.ulbId && log.ulbId.toString() === actor.ulbId;
  }

  private async toSummary(log: UploadLogLean): Promise<UploadSummary> {
    const [original, errorReport] = await Promise.all([
      this.signedUrl(log.fileS3Key),
      this.signedUrl(log.errorReportS3Key),
    ]);
    return {
      uploadId: log._id.toString(),
      fileName: log.fileName,
      status: log.status,
      uploadedAt: log.createdAt,
      period: log.period,
      periodLabel: log.period ? DATA_COLLECTION_PERIOD_LABEL[log.period] : undefined,
      templateVersion: log.templateVersion,
      rowsRead: log.rowsRead,
      errorCount: log.errorCount,
      rows: log.rows ?? [],
      files: { original, errorReport },
      linksExpireInSeconds: DATA_COLLECTION_EXCEL.DOWNLOAD_URL_EXPIRES_SECONDS,
    };
  }

  /** null when there is no file, or when signing fails (the rest of the response still works). */
  private async signedUrl(key?: string): Promise<string | null> {
    if (!key) return null;
    try {
      return await this.s3Service.presignGet(key, DATA_COLLECTION_EXCEL.DOWNLOAD_URL_EXPIRES_SECONDS);
    } catch (error: unknown) {
      this.logger.warn(`Could not sign download link for ${key}`, error);
      return null;
    }
  }

  private async getUserNames(ids: Array<Types.ObjectId | undefined>): Promise<Map<string, string>> {
    const unique = [...new Set(ids.filter((id): id is Types.ObjectId => !!id).map((id) => id.toString()))];
    if (!unique.length) return new Map();
    const users = await this.userModel
      .find({ _id: { $in: unique.map((id) => new Types.ObjectId(id)) } }, { _id: 1, name: 1 })
      .lean<Array<{ _id: Types.ObjectId; name: string }>>();
    return new Map(users.map((u) => [u._id.toString(), u.name]));
  }
}
