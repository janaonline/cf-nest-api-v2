import { ApiPropertyOptional } from '@nestjs/swagger';
import { Transform, Type } from 'class-transformer';
import { IsArray, IsEnum, IsInt, IsMongoId, IsOptional, Max, Min } from 'class-validator';
import { AuditType, DigitizationStatuses } from 'src/schemas/afs/enums';
import { DocumentType } from './digitization-report-query.dto';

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
