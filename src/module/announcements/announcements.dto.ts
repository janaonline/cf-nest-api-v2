import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { IsIn, IsOptional, IsString } from 'class-validator';
import { PaginationDto } from 'src/common/dto/pagination.dto';
import { ANNOUNCEMENT_AUDIENCES, type AnnouncementAudience } from 'src/schemas/announcement/announcement.schema';
import { ANNOUNCEMENT_STATUSES, type AnnouncementStatus } from './announcements.constants';

export class ListAnnouncementsDto extends PaginationDto {
  @ApiPropertyOptional({ enum: ANNOUNCEMENT_AUDIENCES })
  @IsOptional()
  @IsIn(ANNOUNCEMENT_AUDIENCES)
  audience?: AnnouncementAudience;

  @ApiPropertyOptional({
    enum: [...ANNOUNCEMENT_STATUSES, 'ALL'],
    default: 'ACTIVE',
    description: 'MoHUA only. Every other user always gets active announcements.',
  })
  @IsOptional()
  @IsIn([...ANNOUNCEMENT_STATUSES, 'ALL'])
  status: AnnouncementStatus | 'ALL' = 'ACTIVE';

  @ApiPropertyOptional({
    description:
      'Announcement id from a link: returns the page that holds it instead of `page`, if the user can see it',
  })
  @IsOptional()
  @IsString()
  open?: string;
}

/** Multipart body of POST announcements; the PDF comes beside it as `file`. */
export class PublishAnnouncementDto {
  @ApiProperty({
    description:
      'JSON string: { title, message, audience: EVERYONE|ROLES|STATES, roles?: (ULB|STATE|PARTNER)[], ' +
      'states?: stateId[], expiryDate: "YYYY-MM-DD" | null }',
  })
  @IsString()
  data!: string;

  @ApiPropertyOptional({ type: 'string', format: 'binary', description: 'Optional PDF, up to 5 MB' })
  @IsOptional()
  file?: unknown;
}
