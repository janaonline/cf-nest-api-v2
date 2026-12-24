import { ApiProperty } from '@nestjs/swagger';
import { Transform } from 'class-transformer';
import { ArrayMaxSize, ArrayMinSize, IsArray, IsMongoId } from 'class-validator';
import { PRACTITIONER_LIMITS } from 'src/schemas/user/practitioner-profile.schema';

export class CitiesQueryDto {
  @ApiProperty()
  @IsMongoId({ message: 'Select a State.' })
  stateId!: string;
}

export class UlbsQueryDto {
  @ApiProperty({
    description: 'Comma-separated State ids.',
    example: '5dcf9d7316a06aed41c748dd,5dcf9d7216a06aed41c748dc',
  })
  @Transform(({ value }: { value: unknown }) =>
    typeof value === 'string'
      ? value
          .split(',')
          .map((v) => v.trim())
          .filter(Boolean)
      : value,
  )
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(PRACTITIONER_LIMITS.othersStates.max)
  @IsMongoId({ each: true })
  stateIds!: string[];
}
