/**
 * Error reports to the team. When turned on (in setup or Settings), each new kind of error Clara logs is filed as an
 * issue in a private GitHub repo you share, so problems on either computer show up in one place. A report holds only
 * the error, cleaned by redact(), and which version of Clara on which system: never chats, emails, page text,
 * transcripts, file contents or keys. The repo must be private (checked when turned on): Clara's own repo is public.
 *
 * At most 10 new issues a day; a repeat of a known error adds at most one comment a day to its issue.
 */
import os from 'node:os';
import path from 'node:path';
import type { ReportsInput, ReportsStatus } from '@dot/shared';
import { ROOT } from './config.js';
import { kvGet, kvSet } from './db.js';
import { logger, onLogLine } from './log.js';
import { errMsg, sha256, truncate } from './util.js';
import { keychainDelete, keychainGet, keychainSet, registerSecret } from './vault.js';
import { updateStatus } from './updates.js';

const log = logger('reports');
const TOKEN = 'clara.reports.token';
const PER_DAY = 10;
const API = process.env.DOT_GITHUB_API || 'https://api.github.com';

interface Known {
  number: number;
  url: string;
  count: number;
  lastSent: number;
}
interface Pending {
  fp: string;
  scope: string;
  text: string;
  at: number;
}

let token: string | null = null;
let lastError: string | null = null;
const queue: Pending[] = [];

const escRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
/** A folder as it shows up in text: either slash, any letter case. */
const folderRe = (dir: string) => escRe(path.resolve(dir)).replace(/\\\\|\//g, '[\\\\/]');

/**
 * Strip what could be personal or secret from an error before it leaves this computer. Paths go entirely (folder and
 * file names say whose files they are), except Clara's own code, which stack traces need.
 */
export function redact(s: string): string {
  // file:///C:/Users/... in stack traces: as a plain path, so the rules below see it.
  let out = s.replace(/file:\/\/\/?([A-Za-z]:\/[^\s)'"<>]*)/gi, (_m, p: string) => {
    let plain = p;
    try {
      plain = decodeURIComponent(p);
    } catch {
      /* keep it encoded */
    }
    return plain.replace(/\//g, '\\');
  });
  out = out.replace(new RegExp(`${folderRe(ROOT)}(?=[\\\\/](packages|node_modules)[\\\\/])`, 'gi'), '<clara>');
  return out
    .replace(/https?:\/\/([^\s/'"<>)]+)[^\s'"<>)]*/gi, (_m, host: string) => `https://${host}/…`)
    // Any other path: from the drive (or \\server, or a home folder elsewhere) to the end of the path. A space can be
    // part of a name, so it runs on to a quote, bracket or the end of the line: more cut than needed, never less. A
    // "(1)" or "(2024)" inside a name is part of it; a lone ")" ends it (a stack frame's closing bracket).
    .replace(/(?:\b[A-Za-z]:[\\/]|\\\\[^\s\\]+\\|(?<![\w<])\/(?:Users|home)\/)(?:[^\n'"`<>|?*()\[\]]|\([^\n'"`<>|?*()\[\]]*\))*/g, '<path>')
    .replace(new RegExp(folderRe(os.homedir()), 'gi'), '<home>')
    .replace(/\b[\w.+-]+@[\w-]+(?:\.[\w-]+)+\b/g, '<email>')
    .replace(/\b(?:sk-|ghp_|gho_|github_pat_|xox[abp]-|AIza|ntn_|Bearer\s+)[\w.-]{8,}/g, '<key>')
    .replace(/\b[A-Za-z0-9_\-+/=]{32,}\b/g, '<long value>')
    .replace(/(?<![\w:])\+?\d[\d ().-]{7,}\d\b/g, '<number>')
    .replace(/“[^”\n]*”|"[^"\n]{3,}"/g, '“…”')
    .replace(/'[^'\n]{12,}'/g, "'…'");
}

/** Same kind of error → same fingerprint, whatever the numbers in it. */
export const fingerprint = (scope: string, text: string) => sha256(`${scope}|${text.split('\n')[0]!.replace(/\d+/g, '#').toLowerCase().slice(0, 200)}`).slice(0, 16);

const repo = () => kvGet<string | null>('reports.repo', null);
const enabled = () => kvGet<boolean>('reports.enabled', false) && !!repo() && !!token;
const reporter = () => kvGet<string | null>('reports.name', null);

async function github(method: string, pathname: string, body?: unknown, tok = token) {
  const res = await fetch(`${API}${pathname}`, {
    method,
    headers: {
      Authorization: `Bearer ${tok}`,
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
      'User-Agent': 'Clara',
      ...(body ? { 'content-type': 'application/json' } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(20_000),
  });
  const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (!res.ok) throw Object.assign(new Error(`GitHub said ${res.status}: ${truncate(String(data.message ?? res.statusText), 160)}`), { status: res.status });
  return data;
}

function systemLine() {
  return `Clara ${updateStatus().version ?? 'unknown version'} · ${os.type()} ${os.release()} · Node ${process.versions.node}`;
}

function remember(title: string, url: string | null) {
  const recent = kvGet<ReportsStatus['recent']>('reports.recent', []);
  kvSet('reports.recent', [{ at: Date.now(), title, url }, ...recent].slice(0, 20));
}

async function file(p: Pending) {
  const known = kvGet<Record<string, Known>>('reports.known', {});
  const k = known[p.fp];
  if (k) {
    k.count++;
    let gone = false;
    if (Date.now() - k.lastSent > 24 * 3600_000) {
      try {
        await github('POST', `/repos/${repo()}/issues/${k.number}/comments`, {
          body: `Happened again (${k.count} times in all so far)${reporter() ? ` on ${reporter()}’s Clara` : ''}.\n\n${systemLine()}`,
        });
        k.lastSent = Date.now();
      } catch (e) {
        // The issue was deleted or moved: file it afresh below.
        if ((e as { status?: number }).status !== 404 && (e as { status?: number }).status !== 410) throw e;
        gone = true;
      }
    }
    if (!gone) {
      kvSet('reports.known', known);
      return;
    }
    delete known[p.fp];
  }
  const day = new Date().toISOString().slice(0, 10);
  const sent = kvGet<{ day: string; n: number }>('reports.today', { day, n: 0 });
  if (sent.day !== day) Object.assign(sent, { day, n: 0 });
  if (sent.n >= PER_DAY) return;
  const first = p.text.split('\n')[0]!;
  const title = truncate(`[${p.scope}] ${first}`, 110);
  const issue = await github('POST', `/repos/${repo()}/issues`, {
    title,
    body: [
      `**From:** ${reporter() ?? 'Clara'}`,
      `**System:** ${systemLine()}`,
      `**First seen:** ${new Date(p.at).toISOString()}`,
      '',
      '```',
      truncate(p.text, 6000),
      '```',
      '',
      '_Sent by Clara’s error reports. Cleaned before sending: no chats, emails, page text, file contents or keys._',
    ].join('\n'),
  });
  sent.n++;
  kvSet('reports.today', sent);
  known[p.fp] = { number: Number(issue.number), url: String(issue.html_url ?? ''), count: 1, lastSent: Date.now() };
  kvSet('reports.known', known);
  remember(title, String(issue.html_url ?? '') || null);
}

let flushing = false;

export async function flushReports() {
  if (!enabled()) {
    queue.length = 0;
    return;
  }
  // One at a time: two flushes at once could file the same issue twice and miscount the daily limit.
  if (flushing) return;
  flushing = true;
  try {
    await flushQueue();
  } finally {
    flushing = false;
  }
}

async function flushQueue() {
  while (queue.length) {
    const p = queue.shift()!;
    try {
      await file(p);
      lastError = null;
    } catch (e) {
      lastError = errMsg(e);
      // Don't log at error level: that would report itself.
      log.warn('could not send an error report', lastError);
      queue.length = 0;
      return;
    }
  }
}

export function reportsStatus(): ReportsStatus {
  return {
    enabled: enabled(),
    repo: repo(),
    name: reporter(),
    tokenSet: !!token,
    recent: kvGet<ReportsStatus['recent']>('reports.recent', []),
    lastError,
  };
}

/**
 * The repo and token to put in a partner invite, or why not. Only a fine-grained token goes: it can be limited to the
 * reports repo, while a classic token reaches every repo you have.
 */
export function reportsForInvite(): { repo: string; token: string } | { why: string } {
  if (!repo() || !token) return { why: 'Set up error reports first (below).' };
  if (!token.startsWith('github_pat_')) return { why: 'Your token is a classic token, which can reach all your repos. Make a fine-grained one for only the reports repo to share it.' };
  return { repo: repo()!, token };
}

/** Check a repo and token: the repo must exist, be reachable with the token, have issues, and be private. */
async function verify(name: string, tok: string) {
  const r = await github('GET', `/repos/${name}`, undefined, tok).catch((e: Error & { status?: number }) => {
    throw new Error(e.status === 404 ? `No repo ${name} that this token can see. Check the name, and that the token is allowed to use it.` : e.message);
  });
  if (r.private !== true) throw new Error(`${name} is public: reports would be visible to anyone. Use a private repo.`);
  if (r.has_issues === false) throw new Error(`${name} has Issues turned off (repo Settings → Features → Issues).`);
}

export async function saveReports(input: ReportsInput): Promise<ReportsStatus> {
  let nextRepo = repo();
  if (input.repo !== undefined) {
    const r = input.repo.trim().replace(/^https:\/\/github\.com\//i, '').replace(/\.git$/i, '').replace(/\/+$/, '');
    if (r && !/^[\w.-]+\/[\w.-]+$/.test(r)) throw Object.assign(new Error('The repo should look like owner/name.'), { status: 400 });
    nextRepo = r || null;
  }
  const nextToken = input.token !== undefined ? input.token.trim() || null : token;
  const changed = nextRepo !== repo() || nextToken !== token;
  const wasOn = kvGet<boolean>('reports.enabled', false);
  const check = (r: string, t: string) =>
    verify(r, t).catch((e: Error) => {
      throw Object.assign(e, { status: 400 });
    });
  // On already and pointed somewhere new: that repo is checked (private, Issues on) before anything is saved, so a
  // mistake leaves reports going where they went. Otherwise what was typed is saved, and checked when turned on.
  let checked = false;
  if (wasOn && input.enabled !== false && changed && nextRepo && nextToken) {
    await check(nextRepo, nextToken);
    checked = true;
  }
  if (input.name !== undefined) kvSet('reports.name', truncate(input.name.trim(), 60) || null);
  if (nextRepo !== repo()) {
    // Issue numbers from the old repo mean nothing in the new one.
    kvSet('reports.known', {});
    kvSet('reports.repo', nextRepo);
  }
  if (input.token !== undefined) {
    if (nextToken) {
      await keychainSet(TOKEN, nextToken);
      registerSecret(nextToken);
    } else await keychainDelete(TOKEN);
    token = nextToken;
  }
  if (input.enabled === true) {
    if (!repo() || !token) throw Object.assign(new Error('Reports need the repo and a token first.'), { status: 400 });
    if (!checked) await check(repo()!, token);
  }
  kvSet('reports.enabled', (input.enabled ?? wasOn) && !!repo() && !!token);
  lastError = null;
  return reportsStatus();
}

/** File one issue now: a test ("Clara is connected"), or a problem the user describes with recent errors attached. */
export async function sendReportNow(note: string | null, recentLines: string[]): Promise<{ url: string | null }> {
  if (!repo() || !token) throw Object.assign(new Error('Set up error reports first.'), { status: 400 });
  const title = note ? truncate(`[report] ${note.split('\n')[0]}`, 110) : `Clara connected${reporter() ? `: ${reporter()}` : ''}`;
  const body = [
    `**From:** ${reporter() ?? 'Clara'}`,
    `**System:** ${systemLine()}`,
    '',
    ...(note ? [note, ''] : ['Error reports from this Clara will be filed here.', '']),
    ...(recentLines.length ? ['Recent warnings and errors (cleaned):', '```', truncate(recentLines.map(redact).join('\n'), 8000), '```'] : []),
  ].join('\n');
  const issue = await github('POST', `/repos/${repo()}/issues`, { title, body });
  const url = String(issue.html_url ?? '') || null;
  remember(title, url);
  return { url };
}

export async function startReports() {
  token = await keychainGet(TOKEN).catch(() => null);
  if (token) registerSecret(token);
  onLogLine((level, scope, message) => {
    if (level !== 'error' || scope === 'reports' || !enabled()) return;
    const text = redact(message);
    const fp = fingerprint(scope, text);
    if (queue.some((q) => q.fp === fp)) return;
    if (queue.length < 50) queue.push({ fp, scope, text, at: Date.now() });
  });
  setInterval(() => void flushReports(), 60_000).unref();
}
