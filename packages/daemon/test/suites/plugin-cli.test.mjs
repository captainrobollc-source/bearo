// clara-dev.mjs, the plugin checker Clara writes into the plugins folder: generate it the way Clara does, then run its
// "check" on every bundled example and its "run" on one, offline. A check function that leans on something outside
// itself (a constant beside it in manifest.ts) only fails here, when the copy runs on its own.
// Usage: node test/suites/plugin-cli.test.mjs <daemon build dir> <scratch dir>
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const [dist, scratch] = process.argv.slice(2);
const imp = (p) => import(pathToFileURL(path.join(dist, p)).href);
const { writeGuide } = await imp('plugins/guide.js');

let fails = 0;
const ok = (cond, name, extra = '') => {
  if (!cond) fails++;
  console.log(`${cond ? 'ok  ' : 'FAIL'} ${name}${extra ? ` — ${extra}` : ''}`);
};
const clip = (s) => s.replace(/\s+/g, ' ').trim().slice(-220);

const dir = path.join(scratch, 'plugins');
fs.mkdirSync(dir, { recursive: true });
writeGuide(dir);
const cli = path.join(dir, 'clara-dev.mjs');
ok(fs.existsSync(cli) && !fs.readFileSync(cli, 'utf8').includes('/*__CHECKS__*/'), 'the checker is written with the checks filled in');

// Its secrets come from CLARA_SECRET_*: none may leak in from whoever runs the tests.
const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(CLARA|BEARO)_SECRET_/.test(k)));
const cliRun = (...args) => {
  const r = spawnSync(process.execPath, [cli, ...args], { cwd: dir, env, encoding: 'utf8', timeout: 60_000 });
  return { code: r.status, out: `${r.stdout ?? ''}${r.stderr ?? ''}` };
};
const crashed = (out) => /ReferenceError|TypeError|SyntaxError|is not defined|node:internal/.test(out);

const examples = fs.readdirSync(path.join(dir, '_examples'), { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name);
ok(examples.length >= 4, 'the examples are copied too', examples.join(', '));
for (const name of examples) {
  const r = cliRun('check', path.join('_examples', name));
  ok(r.code === 0 && /All good/.test(r.out) && !crashed(r.out), `check passes on the "${name}" example`, r.code === 0 ? '' : clip(r.out));
}

// A broken plugin gets its problems listed, not a crash.
const broken = path.join(dir, 'broken');
fs.mkdirSync(broken, { recursive: true });
fs.writeFileSync(
  path.join(broken, 'clara-plugin.json'),
  JSON.stringify({ name: 'Broken Plugin', version: 'x', tools: Array.from({ length: 70 }, (_, i) => ({ name: `t${i}`, description: 'd' })), secrets: Array.from({ length: 25 }, (_, i) => ({ key: `K${i}` })) }),
);
let r = cliRun('check', 'broken');
ok(r.code === 1 && /at most 64 tools/.test(r.out) && /at most 20 secrets/.test(r.out) && !crashed(r.out), 'a plugin over the limits is told so', clip(r.out));

// "run": the tool loads under Clara's limits and runs until it needs what it doesn't have (here, the webhook secret).
r = cliRun('run', path.join('_examples', 'discord-webhook'), 'post_message', '{"message":"hi"}');
ok(r.code === 1 && /Add the Discord webhook URL/.test(r.out) && !crashed(r.out), 'run loads a tool and reports its own error', clip(r.out));
r = cliRun('run', path.join('_examples', 'discord-webhook'), 'no_such_tool');
ok(r.code === 1 && /No tool "no_such_tool"/.test(r.out) && !crashed(r.out), 'run names the tools when one doesn’t exist', clip(r.out));
r = cliRun();
ok(r.code === 0 && /Usage:/.test(r.out) && !crashed(r.out), 'no command prints how to use it', clip(r.out));

console.log(fails ? `\n${fails} FAILED` : '\nall passed');
process.exit(fails ? 1 : 0);
