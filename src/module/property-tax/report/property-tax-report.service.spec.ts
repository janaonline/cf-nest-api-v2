import { ForbiddenException } from '@nestjs/common';
import { getConnectionToken } from '@nestjs/mongoose';
import { Test, TestingModule } from '@nestjs/testing';
import { Types } from 'mongoose';
import type { AuthUser } from '../../auth/auth-user.interface';
import { PropertyTaxReportService } from './property-tax-report.service';

type Query = Record<string, unknown>;

/**
 * Stand-in for the raw Mongo connection: db.collection(name).find(query, options).toArray()
 * returns the rows given for that collection and records every query, so tests can check
 * exactly which states/ULBs the service asked for.
 */
const makeDb = (rows: Record<string, unknown[]>) => {
  const queries: { collection: string; query: Query }[] = [];
  const db = {
    collection: jest.fn((name: string) => ({
      find: jest.fn((query: Query) => {
        queries.push({ collection: name, query });
        return { toArray: () => Promise.resolve(rows[name] ?? []) };
      }),
    })),
  };
  return { db, queries };
};

const ownStateId = new Types.ObjectId();
const user = (role: string, state: Types.ObjectId | null = ownStateId): AuthUser => ({
  _id: new Types.ObjectId().toString(),
  role,
  scope: null,
  accessLevel: null,
  state,
});
const noFilters = { states: [], cities: [], years: [] };

describe('PropertyTaxReportService — state scoping', () => {
  const build = async (rows: Record<string, unknown[]> = {}) => {
    const { db, queries } = makeDb(rows);
    const module: TestingModule = await Test.createTestingModule({
      providers: [PropertyTaxReportService, { provide: getConnectionToken(), useValue: db }],
    }).compile();
    return { service: module.get(PropertyTaxReportService), queries };
  };
  const statesQuery = (queries: { collection: string; query: Query }[]) =>
    queries.find((q) => q.collection === 'states')?.query;

  it.each(['STATE', 'XVIFC_STATE'])(
    'limits a %s user to their own state, ignoring the State filter they send',
    async (role) => {
      const { service, queries } = await build();
      await service.buildReport({ ...noFilters, states: ['Kerala', 'Some Other State'] }, user(role));

      expect(statesQuery(queries)).toEqual({ isActive: { $ne: false }, _id: ownStateId });
      expect(statesQuery(queries)).not.toHaveProperty('name');
    },
  );

  it('only reads ULBs of the user’s own state', async () => {
    const { service, queries } = await build({ states: [{ _id: ownStateId, name: 'Andhra Pradesh' }] });
    await service.buildReport({ ...noFilters, states: ['Kerala'] }, user('STATE'));

    const ulbQuery = queries.find((q) => q.collection === 'ulbs')?.query;
    expect(ulbQuery).toEqual(expect.objectContaining({ state: { $in: [ownStateId] } }));
  });

  it('refuses a State user whose profile has no state, before reading any data', async () => {
    const { service, queries } = await build();
    await expect(service.buildReport(noFilters, user('STATE', null))).rejects.toThrow(ForbiddenException);
    expect(queries).toEqual([]);
  });

  it('lets a MoHUA user choose states by name', async () => {
    const { service, queries } = await build();
    await service.buildReport({ ...noFilters, states: [' Kerala '] }, user('MoHUA'));
    expect(statesQuery(queries)).toEqual({ isActive: { $ne: false }, name: { $in: ['Kerala'] } });
  });

  it('applies the same scoping to the filter options, cached separately per state', async () => {
    const { service, queries } = await build();
    const otherStateId = new Types.ObjectId();

    await service.filterOptions(user('STATE'));
    await service.filterOptions(user('STATE', otherStateId));
    await service.filterOptions(user('STATE')); // served from the cache

    const stateIds = queries.filter((q) => q.collection === 'states').map((q) => String(q.query['_id']));
    expect(stateIds).toEqual([ownStateId.toString(), otherStateId.toString()]);
  });
});
