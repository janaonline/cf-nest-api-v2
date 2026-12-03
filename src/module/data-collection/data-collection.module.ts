import { Module } from '@nestjs/common';
import { MongooseModule } from '@nestjs/mongoose';
import { S3Service } from 'src/core/s3/s3.service';
import { ApiClientsModule } from 'src/module/api-clients/api-client.module';
import { AuthModule } from 'src/module/auth/auth.module';
import { LineItemsLegendsModule } from 'src/module/line-items-legends/line-items-legends.module';
import { IntegrationJwtGuard } from 'src/module/auth/guards/integration-jwt.guard';
import { ScopesGuard } from 'src/module/auth/guards/scopes.guard';
import { State, StateSchema } from 'src/schemas/state.schema';
import { Ulb, UlbSchema } from 'src/schemas/ulb.schema';
import { User, UserSchema } from 'src/schemas/user/user.schema';
import { Year, YearSchema } from 'src/schemas/year.schema';
import { DataCollectionAdminController } from './admin/data-collection-admin.controller';
import { IntegrationAuthController } from './auth/integration-auth.controller';
import { IntegrationAuthService } from './auth/integration-auth.service';
import { DataCollectionController } from './data-collection.controller';
import { DataCollectionAuditLog, DataCollectionAuditLogSchema } from './entities/data-collection-audit-log.schema';
import { DataCollection, DataCollectionSchema } from './entities/data-collection.schema';
import { DataCollectionUploadLog, DataCollectionUploadLogSchema } from './entities/data-collection-upload-log.schema';
import { DataCollectionExcelController } from './excel/data-collection-excel.controller';
import { DataCollectionAuditLogService } from './services/data-collection-audit-log.service';
import { DataCollectionAuthorizationService } from './services/data-collection-authorization.service';
import { DataCollectionExcelService } from './services/data-collection-excel.service';
import { DataCollectionUploadStatusService } from './services/data-collection-upload-status.service';
import { DataCollectionReferenceResolverService } from './services/data-collection-reference-resolver.service';
import { DataCollectionService } from './services/data-collection.service';

@Module({
  imports: [
    MongooseModule.forFeature([
      { name: DataCollection.name, schema: DataCollectionSchema },
      { name: DataCollectionAuditLog.name, schema: DataCollectionAuditLogSchema },
      { name: Ulb.name, schema: UlbSchema },
      { name: Year.name, schema: YearSchema },
      { name: State.name, schema: StateSchema },
      { name: DataCollectionUploadLog.name, schema: DataCollectionUploadLogSchema },
      { name: User.name, schema: UserSchema },
    ]),
    ApiClientsModule,
    AuthModule,
    LineItemsLegendsModule,
  ],
  controllers: [
    DataCollectionController,
    DataCollectionAdminController,
    IntegrationAuthController,
    DataCollectionExcelController,
  ],
  providers: [
    DataCollectionService,
    DataCollectionAuditLogService,
    IntegrationAuthService,
    IntegrationJwtGuard,
    ScopesGuard,
    DataCollectionAuthorizationService,
    DataCollectionReferenceResolverService,
    DataCollectionExcelService,
    DataCollectionUploadStatusService,
    S3Service,
  ],
})
export class DataCollectionModule {}
