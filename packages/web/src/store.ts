import { create } from 'zustand';
import type {
  Approval,
  Bootstrap,
  BrowserSession,
  Chat,
  ChatMessage,
  ConnectorStatus,
  CredentialStatus,
  CustomRule,
  DaemonStatus,
  DocumentRecord,
  LlmProviderInfo,
  MemoryNote,
  Notice,
  PluginsSnapshot,
  PluginTestRun,
  Profile,
  ServerEvent,
  Settings,
  Task,
  TaskStep,
  ToolActivity,
  ToolInfo,
  Workspace,
  Bill,
  FollowUp,
  Shipment,
  TrackerKind,
  Trackers,
  Watch,
} from '@dot/shared';
import { frameBus } from './lib/frameBus';

type Dict<T> = Record<string, T>;

export interface TrackerState {
  watch: Dict<Watch>;
  bill: Dict<Bill>;
  shipment: Dict<Shipment>;
  followup: Dict<FollowUp>;
}

type TrackerItem = Watch | Bill | Shipment | FollowUp;

const emptyTrackers = (): TrackerState => ({ watch: {}, bill: {}, shipment: {}, followup: {} });

export interface DotState {
  ready: boolean;
  bootError: string | null;
  connection: 'connecting' | 'open' | 'reconnecting';
  status: DaemonStatus | null;
  profiles: Profile[];
  connectors: Dict<ConnectorStatus>;
  settings: Settings | null;
  providers: LlmProviderInfo[];
  /** API keys / bot token entered in Settings (masked; values never reach the UI). */
  credentials: CredentialStatus[];
  messages: Dict<ChatMessage>;
  activities: Dict<ToolActivity>;
  tasks: Dict<Task>;
  steps: Dict<TaskStep[]>;
  approvals: Dict<Approval>;
  documents: Dict<DocumentRecord>;
  memory: Dict<MemoryNote>;
  rules: Dict<CustomRule>;
  tools: ToolInfo[];
  sessions: Dict<BrowserSession>;
  notices: Notice[];
  secretNames: Record<string, string[]>;
  /** Profiles, connections, saved logins and MCP servers managed on the Connections page. */
  workspace: Workspace;
  trackers: TrackerState;
  dropzonePath: string;
  telegram: Bootstrap['telegram'];
  /** First-run setup finished (true until the bootstrap says otherwise, so it never flashes up). */
  setupDone: boolean;
  /** The main chat and any sub-chats. */
  chats: Dict<Chat>;
  mainChatId: string;
  /** Per chat: whether older messages may exist. Missing = that chat's history isn't loaded yet. */
  moreHistory: Dict<boolean>;
  /** Set between POST /api/chat and the end of that chat's reply. chatId is NEW_CHAT until the server names the chat. */
  chatPending: { chatId: string; since: number } | null;
  /** Plugins and skills (the Plugins page). */
  plugins: PluginsSnapshot | null;
  /** Latest plugin test run per plugin (live while it runs). */
  pluginTests: Dict<PluginTestRun>;
}

/** Route id of a sub-chat that doesn't exist until its first message is sent. */
export const NEW_CHAT = 'new';
/** Must match FRESH_START in the daemon (store/chats.ts). */
export const FRESH_START = 'Fresh start — Clara won’t use anything above this line.';

export const useDot = create<DotState>(() => ({
  ready: false,
  bootError: null,
  connection: 'connecting',
  status: null,
  profiles: [],
  connectors: {},
  settings: null,
  providers: [],
  credentials: [],
  messages: {},
  activities: {},
  tasks: {},
  steps: {},
  approvals: {},
  documents: {},
  memory: {},
  rules: {},
  tools: [],
  sessions: {},
  notices: [],
  secretNames: {},
  workspace: { profiles: [], accounts: [], logins: {}, mcpServers: [] },
  trackers: emptyTrackers(),
  dropzonePath: '',
  telegram: { configured: false, connected: false, botUsername: null },
  setupDone: true,
  chats: {},
  mainChatId: 'main',
  moreHistory: {},
  chatPending: null,
  plugins: null,
  pluginTests: {},
}));

const byId = <T extends { id: string }>(items: T[]): Dict<T> => {
  const out: Dict<T> = {};
  for (const it of items) out[it.id] = it;
  return out;
};

const set = useDot.setState;
const get = useDot.getState;

/** Hydrate from /api/bootstrap. Chat history is merged so older pages survive a reconnect. */
export function hydrate(b: Bootstrap) {
  const prev = get();
  const messages = { ...prev.messages };
  for (const m of b.messages) messages[m.id] = m;
  const chats = byId(b.chats ?? []);
  // Drop optimistic echoes that the server already has, and messages of chats deleted while we were away.
  for (const [id, m] of Object.entries(messages)) if (id.startsWith('local-') || (b.chats && !chats[m.chatId])) delete messages[id];
  const activities = { ...prev.activities };
  for (const a of b.activities) activities[a.id] = a;
  set({
    ready: true,
    bootError: null,
    status: b.status,
    profiles: b.profiles,
    connectors: byId(b.connectors),
    settings: b.settings,
    providers: b.providers,
    credentials: b.credentials ?? [],
    messages,
    activities,
    tasks: byId(b.tasks),
    // Live test runs come back as events; after a reconnect (maybe a restart) the Tests window re-reads them.
    pluginTests: {},
    approvals: byId(b.approvals),
    documents: byId(b.documents),
    memory: byId(b.memory),
    rules: byId(b.rules),
    tools: b.tools,
    sessions: byId(b.browserSessions),
    secretNames: b.secretNames,
    workspace: b.workspace ?? { profiles: b.profiles, accounts: [], logins: {}, mcpServers: [] },
    trackers: trackersFrom(b.trackers),
    dropzonePath: b.dropzonePath,
    telegram: b.telegram,
    setupDone: b.setupDone ?? true,
    chats,
    plugins: b.plugins ?? null,
    mainChatId: b.mainChatId ?? 'main',
    // A reconnect reloads only the main chat; other chats reload when opened again.
    moreHistory: { [b.mainChatId ?? 'main']: prev.moreHistory[b.mainChatId ?? 'main'] ?? b.messages.length >= 100 },
  });
}

function trackersFrom(t: Trackers | undefined): TrackerState {
  if (!t) return emptyTrackers();
  return { watch: byId(t.watches), bill: byId(t.bills), shipment: byId(t.shipments), followup: byId(t.followups) };
}

function upsertTracker(kind: TrackerKind, item: TrackerItem) {
  set((s) => ({ trackers: { ...s.trackers, [kind]: { ...s.trackers[kind], [item.id]: item } } }));
}

function removeTracker(kind: TrackerKind, id: string) {
  set((s) => {
    const next = { ...s.trackers[kind] } as Dict<TrackerItem>;
    delete next[id];
    return { trackers: { ...s.trackers, [kind]: next } };
  });
}

function upsert<K extends 'messages' | 'activities' | 'tasks' | 'approvals' | 'documents' | 'memory' | 'rules' | 'sessions' | 'connectors'>(
  key: K,
  item: DotState[K][string],
) {
  set((s) => ({ [key]: { ...s[key], [(item as { id: string }).id]: item } }) as Partial<DotState>);
}

function remove(key: 'documents' | 'memory' | 'rules' | 'sessions' | 'approvals' | 'messages', id: string) {
  set((s) => {
    const next = { ...s[key] } as Dict<unknown>;
    delete next[id];
    return { [key]: next } as Partial<DotState>;
  });
}

export function applyEvent(e: ServerEvent) {
  switch (e.type) {
    case 'status':
      set((s) => {
        let chatPending = s.chatPending;
        // The turn finished (or was so quick we only saw "idle"): stop showing the busy state.
        if (chatPending && !e.status.foregroundBusy && (s.status?.foregroundBusy || Date.now() - chatPending.since > 4000)) {
          chatPending = null;
        }
        return { status: e.status, chatPending };
      });
      break;
    case 'profiles':
      set({ profiles: e.profiles });
      break;
    case 'message': {
      const m = e.message;
      set((s) => {
        const messages = { ...s.messages, [m.id]: m };
        // Reconcile optimistic user echo.
        if (m.role === 'user') {
          for (const [id, msg] of Object.entries(messages)) {
            if (id.startsWith('local-') && msg.text.trim() === m.text.trim()) {
              delete messages[id];
              break;
            }
          }
        }
        let chatPending = s.chatPending;
        if (
          chatPending &&
          (chatPending.chatId === m.chatId || chatPending.chatId === NEW_CHAT) &&
          m.role !== 'user' &&
          m.taskId === null &&
          !m.streaming &&
          m.createdAt >= chatPending.since - 2000
        ) {
          chatPending = null;
        }
        return { messages, chatPending };
      });
      break;
    }
    case 'messages.removed':
      // A rewind: the listed messages, plus a reply that was still streaming in that chat.
      set((s) => {
        const gone = new Set(e.ids);
        const messages: Dict<ChatMessage> = {};
        for (const [id, m] of Object.entries(s.messages)) {
          if (gone.has(id) || (m.chatId === e.chatId && m.streaming && m.createdAt > e.after)) continue;
          messages[id] = m;
        }
        return { messages, chatPending: s.chatPending?.chatId === e.chatId ? null : s.chatPending };
      });
      break;
    case 'chat':
      set((s) => ({ chats: { ...s.chats, [e.chat.id]: e.chat } }));
      break;
    case 'plugins':
      set({ plugins: e.plugins });
      break;
    case 'plugin.tests':
      set((s) => ({ pluginTests: { ...s.pluginTests, [e.run.plugin]: e.run } }));
      break;
    case 'chat.removed':
      set((s) => {
        const chats = { ...s.chats };
        delete chats[e.id];
        const messages: Dict<ChatMessage> = {};
        for (const [id, m] of Object.entries(s.messages)) if (m.chatId !== e.id) messages[id] = m;
        const moreHistory = { ...s.moreHistory };
        delete moreHistory[e.id];
        return { chats, messages, moreHistory, chatPending: s.chatPending?.chatId === e.id ? null : s.chatPending };
      });
      break;
    case 'message.delta':
      set((s) => {
        const m = s.messages[e.id];
        if (!m) return {};
        return { messages: { ...s.messages, [e.id]: { ...m, text: m.text + e.delta } } };
      });
      break;
    case 'activity':
      upsert('activities', e.activity);
      break;
    case 'task':
      upsert('tasks', e.task);
      break;
    case 'task.step':
      set((s) => {
        const list = s.steps[e.step.taskId];
        if (!list) return {};
        if (list.some((x) => x.id === e.step.id)) return {};
        return { steps: { ...s.steps, [e.step.taskId]: [...list, e.step] } };
      });
      break;
    case 'approval':
      upsert('approvals', e.approval);
      break;
    case 'document':
      upsert('documents', e.document);
      break;
    case 'document.removed':
      remove('documents', e.id);
      break;
    case 'memory':
      upsert('memory', e.note);
      break;
    case 'memory.removed':
      remove('memory', e.id);
      break;
    case 'rule':
      upsert('rules', e.rule);
      break;
    case 'rule.removed':
      remove('rules', e.id);
      break;
    case 'connector':
      upsert('connectors', e.connector);
      if (e.connector.id === 'telegram') {
        const c = e.connector;
        set({
          telegram: {
            configured: c.state !== 'disabled',
            connected: c.state === 'connected',
            botUsername: c.label.startsWith('@') ? c.label.slice(1) : null,
          },
        });
      }
      break;
    case 'connector.removed':
      set((s) => {
        const connectors = { ...s.connectors };
        delete connectors[e.id];
        return { connectors };
      });
      break;
    case 'workspace':
      store.setWorkspace(e.workspace);
      break;
    case 'tracker':
      upsertTracker(e.kind, e.item);
      break;
    case 'tracker.removed':
      removeTracker(e.kind, e.id);
      break;
    case 'settings':
      set({ settings: e.settings });
      break;
    case 'providers':
      set({ providers: e.providers });
      break;
    case 'credential':
      store.setCredential(e.credential);
      break;
    case 'browser.session':
      upsert('sessions', e.session);
      break;
    case 'browser.closed':
      remove('sessions', e.id);
      frameBus.forget(e.id);
      break;
    case 'browser.frame':
      frameBus.emit(e.frame);
      break;
    case 'notice':
      pushNotice(e.notice);
      break;
  }
}

// ─── Local helpers / actions ────────────────────────────────────────────────

export function pushNotice(n: Notice) {
  set((s) => ({ notices: [...s.notices.filter((x) => x.id !== n.id), n].slice(-6) }));
}

export function localNotice(level: Notice['level'], title: string, body: string | null = null) {
  pushNotice({
    id: `local-${Math.random().toString(36).slice(2)}`,
    level,
    title,
    body,
    taskId: null,
    profileId: null,
    createdAt: Date.now(),
  });
}

export function dismissNotice(id: string) {
  set((s) => ({ notices: s.notices.filter((n) => n.id !== id) }));
}

export function addLocalMessage(m: ChatMessage) {
  set((s) => ({ messages: { ...s.messages, [m.id]: m } }));
}

export function replaceLocalMessage(localId: string, m: ChatMessage) {
  set((s) => {
    const messages = { ...s.messages };
    delete messages[localId];
    messages[m.id] = m;
    return { messages };
  });
}

export function removeMessage(id: string) {
  remove('messages', id);
}

export function setChatPending(p: { chatId: string; since: number } | null) {
  set({ chatPending: p });
}

/** A page of one chat's history. `older` = a page scrolled back to (otherwise the latest page, which keeps an earlier "more" flag). */
export function mergeHistory(chatId: string, messages: ChatMessage[], activities: ToolActivity[], limit: number, older: boolean) {
  set((s) => {
    const m = { ...s.messages };
    for (const x of messages) m[x.id] = x;
    const a = { ...s.activities };
    for (const x of activities) a[x.id] = x;
    const full = messages.length >= limit;
    const more = older ? full : (s.moreHistory[chatId] ?? false) || full;
    return { messages: m, activities: a, moreHistory: { ...s.moreHistory, [chatId]: more } };
  });
}

export function upsertChat(c: Chat) {
  set((s) => ({ chats: { ...s.chats, [c.id]: c } }));
}

/** A chat is busy while its message is being sent, its turn is running, or its reply is streaming. */
export function chatBusy(s: DotState, chatId: string): boolean {
  if (s.chatPending?.chatId === chatId) return true;
  for (const id in s.messages) {
    const m = s.messages[id]!;
    if (m.streaming && m.taskId === null && m.role === 'assistant' && m.chatId === chatId) return true;
  }
  if (!s.status?.foregroundBusy) return false;
  for (const id in s.tasks) {
    const t = s.tasks[id]!;
    if (t.foreground && t.chatId === chatId && t.status === 'running') return true;
  }
  return false;
}

/** Chats for lists: the main chat first, then sub-chats with the newest activity first. */
export function sortedChats(chats: Dict<Chat>): Chat[] {
  return Object.values(chats).sort((a, b) => Number(b.main) - Number(a.main) || b.updatedAt - a.updatedAt);
}

export function setSteps(taskId: string, steps: TaskStep[]) {
  set((s) => {
    const live = s.steps[taskId] ?? [];
    const seen = new Set(steps.map((x) => x.id));
    const merged = [...steps, ...live.filter((x) => !seen.has(x.id))].sort((a, b) => a.ts - b.ts);
    return { steps: { ...s.steps, [taskId]: merged } };
  });
}

export const store = {
  upsertApproval: (a: Approval) => upsert('approvals', a),
  upsertTask: (t: Task) => upsert('tasks', t),
  upsertMemory: (n: MemoryNote) => upsert('memory', n),
  removeMemory: (id: string) => remove('memory', id),
  upsertRule: (r: CustomRule) => upsert('rules', r),
  removeRule: (id: string) => remove('rules', id),
  upsertDocument: (d: DocumentRecord) => upsert('documents', d),
  removeDocument: (id: string) => remove('documents', id),
  upsertSession: (b: BrowserSession) => upsert('sessions', b),
  upsertConnector: (c: ConnectorStatus) => upsert('connectors', c),
  setSettings: (st: Settings) => set({ settings: st }),
  setStatus: (st: DaemonStatus) => set({ status: st }),
  setSetupDone: (done: boolean) => set({ setupDone: done }),
  upsertTracker,
  removeTracker,
  setTrackers: (t: Trackers) => set({ trackers: trackersFrom(t) }),
  setProviders: (providers: LlmProviderInfo[]) => set({ providers }),
  setWorkspace: (w: Workspace) =>
    set({
      workspace: w,
      profiles: w.profiles,
      secretNames: Object.fromEntries(Object.entries(w.logins).map(([k, v]) => [k, v.map((l) => l.name)])),
    }),
  setCredential: (c: CredentialStatus) =>
    set((s) => {
      const i = s.credentials.findIndex((x) => x.key === c.key);
      const credentials = [...s.credentials];
      if (i >= 0) credentials[i] = c;
      else credentials.push(c);
      return { credentials };
    }),
};

// ─── Selectors ──────────────────────────────────────────────────────────────

export const LIVE_TASK: Task['status'][] = [
  'running',
  'waiting_approval',
  'waiting_human',
  'takeover',
  'sleeping',
  'queued',
  'paused',
];

export function profileById(profiles: Profile[], id: string | null | undefined): Profile | undefined {
  return id ? profiles.find((p) => p.id === id) : undefined;
}
