import { Transform, Type } from 'class-transformer';
import {
  ArrayMaxSize,
  IsArray,
  IsDefined,
  IsIn,
  IsInt,
  IsISO8601,
  IsMongoId,
  IsOptional,
  IsString,
  Length,
  Max,
  MaxLength,
  Min,
  ValidateIf,
  ValidateNested,
} from 'class-validator';
import { FORM_STATUS } from 'src/common/constants/form-status.constants';

/** Statuses the PMU worklist filters on; 8 (pending PMU) is the default. */
export const PMU_ULB_WORKLIST_STATUSES = [
  FORM_STATUS.IN_PROGRESS,
  FORM_STATUS.UNDER_REVIEW_BY_STATE,
  FORM_STATUS.RETURNED_BY_STATE,
  FORM_STATUS.EXEMPTED_ACKNOWLEDGED,
  FORM_STATUS.APPROVED_BY_STATE,
  FORM_STATUS.UNDER_REVIEW_BY_SO,
  FORM_STATUS.RETURNED_BY_PMU,
  FORM_STATUS.UNDER_REVIEW_BY_MOHUA,
  FORM_STATUS.SUBMISSION_ACKNOWLEDGED_BY_MOHUA,
  FORM_STATUS.RETURNED_BY_SO,
] as const;

/** Exemption request statuses: under review, rejected, approved. */
export const PMU_ULB_EXEMPTION_STATUSES = [
  FORM_STATUS.UNDER_REVIEW_BY_MOHUA,
  FORM_STATUS.RETURNED_BY_MOHUA,
  FORM_STATUS.SUBMISSION_ACKNOWLEDGED_BY_MOHUA,
] as const;

const toNumberList = ({ value }: { value: unknown }): unknown =>
  typeof value === 'string' ? value.split(',').filter(Boolean).map(Number) : value;

export const PMU_ULB_WORKLIST_SORTS = ['ulbName', 'stateName', 'stateApprovedAt', 'pmuDecidedAt'] as const;
export type PmuUlbWorklistSort = (typeof PMU_ULB_WORKLIST_SORTS)[number];

export const PMU_BULK_IDS_MAX = 1000;

export class UlbFormsPmuWorklistQueryDto {
  @Type(() => Number)
  @IsInt()
  formId!: number;

  @IsOptional()
  @IsMongoId()
  stateId?: string;

  /** Comma-separated, e.g. `status=15,14`. */
  @IsOptional()
  @Transform(toNumberList)
  @IsIn(PMU_ULB_WORKLIST_STATUSES, { each: true })
  status?: number[];

  /** Exemption requests to list too, by request status. Its own param: 5 and 7 in `status` are form statuses. */
  @IsOptional()
  @Transform(toNumberList)
  @IsIn(PMU_ULB_EXEMPTION_STATUSES, { each: true })
  exemptionStatus?: number[];

  /** ULB name or code. */
  @IsOptional()
  @IsString()
  @MaxLength(100)
  search?: string;

  @IsOptional()
  @IsIn(PMU_ULB_WORKLIST_SORTS)
  sortBy?: PmuUlbWorklistSort;

  @IsOptional()
  @IsIn(['asc', 'desc'])
  sortDir?: 'asc' | 'desc';

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  page?: number;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100)
  limit?: number;
}

export class UlbFormPmuActionDto {
  /** The status the page showed; a mismatch is a 409. */
  @Type(() => Number)
  @IsInt()
  expectedStatus!: number;
}

export class UlbFormPmuDecideDto extends UlbFormPmuActionDto {
  /** The State approval time the page showed (null when it had none); a mismatch is a 409. */
  @IsDefined()
  @ValidateIf((_, value) => value !== null)
  @IsISO8601()
  expectedStateDecidedAt!: string | null;
}

export class UlbFormPmuReturnDto extends UlbFormPmuDecideDto {
  @Transform(({ value }: { value: unknown }) => (typeof value === 'string' ? value.trim() : value))
  @IsString()
  @Length(10, 500)
  remark!: string;

  /** Annual Accounts only: the documents to re-open. */
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(50)
  @IsString({ each: true })
  docIds?: string[];
}

export class UlbFormsPmuSelectAllDto {
  @IsOptional()
  @IsMongoId()
  stateId?: string;

  @IsOptional()
  @IsString()
  @MaxLength(100)
  search?: string;
}

/** Either `ids` or `selectAllMatching` (+ `excludeIds`), never both. */
export class UlbFormsPmuBulkApproveDto {
  @Type(() => Number)
  @IsInt()
  formId!: number;

  @IsMongoId()
  yearId!: string;

  /** The worklist's `asOf` when the selection began: forms the State approved after it are skipped. */
  @IsISO8601()
  listedAt!: string;

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(PMU_BULK_IDS_MAX)
  @IsMongoId({ each: true })
  ids?: string[];

  @IsOptional()
  @ValidateNested()
  @Type(() => UlbFormsPmuSelectAllDto)
  selectAllMatching?: UlbFormsPmuSelectAllDto;

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(PMU_BULK_IDS_MAX)
  @IsMongoId({ each: true })
  excludeIds?: string[];
}
