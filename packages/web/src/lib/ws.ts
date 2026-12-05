import type { Bootstrap, ClientEvent, ServerEvent } from '@dot/shared';
import { api, getToken } from './api';
import { applyEvent, hydrate, useDot } from '../store';

let socket: WebSocket | null = null;
let attempt = 0;
let everOpened = false;
let reconnectTimer: number | null = null;
let started = false;
const subscriptions = new Map<string, number>(); // sessionId -> refcount

export async function loadBootstrap() {
  const b = await api<Bootstrap>('/api/bootstrap');
  hydrate(b);
}

function wsUrl(token: string) {
  const proto = window.location.protocol === 'https:' ? 'wss' : 'ws';
  return `${proto}://${window.location.host}/ws?token=${encodeURIComponent(token)}`;
}

function scheduleReconnect() {
  if (reconnectTimer !== null) return;
  const delay = Math.min(10_000, 500 * 2 ** attempt) * (0.75 + Math.random() * 0.5);
  attempt += 1;
  useDot.setState({ connection: everOpened ? 'reconnecting' : 'connecting' });
  reconnectTimer = window.setTimeout(() => {
    reconnectTimer = null;
    void connect();
  }, delay);
}

async function connect() {
  let token: string;
  try {
    token = await getToken(attempt > 0);
  } catch {
    scheduleReconnect();
    return;
  }
  const ws = new WebSocket(wsUrl(token));
  socket = ws;
  ws.onopen = async () => {
    const wasReconnect = everOpened;
    everOpened = true;
    attempt = 0;
    useDot.setState({ connection: 'open' });
    for (const id of subscriptions.keys()) rawSend({ type: 'browser.subscribe', sessionId: id });
    if (wasReconnect || !useDot.getState().ready) {
      try {
        await loadBootstrap();
      } catch {
        /* the next event or reconnect will retry */
      }
    }
  };
  ws.onmessage = (ev) => {
    if (typeof ev.data !== 'string') return;
    try {
      applyEvent(JSON.parse(ev.data) as ServerEvent);
    } catch (err) {
      console.warn('[dot] bad event', err);
    }
  };
  ws.onclose = () => {
    if (socket === ws) socket = null;
    scheduleReconnect();
  };
  ws.onerror = () => {
    try {
      ws.close();
    } catch {
      /* ignore */
    }
  };
}

function rawSend(evt: ClientEvent) {
  if (socket && socket.readyState === WebSocket.OPEN) {
    socket.send(JSON.stringify(evt));
    return true;
  }
  return false;
}

export const dotSocket = {
  start() {
    if (started) return;
    started = true;
    void connect();
    // Keep NAT/proxies honest and detect half-open sockets.
    window.setInterval(() => rawSend({ type: 'ping' }), 25_000);
  },
  send: rawSend,
  subscribe(sessionId: string) {
    const n = subscriptions.get(sessionId) ?? 0;
    subscriptions.set(sessionId, n + 1);
    if (n === 0) rawSend({ type: 'browser.subscribe', sessionId });
  },
  unsubscribe(sessionId: string) {
    const n = subscriptions.get(sessionId) ?? 0;
    if (n <= 1) {
      subscriptions.delete(sessionId);
      rawSend({ type: 'browser.unsubscribe', sessionId });
    } else subscriptions.set(sessionId, n - 1);
  },
};

/** Boot: token -> bootstrap -> websocket. Throws a friendly error if the daemon is down. */
export async function boot() {
  try {
    await getToken(true);
    await loadBootstrap();
  } catch (err) {
    useDot.setState({
      bootError: err instanceof Error ? err.message : 'Unable to reach the daemon',
    });
    throw err;
  }
  dotSocket.start();
}
