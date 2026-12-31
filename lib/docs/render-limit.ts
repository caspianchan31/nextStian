/** Markdown pipelines allowed to run at once; large documents otherwise exhaust the heap together. */
export const MAX_CONCURRENT_RENDERS = 2;

/** Runs at most `max` tasks at a time; the rest wait in arrival order. */
export function createLimiter(max: number) {
  let active = 0;
  const waiting: (() => void)[] = [];
  return async <T>(task: () => Promise<T>): Promise<T> => {
    if (active >= max) await new Promise<void>((resolve) => waiting.push(resolve));
    else active += 1;
    try {
      return await task();
    } finally {
      const next = waiting.shift();
      if (next) next();
      else active -= 1;
    }
  };
}

export const limitRender = createLimiter(MAX_CONCURRENT_RENDERS);
