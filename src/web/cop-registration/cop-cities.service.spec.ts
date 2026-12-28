import { getModelToken } from '@nestjs/mongoose';
import { Test } from '@nestjs/testing';
import { Types } from 'mongoose';
import { RedisService } from 'src/core/services/redis/redis.service';
import { State } from 'src/schemas/state.schema';
import { Ulb } from 'src/schemas/ulb.schema';
import { cityFromUlbName, CopCitiesService } from './cop-cities.service';

describe('cityFromUlbName', () => {
  it.each([
    ['Pune Municipal Corporation', 'Pune'],
    ['Greater Hyderabad Municipal Corporation', 'Hyderabad'],
    ['Municipal Corporation of Delhi', 'Delhi'],
    ['Nagar Panchayat Bakhri', 'Bakhri'],
    ['Ranchi Nagar Nigam', 'Ranchi'],
    ['Agra Nagar Panchayat (NP)', 'Agra'],
    ['Dehu Road Cantt', 'Dehu Road'],
    ['Ambala Sadar Municipal Council', 'Ambala Sadar'],
    ['KOTA', 'Kota'],
    ['Bruhat Bengaluru Mahanagara Palike', 'Bengaluru (Bangalore)'],
    ['Brihanmumbai Municipal Corporation', 'Mumbai'],
  ])('%s -> %s', (ulb, city) => {
    expect(cityFromUlbName(ulb)).toBe(city);
  });
});

const query = (result: unknown) => {
  const q: Record<string, jest.Mock> = {};
  for (const m of ['select', 'lean']) q[m] = jest.fn(() => q);
  q.exec = jest.fn().mockResolvedValue(result);
  return q;
};

describe('CopCitiesService', () => {
  const stateId = new Types.ObjectId().toString();
  const stateModel = { findOne: jest.fn() };
  const ulbModel = { find: jest.fn() };
  const redis = { get: jest.fn(), set: jest.fn() };
  let service: CopCitiesService;

  beforeEach(async () => {
    jest.clearAllMocks();
    const module = await Test.createTestingModule({
      providers: [
        CopCitiesService,
        { provide: getModelToken(State.name), useValue: stateModel },
        { provide: getModelToken(Ulb.name), useValue: ulbModel },
        { provide: RedisService, useValue: redis },
      ],
    }).compile();
    service = module.get(CopCitiesService);
    redis.get.mockResolvedValue(null);
    redis.set.mockResolvedValue(undefined);
    stateModel.findOne.mockReturnValue(query({ name: 'Maharashtra' }));
  });

  it("lists the State's ULBs as cities, once each and sorted, and caches them for an hour", async () => {
    ulbModel.find.mockReturnValue(
      query([{ name: 'Pune Municipal Corporation' }, { name: 'Akola Municipal Corporation' }, { name: 'Pune Cantt' }]),
    );

    await expect(service.citiesOf(stateId)).resolves.toEqual(['Akola', 'Pune']);
    expect(redis.set).toHaveBeenCalledWith(`cop:cities:${stateId}`, ['Akola', 'Pune'], 3600);
  });

  it('uses the typed list for a UT with no ULBs', async () => {
    stateModel.findOne.mockReturnValue(query({ name: 'Ladakh' }));
    ulbModel.find.mockReturnValue(query([]));

    await expect(service.citiesOf(stateId)).resolves.toEqual(['Kargil', 'Leh']);
  });

  it('answers from the cache without reading the database', async () => {
    redis.get.mockResolvedValue(JSON.stringify(['Pune']));

    await expect(service.citiesOf(stateId)).resolves.toEqual(['Pune']);
    expect(stateModel.findOne).not.toHaveBeenCalled();
  });

  it('still answers when the cache is down', async () => {
    redis.get.mockRejectedValue(new Error('down'));
    redis.set.mockRejectedValue(new Error('down'));
    ulbModel.find.mockReturnValue(query([{ name: 'Pune Municipal Corporation' }]));

    await expect(service.citiesOf(stateId)).resolves.toEqual(['Pune']);
  });

  it('has no cities for an unknown State or a bad id', async () => {
    stateModel.findOne.mockReturnValue(query(null));
    await expect(service.citiesOf(stateId)).resolves.toEqual([]);
    await expect(service.citiesOf('not-an-id')).resolves.toEqual([]);
  });

  it('isCityOf() matches only a city of that State', async () => {
    redis.get.mockResolvedValue(JSON.stringify(['Pune']));
    await expect(service.isCityOf(stateId, 'Pune')).resolves.toBe(true);
    await expect(service.isCityOf(stateId, 'Bangalore')).resolves.toBe(false);
  });
});
