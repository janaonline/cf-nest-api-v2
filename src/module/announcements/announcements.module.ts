import { Module } from '@nestjs/common';
import { MongooseModule } from '@nestjs/mongoose';
import { S3Service } from 'src/core/s3/s3.service';
import { AnnouncementView, AnnouncementViewSchema } from 'src/schemas/announcement/announcement-view.schema';
import { Announcement, AnnouncementSchema } from 'src/schemas/announcement/announcement.schema';
import { State, StateSchema } from 'src/schemas/state.schema';
import { Ulb, UlbSchema } from 'src/schemas/ulb.schema';
import { User, UserSchema } from 'src/schemas/user/user.schema';
import { AnnouncementsController } from './announcements.controller';
import { AnnouncementsService } from './announcements.service';

// FileTokenService comes from the global FileTokenModule.
@Module({
  imports: [
    MongooseModule.forFeature([
      { name: Announcement.name, schema: AnnouncementSchema },
      { name: AnnouncementView.name, schema: AnnouncementViewSchema },
      { name: User.name, schema: UserSchema },
      { name: State.name, schema: StateSchema },
      { name: Ulb.name, schema: UlbSchema },
    ]),
  ],
  controllers: [AnnouncementsController],
  providers: [AnnouncementsService, S3Service],
})
export class AnnouncementsModule {}
