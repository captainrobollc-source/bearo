import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { chromium, type BrowserContext, type CDPSession, type Frame, type Page } from 'playwright-core';
import type { BrowserInputEvent, BrowserSession } from '@dot/shared';
import { config, env, expandHome, getProfile, paths } from '../core/config.js';
import { hub } from '../core/hub.js';
import { logger } from '../core/log.js';
import { getSettings } from '../core/settings.js';
import { AbortError, hostOf, now, sleep, uid } from '../core/util.js';

const log = logger('browser');

export interface Session {
  id: string;
  profileId: string;
  taskId: string | null;
  page: Page;
  cdp: CDPSession | null;
  controller: BrowserSession['controller'];
  windowVisible: boolean;
  createdAt: number;
  updatedAt: number;
  subscribers: number;
  screencasting: boolean;
  humanWaiters: Array<() => void>;
  /**
   * Every frame a snapshot has listed, by the number refs carry ("2:14" is frame 2). A frame keeps its number for as
   * long as it lives (new ones are added at the end; a gone one leaves an empty slot), so a ref never lands in a
   * different frame.
   */
  frames: Array<Frame | null>;
  /**
   * The next [ref] number to hand out in this tab. An element keeps its ref while it stays on the page, and a new one
   * never reuses an old number, so a stale ref fails instead of hitting whatever took its place.
   */
  nextRef?: number;
  /** What the last snapshot called each field ("Debit · row 1: Cash"), to say which field an action filled. */
  labels?: Map<string, string>;
  /** A plugin-test tab in a throwaway offline browser: never shown, listed or handed to real tasks. */
  sandbox?: boolean;
  /** Tabs that opened the pop-up this session now shows, newest last: it goes back to them when the pop-up closes. */
  openers?: Page[];
}

const OFFSCREEN = { left: -12000, top: -12000 };

/** Ad networks' frames: their text is never the page's content. */
const AD_HOST = /(^|\.)(doubleclick\.net|googlesyndication\.com|googleadservices\.com|adservice\.google\.[a-z.]+|adnxs\.com|amazon-adsystem\.com|taboola\.com|outbrain\.com|criteo\.(com|net)|moatads\.com|pubmatic\.com|rubiconproject\.com|3lift\.com|yieldmo\.com)$/i;

/** Windows virtual-key codes for non-printable keys forwarded during Take Over. */
const VK: Record<string, number> = {
  Backspace: 8, Tab: 9, Enter: 13, Shift: 16, Control: 17, Alt: 18, Pause: 19, CapsLock: 20, Escape: 27, ' ': 32,
  PageUp: 33, PageDown: 34, End: 35, Home: 36, ArrowLeft: 37, ArrowUp: 38, ArrowRight: 39, ArrowDown: 40, Insert: 45, Delete: 46,
  Meta: 91, F1: 112, F2: 113, F3: 114, F4: 115, F5: 116, F6: 117, F7: 118, F8: 119, F9: 120, F10: 121, F11: 122, F12: 123,
};

export type PingHandler = (page: Page) => void;

/** What has keyboard focus: decides whether Enter or Space could send or press something. */
export interface FocusInfo {
  kind: 'text' | 'button' | 'frame' | 'toggle' | 'none';
  inForm: boolean;
  getForm: boolean;
  label: string;
  password: boolean;
}

/** An address that reaches Bearo's own server: a loopback host on its port, however it's spelled. */
export function isControlCenter(u: URL): boolean {
  const port = Number(u.port || (u.protocol === 'https:' ? 443 : u.protocol === 'http:' ? 80 : 0));
  if (port !== env.port) return false;
  const h = u.hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
  return (
    h === 'localhost' ||
    h.endsWith('.localhost') ||
    /^127\.\d+\.\d+\.\d+$/.test(h) ||
    h === '0.0.0.0' ||
    h === '::1' ||
    h === '::' ||
    /^::ffff:(127\.|7f)/.test(h) ||
    /^0:0:0:0:0:(0|ffff):/.test(h)
  );
}

/** The browser Bearo's Chrome runs on (the configured one, else the installed Chrome or Edge), or null. */
export function chromeExecutable(): string | null {
  if (config.browser.executablePath) return fs.existsSync(config.browser.executablePath) ? config.browser.executablePath : null;
  const ch = config.browser.channel;
  if (ch === 'chromium') {
    const p = chromium.executablePath();
    return p && fs.existsSync(p) ? p : null;
  }
  const win = ch === 'msedge' ? ['Microsoft', 'Edge', 'Application', 'msedge.exe'] : ['Google', 'Chrome', 'Application', 'chrome.exe'];
  const candidates =
    process.platform === 'win32'
      ? [process.env.LOCALAPPDATA, process.env.PROGRAMFILES, process.env['PROGRAMFILES(X86)']].filter((d): d is string => !!d).map((d) => path.join(d, ...win))
      : process.platform === 'darwin'
        ? [ch === 'msedge' ? '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge' : '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome']
        : ch === 'msedge'
          ? ['/opt/microsoft/msedge/msedge', '/usr/bin/microsoft-edge']
          : ['/opt/google/chrome/chrome', '/usr/bin/google-chrome', '/usr/bin/google-chrome-stable'];
  return candidates.find((p) => fs.existsSync(p)) ?? null;
}

class BrowserManager {
  private contexts = new Map<string, Promise<BrowserContext>>();
  sessions = new Map<string, Session>();
  private pingHandlers = new Set<PingHandler>();

  onChatPing(fn: PingHandler) {
    this.pingHandlers.add(fn);
    return () => this.pingHandlers.delete(fn);
  }

  private userDataDir(profileId: string) {
    const p = getProfile(profileId);
    return p?.browser?.userDataDir ? path.resolve(expandHome(p.browser.userDataDir)) : path.join(paths.browserProfiles, profileId);
  }

  async context(profileId: string): Promise<BrowserContext> {
    let p = this.contexts.get(profileId);
    if (!p) {
      p = this.launch(profileId);
      this.contexts.set(profileId, p);
      p.catch(() => this.contexts.delete(profileId));
    }
    return p;
  }

  // ─── signing in by hand ──────────────────────────────────────────────────

  /** Profiles open in a plain Chrome window the user is signing in with (one Chrome per profile folder at a time). */
  private byHand = new Map<string, ChildProcess | null>();

  openByHandProfiles(): string[] {
    return [...this.byHand.keys()];
  }

  /**
   * Open the profile's own Chrome folder in an ordinary Chrome window that Bearo doesn't drive, so the user can sign
   * in where a site refuses automated browsers (Google: "This browser or app may not be secure"). Nothing is hidden
   * from the site: it simply isn't automated. Bearo's Chrome for the profile closes first (a folder can't be open
   * twice), and can't start again until the user closes the window; the sign-in then carries over.
   * `inUse(taskId)`: a task still working in the profile's browser, which this would interrupt.
   */
  async openByHand(profileId: string, url: string, inUse: (taskId: string) => boolean = () => false): Promise<void> {
    if (!getProfile(profileId)) throw new Error(`Unknown profile "${profileId}".`);
    if (this.byHand.has(profileId)) throw new Error('A Chrome window for this profile is already open. Sign in there, then close it.');
    let u: URL;
    try {
      u = new URL(url);
    } catch {
      throw new Error(`Not a web address: ${url}`);
    }
    if (!/^https?:$/.test(u.protocol) || isControlCenter(u)) throw new Error('Only ordinary web pages can be opened this way.');
    const busy = [...this.sessions.values()].find((s) => s.profileId === profileId && !s.sandbox && s.taskId && inUse(s.taskId));
    if (busy) throw new Error(`Bearo is using this profile's browser for another task right now (${hostOf(busy.page.url()) || 'a tab'}). Let it finish or stop it, then try again.`);
    const exe = chromeExecutable();
    if (!exe) throw new Error('Couldn’t find Chrome on this computer. Set browser.executablePath in the config.');
    // Held from here on, so no task starts Bearo's Chrome on the folder while it closes.
    this.byHand.set(profileId, null);
    let child: ChildProcess;
    try {
      const running = this.contexts.get(profileId);
      if (running) {
        this.contexts.delete(profileId);
        log.info(`closing Chrome for ${profileId} so it can be opened by hand`);
        await running.then((c) => c.close()).catch(() => undefined);
      }
      const dir = this.userDataDir(profileId);
      child = spawn(exe, [`--user-data-dir=${dir}`, '--no-first-run', '--no-default-browser-check', '--disable-background-mode', '--new-window', u.href], {
        stdio: 'ignore',
        windowsHide: false,
      });
    } catch (e) {
      this.byHand.delete(profileId);
      throw e;
    }
    this.byHand.set(profileId, child);
    const done = (why: string) => {
      if (this.byHand.get(profileId) !== child) return;
      this.byHand.delete(profileId);
      log.info(`hand sign-in window for ${profileId} ${why}`);
      hub.notice({ level: 'info', title: 'Chrome window closed', body: 'Bearo can use this profile’s browser again, with whatever you signed in to.', profileId });
      hub.emit('status.dirty');
    };
    child.once('exit', () => done('closed'));
    child.once('error', (e) => {
      log.warn(`couldn't open Chrome by hand for ${profileId}`, e);
      done('failed');
    });
    hub.emit('status.dirty');
    log.info(`opened ${u.host} in a plain Chrome window for ${profileId}`);
  }

  private async launch(profileId: string): Promise<BrowserContext> {
    if (this.byHand.has(profileId))
      throw new Error('This profile’s Chrome is open in a window you’re signing in with. Close that window (when you’re done signing in), then try again.');
    const { width, height } = config.browser;
    const mode = getSettings().browserWindowMode;
    const args = [`--window-size=${width},${height + 88}`];
    if (mode === 'offscreen') args.push(`--window-position=${OFFSCREEN.left},${OFFSCREEN.top}`);
    log.info(`launching Chrome for profile ${profileId} (${mode})`);
    const ctx = await chromium.launchPersistentContext(this.userDataDir(profileId), {
      channel: config.browser.executablePath ? undefined : config.browser.channel,
      executablePath: config.browser.executablePath,
      headless: false,
      viewport: { width, height },
      args,
      acceptDownloads: true,
    });
    // The agent's Chrome must never reach the Control Center (it could approve its own actions there). Checked on
    // the parsed address, so "user@localhost", "LOCALHOST." or https:// spellings can't slip past a pattern.
    await ctx.route(
      (u: URL) => isControlCenter(u),
      (route) => route.abort('blockedbyclient'),
    );
    await ctx.exposeBinding('__dotChatPing', ({ page }) => {
      for (const fn of this.pingHandlers) fn(page);
    });
    ctx.on('close', () => {
      log.info(`Chrome for ${profileId} closed`);
      this.contexts.delete(profileId);
      for (const s of [...this.sessions.values()]) if (s.profileId === profileId && !s.sandbox) this.dropSession(s);
    });
    if (mode === 'minimized') {
      const page = ctx.pages()[0] ?? (await ctx.newPage());
      await this.setWindowState(page, 'minimized').catch(() => undefined);
    }
    return ctx;
  }

  private inUse(page: Page) {
    return this.reserved.has(page) || [...this.sessions.values()].some((s) => s.page === page);
  }

  private reserved = new Set<Page>();
  /** Background tabs being opened right now: their blank page exists before newPage() returns it. */
  private opening = 0;

  /** A short-lived tab for background checks (web watches, package tracking). Never handed to a session. */
  async withPage<T>(profileId: string, fn: (page: Page) => Promise<T>, timeoutMs = 90_000): Promise<T> {
    const ctx = await this.context(profileId);
    this.opening++;
    let page: Page;
    try {
      page = await ctx.newPage();
      this.reserved.add(page);
    } finally {
      this.opening--;
    }
    page.on('dialog', (d) => void d.dismiss().catch(() => undefined));
    // A page that never finishes (a stuck script, an endless load) must not hold up every later check.
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error('The page took too long to load.')), timeoutMs);
    });
    try {
      return await Promise.race([fn(page), timeout]);
    } finally {
      clearTimeout(timer);
      this.reserved.delete(page);
      await page.close().catch(() => undefined);
    }
  }

  publicSession(s: Session): BrowserSession {
    return {
      id: s.id,
      profileId: s.profileId,
      taskId: s.taskId,
      url: s.page.isClosed() ? '' : s.page.url(),
      title: '',
      controller: s.controller,
      windowVisible: s.windowVisible,
      createdAt: s.createdAt,
      updatedAt: s.updatedAt,
    };
  }

  private async emit(s: Session) {
    s.updatedAt = now();
    if (s.sandbox) return;
    const pub = this.publicSession(s);
    try {
      pub.title = await s.page.title();
    } catch {
      /* navigating */
    }
    hub.send({ type: 'browser.session', session: pub });
  }

  list(): BrowserSession[] {
    return [...this.sessions.values()].filter((s) => !s.sandbox).map((s) => this.publicSession(s));
  }

  get(id: string): Session | undefined {
    return this.sessions.get(id);
  }

  async open(profileId: string, opts: { taskId?: string | null; url?: string } = {}): Promise<Session> {
    const ctx = await this.context(profileId);
    // Reuse Chrome's empty start tab, unless a background check might be opening that very tab right now.
    const spare = this.opening ? undefined : ctx.pages().find((p) => !this.inUse(p) && p.url() === 'about:blank');
    const page = spare ?? (await ctx.newPage());
    const s: Session = {
      id: uid('brw'),
      profileId,
      taskId: opts.taskId ?? null,
      page,
      cdp: null,
      controller: opts.taskId ? 'agent' : 'idle',
      windowVisible: getSettings().browserWindowMode === 'visible',
      createdAt: now(),
      updatedAt: now(),
      subscribers: 0,
      screencasting: false,
      humanWaiters: [],
      frames: [],
    };
    this.sessions.set(s.id, s);
    this.watchPage(s, page);
    if (opts.url) await this.goto(s, opts.url);
    await this.emit(s);
    return s;
  }

  /**
   * The most recent tab a finished task left open that `isHandoff` accepts (same profile, same chat):
   * so "keep going" in a new message continues on the page the last one was on.
   */
  handoffFor(profileId: string, taskId: string, isHandoff: (ownerTaskId: string) => boolean): Session | undefined {
    return [...this.sessions.values()]
      .filter((s) => !s.sandbox && s.profileId === profileId && s.taskId && s.taskId !== taskId && !s.page.isClosed() && isHandoff(s.taskId))
      .sort((a, b) => b.updatedAt - a.updatedAt)[0];
  }

  /** Tabs whose task the chat has moved past (rewound, fresh start) stay open but are no longer offered to later messages. */
  release(isReleased: (ownerTaskId: string) => boolean) {
    for (const s of this.sessions.values()) {
      if (s.sandbox || !s.taskId || !isReleased(s.taskId)) continue;
      s.taskId = null;
      void this.emit(s);
    }
  }

  /**
   * Close tabs no one will use again: their task ended (`ended` says when that's long enough ago), nobody has taken
   * over or is watching, and nothing has happened in them for a while. Without this an always-on Bearo piles up a
   * tab for every background check.
   */
  sweep(ended: (taskId: string) => boolean, idleMs = 30 * 60_000) {
    const cutoff = now() - idleMs;
    for (const s of [...this.sessions.values()]) {
      if (s.sandbox || !s.taskId || s.controller === 'human' || s.subscribers > 0 || s.updatedAt > cutoff) continue;
      if (ended(s.taskId)) void this.close(s.id);
    }
  }

  /** Give a tab to another task. A human who has taken over keeps control. */
  adopt(s: Session, taskId: string) {
    s.taskId = taskId;
    if (s.controller === 'idle') s.controller = 'agent';
    void this.emit(s);
  }

  /** A tab of a plugin test's offline browser, so the browser tools can drive it like any other. */
  addSandbox(page: Page, profileId: string, taskId: string): Session {
    const s: Session = {
      id: uid('tst'),
      profileId,
      taskId,
      page,
      cdp: null,
      controller: 'agent',
      windowVisible: false,
      createdAt: now(),
      updatedAt: now(),
      subscribers: 0,
      screencasting: false,
      humanWaiters: [],
      frames: [],
      sandbox: true,
    };
    this.sessions.set(s.id, s);
    page.on('close', () => this.dropSession(s));
    page.on('dialog', (d) => void d.dismiss().catch(() => undefined));
    return s;
  }

  /** The browser session bound to a task (reused across steps), opening one if needed. */
  async forTask(taskId: string, profileId: string, currentId: string | null): Promise<Session> {
    const existing = currentId ? this.sessions.get(currentId) : undefined;
    if (existing && existing.profileId === profileId && !existing.page.isClosed()) return existing;
    return this.open(profileId, { taskId });
  }

  /** Events of a page a session shows (its first tab, or a pop-up it followed). */
  private watchPage(s: Session, page: Page) {
    page.on('framenavigated', (f) => {
      if (s.page === page && f === page.mainFrame()) void this.emit(s);
    });
    page.on('close', () => this.pageClosed(s, page));
    page.on('dialog', (d) => {
      // Never let a JS dialog wedge the agent; record and dismiss (confirm() -> false).
      log.info(`dialog on ${page.url()}: ${d.type()} "${d.message().slice(0, 120)}"`);
      void d.dismiss().catch(() => undefined);
    });
    page.on('popup', (p) => void this.followPopup(s, page, p));
  }

  /**
   * A link with target=_blank or a sign-in pop-up opened a new tab: the session moves to it (the agent and the live
   * view see the page the user would), and comes back to the tab that opened it when it closes. A pop-up from a tab
   * the session already left is closed, so tabs don't pile up.
   */
  private async followPopup(s: Session, opener: Page, popup: Page) {
    if (!this.sessions.has(s.id) || s.page !== opener || popup.isClosed()) {
      await popup.close().catch(() => undefined);
      return;
    }
    const openers = (s.openers ??= []);
    openers.push(opener);
    // A chain of pop-ups: keep the last few to come back to.
    while (openers.length > 4) await openers.shift()!.close().catch(() => undefined);
    log.info(`session ${s.id} followed a new tab`);
    this.watchPage(s, popup);
    await this.showPage(s, popup);
  }

  private pageClosed(s: Session, page: Page) {
    if (s.page !== page) {
      // A tab behind the current one closed: it's no longer one to come back to.
      if (s.openers) s.openers = s.openers.filter((p) => p !== page);
      return;
    }
    let back = s.openers?.pop();
    while (back?.isClosed()) back = s.openers?.pop();
    if (back && this.sessions.has(s.id)) void this.showPage(s, back);
    else this.dropSession(s);
  }

  /** Point a session at another of its tabs; a live view follows. */
  private async showPage(s: Session, page: Page) {
    const casting = s.screencasting;
    s.screencasting = false;
    const old = s.cdp;
    s.cdp = null;
    await old?.detach().catch(() => undefined);
    s.page = page;
    s.frames = [];
    s.updatedAt = now();
    if (casting && s.subscribers > 0) await this.startCast(s);
    await this.emit(s);
  }

  private dropSession(s: Session) {
    if (!this.sessions.has(s.id)) return;
    this.sessions.delete(s.id);
    // A tab closed during Take Over: hand control back so nothing waits on it forever.
    const wasHuman = s.controller === 'human';
    s.controller = 'idle';
    s.humanWaiters.splice(0).forEach((r) => r());
    if (s.sandbox) return;
    if (wasHuman) hub.emit('takeover.released', { sessionId: s.id, url: '', title: '', closed: true });
    hub.send({ type: 'browser.closed', id: s.id });
    hub.emit('status.dirty');
  }

  async close(id: string) {
    const s = this.sessions.get(id);
    if (!s) return;
    this.dropSession(s);
    // The tabs it came from through pop-ups go too.
    for (const p of s.openers?.splice(0) ?? []) await p.close().catch(() => undefined);
    await s.page.close().catch(() => undefined);
  }

  async goto(s: Session, url: string) {
    const u = /^[a-z][a-z0-9+.-]*:\/\//i.test(url) ? url : `https://${url}`;
    // Web pages only: file:// would read local files into the chat, chrome:// is the browser's own settings.
    if (!/^https?:\/\//i.test(u)) throw new Error('Bearo’s browser only opens web pages (addresses starting with http:// or https://).');
    let parsed: URL;
    try {
      parsed = new URL(u);
    } catch {
      throw new Error(`“${url}” isn’t a web address.`);
    }
    // "https://bank.com@evil.com" reads as bank.com but opens evil.com; a name or password in the address is never needed.
    if (parsed.username || parsed.password) throw new Error('That address has a user name or password before the “@”, which hides where it really goes. Use the plain address.');
    if (isControlCenter(parsed)) throw new Error('Bearo’s browser can’t open its own Control Center.');
    const before = s.page.url();
    let download: string | null = null;
    const onDownload = (d: { suggestedFilename(): string }) => {
      download = d.suggestedFilename();
    };
    s.page.on('download', onDownload);
    try {
      await s.page.goto(u, { waitUntil: 'domcontentloaded', timeout: 45_000 });
    } catch (e) {
      const msg = e instanceof Error ? e.message : '';
      if (/Download is starting/i.test(msg) || (download && /ERR_ABORTED/i.test(msg))) {
        throw new Error(`That address downloads a file${download ? ` (${download})` : ''} instead of opening a page, so the tab is still on ${before}.`);
      }
      // A page with unsaved work answers "leave this page?"; dialogs are dismissed, so Chrome stays put
      // and the navigation fails with net::ERR_ABORTED. Say so plainly instead of failing obscurely.
      if (!/ERR_ABORTED|frame was detached/i.test(msg)) throw e;
      if (s.page.url() === before && before !== 'about:blank') {
        throw new Error(
          `The page asked to stay open (it may have unsaved changes), so the tab is still on ${before}. Finish or save what's on this page first, or ask the user before leaving it.`,
        );
      }
      // Some redirects also report ERR_ABORTED even though the page moved on.
    } finally {
      s.page.off('download', onDownload);
    }
    await s.page.waitForLoadState('networkidle', { timeout: 5000 }).catch(() => undefined);
    await this.emit(s);
  }

  // ─── screencast ───────────────────────────────────────────────────────────

  private async cdpFor(s: Session): Promise<CDPSession> {
    if (s.cdp) return s.cdp;
    const cdp = await s.page.context().newCDPSession(s.page);
    cdp.on('Page.screencastFrame', (f: { data: string; sessionId: number; metadata: { deviceWidth: number; deviceHeight: number } }) => {
      void cdp.send('Page.screencastFrameAck', { sessionId: f.sessionId }).catch(() => undefined);
      hub.send({
        type: 'browser.frame',
        frame: { sessionId: s.id, data: f.data, width: f.metadata.deviceWidth, height: f.metadata.deviceHeight, ts: now() },
      });
    });
    s.cdp = cdp;
    return cdp;
  }

  async subscribe(id: string) {
    const s = this.sessions.get(id);
    if (!s) return;
    s.subscribers++;
    if (s.screencasting) {
      void this.pushStill(s);
      return;
    }
    await this.startCast(s);
  }

  private async startCast(s: Session) {
    try {
      const cdp = await this.cdpFor(s);
      const vp = s.page.viewportSize() ?? { width: config.browser.width, height: config.browser.height };
      await cdp.send('Page.startScreencast', { format: 'jpeg', quality: 72, maxWidth: vp.width * 2, maxHeight: vp.height * 2, everyNthFrame: 1 });
      s.screencasting = true;
      void this.pushStill(s);
    } catch (e) {
      log.warn('screencast start failed', e);
    }
  }

  async unsubscribe(id: string) {
    const s = this.sessions.get(id);
    if (!s) return;
    s.subscribers = Math.max(0, s.subscribers - 1);
    if (s.subscribers === 0 && s.screencasting && s.cdp) {
      s.screencasting = false;
      await s.cdp.send('Page.stopScreencast').catch(() => undefined);
    }
  }

  /** Screencast only sends frames on change; push one still so a fresh viewer isn't blank. */
  private async pushStill(s: Session) {
    try {
      const buf = await s.page.screenshot({ type: 'jpeg', quality: 70 });
      const vp = s.page.viewportSize() ?? { width: config.browser.width, height: config.browser.height };
      hub.send({ type: 'browser.frame', frame: { sessionId: s.id, data: buf.toString('base64'), width: vp.width, height: vp.height, ts: now() } });
    } catch {
      /* page busy */
    }
  }

  // ─── Take Over ────────────────────────────────────────────────────────────

  async setController(id: string, human: boolean) {
    const s = this.sessions.get(id);
    if (!s) throw new Error('No such browser session');
    if (human) {
      s.controller = 'human';
    } else {
      s.controller = s.taskId ? 'agent' : 'idle';
      s.humanWaiters.splice(0).forEach((r) => r());
      let title = '';
      try {
        title = await s.page.title();
      } catch {
        /* ignore */
      }
      hub.emit('takeover.released', { sessionId: s.id, url: s.page.url(), title });
      if (s.windowVisible && getSettings().browserWindowMode !== 'visible') await this.setWindowVisible(id, false).catch(() => undefined);
    }
    await this.emit(s);
    hub.emit('status.dirty');
    return s;
  }

  /** Agent-side: block while the human has control. */
  async awaitAgentTurn(s: Session, signal: AbortSignal) {
    while (s.controller === 'human') {
      if (signal.aborted) throw new AbortError();
      if (!this.sessions.has(s.id)) break;
      await new Promise<void>((resolve, reject) => {
        s.humanWaiters.push(resolve);
        signal.addEventListener('abort', () => reject(new AbortError()), { once: true });
      });
    }
  }

  takeoverActive(): boolean {
    return [...this.sessions.values()].some((s) => s.controller === 'human');
  }

  async input(id: string, ev: BrowserInputEvent) {
    const s = this.sessions.get(id);
    if (!s || s.controller !== 'human') return;
    const cdp = await this.cdpFor(s);
    try {
      if (ev.kind === 'mouse') {
        const pressed = ev.type === 'mousePressed' || ev.type === 'mouseReleased';
        await cdp.send('Input.dispatchMouseEvent', {
          type: ev.type,
          x: ev.x,
          y: ev.y,
          button: ev.button ?? (pressed ? 'left' : 'none'),
          clickCount: ev.clickCount ?? (pressed ? 1 : 0),
          deltaX: ev.deltaX ?? 0,
          deltaY: ev.deltaY ?? 0,
          modifiers: ev.modifiers ?? 0,
        });
      } else if (ev.kind === 'text') {
        await cdp.send('Input.insertText', { text: ev.text });
      } else {
        const vk = VK[ev.key] ?? (ev.key.length === 1 ? ev.key.toUpperCase().charCodeAt(0) : 0);
        const isEnter = ev.key === 'Enter';
        await cdp.send('Input.dispatchKeyEvent', {
          type: ev.type === 'keyDown' ? (isEnter ? 'keyDown' : 'rawKeyDown') : 'keyUp',
          key: ev.key,
          code: ev.code,
          windowsVirtualKeyCode: vk,
          nativeVirtualKeyCode: vk,
          modifiers: ev.modifiers ?? 0,
          ...(isEnter && ev.type === 'keyDown' ? { text: '\r', unmodifiedText: '\r' } : {}),
        });
      }
    } catch (e) {
      log.debug('input dispatch failed', e);
    }
  }

  // ─── real window ──────────────────────────────────────────────────────────

  private async setWindowState(page: Page, state: 'normal' | 'minimized' | 'offscreen' | 'front') {
    const cdp = await page.context().newCDPSession(page);
    try {
      const { windowId } = (await cdp.send('Browser.getWindowForTarget')) as { windowId: number };
      if (state === 'minimized') await cdp.send('Browser.setWindowBounds', { windowId, bounds: { windowState: 'minimized' } });
      else {
        await cdp.send('Browser.setWindowBounds', { windowId, bounds: { windowState: 'normal' } });
        const pos = state === 'offscreen' ? OFFSCREEN : { left: 80, top: 60 };
        await cdp.send('Browser.setWindowBounds', {
          windowId,
          bounds: { ...pos, width: config.browser.width, height: config.browser.height + 88 },
        });
      }
    } finally {
      await cdp.detach().catch(() => undefined);
    }
  }

  async setWindowVisible(id: string, visible: boolean) {
    const s = this.sessions.get(id);
    if (!s) throw new Error('No such browser session');
    const mode = getSettings().browserWindowMode;
    await this.setWindowState(s.page, visible ? 'front' : mode === 'minimized' ? 'minimized' : mode === 'visible' ? 'front' : 'offscreen');
    if (visible) await s.page.bringToFront().catch(() => undefined);
    s.windowVisible = visible;
    await this.emit(s);
    return s;
  }

  async shutdown() {
    for (const p of this.contexts.values()) {
      try {
        await (await p).close();
      } catch {
        /* ignore */
      }
    }
  }

  // ─── agent helpers ────────────────────────────────────────────────────────

  /** The live frames of the tab (main frame first, at most 12), each with its lasting number. */
  private liveFrames(s: Session): Array<{ f: Frame; n: number }> {
    const main = s.page.mainFrame();
    // A different tab (a pop-up the session followed): its frames start over.
    if (s.frames[0] !== main) s.frames = [main];
    s.frames = s.frames.map((f) => (f && f.isDetached() ? null : f));
    const live = [main, ...s.page.frames().filter((f) => f !== main && !f.isDetached())].slice(0, 12);
    return live.map((f) => {
      let n = s.frames.indexOf(f);
      if (n < 0) n = s.frames.push(f) - 1;
      return { f, n };
    });
  }

  /** Compact, ref-annotated view of the page for the model (main frame + child frames). */
  async snapshot(s: Session): Promise<{ url: string; title: string; elements: string[]; text: string; scroll: string }> {
    const elements: string[] = [];
    let text = '';
    let scroll = '';
    let frameScroll = '';
    let frameText = '';
    const labels = new Map<string, string>();
    for (const { f, n } of this.liveFrames(s)) {
      try {
        const r = await f.evaluate(SNAPSHOT_FN, [n === 0 ? '' : `${n}:`, s.nextRef ?? 1] as [string, number]);
        if (!r) continue;
        s.nextRef = Math.max(s.nextRef ?? 1, r.next);
        for (const [id, l] of r.labels) labels.set(id, l);
        // A frame big enough to hold the page's content (an embedded tool, a form, a player), not an ad or a widget.
        const big = n > 0 && r.innerWidth >= 250 && r.innerHeight >= 150 && !AD_HOST.test(hostOf(f.url()));
        if (n === 0) {
          text = r.text;
          scroll = `scrolled ${Math.round(r.scrollY)}px of ${r.scrollHeight}px (viewport ${r.innerHeight}px)`;
          // A page whose content sits in a frame or a scrolling box doesn't scroll itself: say where that content is.
          if (r.scrollHeight <= r.innerHeight + 4 && r.inner) scroll += `; the content box scrolled ${r.inner.y}px of ${r.inner.h}px`;
        } else {
          if (r.elements.length) elements.push(`— frame ${n} (${f.url().slice(0, 80)}) —`);
          if (big && !frameScroll && r.scrollHeight > r.innerHeight + 4) frameScroll = `; frame ${n} scrolled ${Math.round(r.scrollY)}px of ${r.scrollHeight}px`;
          const t = r.text.trim();
          if (big && t.length >= 40 && frameText.length < 7000) frameText += `\n\n— frame ${n} (${hostOf(f.url()) || 'embedded'}) —\n${t.slice(0, Math.min(4000, 7000 - frameText.length))}`;
        }
        elements.push(...r.elements);
      } catch {
        /* detached mid-read, or a frame that won't run scripts */
      }
    }
    s.labels = labels;
    let title = '';
    try {
      title = await s.page.title();
    } catch {
      /* ignore */
    }
    return { url: s.page.url(), title, elements, text: text + frameText, scroll: scroll + frameScroll };
  }

  locator(s: Session, ref: string) {
    const m = String(ref).match(/^(?:(\d+):)?(\d+)$/);
    if (!m) throw new Error(`Invalid ref "${ref}" — use a number from browser_snapshot like "12" or "2:5".`);
    const frame = m[1] ? s.frames[Number(m[1])] : s.page.mainFrame();
    if (!frame || frame.isDetached()) throw new Error(`Ref ${ref} was in a frame that's gone (the page changed). Take a new snapshot.`);
    return frame.locator(`[data-dot-ref="${m[2]}"]`).first();
  }

  /** A ref's element, or a clear error at once when it's no longer on the page (rather than a 30-second wait for it). */
  async need(s: Session, ref: string) {
    const loc = this.locator(s, ref);
    if (!(await loc.count().catch(() => 0))) throw new Error(`Ref ${ref} is no longer on the page (it changed). Take a new snapshot and use the ref it gives.`);
    return loc;
  }

  /** What the last snapshot called a ref's field, for saying which field got what. */
  labelOf(s: Session, ref: string): string {
    return s.labels?.get(String(ref)) ?? '';
  }

  /**
   * Put `text` in a field, replacing what's there, and read back what the field then holds. Most fields take the
   * whole value at once. One that rewrites itself when focused (a number box that drops its commas), masks what's
   * typed (a phone box) or only listens to key presses ends up with the text appended or garbled that way, so it is
   * then cleared the way a person would (select all, delete) and typed key by key.
   */
  async enterText(s: Session, ref: string, text: string): Promise<{ value: string; same: boolean }> {
    const loc = await this.need(s, ref);
    const info = await loc.evaluate((el) => ({
      editable: (el as HTMLElement).isContentEditable && !/^(INPUT|TEXTAREA)$/.test(el.tagName),
      type: ((el as HTMLInputElement).type || '').toLowerCase(),
    }));
    const read = () =>
      loc
        .evaluate((el) => String(/^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName) ? (el as HTMLInputElement).value : (el as HTMLElement).innerText) || '')
        .catch(() => '');
    const selectAll = process.platform === 'darwin' ? 'Meta+A' : 'Control+A';
    // A number box refuses "169,333" outright.
    const want = info.type === 'number' ? text.replace(/[\s,]/g, '').replace(/^\$/, '') : text;
    if (info.editable) {
      await loc.click({ timeout: 8000 });
      await s.page.keyboard.press(selectAll);
      if (want) await s.page.keyboard.insertText(want);
      else await s.page.keyboard.press('Backspace');
      const value = await read();
      return { value, same: sameText(value, want) };
    }
    let filled = true;
    await loc.fill(want, { timeout: 8000 }).catch((e: unknown) => {
      // A field that won't take the value in one go (a date or number box given another format): type it instead.
      if (!/cannot type|malformed value|not an <input>/i.test(String(e))) throw e;
      filled = false;
    });
    let value = await read();
    if (filled && sameText(value, want)) return { value, same: true };
    await loc.focus({ timeout: 5000 }).catch(() => undefined);
    await s.page.keyboard.press(selectAll);
    await s.page.keyboard.press('Backspace');
    if (await read())
      await loc
        .evaluate((el) => {
          const i = el as HTMLInputElement;
          Object.getOwnPropertyDescriptor(Object.getPrototypeOf(i), 'value')?.set?.call(i, '');
          i.dispatchEvent(new Event('input', { bubbles: true }));
        })
        .catch(() => undefined);
    if (want) await loc.pressSequentially(want, { delay: 25, timeout: 15_000 });
    value = await read();
    return { value, same: sameText(value, want) };
  }

  /**
   * Scroll the page; a page that doesn't scroll itself (its content sits in a frame or a scrolling box, as in web
   * apps and embedded tools) is scrolled where its content is: under the middle of the window, as a mouse wheel would.
   */
  async scrollPage(s: Session, direction: string) {
    const at = () => s.page.evaluate(() => scrollY).catch(() => 0);
    const before = await at();
    await s.page
      .evaluate((d) => {
        if (d === 'top') scrollTo(0, 0);
        else if (d === 'bottom') scrollTo(0, document.documentElement.scrollHeight);
        else scrollBy(0, (d === 'up' ? -1 : 1) * innerHeight * 0.85);
      }, direction)
      .catch(() => undefined);
    await sleep(150);
    if ((await at()) !== before) return;
    const vp = s.page.viewportSize() ?? (await s.page.evaluate(() => ({ width: innerWidth, height: innerHeight })).catch(() => ({ width: 1280, height: 800 })));
    await s.page.mouse.move(Math.round(vp.width / 2), Math.round(vp.height / 2));
    const dy = direction === 'top' ? -200_000 : direction === 'bottom' ? 200_000 : (direction === 'up' ? -1 : 1) * Math.round(vp.height * 0.85);
    await s.page.mouse.wheel(0, dy);
  }

  /**
   * The text of the page and of the frames in it (an embedded tool or form shows its content in one), or of the
   * first element `selector` matches in any of them (a frame's element gives that frame's text).
   */
  async extractText(s: Session, selector?: string): Promise<string> {
    const parts: string[] = [];
    for (const { f, n } of this.liveFrames(s)) {
      try {
        if (selector) {
          const h = await f.$(selector);
          if (!h) continue;
          const inner = await h.contentFrame().catch(() => null);
          const t = inner
            ? await inner.evaluate(() => document.body?.innerText ?? '')
            : await h.evaluate((el) => (el as HTMLElement).innerText ?? el.textContent ?? '');
          await h.dispose().catch(() => undefined);
          return t;
        }
        const t = await f.evaluate(() => document.body?.innerText ?? '');
        if (n === 0) parts.push(t);
        else if (t.trim().length >= 40) parts.push(`\n\n— frame ${n} (${hostOf(f.url()) || 'embedded'}) —\n${t}`);
      } catch {
        /* detached mid-read */
      }
    }
    return parts.join('');
  }

  /**
   * The site a ref's element belongs to: its own frame's host, so a field in a third-party iframe doesn't count as
   * the page's site. A blank, data: or blob: frame counts as the frame that holds it.
   */
  refHost(s: Session, ref: string): string {
    const m = String(ref).match(/^(?:(\d+):)?(\d+)$/);
    let frame: Frame | null = m?.[1] ? (s.frames[Number(m[1])] ?? null) : s.page.mainFrame();
    while (frame && /^(about|data|blob):/i.test(frame.url()) && frame.parentFrame()) frame = frame.parentFrame();
    return frame ? hostOf(frame.url()) : '';
  }

  /** Facts about an element used by the permission gate (is it a submit/pay/agree control?). */
  async describe(s: Session, ref: string) {
    const loc = await this.need(s, ref);
    return loc.evaluate((el: Element) => {
      const h = el as HTMLElement;
      const form = h.closest('form');
      const type = (h.getAttribute('type') || '').toLowerCase();
      const tag = h.tagName.toLowerCase();
      const clean = (s: string | null | undefined) => (s ?? '').replace(/\s+/g, ' ').trim();
      // Everything a person or a screen reader would take this element to say, so a button can't hide "Pay $500" behind
      // aria-label="Continue". A field's typed value never counts (it could be a password Bearo filled).
      const parts: string[] = [clean(h.getAttribute('aria-label')), clean(h.innerText)];
      if (tag === 'input' && /^(submit|button|reset|image)$/.test(type)) parts.push(clean((h as HTMLInputElement).value));
      // A checkbox or radio is named by its label: "I agree to the Terms and a $49/month charge".
      if (tag === 'input' && (type === 'checkbox' || type === 'radio')) {
        for (const l of Array.from((h as HTMLInputElement).labels ?? [])) parts.push(clean((l as HTMLElement).innerText));
      }
      for (const id of (h.getAttribute('aria-labelledby') || '').split(/\s+/).filter(Boolean)) parts.push(clean((document.getElementById(id) as HTMLElement | null)?.innerText));
      if (!parts.some(Boolean)) parts.push(clean(h.getAttribute('title')), clean(h.getAttribute('alt')));
      const text = [...new Set(parts.filter(Boolean))].join(' · ').slice(0, 300);
      // A form that says method="get" only loads a page (search, filters, sort): it can't send a message or save
      // anything. Only an explicit "get" counts (script-driven forms often leave it out and post anyway), and one that
      // holds a password, file, message box or email/phone field is never treated that way.
      const method = form ? (h.getAttribute('formmethod') || form.getAttribute('method') || '').toLowerCase() : '';
      // A message box makes a form personal; a search box that happens to be a <textarea> (Google's) or a hidden one
      // the page keeps for itself doesn't. Password, file, email and phone fields always do, seen or not.
      const searchBox = (f: Element) =>
        /^(combobox|searchbox)$/.test(f.getAttribute('role') || '') ||
        /^(q|query|search|searchterm|search_query|keywords?)$/i.test(f.getAttribute('name') || '') ||
        /search/i.test(`${f.getAttribute('aria-label') || ''} ${f.getAttribute('placeholder') || ''}`);
      const personal =
        !!form &&
        Array.from(form.querySelectorAll('input[type=password], input[type=file], input[type=email], input[type=tel], textarea')).some(
          (f) => f.tagName !== 'TEXTAREA' || (f.getClientRects().length > 0 && !searchBox(f)),
        );
      // "filters" (plural) or a named filter panel: a lone "filter" is a CSS utility class (Tailwind) on anything.
      const FILTERY = /filters|facet|refine|sort-?by|narrow-?by|filter[-_]?(panel|bar|drawer|sidebar|modal|menu|group|list|section|container|form|options|dialog)/i;
      // Only a nearby panel counts (a page-wide wrapper named "filters" would cover everything), and only outside any
      // form or in one that just loads a page: a form with no method may still be sent by script.
      let inFilters = false;
      for (let p: Element | null = h, i = 0; p && i < 5 && !inFilters && (!form || (method === 'get' && !personal)); p = p.parentElement, i++) {
        if (p === document.body || p.tagName === 'MAIN') break;
        inFilters = FILTERY.test([p.id, typeof (p as HTMLElement).className === 'string' ? (p as HTMLElement).className : '', p.getAttribute('aria-label'), p.getAttribute('data-testid')].join(' '));
      }
      // Personal details typed on this page (in this form, or anywhere on a page without one): a name, an email, a phone
      // number or an address. Many quote forms send them with a "Continue" that is just a <div>, so whatever moves on
      // from here sends them.
      const PERSONAL = /e-?mail|phone|mobile|\btel\b|cell|first.?name|last.?name|full.?name|your.?name|^name$|surname|street|address/i;
      const personalFilled = Array.from((form ?? document).querySelectorAll('input, textarea')).some((f) => {
        const i = f as HTMLInputElement;
        const t = (i.getAttribute('type') || 'text').toLowerCase();
        if (!i.value || /^(hidden|password|checkbox|radio|submit|button|file|search)$/.test(t) || i.getClientRects().length === 0) return false;
        if (t === 'email' || t === 'tel') return true;
        const lbl = Array.from(i.labels ?? []).map((l) => (l as HTMLElement).innerText).join(' ');
        return PERSONAL.test([i.name, i.id, i.getAttribute('autocomplete'), i.getAttribute('aria-label'), i.getAttribute('placeholder'), lbl].filter(Boolean).join(' '));
      });
      return {
        tag,
        type,
        text,
        personalFilled,
        inForm: !!form,
        getForm: method === 'get' && !personal,
        /** In a form that can send something (not one that only loads a page). */
        sendsForm: !!form && !(method === 'get' && !personal),
        /** In a form that takes a password, file, message, email or phone number. */
        personalForm: !!form && personal,
        inFilters,
        isSubmit: type === 'submit' || (tag === 'button' && !!form && (type === '' || type === 'submit')),
        isFile: tag === 'input' && type === 'file',
        isPassword: tag === 'input' && type === 'password',
        href: tag === 'a' ? (h as HTMLAnchorElement).href : null,
      };
    }).then(async (d) => ({ ...d, isSearch: await loc.evaluate(SEARCH_FIELD_FN).catch(() => false) }));
  }

  /** Is this ref a native <select>? */
  async isNativeSelect(s: Session, ref: string): Promise<boolean> {
    return (await this.need(s, ref)).evaluate((el) => el.tagName === 'SELECT').catch(() => false);
  }

  /**
   * Choose `option` in the list a ref stands for: a native <select> (by its label, loosely matched), or a custom
   * dropdown that sites build from <div>s: click it open (or type into it, for a combobox input), then click the
   * entry that says `option`. Returns what was chosen, or what the open list offered when nothing matched.
   */
  async chooseOption(
    s: Session,
    ref: string,
    option: string,
    /** Says why an entry must not be clicked from here ("Delete account" in an actions menu), or null. */
    refuse?: (label: string, kind: string) => string | null,
  ): Promise<{ chosen: string | null; seen: string[]; shows?: string; refused?: string; textbox?: boolean }> {
    const loc = await this.need(s, ref);
    const { tag, textbox } = await loc
      .evaluate((el) => {
        const tag = el.tagName.toLowerCase();
        // A plain text box: no list role, no suggestions it says it shows.
        const listy =
          /combobox|listbox|searchbox/.test(el.getAttribute('role') || '') ||
          el.hasAttribute('aria-autocomplete') ||
          el.hasAttribute('aria-haspopup') ||
          el.hasAttribute('aria-expanded') ||
          el.hasAttribute('list') ||
          /autocomplete|typeahead|combo|select|search|suggest/i.test(`${typeof (el as HTMLElement).className === 'string' ? (el as HTMLElement).className : ''} ${el.id}`);
        return { tag, textbox: (tag === 'input' || tag === 'textarea') && !listy };
      })
      .catch(() => ({ tag: '', textbox: false }));
    const want = option.replace(/\s+/g, ' ').trim();
    if (tag === 'select') {
      const opts = await loc.evaluate((el) => Array.from((el as HTMLSelectElement).options).map((o) => ({ label: o.text.replace(/\s+/g, ' ').trim(), value: o.value })));
      const w = want.toLowerCase();
      const hit =
        opts.find((o) => o.label.toLowerCase() === w) ??
        opts.find((o) => o.value.toLowerCase() === w) ??
        opts.find((o) => o.label.toLowerCase().startsWith(w)) ??
        opts.find((o) => o.label.toLowerCase().includes(w));
      if (!hit) return { chosen: null, seen: opts.map((o) => o.label).slice(0, 40) };
      await loc.selectOption({ value: hit.value }, { timeout: 10_000 });
      // What the list shows now: a page can put it back (a choice it doesn't allow yet).
      const shows = await loc.evaluate((el) => (el as HTMLSelectElement).selectedOptions[0]?.text.replace(/\s+/g, ' ').trim() ?? '').catch(() => hit.label);
      return { chosen: hit.label, seen: [], shows };
    }
    // Remember what was on screen, so the entries the list shows when it opens can be told from the rest of the page.
    await loc
      .evaluate(() => {
        const shown = new WeakSet<Element>();
        for (const el of Array.from(document.body.querySelectorAll('*'))) {
          const r = el.getBoundingClientRect();
          if (r.width >= 2 && r.height >= 2 && getComputedStyle(el).visibility !== 'hidden') shown.add(el);
        }
        (window as unknown as { __dotShown?: WeakSet<Element> }).__dotShown = shown;
      })
      .catch(() => undefined);
    // What a text box held, to put back if nothing in its list matches.
    const had = tag === 'input' || tag === 'textarea' ? await loc.inputValue().catch(() => '') : '';
    if (tag === 'input' || tag === 'textarea') await loc.fill(want, { timeout: 10_000 });
    else await loc.click({ timeout: 10_000 });
    await s.page.waitForTimeout(450);
    const prefix = /^(\d+):/.exec(String(ref))?.[0] ?? '';
    const found = await loc
      .evaluate((trigger, wanted) => {
        const clean = (x: string | null | undefined) => (x ?? '').replace(/\s+/g, ' ').trim();
        const w = clean(wanted).toLowerCase();
        const tr = trigger.getBoundingClientRect();
        const before = (window as unknown as { __dotShown?: WeakSet<Element> }).__dotShown;
        const visible = (el: Element) => {
          const r = el.getBoundingClientRect();
          if (r.width < 2 || r.height < 2) return false;
          const cs = getComputedStyle(el);
          return cs.visibility !== 'hidden' && cs.display !== 'none' && Number(cs.opacity) > 0.05;
        };
        let best: Element | null = null;
        let bestScore = -Infinity;
        const appeared: string[] = [];
        const listed: string[] = [];
        for (const el of Array.from(document.body.querySelectorAll('*'))) {
          if (el === trigger || el.contains(trigger)) continue;
          const text = clean((el as HTMLElement).innerText);
          const t = text.toLowerCase();
          if (!t || t.length > 80 || !visible(el)) continue;
          // The innermost element with that text (not the list around it).
          if (Array.from(el.children).some((c) => clean((c as HTMLElement).innerText).toLowerCase() === t)) continue;
          const role = el.getAttribute('role') || '';
          const optionish = /option|menuitem|listitem|treeitem/.test(role) || el.tagName === 'LI' || el.tagName === 'OPTION';
          // Shown only since the click: almost certainly the list's entries.
          const fresh = !!before && !before.has(el);
          if (fresh && appeared.length < 40 && !el.children.length) appeared.push(text);
          if (optionish && listed.length < 40) listed.push(text);
          const exact = t === w;
          if (!exact && !(t.startsWith(w) && t.length - w.length <= 12)) continue;
          const r = el.getBoundingClientRect();
          const score =
            (exact ? 4 : 0) +
            (fresh ? 5 : 0) +
            (optionish ? 4 : 0) +
            (getComputedStyle(el).cursor === 'pointer' ? 2 : 0) +
            (el.closest('[role=listbox], [role=menu], ul') ? 1 : 0) -
            Math.min(2, Math.abs(r.top - tr.bottom) / 400);
          if (score > bestScore) {
            best = el;
            bestScore = score;
          }
        }
        const seen = appeared.length ? appeared : listed;
        if (!best) return { label: null, seen, opened: appeared.length > 0, kind: '' };
        document.querySelectorAll('[data-dot-ref="9998"]').forEach((e) => e.removeAttribute('data-dot-ref'));
        best.setAttribute('data-dot-ref', '9998');
        const b = best as HTMLElement;
        // An entry that is really a button or link (an actions menu's "Delete") does something when clicked.
        const act = b.closest('button, a[href], [role=menuitem], [role=menuitemradio], [role=button], [role=link]');
        const kind = b.getAttribute('role') || (act ? act.getAttribute('role') || act.tagName.toLowerCase() : b.tagName.toLowerCase());
        return { label: clean(b.innerText), seen, opened: appeared.length > 0, kind };
      }, want)
      .catch(() => ({ label: null as string | null, seen: [] as string[], opened: false, kind: '' }));
    const no = found.label ? refuse?.(found.label, found.kind) : null;
    if (!found.label || no) {
      // Leave the page as it was: an open list would sit over the next thing the agent clicks.
      await s.page.keyboard.press('Escape').catch(() => undefined);
      if (tag === 'input' || tag === 'textarea') await loc.fill(had, { timeout: 5_000 }).catch(() => undefined);
      else if (found.opened) {
        await s.page.waitForTimeout(150);
        const stillOpen = await loc
          .evaluate(() => {
            const before = (window as unknown as { __dotShown?: WeakSet<Element> }).__dotShown;
            if (!before) return false;
            return Array.from(document.body.querySelectorAll('*')).some((el) => {
              const r = el.getBoundingClientRect();
              return r.width >= 2 && r.height >= 2 && !before.has(el) && getComputedStyle(el).visibility !== 'hidden' && !el.children.length && !!(el as HTMLElement).innerText?.trim();
            });
          })
          .catch(() => false);
        if (stillOpen) await loc.click({ timeout: 5_000 }).catch(() => undefined);
      }
      if (no) return { chosen: null, seen: [], refused: `“${found.label}” ${no}` };
      return { chosen: null, seen: found.seen, textbox };
    }
    await this.locator(s, `${prefix}9998`).click({ timeout: 10_000 });
    return { chosen: found.label, seen: [] };
  }

  /** The text of the dialog an element sits in ("Permanently delete 120 messages?"), or ''. */
  async dialogText(s: Session, ref: string): Promise<string> {
    return this.locator(s, ref)
      .evaluate((el) => {
        const d = el.closest('dialog, [role="dialog"], [role="alertdialog"], [aria-modal="true"]');
        return ((d as HTMLElement | null)?.innerText ?? '').replace(/\s+/g, ' ').trim().slice(0, 600);
      })
      .catch(() => '');
  }

  /** Is the focused element a search box (so Enter only runs a search)? */
  async focusedIsSearch(s: Session): Promise<boolean> {
    const handle = await s.page.evaluateHandle(() => document.activeElement);
    try {
      return await handle.evaluate(SEARCH_FIELD_FN);
    } catch {
      return false;
    } finally {
      await handle.dispose().catch(() => undefined);
    }
  }

  /**
   * What has keyboard focus: a text field, something a key press activates (a button, a link), a frame (whose inside
   * can't be seen), or nothing in particular. Plus its form, and whether that form only loads a page
   * (method="get", nothing personal).
   */
  async focusInfo(s: Session): Promise<FocusInfo> {
    return s.page
      .evaluate(() => {
        const el = document.activeElement as HTMLElement | null;
        const password = el?.tagName === 'INPUT' && (el as HTMLInputElement).type.toLowerCase() === 'password';
        // A field is named by its label, never by what's typed in it (that could be a password).
        const isField = !!el && (el.tagName === 'TEXTAREA' || el.tagName === 'SELECT' || el.isContentEditable || (el.tagName === 'INPUT' && !/^(submit|button|image|reset)$/i.test((el as HTMLInputElement).type)));
        const raw = el?.getAttribute('aria-label') || (isField ? el?.getAttribute('placeholder') || el?.getAttribute('name') : el?.innerText || (el as HTMLInputElement | null)?.value) || '';
        const label = raw.replace(/\s+/g, ' ').trim().slice(0, 80);
        const form = el?.closest('form') ?? null;
        // As in describe(): a search box that is a <textarea> (Google's) or a hidden textarea doesn't make it personal.
        const searchBox = (f: Element) =>
          /^(combobox|searchbox)$/.test(f.getAttribute('role') || '') ||
          /^(q|query|search|searchterm|search_query|keywords?)$/i.test(f.getAttribute('name') || '') ||
          /search/i.test(`${f.getAttribute('aria-label') || ''} ${f.getAttribute('placeholder') || ''}`);
        const personal =
          !!form &&
          Array.from(form.querySelectorAll('input[type=password], input[type=file], input[type=email], input[type=tel], textarea')).some(
            (f) => f.tagName !== 'TEXTAREA' || (f.getClientRects().length > 0 && !searchBox(f)),
          );
        const base = { inForm: !!form, getForm: !!form && (form.getAttribute('method') || '').toLowerCase() === 'get' && !personal, label, password };
        if (!el || el === document.body || el === document.documentElement) return { ...base, kind: 'none' as const };
        const tag = el.tagName;
        if (tag === 'IFRAME' || tag === 'FRAME' || tag === 'OBJECT' || tag === 'EMBED') return { ...base, kind: 'frame' as const };
        const type = ((el as HTMLInputElement).type || '').toLowerCase();
        if (tag === 'INPUT' && (type === 'checkbox' || type === 'radio')) return { ...base, kind: 'toggle' as const };
        if (tag === 'INPUT' && /^(submit|button|image|reset)$/.test(type)) return { ...base, kind: 'button' as const };
        if (tag === 'TEXTAREA' || tag === 'INPUT' || tag === 'SELECT' || el.isContentEditable) return { ...base, kind: 'text' as const };
        return { ...base, kind: 'button' as const };
      })
      .catch(() => ({ kind: 'frame' as const, inForm: false, getForm: false, label: '', password: false }));
  }

  /** A ref for the focused element of the page itself (not inside a frame), so the click rules can judge a key press on it. */
  async focusRef(s: Session): Promise<string | null> {
    return s.page
      .evaluate(() => {
        const el = document.activeElement;
        if (!el || el === document.body || el === document.documentElement) return null;
        const have = el.getAttribute('data-dot-ref');
        if (have && /^\d+$/.test(have)) return have;
        document.querySelectorAll('[data-dot-ref="9999"]').forEach((e) => e.removeAttribute('data-dot-ref'));
        el.setAttribute('data-dot-ref', '9999');
        return '9999';
      })
      .catch(() => null);
  }

  /**
   * Wait for the page to stop changing: no DOM changes for `idleMs` and no finite animation still running
   * (a game revealing its tiles, a menu sliding open), for at most `maxMs`.
   */
  async quiet(s: Session, idleMs = 400, maxMs = 3000): Promise<void> {
    const inPage = ([idle, max]: [number, number]) =>
      new Promise<void>((resolve) => {
        const deadline = Date.now() + max;
        const left = () => Math.max(0, deadline - Date.now());
        const stillFor = () =>
          new Promise<void>((done) => {
            const finish = () => {
              mo.disconnect();
              clearTimeout(t);
              clearTimeout(cap);
              done();
            };
            let t = setTimeout(finish, Math.min(idle, left()));
            const cap = setTimeout(finish, left());
            const mo = new MutationObserver(() => {
              clearTimeout(t);
              t = setTimeout(finish, Math.min(idle, left()));
            });
            mo.observe(document.documentElement, { subtree: true, childList: true, attributes: true, characterData: true });
          });
        const loop = async () => {
          while (left() > 0) {
            await stillFor();
            const running = document
              .getAnimations()
              .filter((a) => a.playState === 'running' && Number.isFinite(Number(a.effect?.getComputedTiming().endTime)));
            if (!running.length) return;
            await Promise.race([Promise.all(running.map((a) => a.finished.catch(() => undefined))), new Promise((r) => setTimeout(r, left()))]);
          }
        };
        loop().then(resolve, () => resolve());
      });
    // A navigation mid-wait throws (the page it ran in is gone); a hung page never answers. Either way, move on.
    await Promise.race([s.page.evaluate(inPage, [idleMs, maxMs] as [number, number]).catch(() => sleep(idleMs)), sleep(maxMs + 1000)]);
  }

  /** The start of the page's visible text (to tell what kind of page a button is on). */
  async visibleText(s: Session, max = 3000): Promise<string> {
    return s.page.evaluate((n) => (document.body?.innerText ?? '').replace(/\s+/g, ' ').slice(0, n), max).catch(() => '');
  }

  async screenshot(s: Session, quality = 60): Promise<string> {
    return (await s.page.screenshot({ type: 'jpeg', quality })).toString('base64');
  }

  /**
   * A screenshot the model will see. A field Bearo filled from a saved login is drawn as dots for the shot even if the
   * site's "show password" toggle turned it into plain text.
   */
  async screenshotForModel(s: Session, quality = 60): Promise<string> {
    const frames = s.page.frames();
    const mask = (on: boolean) =>
      Promise.all(
        frames.map((f) =>
          f
            .evaluate((hide) => {
              if (hide) {
                for (const el of Array.from(document.querySelectorAll('input[data-bearo-cred]')) as HTMLInputElement[]) {
                  if (el.type === 'password') continue;
                  el.setAttribute('data-bearo-type', el.type);
                  el.type = 'password';
                }
              } else {
                for (const el of Array.from(document.querySelectorAll('input[data-bearo-type]')) as HTMLInputElement[]) {
                  el.type = el.getAttribute('data-bearo-type') || 'text';
                  el.removeAttribute('data-bearo-type');
                }
              }
            }, on)
            .catch(() => undefined),
        ),
      );
    await mask(true);
    try {
      return await this.screenshot(s, quality);
    } finally {
      await mask(false);
    }
  }
}

/**
 * Does a field's value say what was typed, allowing for how sites format it: "2,200,000.00" for 2200000,
 * "(818) 555-0100" or "+1 818…" for 8185550100, "1G1RF…" for 1g1rf….
 */
export function sameText(value: string, typed: string): boolean {
  const squash = (x: string) => x.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');
  const v = squash(value);
  const t = squash(typed);
  if (v === t) return true;
  if (!t || !/^\d+$/.test(t)) return false;
  // Cents added to a whole amount.
  const cents = /[.,](0+)\s*$/.exec(value)?.[1];
  if (cents && v === `${t}${cents}`) return true;
  // A phone box that puts the country code in front.
  return t.length === 10 && v === `1${t}`;
}

/**
 * Runs inside the page. True for a search box, where typing and pressing Enter only looks something up
 * (eBay, Amazon, Google, a site's own search). A form that also asks for a password, email, phone number,
 * file or a message is never a search, whatever it is called.
 */
export const SEARCH_FIELD_FN = (el: Element | null): boolean => {
  if (!el || !(el instanceof HTMLElement)) return false;
  const tag = el.tagName.toLowerCase();
  if (tag !== 'input' && tag !== 'textarea') return false;
  const type = (el.getAttribute('type') || '').toLowerCase();
  if (tag === 'input' && !['', 'text', 'search'].includes(type)) return false;
  const SEARCHY = /search|query|keyword|\bfind\b/i;
  const NAME = /^(q|query|search|searchterm|search_query|keywords?|k|_nkw|term|st)$/i;
  const words = (x: Element) =>
    [x.getAttribute('name'), x.id, x.getAttribute('aria-label'), x.getAttribute('placeholder'), x.getAttribute('title'), typeof (x as HTMLElement).className === 'string' ? (x as HTMLElement).className : ''].join(' ');
  const fieldSays = type === 'search' || el.getAttribute('role') === 'searchbox' || NAME.test(el.getAttribute('name') || '') || SEARCHY.test(words(el));
  const landmark = !!el.closest('[role="search"], search');
  const form = el.closest('form');
  if (!form) return fieldSays || landmark;
  // Only fields a person can see and fill count: Google's search form carries a hidden <textarea name="csi">, and a
  // hidden field holds the page's own data, not anything typed.
  const others = Array.from(form.querySelectorAll('input, textarea')).filter(
    (f) => f !== el && (f.getAttribute('type') || '').toLowerCase() !== 'hidden' && (f as HTMLElement).getClientRects().length > 0,
  );
  if (others.some((f) => f.tagName === 'TEXTAREA' || ['password', 'email', 'tel', 'file'].includes((f.getAttribute('type') || '').toLowerCase()))) return false;
  const visibleText = others.filter((f) => ['', 'text', 'search', 'number', 'url'].includes((f.getAttribute('type') || '').toLowerCase()));
  if (visibleText.length > 1) return false;
  const action = form.getAttribute('action') || '';
  const formSays = landmark || SEARCHY.test(words(form)) || SEARCHY.test(form.getAttribute('aria-label') || '') || /search|\/sch\b|[?&](q|query|k|_nkw)=/i.test(action);
  return fieldSays || formSays;
};

/**
 * Runs inside the page. Marks interactive elements with data-dot-ref and lists them. An element that already has a
 * ref keeps it; a new one gets the tab's next unused number (`start`), so a ref the agent holds either still means
 * the same element or is gone.
 */
const SNAPSHOT_FN = ([prefix, start]: [string, number]) => {
  const SEL =
    'a[href],button,input:not([type=hidden]),textarea,select,summary,[role=button],[role=link],[role=checkbox],[role=radio],[role=tab],[role=menuitem],[role=option],[role=combobox],[role=textbox],[role=switch],[contenteditable=""],[contenteditable=true],[onclick],[tabindex]:not([tabindex="-1"])';
  const out: string[] = [];
  const clean = (s: string | null | undefined) => (s ?? '').replace(/\s+/g, ' ').trim();
  const visible = (el: Element) => {
    const r = el.getBoundingClientRect();
    if (r.width < 2 || r.height < 2) return false;
    const cs = getComputedStyle(el);
    return cs.visibility !== 'hidden' && cs.display !== 'none' && Number(cs.opacity) > 0.05;
  };
  const pointer = (el: Element | null) => !!el && getComputedStyle(el).cursor === 'pointer';

  // 1. What can be clicked or filled. Besides real controls, the "cards" and "buttons" sites build from plain <div>s
  // with a click handler (React and friends attach those out of sight): the outermost element showing a pointer
  // cursor, with a few words in it and no real control inside.
  const picked: Array<{ h: HTMLElement; clickable: boolean }> = [];
  const area = innerWidth * innerHeight;
  for (const el of Array.from(document.body?.querySelectorAll('*') ?? [])) {
    if (picked.length >= 300) break;
    const h = el as HTMLElement;
    if (h.matches(SEL)) {
      if (visible(h)) picked.push({ h, clickable: false });
      continue;
    }
    if (!pointer(h) || pointer(h.parentElement) || h.closest(SEL)) continue;
    const words = clean(h.innerText);
    if (!words || words.length > 150 || !visible(h)) continue;
    const r = h.getBoundingClientRect();
    if (r.width * r.height > area * 0.4) continue;
    if (Array.from(h.querySelectorAll(SEL)).some(visible)) continue;
    picked.push({ h, clickable: true });
  }
  // Refs: kept by elements that have one (once each: a copied node can carry its original's), new ones numbered on
  // from `start` (9998 and 9999 are for picking from a list and for the focused element). Anything no longer listed
  // loses its ref, so using it fails instead of acting on something hidden.
  const keep = new Set<Element>(picked.map((p) => p.h));
  document.querySelectorAll('[data-dot-ref]').forEach((e) => {
    if (!keep.has(e)) e.removeAttribute('data-dot-ref');
  });
  const used = new Set<string>();
  let next = start;
  for (const { h } of picked) {
    const have = h.getAttribute('data-dot-ref') || '';
    if (/^\d+$/.test(have) && have !== '9998' && have !== '9999') next = Math.max(next, Number(have) + 1);
  }
  for (const { h } of picked) {
    const have = h.getAttribute('data-dot-ref') || '';
    if (/^\d+$/.test(have) && have !== '9998' && have !== '9999' && !used.has(have)) {
      used.add(have);
      continue;
    }
    if (next === 9998 || next === 9999) next = 10000;
    h.setAttribute('data-dot-ref', String(next));
    used.add(String(next++));
  }

  /** A field's own label: aria-label, aria-labelledby or a <label> for it. */
  const directName = (h: HTMLElement): string => {
    const by = (h.getAttribute('aria-labelledby') || '')
      .split(/\s+/)
      .filter(Boolean)
      .map((id) => (document.getElementById(id) as HTMLElement | null)?.innerText ?? '')
      .join(' ');
    const labels = [...new Set(Array.from((h as HTMLInputElement).labels ?? []).map((l) => clean((l as HTMLElement).innerText)))].join(' ');
    return clean(h.getAttribute('aria-label')) || clean(by) || clean(labels);
  };

  /**
   * Where a field sits in a table with column headings: "Debit · row 2: Cash". Rows of boxes (a journal entry, an
   * order's quantities, a timesheet) usually have no labels of their own, so this is the only way to tell them apart.
   * A table without headings is just layout, and says nothing.
   */
  const cellName = (h: HTMLElement): string => {
    const cell = h.closest('td, th, [role=gridcell], [role=cell]');
    const row = cell?.parentElement;
    const table = row?.closest('table, [role=grid], [role=table], [role=treegrid]');
    if (!cell || !row || !table) return '';
    const cellsOf = (r: Element) =>
      Array.from(r.children).filter((c) => /^(TD|TH)$/.test(c.tagName) || /^(gridcell|cell|columnheader|rowheader)$/.test(c.getAttribute('role') || ''));
    const span = (c: Element) => Math.max(1, Number(c.getAttribute('colspan')) || 1);
    let col = 0;
    for (const c of cellsOf(row)) {
      if (c === cell) break;
      col += span(c);
    }
    const rows = Array.from(table.querySelectorAll('tr, [role=row]')).filter((r) => r.closest('table, [role=grid], [role=table], [role=treegrid]') === table);
    const heading = (r: Element) => {
      const cs = cellsOf(r);
      return cs.length > 1 && cs.every((c) => c.tagName === 'TH' || c.getAttribute('role') === 'columnheader') && !r.querySelector('input, select, textarea');
    };
    const head = [...rows].reverse().find((r) => r.parentElement?.tagName === 'THEAD' && r !== row) ?? rows.find((r) => r !== row && heading(r));
    let colName = '';
    if (head) {
      let k = 0;
      for (const c of cellsOf(head)) {
        if (col >= k && col < k + span(c)) {
          colName = clean((c as HTMLElement).innerText);
          break;
        }
        k += span(c);
      }
    }
    if (!colName) return '';
    // The row: its heading cell, or what its first cell says or holds (the account chosen in that row).
    const rcs = cellsOf(row);
    const rh = rcs.find((c) => c !== cell && (c.tagName === 'TH' || c.getAttribute('role') === 'rowheader'));
    let rowName = '';
    if (rh) rowName = clean((rh as HTMLElement).innerText);
    else if (rcs[0] && rcs[0] !== cell) {
      const ctl = rcs[0].querySelector('select, input, textarea') as HTMLInputElement | HTMLSelectElement | null;
      rowName = ctl
        ? ctl.tagName === 'SELECT'
          ? clean((ctl as HTMLSelectElement).selectedOptions[0]?.text)
          : clean(ctl.value)
        : clean((rcs[0] as HTMLElement).innerText);
    }
    if (/^(select|choose|--|—|-)/i.test(rowName)) rowName = '';
    const body = rows.filter((r) => r !== head && r.parentElement?.tagName !== 'THEAD' && !heading(r));
    const n = body.indexOf(row) + 1;
    return `${colName.slice(0, 40)}${n > 0 ? ` · row ${n}` : ''}${rowName ? `: ${rowName.slice(0, 40)}` : ''}`;
  };

  /** The words a person reads as a field's name: its label in any of the ways sites attach one, or the text just before it. */
  const fieldName = (h: HTMLElement): string => {
    const direct = directName(h);
    if (direct) return direct;
    const cellAt = cellName(h);
    if (cellAt) return cellAt;
    // <div class="label">VIN</div><input>: short text just before the field (or before the box it sits in).
    let near = '';
    let nearUp = 9;
    for (let p: HTMLElement | null = h, up = 0; p && up < 3 && !near; p = p.parentElement, up++) {
      let sib = p.previousElementSibling as HTMLElement | null;
      for (let k = 0; sib && k < 2; sib = sib.previousElementSibling as HTMLElement | null, k++) {
        const t = clean(sib.innerText);
        if (t && t.length <= 60 && !sib.querySelector('input, select, textarea, button')) {
          near = t;
          nearUp = up;
        }
        if (t) break;
      }
    }
    const hint = clean(h.getAttribute('placeholder')) || clean(h.getAttribute('title'));
    // A placeholder like "Start typing" says nothing on its own: put the label beside it when one sits right above.
    if (hint && near && nearUp <= 1 && !hint.toLowerCase().includes(near.toLowerCase())) return `${near} (${hint})`;
    return hint || near || clean(h.getAttribute('name')).replace(/[_-]+/g, ' ');
  };

  /** For a short answer like "Yes" or "Good": the question it answers (a legend, a group label, the heading above). */
  const questionOf = (h: HTMLElement, label: string): string => {
    const legend = clean(h.closest('fieldset')?.querySelector('legend')?.textContent);
    if (legend) return legend;
    const grp = h.closest('[role=radiogroup], [role=group], [role=listbox]');
    const g = grp && (clean(grp.getAttribute('aria-label')) || clean(document.getElementById(grp.getAttribute('aria-labelledby') || '')?.textContent));
    if (g) return g;
    // The short text just before it or the box it sits in (<div>Make</div><div class="dropdown">…), skipping its
    // sibling answers; a block with other controls in it belongs to something else.
    for (let p: HTMLElement | null = h, up = 0; p && up < 3 && p !== document.body; p = p.parentElement, up++) {
      let sib = p.previousElementSibling as HTMLElement | null;
      for (let k = 0; sib && k < 4; sib = sib.previousElementSibling as HTMLElement | null, k++) {
        if (sib.hasAttribute('data-dot-ref') || !visible(sib)) continue;
        const t = clean(sib.innerText);
        if (!t) continue;
        if (t.length <= 80 && !sib.querySelector('[data-dot-ref], input, select, textarea, button')) return t === label ? '' : t;
        break;
      }
    }
    for (let p = h.parentElement, up = 0; p && up < 5 && p !== document.body; p = p.parentElement, up++) {
      const w = document.createTreeWalker(p, NodeFilter.SHOW_TEXT);
      for (let t = w.nextNode(); t; t = w.nextNode()) {
        const s = clean(t.textContent);
        const pe = t.parentElement;
        if (!s || s.length < 3 || !pe || pe.closest('[data-dot-ref]') || !visible(pe)) continue;
        return s === label ? '' : s;
      }
    }
    return '';
  };

  // 2. One line each.
  const isField = (h: HTMLElement) => {
    const tag = h.tagName.toLowerCase();
    const role = h.getAttribute('role');
    return tag === 'input' || tag === 'textarea' || tag === 'select' || role === 'combobox' || role === 'textbox';
  };
  const labelOf = (h: HTMLElement) => {
    const type = h.getAttribute('type');
    let label = isField(h) ? fieldName(h) : '';
    if (!label) label = h.getAttribute('aria-label') || h.getAttribute('title') || h.getAttribute('alt') || '';
    if (!label && h.tagName === 'INPUT' && (type === 'checkbox' || type === 'radio')) label = fieldName(h);
    if (!label) label = h.innerText || '';
    return clean(label).slice(0, 90);
  };
  const labelsOf = picked.map((p) => labelOf(p.h));
  const timesSeen = new Map<string, number>();
  for (const l of labelsOf) timesSeen.set(l.toLowerCase(), (timesSeen.get(l.toLowerCase()) ?? 0) + 1);
  // Boxes that share one name ("Amount" in every row of a table): add where each one sits.
  picked.forEach(({ h }, i) => {
    if (!isField(h) || (timesSeen.get(labelsOf[i]!.toLowerCase()) ?? 0) < 2) return;
    const at = cellName(h);
    if (!at || labelsOf[i]!.includes(at)) return;
    // "Amount" under the heading "Amount" is just "Amount · row 2".
    labelsOf[i] = (at.toLowerCase().startsWith(labelsOf[i]!.toLowerCase()) ? at : `${labelsOf[i]} — ${at}`).slice(0, 130);
  });
  const fieldLabels: Array<[string, string]> = [];
  for (const [i, { h, clickable }] of picked.entries()) {
    const id = h.getAttribute('data-dot-ref');
    const tag = h.tagName.toLowerCase();
    const type = h.getAttribute('type');
    const role = h.getAttribute('role');
    const field = isField(h);
    const label = labelsOf[i]!;
    let val = '';
    if (tag === 'input' || tag === 'textarea') {
      const v = (h as HTMLInputElement).value || '';
      // A field Bearo filled from a saved login stays hidden even after a "show password" toggle turns it into text.
      val = type === 'password' || h.hasAttribute('data-bearo-cred') ? (v ? '••••' : '') : v.slice(0, 60);
    }
    let options = '';
    if (tag === 'select') {
      const s = h as HTMLSelectElement;
      val = s.options[s.selectedIndex]?.text ?? '';
      const all = Array.from(s.options).map((o) => clean(o.text)).filter(Boolean);
      options = ` options: ${all.slice(0, 25).join(' | ')}${all.length > 25 ? ` … (${all.length} in all)` : ''}`;
    }
    const cls = typeof h.className === 'string' ? h.className : '';
    const checked = (tag === 'input' && (type === 'checkbox' || type === 'radio') && (h as HTMLInputElement).checked) || h.getAttribute('aria-checked') === 'true';
    const selected =
      !checked && (h.getAttribute('aria-selected') === 'true' || h.getAttribute('aria-pressed') === 'true' || /(^|[\s_-])(selected|is-selected|active|is-active|checked)($|[\s_-])/i.test(cls));
    const disabled = (h as HTMLButtonElement).disabled || h.getAttribute('aria-disabled') === 'true' || /(^|[\s_-])disabled($|[\s_-])/i.test(cls);
    const required = field && ((h as HTMLInputElement).required || h.getAttribute('aria-required') === 'true');
    const invalid = h.getAttribute('aria-invalid') === 'true';
    // Which question a short answer belongs to: "Yes" alone says nothing. Fields have their own names, and a unique
    // button of a few words ("Get an instant offer") says what it is.
    const choice = type === 'radio' || type === 'checkbox' || role === 'radio' || role === 'option' || role === 'checkbox' || role === 'menuitemradio';
    const answer =
      role !== 'tab' &&
      label.length <= 30 &&
      (choice || (!field && (clickable || tag === 'button' || role === 'button') && ((timesSeen.get(label.toLowerCase()) ?? 0) > 1 || label.split(' ').length <= 2)));
    const q = answer ? questionOf(h, label).slice(0, 80) : '';
    if (field && label) fieldLabels.push([`${prefix}${id}`, label]);
    const r = h.getBoundingClientRect();
    const inView = r.top < innerHeight && r.bottom > 0;
    const href = tag === 'a' ? ` → ${(h.getAttribute('href') || '').slice(0, 80)}` : '';
    out.push(
      `[${prefix}${id}] ${clickable ? 'clickable' : role || tag}${type ? `[${type}]` : ''} "${label}"${val ? ` value="${val}"` : ''}${checked ? ' (checked)' : ''}${
        selected ? ' (selected)' : ''
      }${disabled ? ' (disabled)' : ''}${required && !val ? ' (required)' : ''}${invalid ? ' (invalid)' : ''}${q ? ` — for "${q}"` : ''}${options}${href}${inView ? '' : ' (offscreen)'}`,
    );
  }
  let text = (document.body?.innerText || '').replace(/\n{3,}/g, '\n\n').slice(0, 6000);
  // Tiles and icons that say what they mean only in a label (a game board's colors, a star rating, a status dot).
  const labeled: string[] = [];
  for (const el of Array.from(document.querySelectorAll('[role="img"][aria-label]:not(img)'))) {
    if (labeled.length >= 60) break;
    if (el.closest('[data-dot-ref]') || !visible(el)) continue;
    const l = (el.getAttribute('aria-label') || '').replace(/\s+/g, ' ').trim().slice(0, 60);
    if (l) labeled.push(l);
  }
  if (labeled.length) text += `\n\nLabeled graphics: ${labeled.join(' · ')}`;
  // A page that doesn't scroll itself usually scrolls a box in the middle (a web app's main pane).
  let inner: { y: number; h: number } | null = null;
  if (document.documentElement.scrollHeight <= innerHeight + 4) {
    for (let el = document.elementFromPoint(innerWidth / 2, innerHeight / 2); el && el !== document.body; el = el.parentElement) {
      const oy = getComputedStyle(el).overflowY;
      if (/(auto|scroll)/.test(oy) && el.scrollHeight > el.clientHeight + 4) {
        inner = { y: Math.round(el.scrollTop), h: el.scrollHeight };
        break;
      }
    }
  }
  return {
    elements: out,
    text,
    labels: fieldLabels,
    next,
    scrollY,
    scrollHeight: document.documentElement.scrollHeight,
    innerHeight,
    innerWidth,
    inner,
  };
};

export const browser = new BrowserManager();
