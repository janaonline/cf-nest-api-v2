import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { FormHistoryPageQueryDto } from './form-history-page-query.dto';

const errorsFor = async (query: Record<string, string>) =>
  (await validate(plainToInstance(FormHistoryPageQueryDto, query))).map((e) => e.property);

describe('FormHistoryPageQueryDto', () => {
  it('accepts no params, a page size up to 50 and a well-formed cursor', async () => {
    expect(await errorsFor({})).toEqual([]);
    expect(await errorsFor({ limit: '50', cursor: '2026-09-16T05:35:00.000Z_507f1f77bcf86cd799439011' })).toEqual([]);
  });

  it('rejects a page size over 50 and a malformed cursor', async () => {
    expect(await errorsFor({ limit: '51' })).toEqual(['limit']);
    expect(await errorsFor({ cursor: 'nope' })).toEqual(['cursor']);
  });
});
