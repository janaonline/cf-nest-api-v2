import { BadRequestException } from '@nestjs/common';
import { ApiProperty } from '@nestjs/swagger';
import { IsBoolean, IsMongoId, IsString, Matches } from 'class-validator';

/**
 * State-wise document exemptions (TS-1398): an ADMIN marks which States' ULBs need not upload a given Audited
 * (formId 30) or Provisional (formId 31) document in a design year. Stored as `exemptStateIds` on that document's
 * formjson `data[]` entry.
 */
export const EXEMPTABLE_FORM_IDS: readonly number[] = [30, 31];

export function assertExemptableForm(formId: number): void {
  if (!EXEMPTABLE_FORM_IDS.includes(formId)) {
    throw new BadRequestException(
      `Document exemptions are only available for forms ${EXEMPTABLE_FORM_IDS.join(', ')}.`,
    );
  }
}

/** One document of the form as the admin screen lists it. */
export interface DocumentExemptionRow {
  key: string;
  label: string;
  required: boolean;
  exemptStateIds: string[];
}

/**
 * Adds or removes ONE State's exemption from one document. One State per call (not the whole list) so two admins
 * changing the same document at once never overwrite each other: the server applies $addToSet / $pull.
 */
export class SetDocumentExemptionDto {
  @ApiProperty({ description: 'The State to exempt, or to stop exempting.' })
  @IsMongoId()
  stateId!: string;

  @ApiProperty({ description: 'true adds the exemption, false removes it.' })
  @IsBoolean()
  exempt!: boolean;

  @ApiProperty({ description: 'The 6-digit admin security PIN (checked against ADMIN_ACTION_PIN_HASH).' })
  @IsString()
  @Matches(/^\d{6}$/, { message: 'Enter the 6-digit security PIN.' })
  pin!: string;
}
