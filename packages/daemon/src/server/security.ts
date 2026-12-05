import fs from 'node:fs';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import type { IncomingHttpHeaders } from 'node:http';
import { paths } from '../core/config.js';
import { registerSecret } from '../core/vault.js';

/**
 * Local-only API security:
 *  - the server binds to 127.0.0.1;
 *  - the Host header must name a loopback host (blocks DNS-rebinding);
 *  - browser requests from other sites are refused (Origin / Sec-Fetch-Site);
 *  - every /api call and the WebSocket carry a random per-install token.
 */

let token: string | null = null;

/** The session token, persisted in data/session.token so the desktop shell and CLI can read it. */
export function sessionToken(): string {
  if (token) return token;
  try {
    const t = fs.readFileSync(paths.token, 'utf8').trim();
    if (t.length >= 32) {
      registerSecret(t);
      return (token = t);
    }
  } catch {
    /* first run */
  }
  token = randomBytes(32).toString('base64url');
  fs.writeFileSync(paths.token, token, { mode: 0o600 });
  // Never shown to the model or stored in a transcript, even if a page or file echoes it.
  registerSecret(token);
  return token;
}

export function tokenMatches(candidate: unknown): boolean {
  if (typeof candidate !== 'string' || !candidate) return false;
  const a = Buffer.from(candidate);
  const b = Buffer.from(sessionToken());
  return a.length === b.length && timingSafeEqual(a, b);
}

function loopbackHostname(h: string): boolean {
  return h === 'localhost' || h === '127.0.0.1' || h === '[::1]' || h === '::1' || h.endsWith('.localhost');
}

/** Host header (any port) must be loopback. */
export function isLoopbackHost(host: string | undefined): boolean {
  if (!host) return false;
  try {
    return loopbackHostname(new URL(`http://${host}`).hostname);
  } catch {
    return false;
  }
}

/** Origin, when present, must be a loopback http(s) origin or the desktop shell. */
export function originAllowed(origin: string | undefined): boolean {
  if (!origin) return true; // non-browser clients (CLI, desktop main process)
  if (origin === 'null') return false;
  try {
    const u = new URL(origin);
    if (u.protocol === 'file:' || u.protocol === 'app:') return true;
    return (u.protocol === 'http:' || u.protocol === 'https:') && loopbackHostname(u.hostname);
  } catch {
    return false;
  }
}

/** Refuse anything a browser marks as coming from another site. */
export function sameSiteRequest(headers: IncomingHttpHeaders): boolean {
  const site = headers['sec-fetch-site'];
  if (site === 'cross-site') return false;
  const origin = typeof headers.origin === 'string' ? headers.origin : undefined;
  return originAllowed(origin);
}
