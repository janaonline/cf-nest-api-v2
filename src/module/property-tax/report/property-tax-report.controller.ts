import { Body, Controller, Get, HttpCode, Post, StreamableFile, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import type { AuthUser } from '../../auth/auth-user.interface';
import { CurrentUser } from '../../auth/decorators/current-user.decorator';
import { Roles } from '../../auth/decorators/roles.decorator';
import { RolesGuard } from '../../auth/guards/roles.guard';
import { DalgoPermalinkService } from './dalgo-permalink.service';
import {
  DownloadPropertyTaxReportDto,
  DownloadPropertyTaxReportFromDashboardDto,
} from './dto/download-property-tax-report.dto';
import { PROPERTY_TAX_REPORT_ROLES } from './property-tax-report.constants';
import { PropertyTaxReportFilterOptions, PropertyTaxReportService } from './property-tax-report.service';

/**
 * A report can cover every ULB × 10 years (~50k rows read from three large collections and built in
 * memory), so downloads are limited well below the global 60/min.
 */
const DOWNLOAD_THROTTLE = { default: { limit: 5, ttl: 60_000 } };

const REPORT_SUMMARY =
  'Each city/year takes the first available source: Real-Time API or ULB Data Hub (Excel Upload), ' +
  'XVFC Property Tax Form (1.18), ' +
  'Annual Financial Statement (11001), else N/A. Values in ₹ crore. State users only get their own state.';

@ApiTags('Property Tax')
@UseGuards(RolesGuard)
@Roles(PROPERTY_TAX_REPORT_ROLES)
@ApiBearerAuth()
@Controller('property-tax/report')
export class PropertyTaxReportController {
  constructor(
    private readonly permalinks: DalgoPermalinkService,
    private readonly reports: PropertyTaxReportService,
  ) {}

  @ApiOperation({
    summary: 'States, their cities and the years offered in the Data Hub filter bar (scoped to the user)',
  })
  @Get('filter-options')
  filterOptions(@CurrentUser() user: AuthUser): Promise<PropertyTaxReportFilterOptions> {
    return this.reports.filterOptions(user);
  }

  @ApiOperation({ summary: `Property Tax report (Excel) for the Data Hub filter bar selection. ${REPORT_SUMMARY}` })
  @Post('download')
  @HttpCode(200)
  @Throttle(DOWNLOAD_THROTTLE)
  async download(@Body() dto: DownloadPropertyTaxReportDto, @CurrentUser() user: AuthUser): Promise<StreamableFile> {
    const buffer = await this.reports.buildReport(
      { states: dto.states ?? [], cities: dto.cities ?? [], years: dto.years ?? [] },
      user,
    );
    return this.excelFile(buffer);
  }

  @ApiOperation({
    summary: `Property Tax report (Excel) for the filters selected inside the Dalgo dashboard (read from a permalink). ${REPORT_SUMMARY}`,
  })
  @Post('download-from-dashboard')
  @HttpCode(200)
  @Throttle(DOWNLOAD_THROTTLE)
  async downloadFromDashboard(
    @Body() dto: DownloadPropertyTaxReportFromDashboardDto,
    @CurrentUser() user: AuthUser,
  ): Promise<StreamableFile> {
    const filters = await this.permalinks.readFilters(dto.permalinkKey, dto.guestToken);
    return this.excelFile(await this.reports.buildReport(filters, user));
  }

  private excelFile(buffer: Buffer): StreamableFile {
    // en-CA formats as YYYY-MM-DD; dated in IST so a download just after midnight isn't named for yesterday.
    const date = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(new Date());
    return new StreamableFile(buffer as unknown as Uint8Array, {
      type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      disposition: `attachment; filename="Property_Tax_Data_${date}.xlsx"`,
    });
  }
}
