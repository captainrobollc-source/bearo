/**
 * Sharing plugins, skills and connectors between Claras as a file (".clara", JSON inside). The file holds a plugin's
 * own files, a skill's text, or how to reach a connector: never keys, tokens, saved logins or a plugin's stored data.
 *
 * Importing shows what's inside first. A plugin arrives turned off: its code is reviewed and turned on like any other,
 * and one that replaces a plugin you had stays off until you turn it on again. A connector arrives turned off and
 * without keys, and its tools ask before they run (the sender's list of read-only tools isn't trusted). A connector
 * from the one-click catalog is added from the catalog instead, with your own key.
 */
import fs from 'node:fs';
import path from 'node:path';
import type { SharePreview } from '@dot/shared';
import { config, paths } from '../core/config.js';
import { kvGet } from '../core/db.js';
import { logger } from '../core/log.js';
import { errMsg, truncate } from '../core/util.js';
import { CATALOG } from '../mcp/catalog.js';
import { checkManifest, parseSkill } from '../plugins/manifest.js';
import { MANIFEST, MY_SKILLS, OLD_MANIFEST, plugins } from '../plugins/registry.js';
import { saveMcpServer } from './workspace.js';

const log = logger('share');
const MAX_FILES = 500;
const MAX_FILE = 5 * 1024 * 1024;
const MAX_TOTAL = 10 * 1024 * 1024;
/** Never shared: a plugin's own records, test results, packages, anything hidden (.env, .git, key files). */
const SKIP = /^(\.|_test-results$|node_modules$)/;

interface ShareFile {
  format: 'clara-share';
  version: 1;
  kind: SharePreview['kind'];
  name: string;
  title: string;
  description: string;
  from: string | null;
  createdAt: number;
  files?: { path: string; data: string }[];
  skill?: { name: string; description: string; instructions: string };
  connector?: { transport: 'stdio' | 'http'; command: string | null; args: string[]; url: string | null; envKeys: string[]; headerKeys: string[]; catalog: string | null };
}

const fail = (status: number, message: string) => Object.assign(new Error(message), { status });
const sender = () => kvGet<string | null>('reports.name', null);

function bundle(kind: ShareFile['kind'], name: string, title: string, description: string, extra: Partial<ShareFile>): { fileName: string; text: string } {
  const file: ShareFile = { format: 'clara-share', version: 1, kind, name, title, description, from: sender(), createdAt: Date.now(), ...extra };
  return { fileName: `${name.replace(/[^\w.-]+/g, '-')}.clara`, text: `${JSON.stringify(file, null, 1)}\n` };
}

function listFiles(root: string): { path: string; data: string }[] {
  const out: { path: string; data: string }[] = [];
  let total = 0;
  const walk = (dir: string, rel: string) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      if (SKIP.test(e.name) || e.isSymbolicLink()) continue;
      const abs = path.join(dir, e.name);
      const r = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) walk(abs, r);
      else if (e.isFile()) {
        const size = fs.statSync(abs).size;
        if (size > MAX_FILE) throw fail(400, `${r} is larger than ${MAX_FILE / 1024 / 1024} MB; take it out of the plugin to share it.`);
        total += size;
        if (total > MAX_TOTAL || out.length >= MAX_FILES) throw fail(400, 'This plugin is too big to share as a file.');
        out.push({ path: r, data: fs.readFileSync(abs).toString('base64') });
      }
    }
  };
  walk(root, '');
  return out;
}

export function exportShare(kind: string, name: string, plugin?: string): { fileName: string; text: string } {
  if (kind === 'plugin') {
    if (name === MY_SKILLS) throw fail(400, 'Share your skills one at a time.');
    const l = plugins.get(name);
    if (!l?.manifest) throw fail(404, 'No working plugin with that name.');
    return bundle('plugin', l.manifest.name, l.manifest.title, l.manifest.description, { files: listFiles(l.folder) });
  }
  if (kind === 'skill') {
    const s = plugins.skillSource(plugin ?? MY_SKILLS, name);
    if (!s) throw fail(404, 'No skill with that name.');
    return bundle('skill', s.name, s.name, s.description, { skill: { name: s.name, description: s.description, instructions: s.instructions } });
  }
  if (kind === 'connector') {
    const s = config.mcp.servers.find((x) => x.name === name);
    if (!s) throw fail(404, 'No connector with that name.');
    const def = s.catalog ? CATALOG.find((d) => d.id === s.catalog) : undefined;
    return bundle('connector', s.name, def?.name ?? s.name, def?.tagline ?? (s.url ? `Connects to ${hostOf(s.url)}` : `Runs ${s.command ?? ''}`), {
      // A catalog server is added from the catalog on the other side: its folder or address here isn't sent.
      connector: def
        ? { transport: s.url ? 'http' : 'stdio', command: null, args: [], url: null, envKeys: [], headerKeys: [], catalog: def.id }
        : {
            transport: s.url ? 'http' : 'stdio',
            command: s.command ?? null,
            args: argsWithoutKeys(s.args ?? []),
            url: s.url ? withoutKeys(s.url) : null,
            envKeys: Object.keys(s.env ?? {}),
            headerKeys: Object.keys(s.headers ?? {}),
            catalog: null,
          },
    });
  }
  throw fail(400, 'Share a plugin, a skill or a connector.');
}

/** renameSync, tried again for a few seconds while Windows still has the folder in use (a closing process, antivirus). */
async function renameWhenFree(from: string, to: string): Promise<void> {
  for (let i = 0; ; i++) {
    try {
      fs.renameSync(from, to);
      return;
    } catch (e) {
      if (i >= 15 || !/^(EBUSY|EPERM|EACCES)$/.test((e as NodeJS.ErrnoException).code ?? '')) throw e;
      await new Promise((r) => setTimeout(r, 200));
    }
  }
}

/** Shown where a key was taken out of a connector's address or arguments. */
export const KEY_PLACEHOLDER = 'YOUR_KEY';
/** Names that say their value is secret. Whole words, or the end of one ("apikey", "accessToken"): "design" and "author" aren't. */
const SECRET_END = /(key|token|secret|pass(word|wd|phrase)?|pwd|credentials?|signature|cookie)$/i;
const SECRET_WORD = /^(auth(orization)?|sig|session(id)?|sid|bearer|jwt)$/i;
const secretName = (name: string): boolean =>
  name
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .split(/[^A-Za-z0-9]+/)
    .some((w) => SECRET_END.test(w) || SECRET_WORD.test(w));
/** A long random-looking run (letters and digits mixed, 24+): an access key in a path (Zapier and others do this). */
const RANDOMISH = /^(?=.*[0-9])(?=.*[A-Za-z])[A-Za-z0-9_\-]{24,}$/;
/** Well-known key shapes: provider prefixes, and JWTs and other three-part dotted tokens. */
const KEY_SHAPE = /^(sk-|sk_|pk_|rk_|ghp_|gho_|ghs_|ghu_|github_pat_|glpat-|xox[abeprs]-|AIza|ntn_|eyJ)[\w.\-]{8,}$|^[\w-]{8,}\.[\w-]{8,}\.[\w-]{8,}$/;
const keyLike = (s: string): boolean => RANDOMISH.test(s) || KEY_SHAPE.test(s);
const dec = (s: string): string => {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
};

/**
 * A connector's address or argument with any key taken out: a password or token in user:pass@, secret-looking query
 * and #fragment values, random-looking path parts, NAME=… and --token=… settings, and bare key-looking strings. The
 * other side puts their own in.
 */
export function withoutKeys(v: string): string {
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(v)) {
    let u: URL;
    try {
      u = new URL(v);
    } catch {
      return looseWithoutKeys(v);
    }
    if (u.password) u.password = KEY_PLACEHOLDER;
    if (u.username && keyLike(dec(u.username))) u.username = KEY_PLACEHOLDER;
    for (const [k, val] of [...u.searchParams]) if (secretName(k) || keyLike(val)) u.searchParams.set(k, KEY_PLACEHOLDER);
    u.pathname = u.pathname
      .split('/')
      .map((seg) => (keyLike(dec(seg)) ? KEY_PLACEHOLDER : seg))
      .join('/');
    const hash = u.hash.slice(1);
    if (hash.includes('=')) {
      const p = new URLSearchParams(hash);
      for (const [k, val] of [...p]) if (secretName(k) || keyLike(val)) p.set(k, KEY_PLACEHOLDER);
      u.hash = p.toString();
    } else if (hash && keyLike(dec(hash))) u.hash = KEY_PLACEHOLDER;
    return u.toString();
  }
  const set = /^(--?[\w.-]+|[A-Za-z_][\w.-]*)=(.*)$/.exec(v);
  if (set) return secretName(set[1]!) || keyLike(set[2]!) ? `${set[1]}=${KEY_PLACEHOLDER}` : `${set[1]}=${withoutKeys(set[2]!)}`;
  if (keyLike(v)) return KEY_PLACEHOLDER;
  // A header given as an argument ("Authorization: Bearer …", "X-Api-Key: …").
  const header = /^([\w-]+)\s*:\s*(.+)$/.exec(v);
  if (header && secretName(header[1]!)) return `${header[1]}: ${KEY_PLACEHOLDER}`;
  return v.replace(/\b(Bearer|Basic|Token)\s+[\w.~+/=-]{8,}/gi, `$1 ${KEY_PLACEHOLDER}`);
}

/** An address the URL parser refuses: secret-named values and key-looking runs are taken out of the text as it is. */
function looseWithoutKeys(v: string): string {
  return v
    .replace(/([?&#;])([^=&#?;]+)=([^&#;]*)/g, (m, sep: string, k: string, val: string) => (secretName(k) || keyLike(dec(val)) ? `${sep}${k}=${KEY_PLACEHOLDER}` : m))
    .replace(/:\/\/([^/@\s]+)@/, '://YOUR_KEY@')
    .replace(/[\w.%-]{20,}/g, (m) => (keyLike(dec(m)) ? KEY_PLACEHOLDER : m));
}

/** A program's arguments: as withoutKeys, and the value after a separate "--token" (or similar) too. */
export function argsWithoutKeys(args: string[]): string[] {
  return args.map((a, i) => {
    const prev = i > 0 ? args[i - 1]! : '';
    return /^--?[\w.-]+$/.test(prev) && secretName(prev) && !a.startsWith('-') ? KEY_PLACEHOLDER : withoutKeys(a);
  });
}

const hostOf = (u: string) => {
  try {
    return new URL(u).host;
  } catch {
    return u;
  }
};

/** A name Windows keeps for devices (con, nul, com1…), or one ending in a dot or space: written, Explorer can't delete it. */
const reservedName = (x: string) => /^(con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³])(\..*)?$/i.test(x) || /[. ]$/.test(x);

/** A path inside the plugin: relative, no "..", no drive or leading slash, ordinary characters. */
function safeRel(p: unknown): string {
  if (typeof p !== 'string' || !p || p.length > 300) throw fail(400, 'The file has a bad path in it.');
  const parts = p.replace(/\\/g, '/').split('/');
  if (/^[a-z]:/i.test(p) || p.startsWith('/') || parts.some((x) => !x || x === '.' || x === '..' || /[<>:"|?*\u0000-\u001f]/.test(x) || SKIP.test(x) || reservedName(x)))
    throw fail(400, `The file has a path Clara won't write: ${truncate(p, 80)}`);
  return parts.join('/');
}

function parse(text: unknown): ShareFile {
  if (typeof text !== 'string' || text.length > 16 * 1024 * 1024) throw fail(400, 'That isn’t a Clara share file (or it’s too big).');
  let f: ShareFile;
  try {
    f = JSON.parse(text.replace(/^﻿/, ''));
  } catch {
    throw fail(400, 'That isn’t a Clara share file.');
  }
  if (!f || f.format !== 'clara-share') throw fail(400, 'That isn’t a Clara share file.');
  if (f.version !== 1) throw fail(400, 'This file was made by a newer Clara. Update, then try again.');
  if (!['plugin', 'skill', 'connector'].includes(f.kind)) throw fail(400, 'This file holds something Clara doesn’t know how to add.');
  for (const k of ['name', 'title', 'description'] as const) if (typeof f[k] !== 'string') throw fail(400, 'The file is incomplete.');
  return f;
}

interface Checked {
  file: ShareFile;
  preview: SharePreview;
  files: { path: string; data: Buffer }[];
  manifestName: string | null;
}

function check(text: unknown): Checked {
  const f = parse(text);
  const warnings: string[] = [];
  const base = {
    kind: f.kind,
    name: f.name,
    title: truncate(f.title, 120),
    description: truncate(f.description, 600),
    from: f.from ? truncate(String(f.from), 60) : null,
    createdAt: Number(f.createdAt) || 0,
  };

  if (f.kind === 'plugin') {
    if (!Array.isArray(f.files) || !f.files.length || f.files.length > MAX_FILES) throw fail(400, 'The plugin in this file has no files, or too many.');
    let total = 0;
    const files = f.files.map((x) => {
      const p = safeRel(x?.path);
      if (typeof x.data !== 'string') throw fail(400, 'The file is incomplete.');
      const data = Buffer.from(x.data, 'base64');
      total += data.length;
      if (data.length > MAX_FILE || total > MAX_TOTAL) throw fail(400, 'The plugin in this file is too big.');
      return { path: p, data };
    });
    const lower = new Set(files.map((x) => x.path.toLowerCase()));
    if (lower.size !== files.length) throw fail(400, 'The file lists the same path twice.');
    // "lib" as a file and "lib/x.mjs": writing would stop halfway.
    for (const x of files) {
      const parts = x.path.toLowerCase().split('/');
      for (let i = 1; i < parts.length; i++) if (lower.has(parts.slice(0, i).join('/'))) throw fail(400, `The file has a file and a folder both called ${parts.slice(0, i).join('/')}.`);
    }
    // Exactly one manifest: with two (say bearo-plugin.json and CLARA-PLUGIN.JSON) the preview could show one and
    // Windows load the other.
    const manifests = files.filter((x) => x.path.toLowerCase() === MANIFEST || x.path.toLowerCase() === OLD_MANIFEST);
    if (manifests.length > 1) throw fail(400, `The plugin has more than one ${MANIFEST}.`);
    const mFile = manifests[0];
    if (!mFile) throw fail(400, `The plugin has no ${MANIFEST}.`);
    let raw: unknown;
    try {
      raw = JSON.parse(mFile.data.toString('utf8').replace(/^﻿/, ''));
    } catch {
      throw fail(400, `The plugin’s ${mFile.path} isn’t valid JSON.`);
    }
    const have = new Set(files.map((x) => x.path));
    const m = checkManifest(raw, (rel) => have.has(rel.replace(/\\/g, '/').replace(/^\.\//, '')));
    if (!m.manifest) throw fail(400, `The plugin has problems: ${m.errors.slice(0, 3).join(' ')}`);
    if (m.manifest.name === MY_SKILLS) throw fail(400, 'That name is kept for your own skills.');
    if (reservedName(m.manifest.name)) throw fail(400, `Windows can't use “${m.manifest.name}” as a folder name. Rename the plugin, then share it again.`);
    if (m.manifest.main) {
      const sites = m.manifest.network.length ? `it says it talks to ${m.manifest.network.join(', ')}` : 'it doesn’t say which sites it talks to';
      warnings.push(`It has code that runs on this computer, in Clara’s sandbox: it reads only its own folder and can’t start programs. It can use the internet; ${sites}. Add it only if you trust who sent it.`);
    }
    const old = plugins.get(m.manifest.name);
    const replaces = !!old;
    if (m.manifest.secrets.length)
      warnings.push(
        replaces
          ? `It needs ${m.manifest.secrets.map((s) => s.label).join(', ')}: it uses the keys you saved for your ${m.manifest.name}, and its saved data.`
          : `It needs ${m.manifest.secrets.map((s) => s.label).join(', ')}: you add your own after importing.`,
      );
    if (replaces) warnings.push(`You already have a plugin called ${m.manifest.name}: importing replaces it (the old one is kept in Clara’s data folder). If its files are different, it’s turned off until you look it over again.`);
    const dest = path.join(plugins.dir(), m.manifest.name);
    if (fs.existsSync(dest) && (!old || path.resolve(old.folder).toLowerCase() !== path.resolve(dest).toLowerCase()))
      warnings.push(`Your plugins folder already has a folder called ${m.manifest.name}: importing moves it to Clara’s data folder.`);
    return {
      file: f,
      files,
      manifestName: m.manifest.name,
      preview: {
        ...base,
        name: m.manifest.name,
        title: m.manifest.title,
        description: m.manifest.description,
        files: files.map((x) => ({ path: x.path, size: x.data.length })),
        tools: m.manifest.tools.map((t) => ({ name: t.name, description: truncate(t.description, 200), asks: t.approval !== 'never' })),
        connector: null,
        text: null,
        replaces,
        warnings,
      },
    };
  }

  if (f.kind === 'skill') {
    const s = f.skill;
    if (!s || typeof s.instructions !== 'string' || typeof s.name !== 'string' || typeof s.description !== 'string') throw fail(400, 'The file is incomplete.');
    const name = s.name.trim().toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
    const checked = parseSkill(`${name}.md`, `---\nname: ${name}\ndescription: ${s.description.replace(/\s+/g, ' ').trim()}\n---\n\n${s.instructions.trim()}\n`);
    if (!checked.skill) throw fail(400, `The skill has problems: ${checked.errors.join(' ')}`);
    if (reservedName(name)) throw fail(400, `Windows can't use “${name}” as a file name. Rename the skill, then share it again.`);
    const replaces = !!plugins.skillSource(MY_SKILLS, name);
    if (replaces) warnings.push(`You already have a skill called ${name}: importing replaces it.`);
    return {
      file: f,
      files: [],
      manifestName: null,
      preview: { ...base, name, title: name, description: checked.skill.description, files: [], tools: [], connector: null, text: truncate(checked.skill.instructions, 20_000), replaces, warnings },
    };
  }

  const c = f.connector;
  if (!c || (c.transport !== 'stdio' && c.transport !== 'http')) throw fail(400, 'The file is incomplete.');
  const def = c.catalog ? CATALOG.find((d) => d.id === c.catalog) : undefined;
  if (c.catalog && !def) throw fail(400, 'This connector is from a catalog entry this Clara doesn’t have. Update Clara, then try again.');
  const keys = def
    ? def.fields.filter((x) => x.secret).map((x) => x.label)
    : [...(Array.isArray(c.envKeys) ? c.envKeys : []), ...(Array.isArray(c.headerKeys) ? c.headerKeys : [])].filter((k) => typeof k === 'string').slice(0, 30);
  if (def) warnings.push(`${def.name} is in the one-click catalog: importing opens it there, and you add your own key.`);
  else if (c.transport === 'stdio')
    warnings.push(`It runs this program on your computer: ${truncate([c.command, ...(c.args ?? [])].join(' '), 300)}. Add it only if you trust it. It arrives turned off, and its tools that change anything ask before they run.`);
  else warnings.push(`It connects to ${hostOf(String(c.url ?? ''))}. It arrives turned off, and its tools that change anything ask before they run.`);
  if (!def && [c.url ?? '', ...(c.args ?? [])].some((x) => String(x).includes(KEY_PLACEHOLDER)))
    warnings.push(`Its key was taken out: in Connections, edit it and put your own key where it says ${KEY_PLACEHOLDER}.`);
  const replaces = !def && config.mcp.servers.some((s) => s.name.toLowerCase() === f.name.toLowerCase());
  if (replaces) warnings.push(`You already have a connector called ${f.name}: this one is added under another name.`);
  return {
    file: f,
    files: [],
    manifestName: null,
    preview: {
      ...base,
      files: [],
      tools: [],
      connector: { transport: c.transport, command: c.command ? [c.command, ...(c.args ?? [])].join(' ') : null, url: c.url ?? null, catalog: def?.id ?? null, keys },
      text: null,
      replaces,
      warnings,
    },
  };
}

export function previewShare(text: unknown): SharePreview {
  return check(text).preview;
}

/** Add what the file holds. Returns what happened, and for a catalog connector which entry to open. */
export async function importShare(text: unknown): Promise<{ message: string; catalog: string | null }> {
  const { file, preview, files, manifestName } = check(text);
  if (file.kind === 'plugin') {
    const dest = path.join(plugins.dir(), manifestName!);
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    // Written into a folder the plugin list skips ("_…") first: if anything fails, nothing you had is touched.
    const temp = path.join(plugins.dir(), `_importing-${manifestName}-${stamp}`);
    const had = plugins.get(manifestName!)?.folder;
    try {
      for (const x of files) {
        const abs = path.resolve(temp, x.path);
        if (!abs.startsWith(path.resolve(temp) + path.sep)) throw fail(400, 'The file has a path outside the plugin.');
        fs.mkdirSync(path.dirname(abs), { recursive: true });
        fs.writeFileSync(abs, x.data, { flag: 'wx' });
      }
      // A share never carries node_modules: the packages the plugin had installed here stay with it, so it still runs
      // (and the same files as before still count as the same plugin).
      const mods = had ? path.join(had, 'node_modules') : null;
      if (mods && fs.existsSync(mods) && !fs.existsSync(path.join(temp, 'node_modules'))) fs.cpSync(mods, path.join(temp, 'node_modules'), { recursive: true });
    } catch (e) {
      fs.rmSync(temp, { recursive: true, force: true });
      throw e;
    }
    // What it replaces (the plugin with that name, and anything already in the folder it goes to) is moved to Clara's
    // data folder, out of the plugins folder: two folders with one plugin name would clash. Folder names on Windows
    // ignore letter case, so "Weather" and "weather" are one folder.
    const old = new Map<string, string>();
    for (const f of [plugins.get(manifestName!)?.folder, fs.existsSync(dest) ? dest : undefined]) if (f) old.set(path.resolve(f).toLowerCase(), path.resolve(f));
    const moved: { from: string; keep: string }[] = [];
    try {
      // A plugin used in the last few minutes still has its process running in its folder.
      await plugins.release([...old.values()]);
      for (const [i, folder] of [...old.values()].entries()) {
        const keep = path.join(paths.data, 'replaced-plugins', `${manifestName}-${stamp}${i ? `-${i + 1}` : ''}`);
        fs.mkdirSync(path.dirname(keep), { recursive: true });
        fs.cpSync(folder, keep, { recursive: true });
        // Listed before it's removed: a remove that stops halfway is put back too.
        moved.push({ from: folder, keep });
        fs.rmSync(folder, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
      }
      await renameWhenFree(temp, dest);
    } catch (e) {
      // Put back what was there, all of it (a half-done remove leaves part of the folder), and drop the spare copy.
      for (const m of moved) {
        try {
          fs.cpSync(m.keep, m.from, { recursive: true });
          fs.rmSync(m.keep, { recursive: true, force: true });
        } catch (r) {
          log.error(`couldn't put ${m.from} back; a copy is in ${m.keep}`, errMsg(r));
        }
      }
      fs.rmSync(temp, { recursive: true, force: true });
      throw fail(500, `Couldn’t put the plugin in place (${errMsg(e)}). Nothing was changed.`);
    }
    await plugins.rescan();
    log.info(`imported plugin ${manifestName}${preview.from ? ` from ${preview.from}` : ''}`);
    // Identical files to a plugin that was on keep it on (it's what was reviewed); anything else waits for a review.
    const now = plugins.get(manifestName!);
    return now && plugins.status(now) === 'on'
      ? { message: `${preview.title} was replaced with the same files, so it stays on.`, catalog: null }
      : { message: `${preview.title} was added, turned off. Look it over on the Plugins page and turn it on when you’re ready.`, catalog: null };
  }
  if (file.kind === 'skill') {
    await plugins.saveSkill({ name: preview.name, description: preview.description, instructions: file.skill!.instructions }, preview.replaces ? preview.name : undefined);
    log.info(`imported skill ${preview.name}${preview.from ? ` from ${preview.from}` : ''}`);
    return { message: `The ${preview.name} skill was added to your skills.`, catalog: null };
  }
  const c = file.connector!;
  if (c.catalog) return { message: `Add ${preview.title} from the catalog with your own key.`, catalog: c.catalog };
  let name = file.name.trim().slice(0, 38) || 'Shared connector';
  for (let i = 2; config.mcp.servers.some((s) => s.name.toLowerCase() === name.toLowerCase()); i++) name = `${file.name.trim().slice(0, 34)} ${i}`;
  await saveMcpServer({
    name,
    transport: c.transport,
    ...(c.transport === 'http' ? { url: String(c.url ?? '') } : { command: String(c.command ?? ''), args: (c.args ?? []).map(String) }),
    enabled: false,
  });
  log.info(`imported connector ${name}${preview.from ? ` from ${preview.from}` : ''}`);
  const keys = preview.connector?.keys ?? [];
  return {
    message: `${name} was added, turned off.${keys.length ? ` Add your own ${keys.join(', ')} in Connections → Tools → ${name} → Edit, then` : ' In Connections → Tools,'} turn it on.`,
    catalog: null,
  };
}
