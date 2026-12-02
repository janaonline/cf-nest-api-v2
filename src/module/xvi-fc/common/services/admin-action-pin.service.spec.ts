import { HttpException, ServiceUnavailableException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import * as bcrypt from 'bcrypt';
import { RedisService } from 'src/core/services/redis/redis.service';
import { ADMIN_PIN_LOCK_SECONDS, ADMIN_PIN_MAX_ATTEMPTS, AdminActionPinService } from './admin-action-pin.service';

describe('AdminActionPinService', () => {
  const USER = 'user-1';
  const PIN = '482915';
  let hash: string;
  let store: Map<string, { value: string; ttl: number }>;
  let redis: jest.Mocked<Pick<RedisService, 'ttl' | 'incr' | 'expire' | 'set' | 'del'>>;
  let configured: string | undefined;
  let service: AdminActionPinService;

  beforeAll(async () => {
    hash = await bcrypt.hash(PIN, 4);
  });

  beforeEach(() => {
    store = new Map();
    configured = hash;
    redis = {
      ttl: jest.fn(async (key: string) => store.get(key)?.ttl ?? -2),
      incr: jest.fn(async (key: string) => {
        const next = Number(store.get(key)?.value ?? 0) + 1;
        store.set(key, { value: String(next), ttl: store.get(key)?.ttl ?? -1 });
        return next;
      }),
      expire: jest.fn(async (key: string, ttl: number) => {
        const entry = store.get(key);
        if (entry) entry.ttl = ttl;
      }),
      set: jest.fn(async (key: string, value: unknown, ttl?: number) => {
        store.set(key, { value: String(value), ttl: ttl ?? -1 });
      }),
      del: jest.fn(async (key: string) => {
        store.delete(key);
      }),
    };
    const config = { get: jest.fn(() => configured) } as unknown as ConfigService;
    service = new AdminActionPinService(config, redis as unknown as RedisService);
  });

  it('accepts the right PIN and clears earlier wrong tries', async () => {
    await expect(service.assertValid(USER, '000000')).rejects.toThrow('4 tries left');

    await expect(service.assertValid(USER, PIN)).resolves.toBeUndefined();
    expect(store.has(`adminActionPin:fails:${USER}`)).toBe(false);
  });

  it('refuses a wrong or badly formatted PIN with 422 and counts down the tries', async () => {
    const wrong = service.assertValid(USER, '111111');
    await expect(wrong).rejects.toBeInstanceOf(HttpException);
    await expect(wrong).rejects.toMatchObject({ status: 422 });
    await expect(service.assertValid(USER, '12ab')).rejects.toThrow('3 tries left');
    expect(redis.expire).toHaveBeenCalledWith(`adminActionPin:fails:${USER}`, ADMIN_PIN_LOCK_SECONDS);
  });

  it(`locks the admin out after ${ADMIN_PIN_MAX_ATTEMPTS} wrong PINs, even for the right one`, async () => {
    for (let i = 1; i < ADMIN_PIN_MAX_ATTEMPTS; i++) {
      await expect(service.assertValid(USER, '999999')).rejects.toThrow('left');
    }
    await expect(service.assertValid(USER, '999999')).rejects.toThrow('Too many incorrect PINs');

    await expect(service.assertValid(USER, PIN)).rejects.toThrow('Try again in 15 minutes');
  });

  it('refuses a correct PIN when the lockout started while it was being checked', async () => {
    redis.ttl.mockResolvedValueOnce(-2).mockResolvedValueOnce(ADMIN_PIN_LOCK_SECONDS);

    await expect(service.assertValid(USER, PIN)).rejects.toThrow('Too many incorrect PINs');
    expect(redis.del).not.toHaveBeenCalled();
  });

  it('keeps each admin’s wrong tries separate', async () => {
    await expect(service.assertValid(USER, '999999')).rejects.toThrow('4 tries left');

    await expect(service.assertValid('user-2', '999999')).rejects.toThrow('4 tries left');
  });

  it('refuses everything when no PIN hash is configured, never letting the action through', async () => {
    configured = undefined;

    await expect(service.assertValid(USER, PIN)).rejects.toBeInstanceOf(ServiceUnavailableException);
  });
});
