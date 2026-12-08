/**
 * A UniFi Network server signed in to with a username and password: the self-hosted UniFi Network Server, which has
 * no API keys. This is the server's own web API (the one its pages and tools like Home Assistant use), shaped here
 * into the same devices, clients and sites as the official API so the UniFi tools work unchanged.
 *
 * The password only ever goes to the certificate remembered for the server (see UnifiAccount.request), and once the
 * server turns it down Clara doesn't send it again until the connection is saved anew, so a changed password can't
 * get the account locked out by background checks.
 */
import type { AccountConfig } from '../core/config.js';
import { kvGet, kvSet } from '../core/db.js';
import { errMsg, truncate } from '../core/util.js';
import { resolveRef } from '../core/vault.js';
import { UnifiAccount, type Reply, type UnifiClient, type UnifiDevice, type UnifiSite } from './unifi.js';

/** The server's device states, in the official API's words. */
const STATE: Record<number, string> = {
  0: 'OFFLINE',
  1: 'ONLINE',
  2: 'PENDING_ADOPTION',
  4: 'UPDATING',
  5: 'GETTING_READY',
  6: 'CONNECTION_INTERRUPTED',
  7: 'ADOPTING',
  9: 'ADOPTION_FAILED',
  10: 'ISOLATED',
  11: 'ISOLATED',
};
const RADIO_GHZ: Record<string, number> = { ng: 2.4, na: 5, '6e': 6 };

type Raw = Record<string, unknown>;
const num = (v: unknown): number | undefined => {
  const n = typeof v === 'number' ? v : typeof v === 'string' ? Number.parseFloat(v) : Number.NaN;
  return Number.isFinite(n) ? n : undefined;
};
const str = (v: unknown): string => (typeof v === 'string' ? v : '');
const isoFromSeconds = (v: unknown): string | null => {
  const n = num(v);
  return n ? new Date(n * 1000).toISOString() : null;
};

function device(d: Raw): UnifiDevice {
  const type = str(d.type);
  const features = type === 'uap' ? ['accessPoint'] : type === 'usw' ? ['switching'] : /^(ugw|uxg|udm)/.test(type) ? ['gateway'] : [];
  return {
    id: str(d.mac),
    name: str(d.name),
    model: str(d.model),
    macAddress: str(d.mac),
    ipAddress: str(d.ip),
    state: STATE[num(d.state) ?? -1] ?? 'UNKNOWN',
    firmwareVersion: str(d.version),
    firmwareUpdatable: d.upgradable === true,
    features,
  };
}

function detail(d: Raw): UnifiDevice & Raw {
  const ports = Array.isArray(d.port_table) ? (d.port_table as Raw[]) : [];
  const radios = Array.isArray(d.radio_table) ? (d.radio_table as Raw[]) : [];
  const uplink = (d.uplink ?? {}) as Raw;
  return {
    ...device(d),
    uplink: str(uplink.uplink_mac) ? { deviceId: str(uplink.uplink_mac) } : undefined,
    interfaces: {
      ports: ports.map((p) => ({
        idx: num(p.port_idx),
        state: p.up === true ? 'UP' : 'DOWN',
        connector: str(p.media) || undefined,
        speedMbps: p.up === true ? num(p.speed) : undefined,
        poe: p.port_poe === true ? { enabled: str(p.poe_mode) !== 'off', state: p.poe_enable === true ? 'UP' : 'DOWN' } : null,
      })),
      radios: radios.map((r) => ({ frequencyGHz: RADIO_GHZ[str(r.radio)], channel: num(r.channel), channelWidthMHz: num(r.ht) })),
    },
  };
}

function stats(d: Raw): Raw {
  const sys = (d['system-stats'] ?? {}) as Raw;
  const load = (d.sys_stats ?? {}) as Raw;
  const uplink = (d.uplink ?? {}) as Raw;
  const tx = num(uplink['tx_bytes-r']);
  const rx = num(uplink['rx_bytes-r']);
  return {
    uptimeSec: num(d.uptime),
    cpuUtilizationPct: num(sys.cpu),
    memoryUtilizationPct: num(sys.mem),
    loadAverage5Min: num(load.loadavg_5),
    uplink: tx !== undefined || rx !== undefined ? { txRateBps: tx !== undefined ? tx * 8 : undefined, rxRateBps: rx !== undefined ? rx * 8 : undefined } : undefined,
  };
}

function client(c: Raw): UnifiClient {
  const mac = str(c.mac);
  const wired = c.is_wired === true;
  return {
    id: mac,
    name: str(c.name) || str(c.hostname) || mac,
    type: wired ? 'WIRED' : 'WIRELESS',
    ipAddress: str(c.ip) || null,
    macAddress: mac,
    connectedAt: isoFromSeconds(c.latest_assoc_time ?? c.assoc_time),
    uplinkDeviceId: str(wired ? c.sw_mac : c.ap_mac) || undefined,
    access: c.is_guest === true ? { type: 'GUEST', authorized: c.authorized === true } : { type: 'DEFAULT' },
  };
}

function voucher(v: Raw): Record<string, unknown> {
  const code = str(v.code);
  const quota = num(v.quota);
  const end = num(v.end_time);
  return {
    id: str(v._id),
    code: /^\d{10}$/.test(code) ? `${code.slice(0, 5)}-${code.slice(5)}` : code,
    name: str(v.note) || undefined,
    timeLimitMinutes: num(v.duration),
    authorizedGuestCount: num(v.used),
    authorizedGuestLimit: quota ? quota : undefined,
    expired: /EXPIRED/i.test(str(v.status)) || (end !== undefined && end > 0 && end * 1000 < Date.now()),
    expiresAt: end ? new Date(end * 1000).toISOString() : undefined,
    createTime: num(v.create_time),
  };
}

const TURNED_DOWN =
  'The UniFi server turned the username or password down. Use a local admin on the server (Settings → Admins & Users), not a Ubiquiti account with two-step sign-in. Clara won’t send this password again until you save the connection, so the account can’t get locked out.';

/** Where a connection's turned-down sign-in is remembered (so a restart doesn't send the same password again). */
const refusedKey = (id: string) => `unifi.refused.${id}`;

/** A removed connection: nothing to remember about its sign-ins. */
export function forgetUnifiSignIn(id: string): void {
  kvSet(refusedKey(id), null);
}

/** Is this the self-hosted sign-in's own answer ({"meta": …})? */
function classic(body: string): boolean {
  try {
    return !!(JSON.parse(body) as { meta?: unknown })?.meta;
  } catch {
    return false;
  }
}

/** Why a sign-in was refused, in words; `final` when sending the same password again can't help. */
function loginFailure(r: Reply): { error: Error; final: boolean; wait?: boolean } {
  let msg = '';
  try {
    const j = JSON.parse(r.body) as { meta?: { msg?: string }; message?: string; errors?: string[] };
    msg = j.meta?.msg ?? j.message ?? j.errors?.[0] ?? '';
  } catch {
    /* not JSON */
  }
  if (/2fa|mfa|two.?factor|token.?required/i.test(msg))
    return {
      error: new Error(
        'This account uses two-step sign-in, which Clara can’t complete. Make a local admin just for Clara on the server (UniFi Network → Settings → Admins & Users → Create New Admin, with “Restrict to local access only”) and use that.',
      ),
      final: true,
    };
  if (r.status === 429 || /retry|too many|locked|limit/i.test(msg))
    return { error: new Error('The UniFi server is refusing sign-ins for now after too many attempts. Clara waits a few minutes before trying again.'), final: false, wait: true };
  if (r.status === 400 || r.status === 401 || r.status === 403 || /invalid/i.test(msg))
    return {
      error: new Error(
        TURNED_DOWN,
      ),
      final: true,
    };
  return { error: new Error(`The UniFi server answered HTTP ${r.status} to the sign-in${msg ? `: ${truncate(msg, 120)}` : ''}.`), final: false };
}

/** The server's error codes, in words. */
function apiFailure(status: number, msg: string | undefined, where: string): Error {
  const m = msg ?? '';
  const why = /NoPermission/i.test(m)
    ? 'This UniFi admin isn’t allowed to do that (it may be View Only). Give it more rights in UniFi Network → Admins & Users, or keep it read-only'
    : /NoSiteContext|SiteNotFound/i.test(m)
      ? 'That site wasn’t found'
      : /Unknown(Device|Station|Sta)/i.test(m)
        ? `UniFi doesn’t know ${where.toLowerCase()}`
        : status === 404
          ? `${where} wasn’t found`
          : m
            ? `UniFi said ${truncate(m, 120)}`
            : `UniFi answered HTTP ${status}`;
  return Object.assign(new Error(`${why}.`), { status });
}

export class UnifiLoginAccount extends UnifiAccount {
  private readonly jar = new Map<string, string>();
  private csrf: string | null = null;
  /** '' on a self-hosted server; '/proxy/network' on a UniFi OS console (found at sign-in). */
  private prefix: string | null = null;
  /** The server turned the password down: not sent again by this connection. */
  private turnedDown: Error | null = null;
  /** No sign-in before this (the server said too many attempts): trying again would only keep the lockout going. */
  private waitUntil = 0;
  private waitError: Error | null = null;
  /** Counts sign-ins, so requests that fail together on an expired session sign in again only once. */
  private session = 0;
  private signingIn: Promise<void> | null = null;

  constructor(cfg: AccountConfig & { profileId: string }, trustNew = false) {
    super(cfg, trustNew);
  }

  override get guestTimeLimitRequired(): boolean {
    return true;
  }

  override get defaultVoucherGuests(): number | null {
    return 1;
  }

  private get origin(): string {
    return new URL(this.cfg.baseUrl!).origin;
  }

  override async ready(): Promise<{ ok: boolean; detail: string | null }> {
    if (!this.cfg.baseUrl || !this.cfg.username || !(await resolveRef(this.cfg.password))) return { ok: false, detail: 'Add the server’s address, username and password in Connections' };
    try {
      const sites = await this.sites(true);
      const info = await this.api<{ version?: string }>('GET', `/api/s/${encodeURIComponent(sites[0]!.id)}/stat/sysinfo`).catch(() => []);
      const ver = info[0]?.version;
      let detail = `UniFi Network${ver ? ` ${ver}` : ''} · ${sites.length} site${sites.length === 1 ? '' : 's'} · signed in as ${this.cfg.username}`;
      if (this.note) detail += ` · ${this.note}`;
      this.note = null;
      return { ok: true, detail };
    } catch (e) {
      return { ok: false, detail: errMsg(e) };
    }
  }

  // ─── signing in ───────────────────────────────────────────────────────────

  /** Cookies and the CSRF token a response hands out (kept in memory only). */
  private remember(r: Reply): void {
    const set = r.headers['set-cookie'];
    let cookieToken: string | null = null;
    for (const line of Array.isArray(set) ? set : set ? [set] : []) {
      const [pair] = line.split(';');
      const eq = pair!.indexOf('=');
      if (eq < 1) continue;
      const name = pair!.slice(0, eq).trim();
      const value = pair!.slice(eq + 1).trim();
      if (!value || /max-age=0|expires=thu, 01 jan 1970/i.test(line)) this.jar.delete(name);
      else {
        this.jar.set(name, value);
        if (name === 'csrf_token') cookieToken = value;
      }
    }
    // The newest token wins: a header (UniFi OS), or a csrf_token cookie the server just set (self-hosted; it can change).
    const header = r.headers['x-updated-csrf-token'] ?? r.headers['x-csrf-token'];
    const token = typeof header === 'string' && header ? header : cookieToken;
    if (token) this.csrf = token;
  }

  private async login(): Promise<void> {
    if (this.turnedDown) throw this.turnedDown;
    // Turned down before (even before a restart): only a check the user starts in Connections sends it again.
    if (!this.trustNew && kvGet<{ at: number } | null>(refusedKey(this.cfg.id), null)) throw (this.turnedDown = new Error(TURNED_DOWN));
    if (Date.now() < this.waitUntil && this.waitError) throw this.waitError;
    const password = await resolveRef(this.cfg.password);
    if (!this.cfg.username || !password) throw new Error('Add the server’s username and password in Connections.');
    // A self-hosted server signs in at /api/login; a UniFi OS console at /api/auth/login, its Network app behind /proxy/network.
    const tries: Array<[string, string]> = this.prefix !== null ? [[this.prefix, this.prefix ? '/api/auth/login' : '/api/login']] : [['', '/api/login'], ['/proxy/network', '/api/auth/login']];
    for (const [prefix, path] of tries) {
      const r = await this.request(new URL(`${this.origin}${path}`), {
        method: 'POST',
        headers: { accept: 'application/json', 'content-type': 'application/json' },
        body: JSON.stringify({ username: this.cfg.username, password, remember: false }),
      });
      if (r.status === 404 || r.status === 405) continue;
      if (r.status >= 200 && r.status < 300) {
        let j: { meta?: { rc?: string } } | null = null;
        try {
          j = JSON.parse(r.body);
        } catch {
          /* a web page, not the sign-in API */
        }
        // The self-hosted sign-in says rc "ok"; anything else at that address isn't it.
        if (!j || (path === '/api/login' && j.meta?.rc !== 'ok')) continue;
        this.jar.clear();
        this.csrf = null;
        this.remember(r);
        this.prefix = prefix;
        this.session++;
        if (kvGet(refusedKey(this.cfg.id), null)) kvSet(refusedKey(this.cfg.id), null);
        return;
      }
      // A UniFi OS console can refuse /api/login itself (it signs in at /api/auth/login): only a self-hosted server's
      // own answer (with "meta") there is about the password.
      if (path === '/api/login' && tries.length > 1 && [400, 401, 403].includes(r.status) && !classic(r.body)) continue;
      const { error, final, wait } = loginFailure(r);
      if (final) {
        this.turnedDown = error;
        kvSet(refusedKey(this.cfg.id), { at: Date.now() });
      }
      if (wait) {
        this.waitUntil = Date.now() + 5 * 60_000;
        this.waitError = error;
      }
      throw error;
    }
    throw new Error(`No UniFi Network server answered at ${this.origin}. Check the address: a self-hosted server usually has :8443 at the end (like https://192.168.1.50:8443).`);
  }

  /** One sign-in at a time: requests that need one at once share it. */
  private signIn(): Promise<void> {
    this.signingIn ??= this.login().finally(() => {
      this.signingIn = null;
    });
    return this.signingIn;
  }

  /** One call to the server's API, signing in first (and again once, if the session ran out). */
  private async api<T = Raw>(method: string, path: string, body?: unknown, again = true): Promise<T[]> {
    if (this.turnedDown) throw this.turnedDown;
    if (this.signingIn) await this.signingIn;
    if (!this.jar.size || this.prefix === null) await this.signIn();
    const used = this.session;
    const headers: Record<string, string> = { accept: 'application/json', cookie: [...this.jar].map(([k, v]) => `${k}=${v}`).join('; ') };
    if (body !== undefined) headers['content-type'] = 'application/json';
    if (method !== 'GET' && this.csrf) headers['x-csrf-token'] = this.csrf;
    const r = await this.request(new URL(`${this.origin}${this.prefix}${path}`), { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
    this.remember(r);
    let j: { meta?: { rc?: string; msg?: string }; data?: T[] } | null = null;
    try {
      j = JSON.parse(r.body);
    } catch {
      /* handled below */
    }
    if ((r.status === 401 || /LoginRequired/i.test(j?.meta?.msg ?? '')) && again) {
      // Only the first request to find the session gone signs in again; the others wait for that.
      if (this.session === used) {
        this.jar.clear();
        this.csrf = null;
        await this.signIn();
      } else if (this.signingIn) await this.signingIn;
      return this.api<T>(method, path, body, false);
    }
    const where = /\/stat\/sta|stamgr/.test(path) ? 'That client' : /device|devmgr/.test(path) ? 'That device' : 'That';
    if (r.status < 200 || r.status >= 300 || j?.meta?.rc === 'error') throw apiFailure(r.status, j?.meta?.msg, where);
    if (!j) throw new Error(`${new URL(this.origin).host} sent something that isn’t JSON (is it a UniFi Network server?).`);
    return j.data ?? [];
  }

  private sp(s: UnifiSite): string {
    return `/api/s/${encodeURIComponent(s.id)}`;
  }

  // ─── reading ──────────────────────────────────────────────────────────────

  protected override async loadSites(): Promise<UnifiSite[]> {
    const list = await this.api<{ name?: string; desc?: string }>('GET', '/api/self/sites');
    return list.filter((s) => s.name).map((s) => ({ id: s.name!, name: s.desc || s.name!, console: null, base: `${this.origin}${this.prefix ?? ''}` }));
  }

  override async devices(s: UnifiSite): Promise<UnifiDevice[]> {
    return (await this.api('GET', `${this.sp(s)}/stat/device`)).map(device);
  }

  private async rawDevice(s: UnifiSite, id: string): Promise<Raw> {
    const d = (await this.api('GET', `${this.sp(s)}/stat/device/${encodeURIComponent(id)}`))[0];
    if (!d) throw Object.assign(new Error('That device wasn’t found.'), { status: 404 });
    return d;
  }

  override async device(s: UnifiSite, id: string): Promise<UnifiDevice & Record<string, unknown>> {
    return detail(await this.rawDevice(s, id));
  }

  override async deviceStats(s: UnifiSite, id: string): Promise<Record<string, unknown>> {
    return stats(await this.rawDevice(s, id));
  }

  override async clients(s: UnifiSite, max = 1000): Promise<{ items: UnifiClient[]; total: number }> {
    const all = (await this.api('GET', `${this.sp(s)}/stat/sta`)).map(client);
    return { items: all.slice(0, max), total: all.length };
  }

  override async wans(s: UnifiSite): Promise<Array<{ id: string; name: string }>> {
    const health = await this.api<{ subsystem?: string; status?: string; isp_name?: string; gw_name?: string }>('GET', `${this.sp(s)}/stat/health`);
    return health
      .filter((h) => h.subsystem === 'wan' && h.status && h.status !== 'unknown')
      .map((h) => ({ id: 'wan', name: `${h.isp_name || h.gw_name || 'Internet'} (${h.status === 'ok' ? 'up' : h.status})` }));
  }

  override async vouchers(s: UnifiSite): Promise<Array<Record<string, unknown>>> {
    return (await this.api('GET', `${this.sp(s)}/stat/voucher`)).map(voucher);
  }

  // ─── actions (each one approved first, by the tool that calls it) ──────────

  override async restartDevice(s: UnifiSite, id: string): Promise<void> {
    await this.api('POST', `${this.sp(s)}/cmd/devmgr`, { cmd: 'restart', mac: id, reboot_type: 'soft' });
  }

  override async powerCyclePort(s: UnifiSite, id: string, port: number): Promise<void> {
    await this.api('POST', `${this.sp(s)}/cmd/devmgr`, { cmd: 'power-cycle', mac: id, port_idx: port });
  }

  override async guestAccess(s: UnifiSite, clientId: string, allow: boolean, limits: { timeLimitMinutes?: number; dataUsageLimitMBytes?: number } = {}): Promise<void> {
    await this.api(
      'POST',
      `${this.sp(s)}/cmd/stamgr`,
      allow
        ? { cmd: 'authorize-guest', mac: clientId, minutes: limits.timeLimitMinutes ?? 1440, ...(limits.dataUsageLimitMBytes ? { bytes: limits.dataUsageLimitMBytes } : {}) }
        : { cmd: 'unauthorize-guest', mac: clientId },
    );
  }

  override async createVouchers(
    s: UnifiSite,
    v: { name: string; count: number; timeLimitMinutes: number; authorizedGuestLimit?: number; dataUsageLimitMBytes?: number },
  ): Promise<Array<Record<string, unknown>>> {
    const made = await this.api<{ create_time?: number }>('POST', `${this.sp(s)}/cmd/hotspot`, {
      cmd: 'create-voucher',
      n: v.count,
      expire: v.timeLimitMinutes,
      quota: v.authorizedGuestLimit ?? 1,
      note: v.name,
      ...(v.dataUsageLimitMBytes ? { bytes: v.dataUsageLimitMBytes } : {}),
    });
    const at = made[0]?.create_time;
    if (!at) return [];
    return (await this.vouchers(s)).filter((x) => x.createTime === at);
  }
}
