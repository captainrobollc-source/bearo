import { logger } from '../core/log.js';
import { errMsg, now } from '../core/util.js';
import { runner } from '../agent/runner.js';
import { billsTick } from './bills.js';
import { scanFollowUps } from './followups.js';
import { refreshShipments } from './shipments.js';
import { runDueWatches } from './watcher.js';

const log = logger('trackers');

/** One clock for every tracker: watches when due, bills hourly, packages every 30 min (each every 4 h), follow-ups every 2 h. */
class TrackerClock {
  private timer: NodeJS.Timeout | null = null;
  private busy = new Set<string>();
  private last: Record<string, number> = { bills: 0, shipments: now() - 25 * 60_000, followups: now() - 115 * 60_000 };

  start() {
    this.timer = setInterval(() => this.tick(), 60_000);
    setTimeout(() => this.tick(), 20_000);
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
  }

  private run(name: string, every: number, fn: () => Promise<unknown> | unknown) {
    if (this.busy.has(name) || now() - (this.last[name] ?? 0) < every) return;
    this.busy.add(name);
    this.last[name] = now();
    Promise.resolve()
      .then(fn)
      .catch((e) => log.warn(`${name}: ${errMsg(e)}`))
      .finally(() => this.busy.delete(name));
  }

  /** Run a job now (e.g. "Check for follow-ups" from the UI). */
  kick(name: 'followups' | 'shipments' | 'bills') {
    this.last[name] = 0;
    this.tick();
  }

  tick() {
    if (runner.paused) return;
    this.run('watches', 0, runDueWatches);
    this.run('bills', 60 * 60_000, billsTick);
    this.run('shipments', 30 * 60_000, () => refreshShipments());
    this.run('followups', 2 * 3600_000, () => scanFollowUps({ enqueue: (id) => runner.enqueue(id), paused: runner.paused }));
  }
}

export const trackers = new TrackerClock();
