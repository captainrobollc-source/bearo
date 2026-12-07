import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { chromium, type BrowserContext, type CDPSession, type Download, type Frame, type Locator, type Page } from 'playwright-core';
import type { BrowserInputEvent, BrowserSession } from '@dot/shared';
import { config, env, expandHome, getProfile, paths } from '../core/config.js';
import { hub } from '../core/hub.js';
import { logger } from '../core/log.js';
import { getSettings } from '../core/settings.js';
import { AbortError, errMsg, hostOf, mimeFor, now, safeFileName, sleep, truncate, uid } from '../core/util.js';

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
  /** Files the tab downloaded that the agent hasn't been told about yet (see takeDownloads). */
  downloads?: PendingDownload[];
  /** How many downloads the tab has started, to tell when a click started one. */
  downloadCount?: number;
}

interface PendingDownload {
  name: string;
  done: Promise<void>;
  /** What to tell the agent, once it has finished (or failed). */
  line?: string;
  /** Already said to be under way. */
  told?: boolean;
}

/** Downloads bigger than this aren't kept (they'd be read into memory and copied twice). */
const MAX_DOWNLOAD_BYTES = 100 * 1024 * 1024;

const sizeLabel = (n: number) => (n >= 1024 * 1024 ? `${(n / 1024 / 1024).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1024))} KB`);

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
    this.watchDownloads(s, page);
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
    this.watchDownloads(s, page);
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
    this.watchDownloads(s, popup);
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
    let downloaded = false;
    const onDownload = (d: { suggestedFilename(): string }) => {
      download = d.suggestedFilename();
    };
    s.page.on('download', onDownload);
    try {
      await s.page.goto(u, { waitUntil: 'domcontentloaded', timeout: 45_000 });
    } catch (e) {
      const msg = e instanceof Error ? e.message : '';
      // The address is a file: it downloads (and is kept: the page summary says where), and the tab stays put.
      if (/Download is starting/i.test(msg) || (download && /ERR_ABORTED/i.test(msg))) downloaded = true;
      else {
        // A page with unsaved work answers "leave this page?"; dialogs are dismissed, so Chrome stays put
        // and the navigation fails with net::ERR_ABORTED. Say so plainly instead of failing obscurely.
        if (!/ERR_ABORTED|frame was detached/i.test(msg)) throw e;
        if (s.page.url() === before && before !== 'about:blank') {
          throw new Error(
            `The page asked to stay open (it may have unsaved changes), so the tab is still on ${before}. Finish or save what's on this page first, or ask the user before leaving it.`,
          );
        }
        // Some redirects also report ERR_ABORTED even though the page moved on.
      }
    } finally {
      s.page.off('download', onDownload);
    }
    if (!downloaded) await s.page.waitForLoadState('networkidle', { timeout: 5000 }).catch(() => undefined);
    await this.emit(s);
  }

  /** Downloads of a page the session shows: kept, and reported in the next page summary. */
  private watchDownloads(s: Session, page: Page) {
    page.on('download', (d) => this.keepDownload(s, page, d));
  }

  /**
   * A file the page downloaded (a Download button, an export, a link to a file). The browser parks it in a temporary
   * folder it deletes later, so keep it where the user and the agent can find it: Documents\Bearo Drafts\Downloads and
   * the library of the tab's profile. A test tab's downloads are reported but not kept.
   */
  private keepDownload(s: Session, page: Page, d: Download) {
    const name = safeFileName(d.suggestedFilename() || 'download', 120, 'download');
    const from = hostOf(/^https?:/i.test(d.url()) ? d.url() : page.url()) || 'the page';
    const entry: PendingDownload = { name, done: Promise.resolve() };
    s.downloadCount = (s.downloadCount ?? 0) + 1;
    (s.downloads ??= []).push(entry);
    entry.done = (async () => {
      try {
        const tmp = await d.path();
        const size = (await fs.promises.stat(tmp)).size;
        if (s.sandbox) {
          entry.line = `Downloaded “${name}” (${sizeLabel(size)}) from ${from} (a test tab, so it wasn't kept).`;
          return;
        }
        if (size > MAX_DOWNLOAD_BYTES) {
          entry.line = `“${name}” downloaded from ${from}, but at ${sizeLabel(size)} it is more than Bearo keeps (${MAX_DOWNLOAD_BYTES / 1024 / 1024} MB), so it wasn't saved. Ask the user to download it themselves if it's needed.`;
          return;
        }
        const data = await fs.promises.readFile(tmp);
        const mime = mimeFor(name);
        const [{ extractFromBuffer }, { saveMadeFile }] = await Promise.all([import('../docs/ingest.js'), import('../docs/drafts.js')]);
        // Sound, video and pictures aren't read here: transcribing or describing them costs a model call.
        const text = /^(audio|video|image)\//.test(mime) ? '' : (await extractFromBuffer(data, mime).catch(() => ({ text: '' }))).text;
        const { doc, file } = saveMadeFile({
          profileId: s.profileId,
          title: path.basename(name, path.extname(name)),
          ext: path.extname(name).slice(1) || 'bin',
          mime,
          data,
          text: truncate(text, 1_000_000),
          folder: 'Downloads',
          note: `downloaded in the browser from ${from}`,
        });
        log.info(`session ${s.id} downloaded ${name} (${sizeLabel(size)}) from ${from}`);
        entry.line = `Downloaded “${name}” (${sizeLabel(size)}) from ${from}. Saved as ${file} (document ${doc.id}): read it with fs_read, or hand it to code_run with files: ["${doc.id}"].`;
      } catch (e) {
        const why = (await d.failure().catch(() => null)) || errMsg(e);
        entry.line = `The download of “${name}” from ${from} failed: ${truncate(why, 160)}.`;
      } finally {
        // The browser keeps its copy until the tab's Chrome closes, which for Bearo may be never.
        await d.delete().catch(() => undefined);
      }
    })();
  }

  /**
   * What the tab downloaded since the agent last looked, a line each. Waits up to `waitMs` for downloads still under
   * way (an export can take a while); one still going after that is said to be under way, and reported when it ends.
   */
  async takeDownloads(s: Session, waitMs = 20_000): Promise<string[]> {
    const list = s.downloads;
    if (!list?.length) return [];
    // One already said to be under way isn't waited for again: a big file would hold up every step.
    const open = list.filter((x) => x.line === undefined && !x.told);
    if (open.length) await Promise.race([Promise.all(open.map((x) => x.done)), sleep(waitMs)]);
    const out: string[] = [];
    s.downloads = list.filter((x) => {
      if (x.line !== undefined) {
        out.push(x.line);
        return false;
      }
      if (!x.told) out.push(`“${x.name}” is still downloading; where it is saved will be said when it finishes.`);
      x.told = true;
      return true;
    });
    return out;
  }

  /**
   * After a click on something that names a file to download ("Microsoft Excel (.xlsx)", "Download PDF"): a site can
   * take a few seconds to build the file, so wait (up to `maxMs`) for the download to start. Stops early if the page
   * moves on instead.
   */
  async awaitDownload(s: Session, countBefore: number, maxMs = 8000): Promise<void> {
    const page = s.page;
    const url = page.url();
    const end = Date.now() + maxMs;
    while (Date.now() < end && (s.downloadCount ?? 0) <= countBefore && s.page === page && !page.isClosed() && page.url() === url) await sleep(200);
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
        // innerText leaves out what web components draw inside themselves: read those pages through them.
        if (r.shadow) {
          const deep = await f.evaluate(DEEP_TEXT_FN, null).catch(() => '');
          if (deep.trim()) r.text = deep.replace(/\n{3,}/g, '\n\n').slice(0, 6000) + r.graphics;
        }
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
  async enterText(s: Session, ref: string, text: string, opts: { commit?: boolean } = {}): Promise<Typed> {
    const loc = await this.need(s, ref);
    const info = await loc.evaluate(FIELD_INFO_FN);
    // Say at once why a field can't take text, rather than wait for a timeout that says nothing.
    if (info.stuck) throw new Error(`Can't type into ${ref}: ${info.stuck}.`);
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
      return this.afterTyping(loc, want, info.listy, false);
    }
    let filled = true;
    await loc.fill(want, { timeout: 8000 }).catch((e: unknown) => {
      // A field that won't take the value in one go (a date or number box given another format): type it instead.
      if (!/cannot type|malformed value|not an <input>/i.test(String(e))) throw e;
      filled = false;
    });
    const commit = opts.commit !== false;
    if (filled && sameText(await read(), want)) return this.afterTyping(loc, want, info.listy, commit);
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
    // Typed key by key, a line break would be the Enter key, which can send the form or the message: line breaks go
    // in as text instead.
    // A one-line box can't hold a line break at all, and inserting one into it submits its form: there they're dropped.
    const oneLine = await loc.evaluate((el) => el.tagName === 'INPUT').catch(() => true);
    if (want)
      for (const [i, line] of want.split(/\r\n|\r|\n/).entries()) {
        if (i && !oneLine) await s.page.keyboard.insertText('\n');
        if (line) await loc.pressSequentially(line, { delay: 25, timeout: 15_000 });
      }
    return this.afterTyping(loc, want, info.listy, commit);
  }

  /**
   * After typing: let the field take it (leave the field, as a person moving on would: many sites format, check or
   * only save a value then), or, for a box that suggests as you type, give its suggestions a moment to show. Then read
   * what it holds, whether the page flags it, and the suggestions it shows.
   */
  private async afterTyping(loc: Locator, want: string, listy: boolean, commit: boolean): Promise<Typed> {
    if (listy) await sleep(450);
    else if (commit) {
      await loc.evaluate((el) => (el as HTMLElement).blur()).catch(() => undefined);
      await sleep(150);
    }
    const r = await loc.evaluate(AFTER_TYPING_FN, listy).catch(() => null);
    // The page replaced the field as it took the value: nothing to compare.
    if (!r) return { value: want, same: true };
    return { value: r.value, same: sameText(r.value, want), ...(r.invalid ? { invalid: r.invalid } : {}), ...(r.suggestions.length ? { suggestions: r.suggestions } : {}) };
  }

  /**
   * Why an element can't be clicked or filled (a click or fill that timed out says nothing useful): disabled,
   * read-only, hidden, or something on top of it (a cookie banner, a dialog, a tooltip). '' when nothing is found.
   */
  async whyStuck(s: Session, ref: string): Promise<string> {
    let loc: Locator;
    try {
      loc = this.locator(s, ref);
    } catch (e) {
      return e instanceof Error ? e.message : String(e);
    }
    if (!(await loc.count().catch(() => 0))) return 'it is no longer on the page (take a new snapshot)';
    return loc
      .evaluate((el) => {
        const h = el as HTMLInputElement;
        const clean = (x: string | null | undefined) => (x ?? '').replace(/\s+/g, ' ').trim();
        if (h.disabled || h.closest('fieldset[disabled]') || h.getAttribute('aria-disabled') === 'true') return 'it is disabled (the page may want something else filled in or chosen first)';
        if (/^(INPUT|TEXTAREA)$/.test(h.tagName) && (h.readOnly || h.getAttribute('aria-readonly') === 'true')) return 'it is read-only (the page fills it in itself, or it opens a picker when clicked)';
        const cs = getComputedStyle(h);
        let r = h.getBoundingClientRect();
        if (r.width < 1 || r.height < 1 || cs.visibility === 'hidden' || cs.display === 'none') return 'it is hidden right now (it may show after another step)';
        if (r.bottom < 0 || r.top > innerHeight || r.right < 0 || r.left > innerWidth) {
          h.scrollIntoView({ block: 'center', inline: 'center' });
          r = h.getBoundingClientRect();
        }
        // Inside a web component the page only sees the component itself: ask the component what's at that point.
        const root = h.getRootNode() as Document | ShadowRoot;
        const top = (typeof root.elementFromPoint === 'function' ? root : document).elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
        if (top && top !== h && !h.contains(top) && !top.contains(h)) {
          const box = top.closest('dialog, [role=dialog], [role=alertdialog], [aria-modal=true], [class*=modal], [class*=overlay], [class*=banner], [class*=cookie], [id*=cookie], [class*=popup], [class*=tooltip]') ?? top;
          const t = clean((box as HTMLElement).innerText).slice(0, 90);
          return `something is covering it${t ? `: “${t}”` : ''} (close or answer that first)`;
        }
        return '';
      })
      .catch(() => '');
  }

  /**
   * Click a ref, and say when the click didn't reach it. A page that moves as it is clicked (a video or an ad
   * finishing loading above a button) can put something else under the pointer between aiming and pressing: the
   * press then lands on that instead, and the page read afterwards looks as if the button had been pressed.
   * Returns what went wrong for the agent, or null when the press reached the element (or the click loaded a page).
   */
  async clickChecked(s: Session, loc: Locator, ref: string, timeout: number): Promise<string | null> {
    const handle = await loc.elementHandle({ timeout: 2000 }).catch(() => null);
    const frame = handle ? await handle.ownerFrame().catch(() => null) : null;
    // Watch, in the element's own document, what the first press of this click actually lands on.
    const armed = handle
      ? await handle
          .evaluate((el) => {
            if (el.tagName === 'IFRAME' || el.tagName === 'FRAME') return false;
            const w = window as unknown as { __dotHit?: string | null; __dotHitOff?: () => void };
            // One watch at a time: an earlier click's watch would judge this click against its own element.
            w.__dotHitOff?.();
            w.__dotHit = null;
            const types = ['pointerdown', 'mousedown', 'click'];
            const on = (ev: Event) => {
              if (w.__dotHit === '') return;
              const path = ev.composedPath();
              const t = path[0] as HTMLElement | undefined;
              const label = (t?.closest?.('label') ?? null) as HTMLLabelElement | null;
              const reached = path.includes(el) || (!!label && (label.control === el || label.contains(el)));
              const said = (t?.getAttribute?.('aria-label') || t?.innerText || t?.getAttribute?.('title') || '').replace(/\s+/g, ' ').trim();
              // A press that reached it counts even after one that didn't (Playwright holds back a press that lands on
              // the wrong thing and tries again).
              if (reached) w.__dotHit = '';
              else if (w.__dotHit === null) w.__dotHit = said.slice(0, 60) || `a ${t?.tagName?.toLowerCase() || 'part of the page'}`;
            };
            const off = () => {
              types.forEach((type) => window.removeEventListener(type, on, { capture: true }));
              if (w.__dotHitOff === off) w.__dotHitOff = undefined;
            };
            w.__dotHitOff = off;
            for (const type of types) window.addEventListener(type, on, { capture: true });
            setTimeout(off, 15_000);
            return true;
          })
          .catch(() => false)
      : false;
    await handle?.dispose().catch(() => undefined);
    const url = s.page.url();
    await loc.click({ timeout });
    if (!armed || !frame || frame.isDetached() || s.page.url() !== url) return null;
    // undefined: the frame holds a new document now, so the click loaded something.
    const hit = await frame
      .evaluate(() => {
        const w = window as unknown as { __dotHit?: string | null; __dotHitOff?: () => void };
        w.__dotHitOff?.();
        return w.__dotHit;
      })
      .catch(() => undefined);
    if (hit === undefined || hit === '') return null;
    if (hit === null)
      return `the click may not have reached ${ref}: nothing on its page felt it, so it most likely landed on an embedded frame over it (a video, an ad) or the page moved as it was clicked. Look at the page and click ${ref} again if nothing happened`;
    return `the click landed on “${hit}”, not on ${ref} (the page moved as it was clicked), so ${ref} was most likely not pressed. Look at the page, then click ${ref} again`;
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
    // "body" or "html" means the whole page, and the whole page includes its frames.
    if (selector && /^\s*(html|body|html\s*>?\s*body)\s*$/i.test(selector)) selector = undefined;
    const parts: string[] = [];
    for (const { f, n } of this.liveFrames(s)) {
      try {
        if (selector) {
          const h = await f.$(selector);
          if (!h) continue;
          const inner = await h.contentFrame().catch(() => null);
          const t = inner
            ? await inner.evaluate(DEEP_TEXT_FN, null)
            : await h.evaluate(DEEP_TEXT_FN);
          await h.dispose().catch(() => undefined);
          return t;
        }
        const t = await f.evaluate(DEEP_TEXT_FN, null);
        if (n === 0) parts.push(t);
        else if (t.trim().length >= 40 && !AD_HOST.test(hostOf(f.url()))) parts.push(`\n\n— frame ${n} (${hostOf(f.url()) || 'embedded'}) —\n${t}`);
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
      // closest() stops at a web component's edge, but a form-associated component (a Submit or Next inside it) sends
      // the form it sits in: look past each edge, and note when one of those components was crossed.
      const formAssociated = (e: Element) => !!(customElements.get(e.localName) as unknown as { formAssociated?: boolean } | undefined)?.formAssociated;
      let form: HTMLFormElement | null = h.closest('form');
      let viaComponent = false;
      for (let e: Element = h; !form; ) {
        const host = (e.getRootNode() as ShadowRoot).host as Element | undefined;
        if (!host) break;
        if (formAssociated(host)) viaComponent = true;
        form = host.closest('form');
        e = host;
      }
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
      const home = h.getRootNode() as Document | ShadowRoot;
      for (const id of (h.getAttribute('aria-labelledby') || '').split(/\s+/).filter(Boolean)) parts.push(clean(((home.getElementById?.(id) ?? document.getElementById(id)) as HTMLElement | null)?.innerText));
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
      const nativeToggle =
        (tag === 'input' && (type === 'checkbox' || type === 'radio')) ||
        (tag === 'label' && /^(checkbox|radio)$/.test(((h as HTMLLabelElement).control as HTMLInputElement | null)?.type || ''));
      const toggle = nativeToggle || /^(checkbox|radio|switch|menuitemcheckbox|menuitemradio)$/.test(h.getAttribute('role') || '');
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
        isSubmit:
          type === 'submit' ||
          (tag === 'button' && !!h.closest('form') && (type === '' || type === 'submit')) ||
          (viaComponent && ((tag === 'button' && type !== 'button' && type !== 'reset') || h.getAttribute('role') === 'button')),
        /** A checkbox, radio button or switch (or the label of one). */
        toggle,
        /**
         * A toggle that only ticks or picks and sends nothing by itself: a real checkbox or radio button (or its label).
         * A switch acts at once as often as not ("Publish site"), in a form or not, and a <button role=switch> in a form
         * is its submit button, so neither gets this pass.
         */
        quietToggle: nativeToggle,
        isFile: tag === 'input' && type === 'file',
        isPassword: tag === 'input' && type === 'password',
        href: tag === 'a' ? (h as HTMLAnchorElement).href : null,
      };
    }).then(async (d) => ({ ...d, isSearch: await loc.evaluate(SEARCH_FIELD_FN).catch(() => false) }));
  }

  /**
   * A "value" given for a radio button or checkbox, which can't be typed into: which ref to click for it, if any.
   * Radio: the option in the same group whose label or value says `value` (or this one for "yes"/"true", or the Nth
   * for a number that names no option). Checkbox: this one, when clicking it gets to the state `value` asks for.
   * Null when this ref isn't a radio button or checkbox.
   */
  async toggleTarget(
    s: Session,
    ref: string,
    value: string,
  ): Promise<{ kind: 'radio' | 'checkbox'; target: string | null; already: boolean; label: string; options: string[]; ticks?: boolean } | null> {
    const loc = await this.need(s, ref);
    const prefix = String(ref).includes(':') ? `${String(ref).split(':')[0]}:` : '';
    const r = await loc.evaluate((el: Element, want: string) => {
      const role = el.getAttribute('role') || '';
      const input = el.tagName === 'INPUT' ? (el as HTMLInputElement) : null;
      const kind = input && /^(radio|checkbox)$/i.test(input.type) ? (input.type.toLowerCase() as 'radio' | 'checkbox') : /^(menuitem)?radio$/.test(role) ? 'radio' : /^(checkbox|switch|menuitemcheckbox)$/.test(role) ? 'checkbox' : null;
      if (!kind) return null;
      const clean = (t: string | null | undefined) => (t ?? '').replace(/\s+/g, ' ').trim();
      const labelOf = (e: Element) => {
        const i = e as HTMLInputElement;
        const parts = [clean(e.getAttribute('aria-label')), ...Array.from(i.labels ?? []).map((l) => clean((l as HTMLElement).innerText))];
        const home = e.getRootNode() as Document | ShadowRoot;
        for (const id of (e.getAttribute('aria-labelledby') || '').split(/\s+/).filter(Boolean)) parts.push(clean((home.getElementById?.(id) ?? document.getElementById(id))?.textContent));
        if (e.tagName !== 'INPUT') parts.push(clean((e as HTMLElement).innerText));
        if (!parts.some(Boolean)) parts.push(clean((e.closest('label') as HTMLElement | null)?.innerText));
        return parts.find(Boolean) ?? '';
      };
      const isOn = (e: Element) => (e.tagName === 'INPUT' ? (e as HTMLInputElement).checked : e.getAttribute('aria-checked') === 'true');
      // The option's own [ref] from the snapshot, so its click gets the usual checks (one it didn't list gets a spare).
      const refOf = (e: Element | null) => {
        if (!e) return null;
        const have = e.getAttribute('data-dot-ref');
        if (have) return have;
        const unmark = (r: Document | ShadowRoot): void =>
          r.querySelectorAll('*').forEach((x) => {
            if (x.getAttribute('data-dot-ref') === '9997') x.removeAttribute('data-dot-ref');
            if (x.shadowRoot) unmark(x.shadowRoot);
          });
        unmark(document);
        e.setAttribute('data-dot-ref', '9997');
        return '9997';
      };
      const w = clean(want).toLowerCase();
      const YES = /^(true|yes|on|checked|check|tick|ticked|selected|select|x|✓|✔)$/i;
      const NO = /^(false|no|off|unchecked|uncheck|untick|unticked|clear|none|deselect)$/i;
      const self = { label: labelOf(el), value: (input?.value ?? '').toLowerCase() };
      const mine = (lbl: string, val: string) => !!w && (lbl.toLowerCase() === w || (!!val && val === w));
      if (kind === 'checkbox') {
        const on = isOn(el);
        const wantOn = YES.test(w) || w === '1' || mine(self.label, self.value) ? true : NO.test(w) || w === '0' ? false : null;
        if (wantOn === null) return { kind, target: null as string | null, already: false, label: self.label, options: [] as string[] };
        return { kind, target: wantOn === on ? null : refOf(el), already: wantOn === on, label: self.label, options: [] as string[], ticks: wantOn };
      }
      // The radio group: same name in the same form, or the same role="radiogroup".
      let group: Element[] = [el];
      if (input?.name) group = Array.from((input.form ?? (input.getRootNode() as Document | ShadowRoot)).querySelectorAll(`input[type=radio]`)).filter((x) => (x as HTMLInputElement).name === input.name);
      else {
        const g = el.closest('[role=radiogroup]');
        if (g) group = Array.from(g.querySelectorAll('[role=radio], input[type=radio]'));
      }
      const opts = group.map((e) => ({ e, label: labelOf(e), value: (e.tagName === 'INPUT' ? (e as HTMLInputElement).value : '').toLowerCase() }));
      const n = /^\d{1,2}$/.test(w) ? Number(w) : 0;
      const pick =
        opts.find((o) => mine(o.label, o.value)) ??
        (YES.test(w) ? opts.find((o) => o.e === el) : undefined) ??
        opts.find((o) => !!w && w.length > 2 && o.label.toLowerCase().includes(w)) ??
        (n >= 1 && n <= opts.length ? opts[n - 1] : undefined);
      const on = !!pick && isOn(pick.e);
      return { kind, target: pick && !on ? refOf(pick.e) : null, already: on, label: pick?.label ?? self.label, options: opts.map((o) => o.label || o.value).slice(0, 12) };
    }, value);
    if (!r) return null;
    return { ...r, target: r.target ? `${prefix}${r.target}` : null };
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
    /**
     * Says why an entry must not be clicked from here ("Delete account" in an actions menu, an "OK" that confirms a
     * deletion), or null. Given the entry's ref, to check it as a click would be.
     */
    refuse?: (label: string, kind: string, ref: string) => string | null | Promise<string | null>,
  ): Promise<{ chosen: string | null; seen: string[]; shows?: string; refused?: string; textbox?: boolean }> {
    const loc = await this.need(s, ref);
    const { tag, textbox, secret } = await loc
      .evaluate((el) => {
        const tag = el.tagName.toLowerCase();
        const secret = (tag === 'input' && (el as HTMLInputElement).type.toLowerCase() === 'password') || el.hasAttribute('data-bearo-cred');
        // A plain text box: no list role, no suggestions it says it shows.
        const listy =
          /combobox|listbox|searchbox/.test(el.getAttribute('role') || '') ||
          el.hasAttribute('aria-autocomplete') ||
          el.hasAttribute('aria-haspopup') ||
          el.hasAttribute('aria-expanded') ||
          el.hasAttribute('list') ||
          /autocomplete|typeahead|combo|select|search|suggest/i.test(`${typeof (el as HTMLElement).className === 'string' ? (el as HTMLElement).className : ''} ${el.id}`);
        return { tag, textbox: (tag === 'input' || tag === 'textarea') && !listy, secret };
      })
      .catch(() => ({ tag: '', textbox: false, secret: false }));
    // Picking types the option into a box first: never into a password box.
    if (secret) throw new Error('Refusing to type into a password field. Use browser_fill_credential.');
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
        // The list the box says it opens (aria-controls / aria-owns, or a <datalist>).
        const root = trigger.getRootNode() as Document | ShadowRoot;
        const controlled = ['aria-controls', 'aria-owns', 'list']
          .flatMap((a) => (trigger.getAttribute(a) || '').split(/\s+/))
          .filter(Boolean)
          .map((id) => root.getElementById?.(id) ?? document.getElementById(id))
          .filter((x): x is HTMLElement => !!x);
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
          // A button or link outside any list (a dialog's OK, a Send, a form's Continue) is never a list entry.
          const inList =
            controlled.some((c) => c.contains(el)) || !!el.closest('[role=listbox], [role=menu], [role=menubar], [role=tree], [role=option], [role=menuitem], ul, ol, datalist');
          if (!inList && el.closest('button, a[href], input, textarea, select, [role=button], [role=link], [role=switch], [role=checkbox], [role=tab]')) continue;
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
        const unmark = (r: Document | ShadowRoot): void =>
          r.querySelectorAll('*').forEach((x) => {
            if (x.getAttribute('data-dot-ref') === '9998') x.removeAttribute('data-dot-ref');
            if (x.shadowRoot) unmark(x.shadowRoot);
          });
        unmark(document);
        best.setAttribute('data-dot-ref', '9998');
        const b = best as HTMLElement;
        // An entry that is really a button or link (an actions menu's "Delete") does something when clicked.
        const act = b.closest('button, a[href], [role=menuitem], [role=menuitemradio], [role=button], [role=link]');
        const kind = b.getAttribute('role') || (act ? act.getAttribute('role') || act.tagName.toLowerCase() : b.tagName.toLowerCase());
        return { label: clean(b.innerText), seen, opened: appeared.length > 0, kind };
      }, want)
      .catch(() => ({ label: null as string | null, seen: [] as string[], opened: false, kind: '' }));
    const no = found.label ? await refuse?.(found.label, found.kind, `${prefix}9998`) : null;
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

  /**
   * A cell of a table or grid on the page (in any frame) by its row and column: a row number (1 = the first row under
   * the headers) or words in the row, and a column header or number. The cell is marked for the steps that follow, and
   * the box in it gets a [ref] if it has none.
   */
  async findCell(s: Session, row: string, column: string, table?: string): Promise<FoundCell> {
    const problems: string[] = [];
    for (const { f, n } of this.liveFrames(s)) {
      const q: GridQuery = { mode: 'find', row, column, table, start: s.nextRef ?? 1 };
      const r = await f.evaluate(GRID_FN, q).catch(() => null);
      if (!r) continue;
      if (r.next) s.nextRef = Math.max(s.nextRef ?? 1, r.next);
      if (r.cell) {
        const boxRef = r.cell.ref ? `${n === 0 ? '' : `${n}:`}${r.cell.ref}` : null;
        if (boxRef) (s.labels ??= new Map()).set(boxRef, cellName(r.cell));
        return { ...r.cell, frame: n, boxRef };
      }
      if (r.problem && r.problem !== NO_GRIDS) problems.push(n === 0 ? r.problem : `In frame ${n}: ${r.problem}`);
    }
    throw new Error(problems.join('\n') || `${NO_GRIDS} If the boxes are laid out without one, fill them by [ref] with browser_type or browser_fill_form.`);
  }

  /**
   * A cell that shows only text until it's clicked (many grids put a box in it only while it is being edited): click
   * it, then double-click it, until a box has focus. Returns that box's ref, or null if none opened.
   */
  async openCellEditor(s: Session, c: FoundCell): Promise<string | null> {
    const frame = s.frames[c.frame];
    if (!frame || frame.isDetached()) return null;
    const target = frame.locator('[data-dot-cell="1"]').first();
    for (const how of ['click', 'dblclick'] as const) {
      const done = await (how === 'click' ? target.click({ timeout: 8000 }) : target.dblclick({ timeout: 8000 })).then(
        () => true,
        () => false,
      );
      if (!done) return null;
      await sleep(250);
      const r = await frame.evaluate(MARK_EDITOR_FN, s.nextRef ?? 1).catch(() => null);
      if (!r) continue;
      s.nextRef = Math.max(s.nextRef ?? 1, r.next);
      const ref = `${c.frame === 0 ? '' : `${c.frame}:`}${r.ref}`;
      (s.labels ??= new Map()).set(ref, cellName(c));
      return ref;
    }
    return null;
  }

  /** What a cell found earlier shows now (by its position: the words that found it may be what changed). */
  async readCell(s: Session, c: FoundCell): Promise<GridCell | null> {
    const frame = s.frames[c.frame];
    if (!frame || frame.isDetached()) return null;
    // By its box when it has one (a grid that re-sorts as it takes a value moves it), else by position.
    const q: GridQuery = { mode: 'cell', table: c.table, row: c.row, column: c.column, ref: c.boxRef ? c.boxRef.replace(/^\d+:/, '') : null };
    const r = await frame.evaluate(GRID_FN, q).catch(() => null);
    return r?.cell ?? null;
  }

  /** The page's tables and grids as rows under their headers, with what each cell shows (the values in boxes too). */
  async readTables(s: Session, table?: string, maxRows = 60): Promise<string> {
    const parts: string[] = [];
    for (const { f, n } of this.liveFrames(s)) {
      const q: GridQuery = { mode: 'read', table, maxRows };
      const r = await f.evaluate(GRID_FN, q).catch(() => null);
      if (r?.text) parts.push(n === 0 ? r.text : `— frame ${n} (${hostOf(f.url()) || 'embedded'}) —\n${r.text}`);
    }
    return parts.join('\n\n');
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
    const handle = await s.page.evaluateHandle(() => {
      let a = document.activeElement;
      while (a?.shadowRoot?.activeElement) a = a.shadowRoot.activeElement;
      return a;
    });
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
        // Focus inside a web component shows on the component; the field or button that has it is inside.
        let el = document.activeElement as HTMLElement | null;
        while (el?.shadowRoot?.activeElement) el = el.shadowRoot.activeElement as HTMLElement;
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
        let el = document.activeElement;
        while (el?.shadowRoot?.activeElement) el = el.shadowRoot.activeElement;
        if (!el || el === document.body || el === document.documentElement) return null;
        const have = el.getAttribute('data-dot-ref');
        if (have && /^\d+$/.test(have)) return have;
        const unmark = (r: Document | ShadowRoot): void =>
          r.querySelectorAll('*').forEach((x) => {
            if (x.getAttribute('data-dot-ref') === '9999') x.removeAttribute('data-dot-ref');
            if (x.shadowRoot) unmark(x.shadowRoot);
          });
        unmark(document);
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
    return (await s.page.evaluate(DEEP_TEXT_FN, null).catch(() => '')).replace(/\s+/g, ' ').slice(0, max);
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

/** What a field holds after typing, and what the page said about it. */
/** A cell of a table or grid, found by row and column (numbers are 1-based; `table` counts within its frame). */
export interface GridCell {
  table: number;
  row: number;
  column: number;
  /** The row's own name (its first cell), and the column's header. */
  rowName: string;
  colName: string;
  /** What the cell shows: its box's value, or its text. */
  shows: string;
  /** The ref number of its box (without a frame prefix), when it has one. */
  ref: string | null;
  /** The page flags it: its error message, or a plain note. */
  invalid: string;
  /**
   * A cell with no box but a button, link or switch ("Delete", "Edit", a checkbox): its words. Clicking it would do
   * something, so it is never clicked to open an editor.
   */
  action: string;
}

export interface FoundCell extends GridCell {
  /** The frame it is in (0: the page itself). */
  frame: number;
  /** The full ref of its box ("2:14" in a frame), or null when it shows only text until clicked. */
  boxRef: string | null;
}

type GridQuery =
  | { mode: 'find'; row: string; column: string; table?: string; start: number }
  | { mode: 'cell'; table: number; row: number; column: number; ref?: string | null }
  | { mode: 'read'; table?: string; maxRows: number };

interface GridAnswer {
  cell?: GridCell;
  next?: number;
  problem?: string;
  /** Read mode: the tables as text, one line per row. */
  text?: string;
}

/** "row 2 (Cash) · Debit": a cell in words. */
export function cellName(c: GridCell): string {
  return `row ${c.row}${c.rowName ? ` (${c.rowName.slice(0, 40)})` : ''} · ${c.colName.slice(0, 40) || `column ${c.column}`}`;
}

export interface Typed {
  value: string;
  /** The value is what was typed, allowing for formatting (see sameText). */
  same: boolean;
  /** The page flags the field: its error message, or a plain note. */
  invalid?: string;
  /** Suggestions a typeahead box shows for what was typed. */
  suggestions?: string[];
}

/** Runs inside the page. Whether a field can take text, what kind it is, and whether it suggests as you type. */
const FIELD_INFO_FN = (el: Element) => {
  const h = el as HTMLInputElement;
  const tag = h.tagName;
  const type = (h.type || '').toLowerCase();
  const cls = typeof h.className === 'string' ? h.className : '';
  let stuck = '';
  if (h.disabled || h.closest('fieldset[disabled]') || h.getAttribute('aria-disabled') === 'true') stuck = 'it is disabled (the page may want something else filled in or chosen first)';
  else if (/^(INPUT|TEXTAREA)$/.test(tag) && (h.readOnly || h.getAttribute('aria-readonly') === 'true'))
    stuck = 'it is read-only (the page fills it in itself, or it opens a picker when clicked)';
  const listy =
    /combobox|searchbox/.test(h.getAttribute('role') || '') ||
    h.hasAttribute('aria-autocomplete') ||
    h.hasAttribute('aria-haspopup') ||
    h.hasAttribute('list') ||
    h.hasAttribute('aria-expanded') ||
    type === 'search' ||
    /autocomplete|typeahead|combo|suggest/i.test(`${cls} ${h.id}`);
  return { editable: h.isContentEditable && !/^(INPUT|TEXTAREA)$/.test(tag), type, stuck, listy };
};

/** Runs inside the page, after typing: the field's value, the page's complaint about it, and any suggestions shown. */
const AFTER_TYPING_FN = (el: Element, listy: boolean) => {
  const f = el as HTMLInputElement;
  const clean = (x: string | null | undefined) => (x ?? '').replace(/\s+/g, ' ').trim();
  const visible = (e: Element) => {
    const r = e.getBoundingClientRect();
    const cs = getComputedStyle(e);
    return r.width > 1 && r.height > 1 && cs.visibility !== 'hidden' && cs.display !== 'none';
  };
  const value = String((/^(INPUT|TEXTAREA|SELECT)$/.test(f.tagName) ? f.value : f.innerText) ?? '');
  const cls = (e: Element) => (typeof (e as HTMLElement).className === 'string' ? (e as HTMLElement).className : '');
  let invalid = '';
  const flagged =
    f.getAttribute('aria-invalid') === 'true' ||
    /(^|[\s_-])(is-)?(invalid|error|has-error)($|[\s_-])/i.test(cls(f)) ||
    (!!f.willValidate && !!f.validity && !f.validity.valid && value !== '');
  if (flagged) {
    for (const id of `${f.getAttribute('aria-errormessage') || ''} ${f.getAttribute('aria-describedby') || ''}`.split(/\s+/).filter(Boolean)) {
      const e = (f.getRootNode() as Document | ShadowRoot).getElementById?.(id) ?? document.getElementById(id);
      if (e && visible(e) && clean(e.innerText)) {
        invalid = clean(e.innerText);
        break;
      }
    }
    // A message shown beside the field, in the box around it.
    for (let p = f.parentElement, up = 0; p && up < 3 && !invalid; p = p.parentElement, up++) {
      for (const e of Array.from(p.querySelectorAll('[role=alert], [aria-live], [class*=error], [class*=Error], [class*=invalid], [class*=feedback]'))) {
        if (e === f || e.contains(f) || e.querySelector('input, select, textarea') || !visible(e)) continue;
        const t = clean((e as HTMLElement).innerText);
        if (t && t.length <= 140) {
          invalid = t;
          break;
        }
      }
    }
    if (!invalid) invalid = clean(f.validationMessage) || 'the page marks it as not valid';
  }
  const suggestions: string[] = [];
  if (listy) {
    const ids = `${f.getAttribute('aria-controls') || ''} ${f.getAttribute('aria-owns') || ''}`.split(/\s+/).filter(Boolean);
    const boxes = ids.map((id) => (f.getRootNode() as Document | ShadowRoot).getElementById?.(id) ?? document.getElementById(id)).filter((b): b is HTMLElement => !!b);
    for (const b of boxes.length ? boxes : [document.body]) {
      for (const o of Array.from(b.querySelectorAll('[role=option], .pac-item'))) {
        if (suggestions.length >= 6) break;
        const t = clean((o as HTMLElement).innerText);
        if (t && t.length <= 100 && visible(o) && !suggestions.includes(t)) suggestions.push(t);
      }
    }
  }
  return { value, invalid: invalid.slice(0, 160), suggestions };
};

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
  // Only fields a person can see and fill count: Google's search form carries a hidden <textarea name="csi"> (and
  // zero-size or invisible helper boxes), and a hidden field holds the page's own data, not anything typed.
  const others = Array.from(form.querySelectorAll('input, textarea')).filter(
    (f) => f !== el && (f.getAttribute('type') || '').toLowerCase() !== 'hidden' && (f as HTMLElement).getClientRects().length > 0,
  );
  // Anything personal counts however it's drawn.
  if (others.some((f) => ['password', 'email', 'tel', 'file'].includes((f.getAttribute('type') || '').toLowerCase()))) return false;
  const shown = (f: Element) => {
    const r = f.getBoundingClientRect();
    const cs = getComputedStyle(f);
    return r.width > 2 && r.height > 2 && cs.visibility !== 'hidden' && Number(cs.opacity) > 0.05 && f.getAttribute('aria-hidden') !== 'true';
  };
  // Another box that is itself a search box (a second search field, an "ask a follow-up" box) doesn't make it a message form.
  const searchish = (f: Element) => /^(combobox|searchbox)$/.test(f.getAttribute('role') || '') || (f.getAttribute('type') || '').toLowerCase() === 'search' || NAME.test(f.getAttribute('name') || '') || SEARCHY.test(words(f));
  const fillable = others.filter((f) => shown(f) && !searchish(f));
  if (fillable.some((f) => f.tagName === 'TEXTAREA')) return false;
  const visibleText = fillable.filter((f) => ['', 'text', 'number', 'url'].includes((f.getAttribute('type') || '').toLowerCase()));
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
/**
 * Runs inside the page. The text a person sees in `root` (the page by default), including what web components draw
 * inside themselves (their shadow DOM), which innerText leaves out. Without any, it is just innerText.
 */
const DEEP_TEXT_FN = (root: Element | null): string => {
  const top = root ?? document.body;
  if (!top) return '';
  // Something that isn't drawn (a hidden frame's page, a hidden box) gives its raw source as innerText, scripts and all:
  // a hidden page shows nothing, and a hidden box asked for by name gives its words without them.
  if (!top.getClientRects().length && getComputedStyle(top).display !== 'contents') {
    if (!root) return '';
    const copy = top.cloneNode(true) as Element;
    for (const x of Array.from(copy.querySelectorAll('script,style,noscript,template,link,meta'))) x.remove();
    return (copy.textContent ?? '').replace(/[ \t]+/g, ' ').replace(/\s*\n\s*/g, '\n').trim();
  }
  // The components in it (open shadow roots, at any depth), and every element on the way down to one.
  const hosts: Element[] = [];
  const find = (r: Element | ShadowRoot) => {
    for (const el of Array.from(r.querySelectorAll('*'))) {
      if (!el.shadowRoot) continue;
      hosts.push(el);
      find(el.shadowRoot);
    }
  };
  if (top.shadowRoot) {
    hosts.push(top);
    find(top.shadowRoot);
  }
  find(top);
  if (!hosts.length) return (top as HTMLElement).innerText ?? top.textContent ?? '';
  const onPath = new Set<Element>();
  const up = (from: Element) => {
    for (let e: Element | null = from; e && !onPath.has(e); e = e === top ? null : (e.parentElement ?? ((e.getRootNode() as ShadowRoot).host || null))) onPath.add(e);
  };
  for (const h of hosts) up(h);
  // A component's slots show the page's own content inside it, which innerText of the box around a slot leaves out.
  for (const h of hosts) for (const sl of Array.from(h.shadowRoot!.querySelectorAll('slot'))) up(sl);
  // Off the path, innerText as usual; on it, a walk through each component's own content and the slots it shows.
  const textOf = (n: Node): string => {
    if (n.nodeType === Node.TEXT_NODE) return (n.textContent ?? '').replace(/\s+/g, ' ');
    if (n.nodeType !== Node.ELEMENT_NODE) return '';
    const el = n as HTMLElement;
    if (/^(STYLE|SCRIPT|TEMPLATE|NOSCRIPT|LINK|META|TITLE)$/.test(el.tagName)) return '';
    if (el.tagName === 'BR') return '\n';
    const cs = getComputedStyle(el);
    if (cs.display === 'none') return '';
    const block = cs.display !== 'contents' && !cs.display.startsWith('inline');
    let inner: string;
    if (!onPath.has(el) && el.tagName !== 'SLOT') inner = cs.visibility === 'hidden' ? '' : (el.innerText ?? '');
    else {
      const slotted = el.tagName === 'SLOT' ? (el as HTMLSlotElement).assignedNodes({ flatten: true }) : [];
      const kids: Node[] = el.shadowRoot ? Array.from(el.shadowRoot.childNodes) : slotted.length ? slotted : Array.from(el.childNodes);
      inner = kids.map(textOf).join('');
    }
    return block ? `\n${inner}\n` : inner;
  };
  return textOf(top)
    .replace(/[ \t]*\n[ \t]*/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
};

const NO_GRIDS = 'There are no tables or grids on this page.';

/**
 * Runs inside the page. Its tables and grids (HTML tables, and role=grid / treegrid / table), read as rows of cells
 * under their column headers. "find" marks one cell (by a row number or words in the row, and a column header or
 * number) and gives its box a ref if it has none; "cell" reads one cell by position; "read" gives whole tables, the
 * values typed into their boxes included (innerText leaves those out).
 */
const GRID_FN = (q: GridQuery): GridAnswer => {
  const NONE = 'There are no tables or grids on this page.';
  const clean = (x: string | null | undefined) => (x ?? '').replace(/\s+/g, ' ').trim();
  const norm = (x: string | null | undefined) => clean(x).toLowerCase();
  const visible = (el: Element) => {
    const r = el.getBoundingClientRect();
    if (r.width < 1 || r.height < 1) return false;
    const cs = getComputedStyle(el);
    return cs.visibility !== 'hidden' && cs.display !== 'none';
  };
  const BOX =
    'input:not([type=hidden]):not([type=checkbox]):not([type=radio]):not([type=button]):not([type=submit]):not([type=reset]):not([type=image]):not([type=file]),textarea,select,[contenteditable=""],[contenteditable="true"],[role=textbox],[role=combobox],[role=spinbutton]';
  const boxOf = (cell: Element): Element | null => (cell.matches(BOX) ? cell : (Array.from(cell.querySelectorAll(BOX)).find(visible) ?? null));
  // A password (or a box a saved login went into) never shows its value: it would reach the AI.
  const secret = (b: Element) => (b.tagName === 'INPUT' && (b as HTMLInputElement).type.toLowerCase() === 'password') || b.hasAttribute('data-bearo-cred');
  const valueOf = (b: Element) =>
    secret(b)
      ? (b as HTMLInputElement).value
        ? '••••'
        : ''
      : b.tagName === 'SELECT'
      ? clean((b as HTMLSelectElement).selectedOptions[0]?.text)
      : /^(INPUT|TEXTAREA)$/.test(b.tagName)
        ? clean((b as HTMLInputElement).value)
        : clean((b as HTMLElement).innerText);
  const shows = (cell: Element | null): string => {
    if (!cell) return '';
    const b = boxOf(cell);
    if (b) return valueOf(b);
    const tick = cell.querySelector('input[type=checkbox], input[type=radio]') as HTMLInputElement | null;
    const t = clean((cell as HTMLElement).innerText);
    return tick ? `${tick.checked ? '[x]' : '[ ]'}${t ? ` ${t}` : ''}` : t;
  };
  const flagged = (cell: Element): string => {
    const b = boxOf(cell) ?? cell;
    for (const el of [b, cell]) {
      const bad = el.getAttribute('aria-invalid') === 'true' || /\b(error|invalid|is-invalid|has-error)\b/i.test(typeof (el as HTMLElement).className === 'string' ? (el as HTMLElement).className : '');
      if (!bad) continue;
      const ids = (el.getAttribute('aria-errormessage') || el.getAttribute('aria-describedby') || '').split(/\s+/).filter(Boolean);
      const said = ids.map((id) => clean(document.getElementById(id)?.innerText)).filter(Boolean).join(' ');
      return (said || clean(el.getAttribute('title')) || 'marked as wrong').slice(0, 160);
    }
    return '';
  };
  const headerCell = (c: Element | null) => !!c && (c.tagName === 'TH' || c.getAttribute('role') === 'columnheader');

  interface Grid {
    name: string;
    /** The last header row's text at each column, and every header row's text joined. */
    heads: string[];
    full: string[];
    body: Array<Array<Element | null>>;
  }
  const grids: Grid[] = [];
  const SEL = 'table, [role=grid], [role=treegrid], [role=table]';
  const rowsOf = (t: Element) =>
    t.tagName === 'TABLE' ? Array.from((t as HTMLTableElement).rows) : Array.from(t.querySelectorAll('[role=row]')).filter((r) => r.closest(SEL) === t);
  const candidates = Array.from(document.querySelectorAll(SEL)).filter(
    (t) => !/^(presentation|none)$/.test(t.getAttribute('role') || '') && visible(t) && rowsOf(t).filter(visible).length >= 2,
  );
  // A table with another table of rows inside it is the page's layout, not a grid.
  const layout = new Set(candidates.filter((t) => candidates.some((o) => o !== t && t.contains(o))));
  for (const t of candidates) {
    if (layout.has(t)) continue;
    const html = t.tagName === 'TABLE';
    const rowEls = rowsOf(t);
    // Each row as one entry per column: a cell spanning two columns fills both, and one spanning rows (a date beside
    // the two lines of its entry) fills its column in the rows below as well. Rows are read top to bottom.
    const carry: Array<{ c: Element; left: number } | undefined> = [];
    const cellsOf = (r: Element): Array<Element | null> => {
      const cs = html
        ? Array.from((r as HTMLTableRowElement).cells)
        : Array.from(r.querySelectorAll('[role=gridcell], [role=cell], [role=columnheader], [role=rowheader]')).filter((c) => c.closest('[role=row]') === r);
      const out: Array<Element | null> = [];
      const carried = () => {
        for (let k = carry[out.length]; k && k.left > 0; k = carry[out.length]) {
          k.left--;
          out.push(k.c);
        }
      };
      for (const c of cs) {
        const at = Number(c.getAttribute('aria-colindex'));
        // A grid that draws only the columns in view numbers them: keep each in its place.
        if (!html && at > 0) while (out.length < at - 1) out.push(null);
        if (html) carried();
        const span = Math.max(1, html ? (c as HTMLTableCellElement).colSpan || 1 : Number(c.getAttribute('aria-colspan')) || 1);
        const down = html ? Math.max(1, (c as HTMLTableCellElement).rowSpan || 1) : 1;
        for (let i = 0; i < span; i++) {
          if (down > 1) carry[out.length] = { c, left: down - 1 };
          out.push(c);
        }
      }
      if (html) carried();
      return out;
    };
    const shown = rowEls.filter(visible);
    const rows = shown.map(cellsOf).filter((r) => r.length);
    if (rows.length < 2) continue;
    // Header rows: those made of header cells, else the table's head, else a first row of words over rows of boxes.
    let h = 0;
    while (h < rows.length - 1 && rows[h]!.every((c) => !c || headerCell(c))) h++;
    if (!h && html && (t as HTMLTableElement).tHead) h = Math.min(shown.filter((r) => r.parentElement === (t as HTMLTableElement).tHead).length, rows.length - 1);
    if (!h && !rows[0]!.some((c) => c && boxOf(c)) && rows.slice(1).some((r) => r.some((c) => c && boxOf(c)))) h = 1;
    const width = Math.max(...rows.map((r) => r.length));
    const heads: string[] = [];
    const full: string[] = [];
    for (let i = 0; i < width; i++) {
      const parts: string[] = [];
      for (let k = 0; k < h; k++) {
        const c = rows[k]![i];
        const x = c ? clean((c as HTMLElement).innerText) || clean(c.getAttribute('aria-label')) : '';
        if (x && !parts.includes(x)) parts.push(x);
      }
      const last = h ? rows[h - 1]![i] : null;
      heads.push(last ? clean((last as HTMLElement).innerText) || clean(last.getAttribute('aria-label')) : '');
      full.push(parts.join(' '));
    }
    const name = (() => {
      const cap = html ? clean((t as HTMLTableElement).caption?.innerText) : '';
      if (cap) return cap;
      const al = clean(t.getAttribute('aria-label'));
      if (al) return al;
      const by = (t.getAttribute('aria-labelledby') || '')
        .split(/\s+/)
        .map((id) => clean(document.getElementById(id)?.innerText))
        .filter(Boolean)
        .join(' ');
      if (by) return by;
      // The heading just before it.
      const HEAD = 'h1,h2,h3,h4,h5,h6,legend,[role=heading]';
      for (let e: Element | null = t, up = 0; e && up < 4; e = e.parentElement, up++) {
        for (let p = e.previousElementSibling, k = 0; p && k < 6; p = p.previousElementSibling, k++) {
          const hs = p.matches(HEAD) ? [p] : Array.from(p.querySelectorAll(HEAD));
          const hd = hs[hs.length - 1];
          if (hd && clean((hd as HTMLElement).innerText)) return clean((hd as HTMLElement).innerText);
        }
      }
      return '';
    })().slice(0, 80);
    grids.push({ name, heads, full, body: rows.slice(h) });
  }
  if (!grids.length) return { problem: NONE };

  const wanted = (g: Grid, i: number, spec?: string) => {
    if (!spec) return true;
    if (/^\d+$/.test(spec.trim())) return Number(spec) === i + 1;
    const w = norm(spec);
    return norm(g.name).includes(w) || g.full.some((x) => norm(x) === w);
  };
  /** The first of `items` whose text is `want`, else starts with it, else (3+ letters) contains it. */
  const match = (texts: string[], want: string): number => {
    const w = norm(want);
    if (!w) return -1;
    let i = texts.findIndex((x) => norm(x) === w);
    if (i < 0) i = texts.findIndex((x) => norm(x).startsWith(w));
    if (i < 0 && w.length >= 3) i = texts.findIndex((x) => norm(x).includes(w));
    return i;
  };
  const columnOf = (g: Grid, spec: string): number => {
    // A number is the column's position, unless a header is exactly that number ("12/1" is not column 1).
    if (/^\d+$/.test(spec.trim())) {
      const w = norm(spec);
      let i = g.heads.findIndex((x) => norm(x) === w);
      if (i < 0) i = g.full.findIndex((x) => norm(x) === w);
      if (i < 0 && Number(spec) >= 1 && Number(spec) <= g.full.length) i = Number(spec) - 1;
      return i;
    }
    let i = match(g.heads, spec);
    if (i < 0) i = match(g.full, spec);
    return i;
  };
  const firstCell = (r: Array<Element | null>) => r.find((c) => c && shows(c)) ?? null;
  const rowOf = (g: Grid, spec: string): number => {
    if (/^\d+$/.test(spec.trim())) {
      const n = Number(spec);
      if (n >= 1 && n <= g.body.length) return n - 1;
      // Past the end: only a cell that is exactly that number (an account number), never a row that starts with it.
      return g.body.findIndex((r) => r.some((c) => c && norm(shows(c)) === spec.trim()));
    }
    // Words in the row: its first cell (an account, a date, a name) first, then any cell.
    let i = match(g.body.map((r) => shows(firstCell(r))), spec);
    if (i < 0) {
      const w = norm(spec);
      i = g.body.findIndex((r) => r.some((c) => c && norm(shows(c)) === w));
    }
    return i;
  };
  const summary = (g: Grid, i: number) => {
    const cols = g.full.map((x, k) => x || `(column ${k + 1})`).slice(0, 12).join(' | ');
    const firsts = g.body.slice(0, 4).map((r) => shows(firstCell(r)).slice(0, 30)).filter(Boolean);
    return `table ${i + 1}${g.name ? ` “${g.name}”` : ''}: columns ${cols}; ${g.body.length} row${g.body.length === 1 ? '' : 's'}${firsts.length ? ` (starting ${firsts.map((x) => `“${x}”`).join(', ')})` : ''}`;
  };
  const ACT =
    'button, a[href], input[type=submit], input[type=button], input[type=image], input[type=reset], input[type=checkbox], input[type=radio], [role=button], [role=link], [role=checkbox], [role=switch], [role=menuitem], [role=tab]';
  const words = (a: Element) => clean((a as HTMLElement).innerText) || clean(a.getAttribute('aria-label')) || clean(a.getAttribute('title')) || clean((a as HTMLInputElement).value);
  // What a click on something a script made clickable would do, by its words (or its click handler's).
  const DOES = /\b(delete|remove|cancel|discard|clear|archive|trash|send|submit|post|pay|buy|order|approve|reject|confirm|accept|agree|publish|share|void|undo|reset|duplicate)\b|[✕✖✗×]|🗑/i;
  /**
   * A button, link or switch in a cell with no box: what it says. Besides real controls, something a script made
   * clickable (a click handler, a pointer cursor, a tab stop) counts when its words or its handler say it acts, or when
   * it is an icon with no words. (A cell that opens an editor when clicked says nothing of the kind.)
   */
  const actionIn = (cell: Element): string => {
    if (boxOf(cell)) return '';
    const a = cell.matches(ACT) ? cell : Array.from(cell.querySelectorAll(ACT)).find(visible);
    if (a) return words(a) || a.tagName.toLowerCase();
    for (const el of [cell, ...Array.from(cell.querySelectorAll('*'))]) {
      if (el !== cell && !visible(el)) continue;
      const tab = el.getAttribute('tabindex');
      const scripted = el.hasAttribute('onclick') || (el !== cell && tab !== null && tab !== '-1') || (el !== cell && getComputedStyle(el).cursor === 'pointer');
      if (!scripted) continue;
      const w = words(el);
      const icon = !w && el !== cell && (/^(svg|img|i)$/i.test(el.tagName) || !!el.querySelector('svg, img, i'));
      if (icon || DOES.test(`${w} ${el.getAttribute('onclick') ?? ''}`)) return w || 'an icon button';
    }
    return '';
  };
  const info = (g: Grid, ti: number, ri: number, ci: number): GridCell | null => {
    const r = g.body[ri];
    const cell = r?.[ci];
    if (!r || !cell) return null;
    const label = r.find((c, k) => k !== ci && c && c !== cell && shows(c));
    return {
      table: ti + 1,
      row: ri + 1,
      column: ci + 1,
      rowName: label ? shows(label) : '',
      colName: g.full[ci] || '',
      shows: shows(cell),
      ref: boxOf(cell)?.getAttribute('data-dot-ref') ?? null,
      invalid: flagged(cell),
      action: actionIn(cell),
    };
  };

  if (q.mode === 'cell') {
    // The cell whose box has this ref, wherever the edit moved it; else the cell at the same position.
    if (q.ref)
      for (const [ti, g] of grids.entries())
        for (const [ri, r] of g.body.entries())
          for (const [ci, c] of r.entries())
            if (c && boxOf(c)?.getAttribute('data-dot-ref') === q.ref) {
              const hit = info(g, ti, ri, ci);
              if (hit) return { cell: hit };
            }
    const g = grids[q.table - 1];
    const c = g ? info(g, q.table - 1, q.row - 1, q.column - 1) : null;
    return c ? { cell: c } : { problem: 'That cell is no longer on the page.' };
  }

  if (q.mode === 'read') {
    const lines: string[] = [];
    grids.forEach((g, i) => {
      if (!wanted(g, i, q.table)) return;
      const cols = g.full.map((x, k) => x || `(column ${k + 1})`);
      lines.push(`Table ${i + 1}${g.name ? ` “${g.name}”` : ''}, ${g.body.length} row${g.body.length === 1 ? '' : 's'}:`);
      lines.push(`| # | ${cols.join(' | ')} |`);
      g.body.slice(0, q.maxRows).forEach((r, k) => {
        // A cell spanning columns shows once.
        const cells = cols.map((_, c) => (r[c] && r[c] !== r[c - 1] ? shows(r[c]!).replace(/\|/g, '/').slice(0, 60) : ''));
        lines.push(`| ${k + 1} | ${cells.join(' | ')} |`);
      });
      if (g.body.length > q.maxRows) lines.push(`(${g.body.length - q.maxRows} more rows not shown)`);
      lines.push('');
    });
    return lines.length ? { text: lines.join('\n').trim() } : { problem: `No table matches “${q.table}”. ${grids.map(summary).join('. ')}.` };
  }

  // Find: the first table (that matches `table`) with both the column and the row.
  const asked = grids.map((g, i) => ({ g, i })).filter(({ g, i }) => wanted(g, i, q.table));
  if (!asked.length) return { problem: `No table matches “${q.table}”. The page has ${grids.map(summary).join('; ')}.` };
  let colMiss = true;
  for (const { g, i } of asked) {
    const ci = columnOf(g, q.column);
    if (ci < 0) continue;
    colMiss = false;
    const ri = rowOf(g, q.row);
    if (ri < 0) continue;
    const c = info(g, i, ri, ci);
    if (!c) continue;
    const cell = g.body[ri]![ci]!;
    // One cell marked at a time: the one the next steps act on.
    for (const m of Array.from(document.querySelectorAll('[data-dot-cell]'))) m.removeAttribute('data-dot-cell');
    cell.setAttribute('data-dot-cell', '1');
    const box = boxOf(cell);
    let next = q.start;
    if (box && !box.getAttribute('data-dot-ref')) {
      box.setAttribute('data-dot-ref', String(q.start));
      next = q.start + 1;
      c.ref = String(q.start);
    }
    return { cell: c, next };
  }
  const where = asked.map(({ g, i }) => summary(g, i)).join('; ');
  if (colMiss) return { problem: `No column “${q.column}” here. The page has ${where}.` };
  return { problem: `No row “${q.row}” here (rows are numbered from 1 under the headers, or found by words in them). The page has ${where}.` };
};

/** Runs inside the page. The box that has focus (a grid's editor, once a cell is clicked), given a ref if it has none. */
const MARK_EDITOR_FN = (start: number): { ref: string; next: number } | null => {
  let a: Element | null = document.activeElement;
  while (a?.shadowRoot?.activeElement) a = a.shadowRoot.activeElement;
  if (!a || a === document.body || a === document.documentElement) return null;
  const type = ((a as HTMLInputElement).type || '').toLowerCase();
  const box =
    (a.tagName === 'INPUT' && !/^(checkbox|radio|button|submit|reset|image|hidden|file)$/.test(type)) ||
    /^(TEXTAREA|SELECT)$/.test(a.tagName) ||
    (a as HTMLElement).isContentEditable ||
    /^(textbox|combobox|spinbutton)$/.test(a.getAttribute('role') || '');
  if (!box) return null;
  const had = a.getAttribute('data-dot-ref');
  if (had) return { ref: had, next: start };
  a.setAttribute('data-dot-ref', String(start));
  return { ref: String(start), next: start + 1 };
};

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
  /** An element by id in the same document or web component as `near` (a component's ids are its own). */
  const byId = (near: Element, id: string) => ((near.getRootNode() as Document | ShadowRoot).getElementById?.(id) ?? document.getElementById(id)) as HTMLElement | null;
  // Every element, in page order. A page built from web components keeps their insides in shadow roots, which a
  // plain query doesn't reach: walk into those too.
  const flat = Array.from(document.body?.querySelectorAll('*') ?? []);
  const shadow = flat.some((e) => !!e.shadowRoot);
  let all = flat;
  if (shadow) {
    all = [];
    const visit = (p: Element | ShadowRoot) => {
      for (let c = p.firstElementChild; c; c = c.nextElementSibling) {
        all.push(c);
        if (c.shadowRoot) visit(c.shadowRoot);
        visit(c);
      }
    };
    if (document.body) visit(document.body);
  }

  // 1. What can be clicked or filled. Besides real controls, the "cards" and "buttons" sites build from plain <div>s
  // with a click handler (React and friends attach those out of sight): the outermost element showing a pointer
  // cursor, with a few words in it and no real control inside.
  const picked: Array<{ h: HTMLElement; clickable: boolean }> = [];
  const area = innerWidth * innerHeight;
  for (const el of all) {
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
  for (const e of shadow ? all : Array.from(document.querySelectorAll('[data-dot-ref]'))) {
    if (!keep.has(e) && e.hasAttribute('data-dot-ref')) e.removeAttribute('data-dot-ref');
  }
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
      .map((id) => byId(h, id)?.innerText ?? '')
      .join(' ');
    const labels = [...new Set(Array.from((h as HTMLInputElement).labels ?? []).map((l) => clean((l as HTMLElement).innerText)))].join(' ');
    return clean(h.getAttribute('aria-label')) || clean(by) || clean(labels);
  };

  /**
   * Where a field sits in a table with column headings: "Debit · row 2: Cash". Rows of boxes (a journal entry, an
   * order's quantities, a timesheet) usually have no labels of their own, so this is the only way to tell them apart.
   * A table without headings is just layout, and says nothing.
   */
  /** Each cell's column in a table, allowing for cells above that span rows and columns. Worked out once per table. */
  const columnMaps = new Map<Element, Map<Element, number>>();
  const columnsOf = (table: Element, rows: Element[], cellsOf: (r: Element) => Element[]): Map<Element, number> => {
    const known = columnMaps.get(table);
    if (known) return known;
    const m = new Map<Element, number>();
    const carry: number[] = [];
    for (const r of rows) {
      const busy = Array.from({ length: carry.length }, (_, i) => (carry[i] ?? 0) > 0);
      for (let i = 0; i < carry.length; i++) if ((carry[i] ?? 0) > 0) carry[i] = carry[i]! - 1;
      let k = 0;
      for (const c of cellsOf(r)) {
        while (busy[k]) k++;
        m.set(c, k);
        const across = Math.max(1, Number(c.getAttribute('colspan')) || 1);
        const down = Math.max(1, Number(c.getAttribute('rowspan')) || 1);
        if (down > 1) for (let i = 0; i < across; i++) carry[k + i] = Math.max(carry[k + i] ?? 0, down - 1);
        k += across;
      }
    }
    columnMaps.set(table, m);
    return m;
  };
  const cellName = (h: HTMLElement): string => {
    const cell = h.closest('td, th, [role=gridcell], [role=cell]');
    const row = cell?.parentElement;
    const table = row?.closest('table, [role=grid], [role=table], [role=treegrid]');
    if (!cell || !row || !table) return '';
    const cellsOf = (r: Element) =>
      Array.from(r.children).filter((c) => /^(TD|TH)$/.test(c.tagName) || /^(gridcell|cell|columnheader|rowheader)$/.test(c.getAttribute('role') || ''));
    const span = (c: Element) => Math.max(1, Number(c.getAttribute('colspan')) || 1);
    const rows = Array.from(table.querySelectorAll('tr, [role=row]')).filter((r) => r.closest('table, [role=grid], [role=table], [role=treegrid]') === table);
    const colOf = columnsOf(table, rows, cellsOf);
    const col = colOf.get(cell) ?? 0;
    const heading = (r: Element) => {
      const cs = cellsOf(r);
      return cs.length > 1 && cs.every((c) => c.tagName === 'TH' || c.getAttribute('role') === 'columnheader') && !r.querySelector('input, select, textarea');
    };
    const head = [...rows].reverse().find((r) => r.parentElement?.tagName === 'THEAD' && r !== row) ?? rows.find((r) => r !== row && heading(r));
    let colName = '';
    if (head) {
      for (const c of cellsOf(head)) {
        const k = colOf.get(c) ?? 0;
        if (col >= k && col < k + span(c)) {
          colName = clean((c as HTMLElement).innerText);
          break;
        }
      }
    }
    if (!colName) return '';
    // The row: its heading cell, or the first cell before the field that says or holds something (the item, the
    // account chosen in that row). A placeholder ("Select…") or the row's own number ("1", "1.") says nothing.
    const says = (x: string) => !!x && !/^(select|choose|--|—|-)/i.test(x) && !/^#?\d{1,3}[.)]?$/.test(x);
    const rcs = cellsOf(row);
    const rh = rcs.find((c) => c !== cell && (c.tagName === 'TH' || c.getAttribute('role') === 'rowheader') && says(clean((c as HTMLElement).innerText)));
    let rowName = rh ? clean((rh as HTMLElement).innerText) : '';
    for (const c of rcs) {
      if (rowName || c === cell) break;
      const ctl = c.querySelector('select, input, textarea') as HTMLInputElement | HTMLSelectElement | null;
      // (Never a password, or a box a saved login went into: the label would carry it to the AI.)
      const hidden = !!ctl && ((ctl.tagName === 'INPUT' && (ctl as HTMLInputElement).type.toLowerCase() === 'password') || ctl.hasAttribute('data-bearo-cred'));
      const t = !ctl ? clean((c as HTMLElement).innerText) : hidden ? '' : ctl.tagName === 'SELECT' ? clean((ctl as HTMLSelectElement).selectedOptions[0]?.text) : clean(ctl.value);
      if (says(t)) rowName = t;
    }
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
    const g = grp && (clean(grp.getAttribute('aria-label')) || clean(byId(grp, grp.getAttribute('aria-labelledby') || '')?.textContent));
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
  // A page that isn't drawn (a hidden frame's) gives its raw source as innerText, scripts and all: it shows nothing.
  const drawn = !!document.body && (document.body.getClientRects().length > 0 || getComputedStyle(document.body).display === 'contents');
  const text = ((drawn && document.body.innerText) || '').replace(/\n{3,}/g, '\n\n').slice(0, 6000);
  // Tiles and icons that say what they mean only in a label (a game board's colors, a star rating, a status dot).
  const labeled: string[] = [];
  const IMG = '[role="img"][aria-label]:not(img)';
  for (const el of shadow ? all.filter((e) => e.matches(IMG)) : Array.from(document.querySelectorAll(IMG))) {
    if (labeled.length >= 60) break;
    if (el.closest('[data-dot-ref]') || !visible(el)) continue;
    const l = (el.getAttribute('aria-label') || '').replace(/\s+/g, ' ').trim().slice(0, 60);
    if (l) labeled.push(l);
  }
  const graphics = labeled.length ? `\n\nLabeled graphics: ${labeled.join(' · ')}` : '';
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
    text: text + graphics,
    graphics,
    shadow,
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
