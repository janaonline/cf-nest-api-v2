import { ApiPropertyOptional } from '@nestjs/swagger';
import { Transform, Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsBoolean,
  IsIn,
  IsInt,
  IsMongoId,
  IsNotEmpty,
  IsOptional,
  IsString,
  Max,
  Min,
  ValidateNested,
} from 'class-validator';
import { AnnualAccountFormStatus } from 'src/schemas/xvi-fc/annual-account.schema';
import {
  XVIFC_DIGITIZABLE_DOC_IDS,
  XVIFC_DIGITIZATION_ENGINES,
  XVIFC_MAX_ENQUEUE_BATCH,
  XVIFC_RESULTS,
} from '../xvifc-digitization/xvifc-digitization.constants';
import type {
  XviFcDigitizationOcrEngine,
  XviFcDigitizationResultValue,
  XviFcDigitizationStatus,
} from '../xvifc-digitization/xvifc-digitization.constants';

const FORM_STATUSES = Object.values(AnnualAccountFormStatus);
const STATUSES = ['not-digitized', 'queued', 'processing', 'digitized', 'failed'] as const;
const SECTION_TYPES = ['audited', 'unaudited'] as const;

/** One id or a list; the query string form (`?stateId=a&stateId=b`) arrives as a string or an array */
const toIdList = ({ value }: { value: unknown }) => {
  if (value === undefined || value === null || value === '') return undefined;
  const list = Array.isArray(value) ? value : String(value).split(',');
  const cleaned = list.map((v) => String(v).trim()).filter(Boolean);
  return cleaned.length ? cleaned : undefined;
};

/** Filters shared by the list and both enqueue endpoints */
export class XviFcDigitizationFilterDto {
  @ApiPropertyOptional({ description: 'Design year id' })
  @IsOptional()
  @IsMongoId()
  yearId?: string;

  @ApiPropertyOptional({ description: 'Document id, e.g. balance-sheet', enum: XVIFC_DIGITIZABLE_DOC_IDS })
  @IsOptional()
  @IsIn(XVIFC_DIGITIZABLE_DOC_IDS)
  docType?: string;

  @ApiPropertyOptional({ enum: SECTION_TYPES })
  @IsOptional()
  @IsIn(SECTION_TYPES)
  sectionType?: 'audited' | 'unaudited';

  @ApiPropertyOptional({ type: [String] })
  @IsOptional()
  @Transform(toIdList, { toClassOnly: true })
  @IsArray()
  @IsMongoId({ each: true })
  stateId?: string[];

  @ApiPropertyOptional({ type: [String] })
  @IsOptional()
  @Transform(toIdList, { toClassOnly: true })
  @IsArray()
  @IsMongoId({ each: true })
  ulbId?: string[];

  @ApiPropertyOptional({
    description: 'Form status of the annual account (xvifc_annualaccounts.form_status)',
    enum: FORM_STATUSES,
  })
  @IsOptional()
  @IsIn(FORM_STATUSES)
  formStatus?: string;

  @ApiPropertyOptional({ enum: STATUSES })
  @IsOptional()
  @IsIn(STATUSES)
  status?: XviFcDigitizationStatus;

  @ApiPropertyOptional({ description: 'Overall result of the digitized file', enum: XVIFC_RESULTS })
  @IsOptional()
  @IsIn(XVIFC_RESULTS)
  result?: XviFcDigitizationResultValue;
}

export class XviFcDigitizationListDto extends XviFcDigitizationFilterDto {
  @ApiPropertyOptional({ description: '1-based page', default: 1 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  page?: number;

  @ApiPropertyOptional({ default: 25 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(500)
  limit?: number;
}

/** Pipeline options both enqueue endpoints accept */
class XviFcDigitizationRunOptionsDto {
  @ApiPropertyOptional({ description: 'Also queue files already digitized (re-digitize)' })
  @IsOptional()
  @IsBoolean()
  redigitize?: boolean;

  @ApiPropertyOptional({ enum: XVIFC_DIGITIZATION_ENGINES, description: 'Omitted = FastAPI default' })
  @IsOptional()
  @IsIn(XVIFC_DIGITIZATION_ENGINES)
  ocrEngine?: XviFcDigitizationOcrEngine;

  @ApiPropertyOptional({ description: 'Gemini accuracy cross-check (default true)' })
  @IsOptional()
  @IsBoolean()
  enableValidation?: boolean;

  @ApiPropertyOptional({ description: 'Arithmetic validation (default true)' })
  @IsOptional()
  @IsBoolean()
  enableArithmeticValidation?: boolean;
}

export class XviFcDigitizationEnqueueByFilterDto extends XviFcDigitizationFilterDto {
  @ApiPropertyOptional()
  @IsOptional()
  @IsBoolean()
  redigitize?: boolean;

  @ApiPropertyOptional({ enum: XVIFC_DIGITIZATION_ENGINES })
  @IsOptional()
  @IsIn(XVIFC_DIGITIZATION_ENGINES)
  ocrEngine?: XviFcDigitizationOcrEngine;

  @ApiPropertyOptional()
  @IsOptional()
  @IsBoolean()
  enableValidation?: boolean;

  @ApiPropertyOptional()
  @IsOptional()
  @IsBoolean()
  enableArithmeticValidation?: boolean;
}

export class XviFcDigitizationItemDto {
  @IsMongoId()
  ulb!: string;

  @IsMongoId()
  yearId!: string;

  @IsIn(SECTION_TYPES)
  sectionType!: 'audited' | 'unaudited';

  @IsString()
  @IsNotEmpty()
  @IsIn(XVIFC_DIGITIZABLE_DOC_IDS)
  docType!: string;
}

export class XviFcDigitizationEnqueueDto extends XviFcDigitizationRunOptionsDto {
  @ApiPropertyOptional({ type: [XviFcDigitizationItemDto], description: 'The rows to digitize' })
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(XVIFC_MAX_ENQUEUE_BATCH)
  @ValidateNested({ each: true })
  @Type(() => XviFcDigitizationItemDto)
  items!: XviFcDigitizationItemDto[];
}

export class XviFcDigitizationUlbsQueryDto {
  @ApiPropertyOptional({ type: [String] })
  @IsOptional()
  @Transform(toIdList, { toClassOnly: true })
  @IsArray()
  @IsMongoId({ each: true })
  stateId?: string[];
}
