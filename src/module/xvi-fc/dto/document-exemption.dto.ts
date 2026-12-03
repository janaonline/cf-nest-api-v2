import { BadRequestException } from '@nestjs/common';
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import { IsBoolean, IsMongoId, IsOptional, IsString, Matches, ValidateNested } from 'class-validator';
import { XviFcFileRefDto } from '../common/dto/xvi-fc-file-ref.dto';

/**
 * State-wise document exemptions (TS-1398): an ADMIN marks which States' ULBs need not upload a given Audited
 * (formId 30) or Provisional (formId 31) document in a design year. Stored as `exemptStateIds` on that document's
 * formjson `data[]` entry.
 */
export const EXEMPTABLE_FORM_IDS: readonly number[] = [30, 31];

/** The approval letter attached to an exemption: one PDF, at most 5 MB. */
export const EXEMPTION_LETTER_MAX_SIZE_KB = 5 * 1024;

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
  /** The approval letter of each exempt State that has one, keyed by State id; `url` is a short-lived signed link. */
  letters: Record<string, { name: string; url: string; sizeKb: number }>;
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

  @ApiPropertyOptional({
    description: "MoHUA's approval letter (PDF, max 5 MB), already uploaded via POST file/signed-url. Required to add.",
    type: XviFcFileRefDto,
  })
  @IsOptional()
  @ValidateNested()
  @Type(() => XviFcFileRefDto)
  letter?: XviFcFileRefDto;
}
