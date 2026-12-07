import { Module } from '@nestjs/common';
import { MongooseModule } from '@nestjs/mongoose';
import { State, StateSchema } from 'src/schemas/state.schema';
import { StateProfileController } from './state-profile.controller';
import { StateProfileService } from './state-profile.service';

@Module({
  imports: [MongooseModule.forFeature([{ name: State.name, schema: StateSchema }])],
  controllers: [StateProfileController],
  providers: [StateProfileService],
})
export class StateProfileModule {}
