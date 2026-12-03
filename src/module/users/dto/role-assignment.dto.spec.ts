import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { Role } from 'src/module/auth/enum/role.enum';
import { AdminUpdateUserDto } from './admin-update-user.dto';
import { CreateUserDto } from './create-user.dto';

/** The generic user CRUD may not create or switch a user to PRACTITIONER (only CoP registration does). */
describe('role assignment through user CRUD', () => {
  const roleErrors = async (cls: new () => object, body: Record<string, unknown>) =>
    (await validate(plainToInstance(cls, body))).filter((e) => e.property === 'role');

  it.each([
    ['CreateUserDto', CreateUserDto],
    ['AdminUpdateUserDto', AdminUpdateUserDto],
  ])('%s refuses role PRACTITIONER and accepts other roles', async (_name, cls) => {
    expect(await roleErrors(cls, { role: Role.PRACTITIONER })).toHaveLength(1);
    expect(await roleErrors(cls, { role: Role.STATE })).toHaveLength(0);
  });
});
