/**
 * @dot/shared — the wire contract between the Clara daemon and the Control Center.
 *
 * TYPES ONLY. Always import with `import type { ... } from '@dot/shared'`.
 *
 * ─────────────────────────────────────────────────────────────────────────────
 * Transport
 * ─────────────────────────────────────────────────────────────────────────────
 * The daemon listens on 127.0.0.1:<DOT_PORT> (default 7420) and serves:
 *   - the built Control Center (packages/web/dist) at "/"
 *   - REST under "/api"
 *   - WebSocket at "/ws?token=<token>"
 *
 * Auth: every /api call (except GET /api/session) must send header
 *   `x-dot-token: <token>`. The UI gets the token from GET /api/session
 *   (same-origin only; the daemon also rejects non-loopback Host headers).
 *
 * REST
 *   GET    /api/session                      -> { token: string }
 *   GET    /api/bootstrap                    -> Bootstrap
 *   GET    /api/messages?chatId=<id>&before=<ms>&limit=N -> { messages: ChatMessage[]; activities: ToolActivity[] }
 *   POST   /api/chat                         body ChatRequest -> { message: ChatMessage; chat: Chat }
 *   GET    /api/chats                        -> { chats: Chat[] }   (the main chat first)
 *   PATCH  /api/chats/:id                    body { title?, mode? } -> { chat: Chat }   (sub-chats only)
 *   DELETE /api/chats/:id                    -> { ok: true }   (sub-chats only)
 *   POST   /api/chats/:id/rewind             body { messageId } -> RewindResult
 *   POST   /api/chats/:id/fresh              -> { message: ChatMessage }   (a "fresh start" line: Clara ignores everything above it)
 *   POST   /api/chat/stop                    body { chatId? } -> { ok: true }   (aborts the chat turn in that chat; no chatId: in every chat)
 *   GET    /api/tasks/:id/steps              -> { steps: TaskStep[] }
 *   POST   /api/tasks/:id/(pause|resume|cancel) -> { task: Task }
 *   POST   /api/daemon/(pause|resume)        -> { status: DaemonStatus }   (global kill switch)
 *   POST   /api/daemon/stop-all              -> { status: DaemonStatus }   (cancel every running task)
 *   POST   /api/heartbeat/run                -> { ok: true }   (wake now)
 *   POST   /api/approvals/:id                body ApprovalDecision -> { approval: Approval }
 *   POST   /api/documents?name=<n>&profileId=<p>&source=upload|chat   raw file body -> { document: DocumentRecord }
 *   GET    /api/documents/:id/file           -> the stored file
 *   DELETE /api/documents/:id                -> { ok: true }
 *   GET    /api/memory                       -> { notes: MemoryNote[] }
 *   POST   /api/memory                       body MemoryNoteInput -> { note: MemoryNote }
 *   PATCH  /api/memory/:id                   body Partial<MemoryNoteInput> -> { note: MemoryNote }
 *   DELETE /api/memory/:id                   -> { ok: true }
 *   GET    /api/rules                        -> { rules: CustomRule[] }
 *   POST   /api/rules                        body CustomRuleInput -> { rule: CustomRule }
 *   PATCH  /api/rules/:id                    body Partial<CustomRuleInput> -> { rule: CustomRule }
 *   DELETE /api/rules/:id                    -> { ok: true }
 *   POST   /api/rules/draft                  body { text: string; profileId: string|null } -> { rule: CustomRuleInput }
 *   GET    /api/tools                        -> { tools: ToolInfo[] }
 *   GET    /api/models/:provider[?refresh=1] -> ModelList (the provider's live model list)
 *   GET    /api/ollama                       -> { ollama: OllamaStatus }
 *   POST   /api/ollama/start                 -> { ollama: OllamaStatus }   (opens Ollama on this computer, waits until it answers)
 *   POST   /api/ollama/pull                  body { model: string } -> { ollama: OllamaStatus }   (download runs on; poll GET for progress)
 *   POST   /api/ollama/connect               body { model?: string } -> { ollama: OllamaStatus, providers: LlmProviderInfo[] }
 *   GET    /api/plugins                      -> PluginsSnapshot
 *   POST   /api/plugins/reload               -> PluginsSnapshot   (read the plugins folder again)
 *   POST   /api/plugins/open-folder          -> { ok: true }   (opens the plugins folder in Explorer)
 *   POST   /api/plugins/:name/enable         body { on: boolean } -> { plugin: PluginInfo }   (on = the files as they are now were reviewed)
 *   PUT    /api/plugins/:name/secrets/:key   body { value } -> { plugin: PluginInfo }   (stored in the OS keychain)
 *   DELETE /api/plugins/:name/secrets/:key   -> { plugin: PluginInfo }
 *   POST   /api/plugins/:name/test           -> { ok: boolean; message: string }
 *   GET    /api/plugins/:name/tests          -> PluginTestsSnapshot
 *   POST   /api/plugins/:name/tests/run      body { test?: string } -> { run: PluginTestRun } (runs in the background)
 *   POST   /api/plugins/:name/tests/stop     -> { ok: true }
 *   PUT    /api/plugins/dev-tests            body { on: boolean } -> PluginsSnapshot
 *   (clara-dev.mjs, with the key from .clara-dev.json in the plugins folder, header x-clara-dev-key:)
 *   GET    /dev/plugins/:name/tests  ·  POST /dev/plugins/:name/tests/run
 *   GET    /api/plugins/:name/skills/:skill  -> { skill: SkillSource }
 *   POST   /api/skills                       body SkillInput -> { plugin: PluginInfo }   (a new skill in "my-skills")
 *   PUT    /api/skills/:name                 body SkillInput -> { plugin: PluginInfo }
 *   DELETE /api/skills/:name                 -> { plugin: PluginInfo }
 *   GET    /api/connectors                   -> { connectors: ConnectorStatus[] }
 *   POST   /api/connectors/:id/sync          -> { connector: ConnectorStatus }
 *   GET    /api/settings                     -> { settings: Settings }
 *   GET    /api/credentials                  -> { credentials: CredentialStatus[] }
 *   PUT    /api/credentials/:key             body { value: string } -> CredentialSaveResult
 *   DELETE /api/credentials/:key             -> CredentialSaveResult   (forget the value saved in Clara)
 *   POST   /api/credentials/:key/test        -> { test: CredentialTest }
 *   POST   /api/profiles                     body ProfileInput -> { profile: Profile }
 *   PATCH  /api/profiles/:id                 body Partial<ProfileInput> -> { profile: Profile }
 *   DELETE /api/profiles/:id                 -> { ok: true }   (refused for the last profile or one with accounts)
 *   POST   /api/accounts                     body AccountInput & { force?: boolean } -> AccountSaveResult (422 + test when the check fails and !force)
 *   PATCH  /api/accounts/:id                 body Partial<AccountInput> & { force?: boolean } -> AccountSaveResult
 *   DELETE /api/accounts/:id                 -> { ok: true }   (also forgets its stored password / Google sign-in)
 *   POST   /api/accounts/test                body AccountInput & { id?: string } -> { test: CredentialTest }
 *   PUT    /api/profiles/:id/logins/:name    body SavedLoginInput -> { login: SavedLogin }
 *   DELETE /api/profiles/:id/logins/:name    -> { ok: true }
 *   POST   /api/mcp                          body McpServerInput -> { server: McpServerInfo }
 *   PATCH  /api/mcp/:name                    body Partial<McpServerInput> -> { server: McpServerInfo }
 *   DELETE /api/mcp/:name                    -> { ok: true }
 *   GET    /api/mcp/catalog                  -> { catalog: McpCatalogEntry[] }
 *   POST   /api/mcp/catalog/:id              body McpCatalogInstall -> { server: McpServerInfo }
 *   GET    /api/trackers                     -> Trackers
 *   POST   /api/watches                      body WatchInput -> { watch: Watch }   (checked right away)
 *   PATCH  /api/watches/:id                  body Partial<WatchInput> -> { watch: Watch }
 *   POST   /api/watches/:id/check            -> { watch: Watch }
 *   DELETE /api/watches/:id                  -> { ok: true }
 *   POST   /api/bills                        body BillInput -> { bill: Bill }
 *   PATCH  /api/bills/:id                    body Partial<BillInput> -> { bill: Bill }
 *   POST   /api/bills/:id/paid               -> { bill: Bill }   (rolls a recurring bill to its next date)
 *   DELETE /api/bills/:id                    -> { ok: true }
 *   POST   /api/shipments                    body ShipmentInput -> { shipment: Shipment }
 *   PATCH  /api/shipments/:id                body Partial<ShipmentInput> -> { shipment: Shipment }
 *   POST   /api/shipments/:id/refresh        -> { shipment: Shipment }
 *   DELETE /api/shipments/:id                -> { ok: true }
 *   PATCH  /api/followups/:id                body { status: 'dismissed' | 'waiting'; remindAt?: number } -> { followup: FollowUp }
 *   DELETE /api/followups/:id                -> { ok: true }
 *   POST   /api/trackers/scan                body { kind: 'bills' | 'shipments' | 'followups'; profileId?: string } -> { taskId: string | null }
 *   GET    /api/telegram/recent-chats        -> { chats: { id: string; name: string }[] }  (to find your chat id)
 *   PATCH  /api/settings                     body Partial<Settings> -> { settings: Settings }
 *   POST   /api/browser/open                 body { profileId: string; url?: string } -> { session: BrowserSession }
 *   POST   /api/browser/:id/takeover         body { active: boolean } -> { session: BrowserSession }
 *   POST   /api/browser/:id/window           body { visible: boolean } -> { session: BrowserSession }
 *   POST   /api/browser/:id/navigate         body { url: string } -> { session: BrowserSession }
 *   POST   /api/browser/:id/close            -> { ok: true }
 *   POST   /api/transcribe                   raw audio body (audio/webm) -> { text: string }
 *   GET    /api/search?q=<text>&profileId=<p> -> { results: SearchResult[] }
 *   GET    /api/audit?limit=N                -> { entries: AuditEntry[] }
 *   GET    /oauth/google/start?account=<accountId>  (browser redirect, opens Google consent)
 *
 * WebSocket: server pushes ServerEvent JSON; client may send ClientEvent JSON.
 */

// ─── Profiles & connectors ──────────────────────────────────────────────────

export interface Profile {
  id: string;
  name: string;
  /** Accent used for the small dot inside account-context pills. */
  color: string;
  description: string | null;
  isDefault: boolean;
}

export type ConnectorKind =
  | 'gmail'
  | 'imap'
  | 'gcal'
  | 'caldav'
  | 'canvas'
  | 'gdrive'
  | 'outlook'
  | 'outlookcal'
  | 'unifi'
  | 'browser'
  | 'telegram'
  | 'mcp'
  | 'llm'
  | 'dropzone'
  | 'vault';

/** App-managed connections (stored in data/workspace.json; secrets in the OS keychain). */
export type AccountType = 'gmail' | 'imap' | 'gcal' | 'caldav' | 'canvas' | 'gdrive' | 'outlook' | 'outlookcal' | 'unifi';

export interface ServerEndpoint {
  host: string;
  port: number;
  secure: boolean;
}

/** Where an account's password / token lives. Values are never sent to the UI. */
export type SecretSource = 'app' | '1password' | 'keychain' | 'env' | 'inline';

export interface AccountInfo {
  id: string;
  profileId: string;
  type: AccountType;
  label: string | null;
  email: string | null;
  username: string | null;
  imap: ServerEndpoint | null;
  smtp: ServerEndpoint | null;
  serverUrl: string | null;
  baseUrl: string | null;
  calendars: string[];
  signature: string | null;
  tone: string | null;
  enabled: boolean;
  secret: { set: boolean; source: SecretSource | null };
}

export interface AccountInput {
  profileId: string;
  type: AccountType;
  label?: string | null;
  email?: string | null;
  username?: string | null;
  imap?: ServerEndpoint | null;
  smtp?: ServerEndpoint | null;
  serverUrl?: string | null;
  baseUrl?: string | null;
  calendars?: string[];
  signature?: string | null;
  tone?: string | null;
  enabled?: boolean;
  /** New password, app password or API token (or an op:// 1Password reference). Omit to keep the stored one. */
  secret?: string;
}

export interface AccountSaveResult {
  account: AccountInfo;
  connector: ConnectorStatus | null;
  test: { ok: boolean; message: string } | null;
}

export interface ProfileInput {
  name: string;
  color?: string;
  description?: string | null;
}

/**
 * A site login the browser may type into a page: an optional username or email plus a password.
 * Only the name is ever shown to a model.
 */
export interface SavedLogin {
  name: string;
  /** Username or email for the site (plain text, or an op:// reference). null: password only. */
  username: string | null;
  domains: string[];
  source: SecretSource;
}

export interface SavedLoginInput {
  /** Omit to keep the stored password (e.g. when only editing domains). May be an op:// reference. */
  value?: string;
  /** Omit to keep the stored username; '' or null removes it. May be an op:// reference. */
  username?: string | null;
  domains: string[];
  /** Adding a new login: refuse (409) instead of replacing one that already has this name. */
  create?: boolean;
}

export interface McpServerInfo {
  name: string;
  transport: 'stdio' | 'http';
  command: string | null;
  args: string[];
  url: string | null;
  envKeys: string[];
  headerKeys: string[];
  profiles: string[];
  enabled: boolean;
  /** Added from the one-click catalog (its id), or null for a server set up by hand. */
  catalog: string | null;
}

/** Something to fill in when adding a catalog server. */
export interface McpCatalogField {
  key: string;
  /** env = environment variable, header = HTTP header, arg = a folder passed to the program, url = the server's address. */
  kind: 'env' | 'header' | 'arg' | 'url';
  label: string;
  secret: boolean;
  required: boolean;
  placeholder: string | null;
  help: string | null;
  helpUrl: string | null;
  defaultValue: string | null;
}

/** A server that can be added in one click (GET /api/mcp/catalog). */
export interface McpCatalogEntry {
  id: string;
  name: string;
  tagline: string;
  category: 'productivity' | 'search' | 'dev' | 'home' | 'notes' | 'media' | 'utilities' | 'automation' | 'business';
  transport: 'stdio' | 'http';
  fields: McpCatalogField[];
  /** The server's read-only mode, when it has one. */
  readOnlyLabel: string | null;
  risk: string | null;
  cost: string | null;
  docsUrl: string | null;
  /** A word naming the profile it belongs in ("business"): the dialog starts with a profile of that id or name picked. */
  profileHint: string | null;
  /** Names of servers already added from this entry. */
  installed: string[];
}

/** POST /api/mcp/catalog/:id */
export interface McpCatalogInstall {
  /** Defaults to the entry's name (made unique). */
  name?: string;
  values: Record<string, string>;
  readOnly?: boolean;
  profiles?: string[];
}

export interface McpServerInput {
  name: string;
  transport: 'stdio' | 'http';
  command?: string;
  args?: string[];
  url?: string;
  /** New values replace stored ones, null removes a key, omitted keys are kept. */
  env?: Record<string, string | null>;
  headers?: Record<string, string | null>;
  profiles?: string[];
  enabled?: boolean;
}

export interface Workspace {
  profiles: Profile[];
  accounts: AccountInfo[];
  logins: Record<string, SavedLogin[]>;
  mcpServers: McpServerInfo[];
}

export type ConnectorState = 'connected' | 'needs_auth' | 'error' | 'disabled' | 'syncing';

export interface ConnectorStatus {
  id: string;
  kind: ConnectorKind;
  /** null = global (Telegram, LLM, dropzone root, global MCP servers). */
  profileId: string | null;
  label: string;
  state: ConnectorState;
  detail: string | null;
  lastSyncAt: number | null;
  /** When present, open this URL in a normal browser tab to (re)authorize. */
  authUrl: string | null;
  /** MCP only: exposed tool names. */
  tools: string[];
}

// ─── Daemon status / orb ────────────────────────────────────────────────────

export type Tier = 1 | 2 | 3;

/** idle = slow breathing, working = pulsing ring, waiting = amber halo (approval/takeover pending). */
export type OrbState = 'idle' | 'working' | 'waiting';

export interface DaemonStatus {
  orb: OrbState;
  paused: boolean;
  activeTasks: number;
  pendingApprovals: number;
  waitingOnHuman: number;
  takeoverActive: boolean;
  /** Profiles whose browser is open in a plain Chrome window for the user to sign in (Clara's own is closed meanwhile). */
  signingInByHand: string[];
  /** A foreground chat turn is in flight (drives the composer's Stop button). */
  foregroundBusy: boolean;
  llm: { provider: string | null; model: string | null; configured: boolean };
  nextHeartbeatAt: number | null;
  lastHeartbeatAt: number | null;
  startedAt: number;
  version: string;
}

// ─── Chat stream ────────────────────────────────────────────────────────────

export type MessageSource = 'app' | 'telegram' | 'voice' | 'heartbeat' | 'task' | 'system';

/**
 * A chat's "fresh start" line is a system message whose text is exactly
 * 'Fresh start — Clara won’t use anything above this line.' (FRESH_START in the daemon and the web app):
 * a chat's context begins after the latest one. (This package holds types only.)
 */

export interface AttachmentRef {
  documentId: string;
  name: string;
  mime: string;
  size: number;
}

export interface SuggestedRule {
  title: string;
  body: string;
  profileId: string | null;
}

export interface ChatMessage {
  id: string;
  role: 'user' | 'assistant' | 'system';
  /** Markdown for assistant messages; plain text for user messages. */
  text: string;
  /** Account-context badges. Empty = global. */
  profileIds: string[];
  taskId: string | null;
  source: MessageSource;
  createdAt: number;
  attachments: AttachmentRef[];
  /** True while tokens are still streaming in via `message.delta`. */
  streaming: boolean;
  /** The agent suggests promoting a correction into a standing rule. */
  suggestedRule: SuggestedRule | null;
  /** The conversation it belongs to. Each chat has its own context. */
  chatId: string;
}

/**
 * One conversation. There is always one main chat (Telegram, voice, check-ins and background updates go there);
 * sub-chats are optional extras that start with fresh context. Standing rules and memory apply everywhere.
 */
export interface Chat {
  id: string;
  title: string;
  /** The permanent main chat (can't be renamed or deleted). */
  main: boolean;
  createdAt: number;
  /** Last message of any kind. */
  updatedAt: number;
  /** Start of the last user message, for the chat list. */
  preview: string | null;
  /** How much Clara asks before acting in this chat (and in tasks it starts). The main chat is always 'normal'. */
  mode: ChatMode;
}

/**
 * A chat's permission mode. Only the user sets it (in the app); Clara can't change it.
 *   readonly  reads, searches and browses; anything that would need approval is refused, and nothing is saved
 *   ask       asks before every change, including clicks, typing, notes, files and drafts; Custom Rules don't apply
 *   normal    the usual tiers: reads run, Custom Rules pre-approve, everything else asks
 *   auto      anything a Custom Rule could pre-approve runs without asking; money, sensitive data, agreeing to terms,
 *             deleting or overwriting, shell commands and always-ask connector tools still ask
 */
export type ChatMode = 'readonly' | 'ask' | 'normal' | 'auto';

/** Result of rewinding a chat to before one of its messages. */
export interface RewindResult {
  chat: Chat;
  /** Messages removed from the chat (and from its context). */
  removed: number;
  /** When rewinding to before a user message: its text and attachments, to edit and send again. */
  text: string;
  attachments: AttachmentRef[];
  profileId: string | null;
  /** Background tasks started in the removed part that are still running (they are not stopped). */
  stillRunning: Array<{ id: string; title: string }>;
}

export interface ChatRequest {
  text: string;
  /** Composer profile pill. null = "Auto" (daemon infers from explicit mentions). */
  profileId: string | null;
  attachments: string[]; // document ids (upload first via POST /api/documents?source=chat)
  source?: 'app' | 'voice';
  /** The chat to send to. Omitted: the main chat. */
  chatId?: string | null;
  /** Start a new sub-chat with this message. */
  newChat?: boolean;
  /** With newChat: the new chat's permission mode (default 'normal'). */
  mode?: ChatMode;
}

export type ToolStatus =
  | 'running'
  | 'done'
  | 'error'
  | 'waiting_approval'
  | 'waiting_human'
  | 'rejected'
  | 'blocked';

/** One tool call / background event, rendered as a single-line expandable pill. */
export interface ToolActivity {
  id: string;
  taskId: string | null;
  tool: string;
  /** Human title, e.g. "Checked Canvas", "Waiting for Zendesk support agent". */
  title: string;
  /** Short result, e.g. "2 upcoming deadlines". */
  summary: string | null;
  status: ToolStatus;
  tier: Tier;
  profileId: string | null;
  createdAt: number;
  endedAt: number | null;
  /** Structured, redacted. Shown only when the pill is expanded. */
  input: unknown;
  output: unknown;
  /** Set for browser tools: pill can jump to the live browser view. */
  browserSessionId: string | null;
  approvalId: string | null;
  /** Whether the pill belongs in the chat stream (vs. only the Activity view). */
  inChat: boolean;
  /** The chat whose stream shows it. */
  chatId: string | null;
}

// ─── Tasks ──────────────────────────────────────────────────────────────────

export type TaskStatus =
  | 'queued'
  | 'running'
  | 'sleeping'
  | 'waiting_approval'
  | 'waiting_human'
  | 'takeover'
  | 'paused'
  | 'done'
  | 'failed'
  | 'cancelled';

export type TaskOrigin = 'chat' | 'heartbeat' | 'telegram' | 'document' | 'schedule' | 'rule';

export interface Task {
  id: string;
  title: string;
  goal: string;
  profileIds: string[];
  status: TaskStatus;
  origin: TaskOrigin;
  /** A chat turn (conductor) rather than a background task. */
  foreground: boolean;
  createdAt: number;
  updatedAt: number;
  /** When sleeping: when the agent scheduled itself to wake back up. */
  wakeAt: number | null;
  summary: string | null;
  /** Latest human-readable step. */
  progress: string | null;
  browserSessionId: string | null;
  error: string | null;
  /** The chat it reports back to (null: the main chat). */
  chatId: string | null;
}

export type StepKind =
  | 'thought'
  | 'tool'
  | 'browser'
  | 'approval'
  | 'message'
  | 'info'
  | 'error'
  | 'wake'
  | 'sleep';

export interface TaskStep {
  id: string;
  taskId: string;
  ts: number;
  kind: StepKind;
  /** Human-readable, never a stack trace. */
  text: string;
  detail: unknown;
}

// ─── Approvals (Tier 3) ─────────────────────────────────────────────────────

export type ApprovalKind =
  | 'email'
  | 'calendar'
  | 'support_chat'
  | 'browser_action'
  | 'credential'
  | 'file'
  | 'shell'
  | 'canvas_submission'
  | 'mcp'
  | 'generic';

export interface EmailPayload {
  account: string;
  from: string;
  to: string[];
  cc?: string[];
  bcc?: string[];
  /** Every recipient (To, Cc and Bcc) as a bare address: what rules about recipients are checked against. */
  recipients?: string[];
  subject: string;
  body: string;
  inReplyTo?: string | null;
}

export interface CalendarPayload {
  account: string;
  calendar: string;
  action: 'create' | 'update' | 'delete';
  title: string;
  start: string; // ISO
  end: string; // ISO
  allDay?: boolean;
  location?: string;
  description?: string;
  attendees?: string[];
}

export interface SupportChatPayload {
  site: string;
  url: string;
  /** Host the chat widget itself is served from (differs from site when it's an embedded widget). */
  chatHost?: string;
  message: string;
  /** e.g. ["commitment", "sensitive:card_number", "attachment"] */
  flags: string[];
  attachment?: { documentId: string; name: string } | null;
  transcriptTail?: { author: 'agent' | 'me' | 'system'; text: string }[];
}

export interface BrowserActionPayload {
  url: string;
  action: string; // "click", "upload", "fill_credential", ...
  target: string; // human description of the element
  reason: string;
  screenshot?: string | null; // base64 jpeg of the page when gated
  /** What will be typed (browser_type). */
  text?: string;
}

export interface Approval {
  id: string;
  taskId: string | null;
  profileId: string | null;
  tool: string;
  kind: ApprovalKind;
  title: string;
  summary: string;
  /** Why this was gated (e.g. "Sends an external email"). */
  reason: string;
  /** Shape depends on `kind` (EmailPayload, CalendarPayload, SupportChatPayload, BrowserActionPayload, or free-form). */
  payload: Record<string, unknown>;
  /** Payload keys the user may edit inline before approving. */
  editableFields: string[];
  status: 'pending' | 'approved' | 'rejected' | 'expired' | 'cancelled';
  createdAt: number;
  decidedAt: number | null;
  decidedVia: 'app' | 'telegram' | null;
  note: string | null;
}

export interface ApprovalDecision {
  decision: 'approve' | 'reject';
  /** Edited payload (only editableFields are honored). */
  payload?: Record<string, unknown>;
  note?: string;
}

// ─── Browser ────────────────────────────────────────────────────────────────

export interface BrowserSession {
  id: string;
  profileId: string;
  taskId: string | null;
  url: string;
  title: string;
  controller: 'agent' | 'human' | 'idle';
  /** Whether the real Chrome window is currently on-screen. */
  windowVisible: boolean;
  createdAt: number;
  updatedAt: number;
}

export interface BrowserFrame {
  sessionId: string;
  /** base64 JPEG */
  data: string;
  /** Viewport size in CSS pixels (map pointer coordinates into this space). */
  width: number;
  height: number;
  ts: number;
}

/** modifiers bitmask: Alt=1, Ctrl=2, Meta=4, Shift=8 (CDP convention). */
export type BrowserInputEvent =
  | {
      kind: 'mouse';
      type: 'mousePressed' | 'mouseReleased' | 'mouseMoved' | 'mouseWheel';
      x: number;
      y: number;
      button?: 'left' | 'right' | 'middle' | 'none';
      clickCount?: number;
      deltaX?: number;
      deltaY?: number;
      modifiers?: number;
    }
  | { kind: 'key'; type: 'keyDown' | 'keyUp'; key: string; code: string; modifiers?: number }
  | { kind: 'text'; text: string };

// ─── Documents ──────────────────────────────────────────────────────────────

export interface ExtractedDate {
  title: string;
  date: string; // YYYY-MM-DD
  time: string | null; // HH:mm (24h) or null
  kind: 'due' | 'exam' | 'appointment' | 'event' | 'payment' | 'other';
}

export interface DocumentRecord {
  id: string;
  profileId: string;
  name: string;
  mime: string;
  size: number;
  source: 'dropzone' | 'telegram' | 'upload' | 'chat' | 'draft';
  status: 'processing' | 'ready' | 'error';
  title: string | null;
  docType: string | null;
  summary: string | null;
  facts: { label: string; value: string }[];
  dates: ExtractedDate[];
  createdAt: number;
  error: string | null;
}

// ─── Memory & rules ─────────────────────────────────────────────────────────

/**
 * preference = User Profile & Preferences (tone, contact info, working style)
 * scratchpad = Active Project Scratchpads
 * document   = Indexed Document References
 * feedback   = Standing Feedback Rules (always injected into the agent's instructions)
 */
export type MemoryKind = 'preference' | 'scratchpad' | 'document' | 'feedback';

export interface MemoryNote {
  id: string;
  /** null = global */
  profileId: string | null;
  kind: MemoryKind;
  title: string;
  body: string;
  tags: string[];
  pinned: boolean;
  sourceDocumentId: string | null;
  createdAt: number;
  updatedAt: number;
}

export interface MemoryNoteInput {
  profileId: string | null;
  kind: MemoryKind;
  title: string;
  body: string;
  tags?: string[];
  pinned?: boolean;
}

export type RuleOp =
  | 'equals'
  | 'not_equals'
  | 'contains'
  | 'not_contains'
  | 'matches'
  | 'empty'
  | 'not_empty'
  | 'lte'
  | 'gte'
  | 'in'
  | 'domain_in';

export interface RuleCondition {
  /** Clara path into the tool arguments, e.g. "attendees", "to", "url". */
  field: string;
  op: RuleOp;
  value?: string | number | string[];
}

/** Tier 2: a routine action the user pre-approved. Enforced deterministically. */
export interface CustomRule {
  id: string;
  /** null = applies to every profile */
  profileId: string | null;
  name: string;
  /** Natural-language statement shown to the user and the agent. */
  description: string;
  enabled: boolean;
  /** Tool names this rule pre-approves (a trailing "*" acts as a prefix glob). */
  tools: string[];
  conditions: RuleCondition[];
  createdAt: number;
  updatedAt: number;
  lastUsedAt: number | null;
  useCount: number;
}

export interface CustomRuleInput {
  profileId: string | null;
  name: string;
  description: string;
  enabled?: boolean;
  tools: string[];
  conditions: RuleCondition[];
}

export interface ToolInfo {
  name: string;
  description: string;
  /** Base tier before rules. */
  tier: Tier;
  /** Whether a Tier 2 rule may pre-approve it. */
  whitelistable: boolean;
  group: string;
}

// ─── Settings ───────────────────────────────────────────────────────────────

export type ProviderId = 'anthropic' | 'openai' | 'gemini' | 'local';

/** A model a provider offers, from its live model list. */
export interface ModelOption {
  id: string;
  /** Display name, e.g. "Claude Opus 5.5". Same as id when the provider has none. */
  label: string;
  /** A short note shown after the name, e.g. "9.7B · vision" or "can't use tools". */
  note?: string;
}

/** A model Ollama has (on this computer, or one it runs on ollama.com). */
export interface OllamaModel {
  name: string;
  /** Download size in bytes. */
  size: number;
  /** "9.7B" */
  params: string | null;
  tools: boolean;
  vision: boolean;
  thinking: boolean;
  /** Makes embeddings only; it can't chat. */
  embeddingOnly: boolean;
  /** Runs on ollama.com, not this computer. */
  cloud: boolean;
  /** Runs entirely on this computer's graphics card with the context Clara needs; null when that can't be told. */
  fits: boolean | null;
}

/** A model download in progress (or the last one). */
export interface OllamaPull {
  model: string;
  /** Ollama's own words: "pulling manifest", "downloading", "verifying sha256 digest", "success". */
  status: string;
  completed: number;
  total: number;
  done: boolean;
  error: string | null;
}

/** GET /api/ollama: Ollama on this computer, and whether Clara uses it. */
export interface OllamaStatus {
  /** http://127.0.0.1:11434 */
  url: string;
  /** The server is on this computer, so Clara can offer to install or start it. */
  local: boolean;
  installed: boolean;
  running: boolean;
  version: string | null;
  /** Clara's local model server is this Ollama. */
  connected: boolean;
  /** Clara's local model server is something else (LM Studio, vLLM…). */
  otherServer: boolean;
  /** The model Clara uses from it by default, when connected. */
  model: string | null;
  /** The model to start with: can use tools, runs here, fits on the graphics card. */
  suggested: string | null;
  /** The graphics card's memory in bytes, when it can be told. */
  vram: number | null;
  /** Models loaded now, and the share of each on the graphics card (the rest runs on the processor, much slower). */
  loaded: Array<{ name: string; contextLength: number; gpuShare: number }>;
  models: OllamaModel[];
  pull: OllamaPull | null;
  /** Ollama answered, but listing its models failed. */
  error: string | null;
}

/** GET /api/models/:provider[?refresh=1] */
export interface ModelList {
  provider: ProviderId;
  models: ModelOption[];
  /** Why the list is empty or stale, e.g. the key was rejected. */
  error: string | null;
}

export interface LlmProviderInfo {
  id: ProviderId;
  label: string;
  configured: boolean;
  defaultModel: string;
  /** The provider's default cheaper model. */
  fastModel: string;
  vision: boolean;
  embeddings: boolean;
  transcription: boolean;
}

export interface Settings {
  theme: 'dark' | 'light' | 'system';
  /** Autonomous heartbeat interval. */
  heartbeatMinutes: number;
  /** Master switch for proactive wake-ups (manual chat still works when off). */
  proactive: boolean;
  quietHours: { enabled: boolean; start: string; end: string }; // "22:00" / "07:00"
  telegramAlerts: 'all' | 'urgent' | 'off';
  browserWindowMode: 'offscreen' | 'minimized' | 'visible';
  llmProvider: 'auto' | ProviderId;
  /** '' = provider default */
  llmModel: string;
  /** Cheaper model for triage / summaries. '' = provider default fast model. */
  fastModel: string;
  /**
   * The provider llmModel and fastModel were picked for (set by the server when they change). They apply only to it,
   * so when Auto moves to another provider that one uses its own defaults. Unset: older settings, used as before.
   */
  modelProvider?: ProviderId | null;
  /**
   * How hard OpenAI reasoning models think on chat and tasks ('none' = off). Quick jobs (triage, summaries) use at
   * most 'low'. Other providers ignore it.
   */
  reasoningEffort: 'none' | 'low' | 'medium' | 'high';
  voiceEngine: 'webspeech' | 'whisper';
  maxConcurrentTasks: number;
  defaultProfileId: string;
  /** Alert when events on different profiles' calendars overlap (shows only times). */
  crossProfileConflicts: boolean;
  /** Nudge about sent emails that got no reply after this many days (0 = off). */
  followUpDays: number;
  /** Remind this many days before a bill is due or a subscription renews. */
  billReminderDays: number;
}

// ─── Credentials (API keys entered in the Control Center) ────────────────────

export type CredentialKey =
  | 'ANTHROPIC_API_KEY'
  | 'OPENAI_API_KEY'
  | 'GEMINI_API_KEY'
  | 'LOCAL_LLM_BASE_URL'
  | 'LOCAL_LLM_MODEL'
  | 'GOOGLE_CLIENT_ID'
  | 'GOOGLE_CLIENT_SECRET'
  | 'MS_CLIENT_ID'
  | 'MS_CLIENT_SECRET'
  | 'TELEGRAM_BOT_TOKEN'
  | 'TELEGRAM_ALLOWED_CHAT_ID'
  | 'EBAY_CLIENT_ID'
  | 'EBAY_CLIENT_SECRET';

/** Values are never sent to the UI: secrets come back masked (last 4 characters). */
export interface CredentialStatus {
  key: CredentialKey;
  label: string;
  group: 'llm' | 'google' | 'microsoft' | 'telegram' | 'ebay';
  secret: boolean;
  set: boolean;
  /** app = saved from the Control Center (OS keychain); env = from .env / the environment. */
  source: 'app' | 'env' | null;
  /** "••••abcd" for secrets, the plain value for non-secret fields (URLs, ids). */
  display: string | null;
  placeholder: string;
  help: string | null;
  helpUrl: string | null;
}

export interface CredentialTest {
  ok: boolean;
  message: string;
  /** The service said the key itself is wrong (not offline, busy or rate-limited): safe to throw away. */
  rejected?: boolean;
}

export interface CredentialSaveResult {
  credential: CredentialStatus;
  test: CredentialTest | null;
  providers: LlmProviderInfo[];
}

// ─── Misc ───────────────────────────────────────────────────────────────────

export interface Notice {
  id: string;
  level: 'info' | 'success' | 'warning' | 'urgent';
  title: string;
  body: string | null;
  taskId: string | null;
  profileId: string | null;
  createdAt: number;
}

export interface SearchResult {
  kind: 'memory' | 'document' | 'message';
  id: string;
  profileId: string | null;
  title: string;
  snippet: string;
  score: number;
}

export interface AuditEntry {
  id: number;
  ts: number;
  taskId: string | null;
  profileId: string | null;
  tool: string;
  tier: Tier;
  /** 'mode': run without asking because the chat is set to Auto-approve. */
  decision: 'auto' | 'rule' | 'mode' | 'plan' | 'approved' | 'rejected' | 'blocked' | 'error';
  ruleId: string | null;
  args: unknown;
  result: string | null;
}

export interface Bootstrap {
  status: DaemonStatus;
  profiles: Profile[];
  connectors: ConnectorStatus[];
  settings: Settings;
  providers: LlmProviderInfo[];
  /** Most recent ~150 messages of the main chat, oldest first. */
  messages: ChatMessage[];
  /** The main chat first, then sub-chats newest first. */
  chats: Chat[];
  mainChatId: string;
  /** Activities with inChat=true in the same window as `messages`, plus all activities of live tasks. */
  activities: ToolActivity[];
  plugins: PluginsSnapshot;
  tasks: Task[];
  approvals: Approval[];
  documents: DocumentRecord[];
  memory: MemoryNote[];
  rules: CustomRule[];
  tools: ToolInfo[];
  browserSessions: BrowserSession[];
  /** Secret *names* (never values) available per profile, for the Accounts view. */
  secretNames: Record<string, string[]>;
  dropzonePath: string;
  credentials: CredentialStatus[];
  workspace: Workspace;
  trackers: Trackers;
  telegram: { configured: boolean; connected: boolean; botUsername: string | null };
  /** First-run setup was finished (or this install already worked before it existed). */
  setupDone: boolean;
}

// ─── Updates, error reports, sharing ─────────────────────────────────────────

/**
 * GET /api/updates. Clara installed with git updates herself from GitHub's main branch: she checks every few hours
 * and installs when idle, going back to the old version if the new one doesn't start.
 */
export interface UpdateStatus {
  /** Installed with git from a repo she can check. */
  available: boolean;
  /** Install updates on her own when idle. */
  auto: boolean;
  /** This copy's commit, e.g. "85ae1ad · 2026-12-07". */
  version: string | null;
  branch: string | null;
  checkedAt: number | null;
  /** New commits on GitHub not installed yet. */
  behind: number;
  /** Why she won't install now (local changes, not on main, a task is running…), or null. */
  blocked: string | null;
  state: 'idle' | 'checking' | 'installing';
  lastError: string | null;
  lastUpdate: { from: string; to: string; at: number; ok: boolean; changes: string[]; error: string | null } | null;
}

/** GET /api/reports: error reports filed as issues in a private GitHub repo you share. */
export interface ReportsStatus {
  enabled: boolean;
  /** "owner/name" of the private repo. */
  repo: string | null;
  /** Who the reports say they're from. */
  name: string | null;
  tokenSet: boolean;
  recent: { at: number; title: string; url: string | null }[];
  lastError: string | null;
}

/** PUT /api/reports */
export interface ReportsInput {
  enabled?: boolean;
  repo?: string;
  name?: string;
  /** Sent only when changed; never sent back. */
  token?: string;
}

/** What a shared file (.clara-share) holds, as shown before importing it. */
export interface SharePreview {
  kind: 'plugin' | 'skill' | 'connector';
  name: string;
  title: string;
  description: string;
  from: string | null;
  createdAt: number;
  /** Files it would add (plugins and skills), with sizes. */
  files: { path: string; size: number }[];
  /** A plugin's tools, and whether each asks before running. */
  tools: { name: string; description: string; asks: boolean }[];
  /** A connector: what it runs or connects to, and the keys you'll need to fill in (values are never shared). */
  connector: { transport: 'stdio' | 'http'; command: string | null; url: string | null; catalog: string | null; keys: string[] } | null;
  /** A skill's instructions, to read before adding it. */
  text: string | null;
  /** Something with this name is already installed (importing replaces it). */
  replaces: boolean;
  warnings: string[];
}

// ─── Trackers: web watches, bills & subscriptions, packages, follow-ups ──────

export type TrackerKind = 'watch' | 'bill' | 'shipment' | 'followup';

/**
 * A page Clara checks on a schedule.
 *   change   — anything in the (focused) text changed
 *   appears  — `target` text shows up (e.g. "In stock", "Seats available")
 *   vanishes — `target` text disappears (e.g. "Sold out")
 *   price    — the price drops (below `threshold`, if set)
 */
export type WatchMode = 'change' | 'appears' | 'vanishes' | 'price';

export interface Watch {
  id: string;
  profileId: string;
  name: string;
  url: string;
  mode: WatchMode;
  /** appears/vanishes: the text; change/price: optional phrase to focus on part of the page. */
  target: string | null;
  /** price: alert at or below this amount. */
  threshold: number | null;
  intervalMinutes: number;
  /** Load in Clara's Chrome (JavaScript-heavy or signed-in pages) instead of a plain fetch. */
  useBrowser: boolean;
  enabled: boolean;
  /** Last reading: a short excerpt, or the price as text. */
  lastValue: string | null;
  lowestPrice: number | null;
  lastCheckedAt: number | null;
  lastChangedAt: number | null;
  /** When the condition last fired (appears/vanishes stay "met" until it resets). */
  triggeredAt: number | null;
  /** What changed, in a line. */
  lastChange: string | null;
  error: string | null;
  createdAt: number;
}

export interface WatchInput {
  profileId: string;
  name?: string;
  url: string;
  mode?: WatchMode;
  target?: string | null;
  threshold?: number | null;
  intervalMinutes?: number;
  useBrowser?: boolean;
  enabled?: boolean;
}

export type BillCadence = 'once' | 'weekly' | 'monthly' | 'quarterly' | 'yearly';

export interface Bill {
  id: string;
  profileId: string;
  kind: 'bill' | 'subscription';
  name: string;
  amount: number | null;
  currency: string;
  cadence: BillCadence;
  /** Next due / renewal date, local midnight (ms). */
  nextDue: number | null;
  autopay: boolean;
  status: 'active' | 'paused' | 'cancelled';
  /** Where it was found: "email", "document", "chat" or "manual". */
  source: string;
  url: string | null;
  notes: string | null;
  lastPaidAt: number | null;
  createdAt: number;
  updatedAt: number;
}

export interface BillInput {
  profileId: string;
  kind?: Bill['kind'];
  name: string;
  amount?: number | null;
  currency?: string;
  cadence?: BillCadence;
  /** YYYY-MM-DD or ms */
  nextDue?: string | number | null;
  autopay?: boolean;
  status?: Bill['status'];
  url?: string | null;
  notes?: string | null;
}

export type ShipmentStatus = 'pending' | 'in_transit' | 'out_for_delivery' | 'delivered' | 'exception' | 'unknown';

export interface Shipment {
  id: string;
  profileId: string;
  carrier: 'ups' | 'usps' | 'fedex' | 'dhl' | 'amazon' | 'other';
  trackingNumber: string | null;
  description: string;
  status: ShipmentStatus;
  statusDetail: string | null;
  /** Expected delivery, as the carrier or merchant wrote it. */
  eta: string | null;
  trackingUrl: string | null;
  source: string;
  lastCheckedAt: number | null;
  deliveredAt: number | null;
  archived: boolean;
  createdAt: number;
  updatedAt: number;
}

export interface ShipmentInput {
  profileId: string;
  carrier?: Shipment['carrier'];
  trackingNumber?: string | null;
  description?: string;
  status?: ShipmentStatus;
  statusDetail?: string | null;
  eta?: string | null;
  archived?: boolean;
}

export interface FollowUp {
  id: string;
  profileId: string;
  accountId: string;
  /** Sent message id (provider's id). */
  messageId: string;
  threadId: string | null;
  to: string;
  subject: string;
  sentAt: number;
  remindAt: number;
  status: 'waiting' | 'replied' | 'nudged' | 'dismissed';
  /** Draft id of the prepared follow-up, if Clara wrote one. */
  draftId: string | null;
  createdAt: number;
  updatedAt: number;
}

export interface Trackers {
  watches: Watch[];
  bills: Bill[];
  shipments: Shipment[];
  followups: FollowUp[];
}

// ─── WebSocket events ───────────────────────────────────────────────────────

export type ServerEvent =
  | { type: 'status'; status: DaemonStatus }
  | { type: 'profiles'; profiles: Profile[] }
  | { type: 'message'; message: ChatMessage }
  | { type: 'message.delta'; id: string; delta: string }
  /** Rewind: the listed messages are gone, and so is anything still streaming in that chat after `after`. */
  | { type: 'messages.removed'; chatId: string; ids: string[]; after: number }
  | { type: 'chat'; chat: Chat }
  | { type: 'chat.removed'; id: string }
  | { type: 'plugins'; plugins: PluginsSnapshot }
  | { type: 'plugin.tests'; run: PluginTestRun }
  | { type: 'activity'; activity: ToolActivity }
  | { type: 'task'; task: Task }
  | { type: 'task.step'; step: TaskStep }
  | { type: 'approval'; approval: Approval }
  | { type: 'document'; document: DocumentRecord }
  | { type: 'document.removed'; id: string }
  | { type: 'memory'; note: MemoryNote }
  | { type: 'memory.removed'; id: string }
  | { type: 'rule'; rule: CustomRule }
  | { type: 'rule.removed'; id: string }
  | { type: 'connector'; connector: ConnectorStatus }
  | { type: 'connector.removed'; id: string }
  | { type: 'workspace'; workspace: Workspace }
  | { type: 'settings'; settings: Settings }
  | { type: 'providers'; providers: LlmProviderInfo[] }
  | { type: 'credential'; credential: CredentialStatus }
  | { type: 'browser.session'; session: BrowserSession }
  | { type: 'browser.closed'; id: string }
  | { type: 'browser.frame'; frame: BrowserFrame }
  | { type: 'tracker'; kind: TrackerKind; item: Watch | Bill | Shipment | FollowUp }
  | { type: 'tracker.removed'; kind: TrackerKind; id: string }
  | { type: 'notice'; notice: Notice };

export type ClientEvent =
  | { type: 'browser.subscribe'; sessionId: string }
  | { type: 'browser.unsubscribe'; sessionId: string }
  | { type: 'browser.input'; sessionId: string; event: BrowserInputEvent }
  | { type: 'ping' };

// ─── Plugins ────────────────────────────────────────────────────────────────

/** never = runs without asking; ask = asks first (a custom rule can pre-approve); always = asks every time. */
export type PluginApproval = 'never' | 'ask' | 'always';

/** off = not turned on; on = running; changed = files changed since it was turned on (review again); invalid = has errors. */
export type PluginStatus = 'off' | 'on' | 'changed' | 'invalid';

export interface PluginToolInfo {
  name: string;
  /** The name the model calls it by. */
  toolName: string;
  title: string;
  description: string;
  approval: PluginApproval;
}

export interface PluginSkillInfo {
  name: string;
  description: string;
  file: string;
}

export interface PluginSecretInfo {
  key: string;
  label: string;
  help: string | null;
  url: string | null;
  optional: boolean;
  /** A value is saved (values never reach the UI). */
  set: boolean;
}

export interface PluginInfo {
  name: string;
  dirName: string;
  title: string;
  version: string;
  description: string;
  author: string | null;
  folder: string;
  status: PluginStatus;
  errors: string[];
  warnings: string[];
  tools: PluginToolInfo[];
  skills: PluginSkillInfo[];
  secrets: PluginSecretInfo[];
  /** Hosts the plugin says it talks to (shown, not enforced). */
  network: string[];
  hasCode: boolean;
  /** The "my-skills" plugin, edited in the app. */
  editable: boolean;
  /** Required secrets still empty: its tools stay hidden from Clara until they're set. */
  missingSecrets: string[];
  lastError: string | null;
  /** Test files in its tests folder (run them from the Plugins page). */
  tests: number;
}

export interface PluginsSnapshot {
  /** The plugins folder. */
  dir: string;
  /** Its README.md: the guide for people and coding agents. */
  guide: string;
  plugins: PluginInfo[];
  /** "Coding agents can run tests" is on: clara-dev.mjs may start test runs. */
  devTests: boolean;
}

// ─── Plugin tests (simulated runs of a plugin's skills) ─────────────────────

/** A test file in a plugin's tests folder. */
export interface PluginTestInfo {
  /** File name without .json. */
  name: string;
  description: string;
  request: string;
  /** Problems with the file; a test with errors can't run. */
  errors: string[];
}

export interface PluginTestStep {
  tool: string;
  args: Record<string, unknown>;
  /** What the tool returned (shortened). */
  result: string;
  error: boolean;
  /** The real tool would have asked the user first; what the test decided. */
  approval: 'approved' | 'rejected' | null;
  /** Answered from the test file instead of running (everything except the sandbox browser and "realTools"). */
  simulated: boolean;
  /** The page element it acted on (browser tools with a ref), e.g. 'button "Place order"'. */
  element?: string | null;
}

/** A request the test's pages answered: from the sandbox browser, or from the plugin's own code ("realTools"). */
export interface PluginTestRequest {
  method: string;
  url: string;
  /** The request body as text (shortened), if it had one. */
  body: string | null;
  from: 'browser' | 'plugin';
  /** What the test answered (404 when nothing in "pages" matched). */
  status: number;
}

export interface PluginTestCheck {
  label: string;
  passed: boolean;
  detail: string | null;
}

export interface PluginTestResult {
  plugin: string;
  test: string;
  passed: boolean;
  /** Why the run itself failed (bad file, model error, too many steps). */
  error: string | null;
  checks: PluginTestCheck[];
  steps: PluginTestStep[];
  /** Clara's final reply. */
  reply: string;
  /** Where the sandbox tab ended up. */
  url: string | null;
  /** Requests the test's pages answered, in order (at most 300). */
  requests?: PluginTestRequest[];
  /** What the plugin's code logged while its tools ran for real ("realTools"). */
  pluginLogs?: string[];
  model: string | null;
  usage: { input: number; output: number };
  startedAt: number;
  durationMs: number;
}

export interface PluginTestRun {
  plugin: string;
  running: boolean;
  /** The test running now. */
  current: string | null;
  /** The tests this run is for, in order. */
  planned: string[];
  /** Results so far, in run order. */
  results: PluginTestResult[];
  startedAt: number;
  finishedAt: number | null;
}

/** GET /api/plugins/:name/tests */
export interface PluginTestsSnapshot {
  plugin: string;
  tests: PluginTestInfo[];
  /** The current or most recent run. */
  run: PluginTestRun | null;
  /** Each test's most recent result, from whichever run it was in. */
  latest: PluginTestResult[];
}

export interface SkillInput {
  name: string;
  description: string;
  instructions: string;
}

export interface SkillSource extends SkillInput {
  plugin: string;
}

/** What you can put in an invite for your partner (only what this Clara has). */
export interface InviteOptions {
  from: string | null;
  /** AI keys set here, by key name, with the provider's name. */
  ai: { key: 'ANTHROPIC_API_KEY' | 'OPENAI_API_KEY' | 'GEMINI_API_KEY'; label: string; set: boolean }[];
  google: boolean;
  microsoft: boolean;
  /** Error reports: the repo, or why they can't go in the invite. */
  reports: { repo: string | null; usable: boolean; why: string | null };
  profiles: { id: string; name: string; description: string | null }[];
  items: { kind: 'plugin' | 'skill' | 'connector'; name: string; title: string; plugin?: string }[];
  accounts: { id: string; type: string; email: string | null; profile: string }[];
  /** The line your partner pastes to install Clara. */
  installLine: string;
}

export interface InviteRequest {
  to: string;
  from: string;
  /** "mine": a copy of the key set here; "new": a key made for them (`key`); "none". */
  ai: { mode: 'mine' | 'new' | 'none'; key?: string; which?: string };
  google: boolean;
  microsoft: boolean;
  reports: boolean;
  profiles: string[];
  notes: string | null;
  notesProfile: string | null;
  items: { kind: 'plugin' | 'skill' | 'connector'; name: string; plugin?: string }[];
  accounts: string[];
}

/** What an invite will set up, shown before it's used. */
export interface InvitePreview {
  from: string;
  to: string;
  createdAt: number;
  /** The AI provider whose key it brings, and whether you already have one (yours is kept). */
  ai: string | null;
  aiKept: boolean;
  google: boolean;
  microsoft: boolean;
  reports: string | null;
  profiles: string[];
  notes: boolean;
  items: SharePreview[];
  accounts: { type: string; email: string | null; profile: string }[];
  /** The file's name, when Clara found it in Downloads, Desktop or Documents. */
  file: string | null;
}

export interface InviteResult {
  done: string[];
  warnings: string[];
}

/** After an invite: the accounts and catalog connectors your partner uses, to suggest in setup. */
export interface InviteSuggestions {
  from: string | null;
  accounts: { type: string; email: string | null; profile: string }[];
  catalog: string[];
  /** The invite file was found on disk and is still there (it has keys in it). */
  fileLeft: boolean;
}
