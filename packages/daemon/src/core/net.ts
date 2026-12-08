import dns from 'node:dns';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';

export const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36 DotAgent';

const PRIVATE = new net.BlockList();
for (const [a, bits] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16], ['172.16.0.0', 12],
  ['192.0.0.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['224.0.0.0', 4], ['240.0.0.0', 4],
] as const) PRIVATE.addSubnet(a, bits, 'ipv4');
for (const [a, bits] of [
  ['::', 128], ['::1', 128], ['fc00::', 7], ['fe80::', 10], ['ff00::', 8],
  // NAT64 and 6to4 can carry a private IPv4 address inside.
  ['64:ff9b::', 96], ['64:ff9b:1::', 48], ['2002::', 16],
] as const) PRIVATE.addSubnet(a, bits, 'ipv6');

/** "::ffff:192.168.1.1" and its hex form "::ffff:c0a8:101" are IPv4 addresses in disguise. */
function mappedV4(ip: string): string | null {
  const l = ip.toLowerCase().replace(/^\[|\]$/g, '');
  const dotted = l.match(/^(?:0{1,4}:){0,4}:?(?:0{1,4}:)?ffff:(\d{1,3}(?:\.\d{1,3}){3})$/) ?? l.match(/^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/);
  if (dotted) return dotted[1]!;
  const hex = l.match(/^(?:0{1,4}:){0,4}:?(?:0{1,4}:)?ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/) ?? l.match(/^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);
  if (hex) {
    const a = parseInt(hex[1]!, 16);
    const b = parseInt(hex[2]!, 16);
    return `${a >> 8}.${a & 255}.${b >> 8}.${b & 255}`;
  }
  return null;
}

/** This computer, the home network, link-local, cloud metadata and other non-public addresses. */
export function isPrivate(ip: string): boolean {
  const addr = ip.replace(/^\[|\]$/g, '');
  const v4 = net.isIPv4(addr) ? addr : mappedV4(addr);
  if (v4) return PRIVATE.check(v4, 'ipv4');
  if (net.isIPv6(addr)) return PRIVATE.check(addr, 'ipv6');
  return true; // not an IP at all: refuse
}

/** Only public http(s) addresses: never this computer, the home network, or Clara's own Control Center. */
export async function assertPublic(url: string) {
  const u = new URL(url);
  if (!/^https?:$/.test(u.protocol)) throw new Error('Only http(s) URLs.');
  const addrs = await dns.promises.lookup(u.hostname.replace(/^\[|\]$/g, ''), { all: true });
  if (!addrs.length || addrs.some((x) => isPrivate(x.address))) throw new Error('Refusing to fetch a local/private network address.');
}

/**
 * Is this host on this computer or the local network (a router, a printer, a dev server)? Names that only resolve
 * locally (.local, .lan, a bare name) count too. A name that doesn't resolve isn't local: opening it just fails.
 */
export async function isLocalHost(hostname: string): Promise<boolean> {
  const h = hostname.replace(/^\[|\]$/g, '').replace(/\.$/, '').toLowerCase();
  if (net.isIP(h)) return isPrivate(h);
  if (!h.includes('.') || /\.(local|lan|home|internal|intranet|corp|localhost|home\.arpa)$/.test(h)) return true;
  try {
    const addrs = await dns.promises.lookup(h, { all: true });
    return addrs.some((x) => isPrivate(x.address));
  } catch {
    return false;
  }
}

const PRIVATE_ERR = 'Refusing to fetch a local/private network address.';

/** DNS lookup that refuses private answers, used at connect time so a name can't switch to a private address later. */
const publicLookup = ((hostname: string, options: dns.LookupOptions, callback: (...args: unknown[]) => void) => {
  dns.lookup(hostname, { ...options }, (err: NodeJS.ErrnoException | null, address: string | dns.LookupAddress[], family?: number) => {
    if (err) return callback(err, address, family);
    const list = Array.isArray(address) ? address.map((a) => a.address) : [address];
    if (!list.length || list.some(isPrivate)) return callback(Object.assign(new Error(PRIVATE_ERR), { code: 'EPRIVATE' }), address, family);
    callback(null, address, family);
  });
}) as unknown as net.LookupFunction;

export interface PublicResponse {
  url: string;
  status: number;
  contentType: string;
  body: string;
  /** True when the body was cut at the size limit. */
  truncated: boolean;
}

/**
 * GET a public page safely: every redirect hop and every connection is checked against private addresses
 * (including DNS answers that change between the check and the connection), and the body is capped.
 */
export async function publicFetch(
  url: string,
  opts: { headers?: Record<string, string>; signal?: AbortSignal; timeoutMs?: number; maxBytes?: number; maxRedirects?: number } = {},
): Promise<PublicResponse> {
  const maxBytes = opts.maxBytes ?? 3_000_000;
  const signal = opts.signal ? AbortSignal.any([opts.signal, AbortSignal.timeout(opts.timeoutMs ?? 30_000)]) : AbortSignal.timeout(opts.timeoutMs ?? 30_000);
  let current = new URL(url);
  for (let hop = 0; hop <= (opts.maxRedirects ?? 5); hop++) {
    if (!/^https?:$/.test(current.protocol)) throw new Error('Only http(s) URLs.');
    const host = current.hostname.replace(/^\[|\]$/g, '');
    if (net.isIP(host) && isPrivate(host)) throw new Error(PRIVATE_ERR);
    const res = await new Promise<http.IncomingMessage>((resolve, reject) => {
      const mod = current.protocol === 'https:' ? https : http;
      const req = mod.request(current, { method: 'GET', headers: { 'user-agent': UA, ...opts.headers }, lookup: publicLookup, signal }, resolve);
      req.on('error', reject);
      req.end();
    });
    const status = res.statusCode ?? 0;
    const location = res.headers.location;
    if (status >= 300 && status < 400 && location) {
      res.resume();
      current = new URL(location, current);
      continue;
    }
    const chunks: Buffer[] = [];
    let size = 0;
    let truncated = false;
    await new Promise<void>((resolve, reject) => {
      res.on('data', (c: Buffer) => {
        if (truncated) return;
        size += c.length;
        if (size > maxBytes) {
          chunks.push(c.subarray(0, c.length - (size - maxBytes)));
          truncated = true;
          res.destroy();
          resolve();
          return;
        }
        chunks.push(c);
      });
      res.on('end', () => resolve());
      res.on('error', (e) => (truncated ? resolve() : reject(e)));
    });
    const contentType = String(res.headers['content-type'] ?? '');
    const charset = contentType.match(/charset=["']?([\w-]+)/i)?.[1] ?? 'utf-8';
    let body: string;
    try {
      body = new TextDecoder(charset).decode(Buffer.concat(chunks));
    } catch {
      body = Buffer.concat(chunks).toString('utf8');
    }
    return { url: current.href, status, contentType, body, truncated };
  }
  throw new Error('Too many redirects.');
}

/** A character reference, or U+FFFD when it is out of range ("&#99999999;" would throw). */
const codePoint = (n: number) => (Number.isInteger(n) && n > 0 && n <= 0x10ffff && (n < 0xd800 || n > 0xdfff) ? String.fromCodePoint(n) : '�');

/** Visible text of an HTML page, one block per line (scripts, styles and markup removed). */
export function pageText(html: string): string {
  return html
    .replace(/<(script|style|noscript|svg|template|iframe)\b[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<(br|hr)\b[^>]*>/gi, '\n')
    .replace(/<\/?(p|div|section|article|header|footer|main|aside|nav|li|ul|ol|tr|table|h[1-6]|dt|dd|blockquote|pre|figure|figcaption|form|label|button|option)\b[^>]*>/gi, '\n')
    .replace(/<\/?(td|th)\b[^>]*>/gi, ' \t ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;|&#160;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;|&#x27;/gi, "'")
    .replace(/&#(\d+);/g, (_m, d: string) => codePoint(Number(d)))
    .replace(/&#x([0-9a-f]+);/gi, (_m, h: string) => codePoint(parseInt(h, 16)))
    .split('\n')
    .map((l) => l.replace(/[ \t\u00a0]+/g, ' ').trim())
    .filter(Boolean)
    .join('\n');
}
