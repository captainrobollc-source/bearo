import { EventEmitter } from 'node:events';
import type { ServerEvent, Notice } from '@dot/shared';
import { uid, now } from './util.js';

/**
 * Process-wide event hub.
 *  - `event`: ServerEvent fan-out to WebSocket clients (and Telegram for some types).
 *  - internal typed signals for decoupled subsystems.
 */
class Hub extends EventEmitter {
  constructor() {
    super();
    this.setMaxListeners(100);
  }

  send(e: ServerEvent) {
    this.emit('event', e);
  }

  notice(n: Omit<Notice, 'id' | 'createdAt' | 'body' | 'taskId' | 'profileId'> & Partial<Notice>) {
    const notice: Notice = {
      id: uid('ntc'),
      createdAt: now(),
      body: null,
      taskId: null,
      profileId: null,
      ...n,
    };
    this.send({ type: 'notice', notice });
    this.emit('notice', notice);
    return notice;
  }
}

export const hub = new Hub();
