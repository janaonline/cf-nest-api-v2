import { HttpService } from '@nestjs/axios';
import { BadGatewayException, BadRequestException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { AxiosError } from 'axios';
import { firstValueFrom } from 'rxjs';

const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;
const FINANCIAL_YEAR = /^\d{4}-\d{2}$/;
const FASTAPI_JOB_ID = /^[0-9a-f]{32}$/;

/** What the UI shows of a FastAPI standardization job (camelCase of FastAPI's snake_case). */
export interface StandardizationJob {
  jobId: string;
  status: 'queued' | 'processing' | 'completed' | 'partial' | 'failed';
  progress: number;
  stage: string | null;
  error: string | null;
  warnings: string[];
  stateName: string | null;
  manualCode: string | null;
  manualSource: string | null;
  missingStatements: string[];
  statements: Record<string, { rows: number; matched: number; coverage: number | null }>;
  excelUrl: string | null;
}

/**
 * Starts and reads FastAPI v3 `/afs-standardization` jobs: the digitized tables of a ULB-year are stamped with their
 * Chart of Accounts code (the state's SMAM when it has one) and written to an Excel on S3.
 */
@Injectable()
export class AfsStandardizationService {
  private readonly logger = new Logger(AfsStandardizationService.name);

  constructor(
    private readonly http: HttpService,
    private readonly config: ConfigService,
  ) {}

  /**
   * `jobIds` are the digitization jobs of the ULB's statements, one per doc type: the tables of exactly those jobs are
   * standardized, whatever else was digitized for the ULB and year.
   */
  async start(ulbName: string, financialYear: string, jobIds: string[]): Promise<{ jobId: string }> {
    if (!ulbName?.trim()) throw new BadRequestException('ulbName is required');
    if (!FINANCIAL_YEAR.test(financialYear ?? '')) {
      throw new BadRequestException('financialYear must look like 2021-22');
    }
    const unique = [...new Set(jobIds ?? [])];
    if (!unique.length || unique.some((id) => !FASTAPI_JOB_ID.test(id))) {
      throw new BadRequestException('jobIds must be 32 character hex digitization job ids');
    }
    try {
      const res = await firstValueFrom(
        this.http.post<{ job_id: string }>(
          `${this.baseUrl()}/jobs`,
          { ulb_name: ulbName.trim(), financial_year: financialYear, job_ids: unique },
          { timeout: this.timeout() },
        ),
      );
      return { jobId: res.data.job_id };
    } catch (error) {
      this.logger.error(`Could not start standardization for ${ulbName} ${financialYear}: ${this.describe(error)}`);
      throw new BadGatewayException(`Could not start standardization: ${this.describe(error)}`);
    }
  }

  async get(jobId: string): Promise<StandardizationJob> {
    if (!FASTAPI_JOB_ID.test(jobId)) throw new BadRequestException('jobId must be a 32 character hex id');
    const url = `${this.baseUrl()}/jobs/${jobId}`;
    try {
      const status = (await firstValueFrom(this.http.get<any>(`${url}/status`, { timeout: this.timeout() }))).data;
      // The result is only readable once the job has stopped (409 while it runs)
      const done = ['completed', 'partial', 'failed'].includes(status.status);
      const result = done
        ? (await firstValueFrom(this.http.get<any>(`${url}/result`, { timeout: this.timeout() }))).data
        : null;
      return {
        jobId: status.job_id,
        status: status.status,
        progress: status.progress ?? 0,
        stage: status.stage ?? null,
        error: status.error ?? null,
        warnings: status.warnings ?? [],
        stateName: result?.state_name ?? null,
        manualCode: result?.manual_code ?? null,
        manualSource: result?.manual_source ?? null,
        missingStatements: result?.missing_statements ?? [],
        statements: result?.statements ?? {},
        excelUrl: result?.excel_url ?? null,
      };
    } catch (error) {
      if ((error as AxiosError)?.response?.status === 404) throw new NotFoundException(`No standardization job ${jobId}`);
      this.logger.error(`Could not read standardization job ${jobId}: ${this.describe(error)}`);
      throw new BadGatewayException(`Could not read the standardization job: ${this.describe(error)}`);
    }
  }

  private baseUrl(): string {
    const url = this.config.get<string>('AFS_DIGITIZATION_V3_URL');
    if (!url) throw new BadGatewayException('AFS_DIGITIZATION_V3_URL is not configured');
    return url.replace(/\/+$/, '') + '/afs-standardization';
  }

  private timeout(): number {
    return Number(this.config.get('AFS_DIGITIZATION_V3_TIMEOUT_MS')) || DEFAULT_REQUEST_TIMEOUT_MS;
  }

  private describe(error: unknown): string {
    const e = error as AxiosError<{ detail?: unknown }>;
    const detail = e?.response?.data?.detail;
    return (typeof detail === 'string' ? detail : detail ? JSON.stringify(detail) : e?.message) ?? 'unknown error';
  }
}
