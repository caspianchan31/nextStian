import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  assertTrustedRequest: vi.fn(),
  ensureDbReady: vi.fn(),
  getDbDriver: vi.fn(),
  checkAssetStorage: vi.fn(),
}));

vi.mock('@/lib/auth/network', () => ({ assertTrustedRequest: mocks.assertTrustedRequest }));
vi.mock('@/lib/assets/health', () => ({ checkAssetStorage: mocks.checkAssetStorage }));
vi.mock('@/lib/db', () => ({
  ensureDbReady: mocks.ensureDbReady,
  getDbDriver: mocks.getDbDriver,
}));

import { GET as liveGET } from '@/app/api/health/live/route';
import { GET as readyGET } from '@/app/api/health/ready/route';

describe('health probes', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.checkAssetStorage.mockResolvedValue('ok');
  });

  it('returns liveness without initializing the database', async () => {
    const response = await liveGET();

    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ status: 'ok', check: 'live' });
    expect(mocks.ensureDbReady).not.toHaveBeenCalled();
  });

  it('returns readiness after migrations and a database ping succeed', async () => {
    const execute = vi.fn().mockResolvedValue({ rows: [{ '?column?': 1 }] });
    mocks.ensureDbReady.mockResolvedValue({ execute });
    mocks.getDbDriver.mockReturnValue('postgres');

    const response = await readyGET(new Request('https://nextstian.test/api/health/ready'));

    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ status: 'ok', check: 'ready', database: 'postgres', storage: 'ok' });
    expect(mocks.assertTrustedRequest).toHaveBeenCalledOnce();
    expect(execute).toHaveBeenCalledOnce();
  });

  it('stays ready when asset storage is unavailable', async () => {
    mocks.ensureDbReady.mockResolvedValue({ execute: vi.fn().mockResolvedValue({ rows: [] }) });
    mocks.getDbDriver.mockReturnValue('pglite');
    mocks.checkAssetStorage.mockResolvedValue('unavailable');

    const response = await readyGET(new Request('https://nextstian.test/api/health/ready'));

    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ status: 'ok', storage: 'unavailable' });
  });

  it('returns 503 with a safe error when the database is unavailable', async () => {
    mocks.ensureDbReady.mockRejectedValue(new Error('password=super-secret connection failed'));
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);

    const response = await readyGET(new Request('https://nextstian.test/api/health/ready'));

    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({
      status: 'error',
      service: 'nextstian',
      check: 'ready',
      error: 'database_unavailable',
    });
    expect(errorSpy).toHaveBeenCalledWith('[health] readiness_check_failed', 'database_unavailable');
    expect(errorSpy.mock.calls.flat().join(' ')).not.toContain('super-secret');
    errorSpy.mockRestore();
  });
});
