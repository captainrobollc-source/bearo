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
Common payload fields: to (for email this means EVERY recipient: To, Cc and Bcc), subject, body, account, from (email); attendees, calendar, title, start, end, account (calendar); url, target, action (browser); site, message (support chat); path (files); command (shell).
Return JSON: {"name": short title, "description": one sentence restating exactly what is allowed, "tools": [tool names, a trailing * is a prefix glob], "conditions": [{"field","op","value"}], "profileId": profile id or null}.
For domains, senders or recipients use domain_in, never contains ("contains @work.com" would also match a@work.com.evil.com).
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

  const toolList = (raw.tools ?? []).map((p) => String(p).trim()).filter((p) => toolPatternOk(p));
  if (!toolList.length) throw new Error('That permission doesn’t map to any action a rule can pre-approve.');
  // A condition the engine can't read would be dropped, which makes the rule wider than what was asked: refuse.
  const conditions = (raw.conditions ?? []).map((c) => {
    if (!c || typeof c.field !== 'string' || !c.field.trim() || !OPS.includes(c.op)) throw new Error("Couldn't express that permission precisely. Try rephrasing it more narrowly.");
    return { field: c.field.trim(), op: c.op, ...(c.value !== undefined ? { value: c.value } : {}) };
  });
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

/** A tool name a rule may cover, or a prefix glob ("calendar_*") of at least three characters that covers one. */
function toolPatternOk(p: string): boolean {
  const tools = whitelistableTools();
  if (p.endsWith('*')) {
    const prefix = p.slice(0, -1);
    return prefix.length >= 3 && !prefix.includes('*') && tools.some((t) => t.name.startsWith(prefix));
  }
  return tools.some((t) => t.name === p);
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
    const tools = input.tools.map((t) => t.trim());
    const bad = tools.find((t) => !toolPatternOk(t));
    if (bad !== undefined) throw new Error(`“${bad || ' '}” isn’t an action a rule can pre-approve. Name specific tools (a prefix like "calendar_*" needs at least 3 letters).`);
    out.tools = tools;
  } else if (!partial) throw new Error('tools is required');
  if (input.conditions !== undefined) {
    if (!Array.isArray(input.conditions)) throw new Error('conditions must be a list');
    for (const c of input.conditions) {
      if (!c || typeof c.field !== 'string' || !c.field.trim() || !OPS.includes(c.op)) throw new Error('Each condition needs a field and a valid op');
    }
    out.conditions = input.conditions.map((c) => ({ field: c.field.trim(), op: c.op, ...(c.value !== undefined ? { value: c.value } : {}) }));
  } else if (!partial) out.conditions = [];
  return out;
}
