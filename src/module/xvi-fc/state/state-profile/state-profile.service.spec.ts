import { ForbiddenException } from '@nestjs/common';
import { Types } from 'mongoose';
import type { AuthUser } from 'src/module/auth/auth-user.interface';
import { AccessLevel, Scope } from 'src/module/auth/enum/roles-xvi-fc.enum';
import { StateProfileService } from './state-profile.service';

const stateId = new Types.ObjectId();
const userId = new Types.ObjectId().toString();
const stateUser = (xviFcSubrole: 'admin' | 'reviewer' | 'viewer'): AuthUser => ({
  _id: userId,
  role: 'STATE',
  scope: Scope.STATE,
  accessLevel: AccessLevel.ADMIN,
  xviFcSubrole,
  state: stateId,
});
const exec = (value: unknown) => ({ select: () => ({ lean: () => ({ exec: () => Promise.resolve(value) }) }) });
const execLean = (value: unknown) => ({ lean: () => ({ exec: () => Promise.resolve(value) }) });

describe('StateProfileService', () => {
  let stateModel: { findById: jest.Mock; findByIdAndUpdate: jest.Mock };
  let service: StateProfileService;

  beforeEach(() => {
    stateModel = { findById: jest.fn(), findByIdAndUpdate: jest.fn() };
    service = new StateProfileService(stateModel as never);
  });

  it("returns empty strings for a State with no details yet, and canEdit only for the State's Admin", async () => {
    stateModel.findById.mockReturnValue(exec({ _id: stateId }));

    const admin = await service.get(stateUser('admin'));
    const reviewer = await service.get(stateUser('reviewer'));

    expect(stateModel.findById).toHaveBeenCalledWith(stateId);
    expect(admin.data).toEqual({
      departmentName: '',
      departmentEmail: '',
      departmentAddress: '',
      slsCode: '',
      canEdit: true,
    });
    expect(reviewer.data.canEdit).toBe(false);
  });

  it('refuses every scope but STATE, so MoHUA, PMU and the Portal Admin cannot read or write a State here', async () => {
    const mohua = { ...stateUser('admin'), scope: Scope.MOHUA } as AuthUser;
    const admin = { ...stateUser('admin'), role: 'ADMIN', scope: Scope.ADMIN } as AuthUser;

    await expect(service.get(mohua)).rejects.toThrow(ForbiddenException);
    await expect(service.savePfms({ slsCode: 'AP9990' }, admin)).rejects.toThrow(ForbiddenException);
    expect(stateModel.findByIdAndUpdate).not.toHaveBeenCalled();
  });

  it('refuses a State Reviewer save', async () => {
    await expect(service.savePfms({ slsCode: 'AP9990' }, stateUser('reviewer'))).rejects.toThrow(ForbiddenException);
    expect(stateModel.findByIdAndUpdate).not.toHaveBeenCalled();
  });

  it("saves only the department keys on the caller's own State, with who and when", async () => {
    stateModel.findByIdAndUpdate.mockReturnValue(
      execLean({
        xviFcProfile: {
          departmentName: 'MAUD',
          departmentEmail: 'dma@ap.gov.in',
          departmentAddress: 'Vijayawada',
        },
        slsCode: 'AP9990',
      }),
    );

    const res = await service.saveDepartment(
      { departmentName: 'MAUD', departmentEmail: 'dma@ap.gov.in', departmentAddress: 'Vijayawada' },
      stateUser('admin'),
    );

    const [id, update] = stateModel.findByIdAndUpdate.mock.calls[0];
    expect(id).toEqual(stateId);
    expect(Object.keys(update.$set).sort()).toEqual([
      'xviFcProfile.departmentAddress',
      'xviFcProfile.departmentEmail',
      'xviFcProfile.departmentName',
      'xviFcProfile.updatedAt',
      'xviFcProfile.updatedBy',
    ]);
    expect(String(update.$set['xviFcProfile.updatedBy'])).toBe(userId);
    expect(res.data).toMatchObject({ departmentName: 'MAUD', slsCode: 'AP9990', canEdit: true });
  });

  it('saves only the SLS Code from the PFMS card', async () => {
    stateModel.findByIdAndUpdate.mockReturnValue(execLean({ slsCode: 'AP9990' }));

    await service.savePfms({ slsCode: 'AP9990' }, stateUser('admin'));

    const [, update] = stateModel.findByIdAndUpdate.mock.calls[0];
    // Top-level on the State, not inside xviFcProfile, and nothing of the department card.
    expect(update.$set).toEqual({ slsCode: 'AP9990' });
  });
});
