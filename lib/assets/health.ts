import { getAssetStorageDriver } from './storage';

export type AssetStorageHealth = 'ok' | 'unavailable' | 'timeout';

export const ASSET_STORAGE_PROBE_TIMEOUT_MS = 2_000;

let inFlight: { result: Promise<AssetStorageHealth>; abort: () => void } | null = null;

/**
 * Checks that the asset store answers within `timeoutMs`. Never throws. Concurrent callers share
 * one probe, and a probe that outlives its caller's timeout is aborted, so a hung store cannot
 * pile up requests.
 */
export async function checkAssetStorage(timeoutMs = ASSET_STORAGE_PROBE_TIMEOUT_MS): Promise<AssetStorageHealth> {
  if (!inFlight) {
    const controller = new AbortController();
    const result = (async (): Promise<AssetStorageHealth> => {
      try {
        const driver = getAssetStorageDriver();
        if (!driver.probe) return 'ok';
        await driver.probe(controller.signal);
        return 'ok';
      } catch {
        return controller.signal.aborted ? 'timeout' : 'unavailable';
      }
    })();
    const current = { result, abort: () => controller.abort() };
    inFlight = current;
    void result.finally(() => {
      if (inFlight === current) inFlight = null;
    });
  }
  const probe = inFlight;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timedOut = new Promise<AssetStorageHealth>((resolve) => {
    timer = setTimeout(() => {
      probe.abort();
      resolve('timeout');
    }, timeoutMs);
  });
  try {
    return await Promise.race([probe.result, timedOut]);
  } finally {
    clearTimeout(timer);
  }
}
