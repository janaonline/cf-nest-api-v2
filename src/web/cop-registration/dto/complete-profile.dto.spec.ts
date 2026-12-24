import { plainToInstance } from 'class-transformer';
import { validate, ValidationError } from 'class-validator';
import { Types } from 'mongoose';
import { CompleteProfileDto } from './complete-profile.dto';
import { UlbsQueryDto } from './cop-lookup-query.dto';

const id = () => new Types.ObjectId().toString();
const token = `${'a'.repeat(24)}.${'b'.repeat(32)}.${'c'.repeat(64)}`;
const block = {
  slot: 'STATE_1',
  stateIds: [id()],
  ulbIds: [id()],
  areas: ['GIS mapping'],
  description: 'Mapped wards.',
};

const paths = (errors: ValidationError[], prefix = ''): string[] =>
  errors.flatMap((e) =>
    e.children?.length ? paths(e.children, `${prefix}${e.property}.`) : [`${prefix}${e.property}`],
  );

const errorsOf = async (over: Record<string, unknown>) =>
  paths(
    await validate(plainToInstance(CompleteProfileDto, { token, workBlocks: [block], ...over }), {
      whitelist: true,
      forbidNonWhitelisted: true,
    }),
  );

describe('CompleteProfileDto', () => {
  it('accepts a valid Step 2 with only the required block', async () => {
    expect(await errorsOf({})).toEqual([]);
  });

  it('accepts blank optional blocks (the service skips them) and the optional fields', async () => {
    const blank = { slot: 'STATE_2', stateIds: [], ulbIds: [], areas: [] };
    expect(
      await errorsOf({
        workBlocks: [block, blank],
        engagement: 'Part-time advisory',
        linkedin: 'www.linkedin.com/in/asha',
        note: 'Available from March.',
      }),
    ).toEqual([]);
  });

  it('refuses a bad token, an unknown slot, a bad id or area', async () => {
    expect(await errorsOf({ token: 'nope' })).toEqual(['token']);
    expect(await errorsOf({ workBlocks: [{ ...block, slot: 'STATE_4' }] })).toEqual(['workBlocks.0.slot']);
    expect(await errorsOf({ workBlocks: [{ ...block, ulbIds: ['x'] }] })).toEqual(['workBlocks.0.ulbIds']);
    expect(await errorsOf({ workBlocks: [{ ...block, areas: ['Cooking'] }] })).toEqual(['workBlocks.0.areas']);
  });

  it('takes only a LinkedIn link', async () => {
    expect(await errorsOf({ linkedin: 'https://example.com/asha' })).toEqual(['linkedin']);
    expect(await errorsOf({ linkedin: 'https://in.linkedin.com/in/asha' })).toEqual([]);
  });

  it('refuses an engagement that is not offered', async () => {
    expect(await errorsOf({ engagement: 'Weekends' })).toEqual(['engagement']);
  });
});

describe('UlbsQueryDto', () => {
  it('splits comma-separated State ids', async () => {
    const [a, b] = [id(), id()];
    const dto = plainToInstance(UlbsQueryDto, { stateIds: ` ${a},${b},` });
    expect(await validate(dto)).toEqual([]);
    expect(dto.stateIds).toEqual([a, b]);
  });

  it('needs at least one valid id', async () => {
    expect(await validate(plainToInstance(UlbsQueryDto, { stateIds: '' }))).not.toEqual([]);
    expect(await validate(plainToInstance(UlbsQueryDto, { stateIds: 'x' }))).not.toEqual([]);
  });
});
