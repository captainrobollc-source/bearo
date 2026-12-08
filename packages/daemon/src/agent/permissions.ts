import type { ChatMode, CustomRule, RuleCondition } from '@dot/shared';
import { getPath, hostMatches, hostOf, luhn } from '../core/util.js';
import { rules } from '../store/misc.js';
import type { TaskRecord } from '../store/tasks.js';
import type { Args, Gate, ToolContext, ToolDef } from './tools.js';

/** How long an approved outreach plan lasts (tools/outreach.ts). */
export const PLAN_TTL_MS = 6 * 60 * 60_000;

/**
 * 3-tier permission engine.
 *   Tier 1  auto-execute   read-only / internal actions
 *   Tier 2  rule-based     a gated action that matches an enabled Custom Rule
 *   Tier 3  approval gate  everything else that is gated: pause the task and ask
 *
 * A chat's permission mode (set by the user, see ChatMode) shifts the line for tasks in that chat:
 *   readonly  every gated action is refused (no card), and so are the CHANGES below
 *   ask       Custom Rules don't apply, and the CHANGES below ask too
 *   normal    as above
 *   auto      a gated action a Custom Rule could pre-approve runs without asking; one no rule may pre-approve
 *             (money, sensitive data, agreeing, deleting/overwriting, shell commands, always-ask tools) still asks
 *
 * Enforcement is deterministic code, never an LLM judgement: rules match on
 * tool names + structured conditions over the action's arguments/payload.
 */

export type Decision =
  | { kind: 'auto'; tier: 1 }
  | { kind: 'rule'; tier: 2; rule: CustomRule; gate: Gate }
  /** Run without asking because the chat is set to Auto-approve. */
  | { kind: 'mode'; tier: 2; gate: Gate }
  /** Run without asking: a form step on a site in the outreach plan the user approved for this task. */
  | { kind: 'plan'; tier: 2; gate: Gate }
  | { kind: 'approval'; tier: 3; gate: Gate }
  /** Not run: the chat is Read-only. `tier` is what it would have been. */
  | { kind: 'refused'; tier: 1 | 3; reason: string };

/**
 * Built-in tools that run without asking in the usual mode but still save, create or change something (notes,
 * files, drafts, trackers, calendar entries, other tasks). Read-only chats refuse them; Ask-first chats ask first.
 * Plugin and connector tools that run without asking are declared read-only by their maker, so they aren't listed.
 */
export const CHANGES: ReadonlySet<string> = new Set([
  'memory_write',
  'memory_update',
  'file_create',
  'file_edit',
  'save_draft',
  'email_draft',
  'drive_create_doc',
  'sheets_create',
  'calendar_create_event',
  'bill_track',
  'bill_update',
  'package_track',
  'followup_dismiss',
  'watch_create',
  'watch_remove',
  'assignment_start',
  'cancel_task',
]);

export const MODE_LABEL: Record<ChatMode, string> = { readonly: 'Read-only', ask: 'Ask first', normal: 'Normal', auto: 'Auto-approve' };

const readonlyRefusal = (what: string) =>
  `Not done: this chat is set to Read-only, so ${what} is off. Nothing was changed. Tell the user what you would do, and that they can change this chat's mode (next to the message box) if they want it done.`;

export function defaultGate(tool: ToolDef, args: Args, ctx: ToolContext): Gate {
  return {
    kind: 'generic',
    title: tool.title(args),
    summary: tool.description.split('\n')[0]!,
    reason: 'This action changes something outside Clara.',
    payload: { ...args },
    editable: [],
    whitelistable: tool.whitelistable !== false,
    profileId: ctx.profile,
  };
}

export async function authorize(tool: ToolDef, args: Args, ctx: ToolContext): Promise<Decision> {
  const mode: ChatMode = ctx.chatMode ?? 'normal';
  // Read-only: a gated tool is refused before its gate runs (a gate can read files or take screenshots).
  if (mode === 'readonly' && tool.tier === 3) return { kind: 'refused', tier: 3, reason: readonlyRefusal('anything that needs approval') };
  let gate = tool.gate ? await tool.gate(args, ctx) : null;
  if (tool.tier === 3 && !gate) gate = defaultGate(tool, args, ctx);
  if (!gate) {
    if (!CHANGES.has(tool.name)) return { kind: 'auto', tier: 1 };
    if (mode === 'readonly') return { kind: 'refused', tier: 1, reason: readonlyRefusal('saving or changing anything (notes, files, drafts, trackers, calendar, tasks)') };
    if (mode === 'ask') return { kind: 'approval', tier: 3, gate: { ...defaultGate(tool, args, ctx), reason: ASK_FIRST_REASON, whitelistable: false } };
    return { kind: 'auto', tier: 1 };
  }
  if (mode === 'readonly') return { kind: 'refused', tier: 3, reason: readonlyRefusal('anything that needs approval') };
  // Ask first: no Custom Rule skips the card.
  if (mode === 'ask') return { kind: 'approval', tier: 3, gate };
  if (gate.whitelistable) {
    // Only arguments the tool declares count: the model can't satisfy a rule by inventing extra fields.
    const declared = Object.keys((tool.parameters as { properties?: Record<string, unknown> }).properties ?? {});
    const known = Object.fromEntries(Object.entries(args).filter(([k]) => declared.includes(k)));
    const rule = matchRule(tool.name, { ...known, ...gate.payload }, gate.profileId ?? ctx.profile);
    if (rule) return { kind: 'rule', tier: 2, rule, gate };
    if (mode === 'auto') return { kind: 'mode', tier: 2, gate };
    if (planCovers(ctx.task, gate)) return { kind: 'plan', tier: 2, gate };
  }
  return { kind: 'approval', tier: 3, gate };
}

/**
 * Is this gated action a browser step on a site in the outreach plan the user approved for this task (plan_outreach)?
 * Only browser clicks, typing and key presses there: never a saved login, an email, a file or anything else, and only
 * what a rule could pre-approve (the caller checks whitelistable).
 */
export function planCovers(task: TaskRecord | undefined, gate: Gate): boolean {
  const plan = task?.state?.plan;
  if (!plan || gate.kind !== 'browser_action') return false;
  if (!(Date.now() - plan.approvedAt < PLAN_TTL_MS)) return false;
  const host = hostOf(String(gate.payload?.url ?? ''));
  return !!host && hostMatches(host, plan.hosts);
}

export const ASK_FIRST_REASON = 'This chat is set to Ask first, so Clara checks with you before changing anything.';

function toolMatches(pattern: string, name: string) {
  return pattern.endsWith('*') ? name.startsWith(pattern.slice(0, -1)) : pattern === name;
}

export function matchRule(toolName: string, subject: Record<string, unknown>, profileId: string): CustomRule | null {
  for (const r of rules.list()) {
    if (!r.enabled) continue;
    if (r.profileId && r.profileId !== profileId) continue;
    if (!r.tools.some((p) => toolMatches(p, toolName))) continue;
    if (r.conditions.every((c) => evalCondition(fieldValue(subject, c.field), c))) return r;
  }
  return null;
}

/**
 * The value a condition tests. For an email, "to" means everyone it goes to (To, Cc and Bcc): a rule about who may
 * receive mail must not pass an email that also Bccs someone else.
 */
function fieldValue(subject: Record<string, unknown>, field: string): unknown {
  if (field === 'to' && Array.isArray(subject.recipients)) return subject.recipients;
  return getPath(subject, field);
}

const lc = (v: unknown) => String(v ?? '').toLowerCase();

/** The domain of one email address or URL; '' (matches nothing) for anything that isn't exactly one. */
function domainOf(v: string): string {
  if (v.includes('@') && !v.includes('/')) {
    const m = /<([^<>]+)>\s*$/.exec(v);
    const addr = (m ? m[1]! : v).trim();
    return /^[^\s@<>,;]+@([^\s@<>,;]+)$/.exec(addr)?.[1]!.toLowerCase() ?? '';
  }
  try {
    return new URL(v.includes('://') ? v : `https://${v}`).hostname.toLowerCase();
  } catch {
    return v.toLowerCase();
  }
}

export function evalCondition(v: unknown, c: RuleCondition): boolean {
  const list = Array.isArray(c.value) ? c.value.map(String) : c.value != null ? String(c.value).split(',').map((s) => s.trim()) : [];
  const isEmpty = v == null || v === '' || (Array.isArray(v) && v.length === 0);
  // A field the action doesn't have proves nothing: "bcc is empty" or "to doesn't contain x" must not pass
  // because the field is missing.
  if (v === undefined) return false;
  switch (c.op) {
    case 'empty':
      return isEmpty;
    case 'not_empty':
      return !isEmpty;
    case 'equals':
      return lc(v) === lc(c.value);
    case 'not_equals':
      return lc(v) !== lc(c.value);
    // Rules only ever approve, so a list passes only when every item does: "to contains @work.com" must not
    // approve an email that also goes to an outside address.
    case 'contains':
      return Array.isArray(v) ? v.length > 0 && v.every((x) => lc(x).includes(lc(c.value))) : lc(v).includes(lc(c.value));
    case 'not_contains':
      return Array.isArray(v) ? !v.some((x) => lc(x).includes(lc(c.value))) : !lc(v).includes(lc(c.value));
    case 'matches':
      try {
        const re = new RegExp(String(c.value ?? ''), 'i');
        return Array.isArray(v) ? v.length > 0 && v.every((x) => re.test(String(x))) : re.test(String(v ?? ''));
      } catch {
        return false;
      }
    // A missing amount is not zero.
    case 'lte':
      return !isEmpty && !Array.isArray(v) && Number.isFinite(Number(v)) && Number(v) <= Number(c.value);
    case 'gte':
      return !isEmpty && !Array.isArray(v) && Number.isFinite(Number(v)) && Number(v) >= Number(c.value);
    case 'in': {
      const set = new Set(list.map((s) => s.toLowerCase()));
      return Array.isArray(v) ? v.length > 0 && v.every((x) => set.has(lc(x))) : set.has(lc(v));
    }
    case 'domain_in': {
      const vals = (Array.isArray(v) ? v : [v]).filter((x) => x != null && x !== '').map(String);
      return vals.length > 0 && vals.every((x) => hostMatches(domainOf(x), list));
    }
    default:
      return false;
  }
}

/** Human-readable condition (used in prompts). */
export function describeCondition(c: RuleCondition): string {
  const val = Array.isArray(c.value) ? c.value.join(', ') : c.value;
  const ops: Record<string, string> = {
    equals: 'is',
    not_equals: 'is not',
    contains: 'contains',
    not_contains: 'does not contain',
    matches: 'matches',
    empty: 'is empty',
    not_empty: 'is not empty',
    lte: '≤',
    gte: '≥',
    in: 'is one of',
    domain_in: 'is on domain(s)',
  };
  return `${c.field} ${ops[c.op] ?? c.op}${c.op === 'empty' || c.op === 'not_empty' ? '' : ` ${val}`}`;
}

// ─── Sensitive-content detection (backstop for chat/form messages) ─────────

export function sensitiveFlags(text: string): string[] {
  const flags = new Set<string>();
  const t = text ?? '';
  for (const m of t.matchAll(/\b(?:\d[ -]?){13,19}\b/g)) {
    const digits = m[0].replace(/\D/g, '');
    if (digits.length >= 13 && digits.length <= 19 && luhn(digits)) flags.add('sensitive:card_number');
  }
  if (/\b\d{3}-\d{2}-\d{4}\b/.test(t)) flags.add('sensitive:ssn');
  if (/\b(cvv|cvc|security code)\b/i.test(t)) flags.add('sensitive:card_security_code');
  if (/\b(password|passcode|pin)\b\s*(is|:)/i.test(t)) flags.add('sensitive:password');
  if (/\b(routing|account|acct|iban|sort code)\b[^\n]{0,24}\d{4,}/i.test(t)) flags.add('sensitive:account_number');
  if (/\b(date of birth|dob|born on)\b/i.test(t)) flags.add('sensitive:date_of_birth');
  if (/\b(passport|driver'?s licen[cs]e|national id)\b[^\n]{0,24}[A-Z0-9]{5,}/i.test(t)) flags.add('sensitive:government_id');
  if (/\b\d{1,6}\s+[A-Za-z0-9.' -]{2,40}\s(street|st|avenue|ave|road|rd|boulevard|blvd|lane|ln|drive|dr|court|ct|way|place|pl)\b/i.test(t))
    flags.add('sensitive:street_address');
  if (/[\w.+-]+@[\w-]+\.[\w.-]+/.test(t)) flags.add('pii:email');
  if (/(\+?\d{1,2}[ .-]?)?\(?\d{3}\)?[ .-]?\d{3}[ .-]?\d{4}\b/.test(t)) flags.add('pii:phone');
  if (
    /\b(i (agree|accept|authori[sz]e|consent)|yes,? (please )?(go ahead|proceed|do it)|please (proceed|charge|cancel my)|confirm (the |my )?(order|purchase|charge|payment|cancellation|subscription)|accept (the|your) (offer|terms|settlement)|that works for me)\b/i.test(
      t,
    )
  )
    flags.add('commitment');
  if (/[$€£]\s?\d|\b\d+(\.\d{2})?\s?(usd|dollars|eur|gbp)\b/i.test(t)) flags.add('money');
  return [...flags];
}

/** Flags that make an action non-whitelistable (always needs explicit approval). */
export const HARD_FLAGS = /^(sensitive:|commitment$|money$|attachment$|payment$|terms$)/;
