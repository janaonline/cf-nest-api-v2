import { Transform, Type } from 'class-transformer';
import { IsBoolean, IsIn, IsInt, IsOptional, IsString, Min } from 'class-validator';
import { IsIsoCalendarDay } from 'src/module/xvi-fc/common/dto/is-iso-calendar-day.validator';

export class GetElectedUrbanLocalBodiesRowsQueryDto {
  @IsOptional()
  @IsInt()
  @Min(1)
  @Type(() => Number)
  page?: number;

  @IsOptional()
  @IsInt()
  @Min(1)
  @Type(() => Number)
  limit?: number;

  @IsOptional()
  @IsString()
  search?: string;

  @IsOptional()
  @IsString()
  @IsIn(['VALID', 'INVALID'])
  validationStatus?: 'VALID' | 'INVALID';

  @IsOptional()
  @IsString()
  errorField?: string;

  /** Highlight terms ending before this day (YYYY-MM-DD); defaults to today + formjson `rowExpiry.flagWithin`. */
  @IsOptional()
  @IsIsoCalendarDay()
  expiryBefore?: string;

  /** Only the highlighted rows. */
  @IsOptional()
  @Transform(({ value }: { value: unknown }): unknown => (value === 'true' ? true : value === 'false' ? false : value))
  @IsBoolean()
  flaggedOnly?: boolean;
}
