import { Module } from '@nestjs/common';
import { MongooseModule } from '@nestjs/mongoose';
import { Ulb, UlbSchema } from 'src/schemas/ulb.schema';
import { User, UserSchema } from 'src/schemas/user/user.schema';
import { AdminWorkflowModule } from '../../common/admin-workflow/admin-workflow.module';
import { ADMIN_FORM_ACTION_ADAPTERS } from '../../common/admin-workflow/admin-workflow.types';
import { XviFcCommonModule } from '../../common/xvi-fc-common.module';
import { SlbModule } from '../../ulb/slb/slb.module';
import { SlbAdminActionAdapter } from '../../ulb/slb/services/slb-admin-action.adapter';
import { AdminFormActionsController } from './admin-form-actions.controller';
import { AdminFormActionsService } from './admin-form-actions.service';

/** A new form joins by exporting its adapter from its own module and adding it to the factory below. */
@Module({
  imports: [
    MongooseModule.forFeature([
      { name: User.name, schema: UserSchema },
      { name: Ulb.name, schema: UlbSchema },
    ]),
    AdminWorkflowModule,
    XviFcCommonModule,
    SlbModule,
  ],
  controllers: [AdminFormActionsController],
  providers: [
    AdminFormActionsService,
    {
      provide: ADMIN_FORM_ACTION_ADAPTERS,
      useFactory: (slb: SlbAdminActionAdapter) => [slb],
      inject: [SlbAdminActionAdapter],
    },
  ],
})
export class AdminFormActionsModule {}
