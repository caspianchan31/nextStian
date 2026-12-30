/** Stops waiting after `timeoutMs` and aborts the signal. Synchronous blocking code cannot be interrupted. */
export async function runWithTimeout<T>(
  timeoutMs: number,
  task: (signal: AbortSignal) => Promise<T> | T,
): Promise<T> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      Promise.resolve().then(() => task(controller.signal)),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          const error = new Error('Extension timed out');
          error.name = 'TimeoutError';
          controller.abort(error);
          reject(error);
        }, timeoutMs);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/** Error class and code only. Messages can carry document text, URLs or tokens. */
export function describeFailure(error: unknown): string {
  if (!(error instanceof Error)) return 'non-Error rejection';
  const code =
    (error as { code?: unknown }).code ?? (error.cause as { code?: unknown } | undefined)?.code;
  const name = error.name.replace(/[^\w.-]/g, '').slice(0, 60) || 'Error';
  return typeof code === 'string' && /^[\w.-]{1,60}$/.test(code) ? `${name} [${code}]` : name;
}
