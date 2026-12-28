import { Transform, Type } from 'class-transformer';
import {
  ArrayMaxSize,
  IsArray,
  IsBoolean,
  IsIn,
  IsInt,
  IsOptional,
  IsString,
  Matches,
  Max,
  MaxLength,
  Min,
} from 'class-validator';
import {
  MOHUA_CLAIM_LETTER_ULBS_MAX_LIMIT,
  MOHUA_ULB_ELIGIBILITY_CELL_FILTER_MAX_LENGTH,
  MOHUA_ULB_ELIGIBILITY_EXEMPTION_STATUSES,
  MOHUA_ULB_ELIGIBILITY_FILTERS,
  MOHUA_ULB_ELIGIBILITY_LETTER_STATUSES,
  MOHUA_ULB_ELIGIBILITY_MAX_CELL_FILTERS,
  MOHUA_ULB_ELIGIBILITY_MAX_LIMIT,
  MOHUA_ULB_ELIGIBILITY_SORT_FIELDS,
  type MohuaUlbEligibilityBucket,
  type MohuaUlbEligibilitySortField,
} from './mohua-claim-letters.constants';
import { ISO_DAY_PATTERN } from 'src/module/xvi-fc/common/utils/row-expiry.util';

export class GetMohuaClaimLetterUlbsQueryDto {
  @IsOptional()
  @IsString()
  @MaxLength(100)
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
  @Max(MOHUA_CLAIM_LETTER_ULBS_MAX_LIMIT)
  limit?: number;

  /** Flag Elected Body terms ending before this day (YYYY-MM-DD); defaults to today + formjson `rowExpiry.flagWithin`. */
  @IsOptional()
  @Matches(ISO_DAY_PATTERN, { message: 'expiryBefore must be a date like 2026-12-29.' })
  expiryBefore?: string;

  /** Only the flagged ULBs. */
  @IsOptional()
  @Transform(({ value }: { value: unknown }): unknown => (value === 'true' ? true : value === 'false' ? false : value))
  @IsBoolean()
  flaggedOnly?: boolean;
}

/** ULB Eligibility page filters, all ANDed. Text filters are regex-escaped by the service. */
export class GetMohuaUlbEligibilityQueryDto {
  /** Name or shown code (census, else SB). Kept for an older UI during a release; the page now filters by column. */
  @IsOptional()
  @IsString()
  @MaxLength(100)
  search?: string;

  /** The ULB column: the name contains this. */
  @IsOptional()
  @IsString()
  @MaxLength(100)
  name?: string;

  /** The Code column: the shown code (census, else SB) contains this. */
  @IsOptional()
  @IsString()
  @MaxLength(100)
  code?: string;

  /** Condition column filters, each `KEY:value`: the column's key, then the exact cell text. Repeat for more. */
  @IsOptional()
  @Transform(({ value }: { value: unknown }) =>
    value === undefined || value === null || Array.isArray(value) ? value : [value],
  )
  @IsArray()
  @ArrayMaxSize(MOHUA_ULB_ELIGIBILITY_MAX_CELL_FILTERS)
  @IsString({ each: true })
  @MaxLength(MOHUA_ULB_ELIGIBILITY_CELL_FILTER_MAX_LENGTH, { each: true })
  cell?: string[];

  @IsOptional()
  @IsIn(MOHUA_ULB_ELIGIBILITY_SORT_FIELDS)
  sortBy?: MohuaUlbEligibilitySortField;

  @IsOptional()
  @IsIn(['asc', 'desc'])
  sortOrder?: 'asc' | 'desc';

  @IsOptional()
  @IsIn(MOHUA_ULB_ELIGIBILITY_FILTERS)
  eligibility?: MohuaUlbEligibilityBucket;

  /** An exemption status: 5 requested, 6 returned, 7 approved, 12 automatic (new ULB). */
  @IsOptional()
  @Type(() => Number)
  @IsIn(MOHUA_ULB_ELIGIBILITY_EXEMPTION_STATUSES)
  exemptionStatus?: number;

  /** A batch number (1-10) or NONE for ULBs in no letter. */
  @IsOptional()
  @Matches(/^(NONE|[1-9]|10)$/, { message: 'batch must be 1 to 10 or NONE' })
  batch?: string;

  @IsOptional()
  @Type(() => Number)
  @IsIn(MOHUA_ULB_ELIGIBILITY_LETTER_STATUSES)
  letterStatus?: number;

  /** A criterion type, or NO_ALLOCATION. The page no longer sends it (column filters replace it); kept for an older UI. */
  @IsOptional()
  @IsString()
  @MaxLength(64)
  condition?: string;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  page?: number;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(MOHUA_ULB_ELIGIBILITY_MAX_LIMIT)
  limit?: number;

  /** Rebuilds the cached condition check. */
  @IsOptional()
  @Transform(({ value }) => value === true || value === 'true')
  @IsBoolean()
  refresh?: boolean;
}
