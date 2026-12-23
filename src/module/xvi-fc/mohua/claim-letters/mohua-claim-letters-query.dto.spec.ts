import { BadRequestException, ValidationPipe } from '@nestjs/common';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { GetMohuaUlbEligibilityQueryDto } from './mohua-claim-letters-query.dto';

/** As the global ValidationPipe runs it: transform, then validate, unknown keys refused. */
const parse = async (query: Record<string, unknown>) => {
  const dto = plainToInstance(GetMohuaUlbEligibilityQueryDto, query);
  const errors = await validate(dto, { whitelist: true, forbidNonWhitelisted: true });
  return { dto, errors: errors.map((e) => e.property) };
};

describe('GetMohuaUlbEligibilityQueryDto column filters and sort', () => {
  it('takes one cell filter as a list of one, and several as they come', async () => {
    expect((await parse({ cell: 'AUDITED:Yes' })).dto.cell).toEqual(['AUDITED:Yes']);
    expect((await parse({ cell: ['AUDITED:Yes', 'ELECTED_BODY:Elected'] })).dto.cell).toHaveLength(2);
  });

  it('accepts a query with no column filter or sort', async () => {
    const { dto, errors } = await parse({ page: '2' });

    expect(errors).toEqual([]);
    expect(dto.cell).toBeUndefined();
  });

  it('accepts the sortable columns and both directions', async () => {
    expect((await parse({ name: 'agra', code: '8020', sortBy: 'tied', sortOrder: 'desc' })).errors).toEqual([]);
  });

  it('accepts each exemption status, automatic (12) included, and refuses others', async () => {
    for (const exemptionStatus of ['5', '6', '7', '12']) {
      expect((await parse({ exemptionStatus })).errors).toEqual([]);
    }
    expect((await parse({ exemptionStatus: '2' })).errors).not.toEqual([]);
  });

  it('refuses an unknown sort, a bad direction, a too-long cell filter and too many of them', async () => {
    expect((await parse({ sortBy: 'eligible' })).errors).toEqual(['sortBy']);
    expect((await parse({ sortOrder: 'up' })).errors).toEqual(['sortOrder']);
    expect((await parse({ cell: `AUDITED:${'x'.repeat(200)}` })).errors).toEqual(['cell']);
    expect((await parse({ cell: Array.from({ length: 31 }, (_, i) => `K${i}:v`) })).errors).toEqual(['cell']);
  });
});

describe('GetMohuaUlbEligibilityQueryDto through the global ValidationPipe', () => {
  // The options in main.ts. Express hands over one `cell=` as a string and a repeated one as a list.
  const pipe = new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true });
  const run = (query: Record<string, unknown>) =>
    pipe.transform(query, {
      type: 'query',
      metatype: GetMohuaUlbEligibilityQueryDto,
    }) as Promise<GetMohuaUlbEligibilityQueryDto>;

  it('hands the service a list for one cell filter or several', async () => {
    expect((await run({ cell: 'AUDITED:Yes' })).cell).toEqual(['AUDITED:Yes']);
    expect((await run({ cell: ['AUDITED:Yes', 'ELECTED_BODY:Elected'] })).cell).toEqual([
      'AUDITED:Yes',
      'ELECTED_BODY:Elected',
    ]);
  });

  it('turns page and limit into numbers and leaves out what was not sent', async () => {
    const dto = await run({ page: '2', limit: '10', sortBy: 'name' });

    expect(dto).toMatchObject({ page: 2, limit: 10, sortBy: 'name' });
    expect(dto.cell).toBeUndefined();
    expect(dto.sortOrder).toBeUndefined();
  });

  it('answers 400 for 31 cell filters and for an unknown param', async () => {
    await expect(run({ cell: Array.from({ length: 31 }, (_, i) => `K${i}:v`) })).rejects.toBeInstanceOf(
      BadRequestException,
    );
    await expect(run({ ulb: 'x' })).rejects.toBeInstanceOf(BadRequestException);
  });
});
