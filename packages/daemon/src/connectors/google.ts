import { createHash, randomBytes } from 'node:crypto';
import { env, findAccount } from '../core/config.js';
import { hub } from '../core/hub.js';
import { logger } from '../core/log.js';
import { keychainDelete, keychainGet, keychainSet } from '../core/vault.js';

const log = logger('google');

export const GOOGLE_SCOPES = [
  'https://www.googleapis.com/auth/gmail.modify',
  'https://www.googleapis.com/auth/calendar',
  'openid',
  'email',
];

/** Asked for only by a Google Drive connection's own sign-in: read any file, write only files Clara creates. */
export const DRIVE_SCOPES = ['https://www.googleapis.com/auth/drive.readonly', 'https://www.googleapis.com/auth/drive.file'];

/** Also asked for by the Drive sign-in: changing existing Sheets and Docs (each change still needs the user's approval). */
export const SHEETS_SCOPE = 'https://www.googleapis.com/auth/spreadsheets';
export const DOCS_SCOPE = 'https://www.googleapis.com/auth/documents';
export const EDIT_SCOPES = [SHEETS_SCOPE, DOCS_SCOPE];

export const isGoogleType = (t: string) => t === 'gmail' || t === 'gcal' || t === 'gdrive';

interface StoredToken {
  access_token: string;
  refresh_token: string;
  expires_at: number;
  scope: string;
  email: string;
}

const pending = new Map<string, { accountId: string; verifier: string; email: string; at: number }>();
const startNonce = randomBytes(12).toString('base64url');

export const googleConfigured = () => !!(env.googleClientId && env.googleClientSecret);
const redirectUri = () => `${env.publicUrl()}/oauth/google/callback`;
const keyFor = (email: string) => `dot-clone/google-oauth:${email.toLowerCase()}`;

/** URL the UI opens to (re)connect an account. Includes a nonce so random sites can't trigger it. */
export function authStartUrl(accountId: string): string {
  return `${env.publicUrl()}/oauth/google/start?account=${encodeURIComponent(accountId)}&n=${startNonce}`;
}

export function buildConsentUrl(accountId: string, nonce: string): string {
  if (nonce !== startNonce) throw new Error('Expired link — reopen it from the Connections page.');
  const acct = findAccount(accountId);
  if (!acct || !isGoogleType(acct.type)) throw new Error(`Unknown Google account ${accountId}`);
  if (!googleConfigured()) throw new Error('Add the Google client ID and secret in Settings → Google sign-in first.');
  const verifier = randomBytes(32).toString('base64url');
  const challenge = createHash('sha256').update(verifier).digest('base64url');
  const state = randomBytes(16).toString('base64url');
  for (const [k, v] of pending) if (Date.now() - v.at > 15 * 60_000 || pending.size > 50) pending.delete(k);
  pending.set(state, { accountId, verifier, email: acct.email ?? '', at: Date.now() });
  const p = new URLSearchParams({
    client_id: env.googleClientId,
    redirect_uri: redirectUri(),
    response_type: 'code',
    scope: scopesFor(acct.type).join(' '),
    access_type: 'offline',
    prompt: 'consent',
    // Keep what this address already granted Clara (Gmail/Calendar or Drive) in the new token.
    include_granted_scopes: 'true',
    state,
    code_challenge: challenge,
    code_challenge_method: 'S256',
  });
  if (acct.email) p.set('login_hint', acct.email);
  return `https://accounts.google.com/o/oauth2/v2/auth?${p}`;
}

/**
 * What each connection's own sign-in asks for. Drive is asked for only by the Drive connection's sign-in, so a school
 * that blocks Drive can't block Gmail/Calendar sign-ins for the same address. include_granted_scopes=true (set in
 * buildConsentUrl) makes Google fold earlier grants into the new token, so signing in for one never drops the other.
 */
function scopesFor(type: string): string[] {
  return type === 'gdrive' ? ['openid', 'email', ...DRIVE_SCOPES, ...EDIT_SCOPES] : GOOGLE_SCOPES;
}

/**
 * Is the stored sign-in for this address missing a permission this connection needs? (A Drive-only sign-in doesn't
 * cover Gmail.) A token saved before Clara recorded scopes says nothing, and counts as fine.
 */
export async function missingScope(email: string, needed: string): Promise<boolean> {
  const scopes = await grantedScopes(email);
  return scopes.length > 0 && !scopes.includes(needed);
}

/** Scopes the stored sign-in for this address actually has. */
export async function grantedScopes(email: string): Promise<string[]> {
  return ((await loadToken(email))?.scope ?? '').split(/\s+/).filter(Boolean);
}

export async function handleCallback(code: string, state: string): Promise<{ email: string; accountId: string }> {
  const p = pending.get(state);
  pending.delete(state);
  if (!p || Date.now() - p.at > 15 * 60_000) throw new Error('OAuth state mismatch or expired. Start again from the Connections page.');
  const res = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      code,
      client_id: env.googleClientId,
      client_secret: env.googleClientSecret,
      redirect_uri: redirectUri(),
      grant_type: 'authorization_code',
      code_verifier: p.verifier,
    }),
  });
  if (!res.ok) throw new Error(`Token exchange failed: ${await res.text()}`);
  const j = (await res.json()) as { access_token: string; refresh_token?: string; expires_in: number; scope: string; id_token?: string };
  let email = p.email;
  if (j.id_token) {
    try {
      const payload = JSON.parse(Buffer.from(j.id_token.split('.')[1]!, 'base64url').toString('utf8')) as { email?: string };
      if (payload.email) email = payload.email;
    } catch {
      /* ignore */
    }
  }
  if (p.email && email.toLowerCase() !== p.email.toLowerCase()) {
    throw new Error(`You signed in as ${email}, but this account is configured for ${p.email}. Try again with the right Google account.`);
  }
  if (!j.refresh_token) {
    const prev = await loadToken(email);
    if (!prev) throw new Error('Google did not return a refresh token. Remove Clara from your Google account permissions and reconnect.');
    j.refresh_token = prev.refresh_token;
  }
  const tok: StoredToken = {
    access_token: j.access_token,
    refresh_token: j.refresh_token!,
    expires_at: Date.now() + (j.expires_in - 60) * 1000,
    scope: j.scope,
    email,
  };
  await keychainSet(keyFor(email), JSON.stringify(tok));
  // The start nonce stays valid for this run: rotating it here would break the sign-in links already shown for
  // other accounts. It only keeps other websites from starting the flow; the callback's state + PKCE do the rest.
  log.info(`connected Google account ${email}`);
  hub.emit('google.connected', email);
  return { email, accountId: p.accountId };
}

async function loadToken(email: string): Promise<StoredToken | null> {
  const raw = await keychainGet(keyFor(email));
  if (!raw) return null;
  try {
    return JSON.parse(raw) as StoredToken;
  } catch {
    return null;
  }
}

/** Drop the stored sign-in for an address (and best-effort revoke it at Google). */
export async function forgetGoogleToken(email: string) {
  const tok = await loadToken(email);
  if (!tok) return;
  await keychainDelete(keyFor(email));
  fetch(`https://oauth2.googleapis.com/revoke?token=${encodeURIComponent(tok.refresh_token)}`, { method: 'POST', signal: AbortSignal.timeout(8000) }).catch(() => undefined);
  log.info(`forgot Google sign-in for ${email}`);
}

export async function hasGoogleToken(email: string | undefined): Promise<boolean> {
  return !!email && !!(await loadToken(email));
}

export async function accessToken(email: string): Promise<string> {
  const tok = await loadToken(email);
  if (!tok) throw new GoogleAuthError(`Google account ${email} is not connected yet.`);
  if (Date.now() < tok.expires_at) return tok.access_token;
  const res = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      client_id: env.googleClientId,
      client_secret: env.googleClientSecret,
      refresh_token: tok.refresh_token,
      grant_type: 'refresh_token',
    }),
  });
  if (!res.ok) {
    const body = await res.text();
    if (/invalid_grant/.test(body)) throw new GoogleAuthError(`Google access for ${email} was revoked or expired. Reconnect it in Connections.`);
    throw new Error(`Token refresh failed: ${body}`);
  }
  const j = (await res.json()) as { access_token: string; expires_in: number; scope?: string };
  tok.access_token = j.access_token;
  if (j.scope) tok.scope = j.scope;
  tok.expires_at = Date.now() + (j.expires_in - 60) * 1000;
  await keychainSet(keyFor(email), JSON.stringify(tok));
  return tok.access_token;
}

export class GoogleAuthError extends Error {
  constructor(m: string) {
    super(m);
    this.name = 'GoogleAuthError';
  }
}

/** Authenticated fetch that hands back the raw response (downloads, exports, uploads). */
export async function gfetchRaw(email: string, url: string, init: RequestInit = {}): Promise<Response> {
  const token = await accessToken(email);
  // Its own time limit (downloads and uploads get longer), so a stalled connection can't hang a task forever.
  const res = await fetch(url, { signal: AbortSignal.timeout(180_000), ...init, headers: { authorization: `Bearer ${token}`, ...(init.headers ?? {}) } });
  if (res.status === 401) throw new GoogleAuthError(`Google rejected the token for ${email}; reconnect it in Connections.`);
  if (!res.ok) throw new Error(friendlyGoogleError(res.status, (await res.text()).slice(0, 600)));
  return res;
}

/** Google's API errors, in words a person can act on. */
export function friendlyGoogleError(status: number, body: string): string {
  const api = body.match(/(Gmail|Calendar|Drive|Google Drive|Google Sheets|Google Docs) API has not been used|accessNotConfigured|SERVICE_DISABLED/i);
  if (api) {
    // The error names the service it is about; the API names are a fallback.
    const SERVICES: Array<[string, string, RegExp]> = [
      ['sheets.googleapis.com', 'Google Sheets API', /sheets/i],
      ['docs.googleapis.com', 'Google Docs API', /google docs/i],
      ['drive.googleapis.com', 'Google Drive API', /drive/i],
      ['calendar-json.googleapis.com', 'Calendar API', /calendar/i],
      ['gmail.googleapis.com', 'Gmail API', /gmail/i],
    ];
    const hit = SERVICES.find(([host]) => body.includes(host)) ?? SERVICES.find(([, , re]) => re.test(body));
    const [lib, which] = hit ?? ['gmail.googleapis.com', 'API'];
    return `Turn on the ${which} in your Google Cloud project (console.cloud.google.com/apis/library/${lib}), wait a minute, then check again.`;
  }
  if (status === 403 && /insufficient|scope/i.test(body)) return 'Google didn’t grant that permission — sign in with Google again from Connections and allow everything Clara asks for.';
  if (status === 404) return 'Google couldn’t find that item (it may be deleted, or not shared with this account).';
  return `Google API ${status}: ${body.slice(0, 300)}`;
}

/** Authenticated JSON fetch against Google APIs. */
export async function gfetch<T>(email: string, url: string, init: RequestInit = {}): Promise<T> {
  const token = await accessToken(email);
  const res = await fetch(url, {
    signal: AbortSignal.timeout(60_000),
    ...init,
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', ...(init.headers ?? {}) },
  });
  if (res.status === 401) throw new GoogleAuthError(`Google rejected the token for ${email}; reconnect it in Connections.`);
  if (!res.ok) throw new Error(friendlyGoogleError(res.status, (await res.text()).slice(0, 600)));
  if (res.status === 204) return undefined as T;
  return (await res.json()) as T;
}
