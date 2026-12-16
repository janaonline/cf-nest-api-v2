import { IsIn } from 'class-validator';

/** The SO's mark on SFC or GTC of a letter under SO review. PENDING clears it. */
export class DecideMohuaClaimLetterStateFormDto {
  @IsIn(['APPROVED', 'RETURNED', 'PENDING'])
  status!: 'APPROVED' | 'RETURNED' | 'PENDING';
}
