import { hostMatches, now, truncate } from '../core/util.js';
import { register, S, ok, fail, type Args, type ToolDef } from '../agent/tools.js';
import type { OutreachPlan } from '../store/tasks.js';

/**
 * One approval for a round of quote or contact forms. Getting quotes means filling the same few details into many
 * sites' forms (a VIN, mileage, a ZIP code, a name and phone number), and a card for every "Continue" and "Get my offer"
 * would bury the user. Instead the agent lists the sites and the details it will enter, the user approves that once,
 * and for the rest of this task the form steps on those sites go ahead (see planCovers in permissions.ts). Anything
 * no rule may pre-approve still asks: money, accepting an offer or scheduling, agreeing to terms, sensitive data.
 */

// An approved plan lasts PLAN_TTL_MS (permissions.ts): a task that sleeps for a day asks again.
const MAX_SITES = 15;

/** Sites a plan never covers: mail, sign-in, social, payments. Every action there keeps its own card. */
const NEVER = [
  'google.com',
  'gmail.com',
  'youtube.com',
  'live.com',
  'outlook.com',
  'office.com',
  'microsoft.com',
  'microsoftonline.com',
  'icloud.com',
  'apple.com',
  'yahoo.com',
  'facebook.com',
  'messenger.com',
  'instagram.com',
  'x.com',
  'twitter.com',
  'linkedin.com',
  'tiktok.com',
  'reddit.com',
  'paypal.com',
  'venmo.com',
  'cash.app',
  'zellepay.com',
  'stripe.com',
  'instructure.com',
];

/** "https://www.peddle.com/offer" or "peddle.com" → "peddle.com"; null for anything that isn't one real site. */
export function siteOf(raw: string): string | null {
  let s = String(raw ?? '').trim().toLowerCase();
  // "QuickCash Cars — https://www.quickcashcars.com/" or "Peddle (peddle.com)": the address inside it.
  if (/\s/.test(s)) s = (s.match(/https?:\/\/[^\s,;()<>"']+/) ?? s.match(/(?:\*\.)?(?:[a-z0-9-]+\.)+[a-z]{2,}(?:\/[^\s,;()<>"']*)?/))?.[0] ?? '';
  if (!s) return null;
  let host = '';
  try {
    host = new URL(s.includes('://') ? s : `https://${s.replace(/^\*\./, '')}`).hostname;
  } catch {
    return null;
  }
  host = host.replace(/^www\./, '').replace(/\.$/, '');
  const labels = host.split('.');
  // A real site name: at least name.tld, not an IP address, not a bare public suffix like co.uk.
  if (labels.length < 2 || labels.some((l) => !l) || /^\d+(\.\d+){3}$/.test(host) || host === 'localhost') return null;
  if (labels.length === 2 && /^(co|com|net|org|gov|edu|ac)$/.test(labels[0]!)) return null;
  return host;
}

const listOf = (v: unknown): string[] =>
  (Array.isArray(v) ? v : String(v ?? '').split(/[,\n]/))
    .map((x) => String(x).trim())
    .filter(Boolean);

function sites(v: unknown): { ok: string[]; refused: string[]; never: string[]; unreadable: string[] } {
  const ok: string[] = [];
  const never: string[] = [];
  const unreadable: string[] = [];
  for (const raw of listOf(v)) {
    const host = siteOf(raw);
    if (!host) unreadable.push(raw);
    else if (hostMatches(host, NEVER)) never.push(raw);
    else if (!ok.includes(host)) ok.push(host);
  }
  return { ok, refused: [...never, ...unreadable], never, unreadable };
}

const planOutreach: ToolDef = {
  name: 'plan_outreach',
  group: 'control',
  tier: 3,
  whitelistable: true,
  inChat: true,
  description:
    "Before filling quote, offer or contact forms on several businesses' sites, ask the user once to approve the plan: the sites and exactly what you'll enter (e.g. VIN, mileage, ZIP, condition, name, phone, email). Once approved, the form steps on those sites (Continue, Get my offer, typing and submitting those details) go ahead without a card each, for this task only. Small print saying that continuing accepts the site's terms is covered; \"I agree\" boxes and buttons, accepting an offer, scheduling anything, paying and sensitive data still ask. Mail, social, sign-in and payment sites can't be in a plan.",
  parameters: S.obj(
    {
      goal: S.str('What the forms are for, e.g. "Get cash offers for the 2013 Chevy Volt"'),
      sites: S.arr({ type: 'string' }, 'Site names (peddle.com) or URLs of the forms'),
      details: S.arr({ type: 'string' }, 'Every detail you may enter on any of these sites, with its value: all of what the user gave for this (one list, not per site), e.g. "VIN 1G1RF6E48DU147324", "Mileage 169,333", "ZIP 91402", "Phone (818) 555-0100"'),
    },
    ['goal', 'sites', 'details'],
  ),
  title: (a) => `Plan: ${truncate(String(a.goal ?? 'forms'), 50)}`,
  gate(a, ctx) {
    const { ok: hosts, refused, never, unreadable } = sites(a.sites);
    if (!hosts.length)
      throw new Error(
        `No site in the plan can be covered.${unreadable.length ? ` Not a site address: ${unreadable.join(', ')} (give each as a domain, like peddle.com).` : ''}${
          never.length ? ` Mail, social, sign-in and payment sites never are: ${never.join(', ')}.` : ''
        } List the businesses' own sites and call plan_outreach again.`,
      );
    if (hosts.length > MAX_SITES) throw new Error(`At most ${MAX_SITES} sites in one plan; start with the most promising ones.`);
    const details = listOf(a.details);
    if (!details.length) throw new Error('List every detail you will enter (with its value), so the user sees exactly what is shared.');
    return {
      kind: 'generic',
      title: `Fill quote forms on ${hosts.length} site${hosts.length === 1 ? '' : 's'}`,
      summary: truncate(String(a.goal ?? ''), 140),
      reason: 'Shares these details with these businesses. One approval instead of a card for every form step.',
      payload: {
        goal: String(a.goal ?? ''),
        sites: hosts.join(', '),
        details_shared: details.join('; '),
        ...(refused.length ? { not_covered: `${refused.join(', ')} (each action there still asks)` } : {}),
        after_you_approve: `For this task, form steps on these sites go ahead without asking, including forms whose small print says continuing accepts the site's terms${
          details.some((d) => /phone|e-?mail|@|\(?\d{3}\)?[-. ]?\d{3}[-. ]\d{4}/i.test(d)) ? ' (quote forms that take your phone or email usually let the business call, text or email you about its offer)' : ''
        }. "I agree" boxes and buttons, accepting an offer, scheduling, payments and sensitive data still ask.`,
      },
      editable: ['sites', 'details_shared'],
      whitelistable: true,
      profileId: ctx.profile,
    };
  },
  applyEdits(args: Args, payload: Record<string, unknown>): Args {
    const next = { ...args };
    if ('sites' in payload) next.sites = listOf(payload.sites);
    if ('details_shared' in payload) next.details = String(payload.details_shared ?? '').split(/;\s*|\n/).map((x) => x.trim()).filter(Boolean);
    return next;
  },
  async run(a, ctx) {
    const { ok: hosts } = sites(a.sites);
    if (!hosts.length) return fail('No site left in the plan.');
    const plan: OutreachPlan = { goal: String(a.goal ?? ''), hosts: hosts.slice(0, MAX_SITES), details: listOf(a.details), approvedAt: now() };
    ctx.task.state.plan = plan;
    return ok(
      `Plan approved for ${plan.hosts.join(', ')}. Form steps on these sites now go ahead without a card, including forms whose small print says continuing accepts the site's terms (the user approved that). Enter only these details: ${plan.details.join('; ')}. If a form needs something else the user already told you, call plan_outreach again with it instead of skipping the site. Still ask (the system will): "I agree" boxes and buttons, accepting an offer, scheduling a pickup or appointment, paying, anything sensitive, and anything on other sites.`,
      `${plan.hosts.length} sites`,
      plan,
    );
  },
};

register(planOutreach);
