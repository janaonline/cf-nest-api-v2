import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { IsInt, IsNotEmpty, IsOptional, IsString, Min } from 'class-validator';

export class SubmitClaimLetterDto {
  // The final PDF the State reviewed (GET :claimLetterId/final-pdf `sourceKey`); stale -> 409.
  @ApiProperty()
  @IsString()
  @IsNotEmpty()
  finalPdfSourceKey!: string;

  // How many ULBs in no letter the State was warned about; only read while formjson 26 `meta.lastLetterNeedsAllUlbs`
  // is false, and more left out than this is a 409 (ADR 0010).
  @ApiPropertyOptional()
  @IsOptional()
  @IsInt()
  @Min(0)
  confirmedUlbsLeftOut?: number;
}
