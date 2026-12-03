import {
  Body,
  Controller,
  Get,
  Header,
  Headers,
  Ip,
  Param,
  Post,
  Query,
  StreamableFile,
  UploadedFile,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { ApiBearerAuth, ApiBody, ApiConsumes, ApiOperation, ApiTags } from '@nestjs/swagger';
import { ApiEnvelope } from 'src/common/decorators/api-envelope.decorator';
import type { AuthUser } from 'src/module/auth/auth-user.interface';
import { CurrentUser } from 'src/module/auth/decorators/current-user.decorator';
import { Roles } from 'src/module/auth/decorators/roles.decorator';
import { Role } from 'src/module/auth/enum/role.enum';
import { RolesGuard } from 'src/module/auth/guards/roles.guard';
import { ParseObjectIdPipe } from 'src/common/pipes/parse-object-id.pipe';
import { FinancialDataTemplateQueryDto } from 'src/module/line-items-legends/dto/financial-data-template-query.dto';
import { DATA_COLLECTION_EXCEL, DATA_COLLECTION_PERIOD_VALUES } from '../constant';
import { UploadExcelDto } from '../dto/upload-excel.dto';
import { UploadStatusQueryDto } from '../dto/upload-status-query.dto';
import { DataCollectionExcelService } from '../services/data-collection-excel.service';
import { DataCollectionUploadStatusService } from '../services/data-collection-upload-status.service';
import type { UploadedExcelFile } from './data-collection-excel.types';

/**
 * Portal (logged-in ULB / STATE user) Excel route for financial data. Integration clients keep
 * using the token-based submit/modify APIs in DataCollectionController.
 */
@ApiTags('data-collection-excel')
@ApiBearerAuth()
@UseGuards(RolesGuard)
@Roles([Role.ULB, Role.STATE])
@Controller('data-collection/excel')
export class DataCollectionExcelController {
  constructor(
    private readonly excelService: DataCollectionExcelService,
    private readonly uploadStatusService: DataCollectionUploadStatusService,
  ) {}

  // No @ApiEnvelope here: its response interceptor would wrap the file stream
  @Get('template')
  @Header('Cache-Control', DATA_COLLECTION_EXCEL.TEMPLATE_CACHE_CONTROL)
  @ApiOperation({
    summary: 'Download the financial data upload template',
    description: 'Returns the approved .xlsx template (default: current template version).',
  })
  async downloadTemplate(@Query() query: FinancialDataTemplateQueryDto): Promise<StreamableFile> {
    const { buffer, fileName } = await this.excelService.getTemplate(query.templateVersion);
    return new StreamableFile(new Uint8Array(buffer), {
      type: DATA_COLLECTION_EXCEL.MIME_TYPE,
      disposition: `attachment; filename="${fileName}"`,
    });
  }

  @Post('upload')
  @ApiEnvelope()
  @UseInterceptors(
    FileInterceptor('file', { limits: { fileSize: DATA_COLLECTION_EXCEL.MAX_FILE_SIZE_BYTES, files: 1 } }),
  )
  @ApiConsumes('multipart/form-data')
  @ApiBody({
    schema: {
      type: 'object',
      properties: {
        file: { type: 'string', format: 'binary' },
        period: { type: 'string', enum: [...DATA_COLLECTION_PERIOD_VALUES] },
      },
      required: ['file', 'period'],
    },
  })
  @ApiOperation({
    summary: 'Upload filled financial data template',
    description:
      'Validates every row of the filled template with the same rules as the submit/modify APIs. ' +
      'data.status = VALIDATION_FAILED: nothing was saved; data.errorReport holds an .xlsx (base64) listing each error ' +
      'with its row, cell and rule ID. period (Q1 | Q2 | Q3 | ANNUAL) is the year-to-date period the file covers; ' +
      'it applies to every row, and a period earlier than the one stored for a ULB + year is rejected (rule P01). ' +
      'data.status = SUCCESS: every row was submitted, or modified when the ULB + year ' +
      'already had data (the row replaces the stored values; every change is audit-logged). ' +
      'PARTIALLY_SAVED: a row failed while saving after validation passed (e.g. a concurrent change); re-upload to retry.',
  })
  async upload(
    @UploadedFile() file: UploadedExcelFile | undefined,
    @Body() body: UploadExcelDto,
    @CurrentUser() user: AuthUser,
    @Ip() ip: string,
    @Headers('user-agent') userAgent?: string,
  ) {
    const result = await this.excelService.upload(file, user, { ip, userAgent, period: body.period });
    return { message: result.message, data: result };
  }

  @Get('status')
  @ApiEnvelope()
  @ApiOperation({
    summary: 'Upload status by ULB and financial year',
    description:
      'For each ULB the user may upload for (ULB user: own ULB; STATE user: every active ULB in the state) and each ' +
      'active financial year (or only yearCode): whether data is submitted, when, by whom and through which channel ' +
      "(API / EXCEL_UPLOAD). Also returns the user's last upload with signed download links.",
  })
  getStatus(@Query() query: UploadStatusQueryDto, @CurrentUser() user: AuthUser) {
    return this.uploadStatusService.getStatus(user, query.yearCode);
  }

  @Get('uploads/:uploadId/files')
  @ApiEnvelope()
  @ApiOperation({
    summary: 'Download links for an earlier upload',
    description:
      'Fresh signed links (valid 15 minutes) to the original uploaded file and, when it failed validation, the error ' +
      'report. Readable by the uploader, users of the same ULB, and the State of the uploader.',
  })
  getUploadFiles(@Param('uploadId', ParseObjectIdPipe) uploadId: string, @CurrentUser() user: AuthUser) {
    return this.uploadStatusService.getUploadFiles(user, uploadId);
  }
}
