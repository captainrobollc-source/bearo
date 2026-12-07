import path from 'node:path';
import { pathToFileURL } from 'node:url';
const dist = process.argv[2];
import { execFileSync } from 'node:child_process';
import os from 'node:os';
// The repo, from the build the runner passes in (packages/daemon/.test-build), and its 8.3 short name if Windows has one.
const REPO = path.resolve(dist, '..', '..', '..');
const shortName = (p) => {
  try {
    return execFileSync('cmd.exe', ['/d', '/s', '/c', `"for %I in ("${p}") do @echo %~sI"`], { encoding: 'utf8', windowsVerbatimArguments: true }).trim() || p;
  } catch {
    return p;
  }
};
const SHORT = shortName(REPO);
const HOME_REL = path.relative(os.homedir(), SHORT).replace(/\\/g, '/');
const imp = (p) => import(pathToFileURL(path.join(dist, p)).href);
await imp('tools/machine.js');
const { getTool } = await imp('agent/tools.js');
const fsRead = getTool('fs_read');
let fails = 0;
for (const [p, refuse] of [[path.join(SHORT, 'data', 'session.token'), true], [`~/${HOME_REL}/data/dot.db`, true], [`${path.join(REPO, 'data', 'session.token')}::$DATA`, true], [path.join(SHORT, 'README.md'), true]]) {
  let r; try { r = await fsRead.run({ path: p }, { profiles: ['personal'], profile: 'personal', task: { origin: 'chat' } }); } catch (e) { r = { isError: true, content: e.message }; }
  const refused = !!r.isError;
  if (refused !== refuse) fails++;
  console.log(`${refused === refuse ? 'ok  ' : 'FAIL'} ${p}: ${refused ? 'refused — ' + String(r.content).slice(0, 80) : 'read (' + String(r.content).length + ' chars)'}`);
}
console.log(fails ? `\n${fails} FAILED` : '\nall passed');
process.exit(fails ? 1 : 0);
