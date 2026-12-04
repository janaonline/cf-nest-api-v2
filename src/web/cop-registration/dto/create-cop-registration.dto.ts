import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Transform } from 'class-transformer';
import {
  ArrayMinSize,
  ArrayUnique,
  Equals,
  IsArray,
  IsEmail,
  IsIn,
  IsInt,
  IsMongoId,
  IsOptional,
  IsString,
  Length,
  Matches,
  Max,
  MaxLength,
  Min,
  ValidateIf,
} from 'class-validator';
import {
  CHARTERED_ACCOUNTANT,
  ICAI_MEMBERSHIP_NO_REGEX,
  OTHER_QUALIFICATION,
  PRACTITIONER_EXPERTISE,
  PRACTITIONER_LIMITS as L,
  PRACTITIONER_QUALIFICATIONS,
} from 'src/schemas/user/practitioner-profile.schema';

const trim = ({ value }: { value: unknown }) => (typeof value === 'string' ? value.trim() : value);
const trimLower = ({ value }: { value: unknown }) => (typeof value === 'string' ? value.trim().toLowerCase() : value);
const stripSpaces = ({ value }: { value: unknown }) => (typeof value === 'string' ? value.replace(/\s/g, '') : value);

export const MOBILE_REGEX = /^[6-9]\d{9}$/;
/** verifyMobileOtp / verifyEmailOtp return randomBytes(24) as hex. */
export const VERIFICATION_TOKEN_REGEX = /^[0-9a-f]{48}$/;
/** Letters (any script), spaces, dot, apostrophe and hyphen. */
const NAME_REGEX = /^[\p{L}\p{M} .'-]+$/u;

export class CreateCopRegistrationDto {
  @ApiProperty({ example: 'Asha Rao', minLength: L.name.min, maxLength: L.name.max })
  @Transform(trim)
  @IsString()
  @Length(L.name.min, L.name.max, { message: `Enter your full name (${L.name.min} to ${L.name.max} characters).` })
  @Matches(NAME_REGEX, { message: 'Use only letters, spaces, full stops, apostrophes and hyphens in your name.' })
  name!: string;

  @ApiProperty({ enum: PRACTITIONER_QUALIFICATIONS })
  @IsIn(PRACTITIONER_QUALIFICATIONS, { message: 'Select your qualification.' })
  qualification!: string;

  @ApiPropertyOptional({
    description: 'Required when qualification is "Other" (what it is); ignored otherwise.',
    maxLength: L.qualificationOther.max,
  })
  @ValidateIf((o: CreateCopRegistrationDto) => o.qualification === OTHER_QUALIFICATION)
  @Transform(trim)
  @IsString({ message: 'Enter your qualification.' })
  @Length(L.qualificationOther.min, L.qualificationOther.max, {
    message: `Enter your qualification (${L.qualificationOther.min} to ${L.qualificationOther.max} characters).`,
  })
  qualificationOther?: string;

  @ApiPropertyOptional({ description: 'Required, 6 digits, only for a Chartered Accountant.', example: '012345' })
  @ValidateIf((o: CreateCopRegistrationDto) => o.qualification === CHARTERED_ACCOUNTANT)
  @Transform(stripSpaces)
  @IsString({ message: 'Enter your 6-digit ICAI membership number.' })
  @Matches(ICAI_MEMBERSHIP_NO_REGEX, { message: 'Enter your 6-digit ICAI membership number.' })
  icaiMembershipNo?: string;

  @ApiPropertyOptional({ maxLength: L.firm.max })
  @IsOptional()
  @Transform(trim)
  @IsString()
  @MaxLength(L.firm.max)
  firm?: string;

  @ApiProperty({ description: 'State _id, from GET cop-registration/options.' })
  @IsMongoId({ message: 'Select a State.' })
  stateId!: string;

  @ApiProperty({ example: 'Pune', minLength: L.city.min, maxLength: L.city.max })
  @Transform(trim)
  @IsString()
  @Length(L.city.min, L.city.max, { message: 'Enter a city.' })
  city!: string;

  @ApiProperty({ enum: PRACTITIONER_EXPERTISE, isArray: true })
  @IsArray()
  @ArrayMinSize(1, { message: 'Select at least one area of expertise.' })
  @ArrayUnique()
  @IsIn(PRACTITIONER_EXPERTISE, { each: true })
  expertise!: string[];

  @ApiProperty({ minimum: L.yearsOfExperience.min, maximum: L.yearsOfExperience.max })
  // Only a number or a non-blank numeric string becomes a number. "" and booleans are left as they are
  // (a plain Number() conversion would turn "" and false into 0, and true into 1) so IsInt rejects them.
  @Transform(({ value }: { value: unknown }) =>
    typeof value === 'string' && value.trim() !== '' ? Number(value) : value,
  )
  @IsInt({ message: 'Enter a whole number from 0 to 60.' })
  @Min(L.yearsOfExperience.min, { message: 'Enter a number from 0 to 60.' })
  @Max(L.yearsOfExperience.max, { message: 'Enter a number from 0 to 60.' })
  yearsOfExperience!: number;

  @ApiProperty({ example: 'Pune MC, Pimpri-Chinchwad MC', maxLength: L.ulbsWorkedWith.max })
  @Transform(trim)
  @IsString()
  @Length(L.ulbsWorkedWith.min, L.ulbsWorkedWith.max, { message: 'Name at least one ULB.' })
  ulbsWorkedWith!: string;

  @ApiProperty({ minLength: L.workDescription.min, maxLength: L.workDescription.max })
  @Transform(trim)
  @IsString()
  @Length(L.workDescription.min, L.workDescription.max, {
    message: `Describe your work with ULBs in ${L.workDescription.min} to ${L.workDescription.max} characters.`,
  })
  workDescription!: string;

  @ApiProperty({ example: '9876543210', description: 'Must have passed the mobile-verify OTP.' })
  @Transform(stripSpaces)
  @Matches(MOBILE_REGEX, { message: 'Enter a 10-digit mobile number.' })
  mobile!: string;

  @ApiProperty({ example: 'asha@example.com', description: 'Must have passed the email-verify OTP.' })
  @Transform(trimLower)
  @IsEmail({}, { message: 'Enter a valid email address.' })
  @MaxLength(L.email.max)
  email!: string;

  @ApiProperty({ example: true })
  @Equals(true, { message: 'Agree to show your contact details, or the list cannot include you.' })
  consent!: boolean;

  @ApiProperty({
    description:
      'Version of the consent wording the person saw (GET cop-registration/options consent.version). Must equal ' +
      'the current version, else 400 COP_CONSENT_CHANGED; it is saved with the registration.',
    example: '2026-12-02',
  })
  @IsString()
  @MaxLength(50)
  consentVersion!: string;

  @ApiProperty({ description: 'The verificationToken auth/verifyMobileOtp returned for this mobile number.' })
  @Matches(VERIFICATION_TOKEN_REGEX, { message: 'Verify your mobile number with the OTP.' })
  mobileVerificationToken!: string;

  @ApiProperty({ description: 'The verificationToken auth/verifyEmailOtp returned for this email address.' })
  @Matches(VERIFICATION_TOKEN_REGEX, { message: 'Verify your email address with the OTP.' })
  emailVerificationToken!: string;
}
