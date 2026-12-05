import type { Frame, Locator } from 'playwright-core';
import { AbortError, sleep } from '../core/util.js';
import { browser, type Session } from './manager.js';

/**
 * Live support-chat skill. Works with the vendor JS APIs where available
 * (Intercom, Zendesk, Crisp, LiveChat, Drift, HubSpot, Tawk, Freshchat, Gorgias,
 * Help Scout) and falls back to DOM heuristics for custom portals.
 */

interface ChatState {
  provider: string;
  frame: Frame | null;
  container: string | null;
  seen: string[];
  mine: string[];
  site: string;
  url: string;
  /** Where the chat itself is served from: the widget frame's host, or the page's own host for an inline chat. */
  chatHost: string;
}

const states = new Map<string, ChatState>();
const waiters = new Map<string, Set<() => void>>();

browser.onChatPing((page) => {
  for (const [sid, set] of waiters) {
    const s = browser.get(sid);
    if (s && s.page === page) set.forEach((fn) => fn());
  }
});

export const PROVIDERS: Record<string, { label: string; frame: RegExp; container?: string }> = {
  intercom: { label: 'Intercom', frame: /intercom-messenger|intercom-frame|intercom/i },
  zendesk: { label: 'Zendesk', frame: /webWidget|messaging window|zendesk|zdassets|web-widget/i },
  crisp: { label: 'Crisp', frame: /crisp/i, container: '.crisp-client' },
  livechat: { label: 'LiveChat', frame: /livechat|chat-widget|lc_/i },
  drift: { label: 'Drift', frame: /drift/i },
  hubspot: { label: 'HubSpot', frame: /hubspot|hs-chat|conversations-visitor/i },
  tawk: { label: 'tawk.to', frame: /tawk/i },
  freshchat: { label: 'Freshchat', frame: /freshchat|fc_frame|fc_widget/i },
  gorgias: { label: 'Gorgias', frame: /gorgias/i },
  helpscout: { label: 'Help Scout', frame: /beacon|helpscout/i },
  generic: { label: 'support', frame: /chat|messag|support|widget|conversation|assist/i },
};

/** In-page: detect a known widget and open it through its public JS API. */
const DETECT_AND_OPEN = (hint: string | null) => {
  const w = window as unknown as Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
  const tries: Array<[string, () => boolean, () => void]> = [
    ['intercom', () => typeof w.Intercom === 'function', () => w.Intercom('show')],
    [
      'zendesk',
      () => typeof w.zE === 'function',
      () => {
        try {
          w.zE('messenger', 'open');
        } catch {
          w.zE('webWidget', 'open');
        }
      },
    ],
    ['crisp', () => Array.isArray(w.$crisp) || (w.$crisp && typeof w.$crisp.push === 'function'), () => w.$crisp.push(['do', 'chat:open'])],
    ['livechat', () => !!w.LiveChatWidget, () => w.LiveChatWidget.call('maximize')],
    ['drift', () => !!(w.drift && w.drift.api), () => w.drift.api.openChat()],
    ['hubspot', () => !!(w.HubSpotConversations && w.HubSpotConversations.widget), () => w.HubSpotConversations.widget.open()],
    ['tawk', () => !!(w.Tawk_API && w.Tawk_API.maximize), () => w.Tawk_API.maximize()],
    ['freshchat', () => !!(w.fcWidget && w.fcWidget.open), () => w.fcWidget.open()],
    ['gorgias', () => !!(w.GorgiasChat && w.GorgiasChat.open), () => w.GorgiasChat.open()],
    ['helpscout', () => typeof w.Beacon === 'function', () => w.Beacon('open')],
  ];
  const ordered = hint ? [...tries.filter((t) => t[0] === hint), ...tries.filter((t) => t[0] !== hint)] : tries;
  for (const [id, detect, open] of ordered) {
    try {
      if (detect()) {
        open();
        return id;
      }
    } catch {
      /* try next */
    }
  }
  return null;
};

const NOISE = /^(just now|now|sent|delivered|seen|read|typing…?|is typing|\d+\s?(s|sec|secs|m|min|mins|h|hr|hrs)( ago)?|\d{1,2}:\d{2}\s?(am|pm)?|today|yesterday|powered by .*|we run on .*|write a message…?|type (a|your) message…?|send)$/i;

function lines(text: string): string[] {
  return text
    .split('\n')
    .map((l) => l.replace(/\s+/g, ' ').trim())
    .filter((l) => l.length > 0 && !NOISE.test(l));
}

async function rootText(s: Session, st: ChatState): Promise<string> {
  if (st.frame && !st.frame.isDetached()) return st.frame.evaluate(() => document.body?.innerText ?? '');
  if (st.container) return s.page.evaluate((sel) => (document.querySelector(sel) as HTMLElement | null)?.innerText ?? '', st.container);
  return '';
}

/** Frames that are plainly not a chat even when their name says "widget": sign-up, newsletter, payment, ads, video. */
const NOT_CHAT = /newsletter|subscribe|sign[\s_-]?up|signup|login|log[\s_-]?in|captcha|recaptcha|payment|checkout|stripe|paypal|braintree|adsystem|doubleclick|googlesyndication|youtube|vimeo|video-player/i;

/**
 * The chat's frame. A named provider's frame wins; with no provider, a frame only counts if it looks like a chat
 * (a message list as well as a text box) and isn't plainly a sign-up, payment or ad frame. The best-looking one wins.
 */
async function findChatFrame(s: Session, provider: string): Promise<Frame | null> {
  const named = provider !== 'generic' ? PROVIDERS[provider]?.frame : undefined;
  let best: { f: Frame; score: number } | null = null;
  for (const f of s.page.frames()) {
    if (f === s.page.mainFrame() || f.isDetached()) continue;
    let title = '';
    let visible = true;
    try {
      const el = await f.frameElement();
      title = `${(await el.getAttribute('title')) ?? ''} ${(await el.getAttribute('name')) ?? ''} ${(await el.getAttribute('id')) ?? ''}`;
      visible = await el.isVisible();
    } catch {
      /* ignore */
    }
    const label = `${f.url()} ${f.name()} ${title}`;
    const isNamed = !!named && named.test(label);
    if (!isNamed && !PROVIDERS.generic!.frame.test(label)) continue;
    if (!isNamed && NOT_CHAT.test(label)) continue;
    try {
      const shape = await f.evaluate(() => {
        const box = document.querySelector('textarea, [contenteditable="true"], input[type="text"], input:not([type])');
        const log = document.querySelector('[role="log"], [aria-live], [class*="message" i], [class*="conversation" i], [class*="transcript" i], [data-testid*="message" i]');
        const pw = document.querySelector('input[type="password"], input[type="email"][autocomplete*="email"], input[autocomplete="cc-number"]');
        return { box: !!box, log: !!log, pw: !!pw };
      });
      if (!shape.box) continue;
      if (!isNamed && (!shape.log || shape.pw)) continue;
      const score = (isNamed ? 4 : 0) + (shape.log ? 2 : 0) + (visible ? 1 : 0);
      if (!best || score > best.score) best = { f, score };
    } catch {
      /* ignore */
    }
  }
  return best?.f ?? null;
}

function hostOf(url: string): string {
  try {
    return new URL(url).hostname;
  } catch {
    return '';
  }
}

async function installObserver(s: Session, st: ChatState) {
  const install = (sel: string | null) => {
    const w = window as unknown as { __dotObs?: MutationObserver; __dotChatPing?: () => void };
    if (w.__dotObs) return;
    const target = sel ? document.querySelector(sel) : document.body;
    if (!target) return;
    let t: number | undefined;
    const obs = new MutationObserver(() => {
      clearTimeout(t);
      t = window.setTimeout(() => {
        try {
          w.__dotChatPing?.();
        } catch {
          /* ignore */
        }
      }, 250);
    });
    obs.observe(target, { subtree: true, childList: true, characterData: true });
    w.__dotObs = obs;
  };
  try {
    if (st.frame) await st.frame.evaluate(install, null);
    else if (st.container) await s.page.evaluate(install, st.container);
  } catch {
    /* polling fallback still works */
  }
}

export async function openChat(s: Session, hint: string | null, signal: AbortSignal) {
  const provider = (await s.page.evaluate(DETECT_AND_OPEN, hint).catch(() => null)) ?? null;
  let frame: Frame | null = null;
  let container: string | null = null;
  const id = provider ?? 'generic';
  for (let i = 0; i < 20 && !frame && !container; i++) {
    if (signal.aborted) throw new AbortError();
    const pc = PROVIDERS[id]?.container;
    if (pc && (await s.page.locator(pc).count()) > 0) container = pc;
    else frame = await findChatFrame(s, id);
    if (!frame && !container) await sleep(750, signal);
  }
  if (!frame && !container && !provider) {
    // Last resort: click something that looks like a chat launcher.
    const launcher = s.page
      .locator(
        'button[aria-label*="chat" i], [role="button"][aria-label*="chat" i], button:has-text("Chat with us"), button:has-text("Live chat"), a:has-text("Chat with us"), a:has-text("Live chat"), [class*="launcher" i]',
      )
      .first();
    if ((await launcher.count()) > 0) {
      await launcher.click({ timeout: 5000 }).catch(() => undefined);
      for (let i = 0; i < 12 && !frame; i++) {
        await sleep(750, signal);
        frame = await findChatFrame(s, 'generic');
      }
    }
  }
  if (!frame && !container) {
    // Inline chat (custom portal rendered in the page itself).
    const inline = await s.page.locator('[class*="chat" i] textarea, [id*="chat" i] textarea, [class*="message" i] textarea').count();
    if (inline > 0) container = 'body';
  }
  if (!frame && !container) throw new Error('Could not find or open a chat widget on this page. Try navigating to the help/contact page, or snapshot and click the chat launcher manually.');
  const site = new URL(s.page.url()).hostname;
  const st: ChatState = { provider: id, frame, container, seen: [], mine: [], site, url: s.page.url(), chatHost: (frame && hostOf(frame.url())) || site };
  st.seen = lines(await rootText(s, st));
  states.set(s.id, st);
  await installObserver(s, st);
  return { provider: PROVIDERS[id]?.label ?? id, transcript: st.seen.slice(-40) };
}

export function chatState(sessionId: string): ChatState | undefined {
  return states.get(sessionId);
}

/** An inline chat (no widget): only text boxes that are part of something called chat or message. */
const INLINE_BOX = '[class*="chat" i] textarea:visible, [id*="chat" i] textarea:visible, [class*="message" i] textarea:visible';

function composer(s: Session, st: ChatState): Locator {
  const sel = 'textarea:visible, [contenteditable="true"]:visible, input[type="text"]:visible';
  if (st.frame) return st.frame.locator(sel).last();
  if (st.container && st.container !== 'body') return s.page.locator(`${st.container} :is(${sel})`).last();
  return s.page.locator(INLINE_BOX).last();
}

/** Where the chat's own buttons are: its frame, its container, or (inline) the form or box around the composer. */
function chatRoot(s: Session, st: ChatState, box: Locator): Frame | Locator {
  if (st.frame) return st.frame;
  if (st.container && st.container !== 'body') return s.page.locator(st.container).first();
  return box.locator('xpath=ancestor::*[self::form or contains(translate(@class, "CHATMESSAGE", "chatmessage"), "chat") or contains(translate(@id, "CHAT", "chat"), "chat")][1]');
}

/** The approved message goes to the chat that was opened, never to whatever the tab shows now. */
export function assertChatPage(s: Session) {
  const st = states.get(s.id);
  if (!st) throw new Error('No open support chat in this browser session. Call support_chat_open first.');
  let host = '';
  try {
    host = new URL(s.page.url()).hostname;
  } catch {
    /* about:blank */
  }
  if (host !== st.site || st.frame?.isDetached() || (st.frame && hostOf(st.frame.url()) !== st.chatHost)) {
    states.delete(s.id);
    throw new Error(`The support chat on ${st.site} is no longer open in this tab (it now shows ${host || 'a blank page'}). Open it again with support_chat_open.`);
  }
  return st;
}

export async function sendChat(s: Session, text: string) {
  const st = assertChatPage(s);
  const box = composer(s, st);
  await box.waitFor({ state: 'visible', timeout: 10_000 });
  await box.click();
  const editable = await box.evaluate((el) => (el as HTMLElement).isContentEditable);
  if (editable) await s.page.keyboard.insertText(text);
  else await box.fill(text);
  await box.press('Enter');
  await sleep(600);
  // Some widgets need an explicit send button.
  const still = await box.evaluate((el) => ((el as HTMLElement).isContentEditable ? (el as HTMLElement).innerText : (el as HTMLInputElement).value).trim()).catch(() => '');
  if (still) {
    const btn = chatRoot(s, st, box).locator('button[aria-label*="send" i], button[type="submit"], [data-testid*="send" i]').last();
    if ((await btn.count()) > 0) await btn.click().catch(() => undefined);
  }
  st.mine.push(...lines(text));
  st.seen = lines(await rootText(s, st));
}

export async function attachToChat(s: Session, filePath: string) {
  const st = assertChatPage(s);
  const root = chatRoot(s, st, composer(s, st));
  const input = root.locator('input[type="file"]').first();
  if ((await input.count()) > 0) {
    await input.setInputFiles(filePath);
    return;
  }
  const attach = root.locator('button[aria-label*="attach" i], button[aria-label*="upload" i], button[aria-label*="file" i], [title*="attach" i]').first();
  if ((await attach.count()) === 0) throw new Error('This chat widget has no attachment button.');
  const [chooser] = await Promise.all([s.page.waitForEvent('filechooser', { timeout: 10_000 }), attach.click()]);
  await chooser.setFiles(filePath);
}

function diff(prev: string[], cur: string[], mine: string[]): string[] {
  const counts = new Map<string, number>();
  for (const l of prev) counts.set(l, (counts.get(l) ?? 0) + 1);
  const mineSet = new Set(mine);
  const out: string[] = [];
  for (const l of cur) {
    const c = counts.get(l) ?? 0;
    if (c > 0) counts.set(l, c - 1);
    else if (!mineSet.has(l)) out.push(l);
  }
  return out;
}

export function queueHint(text: string): string | null {
  const pos = text.match(/(?:position|place|number)\s+(?:in (?:the )?(?:queue|line))?\D{0,12}(\d+)/i);
  if (pos) return `#${pos[1]} in queue`;
  const wait = text.match(/wait(?:ing)? time\D{0,20}(\d+\s*(?:min(?:ute)?s?|seconds?|s|hours?))/i);
  if (wait) return `~${wait[1]} wait`;
  if (/(agent|someone|a member of our team) will be with you/i.test(text)) return 'in queue';
  return null;
}

/**
 * Wait (asynchronously, through hold queues) for the support agent to reply.
 * Resolves once new text has appeared and stayed stable for a few seconds.
 */
export async function waitForReply(
  s: Session,
  timeoutMs: number,
  signal: AbortSignal,
  onTick: (elapsedMs: number, hint: string | null) => void,
): Promise<{ newLines: string[]; timedOut: boolean; hint: string | null }> {
  const st = states.get(s.id);
  if (!st) throw new Error('No open support chat. Call support_chat_open first.');
  await installObserver(s, st);
  const start = Date.now();
  let collected: string[] = [];
  let lastChange = 0;
  let hint: string | null = null;
  let wake: (() => void) | null = null;
  const set = waiters.get(s.id) ?? new Set<() => void>();
  waiters.set(s.id, set);
  const ping = () => wake?.();
  set.add(ping);
  try {
    while (true) {
      if (signal.aborted) throw new AbortError();
      await browser.awaitAgentTurn(s, signal);
      await new Promise<void>((resolve) => {
        const t = setTimeout(resolve, 4000);
        wake = () => {
          clearTimeout(t);
          resolve();
        };
      });
      wake = null;
      if (s.page.isClosed()) throw new Error(`The support chat tab for ${st.site} was closed.`);
      let text: string | null = null;
      try {
        if (st.frame?.isDetached()) {
          const again = await findChatFrame(s, st.provider);
          // Only the same chat counts: a different frame host could be another widget entirely.
          st.frame = again && hostOf(again.url()) === st.chatHost ? again : null;
        }
        text = await rootText(s, st);
      } catch {
        text = null;
      }
      if (text === null) {
        if (Date.now() - start > timeoutMs) return { newLines: collected, timedOut: true, hint };
        continue;
      }
      const cur = lines(text);
      const fresh = diff(st.seen, cur, st.mine);
      hint = queueHint(text);
      if (fresh.length) {
        collected.push(...fresh);
        st.seen = cur;
        lastChange = Date.now();
      }
      const elapsed = Date.now() - start;
      onTick(elapsed, hint);
      if (collected.length && Date.now() - lastChange > 3500) return { newLines: collected, timedOut: false, hint };
      if (elapsed > timeoutMs) return { newLines: collected, timedOut: true, hint };
    }
  } finally {
    set.delete(ping);
    collected = collected.slice(0, 200);
  }
}

export async function transcript(s: Session): Promise<string[]> {
  const st = states.get(s.id);
  if (!st) throw new Error('No open support chat.');
  return lines(await rootText(s, st));
}

export function endChat(sessionId: string) {
  states.delete(sessionId);
  waiters.delete(sessionId);
}
