import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  InternalServerErrorException,
  Logger,
  Param,
  Post,
  Query,
  Res,
  UseGuards,
} from '@nestjs/common';
import type { Response } from 'express';
import { ApiBearerAuth } from '@nestjs/swagger';
import { Roles } from 'src/module/auth/decorators/roles.decorator';
import { Role } from 'src/module/auth/enum/role.enum';
import { RolesGuard } from 'src/module/auth/guards/roles.guard';
import { AfsDigitizationV3QueryDto } from '../dto/afs-digitization-v3-query.dto';
import { AfsStandardizationQueryDto } from '../dto/afs-standardization-query.dto';
import { AfsXlFilesListDto } from '../dto/afs-xl-files-list.dto';
import { AfsDigitizationV3QueueService } from './afs-digitization-v3-queue.service';
import { AfsDigitizationV3Service } from './afs-digitization-v3.service';
import { dumpAllFileName } from './afs-digitization-v3-dump';
import { AfsStandardizationService } from './afs-standardization.service';
import { Public } from 'src/module/auth/decorators/public.decorator';

@ApiBearerAuth()
@UseGuards(RolesGuard)
@Roles([Role.ADMIN, Role.AFS_ADMIN])
@Controller('afs-digitization-v3')
export class AfsDigitizationV3Controller {
  private readonly logger = new Logger(AfsDigitizationV3Controller.name);

  constructor(
    private readonly digitizationV3Service: AfsDigitizationV3Service,
    private readonly queueService: AfsDigitizationV3QueueService,
    private readonly standardizationService: AfsStandardizationService,
  ) {}

  /** Paginated list (one row per ULB) plus the card counts for the chosen year / audit type / doc type. */
  @Post('list')
  @HttpCode(HttpStatus.OK)
  list(@Body() body: AfsDigitizationV3QueryDto) {
    return this.digitizationV3Service.list(body);
  }

  /**
   * AFS Standardization list: one row per ULB for the year and audit type, with the status of its BS, BSS, IE and IES
   * statements and whether all four are digitized (eligible). Paged by ULB, not by statement.
   */
  @Public()
  @Post('standardization/list')
  @HttpCode(HttpStatus.OK)
  listStandardization(@Body() body: AfsStandardizationQueryDto) {
    return this.digitizationV3Service.listStandardization(body);
  }

  /**
   * Link to one file of a standardization row, found by the row's `id`: `kind` is pdf, excel, afsPdf or afsExcel.
   * Answers 404 when that file does not exist.
   */
  @Get('standardization/:id/files/:docType/:kind')
  async standardizationFile(
    @Param('id') id: string,
    @Param('docType') docType: string,
    @Param('kind') kind: string,
    @Query('auditType') auditType: string,
  ) {
    return {
      success: true,
      data: await this.digitizationV3Service.getStandardizationFileUrl(id, docType, kind, auditType),
    };
  }

  /** Link to the standardized Excel of a ULB-year, read from its ref. Answers 404 until it has been standardized. */
  @Get('standardization/excel')
  async standardizedExcel(
    @Query('ulbId') ulbId: string,
    @Query('yearId') yearId: string,
    @Query('auditType') auditType: string,
  ) {
    return { success: true, data: await this.digitizationV3Service.getStandardizedExcelUrl(ulbId, yearId, auditType) };
  }

  /** Starts standardizing a ULB-year: its digitized tables are stamped with Chart of Accounts codes into an Excel. */
  @Post('standardization/jobs')
  @HttpCode(HttpStatus.ACCEPTED)
  async startStandardization(@Body() body: { ulbId: string; yearId: string; auditType: string; statementJobs: Record<string, string>; annualAccountsId?: string }) {
    return { success: true, data: await this.standardizationService.start(body?.ulbId, body?.yearId, body?.auditType, body?.statementJobs, body?.annualAccountsId) };
  }

  /** Status of one standardization job; once it has stopped, also its coverage and the Excel link. */
  @Get('standardization/jobs/:jobId')
  async standardizationJob(@Param('jobId') jobId: string) {
    return { success: true, data: await this.standardizationService.get(jobId) };
  }

  /** Plain paginated `afs_xl_files` list with multi-select year / doc type filters. */
  @Post('files')
  @HttpCode(HttpStatus.OK)
  listFiles(@Body() body: AfsXlFilesListDto) {
    return this.digitizationV3Service.listFiles(body);
  }

  /** Excel of every `afs_xl_files` record matching the filters of `files` (paging ignored). */
  @Post('files/dump')
  @HttpCode(HttpStatus.OK)
  async dumpFiles(@Body() body: AfsXlFilesListDto, @Res() res: Response) {
    const { buffer, filename } = await this.digitizationV3Service.dumpFiles(body);
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    res.setHeader('Access-Control-Expose-Headers', 'Content-Disposition');
    return res.send(buffer);
  }

  /**
   * "Download Dump": every row `list` would return for the same body (all pages, same filters and order) as an Excel
   * file, plus a Filters sheet. The file name carries the filters and the date, e.g.
   * `afs_dump_2023-24_CashflowStatement_Audited_Failed_20261209.xlsx`.
   */
  @Post('dump')
  @HttpCode(HttpStatus.OK)
  async dump(@Body() body: AfsDigitizationV3QueryDto, @Res() res: Response) {
    const { buffer, fileName } = await this.digitizationV3Service.dump(body);
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', `attachment; filename="${fileName}"`);
    return res.send(buffer);
  }

  /**
   * "Download All": every year, audit type and doc type in one Excel (rows with a PDF only), ignoring the page's filters.
   * Streamed as it is built, so a large export neither holds the whole file in memory nor idles past a proxy timeout.
   */
  @Post('dump-all')
  @HttpCode(HttpStatus.OK)
  async dumpAll(@Res() res: Response) {
    const generatedAt = new Date();
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', `attachment; filename="${dumpAllFileName(generatedAt)}"`);
    // A client / proxy hang-up throws nothing here, so log it: it is the only trace of a cut-off download
    res.on('close', () => {
      if (!res.writableFinished) this.logger.warn('Download All: connection closed before the file was complete');
    });
    try {
      await this.digitizationV3Service.dumpAll(res, generatedAt);
    } catch (error) {
      // Once bytes are on the wire the status cannot change: cut the response so the client sees a failed download
      if (!res.headersSent) throw error;
      this.logger.error('Download All failed mid-stream', error instanceof Error ? error.stack : String(error));
      res.destroy(error instanceof Error ? error : undefined);
    }
  }

  /** Overall cards (total / digitized / queued / processing / failed) across every year and doc type, from `afs_metrics`. */
  @Get('metrics')
  @Public()
  async metrics() {
    return { success: true, data: await this.digitizationV3Service.getMetrics() };
  }

  /**
   * Recounts the score and run snapshot now (the "Refresh" button) and returns the fresh overall metrics.
   * The snapshot is also refreshed a few minutes after a job finishes, so this is only needed to see it sooner.
   */
  @Post('metrics/refresh')
  @HttpCode(HttpStatus.OK)
  async refreshMetrics() {
    if (!(await this.digitizationV3Service.refreshScoreMetrics())) {
      throw new InternalServerErrorException('Could not refresh the metrics');
    }
    return { success: true, data: await this.digitizationV3Service.getMetrics() };
  }

  /** Unique files / pages per year, doc type, state and audit type (all optional filters), from the uniqueness baseline. */
  @Get('metrics/breakdown')
  async breakdown(
    @Query('year') year?: string,
    @Query('docType') docType?: string,
    @Query('state') state?: string,
    @Query('auditType') auditType?: string,
  ) {
    return {
      success: true,
      data: await this.digitizationV3Service.getUniquenessBreakdown({ year, docType, state, auditType }),
    };
  }

  /** FastAPI's log for one job: status, progress step, error and warnings, timestamps. */
  @Get('jobs/:afsDigitizationJobId/log')
  async jobLog(@Param('afsDigitizationJobId') afsDigitizationJobId: string) {
    // `success` keeps the global response interceptor from wrapping the reply a second time
    return { success: true, data: await this.queueService.getJobLog(afsDigitizationJobId) };
  }

  /** Filter once, queue every matching file. Skips files with no PDF or already queued / digitized. */
  @Post('enqueue-by-filter')
  @HttpCode(HttpStatus.ACCEPTED)
  enqueueByFilter(@Body() body: AfsDigitizationV3QueryDto) {
    return this.digitizationV3Service.enqueueByFilter(body);
  }

  /** Digitizes the PDFs an admin uploaded for the given rows (`ulbId` required). Skips rows with no upload or already queued / digitized. */
  @Post('enqueue-afs')
  @HttpCode(HttpStatus.ACCEPTED)
  enqueueAfs(@Body() body: AfsDigitizationV3QueryDto) {
    return this.digitizationV3Service.enqueueAfs(body);
  }
}
