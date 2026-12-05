import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type { ConnectorStatus } from '@dot/shared';
import { config, type McpServerConfig } from '../core/config.js';
import { hub } from '../core/hub.js';
import { logger } from '../core/log.js';
import { resolveRef } from '../core/vault.js';
import { errMsg, truncate } from '../core/util.js';
import { register, unregisterPrefix, type ToolDef } from '../agent/tools.js';
import type { JsonSchema, Part } from '../llm/types.js';

const log = logger('mcp');

interface ServerState {
  cfg: McpServerConfig;
  client: Client | null;
  tools: string[];
  state: ConnectorStatus['state'];
  detail: string | null;
}

const servers = new Map<string, ServerState>();
const safe = (s: string) => s.replace(/[^a-zA-Z0-9_-]/g, '_');

async function resolveEnv(env: Record<string, string> | undefined) {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) if (v !== undefined) out[k] = v;
  for (const [k, v] of Object.entries(env ?? {})) {
    // A plain setting (NODE_ENV=production, a folder) is not a secret: registering it would blank that word out of
    // every reply. A secret reference, or a plain value under a secret-looking name, is.
    const plain = !/^(env:|keychain:|op:\/\/)/.test(v) && !/key|token|secret|pass|auth|cred|cookie|session/i.test(k);
    out[k] = plain ? v : ((await resolveRef(v)) ?? '');
  }
  return out;
}

function status(s: ServerState): ConnectorStatus {
  return {
    id: `mcp:${s.cfg.name}`,
    kind: 'mcp',
    profileId: s.cfg.profiles?.length === 1 ? s.cfg.profiles[0]! : null,
    label: s.cfg.name,
    state: s.state,
    detail: s.detail,
    lastSyncAt: null,
    authUrl: null,
    tools: s.tools,
  };
}

async function connect(cfg: McpServerConfig) {
  const st: ServerState = servers.get(cfg.name) ?? { cfg, client: null, tools: [], state: 'syncing', detail: 'Connecting…' };
  servers.set(cfg.name, st);
  hub.send({ type: 'connector', connector: status(st) });
  try {
    const client = new Client({ name: 'dot-clone', version: '0.1.0' });
    if (cfg.url) {
      const headers: Record<string, string> = {};
      for (const [k, v] of Object.entries(cfg.headers ?? {})) headers[k] = (await resolveRef(v)) ?? '';
      await client.connect(new StreamableHTTPClientTransport(new URL(cfg.url), { requestInit: { headers } }));
    } else if (cfg.command) {
      await client.connect(new StdioClientTransport({ command: cfg.command, args: cfg.args ?? [], env: await resolveEnv(cfg.env), stderr: 'ignore' }));
    } else throw new Error('MCP server needs `command` (stdio) or `url` (HTTP)');
    st.client = client;
    const { tools } = await client.listTools();
    unregisterPrefix(`mcp__${safe(cfg.name)}__`);
    const defs: ToolDef[] = tools.map((t) => {
      const name = `mcp__${safe(cfg.name)}__${safe(t.name)}`.slice(0, 64);
      const readOnly = t.annotations?.readOnlyHint === true;
      const tier = cfg.toolTiers?.[t.name] ?? (readOnly ? 1 : (cfg.defaultTier ?? 3));
      const schema = (t.inputSchema ?? { type: 'object', properties: {} }) as JsonSchema;
      return {
        name,
        group: `mcp:${cfg.name}`,
        tier,
        whitelistable: true,
        inChat: true,
        description: truncate(`[MCP ${cfg.name}] ${t.description ?? t.name}`, 1000),
        parameters: { type: 'object', properties: schema.properties ?? {}, required: schema.required ?? [] },
        available: (profiles) => !cfg.profiles?.length || cfg.profiles.some((p) => profiles.includes(p)),
        title: () => `${cfg.name}: ${t.title ?? t.name}`,
        gate:
          tier === 3
            ? (args, ctx) => ({
                kind: 'mcp',
                title: `${cfg.name} → ${t.name}`,
                summary: truncate(t.description ?? '', 160),
                reason: 'External tool that may change things (no read-only hint).',
                payload: { server: cfg.name, tool: t.name, arguments: args },
                editable: [],
                whitelistable: true,
                profileId: ctx.profile,
              })
            : undefined,
        async run(args) {
          if (!st.client) throw new Error(`MCP server ${cfg.name} is disconnected`);
          const r = await st.client.callTool({ name: t.name, arguments: args });
          const parts: Part[] = [];
          for (const c of (r.content ?? []) as Array<{ type: string; text?: string; data?: string; mimeType?: string; resource?: { text?: string; uri?: string } }>) {
            if (c.type === 'text' && c.text) parts.push({ type: 'text', text: c.text });
            else if (c.type === 'image' && c.data) parts.push({ type: 'image', mime: c.mimeType ?? 'image/png', data: c.data });
            else if (c.type === 'resource') parts.push({ type: 'text', text: c.resource?.text ?? c.resource?.uri ?? '[resource]' });
          }
          if (r.structuredContent && !parts.length) parts.push({ type: 'text', text: JSON.stringify(r.structuredContent, null, 1) });
          const textOnly = parts.every((p) => p.type === 'text');
          return {
            content: textOnly ? parts.map((p) => (p as { text: string }).text).join('\n') || 'OK' : parts,
            isError: !!r.isError,
            summary: r.isError ? 'Error' : 'Done',
          };
        },
      } satisfies ToolDef;
    });
    register(...defs);
    st.tools = tools.map((t) => t.name);
    st.state = 'connected';
    st.detail = `${tools.length} tool${tools.length === 1 ? '' : 's'}`;
    log.info(`MCP ${cfg.name}: ${tools.length} tools`);
  } catch (e) {
    st.state = 'error';
    st.detail = truncate(errMsg(e), 200);
    log.warn(`MCP ${cfg.name} failed`, errMsg(e));
  }
  hub.send({ type: 'connector', connector: status(st) });
}

function showDisabled(cfg: McpServerConfig): ConnectorStatus {
  const st: ServerState = { cfg, client: null, tools: [], state: 'disabled', detail: 'Turned off' };
  servers.set(cfg.name, st);
  const out = status(st);
  hub.send({ type: 'connector', connector: out });
  return out;
}

export async function startMcp() {
  for (const s of config.mcp.servers) if (s.enabled === false) showDisabled(s);
  await Promise.all(config.mcp.servers.filter((s) => s.enabled !== false).map((s) => connect(s)));
}

async function disconnect(name: string) {
  const st = servers.get(name);
  if (!st) return;
  servers.delete(name);
  unregisterPrefix(`mcp__${safe(name)}__`);
  await st.client?.close().catch(() => undefined);
}

/** Apply an added or edited server: (re)connect it, or show it as turned off. */
export async function applyMcpServer(cfg: McpServerConfig, previousName?: string): Promise<ConnectorStatus> {
  if (previousName && previousName !== cfg.name) {
    await disconnect(previousName);
    hub.send({ type: 'connector.removed', id: `mcp:${previousName}` });
  }
  await disconnect(cfg.name);
  if (cfg.enabled === false) return showDisabled(cfg);
  await connect(cfg);
  return status(servers.get(cfg.name)!);
}

export async function removeMcpServer(name: string) {
  await disconnect(name);
  hub.send({ type: 'connector.removed', id: `mcp:${name}` });
}

export function mcpStatuses(): ConnectorStatus[] {
  return [...servers.values()].map(status);
}

export async function reconnectMcp(name: string) {
  const st = servers.get(name);
  if (!st) return null;
  if (st.cfg.enabled === false) return status(st);
  await st.client?.close().catch(() => undefined);
  st.client = null;
  await connect(st.cfg);
  return status(st);
}

export async function stopMcp() {
  for (const s of servers.values()) await s.client?.close().catch(() => undefined);
}
