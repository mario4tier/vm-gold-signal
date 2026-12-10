type Level = 'info' | 'error';
type Log = (level: Level, message: string, details?: Record<string, unknown>) => void;

/** One part of the worker to stop, with the name that the log gives it. */
export interface StopStep {
  readonly name: string;
  readonly stop: () => Promise<unknown>;
}

export interface StopOptions {
  /** A part that has not stopped in this time is left behind, so that the parts after it still get their turn. */
  readonly stepTimeoutMs: number;
  readonly log: Log;
}

const reasonOf = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

/**
 * Stops the parts in order, each on its own: one that fails or hangs is logged and left, and the next one still stops.
 * Without this the first failure of a `await part.stop()` chain left every later part running (its timers kept the
 * process alive) and the worker, stopped for its own reasons, was a process that did nothing and never ended.
 * Returns the names of the parts that did not stop.
 */
export async function stopAll(steps: readonly StopStep[], options: StopOptions): Promise<string[]> {
  const failed: string[] = [];
  for (const step of steps) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const timeout = new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
          reject(new Error(`it did not stop within ${String(options.stepTimeoutMs)} ms`));
        }, options.stepTimeoutMs);
      });
      // `Promise.resolve().then` so that a part that throws before it returns a promise is caught like one that rejects
      await Promise.race([Promise.resolve().then(step.stop), timeout]);
    } catch (error) {
      failed.push(step.name);
      options.log('error', `could not stop ${step.name}`, { error: reasonOf(error) });
    } finally {
      clearTimeout(timer);
    }
  }
  return failed;
}

/**
 * The last word on the end of the process: once the worker has been told to stop (or has failed to start), it is ended
 * after `ms` whatever is still running. A host (Render) restarts a container whose process has ended; it cannot know that
 * a process which is still there but does nothing needs a restart. The timer does not keep the process alive by itself.
 * Returns the function that takes the deadline away.
 */
export function endAfter(ms: number, end: (code: number) => void, log: Log, code = 1): () => void {
  const timer = setTimeout(() => {
    log('error', 'the worker did not stop in time: the process is ended', { afterMs: ms });
    end(code);
  }, ms);
  timer.unref();
  return () => {
    clearTimeout(timer);
  };
}
