import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import {
  ArrayMaxSize,
  IsArray,
  IsInt,
  IsNotEmpty,
  IsOptional,
  IsString,
  Matches,
  Max,
  Min,
  MaxLength,
} from 'class-validator';
import { MAX_ULB_PAGE_SIZE } from '../property-tax-report.constants';

/** Filters chosen on the Report page. An empty or missing list means "all". */
export class PropertyTaxReportFiltersDto {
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

/** One page of a state's ULBs for the Report table (loaded when a state is expanded). */
export class PropertyTaxReportUlbsDto extends PropertyTaxReportFiltersDto {
  @ApiProperty({ example: 'Andhra Pradesh' })
  @IsString()
  @IsNotEmpty()
  @MaxLength(200)
  state!: string;

  @ApiPropertyOptional({ example: 0, description: 'ULBs to skip' })
  @IsOptional()
  @IsInt()
  @Min(0)
  offset?: number;

  @ApiPropertyOptional({ example: 25, description: `Page size (max ${MAX_ULB_PAGE_SIZE})` })
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(MAX_ULB_PAGE_SIZE)
  limit?: number;
}
