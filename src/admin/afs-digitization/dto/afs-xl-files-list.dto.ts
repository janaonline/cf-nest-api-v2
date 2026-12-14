import { ApiPropertyOptional } from '@nestjs/swagger';
import { Transform, Type } from 'class-transformer';
import {
  IsArray,
  IsDateString,
  IsEnum,
  IsIn,
  IsInt,
  IsMongoId,
  IsNumber,
  IsOptional,
  IsString,
  Max,
  Min,
} from 'class-validator';
import { AuditType, DigitizationStatuses, DigitizationV3ErrorTypes } from 'src/schemas/afs/enums';
import { DocumentType } from './digitization-report-query.dto';

export const ARITHMETIC_ASSESSMENTS = ['PASS', 'FAIL', 'NOT_APPLICABLE', 'SKIPPED'];
export const OVERALL_ASSESSMENTS = ['PASS', 'PARTIAL', 'FAIL', 'UNVERIFIED'];

/** Accepts a single value, a comma separated string or an array; empty input becomes undefined. */
const toList = ({ value }: { value: unknown }) => {
  if (value === undefined || value === null || value === '') return undefined;
  const list = Array.isArray(value) ? value : String(value).split(',');
  const cleaned = list.map((v) => String(v).trim()).filter(Boolean);
  return cleaned.length ? cleaned : undefined;
};

/** Filters for the plain `afs_xl_files` list (one row per ULB / year / audit type / doc type). */
export class AfsXlFilesListDto {
  @ApiPropertyOptional({ description: 'Year ObjectIds (multi-select); omitted = every year', isArray: true, type: String })
  @IsOptional()
  @Transform(toList, { toClassOnly: true })
  @IsArray()
  @IsMongoId({ each: true })
  yearId?: string[];

  @ApiPropertyOptional({ description: 'Document types (multi-select); omitted = every type', enum: DocumentType, isArray: true })
  @IsOptional()
  @Transform(toList, { toClassOnly: true })
  @IsArray()
  @IsEnum(DocumentType, { each: true })
  docType?: DocumentType[];

  @ApiPropertyOptional({ description: 'Audit type', enum: AuditType })
  @IsOptional()
  @IsEnum(AuditType)
  auditType?: AuditType;

  @ApiPropertyOptional({
    description: 'Only files where the ULB or AFS upload has this digitization status',
    enum: DigitizationStatuses,
  })
  @IsOptional()
  @IsEnum(DigitizationStatuses)
  digitizationStatus?: DigitizationStatuses;

  @ApiPropertyOptional({
    description: 'Only failed files whose error falls in any of these categories ("other" = none of the named ones)',
    enum: DigitizationV3ErrorTypes,
    isArray: true,
  })
  @IsOptional()
  @Transform(toList, { toClassOnly: true })
  @IsArray()
  @IsEnum(DigitizationV3ErrorTypes, { each: true })
  errorType?: DigitizationV3ErrorTypes[];

  @ApiPropertyOptional({
    description:
      'Which pipeline digitized the file: "new" = v3 (has a v3 version stamp or detected doc types), "old" = a finished file with neither. Omitted = both',
    enum: ['old', 'new'],
  })
  @IsOptional()
  @IsIn(['old', 'new'])
  digitizationFlow?: 'old' | 'new';

  @ApiPropertyOptional({ description: 'Only files digitized (finished) at or after this time (ISO 8601)' })
  @IsOptional()
  @IsDateString()
  digitizedFrom?: string;

  @ApiPropertyOptional({ description: 'Only files digitized (finished) at or before this time (ISO 8601)' })
  @IsOptional()
  @IsDateString()
  digitizedTo?: string;

  @ApiPropertyOptional({ description: 'FastAPI job id (exact)' })
  @IsOptional()
  @IsString()
  @Transform(({ value }) => (typeof value === 'string' ? value.trim() || undefined : value))
  jobId?: string;

  @ApiPropertyOptional({ description: 'Enqueue batch id (exact)' })
  @IsOptional()
  @IsString()
  @Transform(({ value }) => (typeof value === 'string' ? value.trim() || undefined : value))
  batchId?: string;

  @ApiPropertyOptional({ description: 'Part of the PDF file name (case-insensitive)' })
  @IsOptional()
  @IsString()
  @Transform(({ value }) => (typeof value === 'string' ? value.trim() || undefined : value))
  filename?: string;

  @ApiPropertyOptional({ description: 'Minimum Gemini accuracy score (0-100)' })
  @IsOptional()
  @Type(() => Number)
  @IsNumber()
  @Min(0)
  @Max(100)
  accuracyMin?: number;

  @ApiPropertyOptional({ description: 'Maximum Gemini accuracy score (0-100)' })
  @IsOptional()
  @Type(() => Number)
  @IsNumber()
  @Min(0)
  @Max(100)
  accuracyMax?: number;

  @ApiPropertyOptional({ description: 'Minimum OCR confidence score (0-100)' })
  @IsOptional()
  @Type(() => Number)
  @IsNumber()
  @Min(0)
  @Max(100)
  confidenceMin?: number;

  @ApiPropertyOptional({ description: 'Maximum OCR confidence score (0-100)' })
  @IsOptional()
  @Type(() => Number)
  @IsNumber()
  @Min(0)
  @Max(100)
  confidenceMax?: number;

  @ApiPropertyOptional({ description: 'Arithmetic assessment (multi-select)', enum: ARITHMETIC_ASSESSMENTS, isArray: true })
  @IsOptional()
  @Transform(toList, { toClassOnly: true })
  @IsArray()
  @IsIn(ARITHMETIC_ASSESSMENTS, { each: true })
  arithmeticAssessment?: string[];

  @ApiPropertyOptional({ description: 'Overall assessment (multi-select)', enum: OVERALL_ASSESSMENTS, isArray: true })
  @IsOptional()
  @Transform(toList, { toClassOnly: true })
  @IsArray()
  @IsIn(OVERALL_ASSESSMENTS, { each: true })
  overallAssessment?: string[];

  @ApiPropertyOptional({ description: 'Page number (1-based)', default: 1 })
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @IsOptional()
  page: number = 1;

  @ApiPropertyOptional({ description: 'Page size (max 200)', default: 10 })
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(200)
  @IsOptional()
  limit: number = 10;
}
