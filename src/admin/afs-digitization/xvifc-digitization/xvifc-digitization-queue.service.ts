import { HttpService } from '@nestjs/axios';
import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { AxiosError } from 'axios';
import { Job, UnrecoverableError } from 'bullmq';
import FormData from 'form-data';
import { randomUUID } from 'crypto';
import { firstValueFrom } from 'rxjs';
import { setTimeout as sleep } from 'timers/promises';
import { YearIdToLabel } from 'src/core/constants/years';
import { S3Service } from 'src/core/s3/s3.service';
import {
  XVIFC_DOC_ID_TO_FASTAPI_TYPE,
  XVIFC_FASTAPI_SOURCE,
  XviFcDigitizationJobData,
  XviFcDigitizationResult,
} from './xvifc-digitization.constants';
import { XviFcDigitizationService } from './xvifc-digitization.service';

interface FastApiJobCreated {
  job_id: string;
  version?: string | null;
  status: string;
}

interface FastApiJobStatus {
  job_id: string;
  status: 'queued' | 'processing' | 'completed' | 'failed';
  error_message?: string | null;
}

interface FastApiJobResult {
  status: string;
  error_message?: string | null;
  result?: {
    ocr_extraction?: { page_count?: number | null } | null;
    document_classification?: { page_count?: number | null } | null;
    excel_s3_key?: string | null;
    excel_s3_bucket?: string | null;
    processing_time_seconds?: number | null;
    confidence_score?: number | null;
    accuracy_score?: number | null;
    arithmetic_assessment?: string | null;
    overall_assessment?: string | null;
    error_messages?: string[];
  } | null;
}

const DEFAULT_REQUEST_TIMEOUT_MS = 120_000;
const DEFAULT_POLL_INTERVAL_MS = 5_000;
const DEFAULT_MAX_WAIT_MS = 30 * 60_000;
/** FastAPI's `financial_year` accepts 2019-20 onwards; an older label would be rejected with a 422 */
const FASTAPI_YEAR_LABEL = /^20(19|[2-9]\d)-\d{2}$/;

/**
 * Sends one 16th FC annual-accounts PDF to FastAPI `/afs-digitization/jobs`, waits for it, and stores a summary of
 * the result on `xvifc_annualaccounts_digitized`. The full extraction stays in FastAPI. Uses the same FastAPI and
 * settings (`AFS_DIGITIZATION_V3_*`) as the 15th FC digitization, with document classification switched off: the
 * document type is already known from the slot the ULB uploaded it to.
 */
@Injectable()
export class XviFcDigitizationQueueService {
  private readonly logger = new Logger(XviFcDigitizationQueueService.name);

  constructor(
    private readonly http: HttpService,
    private readonly config: ConfigService,
    private readonly s3Service: S3Service,
    private readonly digitizationService: XviFcDigitizationService,
  ) {}

  async handleJob(job: Job<XviFcDigitizationJobData>): Promise<void> {
    const data = job.data;
    try {
      await this.digitizationService.markProcessing(data, job.id);

      const { jobId, version } = await this.submit(data);
      await this.digitizationService.markSubmitted(data, jobId, version);
      this.logger.log(`16th FC digitization job ${job.id} submitted to FastAPI as ${jobId}`);

      await this.waitForCompletion(jobId);
      const result = await this.fetchResult(jobId);

      const summary = this.buildResult(jobId, result);
      const { excelKey, warning } = this.resolveExcel(data, summary.excelKey, result.result?.excel_s3_bucket);
      await this.digitizationService.markDigitized(data, { ...summary, excelKey, warning });
      this.logger.log(`Digitized ulb ${data.ulb} ${data.docId} (${data.sectionType}): ${summary.overallAssessment}`);
    } catch (error) {
      const message = this.describeError(error);
      this.logger.error(
        `16th FC digitization job ${job.id} failed for ulb ${data.ulb} ${data.docId}: ${message}`,
        error instanceof Error ? error.stack : undefined,
      );

      const isLastAttempt = error instanceof UnrecoverableError || job.attemptsMade + 1 >= (job.opts.attempts ?? 1);
      if (isLastAttempt) await this.digitizationService.markFailed(data, message);
      else await this.digitizationService.markRetrying(data, message);
      throw error;
    }
  }

  private baseUrl(): string {
    const url = this.config.get<string>('AFS_DIGITIZATION_V3_URL');
    if (!url) throw new UnrecoverableError('AFS_DIGITIZATION_V3_URL is not configured');
    return url.replace(/\/+$/, '') + '/afs-digitization';
  }

  private requestTimeout(): number {
    return Number(this.config.get('AFS_DIGITIZATION_V3_TIMEOUT_MS')) || DEFAULT_REQUEST_TIMEOUT_MS;
  }

  private async submit(data: XviFcDigitizationJobData): Promise<{ jobId: string; version?: string }> {
    const docType = XVIFC_DOC_ID_TO_FASTAPI_TYPE[data.docId];
    if (!docType) throw new UnrecoverableError(`Unsupported docId ${data.docId}`);

    // FastAPI reads the PDF from the CityFinance bucket itself, so nothing is downloaded or uploaded here.
    const form = new FormData();
    form.append('s3_path', data.pdfUrl);
    form.append('doc_type', docType);
    form.append('source', XVIFC_FASTAPI_SOURCE);
    if (data.batchId) form.append('batch_id', data.batchId);
    if (data.ocrEngine) form.append('ocr_engine', data.ocrEngine);
    // Correlation id: lets a FastAPI job be traced back to this call in both services' logs
    const requestId = `req-${new Date().toISOString().split('T')[0].replace(/-/g, '')}-${randomUUID().substring(0, 6)}`;
    form.append('request_id', requestId);
    const yearLabel = YearIdToLabel[data.designYear];
    if (yearLabel && FASTAPI_YEAR_LABEL.test(yearLabel)) form.append('financial_year', yearLabel);
    if (data.ulbName) form.append('ulb_name', data.ulbName);
    form.append('enable_document_classification', 'false');
    form.append('enable_validation', String(data.enableValidation ?? true));
    form.append('enable_arithmetic_validation', String(data.enableArithmeticValidation ?? true));
    this.logger.log(`Submitting ${data.pdfUrl} to FastAPI, requestId: ${requestId}`);

    const created = await this.request<FastApiJobCreated>(() =>
      firstValueFrom(
        this.http.post<FastApiJobCreated>(`${this.baseUrl()}/jobs`, form, {
          headers: form.getHeaders(),
          timeout: this.requestTimeout(),
        }),
      ),
    );
    if (!created?.job_id) throw new Error('FastAPI did not return a job_id');
    return { jobId: created.job_id, version: created.version ?? undefined };
  }

  private async waitForCompletion(jobId: string): Promise<void> {
    const pollMs = Number(this.config.get('AFS_DIGITIZATION_V3_POLL_INTERVAL_MS')) || DEFAULT_POLL_INTERVAL_MS;
    const maxWaitMs = Number(this.config.get('AFS_DIGITIZATION_V3_MAX_WAIT_MS')) || DEFAULT_MAX_WAIT_MS;
    const deadline = Date.now() + maxWaitMs;

    while (Date.now() < deadline) {
      await sleep(pollMs);
      const status = await this.request<FastApiJobStatus>(() =>
        firstValueFrom(
          this.http.get<FastApiJobStatus>(`${this.baseUrl()}/jobs/${jobId}/status`, { timeout: this.requestTimeout() }),
        ),
      );
      if (status.status === 'completed') return;
      if (status.status === 'failed') {
        throw new Error(`FastAPI job ${jobId} failed: ${status.error_message ?? 'unknown error'}`);
      }
    }
    throw new Error(`FastAPI job ${jobId} did not finish within ${Math.round(maxWaitMs / 1000)}s`);
  }

  private fetchResult(jobId: string): Promise<FastApiJobResult> {
    return this.request<FastApiJobResult>(() =>
      firstValueFrom(
        this.http.get<FastApiJobResult>(`${this.baseUrl()}/jobs/${jobId}/result`, { timeout: this.requestTimeout() }),
      ),
    );
  }

  /** Runs an axios call and unwraps `data`. 4xx responses (except 408 / 429) are not worth retrying. */
  private async request<T>(call: () => Promise<{ data: T }>): Promise<T> {
    try {
      return (await call()).data;
    } catch (error) {
      const status = (error as AxiosError)?.response?.status;
      if (status && status >= 400 && status < 500 && status !== 408 && status !== 429) {
        throw new UnrecoverableError(this.describeError(error));
      }
      throw error;
    }
  }

  private buildResult(jobId: string, result: FastApiJobResult): XviFcDigitizationResult {
    const r = result.result;
    if (!r) {
      throw new Error(`FastAPI returned no result: ${result.error_message || 'empty result'}`);
    }
    const seconds = r.processing_time_seconds;
    return {
      jobId,
      excelKey: r.excel_s3_key ?? undefined,
      noOfPages: r.ocr_extraction?.page_count || r.document_classification?.page_count || undefined,
      processingMs: seconds != null ? Math.round(seconds * 1000) : undefined,
      ocrConfidenceScore: r.confidence_score ?? undefined,
      accuracyScore: r.accuracy_score ?? undefined,
      arithmeticAssessment: r.arithmetic_assessment ?? undefined,
      overallAssessment: r.overall_assessment ?? undefined,
    };
  }

  /**
   * FastAPI stores the workbook in the CityFinance bucket (`S3_BUCKET_CF`), the one this API signs links from, so the
   * key is usable as it is. If it reports another bucket (or none), the key would not resolve here, so it is not
   * stored; the job still succeeds because re-running it would repeat the paid OCR / Gemini work.
   */
  private resolveExcel(
    data: XviFcDigitizationJobData,
    key?: string,
    bucket?: string | null,
  ): { excelKey?: string; warning?: string } {
    if (!key) return {};
    if (bucket && bucket === this.s3Service.bucket) return { excelKey: key };

    const reason = bucket
      ? `FastAPI stored the Excel in bucket "${bucket}", but this API serves "${this.s3Service.bucket}"`
      : 'FastAPI did not report which bucket holds the Excel';
    this.logger.error(`Excel not linked for ulb ${data.ulb} ${data.docId}: ${reason} (key ${key})`);
    return { warning: `Digitized, but the Excel is not available: ${reason}.` };
  }

  private describeError(error: unknown): string {
    const ax = error as AxiosError<any>;
    if (ax?.isAxiosError) {
      const detail = ax.response?.data?.detail ?? ax.response?.data?.message;
      const text = typeof detail === 'string' ? detail : detail ? JSON.stringify(detail) : ax.message;
      return `FastAPI ${ax.response?.status ?? 'request'} error: ${text}`;
    }
    return error instanceof Error ? error.message : String(error);
  }
}
