/**
 * UniFi Network, through Ubiquiti's official Network API (developer.ui.com/network). Two ways in:
 *  - cloud: an API key from unifi.ui.com (Settings → API Keys) reaches every console on the UniFi account through
 *    api.ui.com's connector, from anywhere;
 *  - local: the console's own address on your network, with a key made on the console (UniFi Network → Integrations).
 *    A self-hosted UniFi Network Server works this way too (its address with :8443); unifi.ui.com can't reach those.
 *  - sign-in: a self-hosted server without API keys, signed in with a local admin's username and password
 *    (UnifiLoginAccount, in unifi-login.ts, built on this class).
 *
 * A console on your own network usually has a self-signed certificate. The one it shows when you connect it (Connect,
 * Test or Save in Connections) is remembered, and the key is only ever sent to a console showing that same
 * certificate. Background checks never trust a new one by themselves.
 */
import https from 'node:https';
import net from 'node:net';
import tls from 'node:tls';
import type { AccountConfig } from '../core/config.js';
import { kvGet, kvSet } from '../core/db.js';
import { errMsg, truncate } from '../core/util.js';
import { resolveRef } from '../core/vault.js';

export const UNIFI_CLOUD = 'https://api.ui.com';
/** The Network API on a UniFi OS console, then on a self-hosted UniFi Network Server (no /proxy/network in front). */
const LOCAL_APIS = ['/proxy/network/integration', '/integration'];
/** Going through unifi.ui.com needs this UniFi OS version or later on the console. */
const CLOUD_MIN_OS = [5, 0, 3];
/** Where the connector forwards to on the console (it puts /proxy in front). Some consoles want it spelled out. */
const CLOUD_PATHS = ['network/integration', 'proxy/network/integration'];
const CHANGED = 'UNIFI_CERT_CHANGED';
const MAX_BODY = 12 * 1024 * 1024;

interface Pin {
  sha256: string;
  at: number;
}
const pinKey = (origin: string) => `unifi.cert.${origin.toLowerCase()}`;

/** A site: on one console (cloud: one of the account's consoles), with the API base that reaches it. */
export interface UnifiSite {
  id: string;
  name: string;
  /** The console's name (cloud), or null on a console reached directly. */
  console: string | null;
  base: string;
}

export interface UnifiDevice {
  id: string;
  name: string;
  model: string;
  macAddress: string;
  ipAddress: string;
  state: string;
  firmwareVersion: string;
  firmwareUpdatable: boolean;
  features?: unknown;
}

export interface UnifiClient {
  id: string;
  name: string;
  type: string;
  ipAddress: string | null;
  macAddress?: string;
  connectedAt: string | null;
  uplinkDeviceId?: string;
  access?: { type?: string; authorized?: boolean } | null;
}

interface Page<T> {
  data: T[];
  totalCount?: number;
  offset?: number;
  limit?: number;
  count?: number;
}

export interface Reply {
  status: number;
  body: string;
  headers: Record<string, string | string[] | undefined>;
}

export interface Init {
  method: string;
  headers: Record<string, string>;
  body?: string;
}

/** One HTTPS request. A socket that's passed in is already connected and its certificate already checked. */
function send(url: URL, init: Init, socket?: tls.TLSSocket): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const opts: https.RequestOptions = { method: init.method, headers: init.headers };
    if (socket) (opts as { createConnection?: () => tls.TLSSocket }).createConnection = () => socket;
    const req = https.request(url, opts, (res) => {
      const chunks: Buffer[] = [];
      let size = 0;
      res.on('data', (c: Buffer) => {
        size += c.length;
        if (size > MAX_BODY) req.destroy(new Error('The UniFi console sent more data than expected.'));
        else chunks.push(c);
      });
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8'), headers: res.headers }));
      res.on('error', reject);
    });
    // Set on the request, not as an option: the option is never applied to a connection that's handed in.
    req.setTimeout(30_000);
    req.on('timeout', () => req.destroy(Object.assign(new Error(`${url.host} didn’t answer in time.`), { code: 'ETIMEDOUT' })));
    req.on('error', reject);
    if (init.body) req.write(init.body);
    req.end();
  });
}

/** A TLS connection to the console, handed over only if `accept` likes its certificate (nothing is sent before that). */
function openTls(url: URL, accept: (fingerprint: string) => boolean): Promise<tls.TLSSocket> {
  return new Promise((resolve, reject) => {
    const s = tls.connect({
      host: url.hostname,
      port: Number(url.port) || 443,
      ...(net.isIP(url.hostname) ? {} : { servername: url.hostname }),
      rejectUnauthorized: false,
      ALPNProtocols: ['http/1.1'],
    });
    const onTimeout = () => s.destroy(Object.assign(new Error(`${url.host} didn’t answer. Is the address right, and is this computer on that network?`), { code: 'ETIMEDOUT' }));
    s.setTimeout(15_000, onTimeout);
    s.once('error', reject);
    s.once('secureConnect', () => {
      // Connected: the request's own time limit takes over from here.
      s.setTimeout(0);
      s.removeListener('timeout', onTimeout);
      const fp = s.getPeerCertificate()?.fingerprint256 ?? '';
      if (fp && accept(fp)) {
        s.removeListener('error', reject);
        // The request attaches its own error handling; until it does, an error mustn't go unhandled.
        s.on('error', () => {});
        resolve(s);
        return;
      }
      s.destroy();
      reject(Object.assign(new Error('The console’s certificate changed.'), { code: CHANGED, fingerprint: fp }));
    });
  });
}

const certProblem = (e: unknown) => /CERT|SELF_SIGNED|UNABLE_TO_VERIFY|ALTNAME|UNABLE_TO_GET_ISSUER/i.test(String((e as { code?: string })?.code ?? ''));
const shortFp = (fp: string) => fp.split(':').slice(0, 4).join(':');

/** What went wrong, in words: the API's own message when it gave one. */
function failure(r: Reply, where: string): Error {
  let detail = '';
  try {
    const j = JSON.parse(r.body) as { message?: string; error?: { message?: string } | string; code?: string };
    detail = j.message ?? (typeof j.error === 'string' ? j.error : (j.error?.message ?? '')) ?? '';
  } catch {
    detail = r.body.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
  }
  const why =
    r.status === 401 || r.status === 403
      ? 'UniFi turned the API key down (check it’s copied whole and not revoked)'
      : r.status === 404
        ? `${where} wasn’t found`
        : r.status === 429
          ? 'UniFi is rate-limiting requests (100 a minute per console); try again in a minute'
          : r.status === 408
            ? 'it didn’t answer through unifi.ui.com in time'
            : r.status === 502
              ? 'unifi.ui.com couldn’t reach it'
              : `UniFi answered HTTP ${r.status}`;
  // A timeout's details are only ids: the words say it all.
  const more = detail && r.status !== 408 && r.status !== 502 ? `: ${truncate(detail, 200)}` : '';
  return Object.assign(new Error(`${why}${more}.`), { status: r.status });
}

/** Is version "a.b.c…" older than `min`? */
function olderThan(version: string, min: number[]): boolean {
  const v = version.replace(/^v/i, '').split(/[.-]/).map((x) => Number.parseInt(x, 10));
  if (!Number.isFinite(v[0])) return false;
  for (let i = 0; i < min.length; i++) {
    const a = Number.isFinite(v[i]) ? v[i]! : 0;
    if (a !== min[i]) return a < min[i]!;
  }
  return false;
}

/** A removed connection's remembered certificate, unless another connection still uses that console. */
export function forgetUnifiCert(baseUrl: string, remaining: AccountConfig[]): void {
  try {
    const origin = new URL(baseUrl).origin;
    const used = remaining.some((a) => a.type === 'unifi' && a.baseUrl && new URL(a.baseUrl).origin === origin);
    if (!used) kvSet(pinKey(origin), null);
  } catch {
    /* not an address: nothing was remembered */
  }
}

export class UnifiAccount {
  /** Said once in the next check's result (a certificate trusted just now). */
  protected note: string | null = null;
  /** Consoles on the account that couldn't be used through unifi.ui.com, said in the check's result. */
  private skipped: string[] = [];
  /** Where the Network API answered on a console reached directly. */
  private localApi: string | null = null;
  private siteCache: { at: number; sites: UnifiSite[] } | null = null;
  private cloudPath = new Map<string, string>();

  /**
   * @param trustNew Only for a check the user started in Connections: it may remember a certificate the console
   * shows for the first time (or a new one after an update). Background use never does.
   */
  constructor(
    readonly cfg: AccountConfig & { profileId: string },
    protected readonly trustNew = false,
  ) {}

  get cloud(): boolean {
    return !this.cfg.baseUrl;
  }

  /** Guest access must have a time limit here (sign-in servers: there is no "no limit"). */
  get guestTimeLimitRequired(): boolean {
    return false;
  }

  /** Devices per voucher when none is given (null: whatever UniFi decides). */
  get defaultVoucherGuests(): number | null {
    return null;
  }

  async ready(): Promise<{ ok: boolean; detail: string | null }> {
    if (!(await resolveRef(this.cfg.token))) return { ok: false, detail: 'Add your UniFi API key in Connections' };
    try {
      const sites = await this.sites(true);
      let detail: string;
      if (this.cloud) {
        const consoles = new Set(sites.map((s) => s.console)).size;
        detail = `${consoles} console${consoles === 1 ? '' : 's'}, ${sites.length} site${sites.length === 1 ? '' : 's'}`;
        if (this.skipped.length) detail += ` · not reachable this way: ${this.skipped.join(', ')}`;
      } else {
        const info = await this.json<{ applicationVersion?: string }>(`${this.localBase()}/v1/info`).catch(() => null);
        detail = `UniFi Network${info?.applicationVersion ? ` ${info.applicationVersion}` : ''} · ${sites.length} site${sites.length === 1 ? '' : 's'}`;
      }
      if (this.note) detail += ` · ${this.note}`;
      this.note = null;
      return { ok: true, detail };
    } catch (e) {
      return { ok: false, detail: errMsg(e) };
    }
  }

  private localBase(): string {
    return `${new URL(this.cfg.baseUrl!).origin}${this.localApi ?? LOCAL_APIS[0]}`;
  }

  // ─── requests ─────────────────────────────────────────────────────────────

  private async key(): Promise<string> {
    const k = await resolveRef(this.cfg.token);
    if (!k) throw new Error('No UniFi API key: add one in Connections.');
    return k;
  }

  /** A request to the cloud (normal certificate checks) or to the console (its remembered certificate). */
  protected async request(url: URL, init: Init): Promise<Reply> {
    if (url.origin === UNIFI_CLOUD) return send(url, init);
    const key = pinKey(url.origin);
    const pin = kvGet<Pin | null>(key, null);
    if (pin) {
      try {
        return await send(url, init, await openTls(url, (fp) => fp === pin.sha256));
      } catch (e) {
        if ((e as { code?: string }).code !== CHANGED) throw e;
        // A properly signed certificate now (a domain of its own): no pin needed any more.
        const signed = await send(url, init).catch((x: unknown) => (certProblem(x) ? null : Promise.reject(x)));
        if (signed) {
          kvSet(key, null);
          return signed;
        }
        if (!this.trustNew)
          throw new Error(
            'The UniFi console’s certificate has changed since you connected it (consoles make a new one after some updates). If you expected that, open Connections → this UniFi connection and press Save to trust the new one.',
          );
        return this.trustAndSend(url, init, key, 'trusted the console’s new certificate');
      }
    }
    try {
      return await send(url, init);
    } catch (e) {
      if (!certProblem(e)) throw e;
      if (!this.trustNew) throw new Error('Clara hasn’t been told to trust this UniFi console’s certificate yet: open Connections → this UniFi connection and press Save.');
      return this.trustAndSend(url, init, key, 'trusted the console’s certificate');
    }
  }

  private async trustAndSend(url: URL, init: Init, key: string, what: string): Promise<Reply> {
    let seen = '';
    const socket = await openTls(url, (fp) => ((seen = fp), true));
    kvSet(key, { sha256: seen, at: Date.now() } satisfies Pin);
    this.note = `${what} (SHA-256 ${shortFp(seen)}…)`;
    return send(url, init, socket);
  }

  private async call<T>(method: string, url: string, body?: unknown, where = 'That'): Promise<T> {
    const headers: Record<string, string> = { 'X-API-Key': await this.key(), accept: 'application/json' };
    if (body !== undefined) headers['content-type'] = 'application/json';
    const r = await this.request(new URL(url), { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
    if (r.status < 200 || r.status >= 300) throw failure(r, where);
    if (!r.body.trim()) return {} as T;
    try {
      return JSON.parse(r.body) as T;
    } catch {
      throw new Error(`UniFi sent something that isn’t JSON (is ${new URL(url).host} a UniFi console?).`);
    }
  }

  private json<T>(url: string, where?: string): Promise<T> {
    return this.call<T>('GET', url, undefined, where);
  }

  /** Every item of a list (offset/limit pages of 200), up to `max`. */
  private async all<T>(url: string, max = 1000, filter?: string): Promise<{ items: T[]; total: number }> {
    const items: T[] = [];
    let total = 0;
    for (let offset = 0; items.length < max; ) {
      const q = new URLSearchParams({ offset: String(offset), limit: '200' });
      if (filter) q.set('filter', filter);
      const page = await this.json<Page<T>>(`${url}?${q}`);
      const data = page.data ?? [];
      items.push(...data);
      total = page.totalCount ?? items.length;
      offset += data.length;
      if (!data.length || offset >= total) break;
    }
    return { items: items.slice(0, max), total };
  }

  // ─── sites ────────────────────────────────────────────────────────────────

  /** Every site this connection reaches (cloud: on every console of the account). Kept for a minute. */
  async sites(fresh = false): Promise<UnifiSite[]> {
    if (!fresh && this.siteCache && Date.now() - this.siteCache.at < 60_000) return this.siteCache.sites;
    const sites = await this.loadSites();
    if (!sites.length) throw new Error('No UniFi Network sites were found.');
    this.siteCache = { at: Date.now(), sites };
    return sites;
  }

  protected loadSites(): Promise<UnifiSite[]> {
    return this.cloud ? this.cloudSites() : this.localSites();
  }

  private async localSites(): Promise<UnifiSite[]> {
    const origin = new URL(this.cfg.baseUrl!).origin;
    for (const p of this.localApi ? [this.localApi] : LOCAL_APIS) {
      const base = `${origin}${p}`;
      try {
        const { items } = await this.all<{ id: string; name: string }>(`${base}/v1/sites`, 200);
        this.localApi = p;
        return items.map((s) => ({ id: s.id, name: s.name, console: null, base }));
      } catch (e) {
        if ((e as { status?: number }).status !== 404) throw e;
      }
    }
    this.localApi = null;
    throw new Error(
      `No UniFi Network API at ${origin}. Use the console’s address (like https://192.168.1.1), or a self-hosted UniFi Network Server’s address with its port (like https://192.168.1.50:8443), with UniFi Network 9 or later.`,
    );
  }

  private async cloudSites(): Promise<UnifiSite[]> {
    type Host = {
      id: string;
      type?: string;
      isBlocked?: boolean;
      ipAddress?: string;
      reportedState?: { name?: string; hostname?: string; state?: string; version?: string; mgmt_port?: number; controllers?: Array<{ name?: string } | string> } | null;
      userData?: { controllers?: string[] } | null;
    };
    const hosts: Host[] = [];
    for (let next: string | undefined, i = 0; i < 10; i++) {
      const q = new URLSearchParams({ pageSize: '100', ...(next ? { nextToken: next } : {}) });
      const page = await this.json<{ data?: Host[]; nextToken?: string | null }>(`${UNIFI_CLOUD}/v1/hosts?${q}`, 'The UniFi account');
      hosts.push(...(page.data ?? []));
      next = page.nextToken ?? undefined;
      if (!next) break;
    }
    const usable = hosts.filter((h) => !h.isBlocked && (!h.userData?.controllers || h.userData.controllers.includes('network')));
    if (!usable.length) throw new Error(hosts.length ? 'None of the consoles on this UniFi account runs UniFi Network.' : 'This UniFi account has no consoles.');
    const out: UnifiSite[] = [];
    /** Why each console that couldn't be used wasn't: in full (nothing worked), and in short (some did). */
    const errors: string[] = [];
    const short: string[] = [];
    let timedOut = false;
    const named = usable.map((h, i) => h.reportedState?.name || h.reportedState?.hostname || (usable.length > 1 ? `Console ${i + 1}` : 'Console'));
    for (const [i, h] of usable.entries()) {
      // Two consoles with the same name ("Dream Machine Pro" twice) are told apart by number, so each site can be named.
      const same = named.filter((x) => x === named[i]).length > 1;
      const name = same ? `${named[i]} (${named.slice(0, i + 1).filter((x) => x === named[i]).length})` : named[i]!;
      const os = h.reportedState?.version;
      // Known not to work through the cloud: said straight away, without waiting 25 seconds for a timeout.
      if (h.type === 'network-server') {
        const lan = h.ipAddress && /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(h.ipAddress) ? h.ipAddress : null;
        const at = lan ? `https://${lan}:${Number(h.reportedState?.mgmt_port) || 8443}` : `its address with port ${Number(h.reportedState?.mgmt_port) || 8443}`;
        errors.push(
          `“${name}” is a self-hosted UniFi Network Server, and unifi.ui.com only passes requests on to UniFi OS consoles. Connect to it on your network instead: choose “Self-hosted server”, enter ${at}, and sign in with a local admin’s username and password`,
        );
        short.push(`${name} (self-hosted: connect on your network)`);
        continue;
      }
      if (os && olderThan(os, CLOUD_MIN_OS)) {
        errors.push(`“${name}” runs UniFi OS ${os}; reaching it through unifi.ui.com needs UniFi OS ${CLOUD_MIN_OS.join('.')} or later. Update it, or connect to it on your network instead`);
        short.push(`${name} (UniFi OS ${os})`);
        continue;
      }
      if (/disconnect|offline/i.test(h.reportedState?.state ?? '')) {
        errors.push(`“${name}” is offline in unifi.ui.com`);
        short.push(`${name} (offline)`);
        continue;
      }
      try {
        const base = await this.cloudBase(h.id);
        const { items } = await this.all<{ id: string; name: string }>(`${base}/v1/sites`, 200);
        out.push(...items.map((s) => ({ id: s.id, name: s.name, console: name, base })));
      } catch (e) {
        const status = (e as { status?: number }).status;
        if (status === 408 || status === 502) timedOut = true;
        errors.push(`Couldn’t use “${name}”: ${errMsg(e).replace(/\.$/, '')}`);
        short.push(`${name} (${status === 408 ? 'no answer' : status === 502 ? 'unreachable' : 'error'})`);
      }
    }
    this.skipped = out.length ? short : [];
    if (!out.length) {
      const hint = timedOut
        ? ' Check the console is online in unifi.ui.com and runs UniFi OS 5.0.3 or later, or connect to it on your network instead.'
        : '';
      throw new Error(`${errors.length === 1 ? errors[0] : `None of the consoles could be used. ${truncate(errors.join('. '), 700)}`}.${hint}`);
    }
    return out;
  }

  /** The connector address that reaches a console's Network API (found once, then kept). */
  private async cloudBase(consoleId: string): Promise<string> {
    const known = this.cloudPath.get(consoleId);
    if (known) return known;
    let last: unknown = null;
    for (const p of CLOUD_PATHS) {
      const base = `${UNIFI_CLOUD}/v1/connector/consoles/${encodeURIComponent(consoleId)}/${p}`;
      try {
        await this.json(`${base}/v1/info`, 'UniFi Network on this console');
        this.cloudPath.set(consoleId, base);
        return base;
      } catch (e) {
        last = e;
        if ((e as { status?: number }).status !== 404) throw e;
      }
    }
    throw last;
  }

  /** The site a request names (by name, id, or "console / site"), or the only one there is. */
  async site(name?: unknown): Promise<UnifiSite> {
    const sites = await this.sites();
    const label = (s: UnifiSite) => (s.console ? `${s.console} / ${s.name}` : s.name);
    const raw = name === undefined || name === null ? '' : String(name).trim();
    const want = raw.toLowerCase();
    if (!want) {
      if (sites.length === 1) return sites[0]!;
      throw new Error(`This connection has ${sites.length} sites; say which one: ${sites.map(label).join(', ')}.`);
    }
    // An exact id first: a site whose id is "default" isn't confused with another one named “Default”.
    const byId = sites.filter((s) => s.id === raw);
    if (byId.length === 1) return byId[0]!;
    const hits = sites.filter((s) => [s.id, s.name, label(s), s.console ?? ''].some((v) => v.toLowerCase() === want));
    if (hits.length === 1) return hits[0]!;
    const near = sites.filter((s) => label(s).toLowerCase().includes(want));
    if (near.length === 1) return near[0]!;
    throw new Error(`${hits.length + near.length ? 'More than one' : 'No'} UniFi site matches “${name}”. Sites: ${sites.map(label).join(', ')}.`);
  }

  /** The site an approved change was pinned to: the same id on the same console, or an error (never a near match). */
  async siteById(id: string, base?: string): Promise<UnifiSite> {
    const find = (list: UnifiSite[]) => list.filter((s) => s.id === id && (!base || s.base === base));
    let hits = id ? find(await this.sites()) : [];
    if (id && !hits.length) hits = find(await this.sites(true));
    if (hits.length === 1) return hits[0]!;
    throw new Error(
      hits.length ? `More than one UniFi site has the id ${id}; nothing was changed. Ask again naming the console.` : 'That UniFi site isn’t on this connection any more; nothing was changed.',
    );
  }

  siteLabel(s: UnifiSite): string {
    return s.console ? `${s.console} / ${s.name}` : s.name;
  }

  // ─── reading ──────────────────────────────────────────────────────────────

  async devices(s: UnifiSite): Promise<UnifiDevice[]> {
    return (await this.all<UnifiDevice>(`${s.base}/v1/sites/${encodeURIComponent(s.id)}/devices`)).items;
  }

  async device(s: UnifiSite, id: string): Promise<UnifiDevice & Record<string, unknown>> {
    return this.json(`${s.base}/v1/sites/${encodeURIComponent(s.id)}/devices/${encodeURIComponent(id)}`, 'That device');
  }

  async deviceStats(s: UnifiSite, id: string): Promise<Record<string, unknown>> {
    return this.json(`${s.base}/v1/sites/${encodeURIComponent(s.id)}/devices/${encodeURIComponent(id)}/statistics/latest`, 'That device');
  }

  async clients(s: UnifiSite, max = 1000): Promise<{ items: UnifiClient[]; total: number }> {
    return this.all<UnifiClient>(`${s.base}/v1/sites/${encodeURIComponent(s.id)}/clients`, max);
  }

  async wans(s: UnifiSite): Promise<Array<{ id: string; name: string }>> {
    return (await this.all<{ id: string; name: string }>(`${s.base}/v1/sites/${encodeURIComponent(s.id)}/wans`, 50)).items;
  }

  async vouchers(s: UnifiSite): Promise<Array<Record<string, unknown>>> {
    return (await this.all<Record<string, unknown>>(`${s.base}/v1/sites/${encodeURIComponent(s.id)}/hotspot/vouchers`, 500)).items;
  }

  // ─── actions (each one approved first, by the tool that calls it) ──────────

  async restartDevice(s: UnifiSite, id: string): Promise<void> {
    await this.call('POST', `${s.base}/v1/sites/${encodeURIComponent(s.id)}/devices/${encodeURIComponent(id)}/actions`, { action: 'RESTART' }, 'That device');
  }

  async powerCyclePort(s: UnifiSite, id: string, port: number): Promise<void> {
    await this.call('POST', `${s.base}/v1/sites/${encodeURIComponent(s.id)}/devices/${encodeURIComponent(id)}/interfaces/ports/${port}/actions`, { action: 'POWER_CYCLE' }, 'That port');
  }

  async guestAccess(s: UnifiSite, clientId: string, allow: boolean, limits: { timeLimitMinutes?: number; dataUsageLimitMBytes?: number } = {}): Promise<void> {
    await this.call(
      'POST',
      `${s.base}/v1/sites/${encodeURIComponent(s.id)}/clients/${encodeURIComponent(clientId)}/actions`,
      allow ? { action: 'AUTHORIZE_GUEST_ACCESS', ...limits } : { action: 'UNAUTHORIZE_GUEST_ACCESS' },
      'That client',
    );
  }

  async createVouchers(
    s: UnifiSite,
    v: { name: string; count: number; timeLimitMinutes: number; authorizedGuestLimit?: number; dataUsageLimitMBytes?: number },
  ): Promise<Array<Record<string, unknown>>> {
    const r = await this.call<{ vouchers?: Array<Record<string, unknown>>; data?: Array<Record<string, unknown>> }>(
      'POST',
      `${s.base}/v1/sites/${encodeURIComponent(s.id)}/hotspot/vouchers`,
      v,
      'Hotspot vouchers',
    );
    return r.vouchers ?? r.data ?? [];
  }
}
