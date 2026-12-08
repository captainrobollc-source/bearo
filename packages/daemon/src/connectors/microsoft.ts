/**
 * Microsoft sign-in (Outlook mail and calendar) and Microsoft Graph requests. The user registers their own app in
 * Microsoft Entra (a "Mobile and desktop" public client, so no secret is needed) and pastes its client ID in Clara.
 * Sign-in is the authorization-code flow with PKCE over a loopback redirect, like Google's; tokens live in the OS keychain.
 */
import { createHash, randomBytes } from 'node:crypto';
import { env, findAccount } from '../core/config.js';
import { hub } from '../core/hub.js';
import { logger } from '../core/log.js';
import { keychainDelete, keychainGet, keychainSet } from '../core/vault.js';

const log = logger('microsoft');

export const MS_SCOPES = ['offline_access', 'openid', 'email', 'profile', 'User.Read', 'Mail.ReadWrite', 'Mail.Send', 'Calendars.ReadWrite'];
export const GRAPH = 'https://graph.microsoft.com/v1.0';

export const isMicrosoftType = (t: string) => t === 'outlook' || t === 'outlookcal';

interface StoredToken {
  access_token: string;
  refresh_token: string;
  expires_at: number;
  scope: string;
  email: string;
}

const pending = new Map<string, { accountId: string; verifier: string; email: string; at: number }>();
const startNonce = randomBytes(12).toString('base64url');

export const microsoftConfigured = () => !!env.msClientId;
const authority = () => `https://login.microsoftonline.com/${encodeURIComponent(env.msTenant)}/oauth2/v2.0`;
const redirectUri = () => `${env.publicUrl()}/oauth/microsoft/callback`;
const keyFor = (email: string) => `dot-clone/microsoft-oauth:${email.toLowerCase()}`;

export class MicrosoftAuthError extends Error {
  constructor(m: string) {
    super(m);
    this.name = 'MicrosoftAuthError';
  }
}

/** URL the UI opens to (re)connect an account. The nonce keeps other websites from starting the flow. */
export function msAuthStartUrl(accountId: string): string {
  return `${env.publicUrl()}/oauth/microsoft/start?account=${encodeURIComponent(accountId)}&n=${startNonce}`;
}

export function buildMsConsentUrl(accountId: string, nonce: string): string {
  if (nonce !== startNonce) throw new Error('Expired link — reopen it from the Connections page.');
  const acct = findAccount(accountId);
  if (!acct || !isMicrosoftType(acct.type)) throw new Error(`Unknown Microsoft account ${accountId}`);
  if (!microsoftConfigured()) throw new Error('Add the Microsoft app (client) ID in Connections → Outlook first.');
  const verifier = randomBytes(32).toString('base64url');
  const challenge = createHash('sha256').update(verifier).digest('base64url');
  const state = randomBytes(16).toString('base64url');
  // Abandoned sign-ins would otherwise pile up for as long as Clara runs.
  for (const [k, v] of pending) if (Date.now() - v.at > 15 * 60_000 || pending.size > 50) pending.delete(k);
  pending.set(state, { accountId, verifier, email: acct.email ?? '', at: Date.now() });
  const p = new URLSearchParams({
    client_id: env.msClientId,
    response_type: 'code',
    redirect_uri: redirectUri(),
    response_mode: 'query',
    scope: MS_SCOPES.join(' '),
    state,
    code_challenge: challenge,
    code_challenge_method: 'S256',
    prompt: 'select_account',
  });
  if (acct.email) p.set('login_hint', acct.email);
  return `${authority()}/authorize?${p}`;
}

/** Token request body. A secret is sent only when one was saved (an app registered as "Web" needs it). */
function tokenBody(fields: Record<string, string>): URLSearchParams {
  const p = new URLSearchParams({ client_id: env.msClientId, scope: MS_SCOPES.join(' '), ...fields });
  if (env.msClientSecret) p.set('client_secret', env.msClientSecret);
  return p;
}

/** Microsoft's token errors, in words a person can act on. */
function friendlyTokenError(body: string): string {
  let j: { error?: string; error_description?: string } = {};
  try {
    j = JSON.parse(body) as typeof j;
  } catch {
    /* not JSON */
  }
  const d = j.error_description ?? body;
  if (/AADSTS50011/.test(d)) return `The redirect address isn't registered on your Microsoft app. In Microsoft Entra → App registrations → your app → Authentication, add the platform "Mobile and desktop applications" with the redirect URI ${redirectUri()}.`;
  if (/AADSTS7000218|client_assertion.*client_secret/i.test(d)) return 'Your Microsoft app expects a client secret. Either turn on "Allow public client flows" in its Authentication settings, or paste a client secret in Connections → Outlook.';
  if (/AADSTS700016/.test(d)) return 'Microsoft doesn’t know that app (client) ID. Check it in Microsoft Entra → App registrations, then paste it again in Connections → Outlook.';
  if (/AADSTS50020|AADSTS50194|AADSTS90072/.test(d)) return 'This Microsoft app only accepts accounts from its own organization. Set "Supported account types" to include personal and work accounts, or sign in with an account from that organization.';
  if (/AADSTS65001|consent/i.test(d)) return 'Clara wasn’t given the permissions it asked for. Sign in again and accept them (a work account’s admin may need to approve the app).';
  return `Microsoft sign-in failed: ${(j.error_description ?? body).split('\r\n')[0]!.slice(0, 300)}`;
}

function claims(idToken: string | undefined): { email?: string; preferred_username?: string } {
  if (!idToken) return {};
  try {
    return JSON.parse(Buffer.from(idToken.split('.')[1]!, 'base64url').toString('utf8')) as { email?: string; preferred_username?: string };
  } catch {
    return {};
  }
}

export async function handleMsCallback(code: string, state: string): Promise<{ email: string; accountId: string }> {
  const p = pending.get(state);
  pending.delete(state);
  if (!p || Date.now() - p.at > 15 * 60_000) throw new Error('Sign-in state mismatch or expired. Start again from the Connections page.');
  const res = await fetch(`${authority()}/token`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: tokenBody({ grant_type: 'authorization_code', code, redirect_uri: redirectUri(), code_verifier: p.verifier }),
  });
  if (!res.ok) throw new Error(friendlyTokenError(await res.text()));
  const j = (await res.json()) as { access_token: string; refresh_token?: string; expires_in: number; scope: string; id_token?: string };
  if (!j.refresh_token) throw new Error('Microsoft did not return a refresh token (the offline_access permission is missing). Sign in again and accept every permission.');
  // The address the account was set up with must be one of the signed-in account's addresses.
  const c = claims(j.id_token);
  type Me = { mail?: string | null; userPrincipalName?: string | null };
  const me: Me = await fetch(`${GRAPH}/me`, { headers: { authorization: `Bearer ${j.access_token}` } })
    .then((r) => (r.ok ? (r.json() as Promise<Me>) : {}))
    .catch(() => ({}));
  const addresses = [c.email, c.preferred_username, me.mail, me.userPrincipalName].filter((x): x is string => !!x).map((x) => x.toLowerCase());
  const signedIn = me.mail ?? c.email ?? c.preferred_username ?? me.userPrincipalName ?? '';
  if (p.email && !addresses.includes(p.email.toLowerCase())) {
    throw new Error(`You signed in as ${signedIn || 'a different account'}, but this connection is set up for ${p.email}. Try again with the right Microsoft account.`);
  }
  const email = (p.email || signedIn).toLowerCase();
  if (!email) throw new Error('Microsoft didn’t say which account signed in. Try again.');
  const tok: StoredToken = { access_token: j.access_token, refresh_token: j.refresh_token, expires_at: Date.now() + (j.expires_in - 60) * 1000, scope: j.scope, email };
  await keychainSet(keyFor(email), JSON.stringify(tok));
  log.info(`connected Microsoft account ${email}`);
  hub.emit('microsoft.connected', email);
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

export async function hasMicrosoftToken(email: string | undefined): Promise<boolean> {
  return !!email && !!(await loadToken(email));
}

/** Drop the stored sign-in for an address. (Microsoft has no revoke endpoint for one refresh token.) */
export async function forgetMicrosoftToken(email: string) {
  // Delete whatever is stored, even a value that no longer reads back as a sign-in.
  refreshing.delete(email.toLowerCase());
  if (!(await keychainDelete(keyFor(email)))) return;
  log.info(`forgot Microsoft sign-in for ${email}`);
}

/** In-flight refreshes per address: Microsoft rotates refresh tokens, so two at once could lose the newer one. */
const refreshing = new Map<string, Promise<string>>();

export async function msAccessToken(email: string): Promise<string> {
  const tok = await loadToken(email);
  if (!tok) throw new MicrosoftAuthError(`Microsoft account ${email} is not connected yet.`);
  if (Date.now() < tok.expires_at) return tok.access_token;
  const key = email.toLowerCase();
  let p = refreshing.get(key);
  if (!p) {
    p = (async () => {
      const res = await fetch(`${authority()}/token`, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: tokenBody({ grant_type: 'refresh_token', refresh_token: tok.refresh_token }),
      });
      if (!res.ok) {
        const body = await res.text();
        if (/invalid_grant|AADSTS70008|AADSTS700082|AADSTS50173/.test(body)) throw new MicrosoftAuthError(`Microsoft access for ${email} was revoked or expired. Reconnect it in Connections.`);
        throw new Error(friendlyTokenError(body));
      }
      const j = (await res.json()) as { access_token: string; refresh_token?: string; expires_in: number; scope?: string };
      const next: StoredToken = { ...tok, access_token: j.access_token, refresh_token: j.refresh_token ?? tok.refresh_token, scope: j.scope ?? tok.scope, expires_at: Date.now() + (j.expires_in - 60) * 1000 };
      // The user may have signed in again or disconnected while this ran: don't put an older sign-in back.
      const now = await loadToken(email);
      if (!now) throw new MicrosoftAuthError(`Microsoft account ${email} was disconnected.`);
      if (now.refresh_token === tok.refresh_token) await keychainSet(keyFor(email), JSON.stringify(next));
      return next.access_token;
    })().finally(() => refreshing.delete(key));
    refreshing.set(key, p);
  }
  return p;
}

/** Graph's errors, in words a person (or the agent) can act on. */
export function friendlyGraphError(status: number, body: string): string {
  let code = '';
  let message = body;
  try {
    const j = JSON.parse(body) as { error?: { code?: string; message?: string } };
    code = j.error?.code ?? '';
    message = j.error?.message ?? body;
  } catch {
    /* not JSON */
  }
  if (status === 404 || code === 'ErrorItemNotFound') return 'Microsoft couldn’t find that item (it may have been deleted or moved).';
  if (status === 403 || code === 'ErrorAccessDenied') return 'Microsoft didn’t allow that — sign in with Microsoft again from Connections and accept every permission Clara asks for.';
  if (code === 'MailboxNotEnabledForRESTAPI' || code === 'ErrorMailboxNotEnabled') return 'This Microsoft account has no Outlook mailbox Clara can reach (on-premises Exchange or no mailbox).';
  return `Microsoft Graph ${status}${code ? ` ${code}` : ''}: ${message.slice(0, 300)}`;
}

export interface GraphInit extends RequestInit {
  /** Extra Prefer values, e.g. outlook.body-content-type="text" or outlook.timezone="UTC". */
  prefer?: string[];
}

/** Authenticated Graph request. `path` is "/me/…" or a full URL (an @odata.nextLink). Retries once when throttled. */
export async function msfetch<T>(email: string, path: string, init: GraphInit = {}): Promise<T> {
  const url = path.startsWith('https://') ? path : `${GRAPH}${path}`;
  const { prefer = [], ...rest } = init;
  for (let attempt = 1; ; attempt++) {
    const token = await msAccessToken(email);
    const res = await fetch(url, {
      ...rest,
      headers: {
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
        // Ids that stay the same when a message moves between folders (sent, archived, deleted).
        prefer: ['IdType="ImmutableId"', ...prefer].join(', '),
        ...((rest.headers as Record<string, string> | undefined) ?? {}),
      },
    });
    if ((res.status === 429 || res.status === 503) && attempt === 1) {
      const wait = Math.min(10, Number(res.headers.get('retry-after')) || 2);
      await new Promise((r) => setTimeout(r, wait * 1000));
      continue;
    }
    if (res.status === 401) throw new MicrosoftAuthError(`Microsoft rejected the sign-in for ${email}; reconnect it in Connections.`);
    if (!res.ok) throw new Error(friendlyGraphError(res.status, (await res.text()).slice(0, 800)));
    if (res.status === 202 || res.status === 204) return undefined as T;
    const text = await res.text();
    return (text ? JSON.parse(text) : undefined) as T;
  }
}

export const isGraphNotFound = (e: unknown) => /couldn.t find that item|Graph 404\b/i.test(e instanceof Error ? e.message : String(e));
