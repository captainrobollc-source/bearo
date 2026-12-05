import type { ApprovalKind, ChatMode, StepKind, Tier, ToolInfo } from '@dot/shared';
import type { JsonSchema, Part, ToolSpec } from '../llm/types.js';
import type { TaskRecord } from '../store/tasks.js';
import type { Session } from '../browser/manager.js';

export interface ToolContext {
  task: TaskRecord;
  /** Profiles this task may touch (isolation boundary). */
  profiles: string[];
  /** Primary profile for single-profile actions. */
  profile: string;
  signal: AbortSignal;
  activityId: string;
  /** Append a human-readable step to the task timeline. */
  step(text: string, kind?: StepKind, detail?: unknown): void;
  /** Live-update the pill summary (e.g. "Waiting for agent • 1m 40s"). */
  progress(summary: string): void;
  /** Bind a browser session to the task/pill. */
  setBrowserSession(id: string): void;
  /** Plugin tests: new tabs come from the test's offline browser, never the real Chrome. */
  sandbox?: { open(): Promise<Session> };
  /**
   * The permission mode of the chat this task reports to, read when the call started (default 'normal'). Gates may
   * look closer in 'ask' and 'readonly' (e.g. a click on any button that isn't plain navigation).
   */
  chatMode?: ChatMode;
}

export interface Gate {
  kind: ApprovalKind;
  title: string;
  summary: string;
  /** Why this needs a human (shown on the approval card). */
  reason: string;
  /** What the user sees (and may edit). */
  payload: Record<string, unknown>;
  editable: string[];
  /** Can a Tier 2 custom rule pre-approve this? (money, sensitive data, deletion: never) */
  whitelistable: boolean;
  /** Profile the action belongs to (rules are matched against it). */
  profileId?: string;
  /**
   * The exact arguments to keep with the approval and run with, when the gate fixes them (e.g. the full text the
   * user is shown). Defaults to the arguments the model passed.
   */
  args?: Args;
}

export type Control =
  | { type: 'sleep'; wakeAt: number; reason: string }
  | { type: 'complete'; summary: string }
  | { type: 'wait_human'; question: string; messageId: string | null }
  | { type: 'wait_takeover'; sessionId: string; reason: string };

export interface ToolResult {
  content: string | Part[];
  /** Short pill summary, e.g. "2 upcoming deadlines". */
  summary?: string;
  /** Structured output for the expanded pill. */
  data?: unknown;
  isError?: boolean;
  control?: Control;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type Args = Record<string, any>;

export interface ToolDef<A extends Args = Args> {
  name: string;
  group: string;
  description: string;
  parameters: JsonSchema;
  /** 1 = read-only / internal (auto). 3 = gated: `gate()` describes the approval. */
  tier: 1 | 3;
  /** Default for tier 3 tools without a custom gate. */
  whitelistable?: boolean;
  /** Show the pill in the chat stream: true, false, or only for foreground (chat) turns. */
  inChat?: boolean | 'foreground';
  /** Only offered to background tasks / foreground turns. */
  scope?: 'background' | 'foreground';
  title(args: A): string;
  /** Tier 1 tools may escalate by returning a Gate; tier 3 tools describe their approval. */
  gate?(args: A, ctx: ToolContext): Promise<Gate | null> | Gate | null;
  run(args: A, ctx: ToolContext): Promise<ToolResult>;
  /** Map an approval payload the user edited back onto the tool args (default: copy editable keys). */
  applyEdits?(args: Args, payload: Record<string, unknown>): Args;
  available?(profiles: string[], task: TaskRecord): boolean;
}

const registry = new Map<string, ToolDef>();

export function register(...defs: ToolDef[]) {
  for (const d of defs) registry.set(d.name, d as ToolDef);
}

export function unregisterPrefix(prefix: string) {
  for (const k of [...registry.keys()]) if (k.startsWith(prefix)) registry.delete(k);
}

export function getTool(name: string): ToolDef | undefined {
  return registry.get(name);
}

export function allTools(): ToolDef[] {
  return [...registry.values()];
}

const namePattern = (pattern: string, name: string) => (pattern.endsWith('*') ? name.startsWith(pattern.slice(0, -1)) : pattern === name);

/** Does the task's own tool list (RunnerState.allowedTools / deniedTools) let it use this tool? */
export function permittedFor(task: TaskRecord, name: string): boolean {
  const { allowedTools, deniedTools } = task.state ?? {};
  if (deniedTools?.some((p) => namePattern(p, name))) return false;
  if (allowedTools && !allowedTools.some((p) => namePattern(p, name))) return false;
  return true;
}

export function toolsFor(task: TaskRecord): ToolDef[] {
  return allTools().filter((t) => {
    if (!permittedFor(task, t.name)) return false;
    if (t.scope === 'background' && task.foreground) return false;
    if (t.scope === 'foreground' && !task.foreground) return false;
    try {
      return t.available ? t.available(task.profileIds, task) : true;
    } catch {
      return false;
    }
  });
}

export function specs(defs: ToolDef[]): ToolSpec[] {
  return defs.map((d) => ({ name: d.name, description: d.description, parameters: d.parameters }));
}

export function toolInfo(): ToolInfo[] {
  return allTools()
    .map((t) => ({
      name: t.name,
      description: t.description.split('\n')[0]!.slice(0, 200),
      tier: t.tier as Tier,
      whitelistable: t.tier === 3 ? t.whitelistable !== false : !!t.gate,
      group: t.group,
    }))
    .sort((a, b) => a.group.localeCompare(b.group) || a.name.localeCompare(b.name));
}

/** JSON-schema helpers to keep tool definitions terse. */
export const S = {
  obj(properties: Record<string, unknown>, required: string[] = []): JsonSchema {
    return { type: 'object', properties, required, additionalProperties: false };
  },
  str: (description: string, extra: Record<string, unknown> = {}) => ({ type: 'string', description, ...extra }),
  num: (description: string, extra: Record<string, unknown> = {}) => ({ type: 'number', description, ...extra }),
  bool: (description: string) => ({ type: 'boolean', description }),
  enum: (values: string[], description: string) => ({ type: 'string', enum: values, description }),
  arr: (items: unknown, description: string) => ({ type: 'array', items, description }),
};

export function ok(content: string, summary?: string, data?: unknown): ToolResult {
  return { content, summary, data };
}

export function fail(content: string, summary?: string): ToolResult {
  return { content, summary: summary ?? 'Failed', isError: true };
}
