import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { endAfter, stopAll, type StopStep } from './shutdown';

const never = (): Promise<unknown> =>
  new Promise(() => {
    // a part that hangs
  });

describe('stopAll', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  const options = (log = vi.fn()) => ({ stepTimeoutMs: 1000, log });

  it('stops every part, in the order given', async () => {
    const order: string[] = [];
    const steps: StopStep[] = ['a', 'b', 'c'].map((name) => ({
      name,
      stop: () => {
        order.push(name);
        return Promise.resolve();
      },
    }));
    const log = vi.fn();
    expect(await stopAll(steps, options(log))).toEqual([]);
    expect(order).toEqual(['a', 'b', 'c']);
    expect(log).not.toHaveBeenCalled();
  });

  it('goes on with the parts after one that rejects, and says which one it was', async () => {
    const stopped: string[] = [];
    const log = vi.fn();
    const failed = await stopAll(
      [
        { name: 'sender', stop: () => Promise.reject(new Error('the pool is closed')) },
        {
          name: 'bot',
          stop: () => {
            stopped.push('bot');
            return Promise.resolve();
          },
        },
      ],
      options(log),
    );
    expect(failed).toEqual(['sender']);
    expect(stopped).toEqual(['bot']);
    expect(log).toHaveBeenCalledWith('error', 'could not stop sender', {
      error: 'the pool is closed',
    });
  });

  it('goes on with the parts after one that throws before it returns a promise', async () => {
    const stopped: string[] = [];
    const failed = await stopAll(
      [
        {
          name: 'loop',
          stop: () => {
            throw new Error('broken');
          },
        },
        {
          name: 'bot',
          stop: () => {
            stopped.push('bot');
            return Promise.resolve();
          },
        },
      ],
      options(),
    );
    expect(failed).toEqual(['loop']);
    expect(stopped).toEqual(['bot']);
  });

  it('leaves a part that hangs after the time it was given, and stops the next one', async () => {
    const stopped: string[] = [];
    const log = vi.fn();
    const done = stopAll(
      [
        { name: 'bot', stop: never },
        {
          name: 'sender',
          stop: () => {
            stopped.push('sender');
            return Promise.resolve();
          },
        },
      ],
      options(log),
    );
    await vi.advanceTimersByTimeAsync(999);
    expect(stopped).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(await done).toEqual(['bot']);
    expect(stopped).toEqual(['sender']);
    expect(log).toHaveBeenCalledWith('error', 'could not stop bot', {
      error: 'it did not stop within 1000 ms',
    });
  });

  it('keeps no timer behind for a part that stopped in time', async () => {
    await stopAll([{ name: 'a', stop: () => Promise.resolve() }], options());
    expect(vi.getTimerCount()).toBe(0);
  });

  it('is not troubled by a part that rejects after its time is up', async () => {
    let rejectLate: (error: Error) => void = () => undefined;
    const done = stopAll(
      [
        {
          name: 'slow',
          stop: () =>
            new Promise((_resolve, reject) => {
              rejectLate = reject;
            }),
        },
      ],
      options(),
    );
    await vi.advanceTimersByTimeAsync(1000);
    expect(await done).toEqual(['slow']);
    rejectLate(new Error('too late'));
    await vi.advanceTimersByTimeAsync(10);
  });
});

describe('endAfter', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('ends the process with a code once the time is up, and says so', async () => {
    const end = vi.fn();
    const log = vi.fn();
    endAfter(5000, end, log, 1);
    await vi.advanceTimersByTimeAsync(4999);
    expect(end).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(end).toHaveBeenCalledWith(1);
    expect(log).toHaveBeenCalledWith(
      'error',
      'the worker did not stop in time: the process is ended',
      {
        afterMs: 5000,
      },
    );
  });

  it('does nothing when it is taken away', async () => {
    const end = vi.fn();
    const cancel = endAfter(5000, end, vi.fn());
    cancel();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(end).not.toHaveBeenCalled();
  });

  it('does not keep the process alive by itself', () => {
    const timer = vi.spyOn(globalThis, 'setTimeout');
    endAfter(5000, vi.fn(), vi.fn());
    const handle = timer.mock.results[0]?.value as { hasRef?: () => boolean } | undefined;
    expect(typeof handle?.hasRef).toBe('function');
    expect(handle?.hasRef?.()).toBe(false);
    timer.mockRestore();
  });
});
