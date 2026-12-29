import 'reflect-metadata';
import { plainToInstance, type ClassConstructor } from 'class-transformer';
import { validateSync } from 'class-validator';
import { GetMohuaClaimLetterUlbsQueryDto } from 'src/module/xvi-fc/mohua/claim-letters/mohua-claim-letters-query.dto';
import { SelectAllMatchingEulbPmuRowsDto } from 'src/module/xvi-fc/pmu/elected-urban-local-bodies/dto/eulb-pmu-bulk-rows.dto';
import { GetEulbPmuRowsQueryDto } from 'src/module/xvi-fc/pmu/elected-urban-local-bodies/dto/get-eulb-pmu-rows-query.dto';
import { GetElectedUrbanLocalBodiesRowsQueryDto } from 'src/module/xvi-fc/state/elected-urban-local-bodies/dto/get-elected-urban-local-bodies-rows-query.dto';

/** The `expiryBefore` messages only, so other fields a DTO needs don't matter here. */
const cutoffErrors = (dto: ClassConstructor<object>, expiryBefore: unknown) =>
  validateSync(plainToInstance(dto, { expiryBefore }))
    .filter((e) => e.property === 'expiryBefore')
    .flatMap((e) => Object.values(e.constraints ?? {}));

describe.each([
  ['MoHUA claim letter ULBs', GetMohuaClaimLetterUlbsQueryDto],
  ['PMU Elected Body rows', GetEulbPmuRowsQueryDto],
  ['PMU Elected Body "select all matching"', SelectAllMatchingEulbPmuRowsDto],
  ['State Elected Body rows', GetElectedUrbanLocalBodiesRowsQueryDto],
] as [string, ClassConstructor<object>][])('%s: expiryBefore', (_name, dto) => {
  it.each(['2026-99-99', '2027-13-01', '2027-02-30', '29/12/2026'])('refuses %p, which is not a real day', (text) => {
    expect(cutoffErrors(dto, text)).toEqual(['expiryBefore must be a date like 2026-12-29.']);
  });

  it('takes a real day', () => {
    expect(cutoffErrors(dto, '2027-02-28')).toEqual([]);
  });
});
