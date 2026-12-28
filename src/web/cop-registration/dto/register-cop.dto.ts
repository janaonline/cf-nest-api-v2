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
  OTHER_AREA,
  PRACTITIONER_AREA_VALUES,
  PRACTITIONER_LIMITS as L,
  PRACTITIONER_QUALIFICATIONS,
  PractitionerQualification,
  QUALIFICATION_FOLLOW_UP,
} from 'src/schemas/user/practitioner-profile.schema';

export const trim = ({ value }: { value: unknown }) => (typeof value === 'string' ? value.trim() : value);
const trimLower = ({ value }: { value: unknown }) => (typeof value === 'string' ? value.trim().toLowerCase() : value);
const digitsOnly = ({ value }: { value: unknown }) => (typeof value === 'string' ? value.replace(/\s/g, '') : value);
// Only a number or a non-blank numeric string becomes a number. "" and booleans are left as they are
// (a plain Number() conversion would turn "" and false into 0, and true into 1) so IsInt rejects them.
const years = ({ value }: { value: unknown }) =>
  typeof value === 'string' && value.trim() !== '' ? Number(value) : value;

export const MOBILE_REGEX = /^[6-9]\d{9}$/;
/** verifyMobileOtp / verifyEmailOtp return randomBytes(24) as hex. */
export const VERIFICATION_TOKEN_REGEX = /^[0-9a-f]{48}$/;
/** Letters (any script), spaces, dot, apostrophe and hyphen. */
const NAME_REGEX = /^[\p{L}\p{M} .'-]+$/u;

const followUp = (o: RegisterCopDto) => QUALIFICATION_FOLLOW_UP[o.qualification as PractitionerQualification];

/** Step 1: Register. Every valid answer set is accepted (0 years of experience too); the years are saved for MoHUA. */
export class RegisterCopDto {
  // ── General Information ──
  @ApiProperty({ example: 'Asha Rao', minLength: L.name.min, maxLength: L.name.max })
  @Transform(trim)
  @IsString()
  @Length(L.name.min, L.name.max, { message: `Enter your full name (${L.name.min} to ${L.name.max} characters).` })
  @Matches(NAME_REGEX, { message: 'Use only letters, spaces, full stops, apostrophes and hyphens in your name.' })
  name!: string;

  @ApiProperty({ enum: PRACTITIONER_QUALIFICATIONS })
  @IsIn(PRACTITIONER_QUALIFICATIONS, { message: 'Select your qualification.' })
  qualification!: string;

  @ApiPropertyOptional({ description: 'Required, 6 digits, only for a Chartered Accountant.', example: '012345' })
  @ValidateIf((o: RegisterCopDto) => o.qualification === CHARTERED_ACCOUNTANT)
  @Transform(digitsOnly)
  @IsString({ message: 'Enter your 6-digit ICAI membership number.' })
  @Matches(ICAI_MEMBERSHIP_NO_REGEX, { message: 'Enter your 6-digit ICAI membership number.' })
  icaiMembershipNo?: string;

  @ApiPropertyOptional({
    description:
      'Highest educational qualification (Public Finance Consultant; Economics, Commerce, … Graduate) or ' +
      'highest/last held designation (Retired Government Officer). Ignored otherwise.',
  })
  @ValidateIf((o: RegisterCopDto) => !!followUp(o))
  @Transform(trim)
  @IsString({ message: 'Answer this question.' })
  @Length(L.qualificationDetail.min, L.qualificationDetail.max, { message: 'Answer this question.' })
  qualificationDetail?: string;

  @ApiPropertyOptional({ description: 'Awarding university/institution, for the education follow-up only.' })
  @ValidateIf((o: RegisterCopDto) => followUp(o) === 'EDUCATION')
  @Transform(trim)
  @IsString({ message: 'Enter the name of the university or institution.' })
  @Length(L.institution.min, L.institution.max, { message: 'Enter the name of the university or institution.' })
  institution?: string;

  @ApiPropertyOptional({ maxLength: L.firm.max })
  @IsOptional()
  @Transform(trim)
  @IsString()
  @MaxLength(L.firm.max)
  firm?: string;

  @ApiProperty({ description: 'State _id, from GET cop-registration/options.' })
  @IsMongoId({ message: 'Select a State.' })
  stateId!: string;

  @ApiProperty({ description: 'One of GET cop-registration/cities?stateId= for that State.' })
  @Transform(trim)
  @IsString({ message: 'Select a city.' })
  @Length(1, L.city.max, { message: 'Select a city.' })
  city!: string;

  // ── Professional Background ──
  @ApiProperty({ enum: PRACTITIONER_AREA_VALUES, isArray: true })
  @IsArray()
  @ArrayMinSize(1, { message: 'Select at least one area of expertise.' })
  @ArrayUnique()
  @IsIn(PRACTITIONER_AREA_VALUES, { each: true })
  expertise!: string[];

  @ApiPropertyOptional({ description: 'Required when expertise includes "Other".' })
  @ValidateIf((o: RegisterCopDto) => Array.isArray(o.expertise) && o.expertise.includes(OTHER_AREA))
  @Transform(trim)
  @IsString({ message: 'Specify the other area of expertise.' })
  @Length(L.areasOther.min, L.areasOther.max, { message: 'Specify the other area of expertise.' })
  expertiseOther?: string;

  @ApiProperty({ minimum: 0, maximum: L.yearsOfExperience.max })
  @Transform(years)
  @IsInt({ message: 'Enter a whole number from 0 to 60.' })
  @Min(0, { message: 'Enter a number from 0 to 60.' })
  @Max(L.yearsOfExperience.max, { message: 'Enter a number from 0 to 60.' })
  yearsOfExperience!: number;

  @ApiProperty({ minimum: 0, maximum: L.yearsOfExperience.max, description: 'Cannot be more than yearsOfExperience.' })
  @Transform(years)
  @IsInt({ message: 'Enter a whole number from 0 to 60.' })
  @Min(0, { message: 'Enter a number from 0 to 60.' })
  @Max(L.yearsOfExperience.max, { message: 'Enter a number from 0 to 60.' })
  ulbYearsOfExperience!: number;

  // ── Contact Details ──
  @ApiProperty({ example: '9876543210', description: 'Must have passed the mobile-verify OTP.' })
  @Transform(digitsOnly)
  @Matches(MOBILE_REGEX, { message: 'Enter a 10-digit mobile number.' })
  mobile!: string;

  @ApiProperty({ example: 'asha@example.com', description: 'Must have passed the email-verify OTP.' })
  @Transform(trimLower)
  @IsEmail({}, { message: 'Enter a valid email address.' })
  @MaxLength(L.email.max)
  email!: string;

  @ApiProperty({ example: true, description: 'Signed-in ULB, State DMA and MoHUA users may see the contacts.' })
  @Equals(true, { message: 'Agree to show your contact details, or the list cannot include you.' })
  displayConsent!: boolean;

  @ApiProperty({ example: true, description: 'We may store the information and contact the person later.' })
  @Equals(true, { message: 'Agree to this so that we can save your registration.' })
  storeConsent!: boolean;

  @ApiProperty({ description: 'Version of the consent wording shown (GET options consent.version).' })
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
