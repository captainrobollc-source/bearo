import type { DaemonStatus } from '@dot/shared';
import { VERSION } from '../core/config.js';
import { hub } from '../core/hub.js';
import { debounce, now } from '../core/util.js';
import { llm } from '../llm/router.js';
import { runner } from '../agent/runner.js';
import { heartbeat } from '../agent/heartbeat.js';
import { browser } from '../browser/manager.js';
import { pendingApprovals } from '../store/approvals.js';
import { liveTasks } from '../store/tasks.js';

const startedAt = now();

export function computeStatus(): DaemonStatus {
  const live = liveTasks();
  const pending = pendingApprovals().length;
  const waitingOnHuman = live.filter((t) => t.status === 'waiting_human' || t.status === 'takeover').length;
  const takeoverActive = browser.takeoverActive();
  const busy = runner.activeCount() > 0;
  return {
    orb: pending || waitingOnHuman || takeoverActive ? 'waiting' : busy ? 'working' : 'idle',
    paused: runner.paused,
    activeTasks: live.filter((t) => !t.foreground).length,
    pendingApprovals: pending,
    waitingOnHuman,
    takeoverActive,
    signingInByHand: browser.openByHandProfiles(),
    foregroundBusy: runner.foregroundBusy(),
    llm: llm.current(),
    nextHeartbeatAt: heartbeat.nextAt,
    lastHeartbeatAt: heartbeat.lastAt,
    startedAt,
    version: VERSION,
  };
}

let last = '';

const publish = debounce(() => {
  const status = computeStatus();
  const key = JSON.stringify(status);
  if (key === last) return;
  last = key;
  hub.send({ type: 'status', status });
}, 120);

/** Recompute and broadcast DaemonStatus whenever anything that feeds it changes. */
export function startStatusService() {
  for (const ev of ['status.dirty', 'task.changed', 'task.finished', 'task.cancelled', 'approval.created', 'approval.decided', 'settings', 'takeover.released']) {
    hub.on(ev, () => publish());
  }
  // Safety net for anything that changes without an event (e.g. LLM provider availability).
  setInterval(() => publish(), 30_000).unref();
  publish();
}
