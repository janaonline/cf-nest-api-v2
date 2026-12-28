import { Type } from 'class-transformer';
import { IsIn, IsInt, IsOptional, IsString, Max, MaxLength, Min } from 'class-validator';
import {
  DF_PMU_PAGINATION_MAX_LIMIT,
  DF_PMU_SORT_FIELDS,
  type DfPmuSortField,
} from '../constants/devolution-formula-pmu-review.constants';

export class GetDevolutionFormulaPmuRowsQueryDto {
  /** ULB name or census code, partial and case-insensitive. */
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
  @Max(DF_PMU_PAGINATION_MAX_LIMIT)
  limit?: number;

  @IsOptional()
  @IsIn(DF_PMU_SORT_FIELDS)
  sortBy?: DfPmuSortField;

  @IsOptional()
  @IsIn(['asc', 'desc'])
  sortDir?: 'asc' | 'desc';
}
