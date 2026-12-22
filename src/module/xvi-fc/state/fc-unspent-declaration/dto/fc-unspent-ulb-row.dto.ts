import { IsInt, IsMongoId, IsOptional, Min } from 'class-validator';

/**
 * Yes-branch row input allows only {ulbId, unspentAmount, previousFcUnspentBalance}.
 * Both amounts are optional for drafts, allowing ULB selections to be saved before entering values.
 * A provided unspentAmount must be a whole number \>= 1 and a provided previousFcUnspentBalance \>= 0.
 * Both amounts are required only on final submission.
 */
export class FcUnspentUlbRowInputDto {
  @IsMongoId()
  ulbId!: string;

  // Whole Rupees only — no decimals, matching every other xvi-fc amount field. See
  // FcUnspentAllocationSource/XviFcUnspentStateFormRow.
  @IsOptional()
  @IsInt()
  @Min(1)
  unspentAmount?: number | null;

  // Whole Rupees like unspentAmount, but 0 is allowed (a listed ULB may have no previous FC balance).
  // Never participates in allocationPerc; under NO_UNSPENT_ALLOWED any balance here makes the ULB ineligible.
  @IsOptional()
  @IsInt()
  @Min(0)
  previousFcUnspentBalance?: number | null;
}
