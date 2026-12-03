import { Test, TestingModule } from '@nestjs/testing';
import { RedisService } from './redis.service';
import { ConfigService } from '@nestjs/config';

describe('RedisService', () => {
  let service: RedisService;

  const mockConfigService = {
    get: jest.fn().mockReturnValue('redis://localhost:6379'),
  };

  beforeEach(async () => {
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        RedisService,
        {
          provide: ConfigService,
          useValue: mockConfigService,
        },
      ],
    }).compile();

    service = module.get<RedisService>(RedisService);
  });

  afterEach(() => {
    jest.clearAllMocks();
  });

  it('should be defined', () => {
    expect(service).toBeDefined();
  });

  describe('one-time value helpers', () => {
    const client = { get: jest.fn(), eval: jest.fn(), set: jest.fn() };

    beforeEach(() => {
      (service as unknown as { client: typeof client }).client = client;
    });

    it('valueEquals compares the stored value exactly', async () => {
      client.get.mockResolvedValue('abc');
      await expect(service.valueEquals('k', 'abc')).resolves.toBe(true);
      await expect(service.valueEquals('k', 'abd')).resolves.toBe(false);
    });

    it('claimAll passes every key and expected value to one atomic script and returns the TTLs', async () => {
      client.eval.mockResolvedValue([60000, -1]);

      await expect(service.claimAll(['k1', 'k2'], ['v1', 'v2'])).resolves.toEqual([60000, -1]);
      expect(client.eval).toHaveBeenCalledWith(expect.stringContaining("redis.call('PTTL'"), 2, 'k1', 'k2', 'v1', 'v2');
    });

    it('claimAll returns null when the script claimed nothing', async () => {
      client.eval.mockResolvedValue(0);
      await expect(service.claimAll(['k1'], ['v1'])).resolves.toBeNull();
    });

    it('claimAll refuses mismatched or empty input without calling Redis', async () => {
      await expect(service.claimAll([], [])).resolves.toBeNull();
      await expect(service.claimAll(['k1', 'k2'], ['v1'])).resolves.toBeNull();
      expect(client.eval).not.toHaveBeenCalled();
    });

    it('restoreIfAbsent writes only when the key is free, with the remaining TTL', async () => {
      await service.restoreIfAbsent('k', 'v', 45000);
      expect(client.set).toHaveBeenCalledWith('k', 'v', 'PX', 45000, 'NX');

      await service.restoreIfAbsent('k', 'v', -1);
      expect(client.set).toHaveBeenLastCalledWith('k', 'v', 'NX');
    });

    it('restoreIfAbsent writes nothing for an expired TTL', async () => {
      await service.restoreIfAbsent('k', 'v', 0);
      expect(client.set).not.toHaveBeenCalled();
    });

    it('incrWithTtl increments and sets the expiry in one script', async () => {
      client.eval.mockResolvedValue(3);

      await expect(service.incrWithTtl('counter', 86400)).resolves.toBe(3);
      expect(client.eval).toHaveBeenCalledWith(expect.stringContaining("redis.call('INCR'"), 1, 'counter', 86400);
    });
  });
});
