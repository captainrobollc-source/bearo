import type { ConnectorStatus } from '@dot/shared';
import { accountsOf, config, env, type AccountConfig } from '../core/config.js';
import { hub } from '../core/hub.js';
import { logger } from '../core/log.js';
import { errMsg, now } from '../core/util.js';
import { keychainAvailable, opAvailable } from '../core/vault.js';
import { llm } from '../llm/router.js';
import { makeCalendarAccount, type CalendarAccount } from './calendar.js';
import { CanvasAccount } from './canvas.js';
import { DriveAccount } from './drive.js';
import { authStartUrl, googleConfigured, isGoogleType } from './google.js';
import { makeMailAccount, type MailAccount } from './mail.js';
import { isMicrosoftType, microsoftConfigured, msAuthStartUrl } from './microsoft.js';
import { UnifiAccount } from './unifi.js';
import { UnifiLoginAccount } from './unifi-login.js';

/** A UniFi connection: signed in with a username and password (a self-hosted server), or with an API key. */
const makeUnifi = (a: Acct, trustNew = false) => (a.username ? new UnifiLoginAccount(a, trustNew) : new UnifiAccount(a, trustNew));

const log = logger('connectors');

type Acct = AccountConfig & { profileId: string };

/** Holds every configured account connector, keyed by account id, plus status reporting. */
class Connectors {
  mail = new Map<string, MailAccount>();
  calendars = new Map<string, CalendarAccount>();
  canvas = new Map<string, CanvasAccount>();
  drive = new Map<string, DriveAccount>();
  unifi = new Map<string, UnifiAccount>();
  private statuses = new Map<string, ConnectorStatus>();
  private extra = new Map<string, () => ConnectorStatus>();

  init() {
    for (const a of accountsOf(config.profiles.map((p) => p.id))) this.add(a);
  }

  /** Start (or restart, after an edit) the connector for one account. Disabled accounts are listed but idle. */
  add(a: Acct) {
    this.drop(a.id);
    if (a.enabled === false) {
      this.statuses.set(a.id, this.base(a, 'disabled', 'Turned off'));
      return;
    }
    if (a.type === 'gmail' || a.type === 'imap' || a.type === 'outlook') this.mail.set(a.id, makeMailAccount(a));
    else if (a.type === 'gcal' || a.type === 'caldav' || a.type === 'outlookcal') this.calendars.set(a.id, makeCalendarAccount(a));
    else if (a.type === 'canvas') this.canvas.set(a.id, new CanvasAccount(a));
    else if (a.type === 'gdrive') this.drive.set(a.id, new DriveAccount(a));
    else if (a.type === 'unifi') this.unifi.set(a.id, makeUnifi(a));
    this.statuses.set(a.id, this.base(a, 'syncing', 'Checking…'));
  }

  private drop(id: string) {
    this.mail.delete(id);
    this.calendars.delete(id);
    this.canvas.delete(id);
    this.drive.delete(id);
    this.unifi.delete(id);
  }

  /** Forget an account's connector and tell the UI. */
  remove(id: string) {
    this.drop(id);
    if (this.statuses.delete(id)) hub.send({ type: 'connector.removed', id });
    this.refreshGoogleClient();
  }

  status(id: string): ConnectorStatus | null {
    return this.statuses.get(id) ?? null;
  }

  /** Account-only test: build a throwaway connector from a draft config and run its check. */
  async probe(a: Acct): Promise<{ ok: boolean; detail: string | null; needsAuth?: boolean }> {
    const c =
      a.type === 'gmail' || a.type === 'imap' || a.type === 'outlook'
        ? makeMailAccount(a)
        : a.type === 'gcal' || a.type === 'caldav' || a.type === 'outlookcal'
          ? makeCalendarAccount(a)
          : a.type === 'gdrive'
            ? new DriveAccount(a)
            : a.type === 'unifi'
              ? // A check you started: it may trust the console's certificate (see unifi.ts).
                makeUnifi(a, true)
              : new CanvasAccount(a);
    return c.ready();
  }

  /** The synthetic "Google OAuth client" row appears/disappears with Google accounts. */
  refreshGoogleClient() {
    const g = this.globalStatuses().find((x) => x.id === 'google-oauth');
    if (g) hub.send({ type: 'connector', connector: g });
    else hub.send({ type: 'connector.removed', id: 'google-oauth' });
  }

  private base(a: Acct, state: ConnectorStatus['state'], detail: string | null): ConnectorStatus {
    const kind = a.type;
    return {
      id: a.id,
      kind,
      profileId: a.profileId,
      label: a.label ?? (a.email ? `${a.email}` : a.baseUrl ? a.baseUrl.replace(/^https?:\/\//, '') : a.type === 'unifi' ? 'UniFi (cloud)' : a.id),
      state,
      detail,
      lastSyncAt: this.statuses.get(a.id)?.lastSyncAt ?? null,
      authUrl: isGoogleType(kind) && googleConfigured() ? authStartUrl(a.id) : isMicrosoftType(kind) && microsoftConfigured() ? msAuthStartUrl(a.id) : null,
      tools: [],
    };
  }

  /** Register a non-account connector (browser, telegram, mcp…) that reports its own status. */
  registerExtra(id: string, fn: () => ConnectorStatus) {
    this.extra.set(id, fn);
  }

  refreshExtra(id: string) {
    const fn = this.extra.get(id);
    if (fn) hub.send({ type: 'connector', connector: fn() });
  }

  async check(id: string): Promise<ConnectorStatus | null> {
    const acct = this.all().find((x) => x.cfg.id === id);
    if (!acct) {
      const st = this.statuses.get(id);
      if (st) {
        hub.send({ type: 'connector', connector: st });
        return st;
      }
      const fn = this.extra.get(id);
      return fn ? fn() : null;
    }
    let st: ConnectorStatus;
    try {
      const r = await acct.ready();
      const needsAuth = 'needsAuth' in r && r.needsAuth;
      st = this.base(acct.cfg, r.ok ? 'connected' : needsAuth ? 'needs_auth' : 'error', r.detail);
      if (r.ok) st.lastSyncAt = now();
    } catch (e) {
      st = this.base(acct.cfg, 'error', errMsg(e));
    }
    // The account may have been edited or removed while we were checking.
    const current = this.all().find((x) => x.cfg.id === id);
    if (current !== acct) return this.statuses.get(id) ?? null;
    this.statuses.set(id, st);
    hub.send({ type: 'connector', connector: st });
    return st;
  }

  markSynced(id: string, detail?: string) {
    const st = this.statuses.get(id);
    if (!st) return;
    st.lastSyncAt = now();
    st.state = 'connected';
    if (detail) st.detail = detail;
    hub.send({ type: 'connector', connector: { ...st } });
  }

  markError(id: string, e: unknown) {
    const st = this.statuses.get(id);
    if (!st) return;
    const msg = errMsg(e);
    st.state = /not connected|reconnect|revoked/i.test(msg) ? 'needs_auth' : 'error';
    st.detail = msg.slice(0, 200);
    hub.send({ type: 'connector', connector: { ...st } });
  }

  async checkAll() {
    await Promise.all([...this.statuses.keys()].map((id) => this.check(id).catch((e) => log.warn(`check ${id}`, e))));
  }

  list(): ConnectorStatus[] {
    const accountStatuses = [...this.statuses.values()].map((s) => ({
      ...s,
      authUrl: isGoogleType(s.kind) && googleConfigured() ? authStartUrl(s.id) : null,
    }));
    return [...this.globalStatuses(), ...accountStatuses, ...[...this.extra.values()].map((f) => f())];
  }

  private globalStatuses(): ConnectorStatus[] {
    const cur = llm.current();
    const out: ConnectorStatus[] = [
      {
        id: 'llm',
        kind: 'llm',
        profileId: null,
        label: 'Language model',
        state: cur.configured ? 'connected' : 'needs_auth',
        detail: cur.configured ? `${cur.provider} · ${cur.model}` : 'Add an API key in Settings',
        lastSyncAt: null,
        authUrl: null,
        tools: [],
      },
    ];
    if ([...this.statuses.values()].some((s) => isGoogleType(s.kind))) {
      const ok = googleConfigured();
      out.push({
        id: 'google-oauth',
        kind: 'gmail',
        profileId: null,
        label: 'Google OAuth client',
        state: ok ? 'connected' : 'needs_auth',
        detail: ok ? 'Client configured — connect each Google account below' : 'Add the Google client ID and secret in Settings → Google sign-in',
        lastSyncAt: null,
        authUrl: null,
        tools: [],
      });
    }
    return out;
  }

  mailFor(profiles: string[]): MailAccount[] {
    return [...this.mail.values()].filter((m) => profiles.includes(m.cfg.profileId));
  }
  calendarsFor(profiles: string[]): CalendarAccount[] {
    return [...this.calendars.values()].filter((m) => profiles.includes(m.cfg.profileId));
  }
  canvasFor(profiles: string[]): CanvasAccount[] {
    return [...this.canvas.values()].filter((m) => profiles.includes(m.cfg.profileId));
  }
  driveFor(profiles: string[]): DriveAccount[] {
    return [...this.drive.values()].filter((m) => profiles.includes(m.cfg.profileId));
  }
  unifiFor(profiles: string[]): UnifiAccount[] {
    return [...this.unifi.values()].filter((m) => profiles.includes(m.cfg.profileId));
  }

  private all(): Array<MailAccount | CalendarAccount | CanvasAccount | DriveAccount | UnifiAccount> {
    return [...this.mail.values(), ...this.calendars.values(), ...this.canvas.values(), ...this.drive.values(), ...this.unifi.values()];
  }
}

export const connectors = new Connectors();

export async function vaultStatus(): Promise<ConnectorStatus> {
  const [kc, op] = await Promise.all([keychainAvailable(), opAvailable()]);
  return {
    id: 'vault',
    kind: 'vault',
    profileId: null,
    label: 'Secrets vault',
    state: kc || op ? 'connected' : 'error',
    detail: [kc ? 'OS keychain' : 'keychain unavailable', op ? '1Password CLI' : '1Password CLI not found'].join(' · '),
    lastSyncAt: null,
    authUrl: null,
    tools: [],
  };
}

export const telegramConfigured = () => !!(env.telegramToken && env.telegramChatId);
