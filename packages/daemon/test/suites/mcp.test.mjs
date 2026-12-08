// One-click MCP catalog: install plans, tiers, key handling, a trimmed server environment, and a real npx install.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
const dist = process.argv[2];
const imp = (p) => import(pathToFileURL(path.join(dist, p)).href);
const { CATALOG, catalogEntries, planInstall } = await imp('mcp/catalog.js');
const { resolveEnv, mcpStatuses } = await imp('mcp/client.js');
const { config } = await imp('core/config.js');
const { keychainGet } = await imp('core/vault.js');
const { getTool, allTools } = await imp('agent/tools.js').then((m) => ({ ...m, allTools: m.allTools ?? m.listTools }));
const wsp = await imp('server/workspace.js');

let fails = 0;
const report = (ok, name, extra = '') => { if (!ok) fails++; console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${extra ? ` — ${extra}` : ''}`); };
const expectThrow = (fn, re, name) => { try { fn(); report(false, name, 'did not throw'); } catch (e) { report(re.test(e.message), name, e.message.slice(0, 120)); } };

// ── what the UI sees ──
{
  const view = catalogEntries([]);
  const json = JSON.stringify(view);
  report(view.length === CATALOG.length && view.length >= 14, 'catalog lists every entry', `${view.length}`);
  report(!/"npx"|@notionhq|readTools|writeTools|alwaysAsk/.test(json), 'UI view carries no commands or tool lists');
  report(view.every((e) => e.installed.length === 0 && Array.isArray(e.fields)), 'nothing shown as installed on a fresh setup');
  report(CATALOG.every((d) => /^[A-Za-z0-9][A-Za-z0-9 _.-]{0,37}$/.test(d.name)), 'every catalog name is a valid server name (room for " 2")', CATALOG.map((d) => d.name).filter((n) => !/^[A-Za-z0-9][A-Za-z0-9 _.-]{0,37}$/.test(n)).join(', '));
  report(view.find((e) => e.id === 'time').transport === 'stdio' && view.find((e) => e.id === 'github').transport === 'http', 'transport shown per entry');
}

// ── install plans ──
expectThrow(() => planInstall('nope', { values: {} }), /Unknown catalog/, 'unknown entry refused');
expectThrow(() => planInstall('github', { values: {} }), /required/, 'GitHub without a token refused');
{
  const p = planInstall('github', { values: { Authorization: ' ghp_abc ' } });
  report(p.transport === 'http' && p.headers.Authorization === 'Bearer ghp_abc' && /\/mcp\/$/.test(p.url), 'GitHub token gets its Bearer prefix', p.headers.Authorization);
  const p2 = planInstall('github', { values: { Authorization: 'Bearer ghp_abc' }, readOnly: true });
  report(p2.headers.Authorization === 'Bearer ghp_abc' && /readonly$/.test(p2.url), 'no double prefix; read-only switches to the read-only server', p2.url);
  const read = CATALOG.find((d) => d.id === 'github').readTools[0], write = CATALOG.find((d) => d.id === 'github').writeTools[0];
  report(p.toolTiers[read] === 1 && p.toolTiers[write] === 3, `read tool runs freely, write tool asks (${read} / ${write})`);
  report(p.alwaysAsk.includes('merge_pull_request'), 'merging a PR always asks, even with a rule');
}
expectThrow(() => planInstall('github', { values: { Authorization: 'ghp_x\nX-Evil: 1' } }), /line breaks/, 'header injection refused');
expectThrow(() => planInstall('home-assistant', { values: { url: 'ftp://ha.local/x', token: 't' } }), /http/, 'non-web Home Assistant address refused');
{
  const haField = CATALOG.find((d) => d.id === 'home-assistant').fields;
  const urlKey = haField.find((f) => f.kind === 'url').key, tokKey = haField.find((f) => f.secret).key;
  const p = planInstall('home-assistant', { values: { [urlKey]: 'http://homeassistant.local:8123/api/mcp', [tokKey]: 'tok' } });
  report(p.url === 'http://homeassistant.local:8123/api/mcp' && Object.values(p.headers).includes('Bearer tok') && p.alwaysAsk.includes('*'), 'Home Assistant: your address, Bearer token, every action asks');
}
{
  expectThrow(() => planInstall('obsidian', { values: { vault: path.join(os.tmpdir(), 'no-such-vault-xyz') } }), /no folder/, 'Obsidian: missing vault folder refused');
  const vault = fs.mkdtempSync(path.join(os.tmpdir(), 'vault-'));
  const p = planInstall('obsidian', { values: { vault: `"${vault}"` }, readOnly: true });
  report(p.command === 'npx' && p.args.includes(vault) && p.args.at(-1) === '--read-only' && p.args.some((a) => /@\d/.test(a)), 'Obsidian: pinned package, vault path, --read-only', p.args.join(' '));
  fs.rmSync(vault, { recursive: true });
}
{
  const p = planInstall('trello', { values: Object.fromEntries(CATALOG.find((d) => d.id === 'trello').fields.map((f) => [f.key, 'v'])) });
  report(Object.keys(p.env).length === 2 && p.transport === 'stdio', 'Trello: both keys become env vars');
  report(CATALOG.filter((d) => d.npx).every((d) => d.npx.some((a) => /@\d+\.\d+\.\d+$/.test(a))), 'every npx package is pinned to a version');
}
{
  expectThrow(() => planInstall('vapi', { values: {} }), /required/, 'Vapi without a key refused');
  const p = planInstall('vapi', { values: { VAPI_TOKEN: ' vapi-private-key ' } });
  report(p.transport === 'stdio' && p.env.VAPI_TOKEN === 'vapi-private-key' && Object.keys(p.env).length === 1, 'Vapi: the private key becomes VAPI_TOKEN, and nothing else is set');
  report(p.toolTiers.list_calls === 1 && p.toolTiers.get_call === 1 && p.toolTiers.list_assistants === 1, 'Vapi: reading calls and transcripts runs on its own');
  report(['create_call', 'update_assistant', 'update_phone_number', 'create_phone_number', 'create_tool', 'update_tool', 'run_simulations'].every((t) => p.toolTiers[t] === 3 && p.alwaysAsk.includes(t)), 'Vapi: calls, the assistant, its tools, numbers and test runs always ask and can’t be pre-approved');
  const v = catalogEntries([]).find((e) => e.id === 'vapi');
  report(v.profileHint === 'business' && /callers/.test(v.risk) && /bills/.test(v.cost), 'Vapi: suggested for the business profile, with its risk and cost shown');
}

// ── Clara's own keys stay out of server programs ──
{
  process.env.ANTHROPIC_API_KEY = 'sk-ant-LEAK';
  process.env.TELEGRAM_BOT_TOKEN = '123:LEAK';
  process.env.DOT_SECRET_THING = 'LEAK';
  const env = await resolveEnv({ NODE_ENV: 'production', NOTION_TOKEN: 'ntn_plain' });
  const leaked = Object.values(env).some((v) => /LEAK/.test(v));
  report(!leaked && !('ANTHROPIC_API_KEY' in env), 'API keys and bot token not passed to servers', Object.keys(env).join(','));
  report(env.NODE_ENV === 'production' && env.NOTION_TOKEN === 'ntn_plain', 'configured env passed through');
  report('PATHEXT' in env || process.platform !== 'win32', 'Windows still gets PATHEXT (npx needs it)');
}

// ── real install of a keyless server through npx ──
const settle = async (name, ms = 120_000) => {
  const t0 = Date.now();
  for (;;) {
    const s = mcpStatuses().find((x) => x.label === name);
    if (s && s.state !== 'syncing') return s;
    if (Date.now() - t0 > ms) return s;
    await new Promise((r) => setTimeout(r, 500));
  }
};
const before = config.mcp.servers.length;
{
  const t0 = Date.now();
  const info = await wsp.installCatalogServer('time', { values: {}, profiles: [] });
  const st = await settle(info.name);
  report(st?.state === 'connected' && st.tools.length > 0, `Time installs and connects through npx (${Math.round((Date.now() - t0) / 1000)}s)`, `${st?.state}: ${st?.detail}`);
  const cfg = config.mcp.servers.find((s) => s.name === info.name);
  report(cfg?.catalog === 'time' && cfg.command === 'npx' && cfg.toolTiers && Object.values(cfg.toolTiers).every((t) => t === 1), 'saved with catalog id and read-only tiers');
  const toolName = st?.tools.find((t) => /current/.test(t)) ?? st?.tools[0];
  const tool = toolName && getTool(`mcp__${info.name.replace(/[^a-zA-Z0-9_-]/g, '_')}__${toolName}`);
  report(!!tool && tool.tier === 1 && !tool.gate, `${toolName} runs without asking`);
  if (tool) {
    const r = await tool.run({}, { profile: 'personal', profiles: ['personal'], task: { id: 't' }, signal: new AbortController().signal, step() {}, progress() {} });
    report(!r.isError && /20\d\d/.test(String(r.content)), 'calling it returns the time', String(r.content).slice(0, 80));
  }
  const second = await wsp.installCatalogServer('time', { values: {} });
  report(second.name === `${info.name} 2`, 'second install gets a new name', second.name);
  const entry = wsp.mcpCatalog().find((e) => e.id === 'time');
  report(entry.installed.length === 2, 'catalog shows it as added', entry.installed.join(', '));
  await settle(second.name);
  await wsp.deleteMcpServer(second.name);
  await wsp.deleteMcpServer(info.name);
}

// ── a keyed install: the token goes to the keychain, not the config file ──
{
  const info = await wsp.installCatalogServer('github', { values: { Authorization: 'ghp_FAKE_for_test' }, readOnly: true });
  const cfg = config.mcp.servers.find((s) => s.name === info.name);
  const stored = cfg.headers.Authorization;
  report(/^keychain:/.test(stored), 'GitHub token stored as a keychain reference', stored);
  report((await keychainGet(stored.slice(9))) === 'Bearer ghp_FAKE_for_test', 'keychain holds the prefixed token');
  report(!fs.readFileSync(path.join(process.env.DOT_DATA_DIR, 'workspace.json'), 'utf8').includes('ghp_FAKE'), 'token not written to workspace.json');
  await settle(info.name, 30_000);
  await wsp.deleteMcpServer(info.name);
  report((await keychainGet(stored.slice(9))) == null, 'removing the server deletes its token');
}
// ── Vapi's own server, started with a made-up key: every tool it offers is one the catalog has judged ──
{
  const info = await wsp.installCatalogServer('vapi', { values: { VAPI_TOKEN: 'not-a-real-vapi-key' }, profiles: [] });
  const st = await settle(info.name);
  report(st?.state === 'connected' && st.tools.length > 20, 'Vapi’s server starts through npx', `${st?.state}: ${st?.detail}`);
  const def = CATALOG.find((d) => d.id === 'vapi');
  const unjudged = (st?.tools ?? []).filter((t) => !def.readTools.includes(t) && !def.writeTools.includes(t));
  report(st?.tools.length > 0 && unjudged.length === 0, 'every Vapi tool is listed as reading or changing things', unjudged.join(', '));
  const tool = (t) => getTool(`mcp__${info.name.replace(/[^a-zA-Z0-9_-]/g, '_')}__${t}`);
  const call = tool('create_call');
  report(!!call && call.tier === 3 && !!call.gate && call.whitelistable === false, 'placing a call asks first, every time');
  const list = tool('list_calls');
  report(!!list && list.tier === 1 && !list.gate, 'listing calls runs without asking');
  await wsp.deleteMcpServer(info.name);
}
report(config.mcp.servers.length === before, 'cleanup left no servers behind');

console.log(fails ? `\n${fails} FAILED` : '\nall passed');
process.exit(fails ? 1 : 0);
