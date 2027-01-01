import { createHash, type Hash } from 'node:crypto';
import { Readable } from 'node:stream';
import type { ReadableStream as NodeWebReadableStream } from 'node:stream/web';
import Busboy from '@fastify/busboy';
import { DocsError } from '../errors';
import { MAGIC_SNIFF_BYTES, MAX_MULTIPART_OVERHEAD_BYTES, payloadTooLargeError } from './magic';

/** An uploaded file while it is still arriving. */
export interface AssetUploadSource {
  filename: string;
  body: AsyncIterable<Uint8Array>;
  /** Size the client announced, when it did (`Content-Length` of a raw upload). */
  declaredBytes?: number;
}

/**
 * The first bytes of a stream, for telling its type, and the stream again from its start.
 * Reads until {@link MAGIC_SNIFF_BYTES} bytes are in or the stream ends.
 */
export async function peekHead(
  body: AsyncIterable<Uint8Array>,
  length = MAGIC_SNIFF_BYTES,
): Promise<{ head: Uint8Array; body: AsyncIterable<Uint8Array> }> {
  const iterator = body[Symbol.asyncIterator]();
  const chunks: Uint8Array[] = [];
  let total = 0;
  let done = false;
  while (total < length) {
    const next = await iterator.next();
    if (next.done) {
      done = true;
      break;
    }
    if (!next.value || next.value.byteLength === 0) continue;
    chunks.push(next.value);
    total += next.value.byteLength;
  }
  const joined = concatBytes(chunks, total);
  const replay: AsyncIterable<Uint8Array> = {
    async *[Symbol.asyncIterator]() {
      if (joined.byteLength > 0) yield joined;
      if (done) return;
      try {
        while (true) {
          const next = await iterator.next();
          if (next.done) return;
          if (next.value && next.value.byteLength > 0) yield next.value;
        }
      } finally {
        await iterator.return?.();
      }
    },
  };
  return { head: joined.subarray(0, Math.min(length, joined.byteLength)), body: replay };
}

function concatBytes(chunks: Uint8Array[], total: number): Uint8Array {
  if (chunks.length === 1) return chunks[0];
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

/**
 * Passes a stream on while counting and hashing it. Throws HTTP 413 as soon as more than
 * `maxBytes` arrive, which stops the store write and removes the partial object.
 */
export class MeteredUpload implements AsyncIterable<Uint8Array> {
  private readonly hash: Hash = createHash('sha256');
  private count = 0;
  private finished = false;

  constructor(
    private readonly source: AsyncIterable<Uint8Array>,
    private readonly maxBytes: number,
  ) {}

  get bytes(): number {
    return this.count;
  }

  /** Hex SHA-256 of everything read. Only valid once the stream has been read to its end. */
  get sha256(): string {
    if (!this.finished) throw new Error('Upload has not been read to its end');
    return this.hash.copy().digest('hex');
  }

  async *[Symbol.asyncIterator](): AsyncGenerator<Uint8Array> {
    const iterator = this.source[Symbol.asyncIterator]();
    try {
      while (true) {
        let next: IteratorResult<Uint8Array>;
        try {
          next = await iterator.next();
        } catch (error) {
          if (error instanceof DocsError) throw error;
          throw new DocsError('bad_request', 'Upload was interrupted before the file was complete');
        }
        if (next.done) {
          this.finished = true;
          break;
        }
        const chunk = next.value;
        if (chunk.byteLength === 0) continue;
        this.count += chunk.byteLength;
        if (this.count > this.maxBytes) throw payloadTooLargeError(this.maxBytes);
        this.hash.update(chunk);
        yield chunk;
      }
    } finally {
      if (!this.finished) await iterator.return?.().catch(() => undefined);
    }
  }
}

/** The request body as a byte stream. */
export function requestBodyStream(request: Request): AsyncIterable<Uint8Array> {
  const body = request.body;
  if (!body) return (async function* () {})();
  return body as unknown as AsyncIterable<Uint8Array>;
}

/** `Content-Length` when the client sent a valid one. */
export function declaredContentLength(headers: Headers): number | undefined {
  const raw = headers.get('content-length')?.trim();
  if (!raw || !/^\d+$/.test(raw)) return undefined;
  const value = Number(raw);
  return Number.isSafeInteger(value) ? value : undefined;
}

export interface MultipartUpload<T> {
  result: T;
  /** Text fields of the form, including those sent after the file. */
  fields: Record<string, string>;
}

/**
 * Streams the `file` field of a `multipart/form-data` request to `handle` without buffering it.
 * `fieldsBefore` has the text fields sent before the file; `fieldsAfter` resolves with all of them
 * once the form has been read. Extra files are discarded. The file stream fails with HTTP 413 past
 * `maxFileBytes`.
 */
export async function streamMultipartFile<T>(
  request: Request,
  maxFileBytes: number,
  handle: (
    file: AssetUploadSource,
    fieldsBefore: Readonly<Record<string, string>>,
    fieldsAfter: () => Promise<Record<string, string>>,
  ) => Promise<T>,
): Promise<MultipartUpload<T>> {
  const contentType = request.headers.get('content-type') ?? '';
  if (!contentType.toLowerCase().includes('multipart/form-data')) {
    throw new DocsError('bad_request', 'Send multipart/form-data with a "file" field');
  }
  if (!request.body) throw new DocsError('bad_request', 'Form field "file" is required');

  let parser: ReturnType<typeof Busboy>;
  try {
    parser = Busboy({
      headers: { 'content-type': contentType },
      limits: { files: 1, fields: 20, fieldSize: 8 * 1024, fileSize: maxFileBytes + 1, parts: 40 },
    });
  } catch {
    throw new DocsError('bad_request', 'Malformed multipart/form-data request');
  }
  const source = Readable.fromWeb(request.body as unknown as NodeWebReadableStream<Uint8Array>);
  const fields: Record<string, string> = {};
  let resolveFields!: (value: Record<string, string>) => void;
  let rejectFields!: (error: unknown) => void;
  const fieldsDone = new Promise<Record<string, string>>((resolve, reject) => {
    resolveFields = resolve;
    rejectFields = reject;
  });
  fieldsDone.catch(() => undefined);

  return new Promise<MultipartUpload<T>>((resolve, reject) => {
    let handled: Promise<T> | null = null;
    let fileStream: Readable | null = null;
    let settled = false;
    const fail = (error: unknown) => {
      if (settled) return;
      settled = true;
      rejectFields(error);
      // Ends a store write still reading the file, so it cleans up instead of waiting forever.
      if (fileStream && !fileStream.readableEnded) fileStream.destroy(error instanceof Error ? error : new Error('Upload failed'));
      source.unpipe(parser);
      source.destroy();
      reject(error);
    };

    parser.on('field', (name: string, value: string) => {
      if (typeof name === 'string' && name.length <= 64) fields[name] = value;
    });
    parser.on('file', (name: string, stream, filename: string) => {
      if (name !== 'file' || handled) {
        stream.resume();
        return;
      }
      fileStream = stream;
      const body: AsyncIterable<Uint8Array> = {
        async *[Symbol.asyncIterator]() {
          for await (const chunk of stream as AsyncIterable<Buffer>) {
            yield new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength);
          }
          if (stream.truncated) throw payloadTooLargeError(maxFileBytes);
        },
      };
      handled = handle({ filename: filename || 'upload', body }, { ...fields }, () => fieldsDone);
      handled.then(
        (result) => {
          if (settled) return;
          settled = true;
          resolve({ result, fields: { ...fields } });
        },
        (error) => {
          stream.resume();
          fail(error);
        },
      );
    });
    parser.on('error', () => fail(new DocsError('bad_request', 'Malformed multipart/form-data request')));
    parser.on('finish', () => {
      resolveFields({ ...fields });
      if (!handled) fail(new DocsError('bad_request', 'Form field "file" is required'));
    });
    source.on('error', () => fail(new DocsError('bad_request', 'Upload was interrupted')));
    source.pipe(parser);
  });
}

/** Largest multipart request body for a file of `maxFileBytes`. */
export function multipartBodyLimit(maxFileBytes: number): number {
  return maxFileBytes + MAX_MULTIPART_OVERHEAD_BYTES;
}
