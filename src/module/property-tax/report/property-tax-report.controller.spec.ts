import { ExecutionContext, ForbiddenException, StreamableFile } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import type { AuthUser } from '../../auth/auth-user.interface';
import { RolesGuard } from '../../auth/guards/roles.guard';
import { PropertyTaxReportFiltersDto, PropertyTaxReportUlbsDto } from './dto/property-tax-report.dto';
import { PropertyTaxReportController } from './property-tax-report.controller';
import type { PropertyTaxReportService } from './property-tax-report.service';

type Handler = 'filterOptions' | 'summary' | 'ulbs' | 'download';
const HANDLERS: Handler[] = ['filterOptions', 'summary', 'ulbs', 'download'];

/** The ExecutionContext RolesGuard reads: the handler/class metadata and the request's user. */
function contextFor(handler: Handler, role: string | undefined): ExecutionContext {
  const proto = PropertyTaxReportController.prototype as unknown as Record<Handler, () => unknown>;
  return {
    getHandler: () => proto[handler],
    getClass: () => PropertyTaxReportController,
    switchToHttp: () => ({ getRequest: () => ({ user: role ? { role } : undefined }) }),
  } as unknown as ExecutionContext;
}

describe('PropertyTaxReportController', () => {
  describe('who may call it', () => {
    const guard = new RolesGuard(new Reflector());

    it.each(HANDLERS.flatMap((h) => ['MoHUA', 'STATE', 'XVIFC_STATE'].map((role) => [h, role])))(
      '%s lets %s through',
      (handler, role) => {
        expect(guard.canActivate(contextFor(handler as Handler, role))).toBe(true);
      },
    );

    it.each(
      HANDLERS.flatMap((h) =>
        ['ULB', 'ULB-VIEWER', 'XVIFC_DOE', 'MOHUA_PMU', 'PMU', 'ADMIN', 'USER', 'PARTNER'].map((role) => [h, role]),
      ),
    )('%s refuses %s', (handler, role) => {
      expect(() => guard.canActivate(contextFor(handler as Handler, role))).toThrow(ForbiddenException);
    });

    it.each(HANDLERS)('%s refuses a request without a role', (handler) => {
      expect(() => guard.canActivate(contextFor(handler, undefined))).toThrow(ForbiddenException);
    });
  });

  describe('request validation (as the global ValidationPipe runs it)', () => {
    const errorsFor = async (cls: new () => object, body: Record<string, unknown>) => {
      const errors = await validate(plainToInstance(cls, body), { whitelist: true, forbidNonWhitelisted: true });
      return errors.map((e) => e.property);
    };

    it('accepts the bodies the Report page sends', async () => {
      expect(await errorsFor(PropertyTaxReportFiltersDto, {})).toEqual([]);
      expect(
        await errorsFor(PropertyTaxReportFiltersDto, {
          states: ['Andhra Pradesh'],
          cities: ['Rajam Municipality'],
          years: ['2024-25'],
        }),
      ).toEqual([]);
      expect(
        await errorsFor(PropertyTaxReportUlbsDto, { states: [], cities: [], state: 'Kerala', offset: 25, limit: 25 }),
      ).toEqual([]);
    });

    it('refuses Mongo operator objects and non-strings in the lists', async () => {
      expect(await errorsFor(PropertyTaxReportFiltersDto, { states: [{ $ne: null }] })).toEqual(['states']);
      expect(await errorsFor(PropertyTaxReportFiltersDto, { cities: { $gt: '' } })).toEqual(['cities']);
      expect(await errorsFor(PropertyTaxReportFiltersDto, { states: 'Kerala' })).toEqual(['states']);
      expect(await errorsFor(PropertyTaxReportUlbsDto, { state: { $ne: null } })).toEqual(['state']);
    });

    it('refuses badly shaped years and oversized lists or names', async () => {
      expect(await errorsFor(PropertyTaxReportFiltersDto, { years: ['2024'] })).toEqual(['years']);
      expect(await errorsFor(PropertyTaxReportFiltersDto, { states: Array(51).fill('Kerala') })).toEqual(['states']);
      expect(await errorsFor(PropertyTaxReportFiltersDto, { years: Array(21).fill('2024-25') })).toEqual(['years']);
      expect(await errorsFor(PropertyTaxReportFiltersDto, { cities: ['x'.repeat(201)] })).toEqual(['cities']);
    });

    it('refuses fields it does not know', async () => {
      expect(await errorsFor(PropertyTaxReportFiltersDto, { stateId: 'abc' })).toEqual(['stateId']);
    });

    it('needs a state for a ULB page and keeps offset and limit in range', async () => {
      expect(await errorsFor(PropertyTaxReportUlbsDto, {})).toEqual(['state']);
      expect(await errorsFor(PropertyTaxReportUlbsDto, { state: '' })).toEqual(['state']);
      expect(await errorsFor(PropertyTaxReportUlbsDto, { state: 'Kerala', offset: -1 })).toEqual(['offset']);
      expect(await errorsFor(PropertyTaxReportUlbsDto, { state: 'Kerala', offset: '5' })).toEqual(['offset']);
      expect(await errorsFor(PropertyTaxReportUlbsDto, { state: 'Kerala', limit: 0 })).toEqual(['limit']);
      expect(await errorsFor(PropertyTaxReportUlbsDto, { state: 'Kerala', limit: 500 })).toEqual(['limit']);
      expect(await errorsFor(PropertyTaxReportUlbsDto, { state: 'Kerala', limit: 2.5 })).toEqual(['limit']);
    });
  });

  describe('handlers', () => {
    const user = { role: 'MoHUA' } as AuthUser;
    const service = {
      filterOptions: jest.fn().mockResolvedValue({ years: [], states: [] }),
      summary: jest.fn().mockResolvedValue({}),
      ulbs: jest.fn().mockResolvedValue({}),
      buildReport: jest.fn().mockResolvedValue(Buffer.from('xlsx')),
    };
    const controller = new PropertyTaxReportController(service as unknown as PropertyTaxReportService);

    beforeEach(() => jest.clearAllMocks());

    it('returns the filter options for the user', async () => {
      await expect(controller.filterOptions(user)).resolves.toEqual({ years: [], states: [] });
      expect(service.filterOptions).toHaveBeenCalledWith(user);
    });

    it('passes missing lists on as empty (= all)', async () => {
      await controller.summary({}, user);
      expect(service.summary).toHaveBeenCalledWith({ states: [], cities: [], years: [] }, user);
    });

    it('passes the state and page of a ULB request on', async () => {
      await controller.ulbs({ state: 'Kerala', offset: 25, limit: 25, years: ['2024-25'] }, user);
      expect(service.ulbs).toHaveBeenCalledWith(
        { states: [], cities: [], years: ['2024-25'], state: 'Kerala', offset: 25, limit: 25 },
        user,
      );
    });

    it('returns the Excel as a dated attachment, never naming it from the request', async () => {
      const file = await controller.download({ states: ['"; evil.exe'] }, user);
      expect(file).toBeInstanceOf(StreamableFile);
      const headers = file.getHeaders();
      expect(headers.type).toBe('application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
      expect(headers.disposition).toMatch(/^attachment; filename="Property_Tax_Collection_\d{4}-\d{2}-\d{2}\.xlsx"$/);
    });
  });
});
