import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { ReadinessFacts, ReadinessReader } from './readiness';
import { WATCHDOG_DEFAULTS, WorkerWatchdog } from './watchdog';

const MIN = 60_000;
const START = Date.UTC(2026, 11, 10, 9, 0, 0);

function setup(options: { silentMs?: number; graceMs?: number } = {}) {
  let now = START;
  let facts: () => Promise<ReadinessFacts> = () =>
    Promise.resolve({ migrationVersion: 1, workerHeartbeatAt: START });
  const reader: ReadinessReader = { facts: () => facts() };
  const onDead = vi.fn();
  const log = vi.fn();
  const watchdog = new WorkerWatchdog({
    reader,
    now: () => now,
    silentMs: options.silentMs ?? 5 * MIN,
    graceMs: options.graceMs ?? 6 * MIN,
    everyMs: 30_000,
    onDead,
    log,
  });
  watchdog.start();
  return {
    watchdog,
    onDead,
    log,
    at: (ms: number) => {
      now = START + ms;
    },
    beat: (ms: number | null) => {
      facts = () =>
        Promise.resolve({
          migrationVersion: 1,
          workerHeartbeatAt: ms === null ? null : START + ms,
        });
    },
    unreadable: () => {
      facts = () => Promise.reject(new Error('connection terminated'));
    },
  };
}

describe('WorkerWatchdog', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('has defaults that give the worker time to come up and five minutes of silence before it acts', () => {
    expect(WATCHDOG_DEFAULTS).toEqual({ silentMs: 300_000, graceMs: 360_000, everyMs: 30_000 });
  });

  it('judges nothing while the container is new, whatever the heartbeat says', async () => {
    const t = setup();
    t.beat(null);
    t.at(6 * MIN - 1);
    await t.watchdog.check();
    expect(t.onDead).not.toHaveBeenCalled();
  });

  it('leaves a worker alone whose heartbeat is fresh', async () => {
    const t = setup();
    t.at(60 * MIN);
    t.beat(60 * MIN - 20_000);
    await t.watchdog.check();
    expect(t.onDead).not.toHaveBeenCalled();
    expect(t.log).not.toHaveBeenCalled();
  });

  it('leaves a worker alone whose heartbeat is late but within the time', async () => {
    const t = setup();
    t.at(60 * MIN);
    t.beat(60 * MIN - 5 * MIN);
    await t.watchdog.check();
    expect(t.onDead).not.toHaveBeenCalled();
  });

  it('ends the container when the heartbeat is older than the time, and says why', async () => {
    const t = setup();
    t.at(60 * MIN);
    t.beat(60 * MIN - 5 * MIN - 1);
    await t.watchdog.check();
    expect(t.onDead).toHaveBeenCalledTimes(1);
    expect(t.onDead).toHaveBeenCalledWith('the worker has been silent for 5.0 min');
    expect(t.log).toHaveBeenCalledWith(
      'error',
      'the worker is not running: the container is restarted',
      {
        reason: 'the worker has been silent for 5.0 min',
      },
    );
  });

  it('ends the container for a worker that never wrote a heartbeat, once the new container had its time', async () => {
    const t = setup();
    t.beat(null);
    t.at(6 * MIN);
    await t.watchdog.check();
    expect(t.onDead).toHaveBeenCalledWith('the worker has written no heartbeat in 6.0 min');
  });

  it('is not misled by an old heartbeat from the run before: the new container has its time first', async () => {
    const t = setup();
    // the row of yesterday is still there while the worker of this container comes up
    t.beat(-19 * 60 * MIN);
    t.at(2 * MIN);
    await t.watchdog.check();
    expect(t.onDead).not.toHaveBeenCalled();
  });

  it('acts once only', async () => {
    const t = setup();
    t.at(60 * MIN);
    t.beat(0);
    await t.watchdog.check();
    await t.watchdog.check();
    expect(t.onDead).toHaveBeenCalledTimes(1);
  });

  describe('when the database cannot be read', () => {
    it('waits: that alone says nothing about the worker', async () => {
      const t = setup();
      t.unreadable();
      t.at(60 * MIN);
      await t.watchdog.check();
      t.at(60 * MIN + 4 * MIN + 59_000);
      await t.watchdog.check();
      expect(t.onDead).not.toHaveBeenCalled();
    });

    it('ends the container when it lasts as long as the silence of a worker would', async () => {
      const t = setup();
      t.unreadable();
      t.at(60 * MIN);
      await t.watchdog.check();
      t.at(65 * MIN);
      await t.watchdog.check();
      expect(t.onDead).toHaveBeenCalledWith('the database could not be read for 5.0 min');
    });

    it('starts counting again once it could be read', async () => {
      const t = setup();
      t.unreadable();
      t.at(60 * MIN);
      await t.watchdog.check();
      t.beat(63 * MIN);
      t.at(63 * MIN);
      await t.watchdog.check();
      t.unreadable();
      t.at(67 * MIN);
      await t.watchdog.check();
      expect(t.onDead).not.toHaveBeenCalled();
    });
  });

  describe('on its own timer', () => {
    it('looks every half minute once the new container has had its time, and stops when told', async () => {
      const t = setup();
      t.beat(null);
      await vi.advanceTimersByTimeAsync(0);
      expect(t.onDead).not.toHaveBeenCalled();
      // the timer runs on fake time but `now` is the test's own clock
      t.at(7 * MIN);
      await vi.advanceTimersByTimeAsync(30_000);
      expect(t.onDead).toHaveBeenCalledTimes(1);
    });

    it('does not look at all after it has been stopped', async () => {
      const t = setup();
      t.beat(null);
      t.at(7 * MIN);
      t.watchdog.stop();
      await vi.advanceTimersByTimeAsync(10 * MIN);
      expect(t.onDead).not.toHaveBeenCalled();
    });

    it('does not keep the process alive by itself', () => {
      const timer = vi.spyOn(globalThis, 'setInterval');
      setup();
      const handle = timer.mock.results[0]?.value as { hasRef?: () => boolean } | undefined;
      expect(typeof handle?.hasRef).toBe('function');
      expect(handle?.hasRef?.()).toBe(false);
      timer.mockRestore();
    });
  });
});
