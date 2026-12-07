import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Transform, Type } from 'class-transformer';
import { IsIn, IsInt, IsMongoId, IsOptional, IsString, Max, MaxLength, Min } from 'class-validator';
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
