import { IsBoolean, IsNotEmpty, IsOptional, IsString, MaxLength } from 'class-validator';

/** Shared by every PMU review controller's reject-form endpoint. */
export class RejectPmuFormDto {
  @IsString()
  @IsNotEmpty()
  @MaxLength(1000, { message: 'Remarks must not exceed 1000 characters.' })
  rejectionRemarks!: string;

  /** TS-1490: also mark the form ineligible, so every ULB of the State sees the remark on its Conditions page. */
  @IsOptional()
  @IsBoolean()
  markIneligible?: boolean;
}
