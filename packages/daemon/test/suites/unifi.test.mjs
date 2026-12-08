// UniFi: a made-up console over real HTTPS (self-signed certificates made here, in memory), reached directly and
// through a stand-in for api.ui.com. Checks the certificate is remembered on a check you start and never trusted by
// itself, the key is never sent to a console showing a different certificate, cloud consoles and sites are found, and
// every change waits for approval with exactly what was approved.
import crypto from 'node:crypto';
import https from 'node:https';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
const dist = process.argv[2];
const imp = (p) => import(pathToFileURL(path.join(dist, p)).href);

let fails = 0;
const ok = (cond, name, extra = '') => {
  if (!cond) fails++;
  console.log(`${cond ? 'ok  ' : 'FAIL'} ${name}${extra ? ` — ${String(extra).slice(0, 300)}` : ''}`);
};
const throws = async (fn, re, name) => {
  try {
    await fn();
    ok(false, name, 'did not throw');
  } catch (e) {
    ok(re.test(e.message), name, e.message);
  }
};

// ─── a self-signed certificate, in DER by hand (no openssl needed) ──────────
const len = (n) => {
  if (n < 128) return Buffer.from([n]);
  const b = [];
  for (; n; n >>= 8) b.unshift(n & 255);
  return Buffer.from([0x80 | b.length, ...b]);
};
const der = (tag, ...parts) => {
  const body = Buffer.concat(parts);
  return Buffer.concat([Buffer.from([tag]), len(body.length), body]);
};
const seq = (...p) => der(0x30, ...p);
const oid = (s) => {
  const a = s.split('.').map(Number);
  const out = [a[0] * 40 + a[1]];
  for (const v of a.slice(2)) {
    const b = [v & 127];
    for (let x = v >> 7; x; x >>= 7) b.unshift((x & 127) | 128);
    out.push(...b);
  }
  return der(0x06, Buffer.from(out));
};
const utcTime = (d) => der(0x17, Buffer.from(`${d.toISOString().replace(/[-:T]/g, '').slice(2, 14)}Z`));
function selfSigned(cn) {
  const { privateKey, publicKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const alg = seq(oid('1.2.840.10045.4.3.2'));
  const name = seq(der(0x31, seq(oid('2.5.4.3'), der(0x0c, Buffer.from(cn)))));
  const serial = crypto.randomBytes(8);
  serial[0] = (serial[0] & 0x7f) | 0x01;
  const now = Date.now();
  const tbs = seq(der(0xa0, der(0x02, Buffer.from([2]))), der(0x02, serial), alg, name, seq(utcTime(new Date(now - 86400e3)), utcTime(new Date(now + 7 * 86400e3))), name, publicKey.export({ type: 'spki', format: 'der' }));
  const sig = crypto.sign('sha256', tbs, { key: privateKey, dsaEncoding: 'der' });
  const cert = `-----BEGIN CERTIFICATE-----\n${seq(tbs, alg, der(0x03, Buffer.concat([Buffer.from([0]), sig]))).toString('base64').match(/.{1,64}/g).join('\n')}\n-----END CERTIFICATE-----\n`;
  return { cert, key: privateKey.export({ type: 'pkcs8', format: 'pem' }), fingerprint: new crypto.X509Certificate(cert).fingerprint256 };
}
const A = selfSigned('UniFi console A');
const B = selfSigned('UniFi console B');

// ─── the made-up console (and api.ui.com) ───────────────────────────────────
const iso = (ms) => new Date(ms).toISOString();
const DEVICES = [
  { id: 'd-gw', name: 'Dream Machine', model: 'UDM Pro', macAddress: 'aa:bb:cc:00:00:01', ipAddress: '192.168.1.1', state: 'ONLINE', firmwareVersion: '4.1.13', firmwareUpdatable: false, features: ['switching'] },
  { id: 'd-ap', name: 'Office AP', model: 'U6 Lite', macAddress: 'aa:bb:cc:00:00:02', ipAddress: '192.168.1.20', state: 'ONLINE', firmwareVersion: '6.6.77', firmwareUpdatable: true, features: ['accessPoint'] },
  { id: 'd-ap2', name: 'Office AP Upstairs', model: 'U6 Pro', macAddress: 'aa:bb:cc:00:00:04', ipAddress: '192.168.1.21', state: 'ONLINE', firmwareVersion: '6.6.77', firmwareUpdatable: false, features: ['accessPoint'] },
  { id: 'd-sw', name: 'Garage Switch', model: 'USW Lite 8 PoE', macAddress: 'aa:bb:cc:00:00:03', ipAddress: '192.168.1.30', state: 'OFFLINE', firmwareVersion: '7.0.50', firmwareUpdatable: false, features: ['switching'] },
];
const CLIENTS = [
  { id: 'c-phone', name: 'Sam’s Phone', type: 'WIRELESS', ipAddress: '192.168.1.50', macAddress: 'de:ad:be:ef:00:01', connectedAt: iso(Date.now() - 3600e3), uplinkDeviceId: 'd-ap', access: { type: 'DEFAULT' } },
  { id: 'c-guest', name: 'Visitor Laptop', type: 'WIRELESS', ipAddress: '192.168.2.10', macAddress: 'de:ad:be:ef:00:02', connectedAt: iso(Date.now() - 600e3), uplinkDeviceId: 'd-ap', access: { type: 'GUEST', authorized: false } },
  ...Array.from({ length: 248 }, (_, i) => ({ id: `c-s${i}`, name: `Sensor ${i}`, type: 'WIRED', ipAddress: `192.168.3.${i + 2}`, macAddress: null, connectedAt: null, access: { type: 'DEFAULT' } })),
];
const SITES = { local: [{ id: 's-local', name: 'Default' }], h1: [{ id: 's-h1', name: 'Default' }], h2: [{ id: 's-h2a', name: 'Default' }, { id: 's-h2b', name: 'Shop' }] };
const HOSTS = [
  [
    { id: 'h1', reportedState: { name: 'Home', hostname: 'udm-home' }, userData: { controllers: ['network', 'protect'] } },
    { id: 'hx', isBlocked: true, reportedState: { name: 'Blocked one' } },
  ],
  [
    { id: 'hp', reportedState: { name: 'Cameras only' }, userData: { controllers: ['protect'] } },
    { id: 'h2', reportedState: { hostname: 'cabin-udr' } },
  ],
];

const seen = [];
const page = (list, q) => {
  const offset = Number(q.offset ?? 0);
  const limit = Math.min(200, Number(q.limit ?? 25));
  const data = list.slice(offset, offset + limit);
  return { offset, limit, count: data.length, totalCount: list.length, data };
};
function api(rest, where, method, q, body) {
  if (rest === '/v1/info') return [200, { applicationVersion: '9.4.19' }];
  if (rest === '/v1/sites') return [200, page(SITES[where], q)];
  let m = rest.match(/^\/v1\/sites\/([^/]+)(\/.*)$/);
  if (!m || !Object.values(SITES).flat().some((s) => s.id === m[1])) return [404, { message: 'Site not found' }];
  const sub = m[2];
  if (sub === '/devices') return [200, page(DEVICES, q)];
  if (sub === '/clients') return [200, page(CLIENTS, q)];
  if (sub === '/wans') return [200, page([{ id: 'w1', name: 'Internet 1' }], q)];
  if (sub === '/hotspot/vouchers' && method === 'GET') return [200, page([{ id: 'v0', code: '11111-22222', name: 'Old', timeLimitMinutes: 60, authorizedGuestCount: 1, authorizedGuestLimit: 1, expired: true }], q)];
  if (sub === '/hotspot/vouchers' && method === 'POST') return [201, { vouchers: Array.from({ length: body.count }, (_, i) => ({ id: `v${i + 1}`, code: `9999${i}-0000${i}`, name: body.name })) }];
  if ((m = sub.match(/^\/devices\/([^/]+)\/statistics\/latest$/))) return [200, { uptimeSec: 200000, cpuUtilizationPct: 12.5, memoryUtilizationPct: 40, loadAverage5Min: 0.2, uplink: { txRateBps: 2e6, rxRateBps: 30e6 } }];
  if ((m = sub.match(/^\/devices\/([^/]+)\/interfaces\/ports\/(\d+)\/actions$/)) && method === 'POST') return [200, {}];
  if ((m = sub.match(/^\/devices\/([^/]+)\/actions$/)) && method === 'POST') return [200, {}];
  if ((m = sub.match(/^\/devices\/([^/]+)$/))) {
    const d = DEVICES.find((x) => x.id === m[1]);
    if (!d) return [404, { message: 'Device not found' }];
    const ports =
      d.id === 'd-sw'
        ? [
            { idx: 1, state: 'UP', connector: 'RJ45', speedMbps: 1000, poe: { standard: '802.3at', enabled: true, state: 'UP' } },
            { idx: 5, state: 'UP', connector: 'RJ45', speedMbps: 100, poe: { standard: '802.3af', enabled: true, state: 'UP' } },
            { idx: 8, state: 'DOWN', connector: 'RJ45' },
          ]
        : [];
    return [200, { ...d, features: {}, uplink: d.id === 'd-gw' ? undefined : { deviceId: 'd-gw' }, interfaces: { ports } }];
  }
  if ((m = sub.match(/^\/clients\/([^/]+)\/actions$/)) && method === 'POST') return CLIENTS.some((c) => c.id === m[1]) ? [200, {}] : [404, { message: 'Client not found' }];
  return [404, { message: 'Not Found' }];
}

/** Hosts api.ui.com lists instead of the usual ones (null: the usual ones, over two pages). */
let hostsOverride = null;
const SELF_HOSTED_ID = '0f3c2a1e-5b7d-4e2a-9c41-6d8e2f1a7b90';
// ─── a self-hosted server's own web API (username and password) ─────────────
// mode 'legacy': a UniFi Network Server (signs in at /api/login); 'oslegacy': a UniFi OS console (/api/auth/login,
// its Network app behind /proxy/network). Sessions are cookies; changes need the CSRF token sign-in handed out.
const LEGACY_DEVICES = [
  { _id: '1', mac: 'aa:bb:cc:00:00:01', ip: '192.168.1.1', name: 'Gateway', model: 'UXGPRO', type: 'uxg', state: 1, version: '4.0.6', upgradable: false, uptime: 500000, 'system-stats': { cpu: '5.0', mem: '30.2' }, sys_stats: { loadavg_5: '0.10' } },
  { _id: '2', mac: 'aa:bb:cc:00:00:02', ip: '192.168.1.20', name: 'Office AP', model: 'U7LT', type: 'uap', state: 1, version: '6.6.55', upgradable: true, uptime: 100000, radio_table: [{ radio: 'ng', channel: 6, ht: '20' }, { radio: 'na', channel: 36, ht: '80' }], uplink: { uplink_mac: 'aa:bb:cc:00:00:03', 'tx_bytes-r': 250000, 'rx_bytes-r': 1250000 } },
  { _id: '3', mac: 'aa:bb:cc:00:00:03', ip: '192.168.1.30', name: 'Garage Switch', model: 'US8P60', type: 'usw', state: 0, version: '6.5.59', upgradable: false, port_table: [{ port_idx: 1, up: true, speed: 1000, media: 'GE', port_poe: true, poe_mode: 'auto', poe_enable: true }, { port_idx: 5, up: true, speed: 100, media: 'GE', port_poe: true, poe_mode: 'auto', poe_enable: true }, { port_idx: 8, up: false, media: 'GE', port_poe: false }], uplink: { uplink_mac: 'aa:bb:cc:00:00:01' } },
];
const LEGACY_CLIENTS = [
  { mac: 'de:ad:be:ef:00:01', name: 'Sam’s Phone', hostname: 'sams-phone', ip: '192.168.1.50', is_wired: false, is_guest: false, ap_mac: 'aa:bb:cc:00:00:02', latest_assoc_time: Math.floor(Date.now() / 1000) - 3600 },
  { mac: 'de:ad:be:ef:00:02', hostname: 'visitor-laptop', ip: '192.168.2.10', is_wired: false, is_guest: true, authorized: false, ap_mac: 'aa:bb:cc:00:00:02' },
  { mac: 'de:ad:be:ef:00:03', hostname: 'nas', ip: '192.168.1.40', is_wired: true, sw_mac: 'aa:bb:cc:00:00:03' },
];
const LEGACY_VOUCHERS = [{ _id: 'v0', code: '1234567890', note: 'Old', duration: 60, quota: 1, used: 1, status: 'EXPIRED', create_time: 1700000000 }];
const legacy = { logins: 0, sessions: new Map(), tokens: new Map(), rotate: false, expireAll() { this.sessions.clear(); } };
function legacyReply(mode, req, res, u, body) {
  const send = (status, o, headers = {}) => {
    res.writeHead(status, { 'content-type': 'application/json', ...headers });
    res.end(JSON.stringify(o));
  };
  let extra = {};
  const ok = (data = []) => send(200, { meta: { rc: 'ok' }, data }, extra);
  const err = (status, msg) => send(status, { meta: { rc: 'error', msg }, data: [] });
  const loginPath = mode === 'legacy' ? '/api/login' : '/api/auth/login';
  if (req.method === 'POST' && (u.pathname === '/api/login' || u.pathname === '/api/auth/login')) {
    // A UniFi OS console turns /api/login down itself, without the classic server's "meta".
    if (u.pathname !== loginPath) return mode === 'oslegacy' ? send(401, { error: { code: 401, message: 'Unauthorized' } }) : send(404, { message: 'Not Found' });
    legacy.logins++;
    if (body?.username === '2fa-user') return err(400, 'api.err.Ubic2faTokenRequired');
    if (body?.username === 'busy-user') return err(429, 'api.err.LoginThrottled');
    if (!['clara', 'viewer'].includes(body?.username) || body?.password !== 'pw-ok') return err(400, 'api.err.Invalid');
    const sid = `s${legacy.logins}`;
    legacy.sessions.set(sid, body.username);
    if (mode === 'legacy') return send(200, { meta: { rc: 'ok' }, data: [] }, { 'set-cookie': [`unifises=${sid}; Path=/; HttpOnly`, 'csrf_token=csrf1; Path=/'] });
    return send(200, { username: body.username }, { 'set-cookie': [`TOKEN=${sid}; path=/; httponly`], 'x-csrf-token': 'csrf1' });
  }
  const prefix = mode === 'legacy' ? '' : '/proxy/network';
  if (!u.pathname.startsWith(`${prefix}/api/`)) return send(404, { message: 'Not Found' });
  const sid = /(?:unifises|TOKEN)=([^;]+)/.exec(req.headers.cookie ?? '')?.[1];
  const user = sid && legacy.sessions.get(sid);
  if (!user) return err(401, 'api.err.LoginRequired');
  if (req.method !== 'GET' && req.headers['x-csrf-token'] !== (legacy.tokens.get(sid) ?? 'csrf1')) return err(403, 'api.err.InvalidCsrfToken');
  // A self-hosted server can hand out a new CSRF token with any answer.
  if (mode === 'legacy' && req.method === 'GET' && legacy.rotate) {
    legacy.rotate = false;
    legacy.tokens.set(sid, 'csrf2');
    extra = { 'set-cookie': ['csrf_token=csrf2; Path=/'] };
  }
  const p = u.pathname.slice(prefix.length);
  if (p === '/api/self/sites') return ok([{ _id: 's1', name: 'default', desc: 'Default' }]);
  const m = p.match(/^\/api\/s\/([^/]+)(\/.*)$/);
  if (!m) return err(404, 'api.err.NotFound');
  if (m[1] !== 'default') return err(400, 'api.err.NoSiteContext');
  const sub = m[2];
  if (sub === '/stat/sysinfo') return ok([{ version: '9.0.114' }]);
  if (sub === '/stat/device') return ok(LEGACY_DEVICES);
  if (sub.startsWith('/stat/device/')) return ok(LEGACY_DEVICES.filter((d) => d.mac === decodeURIComponent(sub.slice('/stat/device/'.length))));
  if (sub === '/stat/sta') return ok(LEGACY_CLIENTS);
  if (sub === '/stat/health') return ok([{ subsystem: 'wan', status: 'ok', isp_name: 'Comcast' }, { subsystem: 'wlan', status: 'ok' }]);
  if (sub === '/stat/voucher') return ok(LEGACY_VOUCHERS);
  if (req.method === 'POST' && user === 'viewer') return err(403, 'api.err.NoPermission');
  if (sub === '/cmd/devmgr' || sub === '/cmd/stamgr') return ok([]);
  if (sub === '/cmd/hotspot' && body?.cmd === 'create-voucher') {
    const at = 1800000000;
    for (let i = 0; i < body.n; i++) LEGACY_VOUCHERS.push({ _id: `n${i}`, code: `9999${i}0000${i}`, note: body.note, duration: body.expire, quota: body.quota, used: 0, status: 'VALID_ONE', create_time: at });
    return ok([{ create_time: at }]);
  }
  return err(404, 'api.err.NotFound');
}
const handler = (mode) => (req, res) => {
  let raw = '';
  req.on('data', (c) => (raw += c));
  req.on('end', () => {
    const u = new URL(req.url, 'https://x');
    const q = Object.fromEntries(u.searchParams);
    const key = req.headers['x-api-key'];
    const body = raw ? JSON.parse(raw) : null;
    seen.push({ method: req.method, path: u.pathname, key, body, mode, cookie: req.headers.cookie ?? '', csrf: req.headers['x-csrf-token'] ?? '' });
    if (mode === 'legacy' || mode === 'oslegacy') return legacyReply(mode, req, res, u, body);
    const reply = ([status, o]) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(o));
    };
    if (mode === 'nothing') return reply([404, { message: 'Not Found' }]);
    if (mode === 'selfhosted') {
      // A self-hosted UniFi Network Server: the Network API sits at /integration, not behind /proxy/network.
      if (!u.pathname.startsWith('/integration/')) return reply([404, { message: 'Not Found' }]);
      if (key !== 'key-local') return reply([401, { message: 'Unauthorized' }]);
      return reply(api(u.pathname.slice('/integration'.length), 'local', req.method, q, body));
    }
    if (u.pathname === '/v1/hosts') {
      if (key !== 'key-cloud') return reply([401, { message: 'Unauthorized' }]);
      if (hostsOverride) return reply([200, { data: hostsOverride, nextToken: null }]);
      return reply([200, q.nextToken ? { data: HOSTS[1], nextToken: null } : { data: HOSTS[0], nextToken: 'p2' }]);
    }
    const c = u.pathname.match(/^\/v1\/connector\/consoles\/([^/]+)\/(network\/integration|proxy\/network\/integration)(\/.*)$/);
    if (c) {
      if (key !== 'key-cloud') return reply([401, { message: 'Unauthorized' }]);
      const id = decodeURIComponent(c[1]);
      if (id === 'h-slow' || id === SELF_HOSTED_ID)
        return reply([408, { code: 'DeviceTimeout', httpStatusCode: 408, message: `Device ID: ${SELF_HOSTED_ID}, Request ID: 0a1b2c3d4e5f60718293a4b5c6d7e8f9, Error: timeout.` }]);
      // One console answers only on the spelled-out path, the other only on the short one.
      if (c[2] !== (id === 'h1' ? 'proxy/network/integration' : 'network/integration') || !SITES[id]) return reply([404, { message: 'Not Found' }]);
      return reply(api(c[3], id, req.method, q, body));
    }
    if (u.pathname.startsWith('/proxy/network/integration/')) {
      if (key !== 'key-local') return reply([401, { statusCode: 401, statusName: 'UNAUTHORIZED', message: 'Unauthorized' }]);
      return reply(api(u.pathname.slice('/proxy/network/integration'.length), 'local', req.method, q, body));
    }
    reply([404, { message: 'Not Found' }]);
  });
};
const listen = async (mode) => {
  const s = https.createServer({ key: A.key, cert: A.cert }, handler(mode));
  await new Promise((r) => s.listen(0, '127.0.0.1', r));
  return s;
};
const server = await listen('console');
const selfServer = await listen('selfhosted');
const emptyServer = await listen('nothing');
const legacyServer = await listen('legacy');
const osLegacyServer = await listen('oslegacy');
const PORT = server.address().port;
const LOCAL = `https://127.0.0.1:${PORT}`;
const SELF = `https://127.0.0.1:${selfServer.address().port}`;
const EMPTY = `https://127.0.0.1:${emptyServer.address().port}`;
const LEG = `https://127.0.0.1:${legacyServer.address().port}`;
const OSL = `https://127.0.0.1:${osLegacyServer.address().port}`;

// api.ui.com is this same server (its own certificate checks are Node's normal ones, so this stand-in skips them).
const realRequest = https.request;
let cloudCalls = 0;
https.request = (url, opts, cb) => {
  const u = new URL(String(url));
  if (u.host !== 'api.ui.com') return realRequest(url, opts, cb);
  cloudCalls++;
  return realRequest(new URL(u.pathname + u.search, LOCAL), { ...opts, rejectUnauthorized: false }, cb);
};

process.env.UNIFI_TEST_LOCAL = 'key-local';
process.env.UNIFI_TEST_CLOUD = 'key-cloud';
process.env.UNIFI_TEST_WRONG = 'key-wrong';
process.env.UNIFI_TEST_PW = 'pw-ok';

const { kvGet } = await imp('core/db.js');
const { UnifiAccount, forgetUnifiCert } = await imp('connectors/unifi.js');
const { UnifiLoginAccount } = await imp('connectors/unifi-login.js');
const { connectors } = await imp('connectors/registry.js');
await imp('tools/unifi.js');
const { getTool } = await imp('agent/tools.js');
const ws = await imp('server/workspace.js');
const pin = () => kvGet(`unifi.cert.${LOCAL}`, null)?.sha256 ?? null;

const local = { id: 'unifi-home', type: 'unifi', label: 'Home network', baseUrl: LOCAL, token: 'env:UNIFI_TEST_LOCAL', profileId: 'personal' };
const cloud = { id: 'unifi-cloud', type: 'unifi', token: 'env:UNIFI_TEST_CLOUD', profileId: 'work' };

// ─── the console's certificate ──────────────────────────────────────────────
{
  const r = await new UnifiAccount(local).ready();
  ok(!r.ok && /hasn’t been told to trust/.test(r.detail ?? '') && seen.length === 0, 'a background check never trusts a certificate it hasn’t seen (and nothing reaches the console)', r.detail);
}
{
  const t = await ws.testAccount({ type: 'unifi', profileId: 'personal', baseUrl: `http://127.0.0.1:${PORT}/some/page`, secret: 'key-local' });
  ok(t.ok && /UniFi Network 9\.4\.19 · 1 site · trusted the console’s certificate/.test(t.message), 'Test in Connections trusts it (an http:// address is checked over HTTPS)', t.message);
  ok(pin() === A.fingerprint, 'the certificate seen is the one remembered', pin());
  ok(seen.every((s) => s.key === 'key-local'), 'the key went only with requests to that console');
}
{
  const r = await new UnifiAccount(local).ready();
  ok(r.ok && /1 site/.test(r.detail ?? '') && !/trusted/.test(r.detail ?? ''), 'background checks now work, against the remembered certificate', r.detail);
  const w = await new UnifiAccount({ ...local, token: 'env:UNIFI_TEST_WRONG' }).ready();
  ok(!w.ok && /turned the API key down/.test(w.detail ?? ''), 'a wrong key is said plainly', w.detail);
  const none = await new UnifiAccount({ ...local, token: undefined }).ready();
  ok(!none.ok && /Add your UniFi API key/.test(none.detail ?? ''), 'no key: says to add one', none.detail);
}
server.setSecureContext({ key: B.key, cert: B.cert });
{
  const before = seen.length;
  const r = await new UnifiAccount(local).ready();
  ok(!r.ok && /certificate has changed/.test(r.detail ?? '') && /press Save/.test(r.detail ?? ''), 'a different certificate: background use stops and says what to do', r.detail);
  ok(seen.length === before, 'and the key is never sent to it', `${seen.length - before} requests`);
  ok(pin() === A.fingerprint, 'the old certificate is still the remembered one');
  const p = await connectors.probe(local);
  ok(p.ok && /trusted the console’s new certificate/.test(p.detail ?? '') && pin() === B.fingerprint, 'a check you start trusts the new one', p.detail);
}
{
  forgetUnifiCert(LOCAL, [{ id: 'other', type: 'unifi', baseUrl: `${LOCAL}/` }]);
  ok(pin() === B.fingerprint, 'removing one connection keeps the certificate another connection to that console uses');
  forgetUnifiCert(LOCAL, [{ id: 'x', type: 'unifi' }]);
  ok(pin() === null, 'removing the last one forgets it');
  await connectors.probe(local);
  ok(pin() === B.fingerprint, '(trusted again for what follows)');
}

// ─── a self-hosted UniFi Network Server, reached directly ────────────────────
{
  const acct = new UnifiAccount({ id: 'unifi-sh', type: 'unifi', baseUrl: SELF, token: 'env:UNIFI_TEST_LOCAL', profileId: 'personal' }, true);
  const r = await acct.ready();
  ok(r.ok && /UniFi Network 9\.4\.19 · 1 site/.test(r.detail ?? ''), 'a self-hosted server’s address (with its port) works: its API is found without /proxy/network', r.detail);
  await acct.devices(await acct.site());
  ok(seen.at(-1).path === '/integration/v1/sites/s-local/devices', 'and later requests go to the same place', seen.at(-1).path);
  const none = await new UnifiAccount({ id: 'unifi-none', type: 'unifi', baseUrl: EMPTY, token: 'env:UNIFI_TEST_LOCAL', profileId: 'personal' }, true).ready();
  ok(!none.ok && /No UniFi Network API at .*:8443/.test(none.detail ?? ''), 'an address with no Network API says what to use, a self-hosted server’s port included', none.detail);
}

// ─── through unifi.ui.com ───────────────────────────────────────────────────
{
  const acct = new UnifiAccount(cloud);
  const r = await acct.ready();
  ok(r.ok && r.detail === '2 consoles, 3 sites', 'cloud: every console running UniFi Network (not blocked ones or camera-only ones), over both pages', r.detail);
  ok(cloudCalls > 0 && seen.some((s) => s.path === '/v1/connector/consoles/h1/proxy/network/integration/v1/sites') && seen.some((s) => s.path === '/v1/connector/consoles/h2/network/integration/v1/sites'), 'each console is reached on whichever connector path it answers');
  const t = await ws.testAccount({ type: 'unifi', profileId: 'personal', baseUrl: 'https://unifi.ui.com', secret: 'key-cloud' });
  ok(t.ok && /2 consoles, 3 sites/.test(t.message), 'unifi.ui.com typed as the address means the cloud', t.message);
  ok((await acct.site('shop')).id === 's-h2b', 'a site by its name');
  ok((await acct.site('Home')).id === 's-h1', 'a console with one site, by the console’s name');
  ok((await acct.site('cabin-udr / default')).id === 's-h2a', '“console / site”');
  await throws(() => acct.site(), /3 sites; say which one/, 'several sites and none named: asks which, listing them');
  await throws(() => acct.site('default'), /More than one UniFi site/, 'an ambiguous name isn’t guessed');
  await throws(() => acct.site('nowhere'), /No UniFi site matches/, 'an unknown site is said plainly');
  const bad = await new UnifiAccount({ ...cloud, token: 'env:UNIFI_TEST_WRONG' }).ready();
  ok(!bad.ok && /turned the API key down/.test(bad.detail ?? ''), 'cloud: a wrong key is said plainly', bad.detail);
}
{
  const selfHosted = { id: SELF_HOSTED_ID, type: 'network-server', ipAddress: '192.168.1.124', reportedState: { name: 'UniFi Network', state: 'connected', version: '9.4.19', mgmt_port: 8443 } };
  const oldOs = { id: 'h-old:1', type: 'console', reportedState: { name: 'Old UDM', state: 'connected', version: '4.1.13' } };
  const slow = { id: 'h-slow', type: 'console', reportedState: { name: 'Slow UDR', state: 'connected', version: '5.0.6' } };
  const away = { id: 'h-away', type: 'console', reportedState: { name: 'Cabin 2', state: 'disconnected', version: '5.0.6' } };
  const asked = (id) => seen.some((s) => s.path.includes(`/consoles/${id}/`));
  hostsOverride = [selfHosted];
  let r = await new UnifiAccount(cloud).ready();
  ok(
    !r.ok && /“UniFi Network” is a self-hosted UniFi Network Server/.test(r.detail ?? '') && /choose “Self-hosted server”, enter https:\/\/192\.168\.1\.124:8443, and sign in with a local admin’s username and password/.test(r.detail ?? '') && !asked(SELF_HOSTED_ID),
    'a self-hosted server on the account: said at once (no 25-second wait), with the address to use on your network',
    r.detail,
  );
  hostsOverride = [oldOs];
  r = await new UnifiAccount(cloud).ready();
  ok(!r.ok && /“Old UDM” runs UniFi OS 4\.1\.13; reaching it through unifi\.ui\.com needs UniFi OS 5\.0\.3 or later/.test(r.detail ?? '') && !asked('h-old:1'), 'a console on older UniFi OS: said at once, with what it needs', r.detail);
  hostsOverride = [slow];
  r = await new UnifiAccount(cloud).ready();
  ok(!r.ok && /“Slow UDR”: it didn’t answer through unifi\.ui\.com in time\. Check the console is online/.test(r.detail ?? '') && !/Device ID|Request ID/.test(r.detail ?? ''), 'a console that times out: plain words, not ids', r.detail);
  hostsOverride = [...HOSTS[0], ...HOSTS[1], selfHosted, oldOs, slow, away];
  r = await new UnifiAccount(cloud).ready();
  ok(
    r.ok && r.detail === '2 consoles, 3 sites · not reachable this way: UniFi Network (self-hosted: connect on your network), Old UDM (UniFi OS 4.1.13), Slow UDR (no answer), Cabin 2 (offline)',
    'the consoles that work are used, and the ones that can’t be reached this way are named',
    r.detail,
  );
  hostsOverride = [
    { id: 'h1', reportedState: { name: 'Home' } },
    { id: 'h2', reportedState: { name: 'Home' } },
  ];
  const twin = new UnifiAccount(cloud);
  r = await twin.ready();
  const twinSites = await twin.sites();
  const labels = twinSites.map((s) => twin.siteLabel(s));
  ok(r.ok && r.detail === '2 consoles, 3 sites' && new Set(labels).size === labels.length && labels.some((l) => l.startsWith('Home (2) / ')), 'two consoles with the same name are told apart, so every site can be named', `${r.detail} | ${labels.join(', ')}`);
  hostsOverride = null;
}

// ─── tools ──────────────────────────────────────────────────────────────────
connectors.add(local);
connectors.add(cloud);
const ctx = (profile) => ({ task: { id: 'tsk_unifi', origin: 'chat' }, profiles: [profile], profile, signal: new AbortController().signal, step() {}, progress() {}, setBrowserSession() {} });
const home = ctx('personal');
const work = ctx('work');
const tool = (n) => getTool(n);
const lastPost = () => [...seen].reverse().find((s) => s.method === 'POST');

ok(tool('unifi_overview').available(['personal']) && !tool('unifi_overview').available(['school']), 'UniFi tools are offered only where a profile has a UniFi connection');
await throws(() => tool('unifi_devices').run({ account: 'unifi-cloud' }, home), /No UniFi connection "unifi-cloud" here/, 'another profile’s connection can’t be reached by naming it');
{
  const r = await tool('unifi_overview').run({}, home);
  ok(/Garage Switch.*offline/i.test(r.content) && /Firmware update available: Office AP/.test(r.content) && /Clients: 250 \(2 wireless, 248 wired\)/.test(r.content) && /Internet 1/.test(r.content) && r.summary === '1 device offline', 'overview: offline devices, updates, clients (every page) and internet connections', `${r.summary} | ${r.content}`);
  const w = await tool('unifi_overview').run({}, work);
  ok(/Home \/ Default/.test(w.content) && /cabin-udr \/ Shop/.test(w.content) && !/Home network/.test(w.content), 'the other profile’s overview covers its own consoles and sites only', w.content);
}
{
  const r = await tool('unifi_devices').run({ device: 'AA-BB-CC-00-00-03' }, home);
  ok(/Garage Switch/.test(r.content) && /port 1: up at 1000 Mbps.*PoE up/.test(r.content) && /CPU 13%/.test(r.content) && /Uplink: Dream Machine/.test(r.content), 'a device by its MAC, written any way: details, live stats and ports', r.content);
  const g = await tool('unifi_devices').run({ device: '192.168.1.1' }, home);
  ok(/gateway\/console/.test(g.content), 'the gateway is pointed out', g.content);
  await throws(() => tool('unifi_devices').run({ device: 'office' }, home), /More than one device matches/, 'an ambiguous device isn’t guessed');
  const l = await tool('unifi_devices').run({}, home);
  ok(/4 devices/.test(l.content) && /\[d-ap\]/.test(l.content), 'the device list has ids to act on', l.summary);
  await throws(() => tool('unifi_devices').run({ site: 'nowhere' }, work), /No UniFi site matches/, 'cloud: an unknown site is said plainly');
  const s = await tool('unifi_devices').run({ site: 'shop', device: 'Office AP' }, work);
  ok(/Office AP \(U6 Lite/.test(s.content), 'cloud: a device on a named site (an exact name wins over a longer one)', s.content.split('\n')[0]);
}
{
  const r = await tool('unifi_clients').run({ search: 'visitor' }, home);
  ok(/Visitor Laptop/.test(r.content) && /via Office AP/.test(r.content) && /guest \(not authorized\)/.test(r.content) && r.summary === '1 match', 'clients: found by part of a name, with the access point and guest state', r.content);
  const all = await tool('unifi_clients').run({ limit: 5 }, home);
  ok(/250 clients connected/.test(all.content) && /first 5 shown/.test(all.content), 'every client is counted, a few shown', all.content.split('\n')[0]);
  const guests = await tool('unifi_clients').run({ type: 'guest' }, home);
  ok(guests.summary === '1 match', 'guest clients only', guests.summary);
  const v = await tool('unifi_vouchers').run({}, home);
  ok(/11111-22222/.test(v.content) && /expired/.test(v.content), 'vouchers are listed', v.content);
}

// changes: approval first, with what's approved pinned
{
  const t = tool('unifi_restart_device');
  ok(t.tier === 3, 'restarting a device needs approval');
  const gw = await t.gate({ device: '192.168.1.1' }, home);
  ok(gw.kind === 'generic' && gw.whitelistable === false && /whole network/.test(gw.payload.warning ?? '') && gw.args.device === 'd-gw' && gw.args.site === 's-local' && gw.args.account === 'unifi-home' && gw.profileId === 'personal', 'the gateway: a warning, and no rule may approve it by itself', JSON.stringify(gw));
  const ap = await t.gate({ device: 'office ap' }, home);
  ok(ap.whitelistable === true && ap.payload.device.startsWith('Office AP (U6 Lite') && ap.payload.connection === 'Home network', 'an access point: the card names the connection and the device', JSON.stringify(ap.payload));
  const r = await t.run(ap.args, home);
  const p = lastPost();
  ok(p.path === '/proxy/network/integration/v1/sites/s-local/devices/d-ap/actions' && p.body.action === 'RESTART' && /Restart sent to Office AP/.test(r.content), 'once approved, exactly that device is restarted', JSON.stringify(p));
  const extraDevices = [
    { id: 'd-udr', name: 'Living room', model: 'UDR7', macAddress: 'aa:bb:cc:00:00:07', ipAddress: '192.168.1.2', state: 'ONLINE', firmwareVersion: '4.3.6', firmwareUpdatable: false, features: ['switching', 'accessPoint'] },
    { id: 'd-ucg', name: 'Rack', model: 'UCGMAX', macAddress: 'aa:bb:cc:00:00:08', ipAddress: '192.168.1.3', state: 'ONLINE', firmwareVersion: '4.3.6', firmwareUpdatable: false, features: ['switching'] },
    { id: 'd-odd', name: 'Mystery box', model: 'UBB', macAddress: 'aa:bb:cc:00:00:09', ipAddress: '192.168.1.4', state: 'ONLINE', firmwareVersion: '1.0', firmwareUpdatable: false, features: [] },
  ];
  DEVICES.push(...extraDevices);
  try {
    const udr = await t.gate({ device: 'd-udr' }, home);
    const ucg = await t.gate({ device: 'd-ucg' }, home);
    ok(udr.whitelistable === false && /whole network/.test(udr.payload.warning ?? '') && ucg.whitelistable === false, 'a gateway whose model code runs on (UDR7, UCGMAX): still the gateway, never pre-approved', JSON.stringify([udr.payload, ucg.payload]));
    const odd = await t.gate({ device: 'Mystery box' }, home);
    ok(odd.whitelistable === false, 'a device Clara can’t tell is an access point or switch: always a card', JSON.stringify(odd.payload));
  } finally {
    DEVICES.splice(DEVICES.length - extraDevices.length, extraDevices.length);
  }
  const before = lastPost();
  await throws(() => t.run({ ...ap.args, site_base: 'https://192.0.2.1/proxy/network/integration' }, home), /isn’t on this connection any more/, 'an approved change runs only on the very site on the card (same id, same console)');
  await throws(() => t.run({ ...ap.args, site: 'Defau' }, home), /isn’t on this connection any more/, 'never on a site that only looks like it');
  ok(lastPost() === before, '…and nothing was sent');
}
{
  const t = tool('unifi_power_cycle_port');
  await throws(() => t.gate({ device: 'Garage Switch', port: 8 }, home), /doesn’t supply PoE/, 'a port without PoE can’t be power-cycled');
  await throws(() => t.gate({ device: 'Garage Switch', port: 9 }, home), /has no port 9/, 'a port that doesn’t exist is said plainly');
  const g = await t.gate({ device: 'garage switch', port: 5 }, home);
  ok(g.args.device === 'd-sw' && g.args.port === 5 && g.payload.port === 5, 'a PoE port: the card names the switch and the port', JSON.stringify(g.payload));
  await t.run(g.args, home);
  const p = lastPost();
  ok(p.path.endsWith('/devices/d-sw/interfaces/ports/5/actions') && p.body.action === 'POWER_CYCLE', 'once approved, that port is power-cycled', p.path);
}
{
  const t = tool('unifi_guest_access');
  const g = await t.gate({ client: 'de:ad:be:ef:00:02', allow: true, minutes: 60 }, home);
  ok(g.payload.minutes === 60 && g.payload.data_mb === 'no limit' && g.editable.includes('minutes') && g.args.client === 'c-guest', 'guest access: the card shows the client and the limits, and the limits can be edited', JSON.stringify(g));
  await t.run(g.args, home);
  let p = lastPost();
  ok(p.path.endsWith('/clients/c-guest/actions') && p.body.action === 'AUTHORIZE_GUEST_ACCESS' && p.body.timeLimitMinutes === 60, 'once approved, that client gets access with that limit', JSON.stringify(p.body));
  await t.run({ ...g.args, minutes: 'no limit' }, home);
  p = lastPost();
  ok(p.body.action === 'AUTHORIZE_GUEST_ACCESS' && !('timeLimitMinutes' in p.body), 'the limit edited to “no limit” on the card: none is sent', JSON.stringify(p.body));
  await throws(() => t.run({ ...g.args, minutes: 'an hour' }, home), /whole number/, 'a limit that isn’t a number is refused, not guessed');
  await t.run({ ...g.args, minutes: 0 }, home);
  p = lastPost();
  ok(p.body.action === 'AUTHORIZE_GUEST_ACCESS' && !('timeLimitMinutes' in p.body), 'a number cleared on the card (0): no limit, not an error', JSON.stringify(p.body));
  await throws(() => t.gate({ client: 'Visitor', allow: 'false' }, home), /allow must be true/, 'allow must be a real true or false (a rule can’t match one value while the card shows another)');
  const off = await t.gate({ client: 'Visitor', allow: false }, home);
  await t.run(off.args, home);
  ok(lastPost().body.action === 'UNAUTHORIZE_GUEST_ACCESS' && off.editable.length === 0, 'taking access away');
}
{
  const t = tool('unifi_create_vouchers');
  await throws(() => t.gate({ name: 'Weekend', count: 0, minutes: 60 }, home), /count must be/, 'a voucher count out of range is refused');
  await throws(() => t.gate({ name: '', minutes: 60 }, home), /name/, 'vouchers need a name');
  const g = await t.gate({ name: 'Weekend guests', count: 3, minutes: 1440 }, home);
  ok(g.payload.count === 3 && g.payload.minutes === 1440 && g.whitelistable === true, 'the card shows how many and for how long', JSON.stringify(g.payload));
  const zero = t.applyEdits(g.args, { guests: 0, data_mb: 0 });
  await t.run(zero, home);
  ok(!('authorizedGuestLimit' in lastPost().body) && !('dataUsageLimitMBytes' in lastPost().body), 'vouchers: devices and data cleared on the card (0) mean UniFi’s default and no limit', JSON.stringify(lastPost().body));
  const edited = t.applyEdits(g.args, { count: '2', guests: 'UniFi default' });
  const r = await t.run(edited, home);
  const p = lastPost();
  ok(p.body.count === 2 && p.body.name === 'Weekend guests' && p.body.timeLimitMinutes === 1440 && !('authorizedGuestLimit' in p.body) && /99990-00000/.test(r.content) && /99991-00001/.test(r.content), 'the count edited on the card is what’s made, and the codes come back', `${JSON.stringify(p.body)} | ${r.content}`);
}

// ─── a self-hosted server, signed in with a username and password ───────────
{
  const login = { id: 'unifi-lab', type: 'unifi', label: 'Lab server', baseUrl: LEG, username: 'clara', password: 'env:UNIFI_TEST_PW', profileId: 'lab' };
  const atLeg = () => seen.filter((s) => s.mode === 'legacy');
  const bg = await new UnifiLoginAccount(login).ready();
  ok(!bg.ok && /hasn’t been told to trust/.test(bg.detail ?? '') && atLeg().length === 0, 'sign-in: a background check never sends the password to a certificate it hasn’t seen', bg.detail);
  const p = await connectors.probe(login);
  ok(p.ok && /^UniFi Network 9\.0\.114 · 1 site · signed in as clara · trusted the console’s certificate/.test(p.detail ?? ''), 'a check you start signs in (and remembers the server’s certificate)', p.detail);
  const reads = atLeg().filter((s) => s.method === 'GET');
  ok(reads.length > 0 && reads.every((s) => /unifises=s\d/.test(s.cookie)) && !atLeg().some((s) => s.path !== '/api/login' && JSON.stringify(s.body ?? '').includes('pw-ok')), 'requests carry the session, and the password went only to the sign-in');

  const before = legacy.logins;
  const wrongCfg = { ...login, id: 'unifi-lab-wrong', password: 'env:UNIFI_TEST_WRONG' };
  const wrong = new UnifiLoginAccount(wrongCfg);
  const w1 = await wrong.ready();
  const w2 = await wrong.ready();
  ok(!w1.ok && /turned the username or password down/.test(w1.detail ?? '') && /won’t send this password again/.test(w2.detail ?? '') && legacy.logins === before + 1, 'a password turned down is said plainly, and isn’t sent again (no lockout)', `${legacy.logins - before} sign-ins | ${w1.detail}`);
  const w3 = await new UnifiLoginAccount(wrongCfg).ready();
  ok(!w3.ok && /turned the username or password down/.test(w3.detail ?? '') && legacy.logins === before + 1, 'after a restart too: a password turned down isn’t sent again', `${legacy.logins - before} sign-ins`);
  const fixed = await new UnifiLoginAccount({ ...wrongCfg, password: login.password }, true).ready();
  const later = await new UnifiLoginAccount({ ...wrongCfg, password: login.password }).ready();
  ok(fixed.ok && later.ok, 'a check you start sends it again; once it works, background use signs in again too', `${fixed.detail} | ${later.detail}`);
  const busy = new UnifiLoginAccount({ ...login, id: 'unifi-lab-busy', username: 'busy-user' });
  const b1 = await busy.ready();
  const nb = legacy.logins;
  const b2 = await busy.ready();
  ok(!b1.ok && /too many attempts/.test(b1.detail ?? '') && !b2.ok && /too many attempts/.test(b2.detail ?? '') && legacy.logins === nb, 'the server says too many attempts: Clara waits instead of keeping the lockout going', `${b1.detail} | ${legacy.logins - nb} more sign-ins`);
  const tfa = await new UnifiLoginAccount({ ...login, id: 'unifi-lab-2fa', username: '2fa-user' }).ready();
  ok(!tfa.ok && /two-step sign-in/.test(tfa.detail ?? '') && /Restrict to local access only/.test(tfa.detail ?? ''), 'an account with two-step sign-in: says to make a local admin for Clara', tfa.detail);

  connectors.add(login);
  const lab = ctx('lab');
  const acct = connectors.unifiFor(['lab'])[0];
  ok(acct instanceof UnifiLoginAccount, 'a saved connection with a username signs in (no API key needed)');
  await acct.sites();
  const n = legacy.logins;
  legacy.expireAll();
  const o = await tool('unifi_overview').run({}, lab);
  ok(legacy.logins === n + 1, 'an expired session is signed in again by itself', `${legacy.logins - n} sign-ins`);
  ok(/Devices: 3 \(2 online, 1 offline\)/.test(o.content) && /Garage Switch.*offline/.test(o.content) && /Firmware update available: Office AP/.test(o.content) && /Clients: 3 \(2 wireless, 1 wired\)/.test(o.content) && /Internet connections: Comcast \(up\)/.test(o.content), 'overview from a self-hosted server', o.content);
  const sw = await tool('unifi_devices').run({ device: 'AA:BB:CC:00:00:03' }, lab);
  ok(/port 1: up at 1000 Mbps · GE · PoE up/.test(sw.content) && /port 8: down/.test(sw.content) && /Uplink: Gateway/.test(sw.content), 'a switch’s ports and PoE', sw.content);
  const ap = await tool('unifi_devices').run({ device: 'office ap' }, lab);
  ok(/Radios: 2\.4 GHz ch 6 20 MHz; 5 GHz ch 36 80 MHz/.test(ap.content) && /uplink ↑2\.0 Mbps ↓10\.0 Mbps/.test(ap.content) && /Uplink: Garage Switch/.test(ap.content), 'an access point’s radios and uplink speed', ap.content);
  const gw = await tool('unifi_devices').run({ device: '192.168.1.1' }, lab);
  ok(/gateway\/console/.test(gw.content) && /CPU 5%/.test(gw.content), 'the gateway is pointed out', gw.content);
  const cl = await tool('unifi_clients').run({ search: 'visitor' }, lab);
  ok(/visitor-laptop \[de:ad:be:ef:00:02\]/.test(cl.content) && /via Office AP/.test(cl.content) && /guest \(not authorized\)/.test(cl.content), 'clients, named by hostname when they have no name', cl.content);
  const nas = await tool('unifi_clients').run({ type: 'wired' }, lab);
  ok(/nas .*via Garage Switch/.test(nas.content), 'a wired client shows the switch it’s on', nas.content);
  const vs = await tool('unifi_vouchers').run({}, lab);
  ok(/12345-67890 — Old, 60 min, 1\/1 guests, expired/.test(vs.content), 'vouchers, codes written the usual way', vs.content);

  const lastLegPost = () => [...atLeg()].reverse().find((s) => s.method === 'POST' && s.path !== '/api/login');
  const rs = await tool('unifi_restart_device').gate({ device: 'Office AP' }, lab);
  await tool('unifi_restart_device').run(rs.args, lab);
  let post = lastLegPost();
  ok(post.path === '/api/s/default/cmd/devmgr' && post.body.cmd === 'restart' && post.body.mac === 'aa:bb:cc:00:00:02' && post.csrf === 'csrf1', 'once approved, the restart goes to that device (with the sign-in’s CSRF token)', JSON.stringify(post));
  const pc = await tool('unifi_power_cycle_port').gate({ device: 'Garage Switch', port: 5 }, lab);
  await tool('unifi_power_cycle_port').run(pc.args, lab);
  post = lastLegPost();
  ok(post.body.cmd === 'power-cycle' && post.body.mac === 'aa:bb:cc:00:00:03' && post.body.port_idx === 5, 'PoE power cycle on that port', JSON.stringify(post.body));
  await throws(() => tool('unifi_power_cycle_port').gate({ device: 'Garage Switch', port: 8 }, lab), /doesn’t supply PoE/, 'a port without PoE can’t be power-cycled');
  const gu = await tool('unifi_guest_access').gate({ client: 'visitor-laptop', allow: true }, lab);
  ok(gu.payload.minutes === 1440 && gu.args.minutes === 1440, 'guest access: this server needs a time limit, so the card shows a day (editable)', JSON.stringify(gu.payload));
  await tool('unifi_guest_access').run(gu.args, lab);
  post = lastLegPost();
  ok(post.path === '/api/s/default/cmd/stamgr' && post.body.cmd === 'authorize-guest' && post.body.mac === 'de:ad:be:ef:00:02' && post.body.minutes === 1440, 'once approved, that guest is let on for that long', JSON.stringify(post.body));
  await tool('unifi_guest_access').run({ ...gu.args, allow: false, client: 'de:ad:be:ef:00:99', client_name: 'old-phone' }, lab);
  post = lastLegPost();
  ok(post.body.cmd === 'unauthorize-guest' && post.body.mac === 'de:ad:be:ef:00:99', 'an approved change goes to the client on the card, even after it has disconnected', JSON.stringify(post.body));
  legacy.rotate = true;
  await tool('unifi_clients').run({}, lab);
  const rs2 = await tool('unifi_restart_device').gate({ device: 'Office AP' }, lab);
  const again = await tool('unifi_restart_device').run(rs2.args, lab);
  post = lastLegPost();
  ok(!again.isError && post.csrf === 'csrf2', 'a CSRF token the server changes is followed', `${post.csrf} | ${again.content}`);
  const nolimit = await tool('unifi_guest_access').run({ ...gu.args, minutes: 'no limit' }, lab);
  ok(nolimit.isError && /needs a time limit/.test(nolimit.content), 'the limit edited away on the card: said, not guessed', nolimit.content);
  const vg = await tool('unifi_create_vouchers').gate({ name: 'Party', count: 2, minutes: 240 }, lab);
  ok(vg.payload.guests === 1, 'vouchers: one device each unless asked otherwise, shown on the card', JSON.stringify(vg.payload));
  const made = await tool('unifi_create_vouchers').run(vg.args, lab);
  post = lastLegPost();
  ok(post.body.cmd === 'create-voucher' && post.body.n === 2 && post.body.expire === 240 && post.body.quota === 1 && post.body.note === 'Party' && /99990-00000/.test(made.content) && /99991-00001/.test(made.content), 'once approved, the vouchers are made and their codes come back', `${JSON.stringify(post.body)} | ${made.content}`);
  const viewer = new UnifiLoginAccount({ ...login, username: 'viewer' }, true);
  await throws(async () => viewer.restartDevice(await viewer.site(), 'aa:bb:cc:00:00:02'), /isn’t allowed to do that/, 'a view-only admin: a change is refused in plain words');
  connectors.remove?.('unifi-lab');
}
{
  const os = await new UnifiLoginAccount({ id: 'unifi-os', type: 'unifi', baseUrl: OSL, username: 'clara', password: 'env:UNIFI_TEST_PW', profileId: 'lab' }, true).ready();
  const atOs = seen.filter((s) => s.mode === 'oslegacy');
  ok(os.ok && atOs.some((s) => s.path === '/api/auth/login') && atOs.some((s) => s.path === '/proxy/network/api/self/sites' && /TOKEN=s\d/.test(s.cookie)), 'a UniFi OS console signed in to with a username: found on its own sign-in path (its 401 at /api/login isn’t taken for a wrong password)', os.detail);
}

// ─── saved connections ──────────────────────────────────────────────────────
{
  await throws(() => ws.createAccount({ type: 'unifi', profileId: 'personal', baseUrl: LOCAL }), /Enter the UniFi API key/, 'a UniFi connection needs its API key');
  const made = await ws.createAccount({ type: 'unifi', profileId: 'personal', label: 'Test console', baseUrl: `127.0.0.1:${PORT}`, secret: 'key-local' });
  ok(made.test?.ok && made.account.baseUrl === LOCAL && made.account.secret?.set, 'connecting a console saves its address (as https) and its key', JSON.stringify(made.test));
  ok(made.account.id === 'unifi-127-0-0-1', 'a console at an IP address gets an id with the whole address', made.account.id);
  server.setSecureContext({ key: A.key, cert: A.cert });
  const before = seen.length;
  const checked = await connectors.check(made.account.id);
  ok(checked.state === 'error' && /certificate has changed/.test(checked.detail ?? '') && seen.length === before, 'after the console’s certificate changes, the saved connection stops (key not sent)', checked.detail);
  const saved = await ws.updateAccount(made.account.id, {});
  ok(saved.test?.ok && /new certificate/.test(saved.test.message) && pin() === A.fingerprint, 'pressing Save with nothing changed checks it again and trusts the new certificate', saved.test?.message);
  const sent = seen.length;
  const moved = await ws.testAccount({ id: made.account.id, type: 'unifi', profileId: 'personal', baseUrl: 'https://127.0.0.1:9' });
  ok(!moved.ok && /Enter the API key again for the new address/.test(moved.message), 'testing a new address: the saved key isn’t sent there', moved.message);
  await throws(() => ws.updateAccount(made.account.id, { baseUrl: null }), /API key again for the new address/, 'saving a new address (here unifi.ui.com) needs the key typed again');
  ok(seen.length === sent, '…and nothing was sent anywhere');
  await ws.deleteAccount(made.account.id, { quiet: true });
  ok(pin() === null, 'removing the connection forgets the console’s certificate');
}
{
  const { config } = await imp('core/config.js');
  await throws(() => ws.createAccount({ type: 'unifi', profileId: 'personal', baseUrl: LEG, username: 'clara' }), /Enter the password/, 'a self-hosted server needs its password');
  await throws(() => ws.createAccount({ type: 'unifi', profileId: 'personal', username: 'clara', secret: 'pw-ok' }), /server’s address on your network/, 'and its address');
  const made = await ws.createAccount({ type: 'unifi', profileId: 'personal', baseUrl: `127.0.0.1:${legacyServer.address().port}`, username: 'clara', secret: 'pw-ok' });
  const saved = config.profiles.flatMap((p) => p.accounts ?? []).find((a) => a.id === made.account.id);
  ok(made.test?.ok && made.account.username === 'clara' && made.account.secret?.set && saved.password && !saved.token && !JSON.stringify(saved).includes('pw-ok'), 'saved with its username, and the password kept as a reference (not in the settings file)', JSON.stringify(made.test));
  await throws(() => ws.updateAccount(made.account.id, { username: '' }), /add a new UniFi connection/, 'switching a connection between a password and an API key is refused, not half done');
  const again = await ws.updateAccount(made.account.id, { label: 'Lab' });
  ok(again.test?.ok && /signed in as clara/.test(again.test.message), 'saving checks it again with the stored password', again.test?.message);
  await ws.deleteAccount(made.account.id, { quiet: true });
}

for (const s of [server, selfServer, emptyServer, legacyServer, osLegacyServer]) s.close();
console.log(fails ? `${fails} FAILED` : 'all passed');
process.exit(fails ? 1 : 0);
