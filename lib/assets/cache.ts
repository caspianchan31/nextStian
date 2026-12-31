import { readdir, rm, stat, utimes } from 'node:fs/promises';
import path from 'node:path';
import { LRUCache } from 'lru-cache';
import type { AssetStorageDriver } from './storage';

function describeError(error: unknown): string {
  if (!(error instanceof Error)) return 'Error';
  const code = (error as NodeJS.ErrnoException).code;
  return code ? `${error.name} [${code}]` : error.name;
}

export const DEFAULT_ASSET_CACHE_MAX_MB = 5120;

/** `NEXTSTIAN_ASSET_CACHE_MAX_MB`, default 5120 (about 5 GB). `0` turns the cache off. */
export function assetCacheMaxBytes(): number {
  const raw = process.env.NEXTSTIAN_ASSET_CACHE_MAX_MB?.trim();
  if (!raw) return DEFAULT_ASSET_CACHE_MAX_MB * 1024 * 1024;
  const mb = Number(raw);
  if (Number.isSafeInteger(mb) && mb >= 0) return mb * 1024 * 1024;
  console.error(
    `[assets] NEXTSTIAN_ASSET_CACHE_MAX_MB must be a whole number of MiB; using ${DEFAULT_ASSET_CACHE_MAX_MB}`,
  );
  return DEFAULT_ASSET_CACHE_MAX_MB * 1024 * 1024;
}

/**
 * Least-recently-used copy of remote objects on local disk. The index lives in memory and is
 * rebuilt from file times on start. Callers must authorize a read before asking the cache.
 */
export class AssetReadCache {
  private readonly index: LRUCache<string, number>;
  private loading: Promise<void> | null = null;

  constructor(
    readonly rootDir: string,
    readonly maxBytes: number,
    private readonly files: AssetStorageDriver,
  ) {
    this.index = new LRUCache<string, number>({
      maxSize: maxBytes,
      sizeCalculation: (size) => Math.max(1, size),
      dispose: (_size, key, reason) => {
        if (reason === 'set') return;
        void this.files.delete(key).catch(() => undefined);
      },
    });
  }

  get usedBytes(): number {
    return this.index.calculatedSize;
  }

  has(key: string): boolean {
    return this.index.has(key);
  }

  private ready(): Promise<void> {
    this.loading ??= this.load().catch((error) => {
      console.error('[assets] read_cache_load_failed', describeError(error));
    });
    return this.loading;
  }

  private async load(): Promise<void> {
    const found: Array<{ key: string; size: number; mtimeMs: number }> = [];
    const walk = async (dir: string, prefix: string) => {
      let entries;
      try {
        entries = await readdir(dir, { withFileTypes: true });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
        throw error;
      }
      for (const entry of entries) {
        const full = path.join(dir, entry.name);
        const key = prefix ? `${prefix}/${entry.name}` : entry.name;
        if (entry.isDirectory()) {
          await walk(full, key);
        } else if (entry.name.endsWith('.tmp')) {
          await rm(full, { force: true }).catch(() => undefined);
        } else if (entry.isFile()) {
          const info = await stat(full);
          found.push({ key, size: info.size, mtimeMs: info.mtimeMs });
        }
      }
    };
    await walk(this.rootDir, '');
    found.sort((a, b) => a.mtimeMs - b.mtimeMs);
    for (const item of found) {
      if (!this.index.has(item.key)) this.index.set(item.key, item.size);
    }
  }

  async read(key: string): Promise<Uint8Array | null> {
    await this.ready();
    if (this.index.get(key) === undefined) return null;
    const bytes = await this.files.get(key);
    if (!bytes) {
      this.index.delete(key);
      return null;
    }
    const now = new Date();
    await utimes(path.join(this.rootDir, ...key.split('/')), now, now).catch(() => undefined);
    return bytes;
  }

  async store(key: string, bytes: Uint8Array, mimeType: string): Promise<void> {
    if (bytes.byteLength > this.maxBytes) return;
    await this.ready();
    await this.files.put(key, bytes, mimeType);
    this.index.set(key, bytes.byteLength);
  }

  async evict(key: string): Promise<void> {
    await this.ready();
    this.index.delete(key);
    await this.files.delete(key).catch(() => undefined);
  }
}

/** Remote driver with a local read cache in front. Cache failures fall back to the remote store. */
export class CachingAssetStorageDriver implements AssetStorageDriver {
  constructor(
    private readonly remote: AssetStorageDriver,
    private readonly cache: AssetReadCache,
  ) {}

  async put(key: string, bytes: Uint8Array, mimeType: string): Promise<void> {
    await this.remote.put(key, bytes, mimeType);
    await this.cache.store(key, bytes, mimeType).catch((error) => {
      console.error('[assets] read_cache_store_failed', describeError(error));
    });
  }

  async get(key: string): Promise<Uint8Array | null> {
    const cached = await this.cache.read(key).catch(() => null);
    if (cached) return cached;
    const bytes = await this.remote.get(key);
    if (bytes) {
      await this.cache.store(key, bytes, 'application/octet-stream').catch((error) => {
        console.error('[assets] read_cache_store_failed', describeError(error));
      });
    }
    return bytes;
  }

  async delete(key: string): Promise<void> {
    await this.cache.evict(key).catch(() => undefined);
    await this.remote.delete(key);
  }

  async evict(key: string): Promise<void> {
    await this.cache.evict(key);
  }

  async probe(signal: AbortSignal): Promise<void> {
    await this.remote.probe?.(signal);
  }
}
