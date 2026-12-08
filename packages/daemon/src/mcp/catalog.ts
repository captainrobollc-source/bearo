/**
 * One-click MCP servers: a short list of servers checked to work on this setup (plain Node packages run with npx, or
 * remote servers), each pinned to a version. Adding one asks only for its key(s). Which of its tools only read (run
 * without asking) and which change things (ask first, some always) is decided here, not by the server, so a server
 * that labels a write as read-only still asks.
 */
import fs from 'node:fs';
import path from 'node:path';
import type { McpCatalogEntry, McpCatalogField, McpCatalogInstall, McpServerInfo } from '@dot/shared';

interface Field extends Omit<McpCatalogField, 'placeholder' | 'help' | 'helpUrl' | 'defaultValue' | 'required' | 'secret'> {
  required?: boolean;
  secret?: boolean;
  placeholder?: string;
  help?: string;
  helpUrl?: string;
  defaultValue?: string;
  /** Put before the value of a header, e.g. "Bearer ". */
  prefix?: string;
}

export interface CatalogDef {
  id: string;
  name: string;
  tagline: string;
  category: McpCatalogEntry['category'];
  docsUrl?: string;
  risk?: string;
  cost?: string;
  /** stdio: arguments to npx (the package pinned to a version). */
  npx?: string[];
  /** http: the server's address (unless a url field gives it). */
  url?: string;
  fields: Field[];
  /** A read-only mode the server offers: extra arguments, another URL, or extra headers. */
  readOnly?: { label: string; args?: string[]; url?: string; headers?: Record<string, string> };
  /** Tools that only read: they run without asking. */
  readTools: string[];
  /** Tools that change things: they always go through approval, whatever the server says. */
  writeTools?: string[];
  /** Tools a custom rule may never pre-approve ("*" = every tool that asks). */
  alwaysAsk?: string[];
  /** The profile it belongs in, by id or name ("business"), picked first in the dialog when there is one. */
  profileHint?: string;
}

const BEARER = 'Bearer ';

export const CATALOG: CatalogDef[] = [
  {
    id: 'github',
    name: 'GitHub',
    tagline: 'Repositories, issues and pull requests',
    category: 'dev',
    docsUrl: 'https://github.com/github/github-mcp-server',
    risk: 'Can push or delete code and merge pull requests; comments are public. Each change asks you first.',
    url: 'https://api.githubcopilot.com/mcp/',
    fields: [
      {
        key: 'Authorization',
        kind: 'header',
        label: 'Personal access token',
        secret: true,
        required: true,
        prefix: BEARER,
        placeholder: 'github_pat_…',
        help: 'A fine-grained token limited to the repositories you choose (Metadata read; Contents, Issues, Pull requests read or write). GitHub requires the account to have Copilot access; the free plan should do.',
        helpUrl: 'https://github.com/settings/personal-access-tokens/new',
      },
    ],
    readOnly: { label: 'Read-only (no pushes, issues or comments)', url: 'https://api.githubcopilot.com/mcp/readonly' },
    readTools: [
      'get_me', 'get_file_contents', 'get_commit', 'list_branches', 'list_commits', 'list_tags', 'list_releases', 'list_issues', 'list_pull_requests',
      'get_latest_release', 'get_release_by_tag', 'get_tag', 'get_label', 'list_issue_types', 'list_issue_fields', 'search_code', 'search_repositories',
      'search_issues', 'search_pull_requests', 'search_users', 'search_commits', 'issue_read', 'pull_request_read', 'get_teams', 'get_team_members',
    ],
    writeTools: [
      'create_or_update_file', 'push_files', 'delete_file', 'create_branch', 'create_repository', 'fork_repository', 'issue_write', 'add_issue_comment',
      'update_issue_comment', 'sub_issue_write', 'create_pull_request', 'update_pull_request', 'update_pull_request_branch', 'merge_pull_request',
      'pull_request_review_write', 'add_comment_to_pending_review', 'add_reply_to_pull_request_comment', 'request_copilot_review',
    ],
    alwaysAsk: ['delete_file', 'merge_pull_request', 'push_files'],
  },
  {
    id: 'notion',
    name: 'Notion',
    tagline: 'Search, read and edit pages and databases',
    category: 'productivity',
    docsUrl: 'https://github.com/makenotion/notion-mcp-server',
    risk: 'Notion no longer actively maintains this local server. Pages must be shared with your integration to be seen.',
    npx: ['-y', '@notionhq/notion-mcp-server@2.6.1'],
    fields: [
      {
        key: 'NOTION_TOKEN',
        kind: 'env',
        label: 'Integration secret',
        secret: true,
        required: true,
        placeholder: 'ntn_…',
        help: 'Create an internal integration, copy its secret, then share the pages Clara may use with it (page → ⋯ → Connections). Give it only "Read content" for read-only access.',
        helpUrl: 'https://www.notion.so/profile/integrations',
      },
    ],
    readTools: [
      'API-get-self', 'API-get-user', 'API-get-users', 'API-post-search', 'API-retrieve-a-page', 'API-retrieve-page-markdown', 'API-get-block-children',
      'API-retrieve-a-block', 'API-retrieve-a-page-property', 'API-retrieve-a-comment', 'API-query-data-source', 'API-retrieve-a-data-source',
      'API-retrieve-a-database', 'API-list-data-source-templates',
    ],
    writeTools: ['API-post-page', 'API-patch-page', 'API-update-page-markdown', 'API-patch-block-children', 'API-update-a-block', 'API-delete-a-block', 'API-create-a-comment', 'API-create-a-data-source', 'API-update-a-data-source', 'API-move-page'],
    alwaysAsk: ['API-delete-a-block'],
  },
  {
    id: 'todoist',
    name: 'Todoist',
    tagline: 'Tasks, projects and due dates',
    category: 'productivity',
    docsUrl: 'https://github.com/Doist/todoist-ai',
    npx: ['-y', '-p', '@todoist/mcp@22.0.0', 'todoist-mcp'],
    fields: [{ key: 'TODOIST_API_KEY', kind: 'env', label: 'API token', secret: true, required: true, help: 'Settings → Integrations → Developer → API token.', helpUrl: 'https://app.todoist.com/app/settings/integrations/developer' }],
    readTools: [
      'find-tasks', 'find-tasks-by-date', 'find-completed-tasks', 'find-projects', 'find-sections', 'find-comments', 'find-labels', 'find-filters', 'find-reminders',
      'find-folders', 'find-activity', 'find-project-collaborators', 'get-overview', 'get-productivity-stats', 'get-project-health', 'user-info', 'search', 'fetch',
      'fetch-object', 'view-attachment', 'list-workspaces',
    ],
    writeTools: ['delete-object', 'manage-assignments', 'complete-tasks', 'uncomplete-tasks', 'reschedule-tasks', 'project-move', 'reorder-objects', 'set-user-status', 'import-into-project', 'add-template'],
    alwaysAsk: ['delete-object', 'manage-assignments'],
  },
  {
    id: 'google-maps',
    name: 'Google Maps',
    tagline: 'Places, routes and travel times',
    category: 'search',
    docsUrl: 'https://developers.google.com/maps/ai/mcp',
    cost: 'Google bills per request after a free monthly quota (billing must be on for the key).',
    url: 'https://mapstools.googleapis.com/mcp',
    fields: [
      {
        key: 'X-Goog-Api-Key',
        kind: 'header',
        label: 'API key',
        secret: true,
        required: true,
        placeholder: 'AIza…',
        help: 'Create a key in Google Cloud, turn on the Maps tools API (mapstools.googleapis.com) and restrict the key to it.',
        helpUrl: 'https://console.cloud.google.com/apis/credentials',
      },
    ],
    readTools: ['search_places', 'search_along_route', 'lookup_weather', 'compute_routes', 'resolve_names', 'resolve_maps_urls'],
  },
  {
    id: 'brave-search',
    name: 'Brave Search',
    tagline: 'Web, news, image and local search',
    category: 'search',
    docsUrl: 'https://github.com/brave/brave-search-mcp-server',
    cost: 'Metered by Brave (a small monthly credit is included; sign-up needs a card).',
    npx: ['-y', '@brave/brave-search-mcp-server@2.2.0', '--transport', 'stdio'],
    fields: [{ key: 'BRAVE_API_KEY', kind: 'env', label: 'API key', secret: true, required: true, helpUrl: 'https://api-dashboard.search.brave.com/app/keys' }],
    readTools: ['brave_web_search', 'brave_local_search', 'brave_place_search', 'brave_news_search', 'brave_image_search', 'brave_video_search', 'brave_llm_context', 'brave_answers', 'brave_summarizer'],
  },
  {
    id: 'exa',
    name: 'Exa',
    tagline: 'Web search and page fetching built for AI',
    category: 'search',
    docsUrl: 'https://docs.exa.ai/reference/exa-mcp',
    url: 'https://mcp.exa.ai/mcp',
    fields: [{ key: 'x-api-key', kind: 'header', label: 'API key (optional)', secret: true, required: false, help: 'Works without one, with lower limits.', helpUrl: 'https://dashboard.exa.ai/api-keys' }],
    readTools: ['web_search_exa', 'web_fetch_exa', 'web_search_advanced_exa'],
  },
  {
    id: 'home-assistant',
    name: 'Home Assistant',
    tagline: 'Lights, climate and devices you expose to Assist',
    category: 'home',
    docsUrl: 'https://www.home-assistant.io/integrations/mcp_server/',
    risk: 'Controls real devices (locks, garage doors, heating). Expose only what Clara should touch; every control asks you first and can’t be pre-approved.',
    fields: [
      {
        key: 'url',
        kind: 'url',
        label: 'Home Assistant MCP address',
        required: true,
        defaultValue: 'http://homeassistant.local:8123/api/mcp',
        placeholder: 'http://homeassistant.local:8123/api/mcp',
        help: 'Add the "Model Context Protocol Server" integration first (Home Assistant 2025.11 or later).',
        helpUrl: 'https://my.home-assistant.io/redirect/config_flow_start/?domain=mcp_server',
      },
      {
        key: 'Authorization',
        kind: 'header',
        label: 'Long-lived access token',
        secret: true,
        required: true,
        prefix: BEARER,
        help: 'Your profile → Security → Long-lived access tokens → Create token.',
      },
    ],
    readTools: ['GetLiveContext', 'GetDateTime', 'homeassistant__GetLiveContext', 'homeassistant__GetDateTime'],
    alwaysAsk: ['*'],
  },
  {
    id: 'obsidian',
    name: 'Obsidian',
    tagline: 'Read, search and write notes in a vault folder',
    category: 'notes',
    docsUrl: 'https://github.com/bitbonsai/mcpvault',
    risk: 'Deleting a note is permanent (no trash), so it always asks. Obsidian doesn’t need to be open.',
    npx: ['-y', '@bitbonsai/mcpvault@0.18.9'],
    fields: [{ key: 'vault', kind: 'arg', label: 'Vault folder', required: true, placeholder: 'C:\\Users\\you\\Documents\\My Vault', help: 'The folder that holds your notes (the one with the .obsidian folder in it).' }],
    readOnly: { label: 'Read-only (no writing, moving or deleting)', args: ['--read-only'] },
    readTools: ['read_note', 'read_multiple_notes', 'read_note_lines', 'get_note_outline', 'list_directory', 'search_notes', 'get_frontmatter', 'get_notes_info', 'get_vault_stats', 'list_all_tags', 'wiki_link'],
    writeTools: ['write_note', 'patch_note', 'delete_note', 'move_note', 'move_file', 'update_frontmatter', 'manage_tags'],
    alwaysAsk: ['delete_note'],
  },
  {
    id: 'youtube-transcript',
    name: 'YouTube transcripts',
    tagline: 'Captions and details of YouTube videos',
    category: 'media',
    docsUrl: 'https://github.com/sinco-lab/mcp-youtube-transcript',
    risk: 'A small community project; YouTube may rate-limit it.',
    npx: ['-y', '@sinco-lab/mcp-youtube-transcript@0.0.12'],
    fields: [],
    readTools: ['get_transcripts', 'get_transcript', 'get_timed_transcript', 'get_video_info', 'get_available_languages'],
  },
  {
    id: 'time',
    name: 'Time zones',
    tagline: 'Current time anywhere, conversions, date math',
    category: 'utilities',
    docsUrl: 'https://www.npmjs.com/package/time-mcp',
    npx: ['-y', 'time-mcp@1.0.6'],
    fields: [],
    readTools: ['current_time', 'relative_time', 'get_timestamp', 'days_in_month', 'convert_time', 'get_week_year'],
  },
  {
    id: 'weather',
    name: 'Weather',
    tagline: 'Forecasts, current conditions and alerts',
    category: 'utilities',
    docsUrl: 'https://github.com/dgahagan/weather-mcp',
    npx: ['-y', '@dangahagan/weather-mcp@1.69.0'],
    fields: [],
    readTools: [
      'get_weather_summary', 'get_forecast', 'get_current_conditions', 'get_alerts', 'search_location', 'check_service_status', 'get_historical_weather',
      'get_air_quality', 'list_saved_locations', 'get_saved_location',
    ],
  },
  {
    id: 'context7',
    name: 'Context7',
    tagline: 'Up-to-date docs for programming libraries',
    category: 'dev',
    docsUrl: 'https://github.com/upstash/context7',
    url: 'https://mcp.context7.com/mcp',
    fields: [{ key: 'Authorization', kind: 'header', label: 'API key (optional)', secret: true, required: false, prefix: BEARER, help: 'Higher limits with a free key.', helpUrl: 'https://context7.com/dashboard' }],
    readTools: ['resolve-library-id', 'query-docs', 'get-library-docs'],
  },
  {
    id: 'zapier',
    name: 'Zapier',
    tagline: 'Thousands of apps through your Zapier account',
    category: 'automation',
    docsUrl: 'https://zapier.com/mcp',
    risk: 'Highest reach of the list: it can email, message, post or pay through any app connected to Zapier. Every action asks you first and can’t be pre-approved.',
    url: 'https://mcp.zapier.com/api/v1/connect',
    fields: [
      {
        key: 'Authorization',
        kind: 'header',
        label: 'Connection token',
        secret: true,
        required: true,
        prefix: BEARER,
        help: 'At mcp.zapier.com: New MCP server → Other → Settings → API token → Generate (it’s shown once).',
        helpUrl: 'https://mcp.zapier.com/',
      },
    ],
    readTools: ['inspect_zapier_actions', 'discover_zapier_actions', 'list_zapier_connections', 'get_configuration_url', 'list_zapier_skill', 'list_zapier_skills', 'get_zapier_skill', 'execute_zapier_read_action'],
    writeTools: ['execute_zapier_write_action', 'enable_zapier_action', 'disable_zapier_action', 'auto_provision_mcp', 'manage_zapier_connections', 'create_zapier_skill', 'update_zapier_skill', 'delete_zapier_skill', 'send_feedback', 'write_code_action'],
    alwaysAsk: ['*'],
  },
  {
    id: 'trello',
    name: 'Trello',
    tagline: 'Boards, lists and cards',
    category: 'productivity',
    docsUrl: 'https://github.com/delorenj/mcp-server-trello',
    risk: 'Attaching a file uploads it from this computer, so that always asks. Comments and assignments notify people.',
    npx: ['-y', '@delorenj/mcp-server-trello@1.8.1'],
    fields: [
      { key: 'TRELLO_API_KEY', kind: 'env', label: 'API key', secret: true, required: true, helpUrl: 'https://trello.com/app-key' },
      { key: 'TRELLO_TOKEN', kind: 'env', label: 'Token', secret: true, required: true, help: 'Generate it from the link on the same API key page.', helpUrl: 'https://trello.com/app-key' },
    ],
    readTools: [
      'list_boards', 'list_workspaces', 'list_boards_in_workspace', 'get_lists', 'get_cards_by_list_id', 'get_card', 'get_my_cards', 'get_recent_activity',
      'get_card_comments', 'get_card_history', 'get_board_labels', 'get_board_members', 'get_checklist_items',
    ],
    writeTools: [
      'add_card_to_list', 'add_cards_to_list', 'update_card_details', 'move_card', 'archive_card', 'archive_list', 'create_board', 'add_list_to_board', 'add_comment',
      'delete_comment', 'create_label', 'delete_label', 'assign_member_to_card', 'attach_file_to_card', 'attach_image_to_card', 'delete_checklist_item',
      'perform_system_repair', 'download_attachment',
    ],
    alwaysAsk: ['attach_file_to_card', 'attach_image_to_card', 'download_attachment', 'perform_system_repair'],
  },
  {
    id: 'vapi',
    name: 'Vapi',
    tagline: 'Your AI voice receptionist: calls, transcripts and assistants',
    category: 'business',
    docsUrl: 'https://docs.vapi.ai/sdk/mcp-server',
    risk: 'Can phone people in your assistant’s voice, change what it tells callers and re-route your business number: those always ask you first and can’t be pre-approved. Call transcripts hold your callers’ names and numbers, so keep it in your business profile.',
    cost: 'Vapi bills per minute for calls Clara places and for test (simulation) runs.',
    npx: ['-y', '@vapi-ai/mcp-server@0.4.0'],
    fields: [
      {
        key: 'VAPI_TOKEN',
        kind: 'env',
        label: 'Private API key',
        secret: true,
        required: true,
        help: 'In the Vapi dashboard, open API Keys and copy the Private key (not the Public one).',
        helpUrl: 'https://docs.vapi.ai/security-and-privacy/api-keys',
      },
    ],
    readTools: [
      'ask_vapi_docs', 'search_skills', 'load_skill', 'get_api_schema', 'list_assistants', 'get_assistant', 'list_calls', 'get_call', 'list_phone_numbers',
      'get_phone_number', 'list_tools', 'get_tool', 'list_simulation_personalities', 'list_simulation_scenarios', 'list_simulations', 'list_simulation_suites',
      'list_simulation_runs', 'get_simulation_run', 'get_simulation_run_item', 'list_goals', 'list_goal_calls', 'get_goal_performance', 'get_call_goal_evaluation',
      'list_call_health_issues', 'get_call_health_issue',
    ],
    writeTools: [
      'create_call', 'create_assistant', 'update_assistant', 'create_phone_number', 'update_phone_number', 'create_tool', 'update_tool', 'create_simulation_personality',
      'create_simulation_scenario', 'create_simulation', 'create_simulation_suite', 'run_simulations', 'save_goal', 'update_call_health_issue',
    ],
    // A call reaches a real person; the assistant, its tools and the number's routing are what every caller gets; a
    // test run is billed.
    alwaysAsk: ['create_call', 'update_assistant', 'create_phone_number', 'update_phone_number', 'create_tool', 'update_tool', 'run_simulations'],
    profileHint: 'business',
  },
];

/** What the UI shows: no commands or tool lists, just what to fill in. */
export function catalogEntries(installed: McpServerInfo[]): McpCatalogEntry[] {
  return CATALOG.map((d) => ({
    id: d.id,
    name: d.name,
    tagline: d.tagline,
    category: d.category,
    transport: d.npx ? 'stdio' : 'http',
    fields: d.fields.map((f) => ({
      key: f.key,
      kind: f.kind,
      label: f.label,
      secret: !!f.secret,
      required: !!f.required,
      placeholder: f.placeholder ?? null,
      help: f.help ?? null,
      helpUrl: f.helpUrl ?? null,
      defaultValue: f.defaultValue ?? null,
    })),
    readOnlyLabel: d.readOnly?.label ?? null,
    risk: d.risk ?? null,
    cost: d.cost ?? null,
    docsUrl: d.docsUrl ?? null,
    profileHint: d.profileHint ?? null,
    installed: installed.filter((s) => s.catalog === d.id).map((s) => s.name),
  }));
}

export interface CatalogPlan {
  def: CatalogDef;
  transport: 'stdio' | 'http';
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  url?: string;
  headers?: Record<string, string>;
  toolTiers: Record<string, 1 | 3>;
  alwaysAsk: string[];
}

const bad = (message: string) => Object.assign(new Error(message), { status: 400 });

/** The arguments a catalog entry always starts with (its package, pinned to a version), or null for a web server. */
export function catalogFixedArgs(id: string): string[] | null {
  return CATALOG.find((d) => d.id === id)?.npx ?? null;
}

/** Turn what the user filled in into a server config. Throws (status 400) on a missing or invalid value. */
export function planInstall(id: string, input: McpCatalogInstall): CatalogPlan {
  const def = CATALOG.find((d) => d.id === id);
  if (!def) throw Object.assign(new Error('Unknown catalog server'), { status: 404 });
  const values = input.values ?? {};
  const env: Record<string, string> = {};
  const headers: Record<string, string> = {};
  const extraArgs: string[] = [];
  let url = def.url;
  for (const f of def.fields) {
    const raw = typeof values[f.key] === 'string' ? values[f.key]!.trim() : '';
    const v = raw || f.defaultValue || '';
    if (!v) {
      if (f.required) throw bad(`${f.label} is required`);
      continue;
    }
    if (/[\r\n]/.test(v)) throw bad(`${f.label} can’t contain line breaks`);
    // "Bearer op://…" would be sent as is: a field that gets a prefix needs the key itself.
    if (f.prefix && /^(op:\/\/|keychain:|env:)/i.test(v)) throw bad(`${f.label} needs the key itself here, not a 1Password, keychain or environment reference.`);
    if (f.kind === 'env') env[f.key] = v;
    else if (f.kind === 'header') headers[f.key] = f.prefix && !v.toLowerCase().startsWith(f.prefix.toLowerCase()) ? `${f.prefix}${v}` : v;
    else if (f.kind === 'url') {
      let u: URL;
      try {
        u = new URL(v);
      } catch {
        throw bad(`${f.label} isn’t a web address`);
      }
      if (!/^https?:$/.test(u.protocol)) throw bad(`${f.label} must start with http:// or https://`);
      url = u.toString();
    } else if (f.kind === 'arg') {
      const p = path.resolve(v.replace(/^"(.*)"$/, '$1'));
      if (!fs.existsSync(p) || !fs.statSync(p).isDirectory()) throw bad(`${f.label}: no folder at ${p}`);
      extraArgs.push(p);
    }
  }
  const ro = input.readOnly && def.readOnly ? def.readOnly : null;
  if (ro?.headers) Object.assign(headers, ro.headers);
  if (ro?.url) url = ro.url;
  const toolTiers: Record<string, 1 | 3> = {};
  for (const t of def.readTools) toolTiers[t] = 1;
  for (const t of def.writeTools ?? []) toolTiers[t] = 3;
  const base = { def, toolTiers, alwaysAsk: def.alwaysAsk ?? [] };
  if (def.npx) return { ...base, transport: 'stdio', command: 'npx', args: [...def.npx, ...extraArgs, ...(ro?.args ?? [])], env };
  if (!url) throw bad('This server needs an address');
  return { ...base, transport: 'http', url, headers };
}
