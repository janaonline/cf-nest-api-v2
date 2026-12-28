import { Transform, Type } from 'class-transformer';
import { IsBoolean, IsIn, IsInt, IsOptional, IsString, Matches, Min } from 'class-validator';
import { ISO_DAY_PATTERN } from 'src/module/xvi-fc/common/utils/row-expiry.util';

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
  @Matches(ISO_DAY_PATTERN, { message: 'expiryBefore must be a date like 2026-12-29.' })
  expiryBefore?: string;

  /** Only the highlighted rows. */
  @IsOptional()
  @Transform(({ value }: { value: unknown }): unknown => (value === 'true' ? true : value === 'false' ? false : value))
  @IsBoolean()
  flaggedOnly?: boolean;
}
