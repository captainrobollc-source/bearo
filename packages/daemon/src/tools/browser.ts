import fs from 'node:fs';
import type { BrowserActionPayload, SupportChatPayload } from '@dot/shared';
import { profileName } from '../core/config.js';
import { hub } from '../core/hub.js';
import { resolveProfileSecret, resolveProfileUsername, secretConfig, secretNames } from '../core/vault.js';
import { hostMatches, hostOf, sleep, truncate, uid } from '../core/util.js';
import { HARD_FLAGS, sensitiveFlags } from '../agent/permissions.js';
import { register, S, ok, fail, type Args, type Gate, type ToolContext, type ToolDef, type ToolResult } from '../agent/tools.js';
import { browser, type Session } from '../browser/manager.js';
import { assertChatPage, attachToChat, chatState, endChat, openChat, PROVIDERS, sendChat, transcript, waitForReply } from '../browser/support-chat.js';
import { connectors } from '../connectors/registry.js';
import { MAIN_CHAT } from '../store/chats.js';
import { createNote } from '../store/memory.js';
import { docs } from '../store/misc.js';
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
  const onItsSites = !!host && !!cfg.domains?.length && hostMatches(host, cfg.domains);
  return { s, profile, cfg, host, key, allowed: onItsSites || !!credentialGrants.get(ctx.task.id)?.has(key) };
}

async function settle(s: Session) {
  await s.page.waitForLoadState('domcontentloaded', { timeout: 8000 }).catch(() => undefined);
  await sleep(400);
}

async function pageSummary(s: Session, withText = true): Promise<string> {
  const snap = await browser.snapshot(s);
  return `URL: ${snap.url}\nTitle: ${snap.title}\n${snap.scroll}\n\nInteractive elements (use the [ref] number):\n${snap.elements.join('\n') || '(none)'}${
    withText ? `\n\nVisible text:\n${snap.text}` : ''
  }`;
}

// ─── risk classification for clicks / submits ──────────────────────────────

const MONEY = /\b(pay|payment|purchase|buy|place (your |my )?order|checkout|check out|complete (order|purchase)|subscribe|upgrade|donate|transfer|send money|confirm (payment|purchase|order)|add (a )?(payment|card)|start (free )?trial|book now|reserve now|paypal|venmo|cash ?app|klarna|affirm|afterpay|zelle|apple pay|google pay|shop ?pay)\b/i;
const DESTRUCTIVE = /\b(delete|remove|erase|trash|empty( the)? (trash|bin|folder|spam|cart)|permanently|wipe|purge|factory reset|cancel (my |this )?(account|subscription|order|membership|plan)|close (my )?account|deactivate|unsubscribe|discard)\b/i;
const TERMS = /\b(i agree|agree( and continue)?|accept( all| terms| and continue)?|consent|i understand)\b/i;
/** A cookie banner's privacy answers: the whole label, so "Decline offer" or "Reject and send" isn't one. */
const PRIVACY_CHOICE =
  /^((reject|decline|refuse|deny)( all)?( (cookies|optional cookies|non-essential( cookies)?|tracking))?|(use )?(strictly )?(necessary|essential)( cookies)? only|only (allow |use )?(necessary|essential)( cookies)?|manage (preferences|cookies|cookie settings)|cookie (settings|preferences))$/i;
/** "OK" / "Yes" that answers a dialog: what the dialog says decides. */
const DIALOG_ANSWER = /^(ok(ay)?|yes|yes,? (do it|i'?m sure|continue)|continue|proceed|i'?m sure|do it)$/i;
/** Buttons that only move around, sign in, dismiss something or show more. */
const SAFE_NAV =
  /^((sign|log) ?in( with [\w .'-]{1,30})?|continue( with (google|apple|microsoft|facebook|github|linkedin|x|twitter|email|phone|sso|your (school|work|organization) account)| as [\w .@'-]{1,40})?|next|verify|search|go|ok(ay)?|back|close|dismiss|got it|show more|load more|see more|view( all| more)?|details|expand|collapse|menu|skip( for now)?|not now|no,? thanks|maybe later|remind me later|use another account|(show|see|view) results)$/i;
const SUBMITTY = /\b(submit|send|post|publish|confirm|apply|sign ?up|register|save( changes)?|update|request|file (a )?claim|start (a )?return|report)\b/i;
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

async function clickGate(a: Args, ctx: ToolContext): Promise<Gate | null> {
  const s = await existing(ctx);
  const d = await browser.describe(s, a.ref);
  const text = d.text || a.intent || '';
  const label = text.trim();
  const intent = String(a.intent ?? '').toLowerCase();
  let hard = false;
  let reason = '';
  let dialog = '';
  if (MONEY.test(text) || intent === 'purchase' || intent === 'pay') {
    hard = true;
    reason = 'Looks like it spends money or starts a paid commitment.';
  } else if (DESTRUCTIVE.test(text) || intent === 'delete') {
    hard = true;
    reason = 'Looks destructive (delete / cancel / remove).';
  } else if ((TERMS.test(text) && !PRIVACY_CHOICE.test(label)) || intent === 'agree') {
    hard = true;
    reason = 'Agrees to terms or consents on your behalf.';
  } else if (DIALOG_ANSWER.test(label) && (dialog = await browser.dialogText(s, a.ref)) && (MONEY.test(dialog) || DESTRUCTIVE.test(dialog) || TERMS.test(dialog))) {
    // "OK" on "Permanently delete 120 messages?" is the delete.
    hard = true;
    reason = `Confirms: “${truncate(dialog, 120)}”`;
  } else if (SAFE_NAV.test(label) || PRIVACY_CHOICE.test(label)) {
    return null;
  } else if (SIGN_IN_ANSWER.test(label) && onSignInPage(s.page.url()) && STAY_SIGNED_IN.test(await browser.visibleText(s))) {
    // Answering "Stay signed in?" on a sign-in page is part of logging in, not sending anything.
    return null;
  } else if ((d.getForm && !SENDS.test(text)) || (d.inFilters && FILTER_APPLY.test(label))) {
    // A search/filter form or a filter panel only changes what the page shows.
    return null;
  } else if (d.isSubmit || SUBMITTY.test(text) || intent === 'submit' || intent === 'send') {
    reason = 'Submits a form or sends something on your behalf.';
  } else return null;
  const payload: BrowserActionPayload = {
    url: s.page.url(),
    action: 'click',
    target: `${d.tag}${d.type ? `[${d.type}]` : ''} “${truncate(text, 80)}”`,
    reason: a.why ?? reason,
    screenshot: await browser.screenshot(s, 45).catch(() => null),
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
  description: 'Re-read the current page: interactive elements with [ref] numbers plus visible text. Call after any navigation or change.',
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
    await browser.locator(s, a.ref).click({ timeout: 10_000 });
    await settle(s);
    return ok(await pageSummary(s), truncate(await s.page.title().catch(() => ''), 60));
  },
};

const browserType: ToolDef = {
  name: 'browser_type',
  group: 'browser',
  tier: 1,
  inChat: 'foreground',
  description:
    'Type into a field by [ref] (replaces its content). Never type passwords, card numbers or one-time codes — use browser_fill_credential or browser_request_takeover. submit=true presses Enter: running a search needs no approval; submitting any other form is held for approval.',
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
        screenshot: await browser.screenshot(s, 45).catch(() => null),
      },
      editable: ['text'],
      whitelistable: flags.length === 0,
      profileId: s.profileId || ctx.profile,
    };
  },
  async run(a, ctx) {
    const s = await existing(ctx);
    const loc = browser.locator(s, a.ref);
    const editable = await loc.evaluate((el) => (el as HTMLElement).isContentEditable).catch(() => false);
    if (editable) {
      await loc.click();
      await s.page.keyboard.press('Control+A').catch(() => undefined);
      await s.page.keyboard.insertText(a.text);
    } else await loc.fill(a.text, { timeout: 10_000 });
    if (a.submit) {
      await loc.press('Enter');
      await settle(s);
      return ok(await pageSummary(s), 'Typed and submitted');
    }
    return ok('Typed.', truncate(a.text, 40));
  },
};

const browserSelect: ToolDef = {
  name: 'browser_select',
  group: 'browser',
  tier: 1,
  inChat: false,
  description: 'Choose an option in a <select> by visible label or value; or set a checkbox/radio by clicking it with browser_click.',
  parameters: S.obj({ ref: S.str('Select ref'), option: S.str('Option label or value') }, ['ref', 'option']),
  title: (a) => `Selected “${truncate(a.option ?? '', 30)}”`,
  async run(a, ctx) {
    const s = await existing(ctx);
    const loc = browser.locator(s, a.ref);
    await loc.selectOption({ label: a.option }).catch(() => loc.selectOption(a.option));
    return ok('Selected.');
  },
};

const browserPress: ToolDef = {
  name: 'browser_press',
  group: 'browser',
  tier: 1,
  inChat: false,
  description:
    'Press a key on the focused element (e.g. "Escape", "Tab", "ArrowDown", "Enter", "Control+Enter"). Enter or Space that could submit, send or press a button is treated like a click on it.',
  parameters: S.obj({ key: S.str('Key name') }, ['key']),
  title: (a) => `Pressed ${a.key}`,
  async gate(a, ctx) {
    // Enter (with any modifier: Ctrl+Enter sends mail in Gmail and Outlook) and Space can send, submit or press
    // whatever has focus. Every other key just moves around or types.
    const parts = String(a.key ?? '').split('+');
    const main = parts.pop() ?? '';
    const modified = parts.length > 0;
    const enter = /^(enter|numpadenter|return)$/i.test(main);
    const space = main === ' ' || /^(space|spacebar)$/i.test(main);
    if (!enter && !space) return null;
    const s = await existing(ctx);
    const f = await browser.focusInfo(s);
    if (f.kind === 'none' || f.kind === 'toggle') return null;
    if (space && f.kind === 'text') return null;
    // Enter in a search box or a form that only loads a page looks something up.
    if (enter && !modified && f.kind === 'text' && (f.getForm || (await browser.focusedIsSearch(s)))) return null;
    const what = f.kind === 'button' ? `press “${f.label || 'the focused button'}”` : f.kind === 'frame' ? 'press a key in an embedded frame' : 'send or submit';
    return {
      kind: 'browser_action',
      title: `${f.kind === 'button' ? `Press “${truncate(f.label || 'button', 40)}”` : 'Send or submit'} on ${hostOf(s.page.url())}`,
      summary: `Press ${a.key}${f.label ? ` on “${truncate(f.label, 60)}”` : ''}`,
      reason: `Pressing ${a.key} here could ${what} on your behalf.`,
      payload: {
        url: s.page.url(),
        action: `press ${a.key}`,
        target: f.label || (f.kind === 'frame' ? 'embedded frame' : 'focused field'),
        reason: 'submit',
        screenshot: await browser.screenshot(s, 45).catch(() => null),
      },
      editable: [],
      whitelistable: true,
      profileId: s.profileId || ctx.profile,
    };
  },
  async run(a, ctx) {
    const s = await existing(ctx);
    await s.page.keyboard.press(a.key);
    await settle(s);
    return ok('Pressed.');
  },
};

const browserScroll: ToolDef = {
  name: 'browser_scroll',
  group: 'browser',
  tier: 1,
  inChat: false,
  description: 'Scroll the page (or to a [ref]).',
  parameters: S.obj({ direction: S.enum(['up', 'down', 'top', 'bottom'], 'Direction'), ref: S.str('Scroll this element into view instead') }),
  title: () => 'Scrolled',
  async run(a, ctx) {
    const s = await existing(ctx);
    if (a.ref) await browser.locator(s, a.ref).scrollIntoViewIfNeeded();
    else
      await s.page.evaluate((d) => {
        if (d === 'top') scrollTo(0, 0);
        else if (d === 'bottom') scrollTo(0, document.documentElement.scrollHeight);
        else scrollBy(0, (d === 'up' ? -1 : 1) * innerHeight * 0.85);
      }, a.direction ?? 'down');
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
    const data = await browser.screenshot(s, 65);
    return { content: [{ type: 'text', text: `Screenshot of ${s.page.url()}` }, { type: 'image', mime: 'image/jpeg', data }], summary: hostOf(s.page.url()) };
  },
};

const browserExtract: ToolDef = {
  name: 'browser_extract',
  group: 'browser',
  tier: 1,
  inChat: false,
  description: 'Get the full visible text of the page (or of a CSS selector), e.g. to read an order page or article.',
  parameters: S.obj({ selector: S.str('Optional CSS selector') }),
  title: () => 'Read page text',
  async run(a, ctx) {
    const s = await existing(ctx);
    const text = await s.page.evaluate((sel) => ((sel ? document.querySelector(sel) : document.body) as HTMLElement | null)?.innerText ?? '', a.selector ?? null);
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
      reason: 'Enters a stored credential on a site it is not bound to.',
      payload: { url: t.s.page.url(), action: 'fill_credential', target: a.secret, reason: `Host ${where}`, screenshot: await browser.screenshot(t.s, 45).catch(() => null) },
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
    await browser.locator(t.s, a.ref).fill(value, { timeout: 10_000 });
    return ok(`Filled ${a.secret} (value hidden).`, 'Filled (hidden)');
  },
};

const browserUpload: ToolDef = {
  name: 'browser_upload',
  group: 'browser',
  tier: 3,
  inChat: true,
  description: 'Upload a stored document (by document id) into a file input / upload button. Requires approval unless a rule allows that site.',
  parameters: S.obj({ ref: S.str('File input or upload button ref'), document_id: S.str('Document id') }, ['ref', 'document_id']),
  title: () => 'Upload a document',
  async gate(a, ctx) {
    const d = docs.get(a.document_id);
    if (!d || !ctx.profiles.includes(d.profileId)) throw new Error('No such document in scope.');
    const s = await existing(ctx);
    return {
      kind: 'file',
      title: `Upload “${d.name}” to ${hostOf(s.page.url())}`,
      summary: d.summary ? truncate(d.summary, 160) : d.name,
      reason: 'Shares one of your documents with a website.',
      payload: { url: s.page.url(), action: 'upload', target: d.name, documentId: d.id, reason: d.docType ?? 'document', screenshot: await browser.screenshot(s, 45).catch(() => null) },
      editable: [],
      whitelistable: true,
      profileId: d.profileId,
    };
  },
  async run(a, ctx) {
    const s = await existing(ctx);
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
    reason: hard.length ? `Contains ${hard.join(', ')} — always needs your OK.` : 'Speaks for you in a live support chat.',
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
    const acct = connectors.canvasFor(ctx.profiles).find((c) => !a.account || c.cfg.id === a.account);
    if (!acct) return fail('No Canvas account in scope.');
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

register(
  browserOpen,
  browserSnapshot,
  browserClick,
  browserType,
  browserSelect,
  browserPress,
  browserScroll,
  browserBack,
  browserWait,
  browserScreenshot,
  browserExtract,
  browserFillCredential,
  browserUpload,
  browserTakeover,
  browserClose,
  supportOpen,
  supportSend,
  supportWait,
  supportRead,
  supportAttach,
  supportEnd,
  canvasBrowser,
);
