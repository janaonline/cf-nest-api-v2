import { ExecutionContext, ForbiddenException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import type { AuthUser } from '../auth/auth-user.interface';
import { RolesGuard } from '../auth/guards/roles.guard';
import { PropertyTaxController } from './property-tax.controller';
import type { PropertyTaxService } from './property-tax.service';

function contextFor(role: string): ExecutionContext {
  return {
    getHandler: () => Reflect.get(PropertyTaxController.prototype, 'getCollectionTrend') as () => unknown,
    getClass: () => PropertyTaxController,
    switchToHttp: () => ({ getRequest: () => ({ user: { role } }) }),
  } as unknown as ExecutionContext;
}

describe('PropertyTaxController', () => {
  const guard = new RolesGuard(new Reflector());

  it('lets only ULB users read the collection trend', () => {
    expect(guard.canActivate(contextFor('ULB'))).toBe(true);
    for (const role of ['MoHUA', 'STATE', 'XVIFC_STATE', 'ADMIN', 'XVIFC_DOE']) {
      expect(() => guard.canActivate(contextFor(role))).toThrow(ForbiddenException);
    }
  });

  it('passes the ULB id and the user on to the service', async () => {
    const trend = [{ financialYear: '2023-24', valueInRupees: 100 }];
    const service = { getCollectionTrend: jest.fn().mockResolvedValue(trend) };
    const controller = new PropertyTaxController(service as unknown as PropertyTaxService);
    const user = { role: 'ULB' } as AuthUser;

    await expect(controller.getCollectionTrend('6512f0c1a1b2c3d4e5f60718', user)).resolves.toBe(trend);
    expect(service.getCollectionTrend).toHaveBeenCalledWith('6512f0c1a1b2c3d4e5f60718', user);
  });
});
