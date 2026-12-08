import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Transform, Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayMinSize,
  ArrayUnique,
  IsArray,
  IsIn,
  IsInt,
  IsMongoId,
  IsObject,
  IsOptional,
  IsString,
  Max,
  MaxLength,
  Min,
  ValidateNested,
} from 'class-validator';
import {
  ADMIN_FORM_ACTION_TYPES,
  type AdminFormActionType,
} from 'src/module/xvi-fc/common/admin-workflow/admin-workflow.types';
import { ADMIN_TEXT_MAX_LENGTH } from 'src/module/xvi-fc/common/admin-workflow/admin-workflow-config.helpers';

export class AdminFormUlbsQueryDto {
  @IsOptional()
  @IsMongoId()
  stateId?: string;

  @IsOptional()
  @IsString()
  @MaxLength(100)
  search?: string;

  /** Comma-separated numeric statuses, e.g. `status=4,8`. */
  @IsOptional()
  @Transform(({ value }): number[] | undefined =>
    typeof value === 'string' ? value.split(',').filter(Boolean).map(Number) : (value as number[] | undefined),
  )
  @IsInt({ each: true })
  status?: number[];

  @IsOptional()
  @IsIn(['ulbName', 'formStatus', 'lastUpdatedAt'])
  sortField?: 'ulbName' | 'formStatus' | 'lastUpdatedAt';

  @IsOptional()
  @IsIn(['asc', 'desc'])
  sortDirection?: 'asc' | 'desc';

  @Type(() => Number)
  @IsInt()
  @Min(1)
  page = 1;

  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100)
  pageSize = 10;
}

/** Lengths are checked against the action's own config rules in the service; these are only hard caps. */
export class AdminFormActionDto {
  @ApiProperty({ enum: ADMIN_FORM_ACTION_TYPES })
  @IsIn(ADMIN_FORM_ACTION_TYPES)
  action!: AdminFormActionType;

  @ApiProperty({ description: 'The status the page showed; a different current status gets a 409.' })
  @IsInt()
  expectedStatus!: number;

  @ApiProperty({ description: 'Shown to the ULB.' })
  @IsString()
  @MaxLength(ADMIN_TEXT_MAX_LENGTH)
  remark!: string;

  @ApiPropertyOptional({
    description: 'Who asked for the action (audit log only). Required when the action asks for it.',
  })
  @IsOptional()
  @IsString()
  @MaxLength(ADMIN_TEXT_MAX_LENGTH)
  requestedBy?: string;
}

/** Most ULBs one bulk request takes; a State-wide preview stays under it (the largest State has fewer SLBs). */
export const ADMIN_BULK_MAX_ITEMS = 1000;

export class AdminFormBulkItemDto {
  @ApiProperty()
  // One spelling per id, so the duplicate check and the service's lookups can't miss an uppercase copy.
  @Transform(({ value }): unknown => (typeof value === 'string' ? value.toLowerCase() : value))
  @IsMongoId()
  ulbId!: string;

  @ApiProperty({ description: 'The status the page showed; a ULB at a different status is skipped.' })
  @IsInt()
  expectedStatus!: number;
}

/** One action, one remark, many ULBs. Lengths are checked against the action's config rules in the service. */
export class AdminFormBulkActionDto {
  @ApiProperty({ enum: ADMIN_FORM_ACTION_TYPES })
  @IsIn(ADMIN_FORM_ACTION_TYPES)
  action!: AdminFormActionType;

  @ApiProperty({ type: [AdminFormBulkItemDto] })
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(ADMIN_BULK_MAX_ITEMS)
  // Null-safe: a non-object item must reach @IsObject's 400, not throw here.
  @ArrayUnique((item: AdminFormBulkItemDto | null | undefined) => item?.ulbId, {
    message: 'Each ULB may appear only once.',
  })
  // @ValidateNested steps into an inner array without checking it, so `[[]]` would otherwise pass.
  @IsObject({ each: true })
  @ValidateNested({ each: true })
  @Type(() => AdminFormBulkItemDto)
  items!: AdminFormBulkItemDto[];

  @ApiProperty({ description: 'Shown to every ULB returned.' })
  @IsString()
  @MaxLength(ADMIN_TEXT_MAX_LENGTH)
  remark!: string;

  @ApiPropertyOptional({
    description: 'Who asked for the action (audit log only). Required when the action asks for it.',
  })
  @IsOptional()
  @IsString()
  @MaxLength(ADMIN_TEXT_MAX_LENGTH)
  requestedBy?: string;
}

export class AdminFormBulkPreviewQueryDto {
  @IsIn(ADMIN_FORM_ACTION_TYPES)
  action!: AdminFormActionType;

  @IsMongoId()
  stateId!: string;
}
