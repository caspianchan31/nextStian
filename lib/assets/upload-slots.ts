import { AssetStatusError } from './magic';

/** Video uploads the whole process runs at once by default, `NEXTSTIAN_ASSET_MAX_CONCURRENT_UPLOADS` changes it. */
export const DEFAULT_MAX_CONCURRENT_VIDEO_UPLOADS = 4;
/** Video uploads one account (with all its API keys and OAuth grants) may run at once. */
export const MAX_VIDEO_UPLOADS_PER_ACCOUNT = 2;
/** Seconds a client is told to wait after a 429 for a busy upload slot. */
export const UPLOAD_BUSY_RETRY_AFTER_SECONDS = 30;

export function maxConcurrentVideoUploads(): number {
  const raw = process.env.NEXTSTIAN_ASSET_MAX_CONCURRENT_UPLOADS?.trim();
  if (!raw) return DEFAULT_MAX_CONCURRENT_VIDEO_UPLOADS;
  const parsed = Number(raw);
  if (Number.isSafeInteger(parsed) && parsed >= 1) return parsed;
  console.error(
    `[assets] NEXTSTIAN_ASSET_MAX_CONCURRENT_UPLOADS must be a whole number of at least 1; using ${DEFAULT_MAX_CONCURRENT_VIDEO_UPLOADS}`,
  );
  return DEFAULT_MAX_CONCURRENT_VIDEO_UPLOADS;
}

/** One running video upload. Release it when the upload ends, however it ends. */
export class UploadSlot {
  pending: { owner: string; bytes: number } | null = null;

  constructor(readonly account: string) {}

  /** Counts this upload against a proposal-mode uploader's review quota until it is released. */
  holdPending(owner: string, bytes: number): void {
    this.pending = { owner, bytes };
  }

  release(): void {
    slots.delete(this);
  }
}

const globalSlots = globalThis as typeof globalThis & { __nextstianUploadSlots?: Set<UploadSlot> };
const slots = (globalSlots.__nextstianUploadSlots ??= new Set());

function busyError(message: string, details: Record<string, unknown>): AssetStatusError {
  const error = new AssetStatusError(429, 'upload_busy', 'bad_request', message, {
    ...details,
    retryAfterSeconds: UPLOAD_BUSY_RETRY_AFTER_SECONDS,
  });
  error.responseHeaders = { 'Retry-After': String(UPLOAD_BUSY_RETRY_AFTER_SECONDS) };
  return error;
}

/**
 * Takes one of the process's video upload slots for `account`, or throws HTTP 429 with
 * `Retry-After` when the process or the account is at its limit.
 */
export function acquireVideoUploadSlot(account: string): UploadSlot {
  const max = maxConcurrentVideoUploads();
  if (slots.size >= max) {
    throw busyError(`The server is already receiving ${max} videos. Try again in ${UPLOAD_BUSY_RETRY_AFTER_SECONDS} seconds.`, {
      maxConcurrentUploads: max,
    });
  }
  let own = 0;
  for (const slot of slots) if (slot.account === account) own += 1;
  if (own >= MAX_VIDEO_UPLOADS_PER_ACCOUNT) {
    throw busyError(
      `At most ${MAX_VIDEO_UPLOADS_PER_ACCOUNT} videos can be uploaded at once per account. Wait for one to finish and try again.`,
      { maxConcurrentUploadsPerAccount: MAX_VIDEO_UPLOADS_PER_ACCOUNT },
    );
  }
  const slot = new UploadSlot(account);
  slots.add(slot);
  return slot;
}

/** Videos of `owner` still being uploaded, other than `except`. */
export function inFlightPendingVideos(owner: string, except?: UploadSlot): { count: number; bytes: number } {
  let count = 0;
  let bytes = 0;
  for (const slot of slots) {
    if (slot === except || slot.pending?.owner !== owner) continue;
    count += 1;
    bytes += slot.pending.bytes;
  }
  return { count, bytes };
}

export function activeVideoUploads(): number {
  return slots.size;
}