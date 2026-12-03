import { Module } from '@nestjs/common';
import { MongooseModule } from '@nestjs/mongoose';
import { State, StateSchema } from 'src/schemas/state.schema';
import { User, UserSchema } from 'src/schemas/user/user.schema';
import { CopRegistrationController } from './cop-registration.controller';
import { CopRegistrationService } from './cop-registration.service';

// RedisService comes from the global RedisModule.
@Module({
  imports: [
    MongooseModule.forFeature([
      { name: User.name, schema: UserSchema },
      { name: State.name, schema: StateSchema },
    ]),
  ],
  controllers: [CopRegistrationController],
  providers: [CopRegistrationService],
})
export class CopRegistrationModule {}
