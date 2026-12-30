import { HttpService } from '@nestjs/axios';
import { BadGatewayException, BadRequestException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { InjectModel } from '@nestjs/mongoose';
import { AxiosError } from 'axios';
import { Model, Types } from 'mongoose';
import { firstValueFrom } from 'rxjs';
import { AuditType } from 'src/schemas/afs/enums';
import { Ulb, UlbDocument } from 'src/schemas/ulb.schema';
import { Year, YearDocument } from 'src/schemas/year.schema';

const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;
const FINANCIAL_YEAR = /^\d{4}-\d{2}$/;
// 32-hex ids from the new flow, or req-YYYYMMDD-xxxxxx ids backfilled from the old flow
const FASTAPI_JOB_ID = /^(?:[0-9a-f]{32}|req-\d{8}-[0-9a-f]{6})$/;
const STATEMENT_DOC_TYPES = [
  'BALANCE_SHEET',
  'BALANCE_SHEET_SCHEDULE',
  'INCOME_EXPENDITURE',
  'INCOME_EXPENDITURE_SCHEDULE',
];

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
  /** Statements with no tables of their own because they share a PDF/job with another: statement -> that one */
  sharedStatements: Record<string, string>;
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
    @InjectModel(Ulb.name) private readonly ulbModel: Model<UlbDocument>,
    @InjectModel(Year.name) private readonly yearModel: Model<YearDocument>,
  ) {}

  /**
   * `statementJobs` is the digitization job of each statement (FastAPI doc type -> job id): the tables of exactly those
   * jobs are standardized. Two statements may name the same job when the ULB uploaded one PDF for both.
   */
  async start(
    ulbId: string,
    yearId: string,
    auditType: string,
    statementJobs: Record<string, string>,
    annualAccountsId?: string,
  ): Promise<{ jobId: string }> {
    if (!Object.values(AuditType).includes(auditType as AuditType)) {
      throw new BadRequestException(`auditType must be one of: ${Object.values(AuditType).join(', ')}`);
    }
    if (!Types.ObjectId.isValid(ulbId)) throw new BadRequestException('ulbId must be a valid id');
    if (!Types.ObjectId.isValid(yearId)) throw new BadRequestException('yearId must be a valid id');
    if (annualAccountsId && !Types.ObjectId.isValid(annualAccountsId)) {
      throw new BadRequestException('annualAccountsId must be a valid id');
    }
    const [ulb, year] = await Promise.all([
      this.ulbModel.findById(ulbId, { name: 1, state: 1 }).lean().exec(),
      this.yearModel.findById(yearId, { year: 1 }).lean().exec(),
    ]);
    if (!ulb) throw new NotFoundException('ULB not found');
    if (!year || !FINANCIAL_YEAR.test(year.year ?? '')) throw new NotFoundException('Financial year not found');
    const entries = Object.entries(statementJobs ?? {});
    if (!entries.length || entries.some(([docType]) => !STATEMENT_DOC_TYPES.includes(docType))) {
      throw new BadRequestException(`statementJobs keys must be among: ${STATEMENT_DOC_TYPES.join(', ')}`);
    }
    if (entries.some(([, id]) => !FASTAPI_JOB_ID.test(id))) {
      throw new BadRequestException('statementJobs values must be 32 character hex digitization job ids');
    }
    try {
      const res = await firstValueFrom(
        this.http.post<{ job_id: string }>(
          `${this.baseUrl()}/jobs`,
          {
            // With the ULB and year ids it keys the standardized data FastAPI stores in the main database
            ulb_id: ulbId,
            year_id: yearId,
            audit_type: auditType,
            ...(annualAccountsId && { annual_accounts_id: annualAccountsId }),
            ulb_name: ulb.name,
            financial_year: year.year,
            // The ULB's own state, so FastAPI need not guess it from the name
            ...(ulb.state && { state_id: ulb.state.toString() }),
            statement_jobs: statementJobs,
          },
          { timeout: this.timeout() },
        ),
      );
      return { jobId: res.data.job_id };
    } catch (error) {
      this.logger.error(`Could not start standardization for ULB ${ulbId} year ${yearId}: ${this.describe(error)}`);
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
        sharedStatements: result?.shared_statements ?? {},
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
