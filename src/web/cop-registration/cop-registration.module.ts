import { Module } from '@nestjs/common';
import { MongooseModule } from '@nestjs/mongoose';
import { EmailQueueModule } from 'src/core/queue/email-queue/email-queue.module';
import { S3Service } from 'src/core/s3/s3.service';
import { EmailTemplate, EmailTemplateSchema } from 'src/schemas/email-template.schema';
import { State, StateSchema } from 'src/schemas/state.schema';
import { Ulb, UlbSchema } from 'src/schemas/ulb.schema';
import { User, UserSchema } from 'src/schemas/user/user.schema';
import { CopCitiesService } from './cop-cities.service';
import { CopEmailsService } from './cop-emails.service';
import { CopProfileLinkCron } from './cop-profile-link.cron';
import { CopRegistrationController } from './cop-registration.controller';
import { CopRegistrationService } from './cop-registration.service';

// RedisService comes from the global RedisModule; ConfigService from the global ConfigModule.
@Module({
  imports: [
    MongooseModule.forFeature([
      { name: User.name, schema: UserSchema },
      { name: State.name, schema: StateSchema },
      { name: Ulb.name, schema: UlbSchema },
      { name: EmailTemplate.name, schema: EmailTemplateSchema },
    ]),
    EmailQueueModule,
  ],
  controllers: [CopRegistrationController],
  providers: [S3Service, CopCitiesService, CopEmailsService, CopRegistrationService, CopProfileLinkCron],
})
export class CopRegistrationModule {}
