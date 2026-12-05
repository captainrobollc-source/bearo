import { browser } from '../browser/manager.js';
import { assertPublic, pageText, publicFetch } from '../core/net.js';

export interface LoadedPage {
  url: string;
  status: number;
  html: string;
  text: string;
}

/** Signs that a site served a bot check instead of the page. */
export const BLOCKED = /access denied|unusual (traffic|activity)|are you a robot|verify you are (a )?human|captcha|request blocked|enable javascript and cookies|pardon our interruption|attention required/i;

const TURNED_AWAY = 'The site showed a robot check instead of the page. Turn on “Use Dot’s Chrome” for this watch, or open the page once in Dot’s Chrome.';

/** A bot check is a short page that says so. Long pages that merely mention "captcha" somewhere are real pages. */
const looksBlocked = (text: string) => text.length < 6000 && BLOCKED.test(text.slice(0, 3000));

/** Load a public page: a plain request, or a real Chrome tab (for JavaScript-heavy or signed-in pages). */
export async function loadPage(url: string, opts: { useBrowser: boolean; profileId: string; signal?: AbortSignal }): Promise<LoadedPage> {
  await assertPublic(url);
  if (!opts.useBrowser) {
    const res = await publicFetch(url, {
      headers: { accept: 'text/html,application/xhtml+xml,application/json;q=0.9,*/*;q=0.8', 'accept-language': 'en-US,en;q=0.9' },
      signal: opts.signal,
    });
    const html = res.body;
    const text = res.contentType.includes('html') || /^\s*</.test(html) ? pageText(html) : html;
    if (res.status >= 400) {
      throw new Error(
        res.status === 403 || res.status === 429 || BLOCKED.test(html.slice(0, 20_000))
          ? `The site turned away the check (HTTP ${res.status}). Turn on “Use Dot’s Chrome” for this watch.`
          : `The page answered HTTP ${res.status}.`,
      );
    }
    if (looksBlocked(text)) throw new Error(TURNED_AWAY);
    return { url: res.url, status: res.status, html, text };
  }
  return browser.withPage(opts.profileId, async (page) => {
    // Every request the tab makes (redirects, frames, scripts) must stay off this computer and the home network.
    await page.route('**/*', async (route) => {
      const target = route.request().url();
      if (!/^https?:/i.test(target)) return route.continue();
      try {
        await assertPublic(target);
        await route.continue();
      } catch {
        await route.abort('blockedbyclient').catch(() => undefined);
      }
    });
    const res = await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 45_000 });
    await page.waitForLoadState('networkidle', { timeout: 10_000 }).catch(() => undefined);
    await page.waitForTimeout(1200);
    await assertPublic(page.url());
    const html = await page.content();
    const text = await page.evaluate(() => (document.body?.innerText ?? '').split('\n').map((l) => l.replace(/\s+/g, ' ').trim()).filter(Boolean).join('\n'));
    const status = res?.status() ?? 200;
    if (status >= 400) throw new Error(`The page answered HTTP ${status}.`);
    if (looksBlocked(text)) throw new Error(TURNED_AWAY);
    return { url: page.url(), status, html: html.slice(0, 3_000_000), text };
  });
}
