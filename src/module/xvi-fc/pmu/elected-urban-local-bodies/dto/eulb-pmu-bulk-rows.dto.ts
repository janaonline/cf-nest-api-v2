import { OmitType } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import { IsOptional, IsString, MaxLength, ValidateNested } from 'class-validator';
import { BulkApprovePmuRowsDto } from 'src/module/xvi-fc/common/dto/bulk-approve-pmu-rows.dto';
import { BulkRejectPmuRowsDto } from 'src/module/xvi-fc/common/dto/bulk-reject-pmu-rows.dto';
import { SelectAllMatchingPmuRowsDto } from 'src/module/xvi-fc/common/dto/select-all-matching-pmu-rows.dto';
import { IsIsoCalendarDay } from 'src/module/xvi-fc/common/dto/is-iso-calendar-day.validator';

/** The review screen's Elected Body filters, so "select all matching" acts on the rows shown. Other forms keep the
 *  shared DTO, which refuses these fields. */
export class SelectAllMatchingEulbPmuRowsDto extends SelectAllMatchingPmuRowsDto {
  @IsOptional()
  @IsString()
  @MaxLength(50)
  electedBodyStatus?: string;

  /** Only terms ending before this day (YYYY-MM-DD), or with no end date: the one-click return. */
  @IsOptional()
  @IsIsoCalendarDay()
  expiryBefore?: string;
}

export class BulkApproveEulbPmuRowsDto extends OmitType(BulkApprovePmuRowsDto, ['selectAllMatching'] as const) {
  @IsOptional()
  @ValidateNested()
  @Type(() => SelectAllMatchingEulbPmuRowsDto)
  selectAllMatching?: SelectAllMatchingEulbPmuRowsDto;
}

export class BulkRejectEulbPmuRowsDto extends OmitType(BulkRejectPmuRowsDto, ['selectAllMatching'] as const) {
  @IsOptional()
  @ValidateNested()
  @Type(() => SelectAllMatchingEulbPmuRowsDto)
  selectAllMatching?: SelectAllMatchingEulbPmuRowsDto;
}
