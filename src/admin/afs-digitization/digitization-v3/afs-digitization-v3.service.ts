import { randomBytes } from 'crypto';
import { InjectQueue } from '@nestjs/bullmq';
import {
  BadRequestException,
  Injectable,
  Logger,
  NotFoundException,
  OnModuleDestroy,
  OnModuleInit,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { InjectConnection, InjectModel } from '@nestjs/mongoose';
import { Queue } from 'bullmq';
import { Connection, Model, PipelineStage, Types, UpdateQuery } from 'mongoose';
import * as XLSX from 'xlsx';
import { AFS_DIGITIZATION_V3_QUEUE } from 'src/core/constants/queues';
import { FileTokenService } from 'src/core/file-token/file-token.service';
import { AfsExcelFile, AfsExcelFileDocument } from 'src/schemas/afs/afs-excel-file.schema';
import { AfsStandardizedRef, AfsStandardizedRefDocument } from 'src/schemas/afs/afs-standardized-ref.schema';
import { AfsMetric, AfsMetricDocument } from 'src/schemas/afs/afs-metrics.schema';
import { AuditType, DigitizationStatuses, DigitizationV3ErrorTypes, DigitizationV3Statuses } from 'src/schemas/afs/enums';
import { QueueStatus } from 'src/schemas/queue.schema';
import { AnnualAccountData, AnnualAccountDataDocument } from 'src/schemas/annual-account-data.schema';
import { State, StateDocument } from 'src/schemas/state.schema';
import { Ulb, UlbDocument } from 'src/schemas/ulb.schema';
import { YearIdToLabel } from 'src/core/constants/years';
import { DOC_TYPES } from '../constants/docTypes';
import { DUPLICATE_SLOT_ORDER, DuplicateCheckPdf, findDuplicateSlots } from '../helpers/afs-duplicate.helper';
import { AfsDigitizationV3QueryDto } from '../dto/afs-digitization-v3-query.dto';
import { AfsStandardizationQueryDto } from '../dto/afs-standardization-query.dto';
import { AfsXlFilesListDto } from '../dto/afs-xl-files-list.dto';
import { buildPopulationMatch } from 'src/core/helpers/populationCategory.helper';
import { getUlbsLookupPipeline } from '../queries/afs-excel-files.query';
import {
  buildDumpWorkbook,
  createDumpAllWriter,
  DUMP_LINK_VALIDITY_MS,
  DumpContext,
  dumpFileName,
} from './afs-digitization-v3-dump';
import type { Writable } from 'stream';
import {
  AfsDigitizationV3JobData,
  DigitizationV3Result,
  V3_DOC_TYPES,
  MAX_ENQUEUE_BATCH,
  FASTAPI_TO_NEST_DOC_TYPE,
  UNKNOWN_DOC_TYPE,
  ERROR_TYPE_PATTERNS,
  INVALID_FILE_ERROR_TYPES,
} from './afs-digitization-v3.constants';

/** One ULB for the selected year / audit type / doc type, with its uploaded PDF (if any). */
interface UlbRow {
  /** Annual account id; null when the ULB has no annual account for the selection (row built from the ulbs collection) */
  _id: Types.ObjectId | null;
  ulb: Types.ObjectId;
  ulbName: string;
  ulbCode?: string;
  stateId: Types.ObjectId;
  stateName: string;
  pdfUrl: string | null;
  /** From the annual account's PDF metadata; null until that has been backfilled for the file */
  pdfPageCount: number | null;
  pdfSizeBytes: number | null;
  /** Same file as an earlier slot (set by the annual-account duplicates backfill): not queued, follows that slot */
  isDuplicate: boolean;
  duplicateOfDocType?: string;
}

/** The statements standardization needs, in display order */
const STANDARDIZATION_DOC_TYPES = ['bal_sheet', 'bal_sheet_schedules', 'inc_exp', 'inc_exp_schedules'] as const;

/** The files of a standardization row that `getStandardizationFileUrl` can fetch */
const STANDARDIZATION_FILE_KINDS = ['pdf', 'excel', 'afsPdf', 'afsExcel'] as const;

/** Which files exist for one statement; the files themselves are fetched by id, not linked from the list */
interface StandardizationDocument {
  status: DigitizationV3Statuses;
  isDuplicate: boolean;
  digitizedAt: Date | null;
  error: string | null;
  /** The ULB's own PDF */
  hasPdf: boolean;
  /** The digitized Excel (only once digitized) */
  hasExcel: boolean;
  /** The PDF an admin uploaded for this statement, and its digitized Excel */
  hasAfsPdf: boolean;
  hasAfsExcel: boolean;
  /** Keys in our bucket of the files above (not links: open them through the fetch-by-id endpoint); null when absent */
  pdfUrl: string | null;
  excelUrl: string | null;
  afsPdfUrl: string | null;
  afsExcelUrl: string | null;
  /** FastAPI job id of the digitized statement (the ULB's file, else the admin upload's); null until digitized */
  jobId: string | null;
  /** Digitized by the old flow (its job id is a backfilled `req-...` one): shown as digitized, but its scores are unknown */
  isLegacy: boolean;
  /** Result of the digitization the jobId comes from: PASS / PARTIAL / FAIL / UNVERIFIED; null when not recorded */
  overallAssessment: string | null;
  /** Arithmetic check of that digitization: PASS / FAIL / NOT_APPLICABLE / SKIPPED; null when not recorded */
  arithmeticAssessment: string | null;
}

/** The standardized data of a ULB-year-audit type: the main database's `afs_standardized_refs` entry */
interface StandardizedRef {
  /** _id of the standardized data in FastAPI's database */
  standardizedDataId: string;
  annualAccountsId: string | null;
  /** Key in our bucket of the standardized Excel (not a link) */
  excelKey: string | null;
  /** The standardization job that wrote it */
  jobId: string | null;
  /** Digitization job of each statement it was built from */
  sourceJobIds: Record<string, string>;
  updatedAt: Date | null;
}

/** One ULB for the chosen year and audit type, with the state of each of its four statements */
interface StandardizationRow {
  /** Annual account id: with a statement and a file kind it fetches a file. Null when the ULB has no annual account */
  id: Types.ObjectId | null;
  ulb: Types.ObjectId;
  ulbName: string;
  ulbCode?: string;
  stateId: Types.ObjectId;
  stateName: string;
  yearId: string;
  auditType: string;
  documents: Record<(typeof STANDARDIZATION_DOC_TYPES)[number], StandardizationDocument>;
  /** All four statements are digitized */
  eligible: boolean;
  /** Set once the ULB has been standardized; null before */
  standardized: StandardizedRef | null;
}

/** What the page needs to know about a ULB's v3 digitization, derived from ulbFile (never the heavy data). */
interface V3View {
  status: DigitizationV3Statuses;
  detectedDocTypes: string[];
  segments: { docType: string; startPage: number; endPage: number; title?: string; isDuplicate?: boolean }[];
  isConsolidated: boolean;
  noOfPages?: number;
  /** Key of the digitized Excel in our bucket */
  excelUrl?: string;
  /** FastAPI job id (`job_id` from `POST /afs-digitization/jobs`) */
  jobId?: string;
  error?: string;
  /** When the job finished (completed or failed) */
  digitizedAt?: Date;
  /** How long the job took to run, in milliseconds */
  elapsedMs?: number;
  /** Scores of the finished job; absent when that step did not run or the file predates them */
  scores?: {
    /** The uploaded type (record docType) is not among detectedDocTypes */
    isMismatch: boolean;
    ocrConfidenceScore?: number;
    accuracyScore?: number;
    arithmeticAssessment?: string;
    overallAssessment?: string;
  };
  /** Digitized by the old flow (no detectedDocTypes): shown as digitized, but contents unknown and can be re-queued */
  isLegacy?: boolean;
}

type V3Record = V3View | undefined;

/** A PDF uploaded from the v3 page (afs_xl_files.afsFile), the same slot the AFS dashboard's Upload writes */
interface AfsPdf {
  pdfUrl: string;
  noOfPages?: number;
  fileSizeBytes?: number;
}

/** Only these ulbFile fields are read for the list: small, and no data[]. */
const ULB_FILE_PROJECTION = {
  ulb: 1,
  'ulbFile.digitizationStatus': 1,
  'ulbFile.digitizationMsg': 1,
  'ulbFile.queue.status': 1,
  'ulbFile.queue.processedOn': 1,
  'ulbFile.queue.finishedOn': 1,
  'ulbFile.totalProcessingTimeMs': 1,
  'ulbFile.scores': 1,
  'ulbFile.detectedDocTypes': 1,
  'ulbFile.segments': 1,
  'ulbFile.isConsolidated': 1,
  'ulbFile.isMismatch': 1,
  'ulbFile.noOfPages': 1,
  'ulbFile.excelUrl': 1,
  'ulbFile.requestId': 1,
  'ulbFile.version': 1,
  'ulbFile.createdAt': 1,
};

/** The same small fields of an AFS upload (`afsFile`), so its digitization can be shown next to the ULB file's */
const AFS_FILE_PROJECTION = Object.fromEntries(
  Object.keys(ULB_FILE_PROJECTION)
    .filter((path) => path.startsWith('ulbFile.'))
    .map((path) => [path.replace('ulbFile.', 'afsFile.'), 1]),
);

/** How long after a job finishes the score snapshot is recounted (one recount covers every job finished meanwhile). */
const SCORE_REFRESH_DELAY_MS = 3 * 60 * 1000;

/** Arithmetic status FastAPI stores when the uploaded doc type isn't in the PDF (no checks ran). */
const ARITHMETIC_SKIPPED = 'SKIPPED';

/** Files digitized before this date are the old flow's (legacy): everything before November 2026. */
const LEGACY_CUTOFF = new Date('2026-11-01T00:00:00.000Z');

export interface OverallRecalcSummary {
  scanned: number;
  changed: number;
  unchanged: number;
  /** No stored crosscheck score, so no overall can be derived */
  skipped: number;
  /** Mismatched files whose `scores.arithmeticAssessment` was set (or would be, on a dry run) to SKIPPED */
  arithmeticSkippedSet: number;
  dryRun: boolean;
  /** e.g. `PARTIAL->PASS`: how many files moved between each pair */
  transitions: Record<string, number>;
}

export interface ScoreBackfillSummary {
  /** Digitized files that had a FastAPI job id but no stored scores */
  candidates: number;
  updated: number;
  /** The job exists but carries no scores (e.g. validation did not run) */
  noScores: number;
  /** No job with that id in the digitization database */
  notFound: number;
}

export interface ScoreMatchBackfillSummary {
  /** True: nothing was written, the counts show what would be */
  dryRun: boolean;
  jobsRead: number;
  /** Files whose scores were (or, in a dry run, would be) set */
  updated: number;
  /** Job's ULB name, year or doc type did not resolve, or the ULB name is shared by several ULBs */
  unresolved: number;
  /** No file record for that ULB / year / doc type */
  noFile: number;
  /** More than one file (audited and unaudited): not guessed */
  ambiguousFile: number;
  /** The file is not digitized by v3, e.g. failed or not started: not given scores */
  fileNotDigitized: number;
  /** The file already has scores, or is linked to a different job */
  skipped: number;
}

export interface DigitizationV3Metrics {
  total: number;
  withPdf: number;
  notDigitized: number;
  queued: number;
  processing: number;
  digitized: number;
  failed: number;
  /** Failed files whose error says the file is invalid (see INVALID_FILE_ERROR_TYPES); not counted under `failed` */
  invalid: number;
  consolidated: number;
  mismatch: number;
  /** Files that are the same PDF as an earlier slot (also counted under their original's status) */
  duplicate: number;
}

/** `afs_metrics` row holding the overall v3 counters (the v2 flow uses 'all' / 'auditor_report') */
const V3_METRICS_DOC_TYPE = 'v3';

/**
 * `afs_metrics` row holding the baseline: how many unique files (and pages) v3 has to digitize. Kept apart from the
 * live row because that one moves by $inc and is overwritten by `rebuildMetrics`.
 */
const V3_UNIQUENESS_DOC_TYPE = 'v3-uniqueness';

/** Years the baseline covers */
const UNIQUENESS_YEARS = ['2019-20', '2020-21', '2021-22', '2022-23', '2023-24', '2024-25'];
const UNIQUENESS_AUDIT_TYPES = ['audited', 'unAudited'] as const;

const METRIC_FIELD: Partial<Record<DigitizationV3Statuses, string>> = {
  [DigitizationV3Statuses.QUEUED]: 'queuedFiles',
  [DigitizationV3Statuses.PROCESSING]: 'processingFiles',
  [DigitizationV3Statuses.DIGITIZED]: 'digitizedFiles',
  [DigitizationV3Statuses.FAILED]: 'failedFiles',
};

/** Unique files / pages (and duplicates skipped) for one year, doc type, state and audit type */
interface UniquenessCell {
  year: string;
  docType: string;
  state: string;
  auditType: string;
  files: number;
  pages: number;
  duplicates: number;
}

/** Crosscheck confidence at or above this counts as high on the metrics cards. */
const CONFIDENCE_THRESHOLD = 80;

/** How many v3-digitized files have each score. A snapshot: refreshed by `rebuildMetrics` and the score backfills. */
export interface DigitizationV3ScoreMetrics {
  digitized: number;
  withScoresObject: number;
  withTextract: number;
  withAccuracy: number;
  withArithmetic: number;
  withOverall: number;
  mismatches: number;
  /** Crosscheck confidence (accuracyScore) at or above / below `CONFIDENCE_THRESHOLD` */
  confidenceHigh: number;
  confidenceLow: number;
  arithmeticPass: number;
  arithmeticFail: number;
  /** Arithmetic did not run because the uploaded doc type isn't in the file (mismatch) */
  arithmeticSkipped: number;
  overallPass: number;
  overallPartial: number;
  overallFail: number;
  /** digitized - mismatches */
  matches: number;
  computedAt: Date | null;
}

/** Files that have been run (finished), split into the old flow ("old") and v3 ("new"). A snapshot. */
export interface DigitizationV3RunMetrics {
  /** oldDigitized + newDigitized + oldFailed + newFailed */
  totalRun: number;
  oldDigitized: number;
  newDigitized: number;
  oldFailed: number;
  newFailed: number;
  computedAt: Date | null;
}

export interface DigitizationV3OverallMetrics {
  /** Unique files to digitize (the uniqueness baseline); falls back to files that entered the pipeline until it is built */
  total: number;
  /** Pages in those unique files; null until the baseline is built */
  totalPages: number | null;
  digitized: number;
  queued: number;
  processing: number;
  failed: number;
  /** Score coverage of the digitized files; null until the first rebuild / backfill computes it */
  scores: DigitizationV3ScoreMetrics | null;
  /** Old-flow vs v3 digitized / failed counts; null until computed, like `scores` */
  runs: DigitizationV3RunMetrics | null;
  updatedAt: Date | null;
}

/** Most rows the afs_xl_files Excel dump will hold in memory */
const MAX_FILES_DUMP_ROWS = 100_000;

@Injectable()
export class AfsDigitizationV3Service implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(AfsDigitizationV3Service.name);
  private scoreRefreshTimer?: NodeJS.Timeout;

  constructor(
    @InjectQueue(AFS_DIGITIZATION_V3_QUEUE)
    private readonly digitizationV3Queue: Queue<AfsDigitizationV3JobData>,
    @InjectModel(AnnualAccountData.name)
    private readonly annualAccountModel: Model<AnnualAccountDataDocument>,
    @InjectModel(AfsExcelFile.name)
    private readonly afsExcelFileModel: Model<AfsExcelFileDocument>,
    @InjectModel(AfsStandardizedRef.name)
    private readonly standardizedRefModel: Model<AfsStandardizedRefDocument>,
    @InjectModel(AfsMetric.name)
    private readonly afsMetricModel: Model<AfsMetricDocument>,
    @InjectModel(State.name)
    private readonly stateModel: Model<StateDocument>,
    @InjectModel(Ulb.name)
    private readonly ulbModel: Model<UlbDocument>,
    // FastAPI's database (same server): holds the job records the scores are backfilled from
    @InjectConnection('digitization_db')
    private readonly digitizationConnection: Connection,
    private readonly fileTokenService: FileTokenService,
    private readonly config: ConfigService,
  ) {}

  // ---------------------------------------------------------------------------
  // Listing
  // ---------------------------------------------------------------------------

  /**
   * One page of ULBs plus the card counts. Cards cover the whole selection; the page honours the
   * digitization filters.
   */
  async list(query: AfsDigitizationV3QueryDto) {
    this.assertSupported(query);
    const page = query.page > 0 ? query.page : 1;
    const limit = query.limit > 0 ? query.limit : 100;

    const { rows, records, afsPdfs, afsRecords, matching } = await this.selectMatching(query);
    const metrics = this.computeMetrics(rows, records);

    const data = matching.slice((page - 1) * limit, page * limit).map((row) => {
      const key = row.ulb.toString();
      return this.shapeRow(row, query.docType, records.get(key), afsPdfs.get(key), afsRecords.get(key));
    });

    return { success: true, data, totalCount: matching.length, metrics };
  }

  /**
   * AFS Standardization list: one row per ULB for the chosen year and audit type, covering the four statements
   * (BS, BSS, IE, IES). A row is eligible once all four are digitized. Grouping happens before paging, so every
   * page holds complete rows and `totalCount` is the number of ULBs, not of statements.
   */
  async listStandardization(query: AfsStandardizationQueryDto) {
    const auditType = query.auditType;
    if (!auditType) throw new BadRequestException('auditType is required');
    const page = query.page > 0 ? query.page : 1;
    const limit = query.limit > 0 ? query.limit : 100;

    const selections = await Promise.all(
      STANDARDIZATION_DOC_TYPES.map((docType) =>
        this.loadSelection({ ...query, docType } as AfsDigitizationV3QueryDto),
      ),
    );

    const byUlb = new Map<string, StandardizationRow>();

    selections.forEach(({ rows, records, afsPdfs, afsRecords }, i) => {
      const docType = STANDARDIZATION_DOC_TYPES[i];
      for (const row of rows) {
        const key = row.ulb.toString();
        let entry = byUlb.get(key);
        if (!entry) {
          const created: StandardizationRow = {
            id: null,
            ulb: row.ulb,
            ulbName: row.ulbName,
            ulbCode: row.ulbCode,
            stateId: row.stateId,
            stateName: row.stateName,
            yearId: query.yearId,
            auditType,
            documents: {} as StandardizationRow['documents'],
            eligible: false,
            standardized: null,
          };
          byUlb.set(key, created);
          entry = created;
        }
        // The annual account is shared by every statement of the ULB; the first one found names the row
        entry.id ??= row._id;
        const record = records.get(key);
        const afsRecord = afsRecords.get(key);
        // An Excel is only offered for a file that is digitized (same rule as the digitization list)
        const excelUrl =
          this.displayStatus(record) === DigitizationV3Statuses.DIGITIZED ? (record?.excelUrl ?? null) : null;
        const afsExcelUrl =
          this.displayStatus(afsRecord) === DigitizationV3Statuses.DIGITIZED ? (afsRecord?.excelUrl ?? null) : null;
        const afsPdfUrl = afsPdfs.get(key)?.pdfUrl ?? null;
        // The job whose tables standardization reads: the digitized file's, ULB's own first
        const jobId =
          (this.displayStatus(record) === DigitizationV3Statuses.DIGITIZED ? record?.jobId : undefined) ??
          (this.displayStatus(afsRecord) === DigitizationV3Statuses.DIGITIZED ? afsRecord?.jobId : undefined) ??
          null;
        // The digitization the row shows: the ULB's own file, else the admin upload when only that one is digitized
        const shown =
          this.displayStatus(record) !== DigitizationV3Statuses.DIGITIZED &&
          this.displayStatus(afsRecord) === DigitizationV3Statuses.DIGITIZED
            ? afsRecord
            : record;
        entry.documents[docType] = {
          status: this.displayStatus(record),
          isDuplicate: row.isDuplicate,
          digitizedAt: record?.digitizedAt ?? null,
          error: record?.error ?? null,
          hasPdf: !!row.pdfUrl,
          hasExcel: !!excelUrl,
          hasAfsPdf: !!afsPdfUrl,
          hasAfsExcel: !!afsExcelUrl,
          pdfUrl: row.pdfUrl || null,
          excelUrl,
          afsPdfUrl,
          afsExcelUrl,
          jobId,
          isLegacy: !!shown?.isLegacy,
          overallAssessment: shown?.scores?.overallAssessment ?? null,
          arithmeticAssessment: shown?.scores?.arithmeticAssessment ?? null,
        };
      }
    });

    const all = [...byUlb.values()].sort((a, b) => a.ulbName.localeCompare(b.ulbName));
    for (const entry of all) {
      // A statement the ULB has no record for counts as missing, never as digitized
      entry.eligible = STANDARDIZATION_DOC_TYPES.every(
        (docType) => entry.documents[docType]?.status === DigitizationV3Statuses.DIGITIZED,
      );
      for (const docType of STANDARDIZATION_DOC_TYPES) {
        entry.documents[docType] ??= {
          status: DigitizationV3Statuses.NOT_DIGITIZED,
          isDuplicate: false,
          digitizedAt: null,
          error: null,
          hasPdf: false,
          hasExcel: false,
          hasAfsPdf: false,
          hasAfsExcel: false,
          pdfUrl: null,
          excelUrl: null,
          afsPdfUrl: null,
          afsExcelUrl: null,
          jobId: null,
          isLegacy: false,
          overallAssessment: null,
          arithmeticAssessment: null,
        };
      }
    }

    const eligibleCount = all.filter((r) => r.eligible).length;
    const matching = query.eligibility ? all.filter((r) => r.eligible === (query.eligibility === 'eligible')) : all;

    const pageRows = matching.slice((page - 1) * limit, page * limit);
    const refs = await this.loadStandardizedRefs(pageRows, query.yearId, auditType);
    for (const row of pageRows) row.standardized = refs.get(row.ulb.toString()) ?? null;

    return {
      success: true,
      data: pageRows,
      totalCount: matching.length,
      // Counts for the whole selection, ignoring the eligibility filter
      metrics: { total: all.length, eligible: eligibleCount, notEligible: all.length - eligibleCount },
    };
  }

  /** The standardized refs (main database) of the page's ULBs, by ULB id. A failed read leaves the rows unset. */
  private async loadStandardizedRefs(
    rows: StandardizationRow[],
    yearId: string,
    auditType: string,
  ): Promise<Map<string, StandardizedRef>> {
    const refs = new Map<string, StandardizedRef>();
    if (!rows.length || !Types.ObjectId.isValid(yearId)) return refs;
    try {
      const docs = await this.standardizedRefModel
        .find({ ulb: { $in: rows.map((r) => r.ulb) }, year: new Types.ObjectId(yearId), audit_type: auditType })
        .lean()
        .exec();
      for (const d of docs) {
        refs.set(String(d.ulb), {
          standardizedDataId: String(d.standardized_data_id),
          annualAccountsId: d.annual_accounts_id ? String(d.annual_accounts_id) : null,
          excelKey: d.excel_key ?? null,
          jobId: d.standardization_job_id ?? null,
          sourceJobIds: d.source_job_ids ?? {},
          updatedAt: d.updated_at ?? null,
        });
      }
    } catch (error) {
      this.logger.error(`Could not load standardized refs: ${error instanceof Error ? error.message : error}`);
    }
    return refs;
  }

  /**
   * Link to one file of a standardization row, found by the row's annual account `id`. The list only says which files
   * exist; the signed link is made here, when someone opens the file, so the list stays light.
   */
  async getStandardizationFileUrl(id: string, docType: string, kind: string, auditType: string) {
    if (!Types.ObjectId.isValid(id)) throw new BadRequestException('id must be a valid id');
    if (!(STANDARDIZATION_DOC_TYPES as readonly string[]).includes(docType)) {
      throw new BadRequestException(`docType must be one of: ${STANDARDIZATION_DOC_TYPES.join(', ')}`);
    }
    if (!Object.values(AuditType).includes(auditType as AuditType)) {
      throw new BadRequestException(`auditType must be one of: ${Object.values(AuditType).join(', ')}`);
    }
    if (!STANDARDIZATION_FILE_KINDS.includes(kind as (typeof STANDARDIZATION_FILE_KINDS)[number])) {
      throw new BadRequestException(`kind must be one of: ${STANDARDIZATION_FILE_KINDS.join(', ')}`);
    }

    // docType and auditType are validated above, so they are safe to use in a field path
    const pdfPath = `${auditType}.provisional_data.${docType}.pdf.url`;
    const account: any = await this.annualAccountModel
      .findById(id, { ulb: 1, [`${auditType}.year`]: 1, [pdfPath]: 1 })
      .lean()
      .exec();
    if (!account) throw new NotFoundException('Annual account not found');

    let key: string | undefined;
    if (kind === 'pdf') {
      key = account[auditType]?.provisional_data?.[docType]?.pdf?.url;
    } else {
      const record = await this.afsExcelFileModel
        .findOne(
          { ulb: account.ulb, year: account[auditType]?.year, auditType, docType },
          { 'ulbFile.excelUrl': 1, 'afsFile.pdfUrl': 1, 'afsFile.excelUrl': 1 },
        )
        .lean()
        .exec();
      key = { excel: record?.ulbFile?.excelUrl, afsPdf: record?.afsFile?.pdfUrl, afsExcel: record?.afsFile?.excelUrl }[
        kind
      ];
    }
    if (!key) throw new NotFoundException('File not found');

    return { url: this.fileTokenService.signFileUrl(key, 'attachment') };
  }

  /** Link to the standardized Excel of a ULB-year, found through its ref in the main database. 404 until standardized. */
  async getStandardizedExcelUrl(ulbId: string, yearId: string, auditType: string) {
    if (!Types.ObjectId.isValid(ulbId)) throw new BadRequestException('ulbId must be a valid id');
    if (!Types.ObjectId.isValid(yearId)) throw new BadRequestException('yearId must be a valid id');
    if (!Object.values(AuditType).includes(auditType as AuditType)) {
      throw new BadRequestException(`auditType must be one of: ${Object.values(AuditType).join(', ')}`);
    }
    const ref = await this.standardizedRefModel
      .findOne({ ulb: new Types.ObjectId(ulbId), year: new Types.ObjectId(yearId), audit_type: auditType }, { excel_key: 1 })
      .lean()
      .exec();
    if (!ref?.excel_key) throw new NotFoundException('Standardized Excel not found');
    return { url: this.fileTokenService.signFileUrl(ref.excel_key, 'attachment') };
  }

  /**
   * Every row the list would show for this query (all pages, same filters and order), shaped like the list's rows,
   * with links that stay valid long enough to be opened from the downloaded file. Feeds "Download Dump".
   */
  async dump(query: AfsDigitizationV3QueryDto) {
    this.assertSupported(query);
    const { records, afsPdfs, afsRecords, matching } = await this.selectMatching(query);

    const stateNames = query.stateId?.length
      ? (
          await this.stateModel
            .find({ _id: { $in: query.stateId.map((id) => new Types.ObjectId(id)) } }, { name: 1 })
            .lean()
            .exec()
        ).map((s) => s.name as string)
      : undefined;

    const rows = matching.map((row) => {
      const key = row.ulb.toString();
      return this.shapeRow(
        row,
        query.docType,
        records.get(key),
        afsPdfs.get(key),
        afsRecords.get(key),
        DUMP_LINK_VALIDITY_MS,
      );
    });

    const context: DumpContext = {
      yearLabel: YearIdToLabel[query.yearId.toString()] ?? query.yearId.toString(),
      docType: query.docType,
      auditType: query.auditType as string,
      populationCategory: query.populationCategory || undefined,
      stateNames,
      ulbCount: query.ulbId?.length || undefined,
      digitizationV3Status: query.digitizationV3Status,
      isConsolidated: query.isConsolidated,
      isMismatch: query.isMismatch,
      digitizedFrom: query.digitizedFrom,
      digitizedTo: query.digitizedTo,
      generatedAt: new Date(),
    };
    return { buffer: await buildDumpWorkbook(rows, context), fileName: dumpFileName(context) };
  }

  /**
   * "Download All": every year, audit type and v3 doc type in one workbook, ignoring the page's filters. Only rows with
   * a PDF (the ULB's own or one the AFS team uploaded) are written: an empty slot has nothing to review, and including
   * them would add every ULB for every year and doc type. Streams to `out` one slice at a time, so memory stays flat.
   */
  async dumpAll(out: Writable, generatedAt = new Date()) {
    const writer = createDumpAllWriter(out, generatedAt);
    const started = Date.now();
    let total = 0;
    this.logger.log('Download All: started');
    for (const [yearId, yearLabel] of Object.entries(YearIdToLabel)) {
      if (out.destroyed) {
        this.logger.warn(`Download All: connection closed before ${yearLabel}, stopping (${total} rows written)`);
        return;
      }
      for (const auditType of UNIQUENESS_AUDIT_TYPES) {
        for (const docType of V3_DOC_TYPES) {
          const query = { yearId, auditType, docType } as unknown as AfsDigitizationV3QueryDto;
          const { rows, records, afsPdfs, afsRecords } = await this.loadSelection(query, false);
          const shaped = rows
            .filter((row) => row.pdfUrl || afsPdfs.has(row.ulb.toString()))
            .map((row) => {
              const key = row.ulb.toString();
              return this.shapeRow(
                row,
                docType,
                records.get(key),
                afsPdfs.get(key),
                afsRecords.get(key),
                DUMP_LINK_VALIDITY_MS,
              );
            });
          writer.addSlice(shaped, { yearLabel, auditType, docType });
          total += shaped.length;
        }
      }
      this.logger.log(`Download All: ${yearLabel} done, ${total} rows so far (${Math.round((Date.now() - started) / 1000)} s)`);
    }
    await writer.finish();
    this.logger.log(`Download All: finished, ${total} rows in ${Math.round((Date.now() - started) / 1000)} s`);
  }

  /** The whole selection plus the rows that pass the page's digitization filters, in the requested order. */
  private async selectMatching(query: AfsDigitizationV3QueryDto) {
    const selection = await this.loadSelection(query);
    const { rows, records } = selection;

    const matching = rows.filter((row) => this.matchesFilters(records.get(row.ulb.toString()), query, row));
    if (query.sortColumn) {
      const dir = query.sortDirection === 'asc' ? 1 : -1;
      const value = (row: UlbRow): number | null => {
        const record = records.get(row.ulb.toString());
        if (query.sortColumn === 'pages') return row.pdfPageCount ?? record?.noOfPages ?? null;
        return record?.digitizedAt ? new Date(record.digitizedAt).getTime() : null;
      };
      // Stable sort keeps the name order for ties; rows with no value always go last
      matching.sort((a, b) => {
        const va = value(a);
        const vb = value(b);
        if (va === vb) return 0;
        if (va === null) return 1;
        if (vb === null) return -1;
        return (va - vb) * dir;
      });
    }
    return { ...selection, matching };
  }

  /**
   * Plain paginated list of `afs_xl_files` documents, filtered by any number of years and doc types.
   * Unlike `list`, it is not ULB-driven: only ULBs that actually have an `afs_xl_files` record appear.
   */
  async listFiles(query: AfsXlFilesListDto) {
    const page = query.page > 0 ? query.page : 1;
    const limit = query.limit > 0 ? Math.min(query.limit, 200) : 10;

    const [result] = await this.afsExcelFileModel
      .aggregate([
        { $match: this.buildFilesMatch(query) },
        { $sort: { _id: -1 } },
        {
          $facet: {
            total: [{ $count: 'count' }],
            rows: [
              { $skip: (page - 1) * limit },
              { $limit: limit },
              ...(this.filesRowStages() as PipelineStage.FacetPipelineStage[]),
            ],
          },
        },
      ])
      .allowDiskUse(true);

    const data = (result?.rows ?? []).map((row) => this.shapeFilesRow(row));
    return { success: true, data, totalCount: result?.total?.[0]?.count ?? 0 };
  }

  /**
   * Excel of every `afs_xl_files` record matching the `listFiles` filters (no paging): one row per upload
   * (ULB upload / AFS upload) that exists on the record.
   */
  async dumpFiles(query: AfsXlFilesListDto): Promise<{ buffer: Buffer; filename: string }> {
    const rows: ReturnType<typeof this.shapeFilesRow>[] = [];
    const cursor = this.afsExcelFileModel
      .aggregate([{ $match: this.buildFilesMatch(query) }, { $sort: { _id: -1 } }, ...this.filesRowStages()])
      .allowDiskUse(true)
      .cursor();

    for await (const row of cursor) {
      if (rows.length >= MAX_FILES_DUMP_ROWS) {
        this.logger.warn(`afs_xl_files dump hit the ${MAX_FILES_DUMP_ROWS} row cap; narrow the filters`);
        break;
      }
      rows.push(this.shapeFilesRow(row));
    }

    const iso = (d?: Date | string) => (d ? new Date(d).toISOString() : '');
    const sheetRows = rows.flatMap((r) =>
      (['ulbFile', 'afsFile'] as const)
        .filter((f) => r[f] && (r[f].pdfUrl || r[f].digitizationStatus))
        .map((f) => {
          const u = r[f];
          return {
            State: r.stateName ?? '',
            ULB: r.ulbName ?? '',
            'ULB Code': r.ulbCode ?? '',
            Year: r.yearLabel ?? '',
            'Document Type': r.docTypeLabel,
            'Audit Type': r.auditType,
            Upload: f === 'ulbFile' ? 'ULB' : 'AFS',
            Status: u.digitizationStatus ?? '',
            Pages: u.noOfPages ?? '',
            'File Name': u.pdfUrl ? String(u.pdfUrl).split('/').pop() : '',
            'Job ID': u.jobId ?? '',
            'Batch ID': u.batchId ?? '',
            'Digitized At': iso(u.digitizedAt),
            'Accuracy Score': u.accuracyScore ?? '',
            'OCR Confidence': u.ocrConfidenceScore ?? '',
            Arithmetic: u.arithmeticAssessment ?? '',
            Overall: u.overallAssessment ?? '',
            // Only a failed file's message is an error; on a digitized one it is just a warning
            Error: u.digitizationStatus === DigitizationStatuses.FAILED ? (u.error ?? '') : '',
          };
        }),
    );

    const workbook = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(workbook, XLSX.utils.json_to_sheet(sheetRows), 'AFS Files');
    const buffer = XLSX.write(workbook, { type: 'buffer', bookType: 'xlsx' }) as Buffer;
    return { buffer, filename: `afs_xl_files_${new Date().toISOString().slice(0, 10).replace(/-/g, '')}.xlsx` };
  }

  /** The record-level and upload-level filters of the files list as one `$match`. */
  private buildFilesMatch(query: AfsXlFilesListDto): Record<string, unknown> {
    const match: Record<string, unknown> = {};
    if (query.yearId?.length) match.year = { $in: query.yearId.map((id) => new Types.ObjectId(id)) };
    if (query.docType?.length) match.docType = { $in: query.docType };
    if (query.auditType) match.auditType = query.auditType;
    // Every upload-level filter must hold on the same slot; a row matches when its ULB or AFS upload does
    const slotConditions = this.buildSlotConditions(query);
    if (slotConditions) match.$or = [slotConditions('ulbFile'), slotConditions('afsFile')];
    return match;
  }

  /** ULB / state lookups plus a light projection of both uploads (the heavy parsed data is never on these documents). */
  private filesRowStages(): PipelineStage[] {
    const slot = (name: 'ulbFile' | 'afsFile') => ({
      digitizationStatus: `$${name}.digitizationStatus`,
      noOfPages: `$${name}.noOfPages`,
      pdfUrl: `$${name}.pdfUrl`,
      excelUrl: `$${name}.excelUrl`,
      createdAt: `$${name}.createdAt`,
      jobId: `$${name}.requestId`,
      batchId: `$${name}.batchId`,
      error: `$${name}.digitizationMsg`,
      digitizedAt: `$${name}.queue.finishedOn`,
      accuracyScore: `$${name}.scores.accuracyScore`,
      ocrConfidenceScore: `$${name}.scores.ocrConfidenceScore`,
      arithmeticAssessment: `$${name}.scores.arithmeticAssessment`,
      overallAssessment: `$${name}.scores.overallAssessment`,
    });
    return [
      {
        $lookup: {
          from: 'ulbs',
          localField: 'ulb',
          foreignField: '_id',
          pipeline: [{ $project: { name: 1, code: 1, state: 1 } }],
          as: 'ulbDoc',
        },
      },
      { $unwind: { path: '$ulbDoc', preserveNullAndEmptyArrays: true } },
      {
        $lookup: {
          from: 'states',
          localField: 'ulbDoc.state',
          foreignField: '_id',
          pipeline: [{ $project: { name: 1 } }],
          as: 'stateDoc',
        },
      },
      { $unwind: { path: '$stateDoc', preserveNullAndEmptyArrays: true } },
      {
        $project: {
          year: 1,
          auditType: 1,
          docType: 1,
          ulbName: '$ulbDoc.name',
          ulbCode: '$ulbDoc.code',
          stateName: '$stateDoc.name',
          ulbFile: slot('ulbFile'),
          afsFile: slot('afsFile'),
        },
      },
    ];
  }

  private shapeFilesRow(row: any) {
    return {
      _id: String(row._id),
      ulbName: row.ulbName ?? null,
      ulbCode: row.ulbCode ?? null,
      stateName: row.stateName ?? null,
      yearId: String(row.year),
      yearLabel: YearIdToLabel[String(row.year)] ?? null,
      auditType: row.auditType,
      docType: row.docType,
      docTypeLabel: DOC_TYPES[row.docType] ?? row.docType,
      ulbFile: row.ulbFile ?? null,
      afsFile: row.afsFile ?? null,
    };
  }

  /**
   * The upload-level filters of `listFiles` as a per-slot Mongo condition, or undefined when none is set.
   * Scores and dates only exist on finished jobs, so those filters never match unfinished files.
   */
  private buildSlotConditions(query: AfsXlFilesListDto): ((slot: 'ulbFile' | 'afsFile') => Record<string, unknown>) | undefined {
    const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const range = (min?: number, max?: number) => ({
      ...(min !== undefined && { $gte: min }),
      ...(max !== undefined && { $lte: max }),
    });
    const accuracy = range(query.accuracyMin, query.accuracyMax);
    const confidence = range(query.confidenceMin, query.confidenceMax);
    const finished: Record<string, Date> = {};
    if (query.digitizedFrom) finished.$gte = new Date(query.digitizedFrom);
    if (query.digitizedTo) finished.$lte = new Date(query.digitizedTo);

    const namedErrors = new RegExp(
      Object.values(ERROR_TYPE_PATTERNS)
        .map((p) => `(?:${p.source})`)
        .join('|'),
      'i',
    );
    const hasAny =
      query.digitizationStatus ||
      query.digitizationFlow ||
      query.errorType?.length ||
      Object.keys(finished).length ||
      query.jobId ||
      query.batchId ||
      query.filename ||
      Object.keys(accuracy).length ||
      Object.keys(confidence).length ||
      query.arithmeticAssessment?.length ||
      query.overallAssessment?.length;
    if (!hasAny) return undefined;

    return (s) => {
      const and: Record<string, unknown>[] = [];
      if (query.digitizationStatus) and.push({ [`${s}.digitizationStatus`]: query.digitizationStatus });
      if (query.digitizationFlow) {
        // v3 stamps `version` on every job it submits and is the only writer of `detectedDocTypes`
        const isV3 = { $or: [{ [`${s}.version`]: { $exists: true, $ne: null } }, { [`${s}.detectedDocTypes`]: { $exists: true } }] };
        if (query.digitizationFlow === 'new') and.push(isV3);
        else {
          and.push(
            { [`${s}.digitizationStatus`]: { $in: [DigitizationStatuses.DIGITIZED, DigitizationStatuses.FAILED] } },
            { $nor: isV3.$or },
          );
        }
      }
      if (query.errorType?.length) {
        // Only failed files have an error; "other" = a message that matches none of the named categories
        const byType = query.errorType.map((t) =>
          t === DigitizationV3ErrorTypes.OTHER
            ? { [`${s}.digitizationMsg`]: { $exists: true, $ne: '', $not: namedErrors } }
            : { [`${s}.digitizationMsg`]: { $regex: ERROR_TYPE_PATTERNS[t].source, $options: 'i' } },
        );
        and.push({ [`${s}.digitizationStatus`]: DigitizationStatuses.FAILED }, { $or: byType });
      }
      if (Object.keys(finished).length) and.push({ [`${s}.queue.finishedOn`]: finished });
      if (query.jobId) and.push({ [`${s}.requestId`]: query.jobId });
      if (query.batchId) and.push({ [`${s}.batchId`]: query.batchId });
      if (query.filename) and.push({ [`${s}.pdfUrl`]: { $regex: `${escape(query.filename)}[^/]*$`, $options: 'i' } });
      if (Object.keys(accuracy).length) and.push({ [`${s}.scores.accuracyScore`]: accuracy });
      if (Object.keys(confidence).length) and.push({ [`${s}.scores.ocrConfidenceScore`]: confidence });
      if (query.arithmeticAssessment?.length) and.push({ [`${s}.scores.arithmeticAssessment`]: { $in: query.arithmeticAssessment } });
      if (query.overallAssessment?.length) and.push({ [`${s}.scores.overallAssessment`]: { $in: query.overallAssessment } });
      return { $and: and };
    };
  }

  // ---------------------------------------------------------------------------
  // Queueing
  // ---------------------------------------------------------------------------

  /**
   * Applies the filter once on the server and queues every matching file.
   * Files with no PDF, or already queued / processing / digitized, are skipped.
   */
  async enqueueByFilter(query: AfsDigitizationV3QueryDto) {
    this.assertSupported(query);

    // ULBs with no annual account have no PDF to queue, so they are left out (and don't use up the batch cap)
    const { rows, records } = await this.loadSelection(query, false);
    const matching = rows
      .filter((row) => this.matchesFilters(records.get(row.ulb.toString()), query, row))
      .slice(0, MAX_ENQUEUE_BATCH);

    // One number per call, e.g. 20261029-153012-a1b2: groups this run's jobs in FastAPI
    const stamp = new Date().toISOString().replace(/\D/g, '').slice(0, 14);
    const batchId = `${stamp.slice(0, 8)}-${stamp.slice(8)}-${randomBytes(2).toString('hex')}`;

    const summary = {
      batchId,
      matched: matching.length,
      queued: 0,
      skippedNoPdf: 0,
      skippedDuplicate: 0,
      skippedAlreadyQueued: 0,
      skippedAlreadyDigitized: 0,
      failedToQueue: 0,
    };
    if (matching.length === MAX_ENQUEUE_BATCH) {
      this.logger.warn(`Enqueue-by-filter hit the ${MAX_ENQUEUE_BATCH} row cap; narrow the filter and run again`);
    }

    // Dry run (load testing): keep failed jobs in Redis so they show in the queue; they are removed with the variable
    const dryRun = Number(this.config.get('AFS_DIGITIZATION_V3_DRY_RUN_DELAY_MS')) > 0;

    for (const row of matching) {
      if (!row.pdfUrl) {
        summary.skippedNoPdf++;
        continue;
      }

      // Same PDF as an earlier slot: that slot is digitized once and this one follows its result
      if (row.isDuplicate) {
        summary.skippedDuplicate++;
        continue;
      }

      const record = records.get(row.ulb.toString());
      const current = record?.status;
      // Old-flow files show as digitized on the page (displayStatus) though their raw status is not_digitized,
      // so they are skipped here too; the row-level Redigitize (redigitize=true) still queues them.
      if (
        (current === DigitizationV3Statuses.DIGITIZED || this.displayStatus(record) === DigitizationV3Statuses.DIGITIZED) &&
        !query.redigitize
      ) {
        summary.skippedAlreadyDigitized++;
        continue;
      }
      if (current === DigitizationV3Statuses.QUEUED || current === DigitizationV3Statuses.PROCESSING) {
        summary.skippedAlreadyQueued++;
        continue;
      }

      const data: AfsDigitizationV3JobData = {
        annualAccountsId: row._id?.toString(),
        ulb: row.ulb.toString(),
        year: query.yearId,
        auditType: query.auditType as string,
        docType: query.docType,
        pdfUrl: row.pdfUrl,
        ulbName: row.ulbName,
        batchId,
        ...(query.ocrEngine && { ocrEngine: query.ocrEngine }),
        ...this.pipelineOptions(query),
      };

      const claimed = await this.claim(data, query.redigitize);
      if (!claimed) {
        // Another request queued it between our read and this write.
        summary.skippedAlreadyQueued++;
        continue;
      }

      try {
        await this.addJob(data);
        summary.queued++;
      } catch (error) {
        summary.failedToQueue++;
        this.logger.error(
          `Failed to add digitization v3 job for ulb ${data.ulb}`,
          error instanceof Error ? error.stack : String(error),
        );
        await this.markFailed(data, 'Could not add the job to the queue');
      }
    }

    this.logger.log(`AFS digitization v3 enqueue-by-filter: ${JSON.stringify(summary)}`);
    return { success: true, ...summary };
  }

  /**
   * Queues the PDFs an admin uploaded (`afsFile`) for the selected rows. Same rules as `enqueueByFilter`, but the file
   * is the AFS upload and the result is saved on `afsFile`. Rows with no AFS upload, or already queued / digitized, are skipped.
   * Meant for specific rows (`ulbId`), so the status / consolidated / mismatch filters (which describe the ULB file) are ignored.
   */
  async enqueueAfs(query: AfsDigitizationV3QueryDto) {
    this.assertSupported(query);
    if (!query.ulbId?.length) throw new BadRequestException('ulbId is required to digitize AFS uploads');

    const { rows, afsPdfs, afsRecords } = await this.loadSelection(query);
    const matching = rows.slice(0, MAX_ENQUEUE_BATCH);

    const stamp = new Date().toISOString().replace(/\D/g, '').slice(0, 14);
    const batchId = `${stamp.slice(0, 8)}-${stamp.slice(8)}-${randomBytes(2).toString('hex')}`;
    const summary = {
      batchId,
      matched: matching.length,
      queued: 0,
      skippedNoPdf: 0,
      skippedDuplicate: 0,
      skippedAlreadyQueued: 0,
      skippedAlreadyDigitized: 0,
      failedToQueue: 0,
    };

    for (const row of matching) {
      const key = row.ulb.toString();
      const afsPdf = afsPdfs.get(key);
      if (!afsPdf) {
        summary.skippedNoPdf++;
        continue;
      }

      const current = afsRecords.get(key)?.status;
      if (current === DigitizationV3Statuses.DIGITIZED && !query.redigitize) {
        summary.skippedAlreadyDigitized++;
        continue;
      }
      if (current === DigitizationV3Statuses.QUEUED || current === DigitizationV3Statuses.PROCESSING) {
        summary.skippedAlreadyQueued++;
        continue;
      }

      const data: AfsDigitizationV3JobData = {
        source: 'AFS',
        annualAccountsId: row._id?.toString(),
        ulb: key,
        year: query.yearId,
        auditType: query.auditType as string,
        docType: query.docType,
        pdfUrl: afsPdf.pdfUrl,
        ulbName: row.ulbName,
        batchId,
        ...(query.ocrEngine && { ocrEngine: query.ocrEngine }),
        ...this.pipelineOptions(query),
      };

      if (!(await this.claim(data, query.redigitize))) {
        summary.skippedAlreadyQueued++;
        continue;
      }
      try {
        await this.addJob(data);
        summary.queued++;
      } catch (error) {
        summary.failedToQueue++;
        this.logger.error(
          `Failed to add AFS upload digitization v3 job for ulb ${data.ulb}`,
          error instanceof Error ? error.stack : String(error),
        );
        await this.markFailed(data, 'Could not add the job to the queue');
      }
    }

    this.logger.log(`AFS digitization v3 enqueue-afs: ${JSON.stringify(summary)}`);
    return { success: true, ...summary };
  }

  /** Only the stages / engine the caller set; absent ones fall back to FastAPI's defaults (stages on). */
  private pipelineOptions(query: AfsDigitizationV3QueryDto) {
    const { enableValidation, enableArithmeticValidation, enableDocumentClassification } = query;
    return {
      ...(enableValidation !== undefined && { enableValidation }),
      ...(enableArithmeticValidation !== undefined && { enableArithmeticValidation }),
      ...(enableDocumentClassification !== undefined && { enableDocumentClassification }),
    };
  }

  /** Adds one job to Redis. The job id is per file and source, so a ULB file and its AFS upload can run side by side. */
  private async addJob(data: AfsDigitizationV3JobData): Promise<void> {
    const tag = data.source === 'AFS' ? 'afs-' : '';
    const jobId = `digitize-v3-${tag}${data.ulb}-${data.year}-${data.auditType}-${data.docType}`;
    // A finished job kept in Redis would make `add` a silent no-op for this id and leave the file stuck as queued
    const finished = await this.digitizationV3Queue.getJob(jobId);
    if (finished && ['completed', 'failed'].includes(await finished.getState())) await finished.remove();

    await this.digitizationV3Queue.add(`digitize-v3-${tag}${data.ulb}-${data.year}-${data.docType}`, data, {
      // Same file can never be in the queue twice; a finished job with this id is removed above so it can be retried.
      jobId,
      attempts: 2,
      backoff: { type: 'exponential', delay: 30_000 },
      // Kept for a while so they can be inspected; age is in seconds
      removeOnComplete: { age: 2 * 24 * 60 * 60 },
      removeOnFail: { age: 20 * 24 * 60 * 60 },
    });
  }

  // ---------------------------------------------------------------------------
  // Writes used by the queue service
  // ---------------------------------------------------------------------------

  private recordKey(data: AfsDigitizationV3JobData) {
    return {
      ulb: new Types.ObjectId(data.ulb),
      year: new Types.ObjectId(data.year),
      auditType: data.auditType,
      docType: data.docType,
    };
  }

  /** The slot of the record a job writes to: the ULB's own PDF, or the one an admin uploaded */
  private slot(data: Pick<AfsDigitizationV3JobData, 'source'>): 'ulbFile' | 'afsFile' {
    return data.source === 'AFS' ? 'afsFile' : 'ulbFile';
  }

  /**
   * Atomically moves the file to `queued`. Returns false if it is already queued, or already digitized by v3
   * (unless `redigitize`, which lets a digitized file be queued again).
   * Upserts so ULBs that were never digitized (no afs_xl_files record yet) can be queued too.
   *
   * Only dotted `ulbFile.*` (or `afsFile.*` for an AFS upload) paths are written, so nothing else in the item is
   * overwritten, and without defaults no empty `data[]` is created.
   */
  private async claim(data: AfsDigitizationV3JobData, redigitize = false): Promise<boolean> {
    const key = this.recordKey(data);
    const f = this.slot(data);
    try {
      const previous = await this.afsExcelFileModel
        .findOneAndUpdate(
          {
            ...key,
            $nor: [
              { [`${f}.digitizationStatus`]: DigitizationStatuses.QUEUED },
              // `detectedDocTypes` exists only on items v3 has digitized; a re-digitize may start from those
              ...(redigitize
                ? []
                : [
                    {
                      [`${f}.digitizationStatus`]: DigitizationStatuses.DIGITIZED,
                      [`${f}.detectedDocTypes`]: { $exists: true },
                    },
                  ]),
            ],
          },
          {
            $setOnInsert: {
              ...key,
              ...(data.annualAccountsId && { annualAccountsId: new Types.ObjectId(data.annualAccountsId) }),
            },
            $set: {
              [`${f}.digitizationStatus`]: DigitizationStatuses.QUEUED,
              [`${f}.uploadedBy`]: data.source === 'AFS' ? 'AFS' : 'ULB',
              [`${f}.pdfUrl`]: data.pdfUrl,
              ...(data.batchId && { [`${f}.batchId`]: data.batchId }),
              [`${f}.queue`]: { status: QueueStatus.QUEUED, progress: 0, createdAt: new Date(), attemptsMade: 0 },
            },
            // A re-run starts clean
            $unset: {
              [`${f}.digitizationMsg`]: '',
              [`${f}.detectedDocTypes`]: '',
              [`${f}.segments`]: '',
              [`${f}.isConsolidated`]: '',
              [`${f}.isMismatch`]: '', // pre-`scores` location
              [`${f}.scores`]: '',
            },
          },
          // new: false returns the record as it was (null when inserted), so the counters know what it moved from
          { upsert: true, new: false, setDefaultsOnInsert: false, projection: ULB_FILE_PROJECTION },
        )
        .lean()
        .exec();
      // The overall counters track ULB files only
      if (data.source !== 'AFS') await this.recordTransition(this.statusOf(previous), DigitizationV3Statuses.QUEUED);
      return true;
    } catch (error: any) {
      // Unique index {ulb, year, auditType, docType}: the record exists but does not match the filter above.
      if (error?.code === 11000) return false;
      throw error;
    }
  }

  async markProcessing(data: AfsDigitizationV3JobData, bullJobId?: string) {
    const f = this.slot(data);
    await this.updateAndTrack(
      data,
      {
        $set: {
          [`${f}.queue.status`]: QueueStatus.PROCESSING,
          [`${f}.queue.processedOn`]: new Date(),
          ...(bullJobId && { [`${f}.queue.jobId`]: bullJobId }),
        },
        $unset: { [`${f}.digitizationMsg`]: '' },
      },
      DigitizationV3Statuses.PROCESSING,
    );
  }

  /**
   * Saves the FastAPI job id (`job_id` from `POST /afs-digitization/jobs`) as soon as FastAPI accepts the job,
   * so a running or failed job can still be traced in FastAPI.
   */
  async markSubmitted(data: AfsDigitizationV3JobData, afsDigitizationJobId: string, version?: string) {
    const f = this.slot(data);
    await this.afsExcelFileModel.updateOne(this.recordKey(data), {
      $set: {
        [`${f}.requestId`]: afsDigitizationJobId,
        // Pipeline version FastAPI stamped on the job (e.g. "v3")
        ...(version && { [`${f}.version`]: version }),
      },
    });
  }

  async markDigitized(data: AfsDigitizationV3JobData, result: DigitizationV3Result) {
    const f = this.slot(data);
    await this.updateAndTrack(
      data,
      {
        $set: {
          [`${f}.digitizationStatus`]: DigitizationStatuses.DIGITIZED,
          // FastAPI job id; the full extraction and the Excel stay in FastAPI and are fetched by this id
          [`${f}.requestId`]: result.jobId,
          [`${f}.detectedDocTypes`]: result.detectedDocTypes,
          [`${f}.segments`]: result.segments,
          [`${f}.isConsolidated`]: result.isConsolidated,
          [`${f}.scores.isMismatch`]: result.isMismatch,
          [`${f}.queue.status`]: QueueStatus.COMPLETED,
          [`${f}.queue.progress`]: 100,
          [`${f}.queue.finishedOn`]: new Date(),
          ...(result.excelKey && { [`${f}.excelUrl`]: result.excelKey }),
          ...(result.noOfPages != null && { [`${f}.noOfPages`]: result.noOfPages }),
          ...(result.processingMs != null && { [`${f}.totalProcessingTimeMs`]: result.processingMs }),
          ...(result.ocrConfidenceScore != null && { [`${f}.scores.ocrConfidenceScore`]: result.ocrConfidenceScore }),
          ...(result.accuracyScore != null && { [`${f}.scores.accuracyScore`]: result.accuracyScore }),
          ...(result.arithmeticAssessment && { [`${f}.scores.arithmeticAssessment`]: result.arithmeticAssessment }),
          ...(result.overallAssessment && { [`${f}.scores.overallAssessment`]: result.overallAssessment }),
          // Non-fatal problem (e.g. Excel copy failed): shown on the row, status stays digitized
          ...(result.warning && { [`${f}.digitizationMsg`]: result.warning }),
        },
        ...(!result.warning && { $unset: { [`${f}.digitizationMsg`]: '' } }),
      },
      DigitizationV3Statuses.DIGITIZED,
    );
  }

  /**
   * One-off: fills `scores` on digitized v3 files (ULB and uploaded-AFS slots) from FastAPI's job records,
   * read straight from the digitization database (`afs-digitization-jobs`, the scores sit in `result_json`).
   * Also moves a file-level `isMismatch` into `scores.isMismatch`. Files whose scores are already stored are
   * skipped, so it is safe to re-run; a file whose job has no scores keeps matching. `limit` caps the files per call.
   * With `force`, files that already have scores are re-scored too (no paging: it always starts from the first `limit` files).
   */
  async backfillScoresFromJobs(limit: number, force = false): Promise<ScoreBackfillSummary> {
    const summary: ScoreBackfillSummary = { candidates: 0, updated: 0, noScores: 0, notFound: 0 };
    type Candidate = { docId: Types.ObjectId; slot: 'ulbFile' | 'afsFile'; requestId: string; isMismatch?: boolean };
    const candidates: Candidate[] = [];

    for (const slot of ['ulbFile', 'afsFile'] as const) {
      const remaining = limit - candidates.length;
      if (remaining <= 0) break;
      const docs = await this.afsExcelFileModel
        .find(
          {
            [`${slot}.digitizationStatus`]: DigitizationStatuses.DIGITIZED,
            // Written only by v3 (`version` is not on files digitized before it was stamped)
            [`${slot}.detectedDocTypes`]: { $exists: true },
            [`${slot}.requestId`]: { $exists: true, $ne: null },
            // Without `force`, only files with no scores stored yet
            ...(!force && {
              [`${slot}.scores.accuracyScore`]: { $exists: false },
              [`${slot}.scores.overallAssessment`]: { $exists: false },
            }),
          },
          { [`${slot}.requestId`]: 1, [`${slot}.isMismatch`]: 1 },
        )
        .limit(remaining)
        .lean();
      for (const d of docs as any[]) {
        const requestId = d[slot]?.requestId;
        if (requestId) candidates.push({ docId: d._id, slot, requestId, isMismatch: d[slot]?.isMismatch });
      }
    }
    summary.candidates = candidates.length;
    if (!candidates.length) return summary;

    const jobCollection = this.digitizationConnection.collection(
      this.config.get<string>('AFS_DIGITIZATION_JOB_COLLECTION_NAME') || 'afs-digitization-jobs',
    );
    const jobs = await jobCollection
      .find(
        { job_id: { $in: [...new Set(candidates.map((c) => c.requestId))] } },
        {
          projection: {
            job_id: 1,
            'result_json.confidence_score': 1,
            'result_json.accuracy_score': 1,
            'result_json.arithmetic_assessment': 1,
            'result_json.overall_assessment': 1,
          },
        },
      )
      .toArray();
    const byJobId = new Map(jobs.map((j: any) => [j.job_id as string, j.result_json ?? {}]));

    const ops: any[] = [];
    for (const c of candidates) {
      const result = byJobId.get(c.requestId);
      if (!result) {
        summary.notFound++;
        continue;
      }
      const scores: Record<string, unknown> = {
        ocrConfidenceScore: result.confidence_score,
        accuracyScore: result.accuracy_score,
        arithmeticAssessment: result.arithmetic_assessment,
        overallAssessment: result.overall_assessment,
      };
      const $set: Record<string, unknown> = {};
      for (const [key, value] of Object.entries(scores)) {
        if (value != null) $set[`${c.slot}.scores.${key}`] = value;
      }
      if (Object.keys($set).length) summary.updated++;
      else summary.noScores++;
      // Move the pre-`scores` flag along, so the file-level field is no longer needed
      if (c.isMismatch != null) $set[`${c.slot}.scores.isMismatch`] = c.isMismatch;
      if (Object.keys($set).length) ops.push({ updateOne: { filter: { _id: c.docId }, update: { $set } } });
    }
    if (ops.length) {
      await this.afsExcelFileModel.bulkWrite(ops, { ordered: false });
      await this.refreshScoreMetrics();
    }
    return summary;
  }

  /**
   * Recomputes `scores.overallAssessment` on digitized v3 files from the scores already stored on the file
   * (same rules as FastAPI's `_overall_assessment`), without calling FastAPI. A mismatched file also gets
   * `scores.arithmeticAssessment = SKIPPED` (arithmetic doesn't run when the uploaded type isn't in the PDF):
   *   document mismatch (scores.isMismatch)        -> FAIL
   *   Textract confidence < 80                     -> FAIL
   *   no crosscheck (accuracyScore)                -> left alone (UNVERIFIED is not stored)
   *   crosscheck >= 80 and arithmetic not FAIL     -> PASS
   *   crosscheck < 80 and arithmetic FAIL          -> FAIL
   *   otherwise                                    -> PARTIAL
   * A file with no `ocrConfidenceScore` counts as Textract pass (as in FastAPI). FastAPI also fails OCR when nothing was
   * extracted, which the file does not record, so such a file is judged on crosscheck + arithmetic only.
   * `dryRun` (the default at the endpoint) only counts.
   */
  async recalculateOverallAssessment(dryRun: boolean): Promise<OverallRecalcSummary> {
    const summary: OverallRecalcSummary = {
      scanned: 0,
      changed: 0,
      unchanged: 0,
      skipped: 0,
      arithmeticSkippedSet: 0,
      dryRun,
      transitions: {},
    };
    const BATCH = 1000;

    for (const slot of ['ulbFile', 'afsFile'] as const) {
      const cursor = this.afsExcelFileModel
        .find(
          { [`${slot}.digitizationStatus`]: DigitizationStatuses.DIGITIZED, [`${slot}.scores`]: { $exists: true } },
          { [`${slot}.scores`]: 1 },
        )
        .lean()
        .cursor();

      let ops: any[] = [];
      const flush = async () => {
        if (!ops.length) return;
        await this.afsExcelFileModel.bulkWrite(ops, { ordered: false });
        ops = [];
      };

      for await (const d of cursor as AsyncIterable<any>) {
        summary.scanned++;
        const s = d[slot]?.scores ?? {};
        const { ocrConfidenceScore: ocr, accuracyScore: accuracy, arithmeticAssessment: arithmetic } = s;
        const old: string | undefined = s.overallAssessment;
        const $set: Record<string, unknown> = {};

        // A document mismatch skips arithmetic (FastAPI stores SKIPPED; older files kept FAIL or nothing)
        if (s.isMismatch === true && arithmetic !== ARITHMETIC_SKIPPED) {
          $set[`${slot}.scores.arithmeticAssessment`] = ARITHMETIC_SKIPPED;
          summary.arithmeticSkippedSet++;
        }

        // A document mismatch fails the file whatever the other scores say, even with no crosscheck score
        if (s.isMismatch !== true && typeof accuracy !== 'number') {
          summary.skipped++;
        } else {
          let next: string;
          if (s.isMismatch === true) next = 'FAIL';
          else if (typeof ocr === 'number' && ocr < CONFIDENCE_THRESHOLD) next = 'FAIL';
          else {
            const crosscheckOk = accuracy >= CONFIDENCE_THRESHOLD;
            const arithmeticOk = arithmetic !== 'FAIL';
            next = crosscheckOk && arithmeticOk ? 'PASS' : !crosscheckOk && !arithmeticOk ? 'FAIL' : 'PARTIAL';
          }
          if (next === old) {
            summary.unchanged++;
          } else {
            summary.changed++;
            const key = `${old ?? 'none'}->${next}`;
            summary.transitions[key] = (summary.transitions[key] ?? 0) + 1;
            $set[`${slot}.scores.overallAssessment`] = next;
          }
        }

        if (!dryRun && Object.keys($set).length) {
          ops.push({ updateOne: { filter: { _id: d._id }, update: { $set } } });
          if (ops.length >= BATCH) await flush();
        }
      }
      await flush();
    }

    if (!dryRun && (summary.changed || summary.arithmeticSkippedSet)) await this.refreshScoreMetrics();
    return summary;
  }

  /**
   * Like `backfillScoresFromJobs`, but for jobs the file is not linked to by `requestId` (e.g. submitted straight to
   * FastAPI): each job in the digitization database is matched to a file by its `expected` ULB name, financial year and
   * doc type. Only a single, unambiguous, v3-digitized file with no scores yet is updated; it is never created.
   * When several jobs match one file, the most recently completed one wins. `dryRun` (the default at the
   * endpoint) only counts. The file's `requestId` is left alone, so the "view log" link is unchanged.
   */
  async backfillScoresByMatch(dryRun: boolean, limit: number): Promise<ScoreMatchBackfillSummary> {
    const summary: ScoreMatchBackfillSummary = {
      dryRun,
      jobsRead: 0,
      updated: 0,
      unresolved: 0,
      noFile: 0,
      ambiguousFile: 0,
      fileNotDigitized: 0,
      skipped: 0,
    };
    const jobCollection = this.digitizationConnection.collection(
      this.config.get<string>('AFS_DIGITIZATION_JOB_COLLECTION_NAME') || 'afs-digitization-jobs',
    );
    const jobs = await jobCollection
      .find(
        { status: 'completed', 'result_json.accuracy_score': { $ne: null } },
        {
          projection: {
            job_id: 1,
            completed_at: 1,
            expected: 1,
            'result_json.confidence_score': 1,
            'result_json.accuracy_score': 1,
            'result_json.arithmetic_assessment': 1,
            'result_json.overall_assessment': 1,
          },
        },
      )
      .limit(limit)
      .toArray();
    summary.jobsRead = jobs.length;

    const yearIdByLabel = new Map(Object.entries(YearIdToLabel).map(([id, label]) => [label, id]));
    const ulbs = await this.ulbModel.find({}, { name: 1 }).lean();
    const ulbsByName = new Map<string, Types.ObjectId[]>();
    for (const u of ulbs as any[]) {
      const key = String(u.name ?? '').trim().toLowerCase();
      if (key) ulbsByName.set(key, [...(ulbsByName.get(key) ?? []), u._id]);
    }

    // One job per file: the most recently completed
    const latest = new Map<string, { ulb: Types.ObjectId; year: string; docType: string; job: any }>();
    for (const job of jobs as any[]) {
      const e = job.expected ?? {};
      const matches = ulbsByName.get(String(e.ulb_name ?? '').trim().toLowerCase()) ?? [];
      const year = yearIdByLabel.get(e.financial_year);
      const docType = FASTAPI_TO_NEST_DOC_TYPE[e.doc_type];
      if (matches.length !== 1 || !year || !docType || docType === UNKNOWN_DOC_TYPE) {
        summary.unresolved++;
        continue;
      }
      const key = `${matches[0]}|${year}|${docType}`;
      const current = latest.get(key);
      if (!current || new Date(job.completed_at ?? 0) > new Date(current.job.completed_at ?? 0)) {
        latest.set(key, { ulb: matches[0], year, docType, job });
      }
    }

    const ops: any[] = [];
    for (const { ulb, year, docType, job } of latest.values()) {
      const files = await this.afsExcelFileModel
        .find(
          { ulb, year: new Types.ObjectId(year), docType },
          {
            'ulbFile.digitizationStatus': 1,
            'ulbFile.detectedDocTypes': 1,
            'ulbFile.requestId': 1,
            'ulbFile.scores': 1,
          },
        )
        .lean();
      if (!files.length) {
        summary.noFile++;
        continue;
      }
      if (files.length > 1) {
        summary.ambiguousFile++;
        continue;
      }
      const file = files[0] as any;
      const slot = file.ulbFile;
      if (slot?.digitizationStatus !== DigitizationStatuses.DIGITIZED || !Array.isArray(slot?.detectedDocTypes)) {
        summary.fileNotDigitized++;
        continue;
      }
      const linkedElsewhere = slot.requestId && slot.requestId !== job.job_id;
      if (slot.scores?.accuracyScore != null || slot.scores?.overallAssessment || linkedElsewhere) {
        summary.skipped++;
        continue;
      }
      const result = job.result_json ?? {};
      const $set: Record<string, unknown> = {};
      const scores = {
        ocrConfidenceScore: result.confidence_score,
        accuracyScore: result.accuracy_score,
        arithmeticAssessment: result.arithmetic_assessment,
        overallAssessment: result.overall_assessment,
      };
      for (const [k, v] of Object.entries(scores)) if (v != null) $set[`ulbFile.scores.${k}`] = v;
      if (!Object.keys($set).length) {
        summary.skipped++;
        continue;
      }
      summary.updated++;
      ops.push({ updateOne: { filter: { _id: file._id }, update: { $set } } });
    }
    if (!dryRun && ops.length) {
      await this.afsExcelFileModel.bulkWrite(ops, { ordered: false });
      await this.refreshScoreMetrics();
    }
    return summary;
  }

  async markFailed(data: AfsDigitizationV3JobData, error: string) {
    const message = error.slice(0, 1000);
    const f = this.slot(data);
    await this.updateAndTrack(
      data,
      {
        $set: {
          [`${f}.digitizationStatus`]: DigitizationStatuses.FAILED,
          [`${f}.digitizationMsg`]: message,
          [`${f}.queue.status`]: QueueStatus.FAILED,
          [`${f}.queue.failedReason`]: message,
          [`${f}.queue.finishedOn`]: new Date(),
        },
      },
      DigitizationV3Statuses.FAILED,
    );
  }

  /** Put the file back to `queued` between BullMQ retries so it is not shown as failed. */
  async markRetrying(data: AfsDigitizationV3JobData, error: string) {
    const f = this.slot(data);
    await this.updateAndTrack(
      data,
      {
        $set: {
          [`${f}.digitizationStatus`]: DigitizationStatuses.QUEUED,
          [`${f}.digitizationMsg`]: error.slice(0, 1000),
          [`${f}.queue.status`]: QueueStatus.QUEUED,
        },
      },
      DigitizationV3Statuses.QUEUED,
    );
  }

  // ---------------------------------------------------------------------------
  // Overall counters (afs_metrics, docType 'v3')
  // ---------------------------------------------------------------------------

  /** Seeds the counters from the existing records the first time, so a deploy does not start at zero. */
  async onModuleInit() {
    try {
      if (!(await this.afsMetricModel.exists({ docType: V3_METRICS_DOC_TYPE }))) await this.rebuildMetrics();
    } catch (error) {
      this.logger.error(
        'Could not seed the digitization v3 counters',
        error instanceof Error ? error.stack : String(error),
      );
    }

    // Reads every annual account, so it runs in the background and never delays startup
    void this.afsMetricModel
      .exists({ docType: V3_UNIQUENESS_DOC_TYPE })
      .then((found) => (found ? undefined : this.rebuildUniqueness()))
      .catch((error) =>
        this.logger.error(
          'Could not seed the digitization v3 uniqueness baseline',
          error instanceof Error ? error.stack : String(error),
        ),
      );
  }

  /**
   * Counts the unique files (and their pages) v3 has to digitize: per ULB, year and audit type, the five statement PDFs
   * minus the ones that are the same file as an earlier slot (`findDuplicateSlots`). Auditor reports are left out.
   * Overwrites the `v3-uniqueness` row, so it can be re-run any time to refresh it.
   */
  async rebuildUniqueness() {
    const projection: Record<string, 1> = { ulb: 1 };
    for (const auditType of UNIQUENESS_AUDIT_TYPES) {
      projection[`${auditType}.year`] = 1;
      for (const slot of DUPLICATE_SLOT_ORDER) {
        for (const field of ['url', 'fileSizeBytes', 'pageCount']) {
          projection[`${auditType}.provisional_data.${slot}.pdf.${field}`] = 1;
        }
      }
    }

    const yearLabels = new Set(UNIQUENESS_YEARS);
    const tally = () => ({ files: 0, pages: 0 });
    const byYear: Record<string, { files: number; pages: number }> = {};
    const byAuditType: Record<string, { files: number; pages: number }> = {};
    const total = tally();
    let combos = 0;

    // ULB -> state name, so every file can be counted under its state. Only active, published ULBs in active,
    // published states count, the same selection as the page's "With PDF" figure and the AFS dashboard.
    const [ulbs, states] = await Promise.all([
      this.ulbModel.find({ isActive: true, isPublish: true }, { state: 1 }).lean().exec(),
      this.stateModel.find({ isActive: true, isPublish: true }, { name: 1 }).lean().exec(),
    ]);
    const stateNameById = new Map(states.map((s) => [s._id.toString(), s.name as string]));
    const stateByUlb = new Map<string, string>();
    for (const u of ulbs) {
      const stateName = stateNameById.get(u.state?.toString());
      if (stateName) stateByUlb.set(u._id.toString(), stateName);
    }

    // year | docType | state | auditType -> counts. Only combinations that have at least one PDF are kept.
    const cells = new Map<string, UniquenessCell>();

    const cursor = this.annualAccountModel.find({}, projection).lean().cursor();
    for await (const account of cursor) {
      const state = stateByUlb.get((account as any).ulb?.toString());
      if (!state) continue; // ULB or its state is inactive / unpublished
      for (const auditType of UNIQUENESS_AUDIT_TYPES) {
        const item = (account as any)[auditType];
        const yearLabel = YearIdToLabel[item?.year?.toString()];
        if (!yearLabel || !yearLabels.has(yearLabel)) continue;

        const pdfs: Record<string, DuplicateCheckPdf | undefined> = {};
        for (const slot of DUPLICATE_SLOT_ORDER) pdfs[slot] = item.provisional_data?.[slot]?.pdf;
        const duplicates = findDuplicateSlots(pdfs);

        let files = 0;
        let pages = 0;
        for (const slot of DUPLICATE_SLOT_ORDER) {
          if (!pdfs[slot]?.url?.trim()) continue;
          const key = `${yearLabel}|${slot}|${state}|${auditType}`;
          const cell = cells.get(key) ?? {
            year: yearLabel,
            docType: slot,
            state,
            auditType,
            files: 0,
            pages: 0,
            duplicates: 0,
          };
          cells.set(key, cell);

          if (duplicates.has(slot)) {
            cell.duplicates++;
            continue;
          }
          const slotPages = pdfs[slot]?.pageCount ?? 0;
          cell.files++;
          cell.pages += slotPages;
          files++;
          pages += slotPages;
        }
        if (!files) continue;

        combos++;
        total.files += files;
        total.pages += pages;
        const year = (byYear[yearLabel] ??= tally());
        year.files += files;
        year.pages += pages;
        const audit = (byAuditType[auditType] ??= tally());
        audit.files += files;
        audit.pages += pages;
      }
    }

    // Cells that only held duplicates still carry their duplicate count
    const breakdown = [...cells.values()].sort(
      (a, b) =>
        a.year.localeCompare(b.year) ||
        a.docType.localeCompare(b.docType) ||
        a.state.localeCompare(b.state) ||
        a.auditType.localeCompare(b.auditType),
    );

    await this.afsMetricModel.updateOne(
      { docType: V3_UNIQUENESS_DOC_TYPE },
      { $set: { totalFiles: total.files, totalPages: total.pages, byYear, byAuditType, breakdown } },
      { upsert: true, runValidators: true },
    );
    this.logger.log(
      `AFS digitization v3 uniqueness baseline: ${total.files} unique files, ${total.pages} pages ` +
        `across ${combos} ULB/year/audit-type combinations, ${breakdown.length} breakdown rows`,
    );
    return { ...total, combinations: combos, byYear, byAuditType, breakdown };
  }

  /** Overall cards: every file that has entered the v3 pipeline, across all years and doc types. */
  async getMetrics(): Promise<DigitizationV3OverallMetrics> {
    const [doc, baseline] = await Promise.all([
      this.afsMetricModel.findOne({ docType: V3_METRICS_DOC_TYPE }).lean().exec(),
      this.afsMetricModel.findOne({ docType: V3_UNIQUENESS_DOC_TYPE }).lean().exec(),
    ]);
    // $inc can dip below zero only if a counter drifted; never show that
    const n = (value?: number) => Math.max(value ?? 0, 0);
    return {
      total: n(baseline ? baseline.totalFiles : doc?.totalFiles),
      totalPages: baseline ? n(baseline.totalPages) : null,
      digitized: n(doc?.digitizedFiles),
      queued: n(doc?.queuedFiles),
      processing: n(doc?.processingFiles),
      failed: n(doc?.failedFiles),
      scores: doc?.scoreSummary
        ? { ...doc.scoreSummary, matches: n(doc.scoreSummary.digitized - doc.scoreSummary.mismatches) }
        : null,
      runs: doc?.runSummary ? { ...doc.runSummary } : null,
      updatedAt: (doc as { updatedAt?: Date } | null)?.updatedAt ?? null,
    };
  }

  /** The year / doc type / state / audit type baseline rows, optionally narrowed by any of those four. */
  async getUniquenessBreakdown(filter: { year?: string; docType?: string; state?: string; auditType?: string }) {
    const row = await this.afsMetricModel.findOne({ docType: V3_UNIQUENESS_DOC_TYPE }, { breakdown: 1 }).lean().exec();
    const rows = (row?.breakdown ?? []).filter(
      (r) =>
        (!filter.year || r.year === filter.year) &&
        (!filter.docType || r.docType === filter.docType) &&
        (!filter.state || r.state === filter.state) &&
        (!filter.auditType || r.auditType === filter.auditType),
    );
    return {
      rows,
      files: rows.reduce((sum, r) => sum + r.files, 0),
      pages: rows.reduce((sum, r) => sum + r.pages, 0),
      duplicates: rows.reduce((sum, r) => sum + r.duplicates, 0),
    };
  }

  /** Recounts every record (same status rules as `toView`) and overwrites the counters. Fixes any drift. */
  async rebuildMetrics(): Promise<DigitizationV3OverallMetrics> {
    const status = '$ulbFile.digitizationStatus';
    const rows = await this.afsExcelFileModel
      .aggregate<{ _id: DigitizationV3Statuses; n: number }>([
        { $match: { 'ulbFile.digitizationStatus': { $in: Object.values(DigitizationStatuses) } } },
        {
          $project: {
            s: {
              $switch: {
                branches: [
                  {
                    case: {
                      $and: [
                        { $eq: [status, DigitizationStatuses.QUEUED] },
                        { $eq: ['$ulbFile.queue.status', QueueStatus.PROCESSING] },
                      ],
                    },
                    then: DigitizationV3Statuses.PROCESSING,
                  },
                  { case: { $eq: [status, DigitizationStatuses.QUEUED] }, then: DigitizationV3Statuses.QUEUED },
                  {
                    case: {
                      $and: [
                        { $eq: [status, DigitizationStatuses.DIGITIZED] },
                        { $isArray: '$ulbFile.detectedDocTypes' },
                      ],
                    },
                    then: DigitizationV3Statuses.DIGITIZED,
                  },
                  { case: { $eq: [status, DigitizationStatuses.FAILED] }, then: DigitizationV3Statuses.FAILED },
                ],
                default: null,
              },
            },
          },
        },
        { $match: { s: { $ne: null } } },
        { $group: { _id: '$s', n: { $sum: 1 } } },
      ])
      .exec();

    const count = (s: DigitizationV3Statuses) => rows.find((r) => r._id === s)?.n ?? 0;
    const set = {
      queuedFiles: count(DigitizationV3Statuses.QUEUED),
      processingFiles: count(DigitizationV3Statuses.PROCESSING),
      digitizedFiles: count(DigitizationV3Statuses.DIGITIZED),
      failedFiles: count(DigitizationV3Statuses.FAILED),
      totalFiles: rows.reduce((sum, r) => sum + r.n, 0),
    };
    await this.afsMetricModel.updateOne(
      { docType: V3_METRICS_DOC_TYPE },
      { $set: set },
      { upsert: true, runValidators: true },
    );
    this.logger.log(`AFS digitization v3 counters rebuilt: ${JSON.stringify(set)}`);
    await this.refreshScoreMetrics();
    return this.getMetrics();
  }

  /**
   * Recounts how many v3-digitized files (ULB slot, same rule as the `digitized` card) have each score and stores it on
   * the v3 metrics row. Called after a rebuild and after the score backfills; a failure is logged, never thrown.
   */
  async refreshScoreMetrics(): Promise<boolean> {
    try {
      const has = (path: string) => ({ $sum: { $cond: [{ $ne: [{ $type: path }, 'missing'] }, 1, 0] } });
      const is = (path: string, value: string) => ({ $sum: { $cond: [{ $eq: [path, value] }, 1, 0] } });
      const [row] = await this.afsExcelFileModel
        .aggregate([
          {
            $match: {
              'ulbFile.digitizationStatus': DigitizationStatuses.DIGITIZED,
              'ulbFile.detectedDocTypes': { $type: 'array' },
            },
          },
          {
            $group: {
              _id: null,
              digitized: { $sum: 1 },
              withScoresObject: has('$ulbFile.scores'),
              withTextract: has('$ulbFile.scores.ocrConfidenceScore'),
              withAccuracy: has('$ulbFile.scores.accuracyScore'),
              withArithmetic: has('$ulbFile.scores.arithmeticAssessment'),
              withOverall: has('$ulbFile.scores.overallAssessment'),
              confidenceHigh: {
                $sum: { $cond: [{ $and: [{ $isNumber: '$ulbFile.scores.accuracyScore' }, { $gte: ['$ulbFile.scores.accuracyScore', CONFIDENCE_THRESHOLD] }] }, 1, 0] },
              },
              confidenceLow: {
                $sum: { $cond: [{ $and: [{ $isNumber: '$ulbFile.scores.accuracyScore' }, { $lt: ['$ulbFile.scores.accuracyScore', CONFIDENCE_THRESHOLD] }] }, 1, 0] },
              },
              arithmeticPass: is('$ulbFile.scores.arithmeticAssessment', 'PASS'),
              arithmeticFail: is('$ulbFile.scores.arithmeticAssessment', 'FAIL'),
              arithmeticSkipped: is('$ulbFile.scores.arithmeticAssessment', ARITHMETIC_SKIPPED),
              overallPass: is('$ulbFile.scores.overallAssessment', 'PASS'),
              overallPartial: is('$ulbFile.scores.overallAssessment', 'PARTIAL'),
              overallFail: is('$ulbFile.scores.overallAssessment', 'FAIL'),
              // Files digitized before `isMismatch` moved into `scores` still carry it on the file itself
              mismatches: {
                $sum: { $cond: [{ $ifNull: ['$ulbFile.scores.isMismatch', '$ulbFile.isMismatch'] }, 1, 0] },
              },
            },
          },
        ])
        .exec();
      const { _id, ...counts } = row ?? {
        digitized: 0,
        withScoresObject: 0,
        withTextract: 0,
        withAccuracy: 0,
        withArithmetic: 0,
        withOverall: 0,
        mismatches: 0,
        confidenceHigh: 0,
        confidenceLow: 0,
        arithmeticPass: 0,
        arithmeticFail: 0,
        arithmeticSkipped: 0,
        overallPass: 0,
        overallPartial: 0,
        overallFail: 0,
      };
      const runSummary = await this.computeRunSummary();
      await this.afsMetricModel.updateOne(
        { docType: V3_METRICS_DOC_TYPE },
        { $set: { scoreSummary: { ...counts, computedAt: new Date() }, runSummary } },
        { upsert: true },
      );
      return true;
    } catch (error) {
      this.logger.error('Could not refresh the digitization v3 score metrics', error instanceof Error ? error.stack : String(error));
      return false;
    }
  }

  /**
   * Refreshes the score snapshot shortly after a job finishes. The recount reads every digitized file, so a burst of
   * finishing jobs shares one refresh: the first one starts the timer, the rest ride on it.
   */
  private scheduleScoreRefresh(): void {
    if (this.scoreRefreshTimer) return;
    this.scoreRefreshTimer = setTimeout(() => {
      this.scoreRefreshTimer = undefined;
      void this.refreshScoreMetrics(); // logs its own failures
    }, SCORE_REFRESH_DELAY_MS);
    this.scoreRefreshTimer.unref?.(); // never keeps the process alive
  }

  onModuleDestroy() {
    if (this.scoreRefreshTimer) clearTimeout(this.scoreRefreshTimer);
  }

  /**
   * Finished ULB files split into old flow vs v3, by the same rule as `toView`: a file is the old flow's when it was
   * created before `LEGACY_CUTOFF` and is digitized with no `detectedDocTypes`, or failed with no `version`.
   * A digitized file with no `detectedDocTypes` that is newer than the cutoff is neither, so it is not counted.
   */
  private async computeRunSummary(): Promise<DigitizationV3RunMetrics> {
    const rows = await this.afsExcelFileModel
      .aggregate<{ _id: string; n: number }>([
        {
          $match: {
            'ulbFile.digitizationStatus': { $in: [DigitizationStatuses.DIGITIZED, DigitizationStatuses.FAILED] },
          },
        },
        {
          $project: {
            c: {
              $let: {
                vars: {
                  digitized: { $eq: ['$ulbFile.digitizationStatus', DigitizationStatuses.DIGITIZED] },
                  isV3: { $isArray: '$ulbFile.detectedDocTypes' },
                  hasVersion: { $ne: [{ $type: '$ulbFile.version' }, 'missing'] },
                  oldDate: { $lt: ['$ulbFile.createdAt', LEGACY_CUTOFF] },
                },
                in: {
                  $switch: {
                    branches: [
                      { case: { $and: ['$$digitized', '$$isV3'] }, then: 'newDigitized' },
                      { case: { $and: ['$$digitized', '$$oldDate'] }, then: 'oldDigitized' },
                      { case: '$$digitized', then: 'other' },
                      { case: { $and: [{ $not: ['$$hasVersion'] }, '$$oldDate'] }, then: 'oldFailed' },
                    ],
                    default: 'newFailed',
                  },
                },
              },
            },
          },
        },
        { $group: { _id: '$c', n: { $sum: 1 } } },
      ])
      .exec();
    const n = (key: string) => rows.find((r) => r._id === key)?.n ?? 0;
    const counts = {
      oldDigitized: n('oldDigitized'),
      newDigitized: n('newDigitized'),
      oldFailed: n('oldFailed'),
      newFailed: n('newFailed'),
    };
    return {
      ...counts,
      totalRun: counts.oldDigitized + counts.newDigitized + counts.oldFailed + counts.newFailed,
      computedAt: new Date(),
    };
  }

  private statusOf(record?: { ulbFile?: any } | null) {
    return this.toView(record?.ulbFile)?.status ?? DigitizationV3Statuses.NOT_DIGITIZED;
  }

  /** Applies `update` and moves one count from the file's previous status to `next`. */
  private async updateAndTrack(
    data: AfsDigitizationV3JobData,
    update: UpdateQuery<AfsExcelFileDocument>,
    next: DigitizationV3Statuses,
  ) {
    // The overall counters track ULB files only; an AFS upload is just updated
    if (data.source === 'AFS') {
      await this.afsExcelFileModel.updateOne(this.recordKey(data), update);
      return;
    }
    const previous = await this.afsExcelFileModel
      .findOneAndUpdate(this.recordKey(data), update, { new: false, projection: ULB_FILE_PROJECTION })
      .lean()
      .exec();
    await this.recordTransition(this.statusOf(previous), next);
    // A finished file changes the score and run snapshots (counts above already moved by $inc)
    if (next === DigitizationV3Statuses.DIGITIZED || next === DigitizationV3Statuses.FAILED) this.scheduleScoreRefresh();
  }

  /** A counter problem must never fail or retry a digitization job, so it is logged and swallowed. */
  private async recordTransition(previous: DigitizationV3Statuses, next: DigitizationV3Statuses) {
    if (previous === next) return;
    try {
      const inc: Record<string, number> = {};
      const from = METRIC_FIELD[previous];
      if (from) inc[from] = -1;
      else inc.totalFiles = 1; // not tracked before: it has just entered the pipeline
      const to = METRIC_FIELD[next];
      if (to) inc[to] = 1;
      await this.afsMetricModel.updateOne({ docType: V3_METRICS_DOC_TYPE }, { $inc: inc }, { upsert: true });
    } catch (error) {
      this.logger.error(
        `Could not update the digitization v3 counters (${previous} -> ${next})`,
        error instanceof Error ? error.stack : String(error),
      );
    }
  }
  // ---------------------------------------------------------------------------
  // Helpers
  // ---------------------------------------------------------------------------

  private assertSupported(query: AfsDigitizationV3QueryDto) {
    if (!query.auditType) throw new BadRequestException('auditType is required');
    if (!V3_DOC_TYPES.includes(query.docType)) {
      throw new BadRequestException(`docType must be one of: ${V3_DOC_TYPES.join(', ')}`);
    }
  }

  /**
   * Loads every ULB in the selection plus its existing digitization v3 record, with three cheap reads
   * (ULBs with their PDF, the matching states, the existing records) and no per-ULB join into afs_xl_files.
   */
  private async loadSelection(query: AfsDigitizationV3QueryDto, includeMissing = true) {
    const yearId = new Types.ObjectId(query.yearId);
    const ulbIds = query.ulbId?.length ? query.ulbId.map((id) => new Types.ObjectId(id)) : undefined;
    const auditType = query.auditType as string;
    // Only active ULBs unless the page asks for inactive ones or both
    const ulbIsActive = query.ulbStatus === 'inactive' ? false : query.ulbStatus === 'all' ? undefined : true;

    // docType and auditType are validated enums, so they are safe to use in a field path.
    const ulbs = await this.annualAccountModel
      .aggregate<
        Omit<UlbRow, 'stateName' | 'isDuplicate' | 'duplicateOfDocType'> & {
          pdfIsDuplicate?: boolean;
          pdfDuplicateOf?: string;
        }
      >([
        { $match: { [`${auditType}.year`]: yearId, ...(ulbIds && { ulb: { $in: ulbIds } }) } },
        {
          $project: {
            _id: 1,
            ulb: 1,
            pdfUrl: `$${auditType}.provisional_data.${query.docType}.pdf.url`,
            pdfPageCount: `$${auditType}.provisional_data.${query.docType}.pdf.pageCount`,
            pdfSizeBytes: `$${auditType}.provisional_data.${query.docType}.pdf.fileSizeBytes`,
            pdfIsDuplicate: `$${auditType}.provisional_data.${query.docType}.pdf.isDuplicate`,
            pdfDuplicateOf: `$${auditType}.provisional_data.${query.docType}.pdf.duplicateOfDocType`,
          },
        },
        // State / population filters, same as the AFS dashboard
        ...getUlbsLookupPipeline(query, ulbIsActive),
        {
          $project: {
            ulb: 1,
            pdfUrl: 1,
            pdfPageCount: 1,
            pdfSizeBytes: 1,
            pdfIsDuplicate: 1,
            pdfDuplicateOf: 1,
            ulbName: '$ulbDoc.name',
            ulbCode: '$ulbDoc.code',
            stateId: '$ulbDoc.state',
          },
        },
        { $sort: { ulbName: 1 } },
      ])
      .exec();

    // The dashboard only lists ULBs whose state is active and published
    const stateIds = [...new Set(ulbs.map((u) => u.stateId?.toString()).filter(Boolean))].map(
      (id) => new Types.ObjectId(id),
    );
    const states = await this.stateModel
      .find({ _id: { $in: stateIds }, isActive: true, isPublish: true }, { name: 1 })
      .lean()
      .exec();
    const stateNames = new Map(states.map((s) => [s._id.toString(), s.name as string]));

    const rows: UlbRow[] = ulbs
      .filter((u) => u.stateId && stateNames.has(u.stateId.toString()))
      .map(({ pdfIsDuplicate, pdfDuplicateOf, ...u }) => ({
        ...u,
        isDuplicate: pdfIsDuplicate === true && !!u.pdfUrl,
        duplicateOfDocType: pdfIsDuplicate === true && u.pdfUrl ? pdfDuplicateOf : undefined,
        stateName: stateNames.get(u.stateId.toString()) as string,
        pdfUrl: u.pdfUrl || null,
        pdfPageCount: u.pdfPageCount ?? null,
        pdfSizeBytes: u.pdfSizeBytes ?? null,
      }));

    // ULBs with no annual account for this year / audit type still get a row (no PDF), taken from the ulbs
    // collection with the same ulbId / state / population filters, so the AFS team can upload a file for them.
    if (includeMissing) {
      const found = new Set(ulbs.map((u) => u.ulb.toString()));
      const stateObjectIds = query.stateId?.length ? query.stateId.map((id) => new Types.ObjectId(id)) : undefined;
      const populationRange = buildPopulationMatch(query.populationCategory || '');
      const missing = await this.ulbModel
        .find(
          {
            _id: { $nin: [...found].map((id) => new Types.ObjectId(id)), ...(ulbIds && { $in: ulbIds }) },
            ...(ulbIsActive !== undefined && { isActive: ulbIsActive }),
            isPublish: true,
            ...(stateObjectIds && { state: { $in: stateObjectIds } }),
            ...(query.populationCategory && populationRange),
          },
          { name: 1, code: 1, state: 1 },
        )
        .lean()
        .exec();
      if (missing.length) {
        const wantedStates = missing.map((u) => u.state).filter(Boolean);
        const missingStates = await this.stateModel
          .find({ _id: { $in: wantedStates }, isActive: true, isPublish: true }, { name: 1 })
          .lean()
          .exec();
        const missingStateNames = new Map(missingStates.map((s) => [s._id.toString(), s.name as string]));
        for (const u of missing) {
          const stateName = u.state ? missingStateNames.get(u.state.toString()) : undefined;
          if (!stateName) continue;
          rows.push({
            _id: null,
            ulb: u._id,
            ulbName: u.name,
            ulbCode: u.code,
            stateId: u.state,
            stateName,
            pdfUrl: null,
            pdfPageCount: null,
            pdfSizeBytes: null,
            isDuplicate: false,
          });
        }
        rows.sort((a, b) => a.ulbName.localeCompare(b.ulbName));
      }
    }

    // Only a few small ulbFile fields are read (see ULB_FILE_PROJECTION), never the big `data`.
    const existing = await this.afsExcelFileModel
      .find(
        { ulb: { $in: rows.map((r) => r.ulb) }, year: yearId, auditType, docType: query.docType },
        { ...ULB_FILE_PROJECTION, ...AFS_FILE_PROJECTION, 'afsFile.pdfUrl': 1, 'afsFile.fileSizeBytes': 1 },
      )
      .lean()
      .exec();
    const records = new Map<string, V3Record>(existing.map((r) => [r.ulb.toString(), this.toView(r.ulbFile)]));
    // PDFs an admin uploaded (afsFile), shown next to the ULB's own PDF, and where their digitization stands
    const afsPdfs = new Map<string, AfsPdf>();
    const afsRecords = new Map<string, V3Record>();
    for (const r of existing) {
      if (!r.afsFile?.pdfUrl) continue;
      afsPdfs.set(r.ulb.toString(), {
        pdfUrl: r.afsFile.pdfUrl,
        noOfPages: r.afsFile.noOfPages,
        fileSizeBytes: r.afsFile.fileSizeBytes,
      });
      afsRecords.set(r.ulb.toString(), this.toView(r.afsFile));
    }
    await this.followOriginals(rows, records, yearId, auditType);

    return { rows, records, afsPdfs, afsRecords };
  }

  /**
   * A duplicate is never digitized itself, so its status and results follow its original's record (same ULB, year and
   * audit type, in the slot named by `duplicateOfDocType`).
   */
  private async followOriginals(
    rows: UlbRow[],
    records: Map<string, V3Record>,
    yearId: Types.ObjectId,
    auditType: string,
  ) {
    const duplicates = rows.filter((row) => row.isDuplicate && row.duplicateOfDocType);
    if (!duplicates.length) return;

    const originals = await this.afsExcelFileModel
      .find(
        {
          ulb: { $in: duplicates.map((row) => row.ulb) },
          year: yearId,
          auditType,
          docType: { $in: [...new Set(duplicates.map((row) => row.duplicateOfDocType as string))] },
        },
        { ...ULB_FILE_PROJECTION, docType: 1 },
      )
      .lean()
      .exec();
    const originalViews = new Map(originals.map((r) => [`${r.ulb}|${r.docType}`, this.toView(r.ulbFile)]));

    for (const row of duplicates) {
      const original = originalViews.get(`${row.ulb}|${row.duplicateOfDocType}`);
      records.set(row.ulb.toString(), original ?? ({ status: DigitizationV3Statuses.NOT_DIGITIZED } as V3View));
    }
  }

  private computeMetrics(rows: UlbRow[], records: Map<string, V3Record>): DigitizationV3Metrics {
    const metrics: DigitizationV3Metrics = {
      total: rows.length,
      withPdf: 0,
      notDigitized: 0,
      queued: 0,
      processing: 0,
      digitized: 0,
      failed: 0,
      invalid: 0,
      consolidated: 0,
      mismatch: 0,
      duplicate: 0,
    };
    const byStatus: Record<DigitizationV3Statuses, keyof DigitizationV3Metrics> = {
      [DigitizationV3Statuses.NOT_DIGITIZED]: 'notDigitized',
      [DigitizationV3Statuses.QUEUED]: 'queued',
      [DigitizationV3Statuses.PROCESSING]: 'processing',
      [DigitizationV3Statuses.DIGITIZED]: 'digitized',
      [DigitizationV3Statuses.FAILED]: 'failed',
    };

    for (const row of rows) {
      if (row.pdfUrl) metrics.withPdf++;
      const record = records.get(row.ulb.toString());
      const status = this.displayStatus(record);
      if (this.isInvalidFile(record)) metrics.invalid++;
      else metrics[byStatus[status]]++;
      if (record?.isConsolidated) metrics.consolidated++;
      if (record?.scores?.isMismatch) metrics.mismatch++;
      if (row.isDuplicate) metrics.duplicate++;
    }
    return metrics;
  }

  /** A failed file whose error is one of INVALID_FILE_ERROR_TYPES */
  private isInvalidFile(record: V3Record): boolean {
    return INVALID_FILE_ERROR_TYPES.some((t) => this.matchesErrorType(record, t));
  }

  /** Only failed files have an error; the message of a digitized one is just a warning. */
  private matchesErrorType(record: V3Record, errorType: DigitizationV3ErrorTypes): boolean {
    if (record?.status !== DigitizationV3Statuses.FAILED) return false;
    const message = record.error ?? '';
    if (errorType === DigitizationV3ErrorTypes.OTHER) {
      return !!message && !Object.values(ERROR_TYPE_PATTERNS).some((p) => p.test(message));
    }
    return ERROR_TYPE_PATTERNS[errorType].test(message);
  }

  /** "Single type" and "matches" only make sense once a file has been digitized, so they require that. */
  private matchesFilters(record: V3Record, query: AfsDigitizationV3QueryDto, row: Pick<UlbRow, 'isDuplicate' | 'pdfUrl'>): boolean {
    if (query.hasPdf === true && !row.pdfUrl) return false;
    if (query.hasPdf === false && row.pdfUrl) return false;
    // 'unique' = every file that is not a duplicate copy of an earlier slot; 'duplicate' = only the copies
    if (query.duplicate === 'unique' && row.isDuplicate) return false;
    if (query.duplicate === 'duplicate' && !row.isDuplicate) return false;
    const status = this.displayStatus(record);
    // consolidated / mismatch are unknown for legacy files, so those filters only match v3-digitized ones
    const isDigitized = status === DigitizationV3Statuses.DIGITIZED && !record?.isLegacy;

    if (query.digitizationV3Status && status !== query.digitizationV3Status) return false;
    // The Failed card excludes invalid files, so the Failed filter does too (they stay reachable via the error filter)
    if (query.digitizationV3Status === DigitizationV3Statuses.FAILED && !query.errorType?.length && this.isInvalidFile(record)) return false;
    if (query.errorType?.length && !query.errorType.some((t) => this.matchesErrorType(record, t))) return false;
    if (query.isConsolidated === true && !record?.isConsolidated) return false;
    if (query.isConsolidated === false && !(isDigitized && !record?.isConsolidated)) return false;
    if (query.isMismatch === true && !record?.scores?.isMismatch) return false;
    if (query.isMismatch === false && !(isDigitized && !record?.scores?.isMismatch)) return false;

    if (query.digitizedFrom || query.digitizedTo) {
      // Files with no digitized date (not finished, or no timestamp) never match a date range
      if (!record?.digitizedAt) return false;
      const at = new Date(record.digitizedAt).getTime();
      if (query.digitizedFrom && at < new Date(query.digitizedFrom).getTime()) return false;
      if (query.digitizedTo && at > new Date(query.digitizedTo).getTime()) return false;
    }
    return true;
  }

  /**
   * Maps a stored `ulbFile` to what the page shows. A file the old flow digitized has no `detectedDocTypes`,
   * so its contents are unknown and it counts as not digitized for v3 (it can be queued).
   */
  private toView(item?: {
    digitizationStatus?: string;
    digitizationMsg?: string;
    queue?: { status?: string; processedOn?: Date; finishedOn?: Date };
    totalProcessingTimeMs?: number;
    scores?: {
      isMismatch?: boolean;
      ocrConfidenceScore?: number;
      accuracyScore?: number;
      arithmeticAssessment?: string;
      overallAssessment?: string;
    };
    detectedDocTypes?: string[];
    segments?: V3View['segments'];
    isConsolidated?: boolean;
    isMismatch?: boolean;
    noOfPages?: number;
    excelUrl?: string;
    requestId?: string;
    version?: string;
    createdAt?: Date;
  }): V3Record {
    if (!item) return undefined;

    let status = DigitizationV3Statuses.NOT_DIGITIZED;
    // Legacy = digitized before the cutoff. `createdAt` is set once, so a v3 re-run of an old record keeps its old date:
    // `detectedDocTypes` (written only by v3) rules those out.
    // A failed old-flow file has no `detectedDocTypes` either, but v3 stamps `version` on every job it submits, so
    // a failed file without one (and created before the cutoff) is the old flow's: its request id is not a FastAPI job.
    const isLegacy =
      !!item.createdAt &&
      new Date(item.createdAt) < LEGACY_CUTOFF &&
      ((item.digitizationStatus === DigitizationStatuses.DIGITIZED && !Array.isArray(item.detectedDocTypes)) ||
        (item.digitizationStatus === DigitizationStatuses.FAILED && !item.version));
    if (item.digitizationStatus === DigitizationStatuses.QUEUED) {
      status =
        item.queue?.status === QueueStatus.PROCESSING
          ? DigitizationV3Statuses.PROCESSING
          : DigitizationV3Statuses.QUEUED;
    } else if (item.digitizationStatus === DigitizationStatuses.DIGITIZED && Array.isArray(item.detectedDocTypes)) {
      status = DigitizationV3Statuses.DIGITIZED;
    } else if (item.digitizationStatus === DigitizationStatuses.FAILED) {
      status = DigitizationV3Statuses.FAILED;
    }

    const finishedOn = item.queue?.finishedOn;
    const processedOn = item.queue?.processedOn;
    const finished = status === DigitizationV3Statuses.DIGITIZED || status === DigitizationV3Statuses.FAILED;
    let elapsedMs: number | undefined;
    if (finished) {
      if (typeof item.totalProcessingTimeMs === 'number') elapsedMs = item.totalProcessingTimeMs;
      else if (finishedOn && processedOn) {
        const diff = new Date(finishedOn).getTime() - new Date(processedOn).getTime();
        if (diff >= 0) elapsedMs = diff;
      }
    }

    return {
      status,
      digitizedAt: finished && finishedOn ? finishedOn : undefined,
      elapsedMs,
      // `isMismatch` used to sit on the file itself: fall back to it for files digitized before it moved into `scores`
      scores: { ...item.scores, isMismatch: !!(item.scores?.isMismatch ?? item.isMismatch) },
      detectedDocTypes: item.detectedDocTypes ?? [],
      segments: item.segments ?? [],
      isConsolidated: !!item.isConsolidated,
      noOfPages: item.noOfPages,
      excelUrl: item.excelUrl || undefined,
      jobId: item.requestId || undefined,
      error: item.digitizationMsg,
      isLegacy: isLegacy || undefined,
    };
  }

  /**
   * Status shown on the page: like the raw v3 status, except files the old flow digitized count as digitized.
   * Queueing and the overall counters keep using the raw status (`record.status`), so legacy files stay re-queueable
   * and the counters are not skewed.
   */
  private displayStatus(record: V3Record): DigitizationV3Statuses {
    // A failed old-flow file is also `isLegacy` (for its log), but it keeps showing as failed
    if (record?.isLegacy && record.status !== DigitizationV3Statuses.FAILED) return DigitizationV3Statuses.DIGITIZED;
    return record?.status ?? DigitizationV3Statuses.NOT_DIGITIZED;
  }

  /** `linkValidityMs` overrides how long the signed links last (the default suits the page, not a downloaded file) */
  private shapeRow(
    row: UlbRow,
    docType: string,
    record: V3Record,
    afsPdf?: AfsPdf,
    afsRecord?: V3Record,
    linkValidityMs?: number,
  ) {
    const sign = (url: string) => this.fileTokenService.signFileUrl(url, 'attachment', linkValidityMs);
    const excelUrl = this.displayStatus(record) === DigitizationV3Statuses.DIGITIZED ? record?.excelUrl : undefined;
    const afsExcelUrl =
      this.displayStatus(afsRecord) === DigitizationV3Statuses.DIGITIZED ? afsRecord?.excelUrl : undefined;
    return {
      _id: row._id,
      ulb: row.ulb,
      ulbName: row.ulbName,
      ulbCode: row.ulbCode,
      stateId: row.stateId,
      stateName: row.stateName,
      docType,
      docTypeLabel: DOC_TYPES[docType as keyof typeof DOC_TYPES],
      pdfUrl: row.pdfUrl,
      pdfPageCount: row.pdfPageCount,
      pdfSizeBytes: row.pdfSizeBytes,
      isDuplicate: row.isDuplicate,
      duplicateOfDocType: row.duplicateOfDocType ?? null,
      pdfUrlSigned: row.pdfUrl ? sign(row.pdfUrl) : null,
      afsPdfUrl: afsPdf?.pdfUrl ?? null,
      afsPdfUrlSigned: afsPdf ? sign(afsPdf.pdfUrl) : null,
      afsPdfPageCount: afsPdf?.noOfPages || null,
      afsPdfSizeBytes: afsPdf?.fileSizeBytes ?? null,
      // Digitization of the uploaded AFS PDF (same shape as `digitization`); absent until a PDF is uploaded
      afsDigitization: afsPdf
        ? afsRecord
          ? { ...afsRecord, status: this.displayStatus(afsRecord) }
          : { status: DigitizationV3Statuses.NOT_DIGITIZED }
        : null,
      afsExcelUrlSigned: afsExcelUrl ? sign(afsExcelUrl) : null,
      // Same as the PDF: a signed link served by this API. Only for files v3 has digitized.
      excelUrl: excelUrl ?? null,
      excelUrlSigned: excelUrl ? sign(excelUrl) : null,
      digitization: record
        ? { ...record, status: this.displayStatus(record) }
        : { status: DigitizationV3Statuses.NOT_DIGITIZED },
    };
  }
}
