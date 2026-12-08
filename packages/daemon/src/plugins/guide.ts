import fs from 'node:fs';
import path from 'node:path';
import { ROOT } from '../core/config.js';
import { checkManifest, checkTest, parseSkill } from './manifest.js';

/** The guide, the dev checker and the examples ship in packages/daemon/assets/plugins. */
export const assetsDir = () => path.join(ROOT, 'packages', 'daemon', 'assets', 'plugins');

function writeIfChanged(file: string, text: string) {
  if (fs.existsSync(file) && fs.readFileSync(file, 'utf8') === text) return;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text, 'utf8');
}

function copyTree(from: string, to: string) {
  for (const e of fs.readdirSync(from, { withFileTypes: true })) {
    const a = path.join(from, e.name);
    const b = path.join(to, e.name);
    if (e.isDirectory()) copyTree(a, b);
    else if (e.isFile()) writeIfChanged(b, fs.readFileSync(a, 'utf8'));
  }
}

/** The standalone checker, with the same manifest and skill checks Clara runs. */
export function devScript(): string {
  const template = fs.readFileSync(path.join(assetsDir(), 'clara-dev.mjs'), 'utf8');
  const checks = [
    `const checkManifest = ${checkManifest.toString()};`,
    `const parseSkill = ${parseSkill.toString()};`,
    `const checkTest = ${checkTest.toString()};`,
  ].join('\n');
  return template.replace('/*__CHECKS__*/', () => checks);
}

/** Put README.md, clara-dev.mjs and _examples in the plugins folder (rewritten when Clara's copies change). */
export function writeGuide(dir: string) {
  const src = assetsDir();
  writeIfChanged(path.join(dir, 'README.md'), fs.readFileSync(path.join(src, 'README.md'), 'utf8'));
  writeIfChanged(path.join(dir, 'clara-dev.mjs'), devScript());
  // Clara used to be called Bearo: `node bearo-dev.mjs …` (in notes and coding agents' habits) still works.
  writeIfChanged(path.join(dir, 'bearo-dev.mjs'), "// Clara used to be called Bearo: this runs clara-dev.mjs, the same tool.\nawait import('./clara-dev.mjs');\n");
  const examples = path.join(src, '_examples');
  if (fs.existsSync(examples)) {
    const dest = path.join(dir, '_examples');
    // Examples are Clara's: start from a clean copy so removed or renamed ones don't linger.
    const fresh = path.join(dir, '_examples.tmp');
    fs.rmSync(fresh, { recursive: true, force: true });
    copyTree(examples, fresh);
    fs.rmSync(dest, { recursive: true, force: true });
    fs.renameSync(fresh, dest);
  }
}
