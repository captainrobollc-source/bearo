import type { Settings } from '@dot/shared';
import { config, env } from './config.js';
import { kvGet, kvSet } from './db.js';
import { hub } from './hub.js';

const defaults: Settings = {
  theme: 'dark',
  heartbeatMinutes: 15,
  proactive: true,
  quietHours: { enabled: true, start: '22:30', end: '07:30' },
  telegramAlerts: 'urgent',
  browserWindowMode: 'offscreen',
  llmProvider: (['anthropic', 'openai', 'gemini', 'local'].includes(env.llmProvider) ? env.llmProvider : 'auto') as Settings['llmProvider'],
  llmModel: env.llmModel,
  fastModel: env.fastModel,
  reasoningEffort: 'medium',
  voiceEngine: 'webspeech',
  maxConcurrentTasks: 3,
  defaultProfileId: config.defaultProfile,
  crossProfileConflicts: true,
  followUpDays: 3,
  billReminderDays: 3,
};

let current: Settings = { ...defaults, ...kvGet<Partial<Settings>>('settings', {}) };
if (!config.profiles.some((p) => p.id === current.defaultProfileId)) current.defaultProfileId = config.defaultProfile;

export function getSettings(): Settings {
  return current;
}

export function updateSettings(patch: Partial<Settings>): Settings {
  const next: Settings = { ...current, ...patch };
  next.heartbeatMinutes = Math.min(24 * 60, Math.max(1, Math.round(Number(next.heartbeatMinutes) || defaults.heartbeatMinutes)));
  next.maxConcurrentTasks = Math.min(10, Math.max(1, Math.round(Number(next.maxConcurrentTasks) || 3)));
  next.followUpDays = Math.min(30, Math.max(0, Math.round(Number(next.followUpDays ?? defaults.followUpDays))));
  next.billReminderDays = Math.min(14, Math.max(0, Math.round(Number(next.billReminderDays ?? defaults.billReminderDays))));
  if (!config.profiles.some((p) => p.id === next.defaultProfileId)) next.defaultProfileId = config.defaultProfile;
  if (!['none', 'low', 'medium', 'high'].includes(next.reasoningEffort)) next.reasoningEffort = defaults.reasoningEffort;
  if (patch.quietHours) next.quietHours = { ...current.quietHours, ...patch.quietHours };
  current = next;
  kvSet('settings', current);
  hub.send({ type: 'settings', settings: current });
  hub.emit('settings', current);
  return current;
}
