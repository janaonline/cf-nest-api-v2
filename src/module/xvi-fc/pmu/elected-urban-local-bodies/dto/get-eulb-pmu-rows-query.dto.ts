import { Transform, Type } from 'class-transformer';
import { IsBoolean, IsIn, IsInt, IsOptional, IsString, Matches, Max, MaxLength, Min } from 'class-validator';
import { ROW_REVIEW_STATUS_VALUES } from 'src/module/xvi-fc/common/constants/row-review-status.constants';
import type { RowReviewStatus } from 'src/module/xvi-fc/common/constants/row-review-status.constants';
import {
  EULB_PMU_PAGINATION_MAX_LIMIT,
  EULB_PMU_SORT_FIELDS,
  type EulbPmuSortField,
} from '../constants/elected-urban-local-bodies-pmu-review.constants';
import { ISO_DAY_PATTERN } from 'src/module/xvi-fc/common/utils/row-expiry.util';

export class GetEulbPmuRowsQueryDto {
  @IsOptional()
  @IsString()
  search?: string;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  page?: number;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(EULB_PMU_PAGINATION_MAX_LIMIT)
  limit?: number;

  /** Accepts a comma-separated list (e.g. `rowStatus=5,6,7` for the "Approved" bucket) as well as a
   *  single value — both arrive as a string over HTTP. EULB only ever populates one of the 3
   *  "Approved" codes in practice (no MoHUA reviewer touches its rows), but the shape is kept
   *  identical to FC Unspent's own for consistency. */
  @IsOptional()
  @Transform(({ value }: { value: unknown }): unknown =>
    typeof value === 'string' ? value.split(',').map((v) => Number(v.trim())) : value,
  )
  @IsIn(ROW_REVIEW_STATUS_VALUES, { each: true })
  rowStatus?: RowReviewStatus[];

  /** Exact match on one of the review's `electedBodyStatusOptions` (formjson-driven). */
  @IsOptional()
  @IsString()
  @MaxLength(50)
  electedBodyStatus?: string;

  /** Highlight terms ending before this day (YYYY-MM-DD); defaults to today + formjson `rowExpiry.flagWithin`. */
  @IsOptional()
  @Matches(ISO_DAY_PATTERN, { message: 'expiryBefore must be a date like 2026-12-29.' })
  expiryBefore?: string;

  /** Only the highlighted rows (terms ending before the cutoff, or with no end date). */
  @IsOptional()
  @Transform(({ value }: { value: unknown }): unknown => (value === 'true' ? true : value === 'false' ? false : value))
  @IsBoolean()
  flaggedOnly?: boolean;

  @IsOptional()
  @IsIn(EULB_PMU_SORT_FIELDS)
  sortBy?: EulbPmuSortField;

  @IsOptional()
  @IsIn(['asc', 'desc'])
  sortDir?: 'asc' | 'desc';
}
