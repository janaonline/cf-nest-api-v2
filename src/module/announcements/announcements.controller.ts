import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  Post,
  Query,
  UploadedFile,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { ApiBearerAuth, ApiConsumes, ApiOperation, ApiResponse, ApiTags } from '@nestjs/swagger';
import { ParseObjectIdPipe } from 'src/common/pipes/parse-object-id.pipe';
import type { AuthUser } from 'src/module/auth/auth-user.interface';
import { CurrentUser } from 'src/module/auth/decorators/current-user.decorator';
import { Permission } from 'src/module/auth/enum/roles-xvi-fc.enum';
import { PermissionGuard } from 'src/module/auth/permission.guard';
import { RequirePermissions } from 'src/module/auth/require-permissions.decorator';
import { ANNOUNCEMENT_LIMITS } from './announcements.constants';
import { ListAnnouncementsDto, PublishAnnouncementDto } from './announcements.dto';
import { AnnouncementsService, type UploadedPdf } from './announcements.service';

/** MoHUA Announcements (TS-1458): every signed-in user reads those meant for them; a MoHUA Viewer writes. */
@ApiTags('Announcements')
@ApiBearerAuth()
@Controller('announcements')
@UseGuards(PermissionGuard)
export class AnnouncementsController {
  constructor(private readonly service: AnnouncementsService) {}

  @Get('latest')
  @ApiOperation({ summary: 'Home page card: the 5 newest active announcements for the user (counts as a view)' })
  latest(@CurrentUser() user: AuthUser) {
    return this.service.latest(user);
  }

  @Get()
  @ApiOperation({ summary: 'Announcements page, newest first (counts as a view). Writers also get viewsByState' })
  list(@Query() query: ListAnnouncementsDto, @CurrentUser() user: AuthUser) {
    return this.service.list(query, user);
  }

  @Post()
  @RequirePermissions(Permission.WRITE_ANNOUNCEMENTS)
  @UseInterceptors(FileInterceptor('file', { limits: { fileSize: ANNOUNCEMENT_LIMITS.fileBytes, files: 1 } }))
  @ApiConsumes('multipart/form-data')
  @ApiOperation({ summary: 'Publish an announcement. MoHUA Viewer only; it shows to its audience at once' })
  @ApiResponse({ status: 400, description: 'ANNOUNCEMENT_INVALID_FIELDS: data.errors has one message per field' })
  @ApiResponse({ status: 413, description: 'The file is larger than 5 MB' })
  publish(@Body() body: PublishAnnouncementDto, @CurrentUser() user: AuthUser, @UploadedFile() file?: UploadedPdf) {
    return this.service.publish(body.data, file, user);
  }

  @Post(':id/withdraw')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions(Permission.WRITE_ANNOUNCEMENTS)
  @ApiOperation({ summary: 'Withdraw an announcement: only MoHUA still sees it. MoHUA Viewer only; repeatable' })
  withdraw(@Param('id', ParseObjectIdPipe) id: string, @CurrentUser() user: AuthUser) {
    return this.service.withdraw(id, user);
  }
}
