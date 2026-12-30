import { describe, expect, it } from 'vitest';
import { createLimiter } from '../lib/docs/render-limit';

describe('render limiter', () => {
  it('runs two tasks at a time in arrival order and frees the slot of a failed one', async () => {
    const limit = createLimiter(2);
    const started: number[] = [];
    const finish: ((error?: Error) => void)[] = [];
    const tasks = [0, 1, 2, 3].map((id) =>
      limit(
        () =>
          new Promise<number>((resolve, reject) => {
            started.push(id);
            finish[id] = (error) => (error ? reject(error) : resolve(id));
          }),
      ),
    );
    const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

    await settle();
    expect(started).toEqual([0, 1]);

    finish[0](new Error('broken'));
    await expect(tasks[0]).rejects.toThrow('broken');
    await settle();
    expect(started).toEqual([0, 1, 2]);

    finish[1]();
    await settle();
    expect(started).toEqual([0, 1, 2, 3]);

    finish[2]();
    finish[3]();
    await expect(Promise.all(tasks.slice(1))).resolves.toEqual([1, 2, 3]);
    await expect(limit(async () => 'free')).resolves.toBe('free');
  });
});
