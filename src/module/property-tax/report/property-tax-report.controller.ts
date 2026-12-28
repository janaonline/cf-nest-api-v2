import { Body, Controller, Get, HttpCode, Post, StreamableFile, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import { ThrottlerBehindProxyGuard } from '../../../core/guards/throttler-behind-proxy.guard';
import type { AuthUser } from '../../auth/auth-user.interface';
import { CurrentUser } from '../../auth/decorators/current-user.decorator';
import { Roles } from '../../auth/decorators/roles.decorator';
import { RolesGuard } from '../../auth/guards/roles.guard';
import { PropertyTaxReportFiltersDto, PropertyTaxReportUlbsDto } from './dto/property-tax-report.dto';
import { PROPERTY_TAX_REPORT_ROLES } from './property-tax-report.constants';
import {
  PropertyTaxReportFilterOptions,
  PropertyTaxReportFilters,
  PropertyTaxReportService,
  PropertyTaxReportSummary,
  PropertyTaxUlbPage,
} from './property-tax-report.service';

/** A report can cover every ULB × 10 years, built in memory, so downloads are limited well below the global 60/min. */
const DOWNLOAD_THROTTLE = { default: { limit: 5, ttl: 60_000 } };

const REPORT_SUMMARY =
  'Each ULB/year takes the first available source: Real-Time API or ULB Data Hub (Excel Upload) ' +
  '(11001 + 11002 + 11003), XVFC Property Tax Form (1.18, forms Under Review by or Approved by MoHUA), ' +
  'Annual Financial Statement (11001 + 11002 + 11003), else N/A. Values in ₹ crore. ' +
  'State users only get their own state.';

@ApiTags('Property Tax')
@UseGuards(RolesGuard)
@Roles(PROPERTY_TAX_REPORT_ROLES)
@ApiBearerAuth()
@Controller('property-tax/report')
export class PropertyTaxReportController {
  constructor(private readonly reports: PropertyTaxReportService) {}

  @ApiOperation({
    summary: 'Years, and every report state with its active ULBs (with or without figures), for the Report filters',
  })
  @Get('filter-options')
  filterOptions(@CurrentUser() user: AuthUser): Promise<PropertyTaxReportFilterOptions> {
    return this.reports.filterOptions(user);
  }

  @ApiOperation({
    summary: `Report table: one row per state with its yearly total, plus the overall total. ${REPORT_SUMMARY}`,
  })
  @Post('summary')
  @HttpCode(200)
  summary(@Body() dto: PropertyTaxReportFiltersDto, @CurrentUser() user: AuthUser): Promise<PropertyTaxReportSummary> {
    return this.reports.summary(toFilters(dto), user);
  }

  @ApiOperation({ summary: `Report table: one page of a state's ULBs, highest collection first. ${REPORT_SUMMARY}` })
  @Post('ulbs')
  @HttpCode(200)
  ulbs(@Body() dto: PropertyTaxReportUlbsDto, @CurrentUser() user: AuthUser): Promise<PropertyTaxUlbPage> {
    return this.reports.ulbs({ ...toFilters(dto), state: dto.state, offset: dto.offset, limit: dto.limit }, user);
  }

  @ApiOperation({ summary: `Property Tax report (Excel) for the Report page filters. ${REPORT_SUMMARY}` })
  @Post('download')
  @HttpCode(200)
  // No global throttler guard is registered (app.module.ts), so the limit needs its own guard here.
  @UseGuards(ThrottlerBehindProxyGuard)
  @Throttle(DOWNLOAD_THROTTLE)
  async download(@Body() dto: PropertyTaxReportFiltersDto, @CurrentUser() user: AuthUser): Promise<StreamableFile> {
    const buffer = await this.reports.buildReport(toFilters(dto), user);
    // en-CA formats as YYYY-MM-DD; dated in IST so a download just after midnight isn't named for yesterday.
    const date = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(new Date());
    return new StreamableFile(buffer as unknown as Uint8Array, {
      type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      disposition: `attachment; filename="Property_Tax_Collection_${date}.xlsx"`,
    });
  }
}

function toFilters(dto: PropertyTaxReportFiltersDto): PropertyTaxReportFilters {
  return { states: dto.states ?? [], cities: dto.cities ?? [], years: dto.years ?? [] };
}
