import { Module } from '@nestjs/common';
import { FormJsonModule } from 'src/master/form-json/form-json.module';
import { AdminWorkflowConfigService } from './admin-workflow-config.service';

@Module({
  imports: [FormJsonModule],
  providers: [AdminWorkflowConfigService],
  exports: [AdminWorkflowConfigService],
})
export class AdminWorkflowModule {}
