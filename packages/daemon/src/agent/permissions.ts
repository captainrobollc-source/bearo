import type { CustomRule, RuleCondition } from '@dot/shared';
import { getPath, hostMatches, luhn } from '../core/util.js';
import { rules } from '../store/misc.js';
import type { Args, Gate, ToolContext, ToolDef } from './tools.js';

/**
 * 3-tier permission engine.
 *   Tier 1  auto-execute   read-only / internal actions
 *   Tier 2  rule-based     a gated action that matches an enabled Custom Rule
 *   Tier 3  approval gate  everything else that is gated: pause the task and ask
 *
 * Enforcement is deterministic code, never an LLM judgement: rules match on
 * tool names + structured conditions over the action's arguments/payload.
 */

export type Decision =
  | { kind: 'auto'; tier: 1 }
  | { kind: 'rule'; tier: 2; rule: CustomRule; gate: Gate }
  | { kind: 'approval'; tier: 3; gate: Gate };

export function defaultGate(tool: ToolDef, args: Args, ctx: ToolContext): Gate {
  return {
    kind: 'generic',
    title: tool.title(args),
    summary: tool.description.split('\n')[0]!,
    reason: 'This action changes something outside Bearo.',
    payload: { ...args },
    editable: [],
    whitelistable: tool.whitelistable !== false,
    profileId: ctx.profile,
  };
}

export async function authorize(tool: ToolDef, args: Args, ctx: ToolContext): Promise<Decision> {
  let gate = tool.gate ? await tool.gate(args, ctx) : null;
  if (tool.tier === 3 && !gate) gate = defaultGate(tool, args, ctx);
  if (!gate) return { kind: 'auto', tier: 1 };
  if (gate.whitelistable) {
    const rule = matchRule(tool.name, { ...args, ...gate.payload }, gate.profileId ?? ctx.profile);
    if (rule) return { kind: 'rule', tier: 2, rule, gate };
  }
  return { kind: 'approval', tier: 3, gate };
}

function toolMatches(pattern: string, name: string) {
  return pattern.endsWith('*') ? name.startsWith(pattern.slice(0, -1)) : pattern === name;
}

export function matchRule(toolName: string, subject: Record<string, unknown>, profileId: string): CustomRule | null {
  for (const r of rules.list()) {
    if (!r.enabled) continue;
    if (r.profileId && r.profileId !== profileId) continue;
    if (!r.tools.some((p) => toolMatches(p, toolName))) continue;
    if (r.conditions.every((c) => evalCondition(getPath(subject, c.field), c))) return r;
  }
  return null;
}

const lc = (v: unknown) => String(v ?? '').toLowerCase();

function domainOf(v: string): string {
  if (v.includes('@') && !v.includes('/')) return v.split('@').pop()!.toLowerCase().replace(/>$/, '');
  try {
    return new URL(v.includes('://') ? v : `https://${v}`).hostname.toLowerCase();
  } catch {
    return v.toLowerCase();
  }
}

export function evalCondition(v: unknown, c: RuleCondition): boolean {
  const list = Array.isArray(c.value) ? c.value.map(String) : c.value != null ? String(c.value).split(',').map((s) => s.trim()) : [];
  const isEmpty = v == null || v === '' || (Array.isArray(v) && v.length === 0);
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
