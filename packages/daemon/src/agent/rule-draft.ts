import type { CustomRuleInput, RuleCondition, RuleOp } from '@dot/shared';
import { config } from '../core/config.js';
import { llm, NoProviderError } from '../llm/router.js';
import { allTools } from './tools.js';

const OPS: RuleOp[] = ['equals', 'not_equals', 'contains', 'not_contains', 'matches', 'empty', 'not_empty', 'lte', 'gte', 'in', 'domain_in'];

/** Tools a Tier 2 rule is allowed to pre-approve. */
function whitelistableTools() {
  return allTools().filter((t) => (t.tier === 3 ? t.whitelistable !== false : !!t.gate));
}

const SYSTEM = `You turn a user's plain-language permission into a precise, NARROW Tier 2 rule for an assistant's permission engine.
A rule pre-approves specific gated tools when ALL of its conditions hold. When unsure, be stricter: add conditions rather than fewer.
Conditions test fields of the tool arguments or the approval payload (dot paths). Arrays match when every element matches.
Ops: equals, not_equals, contains, not_contains, matches (regex), empty, not_empty, lte, gte (numbers), in (value is a list), domain_in (value is a list of domains; matches email addresses and URLs on those domains or their subdomains).
Common payload fields: to, cc, bcc, subject, body, account, from (email); attendees, calendar, title, start, end, account (calendar); url, target, action (browser); site, message (support chat); path (files); command (shell).
Return JSON: {"name": short title, "description": one sentence restating exactly what is allowed, "tools": [tool names, a trailing * is a prefix glob], "conditions": [{"field","op","value"}], "profileId": profile id or null}.
Never produce a rule that allows spending money, sharing sensitive data, deleting things, or entering credentials — those can't be pre-approved anyway.`;

export async function draftRule(text: string, profileId: string | null): Promise<CustomRuleInput> {
  if (!llm.configured()) throw new NoProviderError();
  const tools = whitelistableTools();
  const catalog = tools
    .map((t) => {
      const props = Object.keys((t.parameters as { properties?: Record<string, unknown> }).properties ?? {});
      return `- ${t.name} (${t.group}): ${t.description.split('\n')[0]!.slice(0, 140)} | args: ${props.join(', ') || '—'}`;
    })
    .join('\n');
  const profiles = config.profiles.map((p) => `- ${p.id}: ${p.name}${p.description ? ` — ${p.description}` : ''}`).join('\n');
  const user = `Rule requested by the user: "${text}"\nSelected profile: ${profileId ?? 'none (decide from the text, or null for all profiles)'}\n\nProfiles:\n${profiles}\n\nTools that rules may cover:\n${catalog}`;
  const raw = await llm.json<{ name?: string; description?: string; tools?: string[]; conditions?: RuleCondition[]; profileId?: string | null }>(SYSTEM, user, {
    role: 'agent',
    maxTokens: 1200,
  });
  if (!raw) throw new Error("Couldn't turn that into a rule. Try rephrasing, e.g. \"Auto-accept calendar invites from @school.edu\".");

  const names = new Set(tools.map((t) => t.name));
  const toolList = (raw.tools ?? []).filter((p) => (p.endsWith('*') ? tools.some((t) => t.name.startsWith(p.slice(0, -1))) && p.length > 2 : names.has(p)));
  if (!toolList.length) throw new Error('That permission doesn’t map to any action a rule can pre-approve.');
  const conditions = (raw.conditions ?? [])
    .filter((c) => c && typeof c.field === 'string' && OPS.includes(c.op))
    .map((c) => ({ field: c.field, op: c.op, ...(c.value !== undefined ? { value: c.value } : {}) }));
  const pid = profileId ?? (raw.profileId && config.profiles.some((p) => p.id === raw.profileId) ? raw.profileId : null);
  return {
    profileId: pid,
    name: (raw.name ?? text).slice(0, 80),
    description: raw.description ?? text,
    enabled: true,
    tools: toolList,
    conditions,
  };
}

/** Sanitize a rule coming from the UI. */
export function validateRuleInput(input: Partial<CustomRuleInput>, partial: boolean): Partial<CustomRuleInput> {
  const out: Partial<CustomRuleInput> = {};
  if (input.profileId !== undefined) {
    if (input.profileId !== null && !config.profiles.some((p) => p.id === input.profileId)) throw new Error(`Unknown profile ${input.profileId}`);
    out.profileId = input.profileId;
  } else if (!partial) out.profileId = null;
  if (input.name !== undefined) out.name = String(input.name).slice(0, 120);
  else if (!partial) throw new Error('name is required');
  if (input.description !== undefined) out.description = String(input.description).slice(0, 1000);
  else if (!partial) out.description = '';
  if (input.enabled !== undefined) out.enabled = !!input.enabled;
  if (input.tools !== undefined) {
    if (!Array.isArray(input.tools) || !input.tools.every((t) => typeof t === 'string' && t.length > 0)) throw new Error('tools must be a list of tool names');
    if (input.tools.some((t) => t === '*' || t.trim() === '')) throw new Error('A rule must name specific tools (a bare "*" is not allowed).');
    out.tools = input.tools.map((t) => t.trim());
  } else if (!partial) throw new Error('tools is required');
  if (input.conditions !== undefined) {
    if (!Array.isArray(input.conditions)) throw new Error('conditions must be a list');
    for (const c of input.conditions) {
      if (!c || typeof c.field !== 'string' || !OPS.includes(c.op)) throw new Error('Each condition needs a field and a valid op');
    }
    out.conditions = input.conditions.map((c) => ({ field: c.field, op: c.op, ...(c.value !== undefined ? { value: c.value } : {}) }));
  } else if (!partial) out.conditions = [];
  return out;
}
