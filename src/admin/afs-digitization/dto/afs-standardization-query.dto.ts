import { ApiPropertyOptional, OmitType } from '@nestjs/swagger';
import { IsIn, IsOptional } from 'class-validator';
import { DigitizationReportQueryDto } from './digitization-report-query.dto';

/**
 * Same year / audit type / state / ULB / population filters and paging as the digitization list, minus the
 * single `docType`: a standardization row covers all four statements of a ULB and year.
 */
export class AfsStandardizationQueryDto extends OmitType(DigitizationReportQueryDto, [
  'docType',
  'digitizationStatus',
  'sortBy',
  'sortOrder',
] as const) {
  @ApiPropertyOptional({
    description: 'ULB active flag: only active ULBs (default), only inactive ones, or all',
    enum: ['active', 'inactive', 'all'],
  })
  @IsOptional()
  @IsIn(['active', 'inactive', 'all'])
  ulbStatus?: 'active' | 'inactive' | 'all';

  @ApiPropertyOptional({
    description: 'Only rows whose four statements are all digitized (eligible) or not (not-eligible). Omitted = all',
    enum: ['eligible', 'not-eligible'],
  })
  @IsOptional()
  @IsIn(['eligible', 'not-eligible'])
  eligibility?: 'eligible' | 'not-eligible';
}
