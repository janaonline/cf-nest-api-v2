import { ApiProperty } from '@nestjs/swagger';
import { Transform } from 'class-transformer';
import { IsEmail, IsNotEmpty, IsString, Length, Matches, MaxLength } from 'class-validator';
import {
  PFMS_CODE_MAX_LENGTH,
  toUpperNoSpaces,
} from 'src/module/xvi-fc/ulb/bank-account/dto/submit-xvi-fc-bank-account.dto';

const trim = ({ value }: { value: unknown }) => (typeof value === 'string' ? value.trim() : value);
const trimLower = ({ value }: { value: unknown }) => (typeof value === 'string' ? value.trim().toLowerCase() : value);

export const DEPARTMENT_NAME_LENGTH = { min: 3, max: 200 } as const;
export const DEPARTMENT_ADDRESS_LENGTH = { min: 5, max: 500 } as const;
export const DEPARTMENT_EMAIL_MAX_LENGTH = 254;
/** Letters and digits only, after upper-casing and removing spaces (e.g. "ap 9990" -> "AP9990"). */
export const SLS_CODE_REGEX = /^[A-Z0-9]+$/;

export class SaveStateDepartmentDto {
  @ApiProperty({ example: 'Municipal Administration & Urban Development Department' })
  @Transform(trim)
  @IsString()
  @IsNotEmpty({ message: 'Department Name is required.' })
  @Length(DEPARTMENT_NAME_LENGTH.min, DEPARTMENT_NAME_LENGTH.max, {
    message: `Department Name must be ${DEPARTMENT_NAME_LENGTH.min}-${DEPARTMENT_NAME_LENGTH.max} characters.`,
  })
  departmentName!: string;

  @ApiProperty({ example: 'dma@ap.gov.in' })
  @Transform(trimLower)
  @IsString()
  @IsNotEmpty({ message: 'Email ID is required.' })
  @MaxLength(DEPARTMENT_EMAIL_MAX_LENGTH)
  @IsEmail({}, { message: 'Enter a valid Email ID.' })
  departmentEmail!: string;

  @ApiProperty({ example: 'Office address as it appears on the letterhead' })
  @Transform(trim)
  @IsString()
  @IsNotEmpty({ message: 'Office Address is required.' })
  @Length(DEPARTMENT_ADDRESS_LENGTH.min, DEPARTMENT_ADDRESS_LENGTH.max, {
    message: `Office Address must be ${DEPARTMENT_ADDRESS_LENGTH.min}-${DEPARTMENT_ADDRESS_LENGTH.max} characters.`,
  })
  departmentAddress!: string;
}

export class SaveStatePfmsDto {
  @ApiProperty({ example: 'AP9990', description: 'Saved upper case with spaces removed.' })
  @Transform(({ value }) => toUpperNoSpaces(value))
  @IsString()
  @IsNotEmpty({ message: 'SLS Code is required.' })
  @MaxLength(PFMS_CODE_MAX_LENGTH)
  @Matches(SLS_CODE_REGEX, { message: 'SLS Code can have only letters and digits.' })
  slsCode!: string;
}
