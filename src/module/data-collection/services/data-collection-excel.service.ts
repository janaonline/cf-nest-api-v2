import {
  BadRequestException,
  Injectable,
  Logger,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { readFile } from 'fs/promises';
import { Model, Types } from 'mongoose';
import { extname, join } from 'path';
import { S3Service } from 'src/core/s3/s3.service';
import type { AuthUser } from 'src/module/auth/auth-user.interface';
import { LineItemsLegendService } from 'src/module/line-items-legends/line-items-legend.service';
import { DEFAULT_TEMPLATE_VERSION, type LineItemLegendForValidation } from 'src/module/line-items-legends/types';
import {
  allowedNextPeriods,
  DATA_COLLECTION_EXCEL,
  DATA_COLLECTION_EXCEL_CHECK as CHECK,
  DATA_COLLECTION_PERIOD_LABEL,
  DATA_COLLECTION_PERIOD_VALUES,
  DATA_COLLECTION_SOURCE,
  DATA_COLLECTION_UPLOAD_STATUS,
  type DataCollectionPeriod,
} from '../constant';
import {
  DataCollectionUploadLog,
  type DataCollectionUploadLogDocument,
} from '../entities/data-collection-upload-log.schema';
import { buildPortalActor } from '../excel/data-collection-excel.actor';
import { parseDataCollectionWorkbook } from '../excel/data-collection-excel.parser';
import { buildExcelErrorReport } from '../excel/data-collection-excel.report';
import { deriveLineItemTotals } from '../excel/data-collection-excel.totals';
import type {
  UploadedExcelFile,
  ExcelDataRow,
  ExcelUploadIssue,
  ExcelUploadResult,
  ExcelUploadRowResult,
  ParsedExcelWorkbook,
} from '../excel/data-collection-excel.types';
import type {
  DataCollectionActor,
  DataCollectionRequestMeta,
  DataCollectionValidationIssue,
  DataCollectionWriteOptions,
} from '../types/data-collection.types';
import { DataCollectionService } from './data-collection.service';

/** A row ready to validate/save: the full line-item set (typed amounts + derived totals). */
type PreparedRow = { row: ExcelDataRow; lineItems: Record<string, number> };

/** Excel rows are full statements for a ULB + year: a blank cell removes a stored value. */
const WRITE_OPTIONS: DataCollectionWriteOptions = { lineItemsMode: 'REPLACE' };

const OPERATOR_TEXT: Record<string, string> = {
  '>': 'more than',
  '>=': 'at least',
  '<': 'less than',
  '<=': 'at most',
  '===': 'equal to',
  '!==': 'not equal to',
};

/**
 * Excel upload of ULB financial data by logged-in ULB / STATE portal users.
 *
 * Every file is logged (DataCollectionUploadLog) and stored in S3 before it is parsed, so each
 * upload — failed ones included — can be audited and re-downloaded later.
 *
 * The file is checked in full before anything is saved: parsing → template checks → the same
 * validation the submit/modify APIs use (DataCollectionService.validateSubmission) for every row.
 * Any error → nothing is saved and an error workbook is returned. No errors → each row is
 * submitted, or modified if the ULB + year already has data (audit log keeps every overwrite).
 */
@Injectable()
export class DataCollectionExcelService {
  private readonly logger = new Logger(DataCollectionExcelService.name);

  constructor(
    @InjectModel(DataCollectionUploadLog.name)
    private readonly uploadLogModel: Model<DataCollectionUploadLogDocument>,
    private readonly dataCollectionService: DataCollectionService,
    private readonly lineItemsLegendService: LineItemsLegendService,
    private readonly s3Service: S3Service,
  ) {}

  /** Template years per version, read once from the bundled template's _meta sheet. */
  private readonly templateYearsCache = new Map<string, string[]>();

  /** Financial years the template's year dropdown offers; [] when the version has no template. */
  async getTemplateYears(templateVersion = DEFAULT_TEMPLATE_VERSION): Promise<string[]> {
    const cached = this.templateYearsCache.get(templateVersion);
    if (cached) return cached;
    try {
      const { buffer } = await this.getTemplate(templateVersion);
      const years = parseDataCollectionWorkbook(buffer).meta.years ?? [];
      this.templateYearsCache.set(templateVersion, years);
      return years;
    } catch (error: unknown) {
      if (error instanceof NotFoundException) return [];
      throw error;
    }
  }

  /** Returns the approved template file for a version (default: current version). */
  async getTemplate(templateVersion = DEFAULT_TEMPLATE_VERSION): Promise<{ buffer: Buffer; fileName: string }> {
    if (!DATA_COLLECTION_EXCEL.TEMPLATE_VERSION_PATTERN.test(templateVersion)) {
      throw new BadRequestException('templateVersion must look like 2026.1.');
    }
    const fileName = DATA_COLLECTION_EXCEL.TEMPLATE_FILE_NAME(templateVersion);
    try {
      const buffer = await readFile(join(__dirname, '..', 'templates', fileName));
      return { buffer, fileName };
    } catch (error: unknown) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        throw new NotFoundException(`No upload template is available for template version ${templateVersion}.`);
      }
      throw error;
    }
  }

  async upload(
    file: UploadedExcelFile | undefined,
    user: AuthUser,
    meta: Omit<DataCollectionRequestMeta, 'source'> = {},
  ): Promise<ExcelUploadResult> {
    if (!file?.buffer?.length)
      throw new BadRequestException('Upload the filled template as an .xlsx file in the "file" field.');
    if (extname(file.originalname ?? '').toLowerCase() !== '.xlsx') {
      throw new BadRequestException('Only .xlsx files are accepted. Use the downloaded template.');
    }
    if (!meta.period || !DATA_COLLECTION_PERIOD_VALUES.includes(meta.period)) {
      throw new BadRequestException(`Select the period of the data: ${DATA_COLLECTION_PERIOD_VALUES.join(', ')}.`);
    }
    const actor = buildPortalActor(user);

    const log = await this.uploadLogModel.create({
      userId: new Types.ObjectId(actor.userId),
      actorType: actor.actorType,
      ...(actor.stateId ? { stateId: new Types.ObjectId(actor.stateId) } : {}),
      ...(actor.ulbId ? { ulbId: new Types.ObjectId(actor.ulbId) } : {}),
      fileName: file.originalname,
      fileSize: file.buffer.length,
      status: DATA_COLLECTION_UPLOAD_STATUS.PROCESSING,
      period: meta.period,
      ip: meta.ip,
      userAgent: meta.userAgent,
    });
    const uploadId = log._id.toString();
    const folder = DATA_COLLECTION_EXCEL.S3_FOLDER(actor.stateId, uploadId, log.createdAt ?? new Date());

    // S3 first: a file that cannot be stored is not processed, so every processed upload is auditable
    try {
      log.fileS3Key = await this.s3Service.uploadPrivate(
        DATA_COLLECTION_EXCEL.S3_ORIGINAL_KEY(folder),
        file.buffer,
        DATA_COLLECTION_EXCEL.MIME_TYPE,
      );
    } catch (error: unknown) {
      await this.markFailed(log, 'S3_UPLOAD_FAILED', error);
      throw new ServiceUnavailableException('The file could not be stored. Please try again in a few minutes.');
    }

    let result: ExcelUploadResult;
    try {
      result = await this.processFile(file, actor, { ...meta, uploadLogId: uploadId });
    } catch (error: unknown) {
      await this.markFailed(log, 'PROCESSING_ERROR', error);
      throw error;
    }

    await this.recordOutcome(log, folder, result);
    return { uploadId, ...result };
  }

  /** Parses, validates and (when clean) saves one uploaded file. */
  private async processFile(
    file: UploadedExcelFile,
    actor: DataCollectionActor,
    meta: Omit<DataCollectionRequestMeta, 'source'>,
  ): Promise<ExcelUploadResult> {
    const parsed = parseDataCollectionWorkbook(file.buffer);
    if (parsed.fileIssues.length) return this.failed(parsed.fileIssues, parsed, file.originalname);

    const legends = await this.lineItemsLegendService.getActiveLegendsForValidation(parsed.meta.templateVersion);
    const templateIssues = this.checkTemplateAgainstLegends(parsed, legends);
    if (templateIssues.length) return this.failed(templateIssues, parsed, file.originalname);

    if (!parsed.rows.length) {
      return this.failed(
        [{ message: `No data found. Enter at least one ULB row from row ${parsed.meta.firstDataRow} onwards.` }],
        parsed,
        file.originalname,
      );
    }

    const rows: PreparedRow[] = parsed.rows.map((row) => ({
      row,
      lineItems: deriveLineItemTotals(row.inputs, legends),
    }));
    const issues = await this.validateRows(rows, actor, parsed, legends, meta.period as DataCollectionPeriod);
    if (issues.length) return this.failed(issues, parsed, file.originalname);

    return this.saveRows(rows, actor, parsed.meta.templateVersion, meta);
  }

  // ─── Upload log ────────────────────────────────────────────────────────────

  /** Stores the error report next to the original and writes the final status to the upload log. */
  private async recordOutcome(
    log: DataCollectionUploadLogDocument,
    folder: string,
    result: ExcelUploadResult,
  ): Promise<void> {
    if (result.errorReport) {
      try {
        log.errorReportS3Key = await this.s3Service.uploadPrivate(
          DATA_COLLECTION_EXCEL.S3_ERROR_REPORT_KEY(folder),
          Buffer.from(result.errorReport.base64, 'base64'),
          DATA_COLLECTION_EXCEL.MIME_TYPE,
        );
      } catch (error: unknown) {
        // The user still gets the report in the response; only the later re-download is lost
        this.logger.warn(`upload ${log._id.toString()}: error report not stored in S3`, error);
      }
    }
    log.status = result.status;
    log.templateVersion = result.templateVersion;
    log.rowsRead = result.summary.rowsRead;
    log.errorCount = result.summary.errorCount;
    if (result.rows.length) log.rows = result.rows;
    await this.saveLog(log);
  }

  private async markFailed(log: DataCollectionUploadLogDocument, reason: string, error: unknown): Promise<void> {
    this.logger.error(`upload ${log._id.toString()} failed: ${reason}`, error);
    log.status = DATA_COLLECTION_UPLOAD_STATUS.FAILED;
    log.failureReason = reason;
    await this.saveLog(log);
  }

  /** A log write failure must not change what the user is told about their upload. */
  private async saveLog(log: DataCollectionUploadLogDocument): Promise<void> {
    try {
      await log.save();
    } catch (error: unknown) {
      this.logger.error(`upload ${log._id.toString()}: upload log not updated`, error);
    }
  }

  // ─── Validation ────────────────────────────────────────────────────────────

  /** The template's line-item codes must match the active rule book for its version. */
  private checkTemplateAgainstLegends(
    parsed: ParsedExcelWorkbook,
    legends: LineItemLegendForValidation[],
  ): ExcelUploadIssue[] {
    const { templateVersion } = parsed.meta;
    if (!legends.length) {
      return [
        {
          ruleId: CHECK.TEMPLATE,
          message: `Template version ${templateVersion} is not active. Download the latest template and enter your data in it.`,
        },
      ];
    }
    const known = new Set(legends.map((legend) => legend.nmamCode));
    return parsed.columns
      .filter((col) => ['Input', 'Auto', 'System'].includes(col.cellType) && !known.has(col.code))
      .map((col) => ({
        ruleId: CHECK.TEMPLATE,
        cell: `${col.column}${parsed.meta.codeRow}`,
        lineItemCode: col.code,
        message: `NMAM code ${col.code} is not part of template version ${templateVersion}. Do not edit the code row; download the template again.`,
      }));
  }

  /** Parser issues plus a dry run of the shared validation for every row that parsed cleanly. */
  private async validateRows(
    rows: PreparedRow[],
    actor: DataCollectionActor,
    parsed: ParsedExcelWorkbook,
    legends: LineItemLegendForValidation[],
    period: DataCollectionPeriod,
  ): Promise<ExcelUploadIssue[]> {
    const legendByCode = new Map(legends.map((legend) => [legend.nmamCode, legend]));
    const issues = rows.flatMap(({ row }) =>
      row.issues.map((issue) =>
        issue.lineItemCode ? { ...issue, lineItemName: legendByCode.get(issue.lineItemCode)?.name } : issue,
      ),
    );
    // Rows whose only problems are bad cells (text, decimals) are still rule-checked with their
    // valid cells, so the user sees every error in one pass. Rows with a missing/duplicate
    // ULB or year (issues without a line item) cannot be checked.
    const ready = rows.filter(({ row }) => row.issues.every((issue) => issue.lineItemCode));

    for (let i = 0; i < ready.length; i += DATA_COLLECTION_EXCEL.VALIDATION_CONCURRENCY) {
      const batch = ready.slice(i, i + DATA_COLLECTION_EXCEL.VALIDATION_CONCURRENCY);
      const results = await Promise.all(
        batch.map(({ row, lineItems }) =>
          this.dataCollectionService.validateSubmission(
            this.toPayload(row, lineItems, parsed.meta.templateVersion),
            actor,
            WRITE_OPTIONS,
          ),
        ),
      );
      results.forEach(({ errors, existingPeriod }, index) => {
        const { row } = batch[index];
        issues.push(...errors.map((error) => this.toExcelIssue(error, row, parsed, legendByCode)));
        const periodIssue = this.checkPeriodOrder(row, parsed, period, existingPeriod);
        if (periodIssue) issues.push(periodIssue);
      });
    }
    return issues;
  }

  /**
   * Figures are year-to-date, so uploading an earlier period over a later one (e.g. Q1 over a stored
   * Q2) would wipe the later figures. The same period may be re-uploaded as a correction.
   */
  private checkPeriodOrder(
    row: ExcelDataRow,
    parsed: ParsedExcelWorkbook,
    period: DataCollectionPeriod,
    existingPeriod?: DataCollectionPeriod,
  ): ExcelUploadIssue | null {
    if (allowedNextPeriods(existingPeriod).includes(period)) return null;
    const stored = DATA_COLLECTION_PERIOD_LABEL[existingPeriod as DataCollectionPeriod];
    return {
      rowNumber: row.rowNumber,
      ulbCode: row.ulbCode,
      yearCode: row.yearCode,
      cell: `${parsed.meta.yearColumn}${row.rowNumber}`,
      ruleId: CHECK.PERIOD_ORDER,
      message:
        `${row.yearCode} already has data for ${stored}. You selected ${DATA_COLLECTION_PERIOD_LABEL[period]}, ` +
        `which would replace it with earlier figures. Upload ${stored} or a later period.`,
    };
  }

  /** Locates a validation issue in the sheet (row, cell, rule ID) and words it for the user. */
  private toExcelIssue(
    issue: DataCollectionValidationIssue,
    row: ExcelDataRow,
    parsed: ParsedExcelWorkbook,
    legendByCode: Map<string, LineItemLegendForValidation>,
  ): ExcelUploadIssue {
    const base = { rowNumber: row.rowNumber, ulbCode: row.ulbCode, yearCode: row.yearCode };

    // Record-level: ULB / year lookup or permission failure
    if (!issue.lineItemCode) {
      const isYear = /^Year\b/.test(issue.message);
      return {
        ...base,
        cell: `${isYear ? parsed.meta.yearColumn : parsed.meta.ulbCodeColumn}${row.rowNumber}`,
        ruleId: isYear ? CHECK.YEAR_MISSING : CHECK.ULB_NOT_ALLOWED,
        message: isYear
          ? `${issue.message} Pick the financial year from the dropdown.`
          : /not allowed/i.test(issue.message)
            ? `You are not allowed to submit data for ULB code ${row.ulbCode}. Use a ULB code issued for your login.`
            : `${issue.message} Check the ULB code.`,
      };
    }

    const code = issue.lineItemCode;
    const column = parsed.columnByCode.get(code);
    const name = legendByCode.get(code)?.name ?? column?.name ?? code;
    return {
      ...base,
      cell: column ? `${column.column}${row.rowNumber}` : undefined,
      lineItemCode: code,
      lineItemName: name,
      value: issue.received ?? issue.value,
      ruleId: parsed.ruleIdByCode.get(code),
      message: this.describeIssue(issue, name, column?.cellType === 'Input'),
    };
  }

  /** Plain-language message for comparison rules; other messages are already specific. */
  private describeIssue(issue: DataCollectionValidationIssue, name: string, isInputCell: boolean): string {
    const rule = issue.validationRule;
    if (rule?.type !== 'comparison') return issue.message;

    const condition = `${OPERATOR_TEXT[rule.operator] ?? rule.operator} ${rule.value}`;
    if (issue.value === undefined) {
      const how = isInputCell
        ? 'Enter an amount in this cell.'
        : 'Enter the amounts of its sub-items; this total is calculated from them.';
      return `${name} is required and must be ${condition}. ${how}`;
    }
    const received = issue.received ?? issue.value;
    return `${name} must be ${condition}.${typeof received === 'number' ? ` Received ${received}.` : ''}`;
  }

  // ─── Save ──────────────────────────────────────────────────────────────────

  /** Saves each validated row (submit or modify). A row failing here does not undo earlier rows. */
  private async saveRows(
    rows: PreparedRow[],
    actor: DataCollectionActor,
    templateVersion: string,
    meta: Omit<DataCollectionRequestMeta, 'source'>,
  ): Promise<ExcelUploadResult> {
    const results: ExcelUploadRowResult[] = [];
    for (const { row, lineItems } of rows) {
      const at = { rowNumber: row.rowNumber, ulbCode: row.ulbCode, yearCode: row.yearCode };
      try {
        const outcome = await this.dataCollectionService.upsert(
          this.toPayload(row, lineItems, templateVersion),
          actor,
          { ...meta, source: DATA_COLLECTION_SOURCE.EXCEL_UPLOAD },
          WRITE_OPTIONS,
        );
        results.push({ ...at, outcome });
      } catch (error: unknown) {
        this.logger.error(`upload() failed to save row ${row.rowNumber}`, error);
        results.push({
          ...at,
          outcome: 'FAILED',
          message: error instanceof Error ? error.message : 'Could not be saved.',
        });
      }
    }

    const count = (outcome: ExcelUploadRowResult['outcome']) => results.filter((r) => r.outcome === outcome).length;
    const failed = count('FAILED');
    return {
      status: failed ? 'PARTIALLY_SAVED' : 'SUCCESS',
      templateVersion,
      period: meta.period,
      message: failed
        ? `${results.length - failed} of ${results.length} rows were saved. Upload the file again to retry the rows that failed.`
        : 'Financial data uploaded successfully.',
      summary: {
        rowsRead: rows.length,
        rowsWithErrors: 0,
        errorCount: 0,
        submitted: count('SUBMITTED'),
        modified: count('MODIFIED'),
        unchanged: count('NO_CHANGE'),
        failed,
      },
      rows: results,
      issues: [],
    };
  }

  // ─── Helpers ───────────────────────────────────────────────────────────────

  private async failed(
    issues: ExcelUploadIssue[],
    parsed: ParsedExcelWorkbook,
    uploadedFileName: string,
  ): Promise<ExcelUploadResult> {
    const rowsWithErrors = new Set(issues.map((issue) => issue.rowNumber).filter((n) => n !== undefined)).size;
    const buffer = await buildExcelErrorReport(issues, {
      uploadedFileName,
      rowsRead: parsed.rows.length,
      rowsWithErrors,
    });
    return {
      status: 'VALIDATION_FAILED',
      templateVersion: parsed.meta.templateVersion || undefined,
      message: `Found ${issues.length} error(s). Nothing was saved. Download the error report, fix the file and upload it again.`,
      summary: {
        rowsRead: parsed.rows.length,
        rowsWithErrors,
        errorCount: issues.length,
        submitted: 0,
        modified: 0,
        unchanged: 0,
        failed: 0,
      },
      rows: [],
      issues: issues.slice(0, DATA_COLLECTION_EXCEL.MAX_ISSUES_IN_RESPONSE),
      errorReport: {
        fileName: `Upload_Errors_${uploadedFileName.replace(/\.xlsx$/i, '')}.xlsx`,
        mimeType: DATA_COLLECTION_EXCEL.MIME_TYPE,
        base64: buffer.toString('base64'),
      },
    };
  }

  private toPayload(row: ExcelDataRow, lineItems: Record<string, number>, templateVersion: string) {
    return { ulbCode: row.ulbCode, yearCode: row.yearCode, templateVersion, lineItems };
  }
}
