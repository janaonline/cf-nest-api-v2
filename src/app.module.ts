import { CacheModule } from '@nestjs/cache-manager';
import { BullModule } from '@nestjs/bullmq';
import { MiddlewareConsumer, Module, NestModule } from '@nestjs/common';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { APP_GUARD } from '@nestjs/core';
import { MongooseModule } from '@nestjs/mongoose';
import { ScheduleModule } from '@nestjs/schedule';
import { seconds, ThrottlerModule } from '@nestjs/throttler';
import { ThrottlerBehindProxyGuard } from './core/guards/throttler-behind-proxy.guard';
import { AppController } from './app.controller';
import { AppService } from './app.service';
import { EmailModule } from './core/email/email.module';
import { NodeMailerModule } from './core/node-mailer/node-mailer.module';
import { RedisModule } from './core/services/redis/redis.module';
import { LoggerMiddleware } from './middleware/logger-middleware';
import { AuthModule } from './module/auth/auth.module';
import { AnnouncementsModule } from './module/announcements/announcements.module';
import { DataCollectionModule } from './module/data-collection/data-collection.module';
import { UsersModule } from './module/users/users.module';
import { AfsDigitizationModule } from './admin/afs-digitization/afs-digitization.module';
import { ReportAnIssueModule } from './web/report-an-issue/report-an-issue.module';
import { CopRegistrationModule } from './web/cop-registration/cop-registration.module';
import { ResourcesSectionModule } from './web/resources-section/resources-section.module';
import { EventsModule } from './admin/events/events.module';
import { XviFcModule } from './module/xvi-fc/xvi-fc.module';
import { EmailTemplatesModule } from './admin/email-templates/email-templates.module';
import { UlbTypesModule } from './admin/ulb-types/ulb-types.module';
import { EmailRemindersModule } from './admin/email-reminders/email-reminders.module';
import { FileTokenModule } from './core/file-token/file-token.module';
import { EmailDomainValidationModule } from './core/email-domain-validation/email-domain-validation.module';
import { FileModule } from './module/file/file.module';
import { FormJsonModule } from './master/form-json/form-json.module';
import { FormJsonConfigModule } from './master/form-json-config/form-json-config.module';
import { CommunicationModule } from './module/communication/communication.module';
import { NotificationsModule } from './module/notifications/notifications.module';
import { UlbModule } from './master/ulb/ulb.module';
import { StateModule } from './master/state/state.module';
import { AdcModule } from './master/adc/adc.module';
import { DigitizationDbModule } from './core/database/digitization-db.module';
import { ForumDbModule } from './core/database/forum-db.module';
import { ForumModule } from './module/forum/forum.module';
import { XvFcReviewModule } from './module/xv-fc/xv-fc-review/ulb/xv-fc-review.module';
import { XvFcReviewAdminModule } from './module/xv-fc/xv-fc-review/admin/xv-fc-review-admin.module';
import { PropertyTaxModule } from './module/property-tax/property-tax.module';
/** Fails app startup before Mongoose ever attempts a connection if MONGO_URI/MONGO_DB_NAME are
 *  missing or blank — MongooseModule.forRootAsync below would otherwise pass `undefined` through
 *  silently and only surface the problem once something tries to read/write. */
function validateEnv(config: Record<string, unknown>): Record<string, unknown> {
  for (const key of ['MONGO_URI', 'MONGO_DB_NAME']) {
    const value = typeof config[key] === 'string' ? (config[key] as string).trim() : '';
    if (!value) {
      throw new Error(`${key} environment variable is required and must not be empty`);
    }
  }
  return config;
}

function getQueryCaller(): string {
  const stack = new Error().stack?.split('\n') ?? [];
  const frame = stack.find(
    (line) => line.includes('src') && !line.includes('node_modules') && !line.includes('app.module'),
  );
  const match = frame?.match(/\((.+?)\)/) ?? frame?.match(/at (.+)/);
  return match?.[1]?.trim() ?? 'unknown';
}

@Module({
  imports: [
    ThrottlerModule.forRoot([
      {
        ttl: seconds(60), // time window in seconds
        limit: 60, // max requests per window, per client IP
      },
    ]),
    ConfigModule.forRoot({ isGlobal: true, validate: validateEnv }),
    ScheduleModule.forRoot(),
    CacheModule.register({ isGlobal: true, ttl: 300000 }),
    RedisModule,
    AuthModule,
    BullModule.forRootAsync({
      inject: [ConfigService],
      useFactory: (cfg: ConfigService) => {
        const redisUrl = cfg.get<string>('REDIS_URL');
        if (!redisUrl) throw new Error('REDIS_URL missing');
        return {
          connection: { url: redisUrl }, // supports redis:// and rediss://
          prefix: cfg.get<string>('BULL_QUEUE_PREFIX') ?? 'appq',
        };
      },
    }),
    // Async Mongoose config with env
    MongooseModule.forRootAsync({
      imports: [ConfigModule],
      inject: [ConfigService],
      useFactory: (configService: ConfigService) => ({
        uri: configService.get<string>('MONGO_URI'),
        dbName: configService.get<string>('MONGO_DB_NAME'),
        // connectionFactory: (connection: any) => {
        //   connection.set('debug', (collection: string, method: string, ...args: any[]) => {
        //     const caller = getQueryCaller();
        //     console.log(`[Query] ${collection}.${method} | ${caller}`, JSON.stringify(args));
        //   });
        //   return connection;
        // },
      }),
    }),
    // MongooseModule.forRootAsync({
    //   imports: [ConfigModule],
    //   inject: [ConfigService],
    //   useFactory: (configService: ConfigService) => ({
    //     uri: configService.get<string>('MONGO_URI_2'),
    //   }),
    //   connectionName: 'digitization_db',
    // }),
    // digitization_db shares the same physical connection as the default one above
    // (same server, different db name) via Connection#useDb — see DigitizationDbModule.
    DigitizationDbModule,
    ForumDbModule,
    UsersModule,
    ResourcesSectionModule,
    NodeMailerModule,
    EmailModule,
    ReportAnIssueModule,
    CopRegistrationModule,
    FileTokenModule,
    EmailDomainValidationModule,
    FileModule,
    AfsDigitizationModule,
    EventsModule,
    XviFcModule,
    EmailTemplatesModule,
    UlbTypesModule,
    EmailRemindersModule,
    // FormsModule, // intentionally not registered - This is not consumed by any module.
    FormJsonModule,
    FormJsonConfigModule,
    CommunicationModule,
    AnnouncementsModule,
    NotificationsModule,
    UlbModule,
    StateModule,
    AdcModule,
    XvFcReviewModule,
    XvFcReviewAdminModule,
    PropertyTaxModule,
    DataCollectionModule,
    ForumModule,
  ],
  controllers: [AppController],
  providers: [
    AppService,
    // {
    //   provide: APP_GUARD,
    //   useClass: ThrottlerBehindProxyGuard,
    // },
  ],
})
export class AppModule implements NestModule {
  configure(consumer: MiddlewareConsumer) {
    consumer.apply(LoggerMiddleware).forRoutes('/');
  }
}
