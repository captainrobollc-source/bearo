import type { Server } from 'node:http';
import { WebSocketServer, WebSocket } from 'ws';
import type { BrowserInputEvent, ClientEvent, ServerEvent } from '@dot/shared';
import { hub } from '../core/hub.js';
import { logger } from '../core/log.js';
import { browser } from '../browser/manager.js';
import { isLoopbackHost, originAllowed, tokenMatches } from './security.js';

const log = logger('ws');

/** Drop screencast frames for a client whose socket is backed up instead of queueing them. */
const FRAME_BACKLOG_LIMIT = 3 * 1024 * 1024;

interface Client {
  ws: WebSocket;
  subs: Set<string>;
  alive: boolean;
}

function validInput(e: unknown): e is BrowserInputEvent {
  if (!e || typeof e !== 'object') return false;
  const ev = e as Record<string, unknown>;
  if (ev.kind === 'mouse') return typeof ev.x === 'number' && typeof ev.y === 'number' && typeof ev.type === 'string';
  if (ev.kind === 'key') return typeof ev.key === 'string' && typeof ev.type === 'string';
  if (ev.kind === 'text') return typeof ev.text === 'string' && ev.text.length <= 10_000;
  return false;
}

export function attachWebSocket(server: Server) {
  const wss = new WebSocketServer({ noServer: true, maxPayload: 256 * 1024 });
  const clients = new Set<Client>();

  server.on('upgrade', (req, socket, head) => {
    const url = new URL(req.url ?? '/', 'http://localhost');
    const deny = (code: number, msg: string) => {
      socket.write(`HTTP/1.1 ${code} ${msg}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
      socket.destroy();
    };
    if (url.pathname !== '/ws') return deny(404, 'Not Found');
    if (!isLoopbackHost(req.headers.host) || !originAllowed(req.headers.origin)) return deny(403, 'Forbidden');
    if (!tokenMatches(url.searchParams.get('token'))) return deny(401, 'Unauthorized');
    wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws, req));
  });

  wss.on('connection', (ws: WebSocket) => {
    const c: Client = { ws, subs: new Set(), alive: true };
    clients.add(c);
    ws.on('pong', () => (c.alive = true));
    ws.on('message', (raw, isBinary) => {
      if (isBinary) return;
      let evt: ClientEvent;
      try {
        evt = JSON.parse(raw.toString()) as ClientEvent;
      } catch {
        return;
      }
      c.alive = true;
      switch (evt.type) {
        case 'browser.subscribe':
          if (typeof evt.sessionId === 'string' && !c.subs.has(evt.sessionId) && browser.get(evt.sessionId)) {
            c.subs.add(evt.sessionId);
            void browser.subscribe(evt.sessionId);
          }
          break;
        case 'browser.unsubscribe':
          if (c.subs.delete(evt.sessionId)) void browser.unsubscribe(evt.sessionId);
          break;
        case 'browser.input':
          // The manager ignores input unless the human holds control (Take Over).
          if (typeof evt.sessionId === 'string' && validInput(evt.event)) void browser.input(evt.sessionId, evt.event).catch((e) => log.debug('input', e));
          break;
        case 'ping':
          break;
      }
    });
    ws.on('close', () => {
      clients.delete(c);
      for (const id of c.subs) void browser.unsubscribe(id);
      c.subs.clear();
    });
    ws.on('error', () => ws.terminate());
  });

  hub.on('event', (e: ServerEvent) => {
    if (e.type === 'browser.frame') {
      let data: string | null = null;
      for (const c of clients) {
        if (!c.subs.has(e.frame.sessionId) || c.ws.readyState !== WebSocket.OPEN) continue;
        if (c.ws.bufferedAmount > FRAME_BACKLOG_LIMIT) continue;
        c.ws.send((data ??= JSON.stringify(e)));
      }
      return;
    }
    if (e.type === 'browser.closed') {
      for (const c of clients) c.subs.delete(e.id);
    }
    const data = JSON.stringify(e);
    for (const c of clients) if (c.ws.readyState === WebSocket.OPEN) c.ws.send(data);
  });

  // Heartbeat: drop half-open sockets so their screencast subscriptions are released.
  const timer = setInterval(() => {
    for (const c of clients) {
      if (!c.alive) {
        c.ws.terminate();
        continue;
      }
      c.alive = false;
      try {
        c.ws.ping();
      } catch {
        /* closing */
      }
    }
  }, 30_000);
  timer.unref();

  return {
    count: () => clients.size,
    close() {
      clearInterval(timer);
      for (const c of clients) c.ws.close(1001, 'Daemon shutting down');
      wss.close();
    },
  };
}
