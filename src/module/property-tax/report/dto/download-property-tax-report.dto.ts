import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { ArrayMaxSize, IsArray, IsNotEmpty, IsOptional, IsString, Matches, MaxLength } from 'class-validator';

/** Filters chosen in the Data Hub filter bar. An empty or missing list means "all". */
export class DownloadPropertyTaxReportDto {
  @ApiPropertyOptional({ type: [String], example: ['Andhra Pradesh'], description: 'State names' })
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(50)
  @IsString({ each: true })
  @MaxLength(200, { each: true })
  states?: string[];

  @ApiPropertyOptional({ type: [String], example: ['Rajam Municipality'], description: 'City (ULB) names' })
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(5000)
  @IsString({ each: true })
  @MaxLength(200, { each: true })
  cities?: string[];

  @ApiPropertyOptional({
    type: [String],
    example: ['2024-25'],
    description: 'Financial years; empty means 2017-18 to 2026-27',
  })
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(20)
  @Matches(/^\d{4}-\d{2}$/, { each: true, message: 'years must look like 2024-25' })
  years?: string[];
}

/**
 * The same report, with the filters read from a Dalgo dashboard permalink instead. Only usable once
 * Dalgo's Superset sends its session cookie with SameSite=None; until then the embedded dashboard
 * cannot create permalinks (see dalgo-permalink.service.ts).
 */
export class DownloadPropertyTaxReportFromDashboardDto {
  @ApiProperty({
    description:
      'Key of a Dalgo dashboard permalink (embedded SDK getDashboardPermalink()) holding the selected filters',
    example: 'eQAxqgoz6Ra',
  })
  @IsString()
  @Matches(/^[A-Za-z0-9_-]{1,64}$/, { message: 'permalinkKey is not a valid Dalgo permalink key' })
  permalinkKey!: string;

  @ApiProperty({ description: 'Dalgo guest token the page uses for the embedded dashboard' })
  @IsString()
  @IsNotEmpty()
  @MaxLength(4096)
  guestToken!: string;
}
