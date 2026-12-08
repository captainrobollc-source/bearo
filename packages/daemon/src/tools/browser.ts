import fs from 'node:fs';
import type { Locator } from 'playwright-core';
import type { BrowserActionPayload, SupportChatPayload } from '@dot/shared';
import { findAccountByName, profileName } from '../core/config.js';
import { hub } from '../core/hub.js';
import { resolveProfileSecret, resolveProfileUsername, secretConfig, secretNames } from '../core/vault.js';
import { hostMatches, hostOf, sleep, truncate, uid } from '../core/util.js';
import { authorize, HARD_FLAGS, sensitiveFlags } from '../agent/permissions.js';
import { register, S, ok, fail, type Args, type Gate, type ToolContext, type ToolDef, type ToolResult } from '../agent/tools.js';
import { browser, cellName, sameText, type FocusInfo, type Session, type Typed } from '../browser/manager.js';
import { assertChatPage, attachToChat, chatState, endChat, openChat, PROVIDERS, sendChat, transcript, waitForReply } from '../browser/support-chat.js';
import { connectors } from '../connectors/registry.js';
import { isLocalHost } from '../core/net.js';
import { MAIN_CHAT } from '../store/chats.js';
import { createNote } from '../store/memory.js';
import { audit, docs, rules } from '../store/misc.js';
import { getTask, isRunningNow } from '../store/tasks.js';

const FINISHED = new Set(['done', 'failed', 'cancelled']);

/**
 * A tab left open by a finished earlier task in the same chat. Each chat message is its own task, so
 * without this "keep going" would start over in a new tab. Only chat (foreground) tasks pick one up,
 * never background or heartbeat work.
 */
export function handoffTab(task: { id: string; foreground: boolean; chatId: string | null }, profileId: string): Session | undefined {
  if (!task.foreground) return undefined;
  const chat = task.chatId ?? MAIN_CHAT;
  return browser.handoffFor(profileId, task.id, (owner) => {
    const t = getTask(owner);
    // Another reply in this very chat (not background work, not a deleted chat's), and one that has fully stopped:
    // a stopped task can still be finishing a slow click, and two tasks must never drive one tab.
    return !!t && t.foreground && t.chatId === chat && FINISHED.has(t.status) && !isRunningNow(owner);
  });
}

function currentTab(ctx: ToolContext): Session | undefined {
  const s = ctx.task.browserSessionId ? browser.get(ctx.task.browserSessionId) : undefined;
  if (s && !s.page.isClosed()) return s;
  if (ctx.sandbox) return undefined;
  const h = handoffTab(ctx.task, ctx.profile);
  if (!h) return undefined;
  browser.adopt(h, ctx.task.id);
  ctx.setBrowserSession(h.id);
  ctx.step(`Continued in the tab left open earlier in this chat (${hostOf(h.page.url()) || h.page.url()})`);
  return h;
}

async function session(ctx: ToolContext): Promise<Session> {
  const cur = currentTab(ctx);
  // A task that spans profiles opens another profile's Chrome when asked, never that profile's sites in this one.
  const s =
    cur && (ctx.sandbox || cur.profileId === ctx.profile)
      ? cur
      : ctx.sandbox
        ? await ctx.sandbox.open()
        : await browser.forTask(ctx.task.id, ctx.profile, null);
  if (ctx.task.browserSessionId !== s.id) ctx.setBrowserSession(s.id);
  await browser.awaitAgentTurn(s, ctx.signal);
  return s;
}

async function existing(ctx: ToolContext): Promise<Session> {
  const s = currentTab(ctx);
  if (!s) throw new Error('No browser page open for this task — call browser_open first.');
  await browser.awaitAgentTurn(s, ctx.signal);
  return s;
}

/** Logins the user approved for a site during a task ("profile|login|host"): one approval covers every field. */
const credentialGrants = new Map<string, Set<string>>();
/** Approval cards for saved logins still waiting on the user: one-time token -> the task, login and site the card showed. */
const pendingCredentialGrants = new Map<string, { taskId: string; key: string }>();
const grantKey = (profile: string, secret: string, host: string) => `${profile}|${secret}|${host}`;
const NOT_TEXT = new Set(['hidden', 'file', 'checkbox', 'radio', 'submit', 'button', 'image', 'reset', 'range', 'color', 'password']);

/**
 * Where a saved login would go: the tab's profile (logins never cross profiles), the field, and the site of the
 * frame that holds it. Throws if the field is the wrong kind: a password only ever goes into a password box.
 */
async function credentialTarget(a: Args, ctx: ToolContext) {
  const s = await existing(ctx);
  const profile = s.profileId;
  if (!ctx.profiles.includes(profile)) throw new Error('This tab belongs to a profile outside this task.');
  const cfg = secretConfig(profile, a.secret);
  if (!cfg) throw new Error(`No saved login "${a.secret}" for ${profileName(profile)}. Available: ${secretNames(profile).join(', ') || 'none'}`);
  const d = await browser.describe(s, a.ref);
  const what = `${/^[aeiou]/.test(d.tag) ? 'an' : 'a'} ${d.tag}${d.type ? ` type=${d.type}` : ''}`;
  if (a.field === 'username') {
    if (d.tag !== 'input' || NOT_TEXT.has(d.type)) throw new Error(`Ref ${a.ref} isn't a username or email box (it's ${what}). Take a snapshot and use that field.`);
  } else if (!d.isPassword) {
    throw new Error(`Ref ${a.ref} isn't a password box (it's ${what}). Passwords only go into password fields: take a snapshot and use that one.`);
  }
  const host = browser.refHost(s, a.ref);
  const key = grantKey(profile, String(a.secret), host);
  // Only over an encrypted connection: on plain http:// anyone on the network could read what's typed.
  const protocol = await browser
    .locator(s, a.ref)
    .evaluate(() => location.protocol)
    .catch(() => '');
  const secure = protocol === 'https:' || /^(localhost|127\.0\.0\.1|\[::1\])$/.test(host);
  const onItsSites = secure && !!host && !!cfg.domains?.length && hostMatches(host, cfg.domains);
  return { s, profile, cfg, host, key, secure, allowed: onItsSites || !!credentialGrants.get(ctx.task.id)?.has(key) };
}

/** After an action: let the page load and stop changing (for at most `maxMs`) before reading it. */
async function settle(s: Session, maxMs = 2500) {
  await s.page.waitForLoadState('domcontentloaded', { timeout: 8000 }).catch(() => undefined);
  await browser.quiet(s, 400, maxMs);
}

async function pageSummary(s: Session, withText = true): Promise<string> {
  const files = await browser.takeDownloads(s);
  const snap = await browser.snapshot(s);
  const blocked = SIGN_IN_BLOCKED.test(snap.text)
    ? '\n\nNOTE: this site refuses to sign in inside Clara’s browser. Don’t retry or try another way: call browser_sign_in_by_hand so the user signs in once in a normal Chrome window.'
    : '';
  return `${files.length ? `${files.join('\n')}\n\n` : ''}URL: ${snap.url}\nTitle: ${snap.title}\n${snap.scroll}\n\nInteractive elements (use the [ref] number):\n${snap.elements.join('\n') || '(none)'}${
    withText ? `\n\nVisible text:\n${snap.text}` : ''
  }${blocked}`;
}

// ─── risk classification for clicks / submits ──────────────────────────────

const MONEY = /\b(pay|payment|purchase|buy|place (your |my |an? )?(order|bid)|bid now|order now|pre-?order|checkout|check out|complete (order|purchase|booking|reservation)|confirm (booking|reservation)|subscribe|upgrade|donate|transfer|send money|withdraw (funds|money|cash)|confirm (payment|purchase|order)|add (a )?(payment|card)|start (free )?trial|book now|reserve now|rent now|paypal|venmo|cash ?app|klarna|affirm|afterpay|zelle|apple pay|google pay|shop ?pay)\b/i;
const DESTRUCTIVE = /\b(delete|remove|erase|trash|empty( the)? (trash|bin|folder|spam|cart)|clear (all|history|everything)|permanently|wipe|purge|factory reset|revoke|withdraw|cancel (my |this )?(account|subscription|order|membership|plan|booking|reservation)|close (my )?account|deactivate|unsubscribe|discard)\b/i;
const TERMS = /\b(i agree|agree( and continue)?|accept( all| terms| and continue)?|consent|i understand)\b/i;
/** Taking an offer, selling, booking a pickup or signing: getting a quote is fine, committing to it is the user's call. */
const COMMITS =
  /\b(accept( (this|the|my|your|our))? (offer|quote|bid|price|deal)|sell (it|my|your|this|now)|schedule (a |my |the |your )?(pick-?up|appointment|inspection|tow(ing)?|drop-?off|test drive)|lock (in )?(my |the |this |your )?(offer|price|quote|rate)|confirm (the |my |your )?(sale|pick-?up|appointment|offer)|i'?ll take it|sign (the )?(contract|title|bill of sale|agreement|paperwork))\b/i;
/** A cookie banner's privacy answers: the whole label, so "Decline offer" or "Reject and send" isn't one. */
const PRIVACY_CHOICE =
  /^((reject|decline|refuse|deny)( all)?( (cookies|optional cookies|non-essential( cookies)?|tracking))?|(use )?(strictly )?(necessary|essential)( cookies)? only|only (allow |use )?(necessary|essential)( cookies)?|manage (preferences|cookies|cookie settings)|cookie (settings|preferences))$/i;
/** "OK" / "Yes" that answers a dialog: what the dialog says decides. */
const DIALOG_ANSWER = /^(ok(ay)?|yes|yes,? (do it|i'?m sure|continue)|continue|proceed|i'?m sure|do it)$/i;
/** Buttons that only move around, sign in, dismiss something or show more. */
/** Buttons that only look something up, even in a form with no method (many sites wrap the whole page in one). */
const LOOKUP = /^(search|(show|see|view) results)$/i;
const SAFE_NAV =
  /^((sign|log) ?in( with [\w .'-]{1,30})?|continue( with (google|apple|microsoft|facebook|github|linkedin|x|twitter|email|phone|sso|your (school|work|organization) account)| as [\w .@'-]{1,40})?|next|verify|search|go|ok(ay)?|back|close|dismiss|got it|show more|load more|see more|view( all| more)?|details|expand|collapse|menu|skip( for now)?|not now|no,? thanks|maybe later|remind me later|use another account|(show|see|view) results)$/i;
const SUBMITTY =
  /\b(submit|send|post|publish|confirm|apply|sign ?up|register|save( changes)?|update|request|file (a )?claim|start (a )?return|report|turn in|hand in|reply|comment|tweet|retweet|repost|share|invite|enrol+|join|rsvp|book|reserve|bid|mark as (done|complete|completed|finished)|archive|leave( (the )?(group|team|channel|chat|class|course))?|block|reset|follow)\b/i;
/** What moves a multi-step form on (and so sends what's been typed so far). */
const FORWARD = /^(continue|next( step)?|done|finish|proceed|go|get started|submit|send)\b/i;
/** "Get my offer", "See your quote", "Show my price": asks the site to work out a number from what was entered. */
const OFFERISH = /\b(get|see|show|view|reveal|calculate|unlock|check)\b.{0,20}\b(offer|quote|price|estimate|valuation|value)s?\b/i;
/** Words that still ask even in a form that only loads a page. */
const SENDS = /\b(submit|send|post|publish|confirm|sign ?up|register|save|request|report|file (a )?claim|start (a )?return)\b/i;
/** "Apply" / "Show 240 results" / "Done" in a filter or sort panel: it only changes what the page shows. */
const FILTER_APPLY = /^(apply|update|done|filter|show|see|view)( [\d,]+\+?)?( (filters?|results?|items?|listings?|matches|homes?|cars?|vehicles?|jobs?|products?))?$/i;
/** The "Stay signed in?" / "Remember this device?" step sign-in sites show after the password, and its answers. */
const STAY_SIGNED_IN = /\b(stay signed in|keep me signed in|remember (me|this (device|browser|computer))|trust this (device|browser|computer)|don'?t ask (me )?again on this)\b/i;
const SIGN_IN_ANSWER = /^(yes|no|stay signed in|keep me signed in|remember( me| this (device|browser|computer))?|trust( this (device|browser|computer))?|don'?t (trust|remember)|not now|skip)$/i;
const SIGN_IN_URL = /(^|[./-])(login|signin|sign-in|auth|sso|oauth2?|saml|accounts?|idp|adfs)([./-]|$)/i;

function onSignInPage(url: string): boolean {
  try {
    const u = new URL(url);
    return SIGN_IN_URL.test(u.hostname) || SIGN_IN_URL.test(u.pathname);
  } catch {
    return false;
  }
}

/** A "Sign in with…" consent screen: answering it gives another site access to the account. */
// Only "consent" in the path: Microsoft's whole sign-in runs under /authorize, so the page text decides elsewhere.
const GRANT_URL = /(^|[/_-])consent([/_?-]|$)/i;
const GRANT_TEXT = /\b(wants (to )?access|wants (additional )?access|will be able to|is requesting (access|permission)|wants permission|allow .{1,60} to (access|see|view|manage))\b/i;

/** Saying no on a consent screen gives nothing away. */
const DECLINE = /^(cancel|deny|decline|back|no,? thanks|not now|don'?t allow|use another account)$/i;

async function grantsAccess(s: Session): Promise<boolean> {
  try {
    if (GRANT_URL.test(new URL(s.page.url()).pathname)) return true;
  } catch {
    /* not a URL */
  }
  return GRANT_TEXT.test(await browser.visibleText(s).catch(() => ''));
}

/** A link that loads another page (not "#", a same-page anchor or javascript:, which work like buttons). */
function opensPage(href: string | null, current: string): boolean {
  if (!href) return false;
  try {
    const to = new URL(href);
    if (!/^https?:$/.test(to.protocol)) return false;
    const here = new URL(current);
    return !(to.origin === here.origin && to.pathname === here.pathname && to.search === here.search);
  } catch {
    return false;
  }
}

async function clickGate(a: Args, ctx: ToolContext): Promise<Gate | null> {
  const s = await existing(ctx);
  const d = await browser.describe(s, a.ref);
  // What the element says (its visible text and its screen-reader label together). The agent's own description of
  // the click never stands in for it.
  const text = d.text;
  const label = text.trim();
  const intent = String(a.intent ?? '').toLowerCase();
  // A link's address can say what it does when its text doesn't (an icon linking to /account/delete?confirm=1).
  let hrefPath = '';
  try {
    if (d.href) hrefPath = decodeURIComponent(`${new URL(d.href).pathname} ${new URL(d.href).search}`).replace(/[/_?=&-]+/g, ' ');
  } catch {
    /* not a URL */
  }
  let hard = false;
  let reason = '';
  let dialog = '';
  if (MONEY.test(text) || intent === 'purchase' || intent === 'pay') {
    hard = true;
    reason = 'Looks like it spends money or starts a paid commitment.';
  } else if (COMMITS.test(text) && !opensPage(d.href, s.page.url())) {
    // (A "Sell your car" link only opens the page with the quote form.)
    hard = true;
    reason = 'Commits you to a sale, an offer or an appointment.';
  } else if (DESTRUCTIVE.test(text) || DESTRUCTIVE.test(hrefPath) || intent === 'delete') {
    hard = true;
    reason = 'Looks destructive (delete / cancel / remove).';
  } else if ((TERMS.test(text) && !PRIVACY_CHOICE.test(label)) || intent === 'agree') {
    hard = true;
    reason = 'Agrees to terms or consents on your behalf.';
  } else if (DIALOG_ANSWER.test(label) && (dialog = await browser.dialogText(s, a.ref)) && (MONEY.test(dialog) || DESTRUCTIVE.test(dialog) || TERMS.test(dialog))) {
    // "OK" on "Permanently delete 120 messages?" is the delete.
    hard = true;
    reason = `Confirms: “${truncate(dialog, 120)}”`;
  } else if (
    d.personalFilled &&
    !d.quietToggle &&
    !onSignInPage(s.page.url()) &&
    !opensPage(d.href, s.page.url()) &&
    !DECLINE.test(label) &&
    (d.isSubmit || SUBMITTY.test(text) || FORWARD.test(label) || OFFERISH.test(text))
  ) {
    // A name, email or phone number typed on this page goes out with whatever moves on from it, even a "Continue"
    // that's only a <div>. (An approved outreach plan covers this on its sites.)
    reason = 'Sends the personal details typed on this page (name, email, phone or address).';
  } else if (
    (ctx.chatMode === 'ask' || ctx.chatMode === 'readonly') &&
    !DECLINE.test(label) &&
    onSignInPage(s.page.url()) &&
    (await grantsAccess(s))
  ) {
    // Ask first and Read-only chats: "Continue" or "Allow" on a "Sign in with…" consent screen hands a site access to
    // the account, so it isn't the plain sign-in step the rule below lets through.
    reason = 'Gives a site access to your account.';
  } else if (
    PRIVACY_CHOICE.test(label) ||
    (SAFE_NAV.test(label) && !(d.isSubmit && d.sendsForm && !onSignInPage(s.page.url()) && !(LOOKUP.test(label) && !d.personalForm)))
  ) {
    // "Continue" / "Next" only move along when they don't send a form. On a sign-up or checkout form the same word
    // submits it (and whatever boxes were ticked), so it asks; on a sign-in page it's just the next step of logging in.
    return null;
  } else if (SIGN_IN_ANSWER.test(label) && onSignInPage(s.page.url()) && STAY_SIGNED_IN.test(await browser.visibleText(s))) {
    // Answering "Stay signed in?" on a sign-in page is part of logging in, not sending anything.
    return null;
  } else if ((d.getForm && !SENDS.test(text)) || (d.inFilters && FILTER_APPLY.test(label))) {
    // A search/filter form or a filter panel only changes what the page shows.
    return null;
  } else if ((!d.quietToggle && (d.isSubmit || SUBMITTY.test(text))) || intent === 'submit' || intent === 'send') {
    // (Ticking "Send me the newsletter" sends nothing: the form's own button does, and that asks.)
    reason = 'Submits a form or sends something on your behalf.';
  } else if (!label && !d.href && /^(button|input)$/.test(d.tag) && !/^(navigate|expand|select)$/.test(intent)) {
    // A button with no words at all (an icon): Clara can't tell what it does.
    reason = 'A button with no label: Clara can’t tell what it does.';
  } else if (
    (ctx.chatMode === 'ask' || ctx.chatMode === 'readonly') &&
    !opensPage(d.href, s.page.url()) &&
    // ("Cancel" on a sign-in page backs out; elsewhere a lone "Cancel" can cancel an order, so it still asks.)
    !(onSignInPage(s.page.url()) && (DECLINE.test(label) || !(await grantsAccess(s))))
  ) {
    // Ask first and Read-only chats: anything but following a link (a toggle, "Add to cart", "Like", a tab that saves)
    // might change something, so only plain navigation goes ahead on its own. Picking your account on a sign-in page
    // is logging in; a screen that gives a site access to your account is not.
    reason = 'This chat is set to Ask first, and this click may change something (it isn’t just following a link).';
  } else return null;
  const payload: BrowserActionPayload = {
    url: s.page.url(),
    action: 'click',
    target: `${d.tag}${d.type ? `[${d.type}]` : ''} “${truncate(text || a.intent || 'no label', 80)}”`,
    reason: a.why ? `${reason} (Clara: ${truncate(String(a.why), 120)})` : reason,
    screenshot: await browser.screenshotForModel(s, 45).catch(() => null),
  };
  return {
    kind: 'browser_action',
    title: `Click “${truncate(text || 'button', 50)}” on ${hostOf(s.page.url())}`,
    summary: reason,
    reason,
    payload: payload as unknown as Record<string, unknown>,
    editable: [],
    whitelistable: !hard,
    profileId: s.profileId || ctx.profile,
    // What was approved: run() checks the button and site are still these before it clicks.
    args: { ...a, expect: { text: norm(d.text), host: hostOf(s.page.url()), session: s.id } },
  };
}

const norm = (t: string | null | undefined) => String(t ?? '').replace(/\s+/g, ' ').trim().slice(0, 200);

/**
 * An approved click or submit runs only on what the card showed. After a wait the page may have re-rendered ("Pay $5"
 * is now "Pay $500" under the same ref) or the tab changed.
 */
async function stillApproved(s: Session, a: Args): Promise<string | null> {
  const e = a.expect as { text: string; host: string; session: string } | undefined;
  if (!e) return null;
  if (s.id !== e.session) return 'The approved action was for a different browser tab.';
  if (hostOf(s.page.url()) !== e.host) return `The page moved to ${hostOf(s.page.url())} after you approved this (it was ${e.host}), so it wasn't done.`;
  if (a.ref) {
    const d = await browser.describe(s, a.ref).catch(() => null);
    if (!d || norm(d.text) !== e.text) return `The element changed after approval (it now says “${truncate(norm(d?.text) || 'nothing', 60)}”, not “${truncate(e.text, 60)}”), so it wasn't done. Look at the page again.`;
  }
  return null;
}

const sessionArg = { profile: S.str('Profile whose Chrome profile/logins to use (defaults to the task profile)') };

const browserOpen: ToolDef = {
  name: 'browser_open',
  group: 'browser',
  tier: 1,
  inChat: true,
  description:
    "Open a URL in the profile's persistent Chrome (real logins/cookies). Returns the page's interactive elements with [ref] numbers and visible text. Reuses the task's tab.",
  parameters: S.obj({ url: S.str('URL'), ...sessionArg }, ['url']),
  title: (a) => `Opened ${hostOf(String(a.url).includes('://') ? a.url : `https://${a.url}`) || a.url}`,
  // An address on this computer or the home network (router, printer, a local app) opens with the profile's logins,
  // so it asks first; public sites open freely.
  async gate(a, ctx): Promise<Gate | null> {
    const url = /^[a-z][a-z0-9+.-]*:\/\//i.test(String(a.url)) ? String(a.url) : `https://${a.url}`;
    let host: string;
    try {
      host = new URL(url).hostname;
    } catch {
      return null; // goto explains a bad address
    }
    if (!(await isLocalHost(host))) return null;
    const reason = 'This address is on this computer or your local network (a router, printer or local app). Clara’s browser is signed in to your accounts, so it asks first.';
    const payload: BrowserActionPayload = { url, action: 'open', target: host, reason, screenshot: null };
    return {
      kind: 'browser_action',
      title: `Open ${host} (local network)`,
      summary: url,
      reason,
      payload: payload as unknown as Record<string, unknown>,
      editable: [],
      whitelistable: true,
      profileId: ctx.profile,
      args: { ...a, url },
    };
  },
  async run(a, ctx) {
    const s = await session(ctx);
    await browser.goto(s, a.url);
    return ok(await pageSummary(s), truncate(await s.page.title().catch(() => ''), 60), { url: s.page.url() });
  },
};

const browserSnapshot: ToolDef = {
  name: 'browser_snapshot',
  group: 'browser',
  tier: 1,
  inChat: 'foreground',
  description:
    'Re-read the current page: interactive elements with [ref] numbers plus visible text (embedded frames included). A ref keeps its number while its element stays on the page; one that is gone fails rather than hitting something else. Call after any navigation or change.',
  parameters: S.obj({ include_text: S.bool('Include visible text (default true)') }),
  title: () => 'Read the page',
  async run(a, ctx) {
    const s = await existing(ctx);
    return ok(await pageSummary(s, a.include_text !== false), hostOf(s.page.url()));
  },
};

const browserClick: ToolDef = {
  name: 'browser_click',
  group: 'browser',
  tier: 1,
  inChat: 'foreground',
  description:
    'Click an element by [ref]. Clicks that submit, send, pay, agree, or delete are automatically held for approval. Set intent honestly: navigate | expand | select | submit | send | purchase | agree | delete.',
  parameters: S.obj(
    { ref: S.str('Element ref from the snapshot, e.g. "12" or "2:5"'), intent: S.str('What this click does'), why: S.str('Short reason (shown on approvals)') },
    ['ref'],
  ),
  title: (a) => `Clicked ${a.intent ? `(${a.intent})` : 'element'}`,
  gate: clickGate,
  async run(a, ctx) {
    const s = await existing(ctx);
    const changed = await stillApproved(s, a);
    if (changed) return fail(changed);
    const loc = await browser.need(s, a.ref);
    const getsFile = await namesAFile(loc);
    const downloadsBefore = s.downloadCount ?? 0;
    let missed: string | null;
    try {
      missed = await browser.clickChecked(s, loc, String(a.ref), 10_000);
    } catch (e) {
      return fail(`Couldn't click ${a.ref}: ${await explainFailure(s, a.ref, e)}.`);
    }
    if (getsFile) await browser.awaitDownload(s, downloadsBefore);
    await settle(s);
    const summary = await pageSummary(s);
    if (missed) return ok(`Careful: ${missed}.\n\n${summary}`, 'The click may have missed');
    return ok(summary, truncate(await s.page.title().catch(() => ''), 60));
  },
};

/** A file type or format in a button's words: "Microsoft Excel (.xlsx)", "Download PDF", "Export as CSV". */
const FILE_WORDS =
  /\.(xlsx|xlsm|xls|csv|tsv|ods|pdf|docx?|pptx?|odt|rtf|txt|zip|json|xml|ics|vcf|epub)\b|\bmicrosoft (excel|word|powerpoint)\b|\b(comma|tab)[- ]separated\b|\b(download|export)\b.{0,30}\b(pdf|csv|xlsx?|excel|word|docx?|zip|spreadsheet|workbook|file|report|statement|invoice|receipt|transcript)\b/i;

/** A click that should download a file: a link marked as one, or one that names a file type. */
async function namesAFile(loc: Locator): Promise<boolean> {
  const said = await loc
    .evaluate(
      (el) =>
        el.hasAttribute('download')
          ? '.zip'
          : [el.getAttribute('aria-label'), (el as HTMLElement).innerText, el.getAttribute('title'), el.getAttribute('href')].filter(Boolean).join(' ').slice(0, 400),
      undefined,
      { timeout: 1500 },
    )
    .catch(() => '');
  return FILE_WORDS.test(said);
}

/** "2:21 (Debit · row 1)": a ref with the name the page gives its field, so a result says which box got what. */
const named = (s: Session, ref: string) => {
  const l = browser.labelOf(s, ref);
  return l ? `${ref} (${truncate(l, 60)})` : ref;
};

/** What a field shows after typing, said plainly when the site changed it, flags it or offers suggestions. */
function typedNote(text: string, r: Typed): string {
  const shows = truncate(r.value.replace(/\s+/g, ' '), 80);
  const parts: string[] = [];
  if (r.same) {
    if (shows && shows !== text) parts.push(`it shows “${shows}”`);
  } else parts.push(`but it shows “${shows}”, not “${truncate(text, 60)}” (the site reformatted, cut or refused it: check that's right before moving on)`);
  if (r.invalid) parts.push(`the page flags it: “${truncate(r.invalid, 120)}”`);
  if (r.suggestions?.length) parts.push(`it suggests: ${r.suggestions.map((x) => `“${truncate(x, 50)}”`).join(' | ')} (if the page needs one of these picked, choose it with browser_select)`);
  return parts.join('; ');
}

/** A failed click or fill in words the agent can act on: a bare timeout becomes what's in the way. */
async function explainFailure(s: Session, ref: string, e: unknown): Promise<string> {
  const raw = (e instanceof Error ? e.message : String(e)).replace(/\u001b\[[0-9;]*m/g, '');
  const msg = raw.split('\n')[0]!;
  if (!/timeout \d+ms exceeded/i.test(msg)) return truncate(msg, 200);
  const why = await browser.whyStuck(s, ref);
  if (why) return why;
  // What Playwright saw while it waited.
  if (/element is inert|intercepts pointer events/.test(raw)) return 'something is covering it (a popup, dialog or overlay): close that first';
  if (/element is not visible/.test(raw)) return "it isn't visible: scroll to it, or open the menu or tab it's in";
  if (/element is not enabled/.test(raw)) return "it's disabled right now";
  if (/element is not editable/.test(raw)) return "it can't be typed into right now";
  return 'it never became ready to use (it may be waiting on another step, or be covered)';
}

/**
 * An entry in a custom dropdown that does something when clicked ("Delete account" in an actions menu, "Pay now"),
 * rather than just setting a value: it's clicked with browser_click, which checks it like any other click.
 */
function riskyOption(label: string, kind: string): string | null {
  if (MONEY.test(label)) return 'looks like it spends money';
  if (COMMITS.test(label)) return 'commits you to a sale, an offer or an appointment';
  if (DESTRUCTIVE.test(label)) return 'looks destructive';
  if (TERMS.test(label) && !PRIVACY_CHOICE.test(label.trim())) return 'agrees to terms';
  if (/^(menuitem|menuitemradio|button|a|link)$/.test(kind) && SUBMITTY.test(label)) return 'sends or submits something';
  return null;
}
/**
 * The check on an entry about to be picked from a list: riskyOption's words, then the same check as a click on it (it
 * is one). The chat's mode is left out: picking was already asked about where the chat asks first.
 */
function pickCheck(ctx: ToolContext) {
  return async (label: string, kind: string, ref: string): Promise<string | null> => {
    const risky = riskyOption(label, kind);
    if (risky) return risky;
    try {
      const g = await clickGate({ ref, intent: 'select' }, { ...ctx, chatMode: 'normal' });
      return g ? `would need your approval as a click (${g.reason.replace(/\.$/, '').replace(/^./, (c) => c.toLowerCase())})` : null;
    } catch {
      return "couldn't be checked before clicking";
    }
  };
}
const REFUSED_PICK = ': it was not picked from the list. If that is really what you mean, open the list, take a snapshot and click it with browser_click (it will be checked like any click).';

/** Why a pick failed, in words the agent can act on. */
function pickFailed(ref: string, option: string, r: { seen: string[]; refused?: string; textbox?: boolean }): string {
  if (r.refused) return `${r.refused}${REFUSED_PICK}`;
  if (r.textbox)
    return `Ref ${ref} is a text box, not a list: nothing in it says “${option}”${r.seen.length ? ` (it showed: ${r.seen.slice(0, 5).join(' | ')})` : ''}. To type into it, use browser_type.`;
  return `No option says “${option}”.${r.seen.length ? ` The list offers: ${r.seen.join(' | ')}` : ' Take a snapshot to see what the list shows.'}`;
}

const browserType: ToolDef = {
  name: 'browser_type',
  group: 'browser',
  tier: 1,
  inChat: 'foreground',
  description:
    'Type into a field by [ref] (replaces its content, even in boxes that format what you type) and say what the field then shows. Never type passwords, card numbers or one-time codes — use browser_fill_credential or browser_request_takeover. submit=true presses Enter: running a search needs no approval; submitting any other form is held for approval.',
  parameters: S.obj({ ref: S.str('Field ref'), text: S.str('Text to enter'), submit: S.bool('Press Enter afterwards') }, ['ref', 'text']),
  title: () => 'Typed into a field',
  async gate(a, ctx) {
    const flags = sensitiveFlags(String(a.text ?? '')).filter((f) => HARD_FLAGS.test(f));
    const s = await existing(ctx);
    const d = await browser.describe(s, a.ref);
    if (d.isPassword) throw new Error('Refusing to type into a password field. Use browser_fill_credential.');
    // Running a search or a filter form (method="get") is just looking something up; anything else submitted waits
    // for approval, in a form or not (a chat box sends on Enter without one).
    if (!flags.length && !(a.submit && !d.isSearch && !d.getForm)) return null;
    return {
      kind: 'browser_action',
      title: flags.length ? `Enter sensitive data on ${hostOf(s.page.url())}` : `Type and submit on ${hostOf(s.page.url())}`,
      summary: truncate(String(a.text), 140),
      reason: flags.length ? `Contains ${flags.join(', ')}.` : 'Submits a form on your behalf.',
      payload: {
        url: s.page.url(),
        action: a.submit ? 'type_and_submit' : 'type',
        target: `${d.tag} “${d.text}”`,
        reason: flags.join(', ') || 'submit',
        text: a.text,
        screenshot: await browser.screenshotForModel(s, 45).catch(() => null),
      },
      editable: ['text'],
      whitelistable: flags.length === 0,
      profileId: s.profileId || ctx.profile,
      // Typed only into the field and site that were approved (see stillApproved).
      args: { ...a, expect: { text: norm(d.text), host: hostOf(s.page.url()), session: s.id } },
    };
  },
  async run(a, ctx) {
    const s = await existing(ctx);
    const changed = await stillApproved(s, a);
    if (changed) return fail(changed);
    const text = String(a.text ?? '');
    let r: Typed;
    try {
      // Leave the field afterwards (so the site takes the value), unless Enter comes next.
      r = await browser.enterText(s, a.ref, text, { commit: !a.submit });
    } catch (e) {
      const why = await explainFailure(s, a.ref, e);
      return fail(why.startsWith("Can't type") ? why : `Couldn't type into ${a.ref}: ${why}.`);
    }
    const note = typedNote(text, r);
    if (a.submit) {
      await browser.locator(s, a.ref).press('Enter');
      await settle(s);
      return ok(`Typed into ${named(s, a.ref)}${note ? `, ${note}` : ''}, and pressed Enter.\n\n${await pageSummary(s)}`, 'Typed and submitted');
    }
    return ok(`Typed into ${named(s, a.ref)}${note ? `${r.same ? ':' : ','} ${note}` : ''}.`, truncate(text, 40));
  },
};

const browserSelect: ToolDef = {
  name: 'browser_select',
  group: 'browser',
  tier: 1,
  inChat: false,
  description:
    'Choose an option in a dropdown by its text: a native <select>, or a custom one ("Select year" boxes, comboboxes) that opens a list when clicked. For a checkbox, radio or answer card, use browser_click.',
  parameters: S.obj({ ref: S.str('The dropdown (or its "Select…" box) ref'), option: S.str('Option text') }, ['ref', 'option']),
  title: (a) => `Selected “${truncate(a.option ?? '', 30)}”`,
  // Picking from a native list changes nothing by itself. A custom one is opened by clicking it, so that click is
  // checked like any other: a "Select year" box goes ahead, a link or a "Submit" button is no list at all, and an
  // Ask-first or Read-only chat asks first. (An entry that acts when clicked is refused in run(), see riskyOption.)
  async gate(a, ctx) {
    const s = await existing(ctx);
    if (await browser.isNativeSelect(s, a.ref)) return null;
    const d = await browser.describe(s, a.ref);
    if (d.href && opensPage(d.href, s.page.url())) throw new Error(`Ref ${a.ref} is a link (to ${truncate(d.href, 80)}), not a list to choose from. Use browser_click to follow it, or take a snapshot to find the list.`);
    if (d.isSubmit) throw new Error(`Ref ${a.ref} is a submit button, not a list to choose from. Take a snapshot to find the list.`);
    const option = truncate(String(a.option ?? ''), 40);
    const ask = ctx.chatMode === 'ask' || ctx.chatMode === 'readonly';
    if (d.tag === 'input' || d.tag === 'textarea') {
      // A box that suggests as you type is typed into, not clicked: what is typed is checked as browser_type checks it.
      const typed = await browserType.gate!({ ref: a.ref, text: a.option }, ctx);
      if (typed) return { ...typed, editable: [], args: { ...a, expect: (typed.args as Args | undefined)?.expect } };
      if (!ask) return null;
      const reason = 'This chat is set to Ask first, and choosing from this list means clicking on the page.';
      return {
        kind: 'browser_action',
        title: `Choose “${option}” on ${hostOf(s.page.url())}`,
        summary: reason,
        reason,
        payload: { url: s.page.url(), action: 'choose', target: String(a.option ?? ''), reason, screenshot: await browser.screenshotForModel(s, 45).catch(() => null) },
        editable: [],
        whitelistable: true,
        profileId: s.profileId || ctx.profile,
      };
    }
    const g = await clickGate({ ref: a.ref, intent: 'expand' }, ctx);
    if (!g) return null;
    return {
      ...g,
      title: `Choose “${option}” on ${hostOf(s.page.url())}`,
      args: { ...a, expect: (g.args as Args | undefined)?.expect },
    };
  },
  async run(a, ctx) {
    const s = await existing(ctx);
    const changed = await stillApproved(s, a);
    if (changed) return fail(changed);
    const r = await browser.chooseOption(s, a.ref, String(a.option ?? ''), pickCheck(ctx));
    if (!r.chosen) return fail(pickFailed(a.ref, String(a.option ?? ''), r));
    await settle(s, 1500);
    const put = r.shows && r.shows !== r.chosen ? ` The list put it back to “${r.shows}”: the page may not allow that choice yet.` : '';
    return ok(`Selected “${r.chosen}” in ${named(s, a.ref)}.${put}\n\n${await pageSummary(s)}`, truncate(r.chosen, 40));
  },
};

/** Fill a field, pick an option or click, without re-reading the page (so the other refs in a batch stay valid). */
type FormStep = { ref: string; value?: string; click?: boolean };

const browserFillForm: ToolDef = {
  name: 'browser_fill_form',
  group: 'browser',
  tier: 1,
  inChat: 'foreground',
  description:
    'Fill in a page in one call: steps run in order, by [ref] from the latest snapshot. {ref, value} types into a field, chooses that option in a dropdown (native or custom), or on a radio button or checkbox picks the option whose words are the value ("true"/"false" ticks a checkbox); {ref, click: true} clicks (a radio button, an answer card like "Yes" or "Good", a checkbox, "Continue"). Each step gets the same checks as on its own: if one needs approval, the batch stops just before it and says which, and you do that step alone. Returns the page after the last step. Use it whenever a page has two or more things to fill or pick.',
  parameters: S.obj(
    {
      steps: S.arr(
        { type: 'object', properties: { ref: { type: 'string' }, value: { type: 'string' }, click: { type: 'boolean' } }, required: ['ref'] },
        'Steps in page order, e.g. [{"ref":"12","value":"169333"},{"ref":"14","value":"91402"},{"ref":"20","click":true}]',
      ),
    },
    ['steps'],
  ),
  title: (a) => `Filled in ${Array.isArray(a.steps) ? a.steps.length : 0} field${Array.isArray(a.steps) && a.steps.length === 1 ? '' : 's'}`,
  async run(a, ctx) {
    const s = await existing(ctx);
    const steps = (Array.isArray(a.steps) ? (a.steps as FormStep[]) : []).filter((x) => x && x.ref != null).slice(0, 40);
    if (!steps.length) return fail('Give at least one step: {ref, value} or {ref, click: true}.');
    const done: string[] = [];
    const page = async (head: string) => `${head}\n\n${await pageSummary(s)}`;
    for (const [i, st] of steps.entries()) {
      const ref = String(st.ref);
      const what = st.click || st.value == null ? 'click' : 'fill';
      let tool: ToolDef;
      let args: Args;
      let kind: 'type' | 'select' | 'click' = 'click';
      /** A radio option or checkbox chosen by a value: what was done ("chose “Email”", "unticked “Send me tips”"). */
      let picked: string | null = null;
      // A click that loaded a new page took the old [ref]s with it: say so at once rather than wait for a timeout.
      if (!(await Promise.resolve().then(() => browser.locator(s, ref).count()).catch(() => 0)))
        return ok(await page(`${done.length ? `Done: ${done.join('; ')}.\n` : ''}Step ${i + 1}: ref ${ref} is gone (the page changed). Here is the page now; carry on from there.`));
      if (what === 'click') {
        tool = browserClick;
        args = { ref };
      } else {
        const el = await browser.describe(s, ref).catch(() => null);
        if (!el) return ok(await page(`${done.length ? `Done: ${done.join('; ')}.
` : ''}Step ${i + 1}: ref ${ref} is gone (the page changed). Here is the page now; carry on from there.`));
        // A radio button or checkbox can't be typed into: a value picks the option that says it (or ticks the box).
        const choice = await browser.toggleTarget(s, ref, String(st.value)).catch(() => null);
        if (choice?.already) {
          done.push(`“${truncate(choice.label, 40)}” was already ${choice.kind === 'radio' ? 'chosen' : 'as asked'}`);
          continue;
        }
        if (choice && !choice.target) {
          const why =
            choice.kind === 'radio'
              ? `it's a radio button, and none of its options says “${truncate(String(st.value), 60)}”${choice.options.length ? ` (they say: ${choice.options.map((o) => `“${truncate(o, 40)}”`).join(', ')})` : ''}`
              : `it's a checkbox, and “${truncate(String(st.value), 60)}” doesn't say whether to tick it (use "true" or "false")`;
          return ok(await page(`${done.length ? `Done: ${done.join('; ')}.
` : ''}Step ${i + 1} (ref ${ref}): ${why}. Give an option's words as the value, or click the one you want with {ref, click: true}.`));
        }
        if (choice?.target) {
          tool = browserClick;
          args = { ref: choice.target };
          picked = `${choice.kind === 'radio' ? 'chose' : choice.ticks === false ? 'unticked' : 'ticked'} “${truncate(choice.label, 40)}”`;
        } else {
          const listy = el.tag === 'select' || (await browser.locator(s, ref).evaluate((x) => /combobox|listbox/.test(x.getAttribute('role') || '') || (!/^(input|textarea)$/i.test(x.tagName) && !(x as HTMLElement).isContentEditable)).catch(() => false));
          kind = listy ? 'select' : 'type';
          tool = listy ? browserSelect : browserType;
          args = listy ? { ref, option: String(st.value) } : { ref, text: String(st.value) };
        }
      }
      let decision;
      try {
        decision = await authorize(tool, args, ctx);
      } catch (e) {
        return ok(await page(`${done.length ? `Done: ${done.join('; ')}.\n` : ''}Stopped at step ${i + 1} (ref ${ref}): ${truncate(e instanceof Error ? e.message : String(e), 300)}`));
      }
      if (decision.kind === 'approval' || decision.kind === 'refused') {
        const why = decision.kind === 'refused' ? decision.reason : `it needs the user's approval (${decision.gate.reason})`;
        return ok(
          await page(
            `${done.length ? `Done: ${done.join('; ')}.\n` : ''}Stopped before step ${i + 1} (${what} ref ${ref}): ${why} Do that step on its own with ${tool.name}${decision.kind === 'approval' ? ' (the system will ask the user)' : ''}, then carry on.`,
          ),
        );
      }
      /** How a step that needed the user's say-so was cleared, for the result (so the agent reports it truly). */
      let cleared = '';
      if (decision.kind !== 'auto') {
        const by = decision.kind === 'rule' ? `your rule “${decision.rule.name}”` : decision.kind === 'plan' ? 'the plan you approved' : 'Auto-approve';
        cleared = decision.kind === 'rule' ? ` (pre-approved by the user's rule “${decision.rule.name}”)` : decision.kind === 'plan' ? ' (covered by the plan the user approved)' : ' (auto-approved: this chat is set to Auto-approve)';
        ctx.step(`Covered by ${by}: ${decision.gate.title}`, 'info');
        if (decision.kind === 'rule') rules.touch(decision.rule.id);
        audit({ taskId: ctx.task.id, profileId: ctx.profile, tool: tool.name, tier: 2, decision: decision.kind, ruleId: decision.kind === 'rule' ? decision.rule.id : null, args, result: 'in browser_fill_form' });
      }
      const run = decision.kind === 'auto' ? args : (decision.gate.args ?? args);
      const changed = await stillApproved(s, run);
      if (changed) return ok(await page(`${done.length ? `Done: ${done.join('; ')}.\n` : ''}Stopped at step ${i + 1}: ${changed}`));
      try {
        const target = kind === 'click' ? String((run as { ref?: unknown }).ref ?? ref) : ref;
        const loc = browser.locator(s, target);
        if (kind === 'click') {
          const missed = await browser.clickChecked(s, loc, target, 8000);
          await settle(s, 1200);
          if (missed) return ok(await page(`${done.length ? `Done: ${done.join('; ')}.\n` : ''}Stopped at step ${i + 1} (ref ${ref}): ${missed}. The steps after it weren't done.`));
          done.push(`${picked ?? `clicked ${named(s, ref)}`}${cleared}`);
        } else if (kind === 'select') {
          const r = await browser.chooseOption(s, ref, String(st.value), pickCheck(ctx));
          if (!r.chosen) return ok(await page(`${done.length ? `Done: ${done.join('; ')}.\n` : ''}Step ${i + 1} (ref ${ref}): ${pickFailed(ref, String(st.value), r)}`));
          await settle(s, 800);
          done.push(`${named(s, ref)} = “${truncate(r.chosen, 40)}”${r.shows && r.shows !== r.chosen ? ` (the list put it back to “${truncate(r.shows, 40)}”)` : ''}${cleared}`);
        } else {
          const value = String(st.value);
          const r = await browser.enterText(s, ref, value);
          const note = typedNote(value, r);
          done.push(`${named(s, ref)} = “${truncate(value, 40)}”${note ? ` (${note})` : ''}${cleared}`);
        }
      } catch (e) {
        const why = (await explainFailure(s, ref, e)).replace(/^Can't type into [\d:]+: /, '').replace(/\.$/, '');
        return ok(await page(`${done.length ? `Done: ${done.join('; ')}.\n` : ''}Step ${i + 1} (ref ${ref}) failed: ${why}. Here is the page now.`));
      }
    }
    await settle(s);
    return ok(await page(`Done: ${done.join('; ')}.`), `${done.length} step${done.length === 1 ? '' : 's'}`);
  },
};

/**
 * What pressing `key` with this focus could send, submit or press (hard: spends, deletes or agrees, so no rule may
 * pre-approve it), or null when it can't do any of that.
 */
async function pressRisk(s: Session, key: string, f: FocusInfo, ctx: ToolContext): Promise<{ what: string; hard: boolean } | null> {
  // Enter (with any modifier: Ctrl+Enter sends mail in Gmail and Outlook) and Space can send, submit or press
  // whatever has focus. Every other key just moves around or types.
  const parts = key.split('+');
  const main = parts.pop() ?? '';
  const modified = parts.length > 0;
  const enter = isEnter(main);
  const space = main === ' ' || /^(space|spacebar)$/i.test(main);
  if (!enter && !space) return null;
  if (f.kind === 'none' || f.kind === 'toggle') return null;
  if (space && f.kind === 'text') return null;
  // Enter in a search box or a form that only loads a page looks something up.
  if (enter && !modified && f.kind === 'text' && (f.getForm || (await browser.focusedIsSearch(s)))) return null;
  if (f.kind === 'button') {
    // Enter or Space on a button clicks it, so the click rules decide: "Close" goes ahead, "Place order" asks.
    const ref = await browser.focusRef(s);
    const g = ref ? await clickGate({ ref }, ctx).catch(() => undefined) : undefined;
    if (g === null) return null;
    return { what: `press “${f.label || 'the focused button'}”`, hard: g ? !g.whitelistable : false };
  }
  return { what: f.kind === 'frame' ? 'press a key in an embedded frame' : 'send or submit', hard: false };
}
// Playwright also presses Enter for "\n" and "\r".
const isEnter = (key: string) => /^(enter|numpadenter|return|\n|\r)$/i.test(key.split('+').pop() ?? '');
const isEnterOrSpace = (key: string) => isEnter(key) || /^(space|spacebar| )$/i.test(key.split('+').pop() ?? '');
const MAX_KEYS_TEXT = 200;

const browserPress: ToolDef = {
  name: 'browser_press',
  group: 'browser',
  tier: 1,
  inChat: false,
  description:
    'Press keys. key: one key or chord on the focused element ("Escape", "Tab", "ArrowDown", "Enter", "Control+Enter"). text: characters to type as key presses first, for games and pages that listen to the keyboard instead of a text field (a word-game guess is text "crane" with key "Enter", in one call). To replace what a text field holds, use browser_type instead: it clears the field first and says what the field then shows. Returns the page after Enter or typed text. Enter or Space that could submit, send or press a button is treated like a click on it.',
  parameters: S.obj({ text: S.str('Characters to type, one key press each, before key'), key: S.str('Key or chord to press, after text') }),
  title: (a) => (a.text ? `Typed “${truncate(String(a.text), 30)}”${a.key ? ` + ${a.key}` : ''}` : `Pressed ${a.key}`),
  async gate(a, ctx) {
    const text = String(a.text ?? '');
    const key = String(a.key ?? '');
    if (!text && !key) throw new Error('Give text to type, a key to press, or both.');
    if (/[\r\n\t]/.test(text)) throw new Error("text can't hold Enter or Tab: pass that as key.");
    if (text.length > MAX_KEYS_TEXT) throw new Error(`text is for short key sequences (up to ${MAX_KEYS_TEXT} characters). To fill a field, use browser_type.`);
    if (!text && !isEnterOrSpace(key)) return null;
    const s = await existing(ctx);
    const f = await browser.focusInfo(s);
    if (text && f.password) throw new Error('Refusing to type into a password field. Use browser_fill_credential.');
    const flags = sensitiveFlags(text).filter((x) => HARD_FLAGS.test(x));
    // A space typed while a button has focus presses it, just like the Space key.
    const spaceRisk = text.includes(' ') ? await pressRisk(s, ' ', f, ctx) : null;
    const keyRisk = key ? await pressRisk(s, key, f, ctx) : null;
    const risk = spaceRisk ?? keyRisk;
    if (!flags.length && !risk) return null;
    const steps = [text && `type “${truncate(text, 60)}”`, key && `press ${key}`].filter(Boolean).join(', then ');
    return {
      kind: 'browser_action',
      title: flags.length
        ? `Enter sensitive data on ${hostOf(s.page.url())}`
        : `${f.kind === 'button' ? `Press “${truncate(f.label || 'button', 40)}”` : 'Send or submit'} on ${hostOf(s.page.url())}`,
      summary: `${steps.charAt(0).toUpperCase()}${steps.slice(1)}${f.label ? ` on “${truncate(f.label, 60)}”` : ''}`,
      reason: flags.length ? `Contains ${flags.join(', ')}.` : `${spaceRisk ? 'Typing a space' : `Pressing ${key}`} here could ${risk!.what} on your behalf.`,
      payload: {
        url: s.page.url(),
        action: steps,
        target: f.label || (f.kind === 'frame' ? 'embedded frame' : f.kind === 'none' ? 'the page' : 'focused field'),
        reason: flags.join(', ') || 'submit',
        ...(text ? { text } : {}),
        screenshot: await browser.screenshotForModel(s, 45).catch(() => null),
      },
      editable: [],
      whitelistable: flags.length === 0 && !spaceRisk?.hard && !keyRisk?.hard,
      profileId: s.profileId || ctx.profile,
      // What was approved: run() checks the focus and site are still these before pressing anything.
      args: { ...a, expect: { kind: f.kind, label: f.label, host: hostOf(s.page.url()), session: s.id } },
    };
  },
  async run(a, ctx) {
    const s = await existing(ctx);
    const text = String(a.text ?? '').slice(0, MAX_KEYS_TEXT);
    const key = String(a.key ?? '');
    const e = a.expect as { kind: string; label: string; host: string; session: string } | undefined;
    if (e) {
      if (s.id !== e.session || hostOf(s.page.url()) !== e.host) return fail("The page changed after you approved this, so nothing was pressed. Look at the page again.");
      const now = await browser.focusInfo(s);
      if (now.kind !== e.kind || now.label !== e.label)
        return fail(`The focus moved after you approved this (it's now on ${now.label ? `“${truncate(now.label, 60)}”` : `a ${now.kind}`}), so nothing was pressed. Look at the page again.`);
    }
    // "Select all, then type this" given as one call: typing first and then selecting everything is never what's meant.
    if (text && /^(control|ctrl|meta|cmd)\+a$/i.test(key)) {
      await s.page.keyboard.press(process.platform === 'darwin' ? 'Meta+A' : 'Control+A');
      await s.page.keyboard.type(text, { delay: 40 });
      await settle(s, 2500);
      return ok(`Selected all, then typed “${text}”.\n\n${await pageSummary(s)}`);
    }
    if (text) {
      const before = key ? await browser.focusInfo(s) : null;
      await s.page.keyboard.type(text, { delay: 40 });
      if (before) {
        // Typing can move focus (a site's keyboard shortcut): the key must not land somewhere nobody checked.
        const after = await browser.focusInfo(s);
        if ((after.kind !== before.kind || after.label !== before.label) && (await pressRisk(s, key, after, ctx))) {
          await settle(s);
          return ok(
            `Typed “${text}”, but didn't press ${key}: typing moved the focus to ${after.label ? `“${after.label}”` : `a ${after.kind}`}. Check the page, then press it on its own if you still mean to.\n\n${await pageSummary(s)}`,
          );
        }
      }
    }
    if (key) await s.page.keyboard.press(key);
    // A game revealing its tiles or a page answering a search takes a moment: wait for it before reading.
    await settle(s, text || isEnter(key) ? 4000 : 2500);
    return ok(text || isEnter(key) ? await pageSummary(s) : 'Pressed.');
  },
};

const browserScroll: ToolDef = {
  name: 'browser_scroll',
  group: 'browser',
  tier: 1,
  inChat: false,
  description: 'Scroll the page (or to a [ref]). A page whose content sits in a frame or a scrolling pane is scrolled there.',
  parameters: S.obj({ direction: S.enum(['up', 'down', 'top', 'bottom'], 'Direction'), ref: S.str('Scroll this element into view instead') }),
  title: () => 'Scrolled',
  async run(a, ctx) {
    const s = await existing(ctx);
    if (a.ref) await (await browser.need(s, a.ref)).scrollIntoViewIfNeeded({ timeout: 8000 });
    else await browser.scrollPage(s, String(a.direction ?? 'down'));
    await sleep(300);
    return ok(await pageSummary(s, false));
  },
};

const browserBack: ToolDef = {
  name: 'browser_back',
  group: 'browser',
  tier: 1,
  inChat: false,
  description: 'Go back in history.',
  parameters: S.obj({}),
  title: () => 'Went back',
  async run(_a, ctx) {
    const s = await existing(ctx);
    await s.page.goBack({ timeout: 15_000 }).catch(() => undefined);
    await settle(s);
    return ok(await pageSummary(s));
  },
};

const browserWait: ToolDef = {
  name: 'browser_wait',
  group: 'browser',
  tier: 1,
  inChat: false,
  description: 'Wait for text to appear on the page or for some seconds (max 60). For long waits use task_sleep.',
  parameters: S.obj({ text: S.str('Text to wait for'), seconds: S.num('Seconds to wait (default 5)') }),
  title: (a) => (a.text ? `Waited for “${truncate(a.text, 30)}”` : 'Waited'),
  async run(a, ctx) {
    const s = await existing(ctx);
    const secs = Math.min(60, a.seconds ?? (a.text ? 30 : 5));
    if (a.text) {
      const found = await s.page
        .getByText(a.text, { exact: false })
        .first()
        .waitFor({ timeout: secs * 1000 })
        .then(() => true)
        .catch(() => false);
      return ok(found ? `"${a.text}" appeared.\n\n${await pageSummary(s, false)}` : `"${a.text}" did not appear within ${secs}s.`);
    }
    await sleep(secs * 1000, ctx.signal);
    return ok(await pageSummary(s, false));
  },
};

const browserScreenshot: ToolDef = {
  name: 'browser_screenshot',
  group: 'browser',
  tier: 1,
  inChat: false,
  description: 'Look at the page visually (returns an image). Use when layout matters or the snapshot is unclear.',
  parameters: S.obj({}),
  title: () => 'Looked at the page',
  async run(_a, ctx): Promise<ToolResult> {
    const s = await existing(ctx);
    const data = await browser.screenshotForModel(s, 65);
    return { content: [{ type: 'text', text: `Screenshot of ${s.page.url()}` }, { type: 'image', mime: 'image/jpeg', data }], summary: hostOf(s.page.url()) };
  },
};

const browserExtract: ToolDef = {
  name: 'browser_extract',
  group: 'browser',
  tier: 1,
  inChat: false,
  description:
    'Get the full visible text of the page, including what embedded frames show (an embedded tool, form or document), or of the first element a CSS selector matches in any of them, e.g. to read an order page or article.',
  parameters: S.obj({ selector: S.str('Optional CSS selector') }),
  title: () => 'Read page text',
  async run(a, ctx) {
    const s = await existing(ctx);
    const text = await browser.extractText(s, a.selector ? String(a.selector) : undefined);
    if (a.selector && !text) return ok(`Nothing on the page (or in its frames) matches “${a.selector}”, or it has no text.`, '0 chars');
    return ok(truncate(text, 20_000), `${text.length} chars`);
  },
};

const browserFillCredential: ToolDef = {
  name: 'browser_fill_credential',
  group: 'browser',
  tier: 1,
  inChat: 'foreground',
  description:
    'Fill a login field from a saved login (OS keychain / 1Password) WITHOUT you ever seeing the value. Pass the login NAME listed in your context. field "username" fills the saved username or email (for logins marked "username + password"); field "password" (default) fills the password. On a two-step sign-in, fill the username, continue, then fill the password. Auto-allowed on the login’s configured sites; elsewhere it needs approval.',
  parameters: S.obj(
    {
      ref: S.str('Field ref'),
      secret: S.str('Saved login name, e.g. "amazon"'),
      field: S.enum(['password', 'username'], 'Which part of the login to fill (default: password)'),
    },
    ['ref', 'secret'],
  ),
  title: (a) => `Filled ${a.secret}${a.field === 'username' ? ' username' : ''}`,
  available: (p) => p.some((x) => secretNames(x).length > 0),
  async gate(a, ctx) {
    const t = await credentialTarget(a, ctx);
    // On the login's sites, or already approved for this site in this task (e.g. the username): no (second) ask.
    if (t.allowed) return null;
    const pageHost = hostOf(t.s.page.url());
    const where = t.host === pageHost ? t.host : `${t.host || 'an unknown site'} (inside ${pageHost})`;
    if (pendingCredentialGrants.size > 200) pendingCredentialGrants.clear();
    const token = uid('cg');
    pendingCredentialGrants.set(token, { taskId: ctx.task.id, key: t.key });
    return {
      kind: 'credential',
      title: `Use “${a.secret}” on ${where}`,
      summary: t.cfg.domains?.length
        ? `Saved for ${t.cfg.domains.join(', ')}. Approving covers the username and password here for this task. To skip this next time, add ${t.host} to the login’s sites under Connections → Saved logins.`
        : 'No sites are set for this login. Approving covers the username and password here for this task.',
      reason: t.secure ? 'Enters a stored credential on a site it is not bound to.' : 'Enters a stored credential on a page that isn’t encrypted (http://), where it could be read on the network.',
      payload: { url: t.s.page.url(), action: 'fill_credential', target: a.secret, reason: `Host ${where}`, screenshot: await browser.screenshotForModel(t.s, 45).catch(() => null) },
      editable: [],
      whitelistable: false,
      profileId: t.profile,
      // The approval is for this exact task, login and site; run() checks the token before using it.
      args: { ...a, grant: token },
    };
  },
  async run(a, ctx) {
    const t = await credentialTarget(a, ctx);
    if (!t.allowed) {
      const p = typeof a.grant === 'string' ? pendingCredentialGrants.get(a.grant) : undefined;
      if (!p || p.taskId !== ctx.task.id || p.key !== t.key) {
        return fail(
          `The user hasn't approved "${a.secret}" for ${t.host || 'this page'} (the page may have changed since they were asked). Call browser_fill_credential again to ask them.`,
        );
      }
      pendingCredentialGrants.delete(a.grant);
      if (credentialGrants.size > 200) credentialGrants.clear();
      const grants = credentialGrants.get(ctx.task.id) ?? new Set<string>();
      grants.add(t.key);
      credentialGrants.set(ctx.task.id, grants);
    }
    if (a.field === 'username') {
      if (!t.cfg.username) {
        return fail(`The saved login "${a.secret}" has no username. Ask the user to add one under Connections → Saved logins, or use browser_request_takeover.`);
      }
      const user = await resolveProfileUsername(t.profile, a.secret);
      if (!user) return fail(`The username for "${a.secret}" could not be read (1Password locked or missing).`);
      await browser.locator(t.s, a.ref).fill(user, { timeout: 10_000 });
      return ok(`Filled the ${a.secret} username (value hidden).`, 'Filled username (hidden)');
    }
    const value = await resolveProfileSecret(t.profile, a.secret);
    if (!value) return fail(`Secret "${a.secret}" could not be resolved (keychain/1Password locked or missing).`);
    const loc = browser.locator(t.s, a.ref);
    await loc.fill(value, { timeout: 10_000 });
    // Marked, so snapshots and screenshots keep it hidden even if a "show password" toggle reveals it.
    await loc.evaluate((el) => el.setAttribute('data-clara-cred', '1')).catch(() => undefined);
    return ok(`Filled ${a.secret} (value hidden).`, 'Filled (hidden)');
  },
};

const browserUpload: ToolDef = {
  name: 'browser_upload',
  group: 'browser',
  tier: 3,
  inChat: true,
  description: 'Upload a stored document (by document id) into a file input / upload button. Always needs the user’s approval.',
  parameters: S.obj({ ref: S.str('File input or upload button ref'), document_id: S.str('Document id') }, ['ref', 'document_id']),
  title: () => 'Upload a document',
  // Sharing one of your documents with a website is always your call.
  whitelistable: false,
  async gate(a, ctx) {
    const d = docs.get(a.document_id);
    if (!d || !ctx.profiles.includes(d.profileId)) throw new Error('No such document in scope.');
    const s = await existing(ctx);
    return {
      kind: 'file',
      title: `Upload “${d.name}” to ${hostOf(s.page.url())}`,
      summary: d.summary ? truncate(d.summary, 160) : d.name,
      reason: 'Shares one of your documents with a website.',
      payload: { url: s.page.url(), action: 'upload', target: d.name, documentId: d.id, reason: d.docType ?? 'document', screenshot: await browser.screenshotForModel(s, 45).catch(() => null) },
      editable: [],
      whitelistable: false,
      profileId: d.profileId,
      // Uploaded only to the site and button that were approved.
      args: { ...a, expect: { text: norm((await browser.describe(s, a.ref).catch(() => null))?.text), host: hostOf(s.page.url()), session: s.id } },
    };
  },
  async run(a, ctx) {
    const s = await existing(ctx);
    const changed = await stillApproved(s, a);
    if (changed) return fail(changed);
    const d = docs.get(a.document_id)!;
    if (!fs.existsSync(d.path)) return fail('The stored file is missing.');
    const loc = browser.locator(s, a.ref);
    const info = await browser.describe(s, a.ref);
    if (info.isFile) await loc.setInputFiles(d.path);
    else {
      const [chooser] = await Promise.all([s.page.waitForEvent('filechooser', { timeout: 10_000 }), loc.click()]);
      await chooser.setFiles(d.path);
    }
    await settle(s);
    return ok(`Uploaded ${d.name}.`, d.name);
  },
};

const browserTakeover: ToolDef = {
  name: 'browser_request_takeover',
  group: 'browser',
  tier: 1,
  inChat: true,
  description:
    'Hand the browser to the user (CAPTCHA, 2FA/one-time code, passkey, bot check, ambiguous page) and pause until they click Return Control. Explain exactly what they need to do.',
  parameters: S.obj({ reason: S.str('What the user should do, e.g. "Solve the CAPTCHA and sign in"') }, ['reason']),
  title: () => 'Needs you in the browser',
  async run(a, ctx) {
    const s = await session(ctx);
    await browser.setController(s.id, true);
    hub.notice({
      level: 'urgent',
      title: `Take over the browser (${profileName(s.profileId)})`,
      body: `${a.reason} — ${hostOf(s.page.url())}. Open Activity, then Return Control when done.`,
      taskId: ctx.task.id,
      profileId: s.profileId,
    });
    return { content: 'Waiting for the user.', summary: truncate(a.reason, 60), control: { type: 'wait_takeover', sessionId: s.id, reason: a.reason } };
  },
};

/** Google's refusal to sign in inside an automated browser. */
export const SIGN_IN_BLOCKED = /couldn.?t sign you in[\s\S]{0,300}(browser or app may not be secure|try using a different browser)/i;

const browserSignInByHand: ToolDef = {
  name: 'browser_sign_in_by_hand',
  group: 'browser',
  tier: 1,
  inChat: true,
  description:
    'When a site refuses to sign in inside Clara’s browser (Google: "Couldn’t sign you in. This browser or app may not be secure"), open the profile’s browser as an ordinary Chrome window Clara doesn’t control, so the user signs in there themselves. The sign-in then carries over to Clara’s browser once they close the window. Clara’s own tab for the profile closes meanwhile. Never try to get past such a block any other way.',
  parameters: S.obj(
    { url: S.str('Where the user should sign in (default https://accounts.google.com/)'), reason: S.str('One line for the user, e.g. "Google blocks sign-in in my browser"') },
    [],
  ),
  title: () => 'Opened Chrome for you to sign in',
  async run(a, ctx) {
    const url = String(a.url || 'https://accounts.google.com/');
    const profile = ctx.profile;
    try {
      await browser.openByHand(profile, url, (taskId) => taskId !== ctx.task.id && isRunningNow(taskId));
    } catch (e) {
      return fail(e instanceof Error ? e.message : String(e), 'Couldn’t open Chrome');
    }
    ctx.task.browserSessionId = null;
    const where = hostOf(url) || url;
    const ask = `${a.reason ? `${String(a.reason).replace(/[.\s]+$/, '')}. ` : ''}I opened a normal Chrome window for your ${profileName(profile)} profile at ${where}. Sign in there yourself, then close that window and tell me when you’re done.`;
    hub.notice({ level: 'urgent', title: `Sign in to ${where} (${profileName(profile)})`, body: 'A Chrome window is open for you. Close it when you’re signed in.', taskId: ctx.task.id, profileId: profile });
    if (ctx.task.foreground) {
      return ok(
        `A normal Chrome window is open on ${where} for the user. Your browser tab for this profile is closed until they close that window. Now tell the user, in your reply, exactly this and stop: "${ask}" When they say they are done, open the page again with browser_open.`,
        'Waiting for you to sign in',
      );
    }
    const { addMessage } = await import('../store/messages.js');
    const msg = addMessage({ role: 'assistant', text: ask, profileIds: ctx.task.profileIds, taskId: ctx.task.id, source: ctx.task.replyChannel === 'telegram' ? 'telegram' : 'task', chatId: ctx.task.chatId });
    return { content: 'Asked the user to sign in; waiting for them.', summary: 'Waiting for you to sign in', control: { type: 'wait_human', question: ask, messageId: msg.id } };
  },
};

const browserClose: ToolDef = {
  name: 'browser_close',
  group: 'browser',
  tier: 1,
  inChat: false,
  description: "Close this task's browser tab when finished.",
  parameters: S.obj({}),
  title: () => 'Closed the browser tab',
  async run(_a, ctx) {
    if (ctx.task.browserSessionId) {
      endChat(ctx.task.browserSessionId);
      await browser.close(ctx.task.browserSessionId);
    }
    return ok('Closed.');
  },
};

// ─── Support chat ───────────────────────────────────────────────────────────

const supportOpen: ToolDef = {
  name: 'support_chat_open',
  group: 'support',
  tier: 1,
  inChat: true,
  description: `Open a site's live support chat (Intercom, Zendesk, Crisp, LiveChat, Drift, HubSpot, tawk.to, Freshchat, Gorgias, Help Scout, or a custom widget) in the profile's logged-in Chrome. Returns the current transcript. Navigate to the help/contact page first if needed.`,
  parameters: S.obj({ url: S.str('Page that hosts the chat (help/contact page)'), provider: S.enum(Object.keys(PROVIDERS), 'Optional hint'), ...sessionArg }, ['url']),
  title: (a) => `Opened support chat on ${hostOf(String(a.url).includes('://') ? a.url : `https://${a.url}`)}`,
  async run(a, ctx) {
    const s = await session(ctx);
    if (!s.page.url().startsWith(String(a.url))) await browser.goto(s, a.url);
    const r = await openChat(s, a.provider ?? null, ctx.signal);
    return ok(`Opened ${r.provider} chat.\n\nCurrent transcript (latest last):\n${r.transcript.join('\n') || '(empty)'}`, r.provider);
  },
};

function supportGate(a: Args, ctx: ToolContext, attachment?: { documentId: string; name: string }): Gate {
  const sid = ctx.task.browserSessionId;
  const tab = sid ? browser.get(sid) : undefined;
  if (!tab || !chatState(tab.id)) throw new Error('No open support chat. Call support_chat_open first.');
  // The card must show the chat the message will really go to.
  const st = assertChatPage(tab);
  const flags = new Set(sensitiveFlags(String(a.message ?? '')));
  if (a.agrees_to_commitment) flags.add('commitment');
  if (a.shares_sensitive_data) flags.add('sensitive:declared');
  if (attachment) flags.add('attachment');
  const hard = [...flags].filter((f) => HARD_FLAGS.test(f));
  const payload: SupportChatPayload & { intent: string | null } = {
    site: st.site,
    url: st.url,
    chatHost: st.chatHost,
    message: attachment ? `[Attach file: ${attachment.name}]` : String(a.message ?? ''),
    flags: [...flags],
    attachment: attachment ?? null,
    transcriptTail: st.seen.slice(-8).map((t) => ({ author: st.mine.includes(t) ? ('me' as const) : ('agent' as const), text: t })),
    intent: a.intent ?? null,
  };
  return {
    kind: 'support_chat',
    title: attachment ? `Share “${attachment.name}” with ${st.site} support` : `Message ${st.site} support`,
    summary: truncate(payload.message, 160),
    reason:
      (hard.length ? `Contains ${hard.join(', ')} — always needs your OK.` : 'Speaks for you in a live support chat.') +
      (st.chatHost && st.chatHost !== st.site ? ` The chat box is served by ${st.chatHost}.` : ''),
    payload: payload as unknown as Record<string, unknown>,
    editable: attachment ? [] : ['message'],
    whitelistable: hard.length === 0,
    profileId: tab.profileId || ctx.profile,
  };
}

const supportSend: ToolDef = {
  name: 'support_chat_send',
  group: 'support',
  tier: 3,
  inChat: true,
  description:
    'Send a message to the support agent. Set agrees_to_commitment / shares_sensitive_data truthfully; messages that agree to offers/terms, share personal or account data, or mention money always need approval. Routine messages run without asking only if a Custom Rule allows them (intent helps rules match, e.g. "tracking_update").',
  parameters: S.obj(
    {
      message: S.str('Exactly what to send'),
      intent: S.str('e.g. tracking_update, refund_request, clarify, greeting, escalate'),
      agrees_to_commitment: S.bool('Does this accept an offer, terms, charge, cancellation or settlement?'),
      shares_sensitive_data: S.bool('Does this share personal, account, payment or identity data?'),
    },
    ['message'],
  ),
  title: (a) => `Reply to support: “${truncate(a.message ?? '', 40)}”`,
  gate: (a, ctx) => supportGate(a, ctx),
  applyEdits: (args, p) => ({ ...args, message: p.message ?? args.message }),
  async run(a, ctx) {
    const s = await existing(ctx);
    await sendChat(s, a.message);
    return ok('Sent. Use support_chat_wait for the reply.', 'Sent');
  },
};

const supportWait: ToolDef = {
  name: 'support_chat_wait',
  group: 'support',
  tier: 1,
  inChat: true,
  description:
    'Wait for the support agent to reply (handles hold queues; watches the widget DOM). Returns the new messages. If it times out, call again or task_sleep and retry.',
  parameters: S.obj({ timeout_minutes: S.num('Max minutes to wait in this call (default 10, max 30)') }),
  title: () => 'Waiting for support agent',
  async run(a, ctx) {
    const s = await existing(ctx);
    const st = chatState(s.id);
    const label = st ? (PROVIDERS[st.provider]?.label ?? st.provider) : 'support';
    const minutes = Math.min(30, Math.max(1, a.timeout_minutes ?? 10));
    let lastTick = 0;
    const r = await waitForReply(s, minutes * 60_000, ctx.signal, (elapsed, hint) => {
      if (elapsed - lastTick < 10_000) return;
      lastTick = elapsed;
      const m = Math.floor(elapsed / 60_000);
      const sec = Math.floor((elapsed % 60_000) / 1000);
      ctx.progress(`Waiting for ${label} support agent • ${m ? `${m}m ` : ''}${sec}s${hint ? ` • ${hint}` : ''}`);
    });
    if (!r.newLines.length)
      return ok(`No reply after ${minutes} min${r.hint ? ` (${r.hint})` : ''}. Still connected.`, `No reply yet${r.hint ? ` • ${r.hint}` : ''}`);
    return ok(`New messages:\n${r.newLines.join('\n')}`, `Agent replied (${r.newLines.length} line${r.newLines.length === 1 ? '' : 's'})`, r.newLines);
  },
};

const supportRead: ToolDef = {
  name: 'support_chat_read',
  group: 'support',
  tier: 1,
  inChat: false,
  description: 'Read the full current support chat transcript.',
  parameters: S.obj({}),
  title: () => 'Read the chat transcript',
  async run(_a, ctx) {
    const s = await existing(ctx);
    const t = await transcript(s);
    return ok(t.slice(-120).join('\n') || '(empty)', `${t.length} lines`);
  },
};

const supportAttach: ToolDef = {
  name: 'support_chat_attach',
  group: 'support',
  tier: 3,
  whitelistable: false,
  inChat: true,
  description: 'Attach a stored document (receipt, screenshot, contract) to the support chat. Always requires approval.',
  parameters: S.obj({ document_id: S.str('Document id') }, ['document_id']),
  title: () => 'Share a document with support',
  gate(a, ctx) {
    const d = docs.get(a.document_id);
    if (!d || !ctx.profiles.includes(d.profileId)) throw new Error('No such document in scope.');
    return supportGate(a, ctx, { documentId: d.id, name: d.name });
  },
  async run(a, ctx) {
    const s = await existing(ctx);
    const d = docs.get(a.document_id)!;
    await attachToChat(s, d.path);
    return ok(`Attached ${d.name}.`, d.name);
  },
};

const supportEnd: ToolDef = {
  name: 'support_chat_end',
  group: 'support',
  tier: 1,
  inChat: true,
  description: 'Finish the support chat: saves the transcript to memory (case numbers, promises made) for later reference.',
  parameters: S.obj({ outcome: S.str('One-paragraph outcome: what was resolved, reference/case numbers, next steps') }, ['outcome']),
  title: () => 'Saved support chat transcript',
  async run(a, ctx) {
    const s = await existing(ctx);
    const st = chatState(s.id);
    const t = st ? await transcript(s).catch(() => st.seen) : [];
    createNote({
      profileId: s.profileId || ctx.profile,
      kind: 'document',
      title: `Support chat — ${st?.site ?? hostOf(s.page.url())} — ${new Date().toLocaleDateString()}`,
      body: `${a.outcome}\n\n---\nTranscript:\n${t.slice(-150).join('\n')}`,
      tags: ['support-chat', st?.site ?? ''],
    });
    endChat(s.id);
    return ok('Transcript saved.', st?.site ?? '');
  },
};

// ─── Canvas browser fallback ────────────────────────────────────────────────

const canvasBrowser: ToolDef = {
  name: 'canvas_browser_check',
  group: 'canvas',
  tier: 1,
  inChat: true,
  description: 'Fallback when the Canvas API token is missing/failing: open the Canvas dashboard in the logged-in Chrome profile and read the To Do list and recent activity.',
  parameters: S.obj({ account: S.str('Canvas account id') }),
  available: (p) => connectors.canvasFor(p).length > 0,
  title: () => 'Checked Canvas in the browser',
  async run(a, ctx) {
    const list = connectors.canvasFor(ctx.profiles);
    const acct = a.account ? findAccountByName(list, a.account) : list[0];
    if (!acct) return fail(a.account ? `No Canvas account "${a.account}" in scope. Available: ${list.map((c) => c.cfg.id).join(', ') || 'none'}` : 'No Canvas account in scope.');
    const s = await session(ctx);
    await browser.goto(s, `${acct.base}/`);
    if (/login|sso|saml|signin/i.test(s.page.url())) {
      return ok(`Canvas redirected to a login page (${hostOf(s.page.url())}). Sign-in is needed — use browser_fill_credential if a secret exists, or browser_request_takeover.`, 'Login required');
    }
    const text = await s.page.evaluate(() => {
      const pick = (sel: string) => (document.querySelector(sel) as HTMLElement | null)?.innerText ?? '';
      return [pick('#right-side'), pick('.Sidebar__TodoListContainer'), pick('#dashboard'), pick('main')].filter(Boolean).join('\n\n');
    });
    return ok(truncate(text, 12_000), 'Read dashboard');
  },
};

/**
 * Whether a cell kept a value, allowing for how grids show it: "1,200.00", "$1,200" or "1,200.00 USD" for 1200,
 * "101 Cash" for an account picked as "Cash". A number must match as a number ("12000" is not 1200). Less than what
 * was typed ("Accounts R" for "Accounts Receivable": a box that cuts text short) counts as kept only when the value
 * was picked from a list, whose entries often say more than the cell shows ("Cash (101)" shown as "Cash").
 */
const keptValue = (shown: string, want: string, picked = false) => {
  const a = shown.replace(/\s+/g, ' ').trim().toLowerCase();
  const b = want.replace(/\s+/g, ' ').trim().toLowerCase();
  if (a === b || sameText(shown, want)) return true;
  const NUM = /^\(?[-+]?[$€£]?\s*[\d,]*\.?\d+\s*\)?%?$/;
  const num = (x: string) => (NUM.test(x) ? Number(x.replace(/[^\d.]/g, '')) * (/^\(|-/.test(x) ? -1 : 1) : NaN);
  if (!Number.isNaN(num(b))) {
    if (!Number.isNaN(num(a))) return num(a) === num(b);
    // A number with a word or two around it ("1,200.00 USD", "Qty 3"): one of its numbers must be it.
    return a.split(/\s+/).length <= 3 && a.split(/\s+/).some((w) => num(w) === num(b));
  }
  return b.length >= 2 && a.length >= 2 && (a.includes(b) || (picked && b.includes(a)));
};

const browserFillCell: ToolDef = {
  name: 'browser_fill_cell',
  group: 'browser',
  tier: 1,
  inChat: 'foreground',
  description:
    'Fill one cell of a table or grid (a journal or ledger, an order, grade or timesheet grid, a spreadsheet-like form) by row and column instead of a [ref]. It finds the cell (opening its editor if it shows only text until clicked), types the text, picks the matching entry when the box suggests as you type ("choose" names another), confirms the edit (Tab, unless commit says otherwise) and says what the cell kept afterwards, or that the site refused it. row: a number (1 = the first row under the headers) or words in the row, such as its first cell. column: the header or a number. Check the grid with browser_read_table.',
  parameters: S.obj(
    {
      row: S.str('Row: a number (1 = first row under the headers) or words in the row'),
      column: S.str('Column header (e.g. "Debit"), or its number'),
      text: S.str('What to enter'),
      choose: S.str('The suggestion to pick, when it differs from text'),
      commit: S.enum(['tab', 'enter', 'none'], 'How to confirm the edit: tab (default), enter where the grid needs it (asks first when Enter could send a form), or none'),
      table: S.str('Which table, when the page has several: its number, or words from its title or headers'),
    },
    ['row', 'column', 'text'],
  ),
  title: (a) => `Filled ${truncate(String(a.column ?? ''), 20)} in row ${truncate(String(a.row ?? ''), 20)}`,
  // As typing into the cell's box would be: sensitive text, or Enter that would send a form, waits for approval.
  async gate(a, ctx) {
    const s = await existing(ctx);
    const cell = await browser.findCell(s, String(a.row), String(a.column), a.table ? String(a.table) : undefined).catch(() => null);
    // What was approved is this cell: run() goes ahead only if the same cell is found again.
    const approvedCell = cell ? { box: cell.boxRef, row: cell.rowName, column: cell.colName, at: `${cell.frame}:${cell.table}:${cell.row}:${cell.column}` } : null;
    if (!cell?.boxRef) {
      // Its box opens only when clicked: sensitive text still asks first (Enter is checked once the box is open).
      const flags = sensitiveFlags(`${String(a.text ?? '')} ${String(a.choose ?? '')}`).filter((f) => HARD_FLAGS.test(f));
      if (!flags.length) return null;
      return {
        kind: 'browser_action',
        title: `Enter sensitive data on ${hostOf(s.page.url())}`,
        summary: truncate(String(a.text), 140),
        reason: `Contains ${flags.join(', ')}.`,
        payload: { url: s.page.url(), action: 'type', target: `cell ${a.row} · ${a.column}`, reason: flags.join(', '), text: a.text },
        editable: ['text'],
        whitelistable: false,
        profileId: s.profileId || ctx.profile,
        args: { ...a, expect: { text: '', host: hostOf(s.page.url()), session: s.id }, approvedCell },
      };
    }
    const box = cell.boxRef;
    let g = await browserType.gate!({ ref: box, text: a.text, submit: a.commit === 'enter' }, ctx);
    if (!g && a.choose) {
      // An entry picked from the box's list is typed into it first.
      const x = await browserType.gate!({ ref: box, text: a.choose }, ctx);
      if (x) g = { ...x, editable: [] };
    }
    if (!g) return null;
    return { ...g, args: { ...a, expect: (g.args as Args | undefined)?.expect, approvedCell } };
  },
  async run(a, ctx) {
    const s = await existing(ctx);
    const text = String(a.text ?? '');
    let cell;
    try {
      cell = await browser.findCell(s, String(a.row), String(a.column), a.table ? String(a.table) : undefined);
    } catch (e) {
      return fail(e instanceof Error ? e.message : String(e));
    }
    const where = cellName(cell);
    const ac = a.approvedCell as { box: string | null; row: string; column: string; at: string } | undefined;
    if (ac && (ac.box !== cell.boxRef || ac.row !== cell.rowName || ac.column !== cell.colName || (!ac.box && ac.at !== `${cell.frame}:${cell.table}:${cell.row}:${cell.column}`)))
      return fail(`The grid changed after you approved this (the cell found now is ${where}), so nothing was typed. Look at the grid again.`);
    const changed = await stillApproved(s, cell.boxRef ? { ...a, ref: cell.boxRef } : a);
    if (changed) return fail(changed);
    // A cell with a button, link or switch in it ("Delete", "Edit", a checkbox) and no box: clicking it to open an
    // editor would press that.
    if (!cell.boxRef && cell.action)
      return fail(
        `${where} has no box to type in, only “${truncate(cell.action, 60)}” (a button, link or switch), so it wasn't clicked. If that is what you mean, use browser_click on it (it is checked like any click).`,
      );
    const ref = cell.boxRef ?? (await browser.openCellEditor(s, cell));
    if (!ref)
      return fail(
        `${where} shows “${truncate(cell.shows, 60)}” and has no box to type in; clicking it didn't open one. If it is filled another way (a list or button in the row), take a snapshot and use that.`,
      );
    const d = await browser.describe(s, ref).catch(() => null);
    if (d?.isPassword) return fail('Refusing to type into a password field. Use browser_fill_credential.');
    // Enter in a box inside a form can send the form: that is checked like browser_type's submit, so it isn't done here
    // unless approved.
    // Only a box the approval was given for was checked when this was asked for: any other (one that opens when the
    // cell is clicked, or one that wasn't there then) is checked now.
    if (a.commit === 'enter' && !(ac?.box && ac.box === cell.boxRef) && d && !d.isSearch && !d.getForm)
      return fail(`Enter in ${where} could send the form it is in, so it wasn't pressed. Use commit "tab", or browser_press Enter (which asks first).`);

    let typed: Typed | null = null;
    let picked: string | null = null;
    try {
      if (a.choose) {
        const r = await browser.chooseOption(s, ref, String(a.choose), pickCheck(ctx));
        if (r.refused) return fail(r.refused);
        if (r.chosen) picked = r.chosen;
        else if (r.textbox) typed = await browser.enterText(s, ref, text, { commit: false });
        else return fail(`${where}: ${pickFailed(ref, String(a.choose), r)}`);
      } else {
        typed = await browser.enterText(s, ref, text, { commit: false });
        // A box that suggests as you type often keeps only an entry picked from its list.
        const exact = typed.suggestions?.find((x) => x.replace(/\s+/g, ' ').trim().toLowerCase() === text.replace(/\s+/g, ' ').trim().toLowerCase());
        if (exact) {
          const r = await browser.chooseOption(s, ref, exact, pickCheck(ctx));
          if (r.chosen) picked = r.chosen;
        }
      }
    } catch (e) {
      const why = await explainFailure(s, ref, e);
      return fail(why.startsWith("Can't type") ? why : `Couldn't fill ${where}: ${why}.`);
    }
    // Confirm the edit where the box still has focus (picking from a list often confirms it already).
    const key = a.commit === 'enter' ? 'Enter' : a.commit === 'none' ? null : 'Tab';
    const focused = await browser
      .locator(s, ref)
      .evaluate((el) => {
        let f: Element | null = document.activeElement;
        while (f?.shadowRoot?.activeElement) f = f.shadowRoot.activeElement;
        return !!f && (el === f || el.contains(f));
      })
      .catch(() => false);
    if (key && focused) await s.page.keyboard.press(key);
    await settle(s, 1500);

    const now = await browser.readCell(s, cell);
    const did = picked ? `picked “${truncate(picked, 60)}”` : `typed “${truncate(text, 60)}”`;
    const how = key && focused ? `, then ${key}` : '';
    if (!now) return ok(`${where}: ${did}${how}. The table changed as it took the value, so it couldn't be read back: check it with browser_read_table.`, truncate(text, 40));
    const want = picked ?? text;
    const kept = keptValue(now.shows, want, !!picked);
    const flag = now.invalid ? ` The page flags it: “${now.invalid.replace(/[.!]+$/, '')}”.` : '';
    if (kept) return ok(`${where}: ${did}${how}. The cell shows “${truncate(now.shows, 80)}”.${flag}`, truncate(want, 40));
    return ok(
      `${where}: ${did}${how}, but the cell shows “${truncate(now.shows, 80) || 'nothing'}”, not “${truncate(want, 60)}”: the site changed or refused it${typed?.suggestions?.length ? ` (it suggested: ${typed.suggestions.slice(0, 6).map((x) => `“${truncate(x, 40)}”`).join(' | ')}; pick one with choose)` : ''}.${flag} Look at the page before going on.`,
      'The cell didn’t keep it',
    );
  },
};

const browserReadTable: ToolDef = {
  name: 'browser_read_table',
  group: 'browser',
  tier: 1,
  inChat: false,
  description:
    'Read the tables and grids on the page as numbered rows under their column headers, with what each cell shows, the values in its boxes included (the page text leaves those out). Use it to see a grid before filling it and to check it after. table: its number, or words from its title or headers, to read only that one.',
  parameters: S.obj({ table: S.str('Which table (its number, or words from its title or headers); all of them when left out') }),
  title: () => 'Read a table',
  async run(a, ctx) {
    const s = await existing(ctx);
    const text = await browser.readTables(s, a.table ? String(a.table) : undefined);
    if (!text) return fail(a.table ? `No table matches “${a.table}”. Leave out table to read them all.` : 'There are no tables or grids on this page.');
    return ok(truncate(text, 12_000), 'Read a table');
  },
};

register(
  browserOpen,
  browserSnapshot,
  browserClick,
  browserType,
  browserSelect,
  browserFillForm,
  browserFillCell,
  browserReadTable,
  browserPress,
  browserScroll,
  browserBack,
  browserWait,
  browserScreenshot,
  browserExtract,
  browserFillCredential,
  browserUpload,
  browserTakeover,
  browserSignInByHand,
  browserClose,
  supportOpen,
  supportSend,
  supportWait,
  supportRead,
  supportAttach,
  supportEnd,
  canvasBrowser,
);
