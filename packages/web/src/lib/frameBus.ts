import type { BrowserFrame } from '@dot/shared';

type Listener = (frame: BrowserFrame) => void;

const listeners = new Map<string, Set<Listener>>();
const latest = new Map<string, BrowserFrame>();

/** High-frequency screencast frames bypass the React store and go straight to the <img>. */
export const frameBus = {
  emit(frame: BrowserFrame) {
    latest.set(frame.sessionId, frame);
    listeners.get(frame.sessionId)?.forEach((l) => l(frame));
  },
  on(sessionId: string, fn: Listener): () => void {
    let set = listeners.get(sessionId);
    if (!set) listeners.set(sessionId, (set = new Set()));
    set.add(fn);
    const last = latest.get(sessionId);
    if (last) fn(last);
    return () => {
      set.delete(fn);
      if (set.size === 0) listeners.delete(sessionId);
    };
  },
  forget(sessionId: string) {
    latest.delete(sessionId);
  },
};
