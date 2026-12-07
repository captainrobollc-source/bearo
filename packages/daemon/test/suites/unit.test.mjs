import path from 'node:path';
import { pathToFileURL } from 'node:url';
const dist = process.argv[2];
// Two profiles, as these checks are about telling them apart.
(await import('../fixtures/workspace.mjs')).twoProfiles();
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
const { mentionedProfiles } = await imp('core/config.js');
const { evalCondition } = await imp('agent/permissions.js');
const { parseWhen, fmtWhen } = await imp('core/util.js');
await imp('tools/machine.js');
const { getTool } = await imp('agent/tools.js');
let fails = 0;
const t = (name, got, want) => { const ok = JSON.stringify(got) === JSON.stringify(want); if (!ok) fails++; console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}: ${JSON.stringify(got)}`); };
t('"what are your business hours"', mentionedProfiles('what are your business hours'), []);
t('"book a personal day"', mentionedProfiles('book a personal day'), []);
t('"check my business inbox"', mentionedProfiles('check my business inbox'), ['business']);
t('"#personal and #business"', mentionedProfiles('compare #personal and #business'), ['personal', 'business']);
t('"Personal calendar"', mentionedProfiles('anything on my Personal calendar?'), ['personal']);
t('contains: all recipients internal', evalCondition(['a@work.com', 'b@work.com'], { field: 'to', op: 'contains', value: '@work.com' }), true);
t('contains: one outside recipient', evalCondition(['a@work.com', 'x@gmail.com'], { field: 'to', op: 'contains', value: '@work.com' }), false);
t('contains: empty list', evalCondition([], { field: 'to', op: 'contains', value: '@work.com' }), false);
t('matches: empty list', evalCondition([], { field: 'to', op: 'matches', value: '.*' }), false);
t('lte: missing amount', evalCondition(undefined, { field: 'amount', op: 'lte', value: 50 }), false);
t('lte: 20 <= 50', evalCondition(20, { field: 'amount', op: 'lte', value: 50 }), true);
t('parseWhen bare date is local day', parseWhen('2026-12-05').getDate(), 5);
t('fmtWhen all-day', /Dec 5/.test(fmtWhen('2026-12-05')), true);
const fsRead = getTool('fs_read');
for (const p of [path.join(SHORT, 'data', 'session.token'), `${path.join(REPO, 'data', 'session.token')}::$DATA`, `~/${HOME_REL}/data/dot.db`]) {
  let r; try { r = await fsRead.run({ path: p }, { profiles: ['personal'], profile: 'personal', task: { origin: 'chat' } }); } catch (e) { r = { isError: true, content: e.message }; }
  t(`fs_read ${p.slice(-40)} refused`, !!r.isError && /private data|valid file path/.test(r.content), true);
}
console.log(fails ? `\n${fails} FAILED` : '\nall passed');
process.exit(fails ? 1 : 0);
