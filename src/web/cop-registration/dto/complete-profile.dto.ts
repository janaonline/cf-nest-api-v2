import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Transform, Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayUnique,
  IsArray,
  IsIn,
  IsMongoId,
  IsOptional,
  IsString,
  Matches,
  MaxLength,
  ValidateNested,
} from 'class-validator';
import {
  PRACTITIONER_AREA_VALUES,
  PRACTITIONER_ENGAGEMENTS,
  PRACTITIONER_LIMITS as L,
  WORK_BLOCK_SLOTS,
} from 'src/schemas/user/practitioner-profile.schema';
import { PROFILE_LINK_TOKEN_REGEX } from '../cop-profile-link.util';
import { trim } from './register-cop.dto';

/**
 * One "Details of Work with ULBs" block as sent. Every field is optional here: which ones a block needs
 * (State 1 complete; an optional block only once something is filled in) is checked by the service, so the
 * error can name the block's field.
 */
export class WorkBlockDto {
  @ApiProperty({ enum: WORK_BLOCK_SLOTS })
  @IsIn(WORK_BLOCK_SLOTS)
  slot!: string;

  @ApiProperty({ description: 'One State for STATE_1/2/3; one or more for OTHERS.' })
  @IsArray()
  @ArrayUnique()
  @ArrayMaxSize(L.othersStates.max)
  @IsMongoId({ each: true })
  stateIds!: string[];

  @ApiProperty()
  @IsArray()
  @ArrayUnique()
  @ArrayMaxSize(L.workBlockUlbs.max)
  @IsMongoId({ each: true })
  ulbIds!: string[];

  @ApiProperty({ enum: PRACTITIONER_AREA_VALUES, isArray: true })
  @IsArray()
  @ArrayUnique()
  @IsIn(PRACTITIONER_AREA_VALUES, { each: true })
  areas!: string[];

  @ApiPropertyOptional()
  @IsOptional()
  @Transform(trim)
  @IsString()
  @MaxLength(L.areasOther.max)
  areasOther?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @Transform(trim)
  @IsString()
  @MaxLength(L.workDescription.max, { message: `Use at most ${L.workDescription.max} characters.` })
  description?: string;
}

/** Step 2: Complete your profile (sent as JSON in the multipart `data` field, with an optional `cv` PDF). */
export class CompleteProfileDto {
  @ApiProperty({ description: 'The token from Step 1 or from the emailed link.' })
  @Matches(PROFILE_LINK_TOKEN_REGEX, { message: 'This link is not valid.' })
  token!: string;

  @ApiProperty({ type: [WorkBlockDto] })
  @IsArray()
  @ArrayMaxSize(WORK_BLOCK_SLOTS.length)
  @ValidateNested({ each: true })
  @Type(() => WorkBlockDto)
  workBlocks!: WorkBlockDto[];

  @ApiPropertyOptional({ enum: PRACTITIONER_ENGAGEMENTS })
  @IsOptional()
  @IsIn(PRACTITIONER_ENGAGEMENTS)
  engagement?: string;

  @ApiPropertyOptional({ example: 'https://www.linkedin.com/in/your-name' })
  @IsOptional()
  @Transform(trim)
  @IsString()
  @MaxLength(L.linkedin.max)
  @Matches(/^(https?:\/\/)?([a-z0-9-]+\.)*linkedin\.com\/\S+$/i, {
    message: 'Enter a LinkedIn link, for example https://www.linkedin.com/in/your-name',
  })
  linkedin?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @Transform(trim)
  @IsString()
  @MaxLength(L.note.max, { message: `Use at most ${L.note.max} characters.` })
  note?: string;
}

/** The multipart body of POST cop-registration/profile: `data` is CompleteProfileDto as JSON. */
export class CompleteProfileMultipartDto {
  @ApiProperty({ description: 'CompleteProfileDto as a JSON string.' })
  @IsString()
  data!: string;
}

export class ProfileTokenDto {
  @ApiProperty()
  @Matches(PROFILE_LINK_TOKEN_REGEX, { message: 'This link is not valid.' })
  token!: string;
}
