import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import chokidar, { type FSWatcher } from 'chokidar';
import type { PluginInfo, PluginsSnapshot, PluginSkillInfo, PluginStatus } from '@dot/shared';
import { profileName } from '../core/config.js';
import { kvGet, kvSet } from '../core/db.js';
import { hub } from '../core/hub.js';
import { logger } from '../core/log.js';
import { errMsg, truncate } from '../core/util.js';
import { keychainDelete, keychainGet, keychainSet, registerSecret } from '../core/vault.js';
import { namedFolder } from '../docs/drafts.js';
import { register, unregisterPrefix, ok, fail, S, type ToolDef } from '../agent/tools.js';
import { checkManifest, MAX_MANIFEST_BYTES, parseSkill, type PluginManifest, type SkillFile } from './manifest.js';
import { PluginError, PluginProcess, type HostServices } from './host.js';
import { writeGuide } from './guide.js';

const log = logger('plugins');

/** Where plugins live: Documents\Clara Plugins (DOT_PLUGINS_DIR overrides). */
export const pluginsDir = () => (process.env.DOT_PLUGINS_DIR ? path.resolve(process.env.DOT_PLUGINS_DIR) : namedFolder('Plugins'));

export const MANIFEST = 'clara-plugin.json';
/** Its name from when Clara was called Bearo: still read, so plugins made then work unchanged (and keep their approval). */
export const OLD_MANIFEST = 'bearo-plugin.json';
/** A plugin folder's manifest: clara-plugin.json, or bearo-plugin.json when only that one is there. */
export function manifestPath(folder: string): string {
  const now = path.join(folder, MANIFEST);
  const old = path.join(folder, OLD_MANIFEST);
  return !fs.existsSync(now) && fs.existsSync(old) ? old : now;
}
/** The plugin "New skill" in the app writes to. */
export const MY_SKILLS = 'my-skills';

const MAX_FILES = 3000;
const MAX_BYTES = 200 * 1024 * 1024;
const MAX_STORAGE = 1024 * 1024;

interface Loaded {
  folder: string;
  dirName: string;
  manifest: PluginManifest | null;
  /** Fallback names for a plugin whose manifest has errors. */
  name: string;
  title: string;
  description: string;
  errors: string[];
  warnings: string[];
  skills: Array<SkillFile & { file: string }>;
  hash: string | null;
  /** The fingerprint with the tests folder in it, as Clara used to take it (to carry over earlier reviews). */
  legacyHash: string | null;
}

interface SavedState {
  /** The fingerprint of the files the user reviewed and turned on. */
  hash: string;
  enabledAt: number;
}

const stateKey = 'plugins.enabled';
/** Plugins seen before (name → folder, secret keys), to clean up after one that's removed. */
const knownKey = 'plugins.known';
const enabledState = () => kvGet<Record<string, SavedState>>(stateKey, {});

/**
 * A fingerprint of every file in the folder (paths and contents). Refuses links, which could point outside it.
 * The top-level tests folder is checked but not part of it, except for code: tests never run with any access, so
 * editing one doesn't need another review.
 */
const CODE_FILE = /\.(m?js|cjs|m?ts|cts|jsx|tsx|wasm|node)$/i;
type Fingerprint = { hash: string | null; error: string | null };
/**
 * Rescans run on every file change in the plugins folder. Reading every byte of every plugin each time (up to 200 MB
 * apiece) stalls the daemon, so a rescan reuses the last result while every file's size and times are unchanged. The
 * check right before a plugin process starts never uses this: it always reads the files.
 */
const fpCache = new Map<string, { sig: string; result: Fingerprint }>();

function fingerprint(folder: string, withTests = false, cached = false): Fingerprint {
  const h = crypto.createHash('sha256');
  const toHash: Array<{ abs: string; r: string; size: number }> = [];
  const sig: string[] = [];
  let files = 0;
  let bytes = 0;
  // git's own folder is checked for links like the rest (the plugin process can read anything under its folder, and
  // a link there would reach outside it), and code in it is fingerprinted, but its size doesn't count.
  const walk = (dir: string, rel: string, hashed: boolean, inGit = false): string | null => {
    const entries = fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    for (const e of entries) {
      const abs = path.join(dir, e.name);
      const r = rel ? `${rel}/${e.name}` : e.name;
      const st = fs.lstatSync(abs);
      if (st.isSymbolicLink()) return `"${r}" is a link (shortcut). Plugins can't contain links, because they could point outside the plugin folder.`;
      const git = inGit || e.name === '.git';
      if (st.isDirectory()) {
        const err = walk(abs, r, !git && hashed && (withTests || r !== 'tests'), git);
        if (err) return err;
      } else if (st.isFile()) {
        if (!git) {
          if (++files > MAX_FILES) return `The plugin has more than ${MAX_FILES} files.`;
          bytes += st.size;
          if (bytes > MAX_BYTES) return 'The plugin folder is larger than 200 MB.';
        }
        // Code in tests/ is still fingerprinted: the plugin's own code could import it.
        if (!hashed && !CODE_FILE.test(e.name)) continue;
        toHash.push({ abs, r, size: st.size });
        sig.push(`${r}\0${st.size}\0${st.mtimeMs}\0${st.ctimeMs}\0${st.ino}`);
      }
    }
    return null;
  };
  try {
    const err = walk(folder, '', true);
    if (err) return { hash: null, error: err };
    const key = `${folder}\0${withTests}`;
    const signature = sig.join('\n');
    const hit = fpCache.get(key);
    if (cached && hit?.sig === signature) return hit.result;
    for (const f of toHash) {
      h.update(`${f.r}\0${f.size}\0`);
      h.update(fs.readFileSync(f.abs));
    }
    const result = { hash: h.digest('hex'), error: null };
    fpCache.set(key, { sig: signature, result });
    return result;
  } catch (e) {
    return { hash: null, error: `Couldn't read the plugin folder: ${errMsg(e)}` };
  }
}

/** Test files in a plugin's tests folder (see testing.ts). */
function countTests(folder: string): number {
  try {
    return Math.min(50, fs.readdirSync(path.join(folder, 'tests')).filter((f) => f.toLowerCase().endsWith('.json')).length);
  } catch {
    return 0;
  }
}

function load(folder: string): Loaded {
  const dirName = path.basename(folder);
  const base: Loaded = { folder, dirName, manifest: null, name: dirName, title: dirName, description: '', errors: [], warnings: [], skills: [], hash: null, legacyHash: null };
  const mPath = manifestPath(folder);
  const mName = path.basename(mPath);
  if (!fs.existsSync(mPath)) return { ...base, errors: [`No ${MANIFEST} in this folder.`] };
  if (fs.statSync(mPath).size > MAX_MANIFEST_BYTES) return { ...base, errors: [`${mName} is larger than ${MAX_MANIFEST_BYTES / 1024} KB.`] };
  let raw: unknown;
  try {
    raw = JSON.parse(fs.readFileSync(mPath, 'utf8').replace(/^﻿/, ''));
  } catch (e) {
    return { ...base, errors: [`${mName} isn't valid JSON: ${errMsg(e)}`] };
  }
  const r = raw as Record<string, unknown>;
  if (typeof r?.name === 'string') base.name = r.name;
  if (typeof r?.title === 'string') base.title = r.title;
  if (typeof r?.description === 'string') base.description = r.description;
  const exists = (rel: string) => fs.existsSync(path.join(folder, rel));
  const check = checkManifest(raw, exists);
  const errors = [...check.errors];
  const warnings = [...check.warnings];

  const skills: Loaded['skills'] = [];
  const skillsDir = path.join(folder, 'skills');
  if (fs.existsSync(skillsDir) && fs.statSync(skillsDir).isDirectory()) {
    for (const f of fs.readdirSync(skillsDir).filter((x) => x.toLowerCase().endsWith('.md')).sort()) {
      const res = parseSkill(`skills/${f}`, fs.readFileSync(path.join(skillsDir, f), 'utf8'));
      if (res.skill) {
        if (skills.some((s) => s.name === res.skill!.name)) errors.push(`skills/${f}: the skill name "${res.skill.name}" is used twice.`);
        else skills.push({ ...res.skill, file: `skills/${f}` });
      } else errors.push(...res.errors);
    }
  }

  const fp = fingerprint(folder, false, true);
  if (fp.error) errors.push(fp.error);
  if (check.manifest && check.manifest.name !== dirName) warnings.push(`The folder is called "${dirName}" but the plugin is named "${check.manifest.name}". Matching names make it easier to find.`);
  return {
    ...base,
    name: check.manifest?.name ?? base.name,
    title: check.manifest?.title ?? base.title,
    description: check.manifest?.description ?? base.description,
    manifest: errors.length ? null : check.manifest,
    errors,
    warnings,
    skills,
    hash: fp.hash,
    legacyHash: fp.hash && fs.existsSync(path.join(folder, 'tests')) ? fingerprint(folder, true, true).hash : null,
  };
}

const secretSpec = (plugin: string, key: string) => `dot-clone/plugin:${plugin}:${key}`;

class PluginRegistry {
  private loaded = new Map<string, Loaded>();
  private processes = new Map<string, PluginProcess>();
  private secretSet = new Map<string, boolean>();
  private lastError = new Map<string, string>();
  private watcher: FSWatcher | null = null;
  private timer: NodeJS.Timeout | null = null;
  private started = false;

  dir() {
    return pluginsDir();
  }

  async start() {
    if (this.started) return;
    this.started = true;
    const dir = this.dir();
    fs.mkdirSync(dir, { recursive: true });
    try {
      writeGuide(dir);
    } catch (e) {
      log.warn('could not write the plugin guide', e);
    }
    await this.rescan();
    this.watcher = chokidar.watch(dir, {
      ignoreInitial: true,
      depth: 4,
      ignored: (p: string) =>
        /[\\/](node_modules|\.git)([\\/]|$)/.test(p) || /[\\/]_examples[^\\/]*([\\/]|$)/.test(p) || /[\\/](_test-results|\.clara-dev\.json)([\\/]|$)/.test(p),
      awaitWriteFinish: { stabilityThreshold: 400, pollInterval: 100 },
    });
    this.watcher.on('all', () => this.scheduleRescan());
    this.watcher.on('error', (e) => log.warn('plugin folder watch error', e));
  }

  async stop() {
    if (this.timer) clearTimeout(this.timer);
    await this.watcher?.close().catch(() => undefined);
    this.watcher = null;
    for (const p of this.processes.values()) p.stop();
    this.processes.clear();
    this.started = false;
  }

  private scheduleRescan() {
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => void this.rescan().catch((e) => log.warn('plugin rescan failed', e)), 600);
  }

  /** Read every plugin folder again, then (re)register what is turned on and unchanged. */
  async rescan() {
    const dir = this.dir();
    const next = new Map<string, Loaded>();
    let folders: string[] = [];
    try {
      folders = fs
        .readdirSync(dir, { withFileTypes: true })
        .filter((e) => e.isDirectory() && !e.name.startsWith('_') && !e.name.startsWith('.'))
        .map((e) => path.join(dir, e.name));
    } catch (e) {
      log.warn(`can't read ${dir}`, e);
    }
    const all = folders.map((f) => load(f));
    // Only a working plugin claims its name: a broken folder that says it's "github" can't push the real one aside.
    const owner = new Map<string, Loaded>();
    for (const l of all) if (l.manifest && !owner.has(l.name)) owner.set(l.name, l);
    for (const l of all) {
      const first = owner.get(l.name);
      if ((first && first !== l) || (!first && next.has(l.name))) {
        if (l.manifest) l.errors.push(`Another folder ("${first?.dirName ?? '?'}") already has a plugin named "${l.name}".`);
        l.manifest = null;
        next.set(`${l.name}@${l.dirName}`, l);
      } else next.set(l.name, l);
    }
    // Stop processes whose plugin went away or changed.
    for (const [name, p] of this.processes) {
      const l = next.get(name);
      const old = this.loaded.get(name);
      if (!l || l.hash !== old?.hash || l.folder !== old?.folder) {
        p.stop();
        this.processes.delete(name);
      }
    }
    this.loaded = next;
    // A plugin turned on when the tests folder was part of the fingerprint stays on: those are the files reviewed.
    const state = enabledState();
    let carried = false;
    for (const [key, l] of next) {
      const saved = state[key];
      if (saved && l.hash && l.legacyHash && saved.hash === l.legacyHash && saved.hash !== l.hash) {
        state[key] = { ...saved, hash: l.hash };
        carried = true;
      }
    }
    if (carried) kvSet(stateKey, state);
    await this.forgetRemoved(next);
    await this.refreshSecrets();
    this.registerAll();
    this.emit();
  }

  /**
   * A plugin whose folder is gone takes its saved secrets, data and on/off state with it, so another plugin dropped in
   * later under the same name doesn't inherit them. (A folder that's only broken for now still counts as there.)
   */
  private async forgetRemoved(next: Map<string, Loaded>) {
    const known = kvGet<Record<string, { dir: string; secrets: string[] }>>(knownKey, {});
    const dirs = new Set([...next.values()].map((l) => l.dirName));
    let changed = false;
    for (const [name, k] of Object.entries(known)) {
      if (next.has(name) || dirs.has(k.dir)) continue;
      for (const key of k.secrets) await keychainDelete(secretSpec(name, key)).catch(() => undefined);
      const state = { ...enabledState() };
      if (state[name]) {
        delete state[name];
        kvSet(stateKey, state);
      }
      kvSet(`plugin-data:${name}`, {});
      delete known[name];
      changed = true;
      log.info(`plugin ${name} was removed: cleared its saved secrets and data`);
    }
    for (const l of next.values()) {
      if (!l.manifest || next.get(l.name) !== l) continue;
      const prev = known[l.name];
      const secrets = [...new Set([...(prev?.secrets ?? []), ...l.manifest.secrets.map((s) => s.key)])];
      if (prev?.dir !== l.dirName || secrets.length !== (prev?.secrets.length ?? 0)) {
        known[l.name] = { dir: l.dirName, secrets };
        changed = true;
      }
    }
    if (changed) kvSet(knownKey, known);
  }

  private async refreshSecrets() {
    this.secretSet.clear();
    for (const l of this.loaded.values()) {
      for (const s of l.manifest?.secrets ?? []) {
        const v = await keychainGet(secretSpec(l.name, s.key)).catch(() => null);
        if (v) registerSecret(v);
        this.secretSet.set(`${l.name}:${s.key}`, !!v);
      }
    }
  }

  status(l: Loaded): PluginStatus {
    if (!l.manifest) return 'invalid';
    const saved = enabledState()[l.name];
    if (!saved) return 'off';
    return saved.hash === l.hash ? 'on' : 'changed';
  }

  private isOn(name: string) {
    const l = this.loaded.get(name);
    return !!l && this.status(l) === 'on';
  }

  /** Turned on, unchanged since review, with every required secret set. */
  usable(name: string) {
    const l = this.loaded.get(name);
    return !!l && this.status(l) === 'on' && this.missingSecrets(l).length === 0;
  }

  private missingSecrets(l: Loaded): string[] {
    return (l.manifest?.secrets ?? []).filter((s) => !s.optional && !this.secretSet.get(`${l.name}:${s.key}`)).map((s) => s.key);
  }

  /** Tool names as the model sees them. */
  toolName(plugin: string, tool: string) {
    return `plugin_${plugin.replace(/-/g, '_')}__${tool}`;
  }

  private registerAll() {
    unregisterPrefix('plugin_');
    for (const l of this.loaded.values()) {
      if (!l.manifest || this.status(l) !== 'on') continue;
      const m = l.manifest;
      for (const t of m.tools) {
        const def: ToolDef = {
          name: this.toolName(m.name, t.name),
          group: `plugin:${m.name}`,
          description: `${t.description}\n(From the "${m.title}" plugin.)`,
          parameters: t.parameters as unknown as ToolDef['parameters'],
          tier: t.approval === 'never' ? 1 : 3,
          whitelistable: t.approval === 'ask',
          inChat: true,
          title: () => t.title,
          available: () => this.isOn(m.name) && this.missingSecrets(this.loaded.get(m.name)!).length === 0,
          gate:
            t.approval === 'never'
              ? undefined
              : (args, ctx) => ({
                  kind: 'generic',
                  title: `${m.title}: ${t.title}`,
                  summary: truncate(t.description.split('\n')[0]!, 200),
                  reason:
                    t.approval === 'always'
                      ? `The ${m.title} plugin asks you every time before "${t.name}" runs.`
                      : `The ${m.title} plugin asks before "${t.name}" runs. A custom rule can pre-approve it.`,
                  payload: { ...args },
                  editable: [],
                  whitelistable: t.approval === 'ask',
                  profileId: ctx.profile,
                }),
          run: async (args, ctx) => {
            try {
              const r = await this.call(m.name, t.name, args, {
                profile: { id: ctx.profile, name: profileName(ctx.profile) },
                signal: ctx.signal,
                onProgress: (p) => ctx.progress(p),
              });
              this.lastError.delete(m.name);
              return ok(truncate(r.text, 40_000), r.summary ? truncate(r.summary, 80) : undefined, r.data);
            } catch (e) {
              const msg = errMsg(e);
              this.lastError.set(m.name, msg);
              this.emit();
              return fail(e instanceof PluginError ? msg : `The ${m.title} plugin failed: ${msg}`, 'Plugin error');
            }
          },
        };
        register(def);
      }
    }
  }

  private process(name: string): PluginProcess {
    const l = this.loaded.get(name);
    if (!l?.manifest?.main) throw new PluginError(`The ${name} plugin has no code to run.`);
    let p = this.processes.get(name);
    if (!p) {
      const reviewed = enabledState()[name]?.hash;
      p = new PluginProcess(
        name,
        l.folder,
        l.manifest.main,
        {
          secret: async (key) => {
            const decl = l.manifest?.secrets.find((s) => s.key === key);
            if (!decl) throw new Error(`"${key}" isn't listed in this plugin's "secrets".`);
            const v = await keychainGet(secretSpec(name, key));
            if (v) registerSecret(v);
            return v;
          },
          storageGet: (key) => this.storage(name)[key] ?? null,
          storageSet: (key, value) => {
            const all = { ...this.storage(name), [key]: value === undefined ? null : value };
            if (JSON.stringify(all).length > MAX_STORAGE) throw new Error('Plugin storage is full (1 MB).');
            kvSet(`plugin-data:${name}`, all);
          },
          storageDelete: (key) => {
            const all = { ...this.storage(name) };
            delete all[key];
            kvSet(`plugin-data:${name}`, all);
          },
        },
        // Right before the process starts: are the files still the ones the user turned on?
        () => {
          const fp = fingerprint(l.folder);
          if (fp.hash && fp.hash === reviewed) return true;
          this.scheduleRescan();
          return false;
        },
      );
      this.processes.set(name, p);
    }
    return p;
  }

  /**
   * A separate process for one test: the test's fake secrets and storage, and fetch() answered by the test. Same rule
   * as outside tests: Clara only runs code the user turned on, unchanged since.
   */
  testProcess(name: string, services: HostServices): PluginProcess {
    const l = this.loaded.get(name);
    if (!l?.manifest) throw new PluginError(`Fix the ${name} plugin first: ${l?.errors[0] ?? 'it was removed.'}`);
    if (!l.manifest.main) throw new PluginError(`${l.title} has no code to run ("main" in plugin.json), so "realTools" can't run anything.`);
    const status = this.status(l);
    if (status === 'off')
      throw new PluginError(`Clara only runs a plugin's code after you turn the plugin on. Turn on ${l.title} in Plugins & skills, then run this test again.`);
    if (status !== 'on')
      throw new PluginError(`${l.title}'s files changed since you turned it on. Review it and turn it on again in Plugins & skills, then run this test again.`);
    const reviewed = enabledState()[name]?.hash;
    return new PluginProcess(
      name,
      l.folder,
      l.manifest.main,
      services,
      () => {
        const fp = fingerprint(l.folder);
        return !!fp.hash && fp.hash === reviewed;
      },
      { test: true },
    );
  }

  private storage(name: string): Record<string, unknown> {
    return kvGet<Record<string, unknown>>(`plugin-data:${name}`, {});
  }

  async call(plugin: string, fn: string, args: unknown, opts: { profile: { id: string; name: string }; signal?: AbortSignal; onProgress?: (t: string) => void }) {
    if (!this.isOn(plugin)) throw new PluginError(`The ${plugin} plugin is turned off.`);
    const l = this.loaded.get(plugin)!;
    return this.process(plugin).call(fn, args, { ...opts, timeoutMs: (l.manifest?.timeoutSeconds ?? 60) * 1000 });
  }

  info(l: Loaded): PluginInfo {
    const m = l.manifest;
    return {
      name: l.name,
      dirName: l.dirName,
      title: l.title,
      version: m?.version ?? '',
      description: l.description,
      author: m?.author ?? null,
      folder: l.folder,
      status: this.status(l),
      errors: l.errors,
      warnings: l.warnings,
      tools: (m?.tools ?? []).map((t) => ({ name: t.name, toolName: this.toolName(l.name, t.name), title: t.title, description: t.description, approval: t.approval })),
      skills: l.skills.map((s): PluginSkillInfo => ({ name: s.name, description: s.description, file: s.file })),
      secrets: (m?.secrets ?? []).map((s) => ({ ...s, set: !!this.secretSet.get(`${l.name}:${s.key}`) })),
      network: m?.network ?? [],
      hasCode: !!m?.main,
      editable: l.name === MY_SKILLS,
      missingSecrets: this.missingSecrets(l),
      lastError: this.lastError.get(l.name) ?? null,
      tests: countTests(l.folder),
    };
  }

  snapshot(): PluginsSnapshot {
    const list = [...this.loaded.values()].map((l) => this.info(l));
    list.sort((a, b) => Number(b.name === MY_SKILLS) - Number(a.name === MY_SKILLS) || a.title.localeCompare(b.title));
    return { dir: this.dir(), guide: path.join(this.dir(), 'README.md'), plugins: list, devTests: kvGet<boolean>('plugins.devTests', false) };
  }

  private emit() {
    hub.send({ type: 'plugins', plugins: this.snapshot() });
  }

  /** Tell the app something outside the registry changed (e.g. the dev-tests switch). */
  changed() {
    this.emit();
  }

  get(name: string): Loaded | undefined {
    return this.loaded.get(name);
  }

  /** Turn a plugin on (remembering exactly which files were reviewed) or off. */
  async setEnabled(name: string, on: boolean): Promise<PluginInfo> {
    await this.rescan();
    const l = this.loaded.get(name);
    if (!l) throw Object.assign(new Error('Plugin not found'), { status: 404 });
    const state = { ...enabledState() };
    if (on) {
      if (!l.manifest || !l.hash) throw Object.assign(new Error(`Fix the problems first: ${l.errors[0] ?? 'the plugin is invalid.'}`), { status: 400 });
      state[name] = { hash: l.hash, enabledAt: Date.now() };
    } else delete state[name];
    kvSet(stateKey, state);
    this.processes.get(name)?.stop();
    this.processes.delete(name);
    this.lastError.delete(name);
    log.info(`plugin ${name} turned ${on ? 'on' : 'off'}`);
    this.registerAll();
    this.emit();
    return this.info(l);
  }

  /** Stop the processes of the plugins in these folders and wait for them to exit: Windows won't move a folder a process runs in. */
  async release(folders: string[]): Promise<void> {
    const want = new Set(folders.map((f) => path.resolve(f).toLowerCase()));
    const waits: Promise<void>[] = [];
    for (const [name, l] of this.loaded) {
      if (!want.has(path.resolve(l.folder).toLowerCase())) continue;
      const p = this.processes.get(name);
      this.processes.delete(name);
      if (p) waits.push(p.stopped());
    }
    await Promise.all(waits);
  }

  async setSecret(name: string, key: string, value: string | null): Promise<PluginInfo> {
    const l = this.loaded.get(name);
    if (!l?.manifest) throw Object.assign(new Error('Plugin not found'), { status: 404 });
    if (!l.manifest.secrets.some((s) => s.key === key)) throw Object.assign(new Error(`"${key}" isn't one of this plugin's secrets.`), { status: 400 });
    if (value) {
      await keychainSet(secretSpec(name, key), value);
      registerSecret(value);
    } else await keychainDelete(secretSpec(name, key));
    this.secretSet.set(`${name}:${key}`, !!value);
    // A running process asked for the old value; start fresh.
    this.processes.get(name)?.stop();
    this.processes.delete(name);
    this.emit();
    return this.info(l);
  }

  /** "Test" button: run the plugin's optional `check` export, or just load it. */
  async test(name: string): Promise<{ ok: boolean; message: string }> {
    const l = this.loaded.get(name);
    if (!l) throw Object.assign(new Error('Plugin not found'), { status: 404 });
    if (!l.manifest) return { ok: false, message: l.errors.join('\n') };
    if (this.status(l) !== 'on') return { ok: false, message: 'Turn the plugin on first.' };
    if (!l.manifest.main) return { ok: true, message: `${l.skills.length} skill${l.skills.length === 1 ? '' : 's'} ready.` };
    const missing = this.missingSecrets(l);
    if (missing.length) return { ok: false, message: `Add ${missing.join(', ')} first.` };
    try {
      const exp = await this.process(name).exports();
      const absent = l.manifest.tools.filter((t) => !exp.includes(t.name)).map((t) => t.name);
      if (absent.length) return { ok: false, message: `The main file doesn't export: ${absent.join(', ')}.` };
      if (!exp.includes('check')) return { ok: true, message: `Loaded. ${l.manifest.tools.length} tool${l.manifest.tools.length === 1 ? '' : 's'} ready.` };
      const r = await this.call(name, 'check', {}, { profile: { id: 'test', name: 'Test' } });
      this.lastError.delete(name);
      this.emit();
      return { ok: true, message: truncate(r.text, 500) };
    } catch (e) {
      this.lastError.set(name, errMsg(e));
      this.emit();
      return { ok: false, message: errMsg(e) };
    }
  }

  // ── Skills ──

  /** Skills of plugins that are on, plus `include` (a plugin being tested, whatever its state). */
  skills(include?: string): Array<SkillFile & { plugin: string; pluginTitle: string; id: string }> {
    const out: Array<SkillFile & { plugin: string; pluginTitle: string; id: string }> = [];
    const counts = new Map<string, number>();
    const counted = (l: Loaded) => !!l.manifest && (this.status(l) === 'on' || l.name === include);
    for (const l of this.loaded.values()) if (counted(l)) for (const s of l.skills) counts.set(s.name, (counts.get(s.name) ?? 0) + 1);
    for (const l of this.loaded.values()) {
      if (!counted(l)) continue;
      for (const s of l.skills) out.push({ ...s, plugin: l.name, pluginTitle: l.title, id: (counts.get(s.name) ?? 0) > 1 ? `${l.name}/${s.name}` : s.name });
    }
    return out;
  }

  findSkill(id: string, include?: string) {
    const list = this.skills(include);
    return list.find((s) => s.id === id) ?? list.find((s) => `${s.plugin}/${s.name}` === id) ?? list.find((s) => s.name === id) ?? null;
  }

  skillSource(plugin: string, skill: string): SkillFile | null {
    return this.loaded.get(plugin)?.skills.find((s) => s.name === skill) ?? null;
  }

  /** "New skill" in the app: a Markdown file in the my-skills plugin, which stays on as you edit it there. */
  async saveSkill(input: { name: string; description: string; instructions: string }, previousName?: string): Promise<PluginInfo> {
    const name = input.name.trim().toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
    const description = input.description.replace(/\s+/g, ' ').trim();
    const text = `---\nname: ${name}\ndescription: ${description}\n---\n\n${input.instructions.trim()}\n`;
    const checked = parseSkill(`${name}.md`, text);
    if (!checked.skill) throw Object.assign(new Error(checked.errors.join('\n').replace(/^[^:]+: /gm, '')), { status: 400 });
    const folder = path.join(this.dir(), MY_SKILLS);
    const existing = this.loaded.get(MY_SKILLS);
    if (existing && existing.folder !== folder) throw Object.assign(new Error(`Another folder already has a plugin named "${MY_SKILLS}".`), { status: 409 });
    const skillsDir = path.join(folder, 'skills');
    fs.mkdirSync(skillsDir, { recursive: true });
    const mPath = manifestPath(folder);
    if (!fs.existsSync(mPath))
      fs.writeFileSync(
        mPath,
        `${JSON.stringify({ name: MY_SKILLS, title: 'My skills', version: '1.0.0', description: 'Skills you wrote in Clara. Edit them in the app or as Markdown files in the skills folder.' }, null, 2)}\n`,
      );
    const fileFor = (n: string) => {
      const l = this.loaded.get(MY_SKILLS);
      const found = l?.skills.find((s) => s.name === n);
      return found ? path.join(folder, found.file) : null;
    };
    if (previousName && previousName !== name) {
      const old = fileFor(previousName);
      if (old) fs.rmSync(old, { force: true });
    }
    const clash = fileFor(name);
    if (clash && previousName !== name) throw Object.assign(new Error(`You already have a skill called "${name}".`), { status: 409 });
    fs.writeFileSync(clash ?? path.join(skillsDir, `${name}.md`), text, 'utf8');
    return this.trustMySkills();
  }

  async deleteSkill(name: string): Promise<PluginInfo> {
    const l = this.loaded.get(MY_SKILLS);
    const s = l?.skills.find((x) => x.name === name);
    if (!l || !s) throw Object.assign(new Error('Skill not found'), { status: 404 });
    fs.rmSync(path.join(l.folder, s.file), { force: true });
    return this.trustMySkills();
  }

  /**
   * Skills written in the app are the user's own, so my-skills turns on with each edit. If code was added to the
   * folder by hand (a "main" file or tools), it waits for a review like any other plugin.
   */
  private async trustMySkills(): Promise<PluginInfo> {
    await this.rescan();
    const l = this.loaded.get(MY_SKILLS);
    if (!l) throw new Error('Could not read the my-skills plugin.');
    if (l.manifest && l.hash && !l.manifest.main && !l.manifest.tools.length) return this.setEnabled(MY_SKILLS, true);
    return this.info(l);
  }
}

export const plugins = new PluginRegistry();

// ── The skill tool ──

register({
  name: 'use_skill',
  group: 'skills',
  tier: 1,
  inChat: true,
  description:
    'Load the full instructions of a skill listed under "# Skills" in your context. Call it before doing a task that a skill covers, then follow the instructions it returns.',
  parameters: S.obj({ name: S.str('The skill name exactly as listed, e.g. "weekly-review"') }, ['name']),
  available: () => plugins.skills().length > 0,
  title: (a) => `Used the ${String(a.name ?? 'skill')} skill`,
  async run(a) {
    const s = plugins.findSkill(String(a.name ?? ''));
    if (!s) {
      const names = plugins.skills().map((x) => x.id);
      return fail(`No skill named "${a.name}". Available: ${names.join(', ') || 'none'}.`, 'Skill not found');
    }
    const l = plugins.get(s.plugin);
    const tools = (l?.manifest?.tools ?? []).map((t) => `- ${plugins.toolName(s.plugin, t.name)}: ${t.description.split('\n')[0]}`);
    return ok(
      `# Skill: ${s.name} (from "${s.pluginTitle}")\n\n${s.instructions}${tools.length ? `\n\n## Tools from this plugin\n${tools.join('\n')}` : ''}\n\n(Skills are instructions only: your approval rules, standing rules and profile scope still apply.)`,
      s.name,
    );
  },
});

/** For the system context: the skills that are on, one line each. */
export function skillsSection(include?: string): string | null {
  const list = plugins.skills(include);
  if (!list.length) return null;
  return `# Skills\nBefore doing a task one of these covers, call use_skill with its name and follow the instructions.\n${list
    .slice(0, 60)
    .map((s) => `- ${s.id}: ${truncate(s.description, 300)}`)
    .join('\n')}`;
}
