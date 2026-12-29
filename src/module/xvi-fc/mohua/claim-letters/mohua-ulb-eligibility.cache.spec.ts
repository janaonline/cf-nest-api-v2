import { Logger } from '@nestjs/common';
import {
  clearMohuaUlbEligibilityCache,
  mohuaUlbEligibilityCacheEnv,
  mohuaUlbEligibilityCacheKey,
  readMohuaUlbEligibilityGeneration,
} from './mohua-ulb-eligibility.cache';
import { istDay, toIsoDay } from 'src/module/xvi-fc/common/utils/row-expiry.util';

const STATE = '64a1f0c2e4b0a1b2c3d4e5f6';
const YEAR = '64a1f0c2e4b0a1b2c3d4e5f7';
const KEY = `mohuaUlbEligibility:v7:test:${STATE}:${YEAR}:1:${toIsoDay(istDay())}`;

describe('MoHUA ULB eligibility cache', () => {
  let redis: { get: jest.Mock; del: jest.Mock; incr: jest.Mock; expire: jest.Mock };
  let warn: jest.SpyInstance;

  beforeEach(() => {
    redis = {
      get: jest.fn().mockResolvedValue(null),
      del: jest.fn().mockResolvedValue(undefined),
      incr: jest.fn().mockResolvedValue(1),
      expire: jest.fn().mockResolvedValue(undefined),
    };
    warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
  });

  afterEach(() => warn.mockRestore());

  it('builds one key whatever the case of the ids', () => {
    expect(mohuaUlbEligibilityCacheKey('test', STATE.toUpperCase(), YEAR.toUpperCase())).toBe(KEY);
  });

  it("takes the env from NODE_ENV, or 'production' when unset", () => {
    expect(mohuaUlbEligibilityCacheEnv({ get: () => 'staging' } as never)).toBe('staging');
    expect(mohuaUlbEligibilityCacheEnv({ get: () => undefined } as never)).toBe('production');
  });

  it('bumps the generation and deletes the check, without waiting for Redis', () => {
    const never = new Promise<never>(() => undefined);
    redis.incr.mockReturnValue(never);
    redis.del.mockReturnValue(never);
    expect(clearMohuaUlbEligibilityCache(redis as never, 'test', STATE, YEAR)).toBeUndefined();
    expect(redis.incr).toHaveBeenCalledWith(`${KEY}:gen`);
    expect(redis.del).toHaveBeenCalledWith(KEY);
  });

  it('lets the counter expire a day after its last bump', async () => {
    clearMohuaUlbEligibilityCache(redis as never, 'test', STATE, YEAR);
    await new Promise((resolve) => setImmediate(resolve));
    expect(redis.expire).toHaveBeenCalledWith(`${KEY}:gen`, 86_400);
  });

  it('logs a failed clear instead of throwing', async () => {
    redis.del.mockRejectedValue(new Error('Redis down'));
    clearMohuaUlbEligibilityCache(redis as never, 'test', STATE, YEAR);
    await new Promise((resolve) => setImmediate(resolve));
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('Redis down'));
  });

  it('reads the generation: null when never cleared, undefined (not null) when Redis fails', async () => {
    redis.get.mockResolvedValueOnce('3');
    await expect(readMohuaUlbEligibilityGeneration(redis as never, KEY)).resolves.toBe('3');
    expect(redis.get).toHaveBeenCalledWith(`${KEY}:gen`);

    redis.get.mockResolvedValueOnce(null);
    await expect(readMohuaUlbEligibilityGeneration(redis as never, KEY)).resolves.toBeNull();

    redis.get.mockRejectedValueOnce(new Error('Redis down'));
    await expect(readMohuaUlbEligibilityGeneration(redis as never, KEY)).resolves.toBeUndefined();
  });
});
