import { ApiPropertyOptional } from '@nestjs/swagger';
import { IsOptional, Matches } from 'class-validator';

export class UploadStatusQueryDto {
  @ApiPropertyOptional({ example: '2024-25', description: 'Limit the grid to one financial year.' })
  @IsOptional()
  @Matches(/^\d{4}-\d{2}$/, { message: 'yearCode must look like 2024-25.' })
  yearCode?: string;
}
