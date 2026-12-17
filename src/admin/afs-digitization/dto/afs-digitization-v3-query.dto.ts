import { ApiPropertyOptional } from '@nestjs/swagger';
import { Transform } from 'class-transformer';
import { IsArray, IsBoolean, IsDateString, IsEnum, IsIn, IsOptional } from 'class-validator';
import { DigitizationV3ErrorTypes, DigitizationV3Statuses } from 'src/schemas/afs/enums';
import { AFS_DIGITIZATION_V3_OCR_ENGINES } from '../digitization-v3/afs-digitization-v3.constants';
import type { AfsDigitizationV3OcrEngine } from '../digitization-v3/afs-digitization-v3.constants';
import { DigitizationReportQueryDto } from './digitization-report-query.dto';

/**
 * Same ULB / state / year / docType / auditType filters as the AFS dashboard, plus
 * filters on the v3 digitization result written by the AFS digitization v3 queue.
 */
export class AfsDigitizationV3QueryDto extends DigitizationReportQueryDto {
  @ApiPropertyOptional({ description: 'Filter by v3 digitization status', enum: DigitizationV3Statuses })
  @IsOptional()
  @IsEnum(DigitizationV3Statuses)
  digitizationV3Status?: DigitizationV3Statuses;

  @ApiPropertyOptional({
    description:
      'Only failed files whose error message falls in any of these categories ("other" = none of the named ones)',
    enum: DigitizationV3ErrorTypes,
    isArray: true,
  })
  @IsOptional()
  @Transform(
    ({ value }) => {
      if (value === undefined || value === null || value === '') return undefined;
      const list = Array.isArray(value) ? value : String(value).split(',');
      const cleaned = list.map((v) => String(v).trim()).filter(Boolean);
      return cleaned.length ? cleaned : undefined;
    },
    { toClassOnly: true },
  )
  @IsArray()
  @IsEnum(DigitizationV3ErrorTypes, { each: true })
  errorType?: DigitizationV3ErrorTypes[];

  @ApiPropertyOptional({ description: 'Only files containing more than one doc type (true) or exactly one (false)' })
  @IsOptional()
  @IsBoolean()
  isConsolidated?: boolean;

  @ApiPropertyOptional({ description: 'Only files whose contents differ from the uploaded doc type (true) or match (false)' })
  @IsOptional()
  @IsBoolean()
  isMismatch?: boolean;

  @ApiPropertyOptional({
    description: 'Only unique files (not a copy of an earlier slot) or only duplicate copies. Omitted = all',
    enum: ['all', 'unique', 'duplicate'],
  })
  @IsOptional()
  @IsIn(['all', 'unique', 'duplicate'])
  duplicate?: 'all' | 'unique' | 'duplicate';

  @ApiPropertyOptional({ description: 'Only ULBs with an uploaded PDF (true) or without one (false)' })
  @IsOptional()
  @IsBoolean()
  hasPdf?: boolean;

  @ApiPropertyOptional({
    description: 'ULB active flag: only active ULBs (default), only inactive ones, or all',
    enum: ['active', 'inactive', 'all'],
  })
  @IsOptional()
  @IsIn(['active', 'inactive', 'all'])
  ulbStatus?: 'active' | 'inactive' | 'all';

  @ApiPropertyOptional({
    description:
      'Enqueue endpoints only: also queue files v3 has already digitized (re-digitize). Files already queued / processing are still skipped',
  })
  @IsOptional()
  @IsBoolean()
  redigitize?: boolean;

  @ApiPropertyOptional({
    description: 'Enqueue endpoints only: OCR engine FastAPI uses for the queued files. Omitted = FastAPI default',
    enum: AFS_DIGITIZATION_V3_OCR_ENGINES,
  })
  @IsOptional()
  @IsIn(AFS_DIGITIZATION_V3_OCR_ENGINES)
  ocrEngine?: AfsDigitizationV3OcrEngine;

  @ApiPropertyOptional({ description: 'Enqueue endpoints only: Gemini accuracy cross-check against the PDF (default true)' })
  @IsOptional()
  @IsBoolean()
  enableValidation?: boolean;

  @ApiPropertyOptional({ description: 'Enqueue endpoints only: arithmetic validation (default true)' })
  @IsOptional()
  @IsBoolean()
  enableArithmeticValidation?: boolean;

  @ApiPropertyOptional({ description: 'Enqueue endpoints only: document classification (default true)' })
  @IsOptional()
  @IsBoolean()
  enableDocumentClassification?: boolean;

  @ApiPropertyOptional({ description: 'Only files digitized at or after this time (ISO 8601)' })
  @IsOptional()
  @IsDateString()
  digitizedFrom?: string;

  @ApiPropertyOptional({ description: 'Only files digitized at or before this time (ISO 8601)' })
  @IsOptional()
  @IsDateString()
  digitizedTo?: string;

  @ApiPropertyOptional({ description: 'Column to sort by; rows with no value come last', enum: ['digitizedAt', 'pages'] })
  @IsOptional()
  @IsIn(['digitizedAt', 'pages'])
  sortColumn?: 'digitizedAt' | 'pages';

  @ApiPropertyOptional({ description: 'Sort direction (default desc)', enum: ['asc', 'desc'] })
  @IsOptional()
  @IsIn(['asc', 'desc'])
  sortDirection?: 'asc' | 'desc';
}
