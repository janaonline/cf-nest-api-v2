import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { AdminFormBulkActionDto } from './admin-form-actions.dto';

const ID = '6a5e5b950a17952b86673dae';

const toDto = (ulbIds: string[]) =>
  plainToInstance(AdminFormBulkActionDto, {
    action: 'RETURN_TO_ULB',
    items: ulbIds.map((ulbId) => ({ ulbId, expectedStatus: 8 })),
    remark: 'Please correct the coverage figures.',
  });

describe('AdminFormBulkActionDto', () => {
  it('lowercases each ULB id, so one spelling reaches the service', async () => {
    const dto = toDto([ID.toUpperCase()]);

    expect(await validate(dto)).toEqual([]);
    expect(dto.items[0].ulbId).toBe(ID);
  });

  it.each([[[[]]], [['x']], [[null]], [[{ ulbId: ID, expectedStatus: 8 }, []]]])(
    'rejects an item that is not an object (%j) with a 400',
    async (items) => {
      const dto = plainToInstance(AdminFormBulkActionDto, {
        action: 'RETURN_TO_ULB',
        items,
        remark: 'Please correct the coverage figures.',
      });

      const errors = await validate(dto);
      expect(errors.map((e) => e.property)).toEqual(['items']);
      expect(errors[0].constraints).toHaveProperty('isObject');
    },
  );

  it('rejects the same ULB sent twice in different cases', async () => {
    const errors = await validate(toDto([ID, ID.toUpperCase()]));

    expect(errors.map((e) => e.property)).toEqual(['items']);
    expect(Object.values(errors[0].constraints ?? {})).toContain('Each ULB may appear only once.');
  });
});
