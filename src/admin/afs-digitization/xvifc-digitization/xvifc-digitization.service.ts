import { randomBytes } from 'crypto';
import { InjectQueue } from '@nestjs/bullmq';
import { Injectable, Logger } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Queue } from 'bullmq';
import { Model, PipelineStage, Types } from 'mongoose';
import { XVIFC_AFS_DIGITIZATION_QUEUE } from 'src/core/constants/queues';
import { FileTokenService } from 'src/core/file-token/file-token.service';
import { QueueStatus } from 'src/schemas/queue.schema';
import { State, StateDocument } from 'src/schemas/state.schema';
import { Ulb, UlbDocument } from 'src/schemas/ulb.schema';
import { Year, YearDocument } from 'src/schemas/year.schema';
import {
  AnnualAccountFormStatus,
  XviFcAnnualAccount,
  XviFcAnnualAccountDocument,
} from 'src/schemas/xvi-fc/annual-account.schema';
import {
  XviFcAnnualAccountDigitized,
  XviFcAnnualAccountDigitizedDocument,
} from 'src/schemas/xvi-fc/annual-account-digitized.schema';
import {
  XviFcDigitizationEnqueueByFilterDto,
  XviFcDigitizationEnqueueDto,
  XviFcDigitizationFilterDto,
  XviFcDigitizationListDto,
} from '../dto/xvifc-digitization.dto';
import {
  XVIFC_DIGITIZABLE_DOC_IDS,
  XVIFC_DOC_LABELS,
  XVIFC_MAX_ENQUEUE_BATCH,
  XVIFC_SECTION_LABELS,
  XviFcDigitizationJobData,
  XviFcDigitizationResult,
} from './xvifc-digitization.constants';

const DIGITIZED_COLLECTION = 'xvifc_annualaccounts_digitized';
const DEFAULT_PAGE_SIZE = 25;
const EMPTY_METRICS = {
  total: 0,
  notDigitized: 0,
  queued: 0,
  processing: 0,
  digitized: 0,
  failed: 0,
  pass: 0,
  partial: 0,
  fail: 0,
  unverified: 0,
};

type Metrics = typeof EMPTY_METRICS;

/** A digitizable document of `xvifc_annualaccounts`, with its digitization state, as the pipeline below yields it */
interface SourceRow {
  _id: Types.ObjectId;
  ulb: Types.ObjectId;
  state?: Types.ObjectId;
  design_year: Types.ObjectId;
  sectionType: 'audited' | 'unaudited';
  /** Financial year of the section's accounts, as saved at upload */
  year?: string | null;
  documents: {
    docId: string;
    currentUpload?: { uploadId?: string; file?: { path?: string; pageCount?: number | null; sizeKb?: number | null } };
  };
  pdf: string;
  status: string;
  resultValue?: string | null;
  rec?: {
    digitizationMsg?: string;
    requestId?: string;
    noOfPages?: number;
    totalProcessingTimeMs?: number;
    excelUrl?: string;
    digitizedAt?: Date;
    queue?: { processedOn?: Date; finishedOn?: Date };
  };
  ulbName?: string;
}

/**
 * 16th FC AFS digitization: reads the uploaded documents of `xvifc_annualaccounts` (never writes to it), queues them
 * for FastAPI, and keeps each result in `xvifc_annualaccounts_digitized`.
 */
@Injectable()
export class XviFcDigitizationService {
  private readonly logger = new Logger(XviFcDigitizationService.name);

  constructor(
    @InjectQueue(XVIFC_AFS_DIGITIZATION_QUEUE)
    private readonly queue: Queue<XviFcDigitizationJobData>,
    @InjectModel(XviFcAnnualAccount.name)
    private readonly accountModel: Model<XviFcAnnualAccountDocument>,
    @InjectModel(XviFcAnnualAccountDigitized.name)
    private readonly digitizedModel: Model<XviFcAnnualAccountDigitizedDocument>,
    @InjectModel(Ulb.name) private readonly ulbModel: Model<UlbDocument>,
    @InjectModel(State.name) private readonly stateModel: Model<StateDocument>,
    @InjectModel(Year.name) private readonly yearModel: Model<YearDocument>,
    private readonly fileTokenService: FileTokenService,
  ) {}

  // ---------------------------------------------------------------------------
  // Filter options
  // ---------------------------------------------------------------------------

  /** Years, states, doc types and sections for the page's filters. Only years / states that have annual accounts. */
  async getFilters() {
    const [yearIds, stateIds] = await Promise.all([
      this.accountModel.distinct('design_year'),
      this.accountModel.distinct('state'),
    ]);
    const [years, states] = await Promise.all([
      this.yearModel
        .find({ _id: { $in: yearIds } }, { year: 1 })
        .sort({ year: -1 })
        .lean()
        .exec(),
      this.stateModel
        .find({ _id: { $in: stateIds } }, { name: 1 })
        .sort({ name: 1 })
        .lean()
        .exec(),
    ]);

    return {
      years: years.map((y) => ({ _id: y._id.toString(), year: y.year })),
      states: states.map((s) => ({ _id: s._id.toString(), name: s.name })),
      docTypes: XVIFC_DIGITIZABLE_DOC_IDS.map((key) => ({ key, label: XVIFC_DOC_LABELS[key] })),
      sectionTypes: XVIFC_SECTION_LABELS,
      formStatuses: Object.values(AnnualAccountFormStatus).map((key) => ({
        key,
        label: key
          .toLowerCase()
          .split('_')
          .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
          .join(' '),
      })),
    };
  }

  /** ULBs that have annual accounts, optionally narrowed to some states, for the ULB filter. */
  async getUlbs(stateIds?: string[]) {
    const ulbIds = await this.accountModel.distinct(
      'ulb',
      stateIds?.length ? { state: { $in: stateIds.map((id) => new Types.ObjectId(id)) } } : {},
    );
    const ulbs = await this.ulbModel
      .find({ _id: { $in: ulbIds } }, { name: 1, code: 1 })
      .sort({ name: 1 })
      .lean()
      .exec();
    return ulbs.map((u) => ({ _id: u._id.toString(), name: u.name, code: u.code }));
  }

  // ---------------------------------------------------------------------------
  // List and metrics
  // ---------------------------------------------------------------------------

  /** One page of documents plus the card counts for the whole selection (status / result filters ignored). */
  async list(query: XviFcDigitizationListDto) {
    const page = query.page ?? 1;
    const limit = query.limit ?? DEFAULT_PAGE_SIZE;

    const filtered = !!(query.status || query.result);
    const skip = (page - 1) * limit;

    const [rowsAndCount, metrics] = await Promise.all([
      filtered
        ? // The status / result live on the digitization record, so every document has to be joined before filtering
          this.accountModel
            .aggregate<{ rows: SourceRow[]; count: { n: number }[] }>(
              [
                ...this.baseStages(query),
                ...this.statusFilterStages(query),
                { $sort: { 'rec.digitizedAt': -1, state: 1, ulb: 1, 'documents.docId': 1 } },
                {
                  $facet: {
                    rows: [{ $skip: skip }, { $limit: limit }, ...this.lookupStages()],
                    count: [{ $count: 'n' }],
                  },
                },
              ],
              { allowDiskUse: true },
            )
            .exec()
            .then((r) => ({ rows: r[0]?.rows ?? [], total: r[0]?.count?.[0]?.n ?? 0 }))
        : // No status filter: take the page first and join only its documents
          Promise.all([
            this.accountModel
              .aggregate<SourceRow>(
                [
                  ...this.sourceStages(query),
                  { $skip: skip },
                  { $limit: limit },
                  ...this.stateStages(),
                  ...this.lookupStages(),
                ],
                { allowDiskUse: true },
              )
              .exec(),
            this.countSource(query),
          ]).then(([rows, total]) => ({ rows, total })),
      this.computeMetrics(query),
    ]);

    return {
      success: true,
      data: rowsAndCount.rows.map((row) => this.shapeRow(row)),
      totalCount: rowsAndCount.total,
      metrics,
    };
  }

  /** Overall counts across every year, section and doc type, whatever the page's filters say. */
  async getMetrics() {
    const metrics = await this.computeMetrics({});
    return { success: true, data: { ...metrics, updatedAt: new Date().toISOString() } };
  }

  /**
   * Counts for a selection (status / result filters ignored): the total from the source documents, the rest from
   * the (small) digitization collection, so nothing is joined per document. `notDigitized` is what is left.
   * A record whose PDF was replaced since still counts under its old status here; the table shows it as not digitized.
   */
  private async computeMetrics(filter: XviFcDigitizationFilterDto): Promise<Metrics> {
    const match: Record<string, unknown> = { docId: { $in: this.docIds(filter) } };
    const account = this.accountMatch(filter);
    if (account.design_year) match.design_year = account.design_year;
    if (account.sectionType) match.sectionType = account.sectionType;
    if (account.state) match.state = account.state;
    if (account.ulb) match.ulb = account.ulb;
    // The form status lives on the annual account, not on the digitization record: restrict to the matching accounts
    if (filter.formStatus) {
      match.annualAccountId = { $in: await this.accountModel.distinct('_id', account) };
    }

    const [total, groups] = await Promise.all([
      this.countSource(filter),
      this.digitizedModel
        .aggregate<{ _id: { status: string; result?: string }; n: number }>([
          { $match: match },
          {
            $group: {
              _id: {
                status: {
                  $cond: [
                    { $eq: ['$digitizationStatus', 'queued'] },
                    { $cond: [{ $eq: ['$queue.status', 'processing'] }, 'processing', 'queued'] },
                    '$digitizationStatus',
                  ],
                },
                result: { $cond: [{ $eq: ['$digitizationStatus', 'digitized'] }, '$scores.overallAssessment', null] },
              },
              n: { $sum: 1 },
            },
          },
        ])
        .exec(),
    ]);

    const metrics: Metrics = { ...EMPTY_METRICS, total };
    const resultKey: Record<string, keyof Metrics> = {
      PASS: 'pass',
      PARTIAL: 'partial',
      FAIL: 'fail',
      UNVERIFIED: 'unverified',
    };
    for (const { _id, n } of groups) {
      if (
        _id.status === 'queued' ||
        _id.status === 'processing' ||
        _id.status === 'digitized' ||
        _id.status === 'failed'
      ) {
        metrics[_id.status] += n;
      }
      if (_id.result && resultKey[_id.result]) metrics[resultKey[_id.result]] += n;
    }
    metrics.notDigitized = Math.max(
      0,
      total - metrics.queued - metrics.processing - metrics.digitized - metrics.failed,
    );
    return metrics;
  }

  // ---------------------------------------------------------------------------
  // Enqueue
  // ---------------------------------------------------------------------------

  /** Queues the given rows (the page's selection). Same skip rules as `enqueueByFilter`. */
  async enqueue(dto: XviFcDigitizationEnqueueDto) {
    const items = dto.items.map((i) => ({
      ulb: new Types.ObjectId(i.ulb),
      design_year: new Types.ObjectId(i.yearId),
      sectionType: i.sectionType,
      docId: i.docType,
    }));
    const rows = await this.selectForEnqueue({}, items);
    return this.queueRows(rows, dto);
  }

  /** Filters once and queues every match; files already queued or digitized are skipped (digitized ones unless `redigitize`). */
  async enqueueByFilter(dto: XviFcDigitizationEnqueueByFilterDto) {
    const rows = await this.selectForEnqueue(dto);
    return this.queueRows(rows, dto);
  }

  private async selectForEnqueue(
    filter: XviFcDigitizationFilterDto,
    items?: { ulb: Types.ObjectId; design_year: Types.ObjectId; sectionType: string; docId: string }[],
  ): Promise<SourceRow[]> {
    const stages: PipelineStage[] = [
      ...this.baseStages(filter, items),
      ...this.statusFilterStages(filter),
      { $limit: XVIFC_MAX_ENQUEUE_BATCH },
      {
        $lookup: {
          from: 'ulbs',
          let: { id: '$ulb' },
          pipeline: [{ $match: { $expr: { $eq: ['$_id', '$$id'] } } }, { $project: { name: 1 } }],
          as: 'ulbDoc',
        },
      },
      { $addFields: { ulbName: { $arrayElemAt: ['$ulbDoc.name', 0] } } },
      { $project: { ulbDoc: 0 } },
    ];
    const rows = await this.accountModel.aggregate<SourceRow>(stages, { allowDiskUse: true }).exec();
    if (rows.length === XVIFC_MAX_ENQUEUE_BATCH) {
      this.logger.warn(`16th FC digitization enqueue hit the ${XVIFC_MAX_ENQUEUE_BATCH} row cap; narrow the filter`);
    }
    return rows;
  }

  private async queueRows(
    rows: SourceRow[],
    options: {
      redigitize?: boolean;
      ocrEngine?: XviFcDigitizationJobData['ocrEngine'];
      enableValidation?: boolean;
      enableArithmeticValidation?: boolean;
    },
  ) {
    // One value per call, e.g. 20261216-153012-a1b2: groups this run's jobs in FastAPI
    const stamp = new Date().toISOString().replace(/\D/g, '').slice(0, 14);
    const batchId = `${stamp.slice(0, 8)}-${stamp.slice(8)}-${randomBytes(2).toString('hex')}`;

    const summary = {
      batchId,
      matched: rows.length,
      queued: 0,
      skippedNoPdf: 0,
      skippedAlreadyQueued: 0,
      skippedAlreadyDigitized: 0,
      failedToQueue: 0,
    };

    for (const row of rows) {
      if (!row.pdf) {
        summary.skippedNoPdf++;
        continue;
      }
      if (row.status === 'queued' || row.status === 'processing') {
        summary.skippedAlreadyQueued++;
        continue;
      }
      if (row.status === 'digitized' && !options.redigitize) {
        summary.skippedAlreadyDigitized++;
        continue;
      }

      const data: XviFcDigitizationJobData = {
        annualAccountId: row._id.toString(),
        ulb: row.ulb.toString(),
        state: row.state?.toString(),
        ...(row.year && { financialYear: row.year }),
        sectionType: row.sectionType,
        docId: row.documents.docId,
        uploadId: row.documents.currentUpload?.uploadId,
        pdfUrl: row.pdf,
        ulbName: row.ulbName,
        batchId,
        ...(options.ocrEngine && { ocrEngine: options.ocrEngine }),
        ...(options.enableValidation !== undefined && { enableValidation: options.enableValidation }),
        ...(options.enableArithmeticValidation !== undefined && {
          enableArithmeticValidation: options.enableArithmeticValidation,
        }),
      };

      if (!(await this.claim(data, row.design_year, options.redigitize))) {
        // Another request queued it between our read and this write
        summary.skippedAlreadyQueued++;
        continue;
      }

      try {
        await this.addJob(data);
        summary.queued++;
      } catch (error) {
        summary.failedToQueue++;
        this.logger.error(
          `Failed to add the 16th FC digitization job for ulb ${data.ulb} ${data.docId}`,
          error instanceof Error ? error.stack : String(error),
        );
        await this.markFailed(data, 'Could not add the job to the queue');
      }
    }

    this.logger.log(`16th FC digitization enqueue: ${JSON.stringify(summary)}`);
    return { success: true, ...summary };
  }

  private async addJob(data: XviFcDigitizationJobData): Promise<void> {
    const year = data.financialYear ?? data.annualAccountId;
    const jobId = `digitize-16fc-${data.ulb}-${year}-${data.sectionType}-${data.docId}`;
    // A finished job kept in Redis would make `add` a silent no-op for this id and leave the file stuck as queued
    const finished = await this.queue.getJob(jobId);
    if (finished && ['completed', 'failed'].includes(await finished.getState())) await finished.remove();

    await this.queue.add(`digitize-16fc-${data.ulb}-${data.docId}`, data, {
      jobId,
      attempts: 2,
      backoff: { type: 'exponential', delay: 30_000 },
      // Kept for a while so they can be inspected; age is in seconds
      removeOnComplete: { age: 2 * 24 * 60 * 60 },
      removeOnFail: { age: 20 * 24 * 60 * 60 },
    });
  }

  // ---------------------------------------------------------------------------
  // Writes used by the queue service (only ever to xvifc_annualaccounts_digitized)
  // ---------------------------------------------------------------------------

  /** The record `claim` created or refreshed. `ulb` leads so the unique index is used. */
  private recordKey(data: XviFcDigitizationJobData) {
    return {
      ulb: new Types.ObjectId(data.ulb),
      sectionType: data.sectionType,
      docId: data.docId,
      annualAccountId: new Types.ObjectId(data.annualAccountId),
    };
  }

  /**
   * Atomically moves the document to `queued`. Returns false if it is already queued, or already digitized for this
   * very PDF (unless `redigitize`). Upserts, so a document never digitized before gets its record here.
   */
  private async claim(
    data: XviFcDigitizationJobData,
    designYear: Types.ObjectId,
    redigitize = false,
  ): Promise<boolean> {
    const key = {
      ulb: new Types.ObjectId(data.ulb),
      design_year: designYear,
      sectionType: data.sectionType,
      docId: data.docId,
    };
    try {
      await this.digitizedModel
        .updateOne(
          {
            ...key,
            $nor: [
              { digitizationStatus: 'queued' },
              ...(redigitize ? [] : [{ digitizationStatus: 'digitized', pdfUrl: data.pdfUrl }]),
            ],
          },
          {
            $setOnInsert: {
              ...(data.state && { state: new Types.ObjectId(data.state) }),
            },
            $set: {
              digitizationStatus: 'queued',
              // Kept current: the later writes of this job find the record by it
              annualAccountId: new Types.ObjectId(data.annualAccountId),
              pdfUrl: data.pdfUrl,
              ...(data.uploadId && { uploadId: data.uploadId }),
              ...(data.batchId && { batchId: data.batchId }),
              ...(data.ocrEngine && { ocrEngine: data.ocrEngine }),
              queue: { status: QueueStatus.QUEUED, progress: 0, createdAt: new Date(), attemptsMade: 0 },
            },
            // A re-run starts clean
            $unset: {
              digitizationMsg: '',
              scores: '',
              digitizedAt: '',
              excelUrl: '',
              noOfPages: '',
              totalProcessingTimeMs: '',
              requestId: '',
              version: '',
              ...(!data.ocrEngine && { ocrEngine: '' }),
            },
          },
          { upsert: true },
        )
        .exec();
      return true;
    } catch (error: any) {
      // Unique index {ulb, design_year, sectionType, docId}: the record exists but does not match the filter above
      if (error?.code === 11000) return false;
      throw error;
    }
  }

  async markProcessing(data: XviFcDigitizationJobData, bullJobId?: string) {
    await this.digitizedModel
      .updateOne(this.recordKey(data), {
        $set: {
          digitizationStatus: 'queued',
          'queue.status': QueueStatus.PROCESSING,
          'queue.processedOn': new Date(),
          ...(bullJobId && { 'queue.jobId': bullJobId }),
        },
        $unset: { digitizationMsg: '' },
      })
      .exec();
  }

  /** Saves the FastAPI job id as soon as FastAPI accepts the job, so a running or failed job can still be traced. */
  async markSubmitted(data: XviFcDigitizationJobData, afsDigitizationJobId: string, version?: string) {
    await this.digitizedModel
      .updateOne(this.recordKey(data), {
        $set: { requestId: afsDigitizationJobId, ...(version && { version }) },
      })
      .exec();
  }

  async markDigitized(data: XviFcDigitizationJobData, result: XviFcDigitizationResult) {
    const now = new Date();
    await this.digitizedModel
      .updateOne(this.recordKey(data), {
        $set: {
          digitizationStatus: 'digitized',
          requestId: result.jobId,
          digitizedAt: now,
          'queue.status': QueueStatus.COMPLETED,
          'queue.progress': 100,
          'queue.finishedOn': now,
          ...(result.excelKey && { excelUrl: result.excelKey }),
          ...(result.noOfPages != null && { noOfPages: result.noOfPages }),
          ...(result.processingMs != null && { totalProcessingTimeMs: result.processingMs }),
          ...(result.ocrConfidenceScore != null && { 'scores.ocrConfidenceScore': result.ocrConfidenceScore }),
          ...(result.accuracyScore != null && { 'scores.accuracyScore': result.accuracyScore }),
          ...(result.arithmeticAssessment && { 'scores.arithmeticAssessment': result.arithmeticAssessment }),
          ...(result.overallAssessment && { 'scores.overallAssessment': result.overallAssessment }),
          // Non-fatal problem (e.g. Excel not linked): shown on the row, status stays digitized
          ...(result.warning && { digitizationMsg: result.warning }),
        },
        ...(!result.warning && { $unset: { digitizationMsg: '' } }),
      })
      .exec();
  }

  async markFailed(data: XviFcDigitizationJobData, error: string) {
    const message = error.slice(0, 1000);
    const now = new Date();
    await this.digitizedModel
      .updateOne(this.recordKey(data), {
        $set: {
          digitizationStatus: 'failed',
          digitizationMsg: message,
          digitizedAt: now,
          pdfUrl: data.pdfUrl,
          'queue.status': QueueStatus.FAILED,
          'queue.failedReason': message,
          'queue.finishedOn': now,
        },
      })
      .exec();
  }

  /** Puts the file back to `queued` between BullMQ retries so it is not shown as failed. */
  async markRetrying(data: XviFcDigitizationJobData, error: string) {
    await this.digitizedModel
      .updateOne(this.recordKey(data), {
        $set: {
          digitizationStatus: 'queued',
          digitizationMsg: error.slice(0, 1000),
          'queue.status': QueueStatus.QUEUED,
        },
      })
      .exec();
  }

  // ---------------------------------------------------------------------------
  // Pipeline pieces
  // ---------------------------------------------------------------------------

  /** Filter on the account-level fields (the fields every document of an account shares) */
  private accountMatch(filter: XviFcDigitizationFilterDto): Record<string, unknown> {
    const account: Record<string, unknown> = {};
    if (filter.yearId) account.design_year = new Types.ObjectId(filter.yearId);
    if (filter.sectionType) account.sectionType = filter.sectionType;
    if (filter.formStatus) account.form_status = filter.formStatus;
    if (filter.stateId?.length) account.state = { $in: filter.stateId.map((id) => new Types.ObjectId(id)) };
    if (filter.ulbId?.length) account.ulb = { $in: filter.ulbId.map((id) => new Types.ObjectId(id)) };
    return account;
  }

  private docIds(filter: XviFcDigitizationFilterDto): string[] {
    return filter.docType ? [filter.docType] : [...XVIFC_DIGITIZABLE_DOC_IDS];
  }

  /**
   * Counts the uploaded, digitizable documents of the selection without unwinding them (about 3x faster than
   * counting the unwound documents on the full collection).
   */
  private async countSource(filter: XviFcDigitizationFilterDto): Promise<number> {
    const path = '$$d.currentUpload.file.path';
    const [row] = await this.accountModel
      .aggregate<{ n: number }>([
        { $match: this.accountMatch(filter) },
        {
          $group: {
            _id: null,
            n: {
              $sum: {
                $size: {
                  $filter: {
                    input: '$documents',
                    as: 'd',
                    cond: {
                      $and: [
                        { $in: ['$$d.docId', this.docIds(filter)] },
                        { $eq: ['$$d.uploadStatus', 'UPLOADED'] },
                        { $eq: [{ $type: path }, 'string'] },
                        { $ne: [path, ''] },
                      ],
                    },
                  },
                },
              },
            },
          },
        },
      ])
      .exec();
    return row?.n ?? 0;
  }

  /**
   * Every uploaded, digitizable document of `xvifc_annualaccounts` matching the filter (status / result excluded).
   * Cheap on its own; `stateStages` adds the digitization state, which costs one lookup per document.
   */
  private sourceStages(
    filter: XviFcDigitizationFilterDto,
    items?: { ulb: Types.ObjectId; design_year: Types.ObjectId; sectionType: string; docId: string }[],
  ): PipelineStage[] {
    const account = this.accountMatch(filter);
    if (items) {
      account.$or = items.map(({ ulb, design_year, sectionType }) => ({ ulb, design_year, sectionType }));
    }

    const document: Record<string, unknown> = {
      'documents.docId': { $in: this.docIds(filter) },
      'documents.uploadStatus': 'UPLOADED',
      'documents.currentUpload.file.path': { $type: 'string', $ne: '' },
    };
    if (items) {
      document.$or = items.map(({ ulb, design_year, sectionType, docId }) => ({
        ulb,
        design_year,
        sectionType,
        'documents.docId': docId,
      }));
    }

    return [{ $match: account }, { $unwind: '$documents' }, { $match: document }];
  }

  /** Every digitizable document of the selection plus its digitization record and derived status (see sourceStages) */
  private baseStages(
    filter: XviFcDigitizationFilterDto,
    items?: { ulb: Types.ObjectId; design_year: Types.ObjectId; sectionType: string; docId: string }[],
  ): PipelineStage[] {
    return [...this.sourceStages(filter, items), ...this.stateStages()];
  }

  /** Joins each document to its record in xvifc_annualaccounts_digitized and derives `status` / `resultValue` */
  private stateStages(): PipelineStage[] {
    return [
      {
        $lookup: {
          from: DIGITIZED_COLLECTION,
          let: { u: '$ulb', y: '$design_year', s: '$sectionType', d: '$documents.docId' },
          pipeline: [
            {
              $match: {
                $expr: {
                  $and: [
                    { $eq: ['$ulb', '$$u'] },
                    { $eq: ['$design_year', '$$y'] },
                    { $eq: ['$sectionType', '$$s'] },
                    { $eq: ['$docId', '$$d'] },
                  ],
                },
              },
            },
            { $limit: 1 },
            {
              $project: {
                digitizationStatus: 1,
                digitizationMsg: 1,
                pdfUrl: 1,
                requestId: 1,
                noOfPages: 1,
                totalProcessingTimeMs: 1,
                excelUrl: 1,
                digitizedAt: 1,
                'scores.overallAssessment': 1,
                'queue.status': 1,
                'queue.processedOn': 1,
                'queue.finishedOn': 1,
              },
            },
          ],
          as: 'rec',
        },
      },
      {
        $addFields: {
          rec: { $arrayElemAt: ['$rec', 0] },
          pdf: '$documents.currentUpload.file.path',
        },
      },
      {
        $addFields: {
          status: {
            $switch: {
              branches: [
                { case: { $eq: [{ $type: '$rec' }, 'missing'] }, then: 'not-digitized' },
                {
                  case: { $eq: ['$rec.digitizationStatus', 'queued'] },
                  then: { $cond: [{ $eq: ['$rec.queue.status', 'processing'] }, 'processing', 'queued'] },
                },
                {
                  case: { $and: [{ $eq: ['$rec.pdfUrl', '$pdf'] }, { $eq: ['$rec.digitizationStatus', 'digitized'] }] },
                  then: 'digitized',
                },
                {
                  case: { $and: [{ $eq: ['$rec.pdfUrl', '$pdf'] }, { $eq: ['$rec.digitizationStatus', 'failed'] }] },
                  then: 'failed',
                },
              ],
              default: 'not-digitized',
            },
          },
        },
      },
      {
        $addFields: {
          resultValue: { $cond: [{ $eq: ['$status', 'digitized'] }, '$rec.scores.overallAssessment', null] },
        },
      },
    ];
  }

  private statusFilterStages(filter: XviFcDigitizationFilterDto): PipelineStage[] {
    const match: Record<string, unknown> = {};
    if (filter.status) match.status = filter.status;
    if (filter.result) match.resultValue = filter.result;
    return Object.keys(match).length ? [{ $match: match }] : [];
  }

  /** ULB and state names for the rows of one page */
  private lookupStages(): PipelineStage.FacetPipelineStage[] {
    const one = (
      from: string,
      localField: string,
      as: string,
      project: Record<string, 1>,
    ): PipelineStage.FacetPipelineStage => ({
      $lookup: {
        from,
        let: { id: `$${localField}` },
        pipeline: [{ $match: { $expr: { $eq: ['$_id', '$$id'] } } }, { $project: project }],
        as,
      },
    });
    return [
      one('ulbs', 'ulb', 'ulbDoc', { name: 1, code: 1 }),
      one('states', 'state', 'stateDoc', { name: 1, code: 1 }),
    ];
  }

  private shapeRow(row: SourceRow & { ulbDoc?: any[]; stateDoc?: any[] }) {
    const sign = (url: string) => this.fileTokenService.signFileUrl(url, 'attachment');
    const rec = row.rec;
    const status = row.status;
    const finished = status === 'digitized' || status === 'failed';

    let elapsedMs: number | undefined;
    if (finished) {
      if (typeof rec?.totalProcessingTimeMs === 'number') elapsedMs = rec.totalProcessingTimeMs;
      else if (rec?.queue?.finishedOn && rec.queue.processedOn) {
        const diff = new Date(rec.queue.finishedOn).getTime() - new Date(rec.queue.processedOn).getTime();
        if (diff >= 0) elapsedMs = diff;
      }
    }

    const excelKey = status === 'digitized' ? rec?.excelUrl : undefined;
    const docId = row.documents.docId;
    const ulb = row.ulbDoc?.[0];
    const yearId = row.design_year.toString();
    return {
      key: `${row.ulb}_${yearId}_${row.sectionType}_${docId}`,
      ulb: row.ulb.toString(),
      ulbName: ulb?.name,
      ulbCode: ulb?.code,
      stateId: row.state?.toString(),
      stateName: row.stateDoc?.[0]?.name,
      stateCode: row.stateDoc?.[0]?.code,
      yearId,
      // Financial year of the accounts (e.g. audited 2024-25 for design year 2026-27), not the design year
      yearLabel: row.year ?? '-',
      sectionType: row.sectionType,
      docType: docId,
      docTypeLabel: XVIFC_DOC_LABELS[docId] ?? docId,
      pdfUrl: row.pdf || null,
      pdfUrlSigned: row.pdf ? sign(row.pdf) : null,
      pdfPageCount: row.documents.currentUpload?.file?.pageCount ?? null,
      pdfSizeKb: row.documents.currentUpload?.file?.sizeKb ?? null,
      excelUrlSigned: excelKey ? sign(excelKey) : null,
      digitization: {
        status,
        result: row.resultValue ?? undefined,
        digitizedAt: finished ? rec?.digitizedAt : undefined,
        elapsedMs,
        noOfPages: rec?.noOfPages,
        jobId: rec?.requestId,
        error: status === 'digitized' || status === 'failed' || status === 'queued' ? rec?.digitizationMsg : undefined,
      },
    };
  }
}
