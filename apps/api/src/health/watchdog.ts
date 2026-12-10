import type { ReadinessReader } from './readiness';

type Log = (level: 'info' | 'error', message: string, details?: Record<string, unknown>) => void;

export interface WorkerWatchdogOptions {
  readonly reader: ReadinessReader;
  readonly now: () => number;
  /** The worker is dead when its heartbeat is older than this, or when the database cannot be read for this long. */
  readonly silentMs: number;
  /** Nothing is judged for this long after the start: the worker needs about two minutes to come up on the free host. */
  readonly graceMs: number;
  readonly everyMs: number;
  /** Called once, when the worker is judged dead: the process ends, and the container with it. */
  readonly onDead: (reason: string) => void;
  readonly log: Log;
}

/** The worker writes its heartbeat every 15 seconds: five minutes of none is not a slow worker. */
export const WATCHDOG_DEFAULTS = {
  silentMs: 5 * 60_000,
  graceMs: 6 * 60_000,
  everyMs: 30_000,
} as const;

const minutes = (ms: number): string => (ms / 60_000).toFixed(1);

/**
 * For the one container that runs the worker and the website together (`VMGS_ROLE=both`, the free host). The host restarts
 * a container whose process ends, and `entry.sh` ends the container when any of its processes ends, but a worker that is
 * alive and does nothing (hung, or stopped for a failure and never exited) ended nothing: the website went on answering
 * with a price from the day before, for as long as nobody redeployed. The website watches the worker's heartbeat, and
 * when it has been silent for `silentMs` the website ends itself: the container stops and the host starts it again.
 */
export class WorkerWatchdog {
  private readonly options: WorkerWatchdogOptions;
  private startedAt = 0;
  private timer: ReturnType<typeof setInterval> | null = null;
  private unreadableSince: number | null = null;
  private checking = false;
  private dead = false;

  constructor(options: WorkerWatchdogOptions) {
    this.options = options;
  }

  start(): void {
    if (this.timer !== null) return;
    this.startedAt = this.options.now();
    this.timer = setInterval(() => {
      void this.check();
    }, this.options.everyMs);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer !== null) clearInterval(this.timer);
    this.timer = null;
  }

  /** One look at the heartbeat (the timer calls it; it never rejects). */
  async check(): Promise<void> {
    const { reader, now, silentMs, graceMs } = this.options;
    if (this.dead || this.checking) return;
    if (now() - this.startedAt < graceMs) return;
    this.checking = true;
    try {
      let beat: number | null;
      try {
        beat = (await reader.facts()).workerHeartbeatAt;
        this.unreadableSince = null;
      } catch {
        // The database cannot be reached: the worker cannot write either. It is only the end of this container when it lasts.
        this.unreadableSince ??= now();
        const down = now() - this.unreadableSince;
        if (down >= silentMs) this.die(`the database could not be read for ${minutes(down)} min`);
        return;
      }
      if (beat === null) {
        this.die(`the worker has written no heartbeat in ${minutes(now() - this.startedAt)} min`);
      } else if (now() - beat > silentMs) {
        this.die(`the worker has been silent for ${minutes(now() - beat)} min`);
      }
    } finally {
      this.checking = false;
    }
  }

  private die(reason: string): void {
    this.dead = true;
    this.stop();
    this.options.log('error', 'the worker is not running: the container is restarted', { reason });
    this.options.onDead(reason);
  }
}
