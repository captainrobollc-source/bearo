import path from 'node:path';
import { chromium, type BrowserContext, type CDPSession, type Frame, type Page } from 'playwright-core';
import type { BrowserInputEvent, BrowserSession } from '@dot/shared';
import { config, env, expandHome, getProfile, paths } from '../core/config.js';
import { hub } from '../core/hub.js';
import { logger } from '../core/log.js';
import { getSettings } from '../core/settings.js';
import { AbortError, hostOf, now, uid } from '../core/util.js';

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
  /** Frames from the last snapshot, so refs like "2:14" resolve to the right frame. */
  frames: Frame[];
  /** A plugin-test tab in a throwaway offline browser: never shown, listed or handed to real tasks. */
  sandbox?: boolean;
}

const OFFSCREEN = { left: -12000, top: -12000 };

/** Windows virtual-key codes for non-printable keys forwarded during Take Over. */
const VK: Record<string, number> = {
  Backspace: 8, Tab: 9, Enter: 13, Shift: 16, Control: 17, Alt: 18, Pause: 19, CapsLock: 20, Escape: 27, ' ': 32,
  PageUp: 33, PageDown: 34, End: 35, Home: 36, ArrowLeft: 37, ArrowUp: 38, ArrowRight: 39, ArrowDown: 40, Insert: 45, Delete: 46,
  Meta: 91, F1: 112, F2: 113, F3: 114, F4: 115, F5: 116, F6: 117, F7: 118, F8: 119, F9: 120, F10: 121, F11: 122, F12: 123,
};

export type PingHandler = (page: Page) => void;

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

  private async launch(profileId: string): Promise<BrowserContext> {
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
    // The agent's Chrome must never reach the Control Center (it could approve its own actions there).
    for (const host of ['localhost', '127.0.0.1', '[::1]', '*.localhost']) {
      await ctx.route(`http://${host}:${env.port}/**`, (route) => route.abort('blockedbyclient'));
    }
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
    page.on('framenavigated', (f) => {
      if (f === page.mainFrame()) void this.emit(s);
    });
    page.on('close', () => this.dropSession(s));
    page.on('dialog', (d) => {
      // Never let a JS dialog wedge the agent; record and dismiss (confirm() -> false).
      log.info(`dialog on ${page.url()}: ${d.type()} "${d.message().slice(0, 120)}"`);
      void d.dismiss().catch(() => undefined);
    });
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

  private dropSession(s: Session) {
    if (!this.sessions.has(s.id)) return;
    this.sessions.delete(s.id);
    s.humanWaiters.splice(0).forEach((r) => r());
    if (s.sandbox) return;
    hub.send({ type: 'browser.closed', id: s.id });
    hub.emit('status.dirty');
  }

  async close(id: string) {
    const s = this.sessions.get(id);
    if (!s) return;
    this.dropSession(s);
    await s.page.close().catch(() => undefined);
  }

  async goto(s: Session, url: string) {
    const u = /^[a-z][a-z0-9+.-]*:\/\//i.test(url) ? url : `https://${url}`;
    // Web pages only: file:// would read local files into the chat, chrome:// is the browser's own settings.
    if (!/^https?:\/\//i.test(u)) throw new Error('Bearo’s browser only opens web pages (addresses starting with http:// or https://).');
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

  /** Compact, ref-annotated view of the page for the model (main frame + child frames). */
  async snapshot(s: Session): Promise<{ url: string; title: string; elements: string[]; text: string; scroll: string }> {
    const frames = [s.page.mainFrame(), ...s.page.frames().filter((f) => f !== s.page.mainFrame() && !f.isDetached())].slice(0, 12);
    s.frames = frames;
    const elements: string[] = [];
    let text = '';
    let scroll = '';
    for (const [i, f] of frames.entries()) {
      try {
        const r = await f.evaluate(SNAPSHOT_FN, i === 0 ? '' : `${i}:`);
        if (!r) continue;
        if (i === 0) {
          text = r.text;
          scroll = `scrolled ${Math.round(r.scrollY)}px of ${r.scrollHeight}px (viewport ${r.innerHeight}px)`;
        } else if (r.elements.length) elements.push(`— frame ${i} (${f.url().slice(0, 80)}) —`);
        elements.push(...r.elements);
      } catch {
        /* cross-origin or detached frame */
      }
    }
    let title = '';
    try {
      title = await s.page.title();
    } catch {
      /* ignore */
    }
    return { url: s.page.url(), title, elements, text, scroll };
  }

  locator(s: Session, ref: string) {
    const m = String(ref).match(/^(?:(\d+):)?(\d+)$/);
    if (!m) throw new Error(`Invalid ref "${ref}" — use a number from browser_snapshot like "12" or "2:5".`);
    const frame = m[1] ? s.frames[Number(m[1])] : s.page.mainFrame();
    if (!frame || frame.isDetached()) throw new Error('That frame is gone; take a new snapshot.');
    return frame.locator(`[data-dot-ref="${m[2]}"]`).first();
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
    const loc = this.locator(s, ref);
    return loc.evaluate((el: Element) => {
      const h = el as HTMLElement;
      const form = h.closest('form');
      const type = (h.getAttribute('type') || '').toLowerCase();
      const tag = h.tagName.toLowerCase();
      const text = (h.getAttribute('aria-label') || h.innerText || (h as HTMLInputElement).value || h.getAttribute('title') || '').replace(/\s+/g, ' ').trim().slice(0, 120);
      // A form that says method="get" only loads a page (search, filters, sort): it can't send a message or save
      // anything. Only an explicit "get" counts (script-driven forms often leave it out and post anyway), and one that
      // holds a password, file, message box or email/phone field is never treated that way.
      const method = form ? (h.getAttribute('formmethod') || form.getAttribute('method') || '').toLowerCase() : '';
      const personal = !!form?.querySelector('input[type=password], input[type=file], input[type=email], input[type=tel], textarea');
      // "filters" (plural) or a named filter panel: a lone "filter" is a CSS utility class (Tailwind) on anything.
      const FILTERY = /filters|facet|refine|sort-?by|narrow-?by|filter[-_]?(panel|bar|drawer|sidebar|modal|menu|group|list|section|container|form|options|dialog)/i;
      // Only a nearby panel counts (a page-wide wrapper named "filters" would cover everything), and only outside any
      // form or in one that just loads a page: a form with no method may still be sent by script.
      let inFilters = false;
      for (let p: Element | null = h, i = 0; p && i < 5 && !inFilters && (!form || (method === 'get' && !personal)); p = p.parentElement, i++) {
        if (p === document.body || p.tagName === 'MAIN') break;
        inFilters = FILTERY.test([p.id, typeof (p as HTMLElement).className === 'string' ? (p as HTMLElement).className : '', p.getAttribute('aria-label'), p.getAttribute('data-testid')].join(' '));
      }
      return {
        tag,
        type,
        text,
        inForm: !!form,
        getForm: method === 'get' && !personal,
        inFilters,
        isSubmit: type === 'submit' || (tag === 'button' && !!form && (type === '' || type === 'submit')),
        isFile: tag === 'input' && type === 'file',
        isPassword: tag === 'input' && type === 'password',
        href: tag === 'a' ? (h as HTMLAnchorElement).href : null,
      };
    }).then(async (d) => ({ ...d, isSearch: await loc.evaluate(SEARCH_FIELD_FN).catch(() => false) }));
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
  async focusInfo(s: Session): Promise<{ kind: 'text' | 'button' | 'frame' | 'toggle' | 'none'; inForm: boolean; getForm: boolean; label: string }> {
    return s.page
      .evaluate(() => {
        const el = document.activeElement as HTMLElement | null;
        // A field is named by its label, never by what's typed in it (that could be a password).
        const isField = !!el && (el.tagName === 'TEXTAREA' || el.tagName === 'SELECT' || el.isContentEditable || (el.tagName === 'INPUT' && !/^(submit|button|image|reset)$/i.test((el as HTMLInputElement).type)));
        const raw = el?.getAttribute('aria-label') || (isField ? el?.getAttribute('placeholder') || el?.getAttribute('name') : el?.innerText || (el as HTMLInputElement | null)?.value) || '';
        const label = raw.replace(/\s+/g, ' ').trim().slice(0, 80);
        const form = el?.closest('form') ?? null;
        const personal = !!form?.querySelector('input[type=password], input[type=file], input[type=email], input[type=tel], textarea');
        const base = { inForm: !!form, getForm: !!form && (form.getAttribute('method') || '').toLowerCase() === 'get' && !personal, label };
        if (!el || el === document.body || el === document.documentElement) return { ...base, kind: 'none' as const };
        const tag = el.tagName;
        if (tag === 'IFRAME' || tag === 'FRAME' || tag === 'OBJECT' || tag === 'EMBED') return { ...base, kind: 'frame' as const };
        const type = ((el as HTMLInputElement).type || '').toLowerCase();
        if (tag === 'INPUT' && (type === 'checkbox' || type === 'radio')) return { ...base, kind: 'toggle' as const };
        if (tag === 'INPUT' && /^(submit|button|image|reset)$/.test(type)) return { ...base, kind: 'button' as const };
        if (tag === 'TEXTAREA' || tag === 'INPUT' || tag === 'SELECT' || el.isContentEditable) return { ...base, kind: 'text' as const };
        return { ...base, kind: 'button' as const };
      })
      .catch(() => ({ kind: 'frame' as const, inForm: false, getForm: false, label: '' }));
  }

  /** The start of the page's visible text (to tell what kind of page a button is on). */
  async visibleText(s: Session, max = 3000): Promise<string> {
    return s.page.evaluate((n) => (document.body?.innerText ?? '').replace(/\s+/g, ' ').slice(0, n), max).catch(() => '');
  }

  async screenshot(s: Session, quality = 60): Promise<string> {
    return (await s.page.screenshot({ type: 'jpeg', quality })).toString('base64');
  }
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
  const others = Array.from(form.querySelectorAll('input, textarea')).filter((f) => f !== el);
  if (others.some((f) => f.tagName === 'TEXTAREA' || ['password', 'email', 'tel', 'file'].includes((f.getAttribute('type') || '').toLowerCase()))) return false;
  const visibleText = others.filter((f) => ['', 'text', 'search', 'number', 'url'].includes((f.getAttribute('type') || '').toLowerCase()) && (f as HTMLElement).offsetParent !== null);
  if (visibleText.length > 1) return false;
  const action = form.getAttribute('action') || '';
  const formSays = landmark || SEARCHY.test(words(form)) || SEARCHY.test(form.getAttribute('aria-label') || '') || /search|\/sch\b|[?&](q|query|k|_nkw)=/i.test(action);
  return fieldSays || formSays;
};

/** Runs inside the page. Marks interactive elements with data-dot-ref and lists them. */
const SNAPSHOT_FN = (prefix: string) => {
  const SEL =
    'a[href],button,input:not([type=hidden]),textarea,select,summary,[role=button],[role=link],[role=checkbox],[role=radio],[role=tab],[role=menuitem],[role=option],[role=combobox],[role=textbox],[role=switch],[contenteditable=""],[contenteditable=true],[onclick],[tabindex]:not([tabindex="-1"])';
  document.querySelectorAll('[data-dot-ref]').forEach((e) => e.removeAttribute('data-dot-ref'));
  const out: string[] = [];
  let n = 0;
  const visible = (el: Element) => {
    const r = el.getBoundingClientRect();
    if (r.width < 2 || r.height < 2) return false;
    const cs = getComputedStyle(el);
    return cs.visibility !== 'hidden' && cs.display !== 'none' && Number(cs.opacity) > 0.05;
  };
  for (const el of Array.from(document.querySelectorAll(SEL))) {
    if (n >= 300) break;
    if (!visible(el)) continue;
    const h = el as HTMLElement;
    const id = ++n;
    h.setAttribute('data-dot-ref', String(id));
    const tag = h.tagName.toLowerCase();
    const type = h.getAttribute('type');
    const role = h.getAttribute('role');
    let label = h.getAttribute('aria-label') || h.getAttribute('title') || h.getAttribute('placeholder') || h.getAttribute('alt') || '';
    if (!label && (tag === 'input' || tag === 'textarea' || tag === 'select') && h.id) {
      const l = document.querySelector(`label[for="${CSS.escape(h.id)}"]`) as HTMLElement | null;
      if (l) label = l.innerText;
    }
    if (!label) label = h.innerText || '';
    label = label.replace(/\s+/g, ' ').trim().slice(0, 90);
    let val = '';
    if (tag === 'input' || tag === 'textarea') {
      const v = (h as HTMLInputElement).value || '';
      val = type === 'password' ? (v ? '••••' : '') : v.slice(0, 60);
    }
    if (tag === 'select') {
      const s = h as HTMLSelectElement;
      val = s.options[s.selectedIndex]?.text ?? '';
    }
    const checked = (tag === 'input' && (type === 'checkbox' || type === 'radio') && (h as HTMLInputElement).checked) || h.getAttribute('aria-checked') === 'true';
    const r = h.getBoundingClientRect();
    const inView = r.top < innerHeight && r.bottom > 0;
    const href = tag === 'a' ? ` → ${(h.getAttribute('href') || '').slice(0, 80)}` : '';
    out.push(
      `[${prefix}${id}] ${role || tag}${type ? `[${type}]` : ''} "${label}"${val ? ` value="${val}"` : ''}${checked ? ' (checked)' : ''}${
        (h as HTMLButtonElement).disabled ? ' (disabled)' : ''
      }${href}${inView ? '' : ' (offscreen)'}`,
    );
  }
  const text = (document.body?.innerText || '').replace(/\n{3,}/g, '\n\n').slice(0, 6000);
  return { elements: out, text, scrollY: scrollY, scrollHeight: document.documentElement.scrollHeight, innerHeight };
};

export const browser = new BrowserManager();
