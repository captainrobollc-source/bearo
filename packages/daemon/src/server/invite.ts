/**
 * Partner invites: one file that sets up a new Clara the way yours is. You choose what goes in it in Settings; on the
 * new computer, setup finds it in Downloads (or it's opened by hand), shows what it holds, and applies it with one click.
 *
 * It can hold: an AI key (a copy of yours, or one made for them), the Google and Microsoft sign-in apps, the error
 * reports repo and token (fine-grained tokens only), profile names, a note about the business for their Clara's
 * memory, plugins, skills and connectors (the same contents as shared files: no keys of theirs), and which accounts
 * you use, to suggest in their setup. Never chats, memory, saved logins, account passwords or Telegram.
 *
 * Because it can hold keys, it's meant to be sent straight to the one person, and setup offers to delete it afterwards.
 */
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { InviteOptions, InvitePreview, InviteRequest, InviteResult, InviteSuggestions, SharePreview } from '@dot/shared';
import { config, ROOT } from '../core/config.js';
import { checkCredentialValue, clearCredential, credentialValue, hasCredential, saveCredential, testCredential } from '../core/credentials.js';
import { kvGet, kvSet } from '../core/db.js';
import { logger } from '../core/log.js';
import { reportsForInvite, reportsStatus, saveReports } from '../core/reports.js';
import { errMsg, truncate } from '../core/util.js';
import { MY_SKILLS, plugins } from '../plugins/registry.js';
import { createNote, listNotes } from '../store/memory.js';
import { exportShare, importShare, previewShare } from './share.js';
import { accountInfo, createProfile } from './workspace.js';

const log = logger('invite');
const AI = [
  { key: 'ANTHROPIC_API_KEY', label: 'Anthropic' },
  { key: 'OPENAI_API_KEY', label: 'OpenAI' },
  { key: 'GEMINI_API_KEY', label: 'Google Gemini' },
] as const;
type AiKey = (typeof AI)[number]['key'];
const APP_KEYS = ['GOOGLE_CLIENT_ID', 'GOOGLE_CLIENT_SECRET', 'MS_CLIENT_ID', 'MS_CLIENT_SECRET'] as const;
const MAX = 16 * 1024 * 1024;

interface InviteFile {
  format: 'clara-invite';
  version: 1;
  from: string;
  to: string;
  createdAt: number;
  credentials: Partial<Record<AiKey | (typeof APP_KEYS)[number], string>>;
  reports: { repo: string; token: string } | null;
  profiles: { name: string; description: string | null; color?: string }[];
  notes: { text: string; profile: string | null } | null;
  shares: Record<string, unknown>[];
  accounts: { type: string; email: string | null; profile: string }[];
}

interface Applied {
  from: string;
  createdAt: number;
  at: number;
  file: string | null;
  accounts: InviteFile['accounts'];
  catalog: string[];
}

const fail = (status: number, message: string) => Object.assign(new Error(message), { status });

/** The one line that installs Clara from the repo this copy came from. */
async function installLine(): Promise<string> {
  const remote = await new Promise<string>((resolve) =>
    execFile('git', ['remote', 'get-url', 'origin'], { cwd: ROOT, windowsHide: true, timeout: 10_000 }, (e, out) => resolve(e ? '' : String(out).trim())),
  );
  const m = /github\.com[/:]([\w.-]+)\/([\w.-]+?)(?:\.git)?$/i.exec(remote);
  const [owner, repo] = m ? [m[1], m[2]] : ['captainrobollc-source', 'bearo'];
  return `powershell -NoExit -c "irm https://raw.githubusercontent.com/${owner}/${repo}/main/install.ps1 | iex"`;
}

export async function inviteOptions(): Promise<InviteOptions> {
  const r = reportsForInvite();
  const snap = plugins.snapshot();
  const items: InviteOptions['items'] = [];
  for (const p of snap.plugins) {
    if (p.status === 'invalid') continue;
    if (p.name === MY_SKILLS) for (const s of p.skills) items.push({ kind: 'skill', name: s.name, title: s.name, plugin: MY_SKILLS });
    else items.push({ kind: 'plugin', name: p.name, title: p.title });
  }
  for (const s of config.mcp.servers) items.push({ kind: 'connector', name: s.name, title: s.name });
  return {
    from: reportsStatus().name ?? config.userName ?? null,
    ai: AI.map((a) => ({ key: a.key, label: a.label, set: hasCredential(a.key) })),
    google: hasCredential('GOOGLE_CLIENT_ID') && hasCredential('GOOGLE_CLIENT_SECRET'),
    microsoft: hasCredential('MS_CLIENT_ID'),
    reports: 'why' in r ? { repo: reportsStatus().repo, usable: false, why: r.why } : { repo: r.repo, usable: true, why: null },
    profiles: config.profiles.map((p) => ({ id: p.id, name: p.name, description: p.description ?? null })),
    items,
    accounts: config.profiles.flatMap((p) => (p.accounts ?? []).map((a) => ({ id: a.id, type: a.type, email: accountInfo(a, p.id).email, profile: p.name }))),
    installLine: await installLine(),
  };
}

const aiFor = (key: string): AiKey | null => (/^sk-ant-/.test(key) ? 'ANTHROPIC_API_KEY' : /^AIza/.test(key) ? 'GEMINI_API_KEY' : /^sk-/.test(key) ? 'OPENAI_API_KEY' : null);

export async function makeInvite(req: InviteRequest): Promise<{ fileName: string; text: string; message: string }> {
  const to = String(req?.to ?? '').trim().slice(0, 40);
  const from = String(req?.from ?? '').trim().slice(0, 60);
  if (!to) throw fail(400, 'Who is it for? Put in their name.');
  if (!from) throw fail(400, 'Put in your name, so they know who it’s from.');
  const credentials: InviteFile['credentials'] = {};

  if (req.ai?.mode === 'new') {
    const raw = String(req.ai.key ?? '').trim();
    const key = aiFor(raw);
    if (!key) throw fail(400, 'That doesn’t look like an Anthropic (sk-ant-…), OpenAI (sk-…) or Gemini (AIza…) key.');
    credentials[key] = await checkCredentialValue(key, raw);
  } else if (req.ai?.mode === 'mine') {
    const key = (AI.find((a) => a.key === req.ai.which && hasCredential(a.key)) ?? AI.find((a) => hasCredential(a.key)))?.key;
    if (!key) throw fail(400, 'You don’t have an AI key set to share.');
    credentials[key] = credentialValue(key)!;
  }
  if (req.google) {
    if (!hasCredential('GOOGLE_CLIENT_ID') || !hasCredential('GOOGLE_CLIENT_SECRET')) throw fail(400, 'Google sign-in isn’t set up here.');
    credentials.GOOGLE_CLIENT_ID = credentialValue('GOOGLE_CLIENT_ID')!;
    credentials.GOOGLE_CLIENT_SECRET = credentialValue('GOOGLE_CLIENT_SECRET')!;
  }
  if (req.microsoft) {
    if (!hasCredential('MS_CLIENT_ID')) throw fail(400, 'Microsoft sign-in isn’t set up here.');
    credentials.MS_CLIENT_ID = credentialValue('MS_CLIENT_ID')!;
    if (hasCredential('MS_CLIENT_SECRET')) credentials.MS_CLIENT_SECRET = credentialValue('MS_CLIENT_SECRET')!;
  }

  let reports: InviteFile['reports'] = null;
  if (req.reports) {
    const r = reportsForInvite();
    if ('why' in r) throw fail(400, r.why);
    reports = r;
  }

  const wanted = new Set(req.profiles ?? []);
  // The business note belongs to a profile: without it on the other side, the note would apply to every profile.
  if (typeof req.notes === 'string' && req.notes.trim() && req.notesProfile) wanted.add(req.notesProfile);
  const profiles = config.profiles.filter((p) => wanted.has(p.id)).map((p) => ({ name: p.name, description: p.description ?? null, color: p.color }));
  const notesText = typeof req.notes === 'string' ? req.notes.trim().slice(0, 8000) : '';
  const notesProfile = config.profiles.find((p) => p.id === req.notesProfile)?.name ?? null;

  const shares = (req.items ?? []).map((it) => JSON.parse(exportShare(it.kind, it.name, it.plugin).text) as Record<string, unknown>);
  const pick = new Set(req.accounts ?? []);
  const accounts = config.profiles.flatMap((p) =>
    (p.accounts ?? []).filter((a) => pick.has(a.id)).map((a) => ({ type: a.type, email: accountInfo(a, p.id).email, profile: p.name })),
  );

  const file: InviteFile = {
    format: 'clara-invite',
    version: 1,
    from,
    to,
    createdAt: Date.now(),
    credentials,
    reports,
    profiles,
    notes: notesText ? { text: notesText, profile: notesProfile } : null,
    shares,
    accounts,
  };
  const text = `${JSON.stringify(file, null, 1)}\n`;
  if (text.length > MAX) throw fail(400, 'That’s too much for one invite. Leave out a big plugin and send it as its own file.');
  const fileName = `Clara invite for ${to.replace(/[^\w .-]+/g, '').trim() || 'partner'}.clara`;
  const line = await installLine();
  const message = [
    `Hi ${to}, here’s Clara, set up the way I use her.`,
    '',
    `1. Save the attached file (${fileName}) in your Downloads folder.`,
    '2. Press the Windows key + R, paste this line and press Enter:',
    '',
    line,
    '',
    'She installs herself (about 5 minutes), finds the invite and opens setup in your browser. If it asks to install Node.js or Git, say yes.',
  ].join('\n');
  log.info(`invite made for ${to}: ${Object.keys(credentials).length} keys, ${profiles.length} profiles, ${shares.length} items, ${accounts.length} accounts`);
  return { fileName, text, message };
}

// ─── on the new computer ────────────────────────────────────────────────────

function parse(text: unknown): InviteFile {
  if (typeof text !== 'string' || text.length > MAX) throw fail(400, 'That isn’t a Clara invite (or it’s too big).');
  let f: InviteFile;
  try {
    f = JSON.parse(text.replace(/^﻿/, ''));
  } catch {
    throw fail(400, 'That isn’t a Clara invite.');
  }
  if ((f as { format?: string })?.format === 'clara-share') throw fail(400, 'That’s a shared plugin, skill or connector, not an invite: open it with “Import shared file” on the Plugins page.');
  if (f?.format !== 'clara-invite') throw fail(400, 'That isn’t a Clara invite.');
  if (f.version !== 1) throw fail(400, 'This invite was made by a newer Clara. Update, then try again.');
  if (typeof f.from !== 'string' || typeof f.to !== 'string') throw fail(400, 'The invite is incomplete.');
  f.credentials = f.credentials && typeof f.credentials === 'object' ? f.credentials : {};
  f.profiles = Array.isArray(f.profiles) ? f.profiles.slice(0, 20) : [];
  f.shares = Array.isArray(f.shares) ? f.shares.slice(0, 100) : [];
  f.accounts = Array.isArray(f.accounts) ? f.accounts.slice(0, 40) : [];
  return f;
}

function preview(f: InviteFile, file: string | null): InvitePreview {
  const ai = AI.find((a) => typeof f.credentials[a.key] === 'string');
  return {
    from: truncate(f.from, 60),
    to: truncate(f.to, 40),
    createdAt: Number(f.createdAt) || 0,
    ai: ai?.label ?? null,
    aiKept: !!ai && AI.some((a) => hasCredential(a.key)),
    google: !!f.credentials.GOOGLE_CLIENT_ID && !!f.credentials.GOOGLE_CLIENT_SECRET,
    microsoft: !!f.credentials.MS_CLIENT_ID,
    reports: f.reports?.repo ?? null,
    profiles: f.profiles.map((p) => truncate(String(p?.name ?? ''), 40)).filter(Boolean),
    notes: !!f.notes?.text,
    items: f.shares.map((s) => previewShare(JSON.stringify(s))),
    accounts: f.accounts.map((a) => ({ type: String(a.type), email: a.email ? String(a.email) : null, profile: String(a.profile ?? '') })),
    file: file ? path.basename(file) : null,
  };
}

export function previewInvite(text: unknown): InvitePreview {
  return preview(parse(text), null);
}

const applied = () => kvGet<Applied | null>('invite.applied', null);

/** Folders a downloaded invite is likely in. */
function places(): string[] {
  if (process.env.DOT_INVITE_DIRS) return process.env.DOT_INVITE_DIRS.split(path.delimiter).filter(Boolean);
  const home = os.homedir();
  return ['Downloads', 'Desktop', 'Documents', path.join('OneDrive', 'Desktop'), path.join('OneDrive', 'Documents')].map((d) => path.join(home, d));
}

/** The newest invite in Downloads, Desktop or Documents that hasn't been used here yet. */
function findFile(): { file: string; invite: InviteFile } | null {
  const done = applied();
  const found: { file: string; at: number }[] = [];
  for (const dir of places()) {
    let names: string[] = [];
    try {
      names = fs.readdirSync(dir);
    } catch {
      continue;
    }
    for (const n of names) {
      if (!/invite.*\.clara$/i.test(n)) continue;
      try {
        const st = fs.statSync(path.join(dir, n));
        if (st.isFile() && st.size < MAX) found.push({ file: path.join(dir, n), at: st.mtimeMs });
      } catch {
        /* gone */
      }
    }
  }
  for (const { file } of found.sort((a, b) => b.at - a.at)) {
    try {
      const invite = parse(fs.readFileSync(file, 'utf8'));
      if (done && done.from === invite.from && done.createdAt === invite.createdAt) continue;
      return { file, invite };
    } catch {
      /* not an invite */
    }
  }
  return null;
}

export function findInvite(): InvitePreview | null {
  const hit = findFile();
  return hit ? preview(hit.invite, hit.file) : null;
}

/** Set this Clara up from an invite: the found file (`found`) or one opened by hand (`text`). */
let applying = false;

export async function applyInvite(opts: { text?: unknown; found?: boolean; expect?: { file: string | null; createdAt: number } | null; enablePlugins?: boolean }): Promise<InviteResult> {
  if (applying) throw fail(409, 'The invite is already being set up.');
  applying = true;
  try {
    return await apply(opts);
  } finally {
    applying = false;
  }
}

async function apply(opts: { text?: unknown; found?: boolean; expect?: { file: string | null; createdAt: number } | null; enablePlugins?: boolean }): Promise<InviteResult> {
  let f: InviteFile;
  let file: string | null = null;
  if (opts.found) {
    const hit = findFile();
    if (!hit) throw fail(404, 'The invite file isn’t there any more. Open it by hand instead.');
    ({ invite: f, file } = hit);
    // Only the invite that was shown: another one saved since (newer, so found first) would be applied unseen.
    if (opts.expect && (path.basename(file) !== opts.expect.file || (Number(f.createdAt) || 0) !== opts.expect.createdAt))
      throw fail(409, 'A different invite file turned up. Look it over again before setting up.');
  } else f = parse(opts.text);

  const done: string[] = [];
  const warnings: string[] = [];
  const attempt = async (what: string, fn: () => Promise<unknown> | unknown) => {
    try {
      await fn();
    } catch (e) {
      warnings.push(`${what}: ${errMsg(e)}`);
    }
  };

  // AI key: yours is kept if you already have one.
  const ai = AI.find((a) => typeof f.credentials[a.key] === 'string');
  if (ai && !AI.some((a) => hasCredential(a.key)))
    await attempt(`The ${ai.label} key`, async () => {
      await saveCredential(ai.key, String(f.credentials[ai.key]));
      const t = await testCredential(ai.key);
      if (t.ok) done.push(`AI: ${ai.label}`);
      else {
        // A key the provider turned down isn't kept: setup then asks for one. (One that couldn't be checked, offline
        // or with the provider busy, is.)
        if (t.rejected) await clearCredential(ai.key);
        warnings.push(`The ${ai.label} key from ${f.from} didn’t work (${t.message}). Ask them for another, or add your own on the next page.`);
      }
    });
  // Sign-in apps go in whole or not at all: one half of yours with one half of theirs wouldn't work.
  for (const [label, keys] of [
    ['Google sign-in', APP_KEYS.filter((k) => k.startsWith('GOOGLE'))],
    ['Microsoft sign-in', APP_KEYS.filter((k) => k.startsWith('MS_'))],
  ] as const) {
    const have = keys.filter((k) => typeof f.credentials[k] === 'string');
    if (!have.length) continue;
    if (keys.some((k) => hasCredential(k))) {
      warnings.push(`${label}: you already have your own, so it was kept.`);
      continue;
    }
    await attempt(label, async () => {
      // All checked before any is saved, and taken out again if a save fails: never half of one.
      const values: Array<[string, string]> = [];
      for (const k of have) values.push([k, await checkCredentialValue(k, String(f.credentials[k]))]);
      const saved: string[] = [];
      try {
        for (const [k, v] of values) {
          await saveCredential(k, v);
          saved.push(k);
        }
      } catch (e) {
        for (const k of saved) await clearCredential(k).catch(() => {});
        throw e;
      }
      done.push(label);
    });
  }

  // Your name on error reports and shared files.
  if (!reportsStatus().name) await attempt('Your name', () => saveReports({ name: f.to }));
  const mine = reportsStatus();
  if (f.reports?.repo && f.reports.token && mine.repo && mine.tokenSet) warnings.push(`Error reports: you already send them to ${mine.repo}, so that was kept.`);
  else if (f.reports?.repo && f.reports.token) {
    const r = f.reports;
    await attempt('Error reports', async () => {
      try {
        await saveReports({ repo: r.repo, token: r.token, enabled: true });
        done.push(`Error reports to ${r.repo}`);
      } catch (e) {
        await saveReports({ repo: r.repo, token: r.token, enabled: false });
        throw new Error(`saved but not turned on (${errMsg(e)}). Turn them on in Settings → Error reports.`);
      }
    });
  }

  for (const p of f.profiles) {
    const name = String(p?.name ?? '').trim();
    if (!name || config.profiles.some((x) => x.name.toLowerCase() === name.toLowerCase())) continue;
    await attempt(`The ${name} profile`, () => {
      createProfile({ name, description: p.description ?? null, color: p.color });
      done.push(`Profile: ${name}`);
    });
  }

  if (f.notes?.text) {
    const profile = config.profiles.find((p) => p.name.toLowerCase() === String(f.notes!.profile ?? '').toLowerCase());
    const title = `About the business (from ${truncate(f.from, 40)})`;
    const body = truncate(String(f.notes!.text), 8000);
    await attempt('The business notes', () => {
      // The same invite applied twice doesn't pin the same note twice.
      if (listNotes().some((n) => n.title === title && n.body === body)) return;
      createNote({ profileId: profile?.id ?? null, kind: 'preference', title, body, pinned: true });
      done.push('Notes about the business, in memory');
    });
  }

  const catalog: string[] = [];
  for (const s of f.shares) {
    let p: SharePreview;
    try {
      p = previewShare(JSON.stringify(s));
    } catch (e) {
      warnings.push(`A shared item: ${errMsg(e)}`);
      continue;
    }
    await attempt(`${p.title}`, async () => {
      const r = await importShare(JSON.stringify(s));
      if (r.catalog) catalog.push(r.catalog);
      else if (p.kind === 'plugin' && opts.enablePlugins) {
        await plugins.setEnabled(p.name, true);
        done.push(`Plugin: ${p.title} (on)`);
      } else done.push(`${p.kind === 'skill' ? 'Skill' : p.kind === 'plugin' ? 'Plugin (off until you turn it on)' : 'Connector (add its key, then turn it on)'}: ${p.title}`);
    });
  }

  kvSet('invite.applied', { from: f.from, createdAt: Number(f.createdAt) || 0, at: Date.now(), file, accounts: f.accounts, catalog });
  log.info(`invite from ${f.from} applied: ${done.length} done, ${warnings.length} warnings`);
  return { done, warnings };
}

export function inviteSuggestions(): InviteSuggestions {
  const a = applied();
  return {
    from: a?.from ?? null,
    accounts: (a?.accounts ?? []).filter((x) => !config.profiles.some((p) => (p.accounts ?? []).some((y) => y.type === x.type && accountInfo(y, p.id).email === x.email))),
    catalog: (a?.catalog ?? []).filter((id) => !config.mcp.servers.some((s) => s.catalog === id)),
    fileLeft: !!a?.file && fs.existsSync(a.file),
  };
}

/** Delete the invite file setup used (it has keys in it). Only that file, and only if it's still an invite. */
export function deleteInviteFile(): { ok: boolean } {
  const a = applied();
  if (!a?.file || !/invite.*\.clara$/i.test(path.basename(a.file)) || !fs.existsSync(a.file)) return { ok: false };
  fs.rmSync(a.file, { force: true });
  kvSet('invite.applied', { ...a, file: null });
  log.info('deleted the invite file');
  return { ok: true };
}
