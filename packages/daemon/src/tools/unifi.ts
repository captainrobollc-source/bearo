/**
 * UniFi Network tools: reading (sites, devices, clients, vouchers) runs on its own; anything that changes the network
 * (restarting a device, power-cycling a port, guest access, new vouchers) is approved first, on a card that names the
 * exact connection, site, device or client and what will happen. Firewall, Wi-Fi and network settings are left alone.
 */
import { findAccountByName, profileName, type AccountConfig } from '../core/config.js';
import { fmtDateTime, truncate } from '../core/util.js';
import { register, S, ok, fail, type Args, type Gate, type ToolContext, type ToolDef } from '../agent/tools.js';
import { connectors } from '../connectors/registry.js';
import type { UnifiAccount, UnifiClient, UnifiDevice, UnifiSite } from '../connectors/unifi.js';

const available = (profiles: string[]) => connectors.unifiFor(profiles).length > 0;
const accountArg = S.str('UniFi connection id or name (optional when there is one)');
const siteArg = S.str('Site name or id (optional when the connection has one site; "Console / Site" with several consoles)');

/** The UniFi connections this task may use: the one named, or all of them. */
function accounts(ctx: ToolContext, name?: string): UnifiAccount[] {
  const list = connectors.unifiFor(ctx.profiles);
  if (!list.length) throw new Error(`No UniFi connection for ${ctx.profiles.map(profileName).join(', ')}. Add one in Connections.`);
  if (!name) return list;
  const a = findAccountByName(list, name);
  if (!a) throw new Error(`No UniFi connection "${name}" here. Available: ${list.map((x) => x.cfg.id).join(', ')}`);
  return [a];
}

/** One connection, for something done on one site. */
function account(ctx: ToolContext, name?: string): UnifiAccount {
  const list = accounts(ctx, name);
  if (list.length === 1) return list[0]!;
  const own = list.filter((x) => x.cfg.profileId === ctx.profile);
  if (own.length === 1) return own[0]!;
  throw new Error(`There are ${list.length} UniFi connections; say which (account): ${list.map((x) => x.cfg.id).join(', ')}.`);
}

const connName = (a: { cfg: AccountConfig }) => a.cfg.label ?? (a.cfg.baseUrl ? a.cfg.baseUrl.replace(/^https?:\/\//, '') : 'UniFi (cloud)');

// ─── finding a device or client from what the model says ─────────────────────

const macKey = (s: string) => s.toLowerCase().replace(/[^0-9a-f]/g, '');
const isMac = (s: string) => macKey(s).length === 12 && /^[0-9a-f]{2}([:.-]?[0-9a-f]{2}){5}$/i.test(s.trim());

function findOne<T extends { id: string; name?: string | null; macAddress?: string | null; ipAddress?: string | null }>(items: T[], query: unknown, what: string, label: (x: T) => string): T {
  const q = String(query ?? '').trim();
  if (!q) throw new Error(`Say which ${what}: its name, id, MAC or IP address.`);
  const lower = q.toLowerCase();
  const byId = items.find((x) => x.id === q);
  if (byId) return byId;
  const several = (list: T[], by: string) => new Error(`More than one ${what} has ${by} ${q}: ${list.slice(0, 10).map(label).join('; ')}. Use the id.`);
  if (isMac(q)) {
    const m = items.filter((x) => x.macAddress && macKey(x.macAddress) === macKey(q));
    if (m.length === 1) return m[0]!;
    if (m.length > 1) throw several(m, 'the MAC address');
  }
  const ip = items.filter((x) => x.ipAddress && x.ipAddress === q);
  if (ip.length === 1) return ip[0]!;
  if (ip.length > 1) throw several(ip, 'the IP address');
  const same = items.filter((x) => (x.name ?? '').trim().toLowerCase() === lower);
  if (same.length === 1) return same[0]!;
  const near = (same.length ? same : items).filter((x) => (x.name ?? '').toLowerCase().includes(lower));
  if (near.length === 1) return near[0]!;
  if (near.length > 1) throw new Error(`More than one ${what} matches “${q}”: ${near.slice(0, 10).map(label).join('; ')}. Use the id, MAC or IP address.`);
  throw new Error(`No ${what} matches “${q}”.`);
}

const deviceLabel = (d: UnifiDevice) => `${d.name || '(no name)'} (${[d.model, d.ipAddress, d.macAddress].filter(Boolean).join(', ')})`;
const clientLabel = (c: UnifiClient) => `${c.name || '(no name)'} (${[c.type?.toLowerCase(), c.ipAddress, c.macAddress].filter(Boolean).join(', ')})`;

const featuresOf = (d: UnifiDevice): string[] => {
  const f = d.features;
  return Array.isArray(f) ? f.map(String) : f && typeof f === 'object' ? Object.keys(f) : [];
};

/** A gateway or console: restarting it takes the internet (and the console) down for everyone for a few minutes. */
function isGateway(d: UnifiDevice): boolean {
  if (featuresOf(d).some((x) => /gateway|routing|wan/i.test(x))) return true;
  const text = `${d.model ?? ''} ${d.name ?? ''}`;
  // Model codes run on with no space (UDR7, UDMPRO, UCGMAX, UXMAX), so only where one starts is matched.
  return (
    /(^|[^a-z0-9])(UDM|UDR|UDW|UCG|UXG|USG|UGW|EFG|UXMAX|UX(?![a-z]))/i.test(text) ||
    /\b(Dream ?(Machine|Router|Wall)|Cloud Gateway|Gateway|UniFi Express)\b/i.test(text)
  );
}

/** May a rule or Auto-approve restart it without a card? Only an access point or switch that is surely not the gateway. */
const restartPreApprovable = (d: UnifiDevice) => !isGateway(d) && featuresOf(d).some((x) => /^(accessPoint|switching)$/i.test(x));

// ─── formatting ─────────────────────────────────────────────────────────────

const pct = (v: unknown) => (typeof v === 'number' ? `${Math.round(v)}%` : null);
function uptime(sec: unknown): string | null {
  if (typeof sec !== 'number' || !Number.isFinite(sec)) return null;
  const d = Math.floor(sec / 86400);
  const h = Math.floor((sec % 86400) / 3600);
  const m = Math.floor((sec % 3600) / 60);
  return d ? `${d}d ${h}h` : h ? `${h}h ${m}m` : `${m}m`;
}
const rate = (bps: unknown) => (typeof bps === 'number' ? (bps >= 1e6 ? `${(bps / 1e6).toFixed(1)} Mbps` : `${Math.round(bps / 1e3)} kbps`) : null);
const since = (iso: string | null | undefined) => {
  if (!iso) return null;
  const t = Date.parse(iso);
  return Number.isFinite(t) ? fmtDateTime(new Date(t)) : null;
};
const count = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;

// ─── reading ────────────────────────────────────────────────────────────────

const overview: ToolDef = {
  name: 'unifi_overview',
  group: 'unifi',
  tier: 1,
  inChat: true,
  description:
    'Health of the UniFi network: per site, devices online/offline, firmware updates waiting, connected clients (wired, Wi-Fi, VPN) and internet connections (WANs). Covers every UniFi connection and site in scope unless one is named.',
  parameters: S.obj({ account: accountArg, site: siteArg }),
  title: (a) => `Checked the UniFi network${a.site ? ` (${truncate(a.site, 30)})` : ''}`,
  available,
  async run(a, ctx) {
    const lines: string[] = [];
    let offline = 0;
    let siteCount = 0;
    for (const acct of accounts(ctx, a.account)) {
      let sites: UnifiSite[];
      let more = 0;
      try {
        const all = a.site ? [await acct.site(a.site)] : await acct.sites();
        sites = all.slice(0, 12);
        more = all.length - sites.length;
      } catch (e) {
        lines.push(`## ${connName(acct)}: ${e instanceof Error ? e.message : e}`);
        continue;
      }
      for (const s of sites) {
        siteCount++;
        lines.push(`## ${connName(acct)} — ${acct.siteLabel(s)}`);
        try {
          const [devices, clients, wans] = await Promise.all([acct.devices(s), acct.clients(s, 2000), acct.wans(s).catch(() => [])]);
          const down = devices.filter((d) => d.state !== 'ONLINE');
          offline += down.filter((d) => d.state === 'OFFLINE').length;
          const states = new Map<string, number>();
          for (const d of devices) states.set(d.state, (states.get(d.state) ?? 0) + 1);
          lines.push(`Devices: ${devices.length} (${[...states].map(([k, n]) => `${n} ${k.toLowerCase()}`).join(', ') || 'none'})`);
          if (down.length) lines.push(`Not online: ${down.slice(0, 20).map((d) => `${deviceLabel(d)} — ${d.state.toLowerCase()}`).join('; ')}`);
          const updates = devices.filter((d) => d.firmwareUpdatable);
          if (updates.length) lines.push(`Firmware update available: ${updates.slice(0, 20).map((d) => `${d.name || d.model} (now ${d.firmwareVersion})`).join(', ')}`);
          const byType = new Map<string, number>();
          for (const c of clients.items) byType.set(c.type, (byType.get(c.type) ?? 0) + 1);
          lines.push(`Clients: ${clients.total} (${[...byType].map(([k, n]) => `${n} ${String(k).toLowerCase()}`).join(', ') || 'none'})`);
          if (wans.length) lines.push(`Internet connections: ${wans.map((w) => w.name).join(', ')}`);
        } catch (e) {
          lines.push(`Error: ${e instanceof Error ? e.message : e}`);
        }
      }
      if (more > 0) lines.push(`(${count(more, 'more site')} on ${connName(acct)} not shown: name one to check it.)`);
    }
    return ok(lines.join('\n'), offline ? `${count(offline, 'device')} offline` : `${count(siteCount, 'site')} checked`);
  },
};

const devices: ToolDef = {
  name: 'unifi_devices',
  group: 'unifi',
  tier: 1,
  inChat: true,
  description:
    'UniFi devices (gateways, switches, access points) on a site: the list with state, model, IP, MAC and firmware; or, with device, one device in detail: CPU, memory, uptime, uplink speed and its ports (link state, speed, PoE).',
  parameters: S.obj({ account: accountArg, site: siteArg, device: S.str('One device: name, id, MAC or IP address (optional)') }),
  title: (a) => (a.device ? `Looked at UniFi device ${truncate(a.device, 40)}` : 'Listed UniFi devices'),
  available,
  async run(a, ctx) {
    const acct = account(ctx, a.account);
    const s = await acct.site(a.site);
    const list = await acct.devices(s);
    if (!a.device) {
      if (!list.length) return ok(`No devices on ${acct.siteLabel(s)}.`, 'No devices');
      const rows = list.map(
        (d) => `- ${d.name || '(no name)'} [${d.id}] — ${d.model}, ${d.state.toLowerCase()}, ${d.ipAddress || 'no IP'}, ${d.macAddress}, firmware ${d.firmwareVersion}${d.firmwareUpdatable ? ' (update available)' : ''}${isGateway(d) ? ', gateway' : ''}`,
      );
      return ok(`${acct.siteLabel(s)}: ${count(list.length, 'device')}\n${rows.join('\n')}`, count(list.length, 'device'), list);
    }
    const found = findOne(list, a.device, 'device', deviceLabel);
    const [detail, stats] = await Promise.all([acct.device(s, found.id), acct.deviceStats(s, found.id).catch(() => null)]);
    const out = [`# ${deviceLabel(found)} [${found.id}]`, `State: ${found.state.toLowerCase()} · firmware ${found.firmwareVersion}${found.firmwareUpdatable ? ' (update available)' : ''}`];
    if (isGateway(found)) out.push('This is the gateway/console: restarting it takes the internet down for everyone for a few minutes.');
    if (stats) {
      const st = stats as Record<string, unknown> & { uplink?: { txRateBps?: number; rxRateBps?: number } };
      const bits = [
        uptime(st.uptimeSec) && `up ${uptime(st.uptimeSec)}`,
        pct(st.cpuUtilizationPct) && `CPU ${pct(st.cpuUtilizationPct)}`,
        pct(st.memoryUtilizationPct) && `memory ${pct(st.memoryUtilizationPct)}`,
        typeof st.loadAverage5Min === 'number' && `load ${st.loadAverage5Min}`,
        st.uplink && `uplink ↑${rate(st.uplink.txRateBps) ?? '?'} ↓${rate(st.uplink.rxRateBps) ?? '?'}`,
      ].filter(Boolean);
      if (bits.length) out.push(`Now: ${bits.join(', ')}`);
    }
    const up = (detail as { uplink?: { deviceId?: string } }).uplink?.deviceId;
    if (up) out.push(`Uplink: ${list.find((d) => d.id === up)?.name ?? up}`);
    type Port = { idx?: number; state?: string; connector?: string; speedMbps?: number; maxSpeedMbps?: number; poe?: { enabled?: boolean; state?: string; standard?: string } | null };
    const ports = ((detail as { interfaces?: { ports?: Port[] } }).interfaces?.ports ?? []).filter((p) => typeof p.idx === 'number');
    if (ports.length) {
      out.push(`Ports (${ports.length}):`);
      for (const p of ports.slice(0, 64)) {
        const poe = p.poe ? ` · PoE ${p.poe.enabled === false ? 'off' : (p.poe.state ?? 'on').toLowerCase()}${p.poe.standard ? ` (${p.poe.standard})` : ''}` : '';
        out.push(`- port ${p.idx}: ${(p.state ?? '?').toLowerCase()}${p.speedMbps ? ` at ${p.speedMbps} Mbps` : ''}${p.connector ? ` · ${p.connector}` : ''}${poe}`);
      }
    }
    const radios = (detail as { interfaces?: { radios?: Array<{ frequencyGHz?: number; channel?: number; channelWidthMHz?: number; wlanStandard?: string }> } }).interfaces?.radios ?? [];
    if (radios.length) out.push(`Radios: ${radios.map((r) => [r.frequencyGHz && `${r.frequencyGHz} GHz`, r.channel && `ch ${r.channel}`, r.channelWidthMHz && `${r.channelWidthMHz} MHz`, r.wlanStandard].filter(Boolean).join(' ')).join('; ')}`);
    return ok(out.join('\n'), found.name || found.model, { device: detail, stats });
  },
};

const clients: ToolDef = {
  name: 'unifi_clients',
  group: 'unifi',
  tier: 1,
  inChat: true,
  description:
    'Who and what is connected to a UniFi site: name, connection type, IP, MAC, the device it is connected through, since when, and guest access. Filter by search (part of a name, an IP or a MAC) and/or type.',
  parameters: S.obj({
    account: accountArg,
    site: siteArg,
    search: S.str('Part of a name, or an IP or MAC address (optional)'),
    type: S.enum(['wired', 'wireless', 'vpn', 'guest'], 'Only this kind (optional; guest = guest-access clients)'),
    limit: S.num('Max rows (default 60)'),
  }),
  title: (a) => (a.search ? `Looked for “${truncate(a.search, 30)}” on UniFi` : 'Listed UniFi clients'),
  available,
  async run(a, ctx) {
    const acct = account(ctx, a.account);
    const s = await acct.site(a.site);
    const [{ items, total }, devs] = await Promise.all([acct.clients(s, 5000), acct.devices(s).catch(() => [] as UnifiDevice[])]);
    const q = String(a.search ?? '').trim().toLowerCase();
    let hits = items;
    if (q) hits = hits.filter((c) => (c.name ?? '').toLowerCase().includes(q) || c.ipAddress === q || (c.macAddress && isMac(q) && macKey(c.macAddress) === macKey(q)) || (c.macAddress ?? '').toLowerCase().includes(q));
    if (a.type === 'guest') hits = hits.filter((c) => /guest/i.test(c.access?.type ?? ''));
    else if (a.type) hits = hits.filter((c) => String(c.type).toLowerCase() === a.type);
    const limit = Math.max(1, Math.min(300, Number(a.limit) || 60));
    const via = (id?: string) => (id ? (devs.find((d) => d.id === id)?.name ?? null) : null);
    const rows = hits.slice(0, limit).map((c) => {
      const guest = c.access && /guest/i.test(c.access.type ?? '') ? `, guest${c.access.authorized === false ? ' (not authorized)' : c.access.authorized ? ' (authorized)' : ''}` : '';
      return `- ${c.name || '(no name)'} [${c.id}] — ${String(c.type).toLowerCase()}, ${c.ipAddress ?? 'no IP'}${c.macAddress ? `, ${c.macAddress}` : ''}${via(c.uplinkDeviceId) ? `, via ${via(c.uplinkDeviceId)}` : ''}${since(c.connectedAt) ? `, connected ${since(c.connectedAt)}` : ''}${guest}`;
    });
    const head = `${acct.siteLabel(s)}: ${count(total, 'client')} connected${q || a.type ? `, ${hits.length} match` : ''}${hits.length > limit ? ` (first ${limit} shown)` : ''}`;
    return ok([head, ...rows].join('\n'), q || a.type ? `${hits.length} match${hits.length === 1 ? '' : 'es'}` : count(total, 'client'));
  },
};

const vouchers: ToolDef = {
  name: 'unifi_vouchers',
  group: 'unifi',
  tier: 1,
  inChat: true,
  description: 'Hotspot (guest Wi-Fi) vouchers on a UniFi site: code, name, time limit, how many guests used each, and whether it has expired.',
  parameters: S.obj({ account: accountArg, site: siteArg, active_only: S.bool('Only vouchers that have not expired') }),
  title: () => 'Listed UniFi guest vouchers',
  available,
  async run(a, ctx) {
    const acct = account(ctx, a.account);
    const s = await acct.site(a.site);
    let list = await acct.vouchers(s);
    if (a.active_only) list = list.filter((v) => !v.expired);
    if (!list.length) return ok(`No${a.active_only ? ' active' : ''} vouchers on ${acct.siteLabel(s)}.`, 'No vouchers');
    const rows = list.slice(0, 200).map((v) => {
      const used = typeof v.authorizedGuestCount === 'number' ? `${v.authorizedGuestCount}${typeof v.authorizedGuestLimit === 'number' ? `/${v.authorizedGuestLimit}` : ''} guests` : null;
      return `- ${v.code ?? '?'} — ${[v.name, typeof v.timeLimitMinutes === 'number' && `${v.timeLimitMinutes} min`, used, v.expired ? 'expired' : since(v.expiresAt as string) && `expires ${since(v.expiresAt as string)}`].filter(Boolean).join(', ')}`;
    });
    return ok(`${acct.siteLabel(s)}: ${count(list.length, 'voucher')}\n${rows.join('\n')}`, count(list.length, 'voucher'));
  },
};

// ─── changes (approved first) ───────────────────────────────────────────────

/** The connection and site a change is pinned to, so what's approved is exactly what runs. */
async function target(a: Args, ctx: ToolContext) {
  const acct = account(ctx, a.account);
  const s = await acct.site(a.site);
  return { acct, s, pinned: { account: acct.cfg.id, site: s.id, site_base: s.base } };
}

/** When an approved change runs: the very connection and site on the card (the same id on the same console, never a near match). */
async function approvedTarget(a: Args, ctx: ToolContext) {
  const acct = account(ctx, a.account);
  const s = await acct.siteById(String(a.site ?? ''), typeof a.site_base === 'string' ? a.site_base : undefined);
  return { acct, s };
}

/** The device or client id the card was approved for (run uses it as is: it may have gone offline since). */
const pinnedId = (v: unknown, what: string) => {
  const id = typeof v === 'string' ? v.trim() : '';
  if (!id) throw new Error(`No ${what} was approved for this; nothing was changed.`);
  return id;
};

function card(title: string, summary: string, reason: string, payload: Record<string, unknown>, acct: UnifiAccount, args: Args, whitelistable: boolean, editable: string[] = []): Gate {
  return { kind: 'generic', title, summary, reason, payload, editable, whitelistable, profileId: acct.cfg.profileId, args };
}

const restartDevice: ToolDef = {
  name: 'unifi_restart_device',
  group: 'unifi',
  tier: 3,
  inChat: true,
  description: 'Restart one UniFi device (an access point, switch or gateway). Asks the user first. Restarting the gateway/console takes the whole network offline for a few minutes.',
  parameters: S.obj({ account: accountArg, site: siteArg, device: S.str('The device: name, id, MAC or IP address') }, ['device']),
  title: (a) => `Restart UniFi device ${truncate(a.device_name ?? a.device ?? '', 40)}`,
  available,
  async gate(a, ctx) {
    const { acct, s, pinned } = await target(a, ctx);
    const d = findOne(await acct.devices(s), String(a.device ?? ''), 'device', deviceLabel);
    const gw = isGateway(d);
    return card(
      `Restart ${d.name || d.model}`,
      gw
        ? `This is the gateway/console: everything on ${acct.siteLabel(s)} loses the internet (and Clara loses this connection) for a few minutes while it restarts.`
        : `${d.name || d.model} goes offline for a minute or two; anything connected through it drops and reconnects.`,
      'Restarting network equipment interrupts everyone using it.',
      { connection: connName(acct), site: acct.siteLabel(s), device: deviceLabel(d), action: 'Restart', ...(gw ? { warning: 'Gateway: the whole network goes down while it restarts' } : {}) },
      acct,
      { ...pinned, device: d.id, device_name: d.name || d.model },
      restartPreApprovable(d),
    );
  },
  async run(a, ctx) {
    const { acct, s } = await approvedTarget(a, ctx);
    const id = pinnedId(a.device, 'device');
    const name = String(a.device_name || id);
    await acct.restartDevice(s, id);
    return ok(`Restart sent to ${name} on ${acct.siteLabel(s)}. It will be back in a few minutes.`, `Restarting ${name}`);
  },
};

type PortInfo = { idx?: number; state?: string; poe?: { enabled?: boolean; state?: string } | null };

const powerCyclePort: ToolDef = {
  name: 'unifi_power_cycle_port',
  group: 'unifi',
  tier: 3,
  inChat: true,
  description: 'Turn PoE power off and on again on one switch port, to restart what it powers (a camera, access point, phone). Asks the user first.',
  parameters: S.obj(
    { account: accountArg, site: siteArg, device: S.str('The switch: name, id, MAC or IP address'), port: S.num('Port number (as printed on the switch)') },
    ['device', 'port'],
  ),
  title: (a) => `Power-cycle port ${a.port} on ${truncate(a.device_name ?? a.device ?? '', 40)}`,
  available,
  async gate(a, ctx) {
    const { acct, s, pinned } = await target(a, ctx);
    const d = findOne(await acct.devices(s), String(a.device ?? ''), 'device', deviceLabel);
    const port = Number(a.port);
    if (!Number.isInteger(port) || port < 1) throw new Error('port must be the port’s number (1 or more).');
    const detail = await acct.device(s, d.id);
    const ports = (detail as { interfaces?: { ports?: PortInfo[] } }).interfaces?.ports ?? [];
    const p = ports.find((x) => x.idx === port);
    if (ports.length && !p) throw new Error(`${d.name || d.model} has no port ${port} (ports ${ports.map((x) => x.idx).filter((x) => x !== undefined).join(', ')}).`);
    if (p && (!p.poe || p.poe.enabled === false)) throw new Error(`Port ${port} on ${d.name || d.model} doesn’t supply PoE power, so there is nothing to power-cycle.`);
    return card(
      `Power-cycle port ${port} on ${d.name || d.model}`,
      `Whatever port ${port} powers loses power for a few seconds and restarts.`,
      'Cutting power restarts the device on that port.',
      { connection: connName(acct), site: acct.siteLabel(s), switch: deviceLabel(d), port, action: 'PoE power cycle' },
      acct,
      { ...pinned, device: d.id, device_name: d.name || d.model, port },
      true,
    );
  },
  async run(a, ctx) {
    const { acct, s } = await approvedTarget(a, ctx);
    const id = pinnedId(a.device, 'switch');
    const port = Number(a.port);
    if (!Number.isInteger(port) || port < 1) return fail('port must be the port’s number (1 or more).');
    const name = String(a.device_name || id);
    await acct.powerCyclePort(s, id, port);
    return ok(`Port ${port} on ${name} was power-cycled.`, `Port ${port} power-cycled`);
  },
};

const guestAccess: ToolDef = {
  name: 'unifi_guest_access',
  group: 'unifi',
  tier: 3,
  inChat: true,
  description:
    'Let a client onto the guest network (authorize guest access, optionally for a number of minutes and/or megabytes) or take that access away. Asks the user first.',
  parameters: S.obj(
    {
      account: accountArg,
      site: siteArg,
      client: S.str('The client: name, id, MAC or IP address'),
      allow: S.bool('true = authorize guest access, false = remove it'),
      minutes: S.num('Time limit in minutes (optional, when allowing)'),
      data_mb: S.num('Data limit in megabytes (optional, when allowing)'),
    },
    ['client', 'allow'],
  ),
  title: (a) => `${a.allow === false ? 'Remove' : 'Allow'} guest access for ${truncate(a.client_name ?? a.client ?? '', 40)}`,
  available,
  async gate(a, ctx) {
    const { acct, s, pinned } = await target(a, ctx);
    // Exactly true or false: a rule about removing access must never match a value the card reads differently.
    if (typeof a.allow !== 'boolean') throw new Error('allow must be true (let the client onto the guest network) or false (take guest access away).');
    const allow = a.allow;
    const c = findOne((await acct.clients(s, 5000)).items, a.client, 'client', clientLabel);
    const limits = allow ? limitsOf(a) : {};
    // A server signed in to with a password has no "no limit": a day unless the user says otherwise on the card.
    if (allow && acct.guestTimeLimitRequired && !limits.timeLimitMinutes) limits.timeLimitMinutes = 1440;
    return card(
      `${allow ? 'Allow' : 'Remove'} guest access: ${c.name || c.ipAddress || c.id}`,
      allow
        ? `${clientLabel(c)} gets onto the guest network${limits.timeLimitMinutes ? ` for ${limits.timeLimitMinutes} minutes` : ''}${limits.dataUsageLimitMBytes ? `, up to ${limits.dataUsageLimitMBytes} MB` : ''}.`
        : `${clientLabel(c)} is taken off the guest network.`,
      allow ? 'Letting a device onto your network.' : 'Disconnecting someone from your network.',
      {
        connection: connName(acct),
        site: acct.siteLabel(s),
        client: clientLabel(c),
        action: allow ? 'Authorize guest access' : 'Remove guest access',
        ...(allow ? { minutes: limits.timeLimitMinutes ?? 'no limit', data_mb: limits.dataUsageLimitMBytes ?? 'no limit' } : {}),
      },
      acct,
      { ...pinned, client: c.id, client_name: c.name || c.ipAddress || c.id, allow, ...(allow ? { minutes: limits.timeLimitMinutes, data_mb: limits.dataUsageLimitMBytes } : {}) },
      true,
      allow ? ['minutes', 'data_mb'] : [],
    );
  },
  async run(a, ctx) {
    const { acct, s } = await approvedTarget(a, ctx);
    const id = pinnedId(a.client, 'client');
    const allow = a.allow === true;
    const limits = allow ? limitsOf(a) : {};
    if (allow && acct.guestTimeLimitRequired && !limits.timeLimitMinutes) return fail('This UniFi server needs a time limit for guest access (minutes). Ask again with one.');
    await acct.guestAccess(s, id, allow, limits);
    const name = String(a.client_name || id);
    return ok(`${allow ? 'Guest access authorized' : 'Guest access removed'} for ${name} on ${acct.siteLabel(s)}.`, allow ? 'Guest access allowed' : 'Guest access removed');
  },
};

/** Time and data limits from the arguments (or what the user typed on the card): whole positive numbers, or none. */
function limitsOf(a: Args): { timeLimitMinutes?: number; dataUsageLimitMBytes?: number } {
  const n = (v: unknown, field: string, max: number) => {
    // Nothing, 0 (a number cleared on the card) or "no limit": no limit.
    if (v === undefined || v === null || v === '' || v === 0 || /^\s*(0|no limit)\s*$/i.test(String(v))) return undefined;
    const x = Number(v);
    if (!Number.isInteger(x) || x < 1 || x > max) throw new Error(`${field} must be a whole number from 1 to ${max}.`);
    return x;
  };
  const out: { timeLimitMinutes?: number; dataUsageLimitMBytes?: number } = {};
  const m = n(a.minutes, 'minutes', 1_000_000);
  const d = n(a.data_mb, 'data_mb', 1_048_576);
  if (m) out.timeLimitMinutes = m;
  if (d) out.dataUsageLimitMBytes = d;
  return out;
}

function voucherSpec(a: Args) {
  const name = String(a.name ?? '').trim();
  if (!name || name.length > 80) throw new Error('Give the vouchers a name (up to 80 characters), like “Weekend guests”.');
  const count = Number(a.count ?? 1);
  if (!Number.isInteger(count) || count < 1 || count > 100) throw new Error('count must be a whole number from 1 to 100.');
  const minutes = Number(a.minutes);
  if (!Number.isInteger(minutes) || minutes < 1 || minutes > 1_000_000) throw new Error('minutes (how long each voucher lasts once used) must be a whole number of minutes.');
  const guests = a.guests === undefined || a.guests === null || a.guests === '' || a.guests === 0 || /^\s*(0|UniFi default)\s*$/i.test(String(a.guests)) ? undefined : Number(a.guests);
  if (guests !== undefined && (!Number.isInteger(guests) || guests < 1 || guests > 1000)) throw new Error('guests (devices per voucher) must be a whole number from 1 to 1000.');
  const { dataUsageLimitMBytes } = limitsOf({ data_mb: a.data_mb });
  return { name, count, timeLimitMinutes: minutes, ...(guests ? { authorizedGuestLimit: guests } : {}), ...(dataUsageLimitMBytes ? { dataUsageLimitMBytes } : {}) };
}

const createVouchers: ToolDef = {
  name: 'unifi_create_vouchers',
  group: 'unifi',
  tier: 3,
  inChat: true,
  description: 'Make hotspot (guest Wi-Fi) vouchers on a UniFi site and return their codes. Asks the user first.',
  parameters: S.obj(
    {
      account: accountArg,
      site: siteArg,
      name: S.str('Name or note for the vouchers, e.g. "Weekend guests"'),
      count: S.num('How many vouchers (1-100, default 1)'),
      minutes: S.num('How long each voucher lasts once used, in minutes (e.g. 1440 for a day)'),
      guests: S.num('How many devices may use each voucher (optional; UniFi’s default otherwise)'),
      data_mb: S.num('Data limit per voucher in megabytes (optional)'),
    },
    ['name', 'minutes'],
  ),
  title: (a) => `Make ${a.count ?? 1} UniFi guest voucher${Number(a.count ?? 1) === 1 ? '' : 's'}`,
  available,
  async gate(a, ctx) {
    const { acct, s, pinned } = await target(a, ctx);
    const v = voucherSpec(a);
    const guests = v.authorizedGuestLimit ?? acct.defaultVoucherGuests ?? undefined;
    return card(
      `Make ${count(v.count, 'guest Wi-Fi voucher')}`,
      `${count(v.count, 'voucher')} “${v.name}” on ${acct.siteLabel(s)}, each good for ${v.timeLimitMinutes} minutes once used${guests ? `, ${count(guests, 'device')} each` : ''}${v.dataUsageLimitMBytes ? `, up to ${v.dataUsageLimitMBytes} MB` : ''}.`,
      'Anyone with a code gets onto your guest network.',
      { connection: connName(acct), site: acct.siteLabel(s), name: v.name, count: v.count, minutes: v.timeLimitMinutes, guests: guests ?? 'UniFi default', data_mb: v.dataUsageLimitMBytes ?? 'no limit' },
      acct,
      { ...pinned, name: v.name, count: v.count, minutes: v.timeLimitMinutes, guests: v.authorizedGuestLimit, data_mb: v.dataUsageLimitMBytes },
      true,
      ['name', 'count', 'minutes', 'guests', 'data_mb'],
    );
  },
  applyEdits(args, payload) {
    const next = { ...args };
    for (const k of ['name', 'count', 'minutes', 'guests', 'data_mb']) {
      if (!(k in payload)) continue;
      const v = payload[k];
      next[k] = typeof v === 'string' && /^(no limit|UniFi default)$/i.test(v.trim()) ? undefined : v;
    }
    return next;
  },
  async run(a, ctx) {
    const { acct, s } = await approvedTarget(a, ctx);
    const v = voucherSpec(a);
    const made = await acct.createVouchers(s, v);
    const codes = made.map((x) => String(x.code ?? '')).filter(Boolean);
    if (!codes.length) return ok(`UniFi made ${count(v.count, 'voucher')} “${v.name}” on ${acct.siteLabel(s)}; list them with unifi_vouchers to see the codes.`, `${count(v.count, 'voucher')} made`);
    return ok(`Made ${count(codes.length, 'voucher')} “${v.name}” on ${acct.siteLabel(s)} (${v.timeLimitMinutes} minutes each):\n${codes.map((c) => `- ${c}`).join('\n')}`, `${count(codes.length, 'voucher')} made`);
  },
};

register(overview, devices, clients, vouchers, restartDevice, powerCyclePort, guestAccess, createVouchers);
