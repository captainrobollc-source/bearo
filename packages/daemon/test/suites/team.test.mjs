// Updates from GitHub and error reports, offline. Updates: a scratch "origin" repo stands in for GitHub and stub
// commands stand in for npm and the service, with a small server as Clara: a new commit is installed, a commit that
// doesn't build is undone (and not tried again), and a copy with its own changes or on another branch isn't touched.
// Reports: a fake GitHub API; errors are cleaned before they leave, a public repo is refused, a repeat isn't filed twice.
// Usage: node test/suites/team.test.mjs <daemon build dir> <scratch dir>
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const [dist, scratch] = process.argv.slice(2);
let fails = 0;
const ok = (cond, name, extra = '') => {
  if (!cond) fails++;
  console.log(`${cond ? 'ok  ' : 'FAIL'} ${name}${extra ? ` — ${extra}` : ''}`);
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const freePort = () =>
  new Promise((resolve) => {
    const s = net.createServer().listen(0, '127.0.0.1', () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
  });

// ─── a scratch GitHub ───
const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const origin = path.join(scratch, 'origin.git');
const work = path.join(scratch, 'work');
const dev = path.join(scratch, 'dev');
git(scratch, 'init', '--bare', '-b', 'main', origin);
git(scratch, 'clone', '-q', origin, dev);
for (const d of [dev]) {
  git(d, 'config', 'user.email', 'test@example.invalid');
  git(d, 'config', 'user.name', 'Test');
}
fs.writeFileSync(path.join(dev, 'a.txt'), 'a');
git(dev, 'add', '.');
git(dev, 'commit', '-qm', 'First version');
git(dev, 'push', '-q', 'origin', 'main');
git(scratch, 'clone', '-q', origin, work);
const commitAndPush = (file, text, msg) => {
  fs.writeFileSync(path.join(dev, file), text);
  git(dev, 'add', '.');
  git(dev, 'commit', '-qm', msg);
  git(dev, 'push', '-q', 'origin', 'main');
  return git(dev, 'rev-parse', 'HEAD');
};

// ─── a stand-in Clara: started and stopped by the stub service commands ───
const port = await freePort();
const fake = path.join(scratch, 'fake-clara.mjs');
const pidFile = path.join(scratch, 'fake.pid');
fs.writeFileSync(
  fake,
  `import fs from 'node:fs'; import http from 'node:http'; import { spawn } from 'node:child_process';
const [cmd] = process.argv.slice(2);
if (cmd === 'serve') { http.createServer((q, s) => s.end('ok')).listen(${port}, '127.0.0.1'); fs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); }
else if (cmd === 'start') { spawn(process.execPath, [${JSON.stringify(fake)}, 'serve'], { detached: true, stdio: 'ignore' }).unref(); }
else if (cmd === 'stop') { try { process.kill(Number(fs.readFileSync(${JSON.stringify(pidFile)}, 'utf8'))); } catch {} }
`,
);
const node = JSON.stringify(process.execPath);
process.env.DOT_PORT = String(port);
process.env.DOT_UPDATE_ROOT = work;
process.env.DOT_UPDATE_DIRECT = '1';
process.env.DOT_UPDATE_COMMANDS = JSON.stringify({
  stop: `${node} ${JSON.stringify(fake)} stop`,
  start: `${node} ${JSON.stringify(fake)} start`,
  install: `${node} -e ""`,
  // A commit with a BREAK file "doesn't build".
  build: `${node} -e "process.exit(require('fs').existsSync('BREAK') ? 1 : 0)"`,
});
execFileSync(process.execPath, [fake, 'start']);

const imp = (p) => import(pathToFileURL(path.join(dist, p)).href);
const { inspect, updateStatus, installUpdate, startUpdates } = await imp('core/updates.js');
const { paths } = await imp('core/config.js');
const { kvGet } = await imp('core/db.js');
const resultFile = path.join(paths.data, 'update-result.json');
const waitFor = async (cond, ms = 60_000) => {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    if (await cond()) return true;
    await sleep(250);
  }
  return false;
};

{
  const s0 = (await inspect(true), updateStatus());
  ok(s0.available && s0.behind === 0 && s0.blocked === null, 'a clean copy of main is up to date', JSON.stringify({ behind: s0.behind, blocked: s0.blocked }));
  const B = commitAndPush('b.txt', 'b', 'Add the b feature');
  await inspect(true);
  ok(updateStatus().behind === 1, 'a new commit on GitHub is seen');
  await installUpdate();
  const done = await waitFor(() => fs.existsSync(resultFile));
  const r = done ? JSON.parse(fs.readFileSync(resultFile, 'utf8')) : null;
  ok(r?.ok === true && git(work, 'rev-parse', 'HEAD') === B, 'it is installed, and Clara answers afterwards', JSON.stringify(r));
  startUpdates();
  await waitFor(() => kvGet('updates.last', null)?.to === B.slice(0, 7), 15_000);
  const last = kvGet('updates.last', null);
  ok(last?.ok && last.changes.includes('Add the b feature'), 'Clara says what changed', JSON.stringify(last));

  const C = commitAndPush('BREAK', 'x', 'A change that does not build');
  await inspect(true);
  await installUpdate();
  await waitFor(() => fs.existsSync(resultFile));
  const r2 = JSON.parse(fs.readFileSync(resultFile, 'utf8'));
  ok(r2.ok === false && r2.rolledBack === true && git(work, 'rev-parse', 'HEAD') === B && !fs.existsSync(path.join(work, 'BREAK')), 'one that fails is undone, and Clara is back on the version she had', JSON.stringify(r2));
  await inspect(false);
  ok(/Finishing the last update/.test(updateStatus().blocked ?? ''), 'until its result is read, no other update starts (it would stop the version being checked)', updateStatus().blocked);
  startUpdates();
  await waitFor(() => kvGet('updates.skip', null) === C, 15_000);
  await inspect(false);
  ok(/didn’t start last time/.test(updateStatus().blocked ?? ''), 'and that commit isn’t tried again', updateStatus().blocked);

  // A copy someone is working in is left alone.
  commitAndPush('d.txt', 'd', 'Next version');
  fs.writeFileSync(path.join(work, 'b.txt'), 'edited here');
  await inspect(true);
  ok(/changes of its own/.test(updateStatus().blocked ?? ''), 'uncommitted changes: not updated', updateStatus().blocked);
  let refused = '';
  await installUpdate().catch((e) => (refused = e.message));
  ok(/changes of its own/.test(refused) && fs.readFileSync(path.join(work, 'b.txt'), 'utf8') === 'edited here', 'installing is refused and the change is kept');
  git(work, 'checkout', '-q', '--', 'b.txt');
  git(work, 'checkout', '-q', '-b', 'experiment');
  await inspect(false);
  ok(/branch/.test(updateStatus().blocked ?? ''), 'another branch: not updated', updateStatus().blocked);
  git(work, 'checkout', '-q', 'main');
}
execFileSync(process.execPath, [fake, 'stop']);

// ─── error reports ───
const issues = [];
const comments = [];
const repos = { 'team/private-reports': { private: true, has_issues: true }, 'team/public-repo': { private: false, has_issues: true } };
const gh = http.createServer((req, res) => {
  let body = '';
  req.on('data', (d) => (body += d));
  req.on('end', () => {
    const auth = req.headers.authorization === 'Bearer github_pat_TESTTOKEN_0123456789';
    const m = req.url.match(/^\/repos\/([^/]+\/[^/]+)(\/issues(?:\/(\d+)\/comments)?)?$/);
    const send = (code, obj) => {
      res.writeHead(code, { 'content-type': 'application/json' });
      res.end(JSON.stringify(obj));
    };
    if (!auth || !m || !repos[m[1]]) return send(404, { message: 'Not Found' });
    if (!m[2]) return send(200, repos[m[1]]);
    const b = JSON.parse(body || '{}');
    if (m[3]) {
      comments.push({ issue: Number(m[3]), ...b });
      return send(201, {});
    }
    issues.push(b);
    send(201, { number: issues.length, html_url: `https://github.com/${m[1]}/issues/${issues.length}` });
  });
});
await new Promise((r) => gh.listen(0, '127.0.0.1', r));
process.env.DOT_GITHUB_API = `http://127.0.0.1:${gh.address().port}`;
const { redact, saveReports, startReports, flushReports, reportsStatus, sendReportNow } = await imp('core/reports.js');
const { logger } = await imp('core/log.js');
const { ROOT } = await imp('core/config.js');
const { keychainGet } = await imp('core/vault.js');

{
  const raw = `Couldn't send to jane.doe@example.com: "Re: invoice for Acme" at https://mail.example.com/inbox/123?token=abc (call +1 (555) 123-4567) key sk-ant-api03-abcdefghijklmnopqrstuvwxyz token ghp_abcdefghijklmnopqrstuvwxyz0123456789 file C:\\Users\\Someone\\Documents\\taxes.pdf\n    at run (${ROOT}\\packages\\daemon\\dist\\agent\\runner.js:120:9)`;
  const c = redact(raw);
  ok(!/jane\.doe|Re: invoice|inbox\/123|token=abc|555|sk-ant|ghp_|taxes\.pdf|Someone/.test(c), 'a report has no emails, subjects, links’ paths, phone numbers, keys or file names', c);
  ok(/mail\.example\.com/.test(c) && /<clara>.*runner\.js:120:9/.test(c) && /^Couldn't send to/.test(c), 'but keeps what the error was and where in Clara it happened', c);
  const home = (await import('node:os')).default.homedir();
  const more = [
    `ENOENT: open ${home}\\Documents\\Clients\\Acme Corp\\contract.pdf`,
    'failed c:\\users\\john smith\\desktop\\budget 2026.xlsx',
    'at load (file:///C:/Users/John%20Smith/Documents/Plans/secret-plan.js:3:1)',
    'read C:/Users/Someone/Pictures/kids/beach.jpg failed',
    '\\\\fileserver\\hr\\salaries.xlsx missing',
    'D:\\Clients\\Acme Corp (2024)\\invoice.pdf missing',
    `copy ${home}\\Downloads\\Tax return (1).pdf failed`,
  ]
    .map(redact)
    .join('\n');
  ok(!/Clients|Acme|contract|john|budget|Smith|secret-plan|Plans|Someone|kids|beach|fileserver|salaries|invoice|2024|Tax return/i.test(more), 'no folder or file names, whatever the slashes, case, spaces or brackets', more);
  const frame = redact(`at run (file:///${encodeURI(ROOT.replace(/\\/g, '/'))}/packages/daemon/dist/agent/runner.js:5:1)`);
  ok(/<clara>.packages.daemon.dist.agent.runner\.js:5:1/.test(frame), 'Clara’s own code in a stack trace stays readable', frame);
}

await startReports();
const TOKEN = 'github_pat_TESTTOKEN_0123456789';
let msg = '';
await saveReports({ repo: 'team/public-repo', token: TOKEN, name: 'Sam', enabled: true }).catch((e) => (msg = e.message));
ok(/public/.test(msg) && !reportsStatus().enabled, 'a public repo is refused (reports would be visible to anyone)', msg);
msg = '';
await saveReports({ repo: 'https://github.com/team/private-reports.git', enabled: true }).catch((e) => (msg = e.message));
ok(!msg && reportsStatus().enabled && reportsStatus().repo === 'team/private-reports', 'a private repo is accepted (pasted as a link)', msg);
msg = '';
await saveReports({ repo: 'team/public-repo' }).catch((e) => (msg = e.message));
ok(/public/.test(msg) && reportsStatus().repo === 'team/private-reports', 'pointing reports at another repo checks that one too', msg);
ok((await keychainGet('clara.reports.token')) === TOKEN && !fs.readFileSync(path.join(paths.data, 'dot.db')).includes(TOKEN), 'the token is in the keychain, not the database');

const log = logger('agent');
log.error('Task failed for bob@example.com while reading “Quarterly plan”', new Error('Timeout 30000ms exceeded'));
log.error('Task failed for carol@example.com while reading “Another doc”', new Error('Timeout 45000ms exceeded'));
log.warn('just a warning');
logger('reports').error('an error about reports themselves');
await flushReports();
ok(issues.length === 1, 'one issue for a new kind of error (the same error again isn’t filed twice; warnings aren’t)', `${issues.length} issues`);
const body = `${issues[0]?.title}\n${issues[0]?.body}`;
ok(/\[agent\] Task failed/.test(issues[0]?.title ?? '') && /From:\*\* Sam/.test(body) && /Timeout/.test(body), 'it says what failed, where, and who it’s from', issues[0]?.title);
ok(!/bob@|carol@|Quarterly plan|github_pat/.test(body), 'and nothing personal or secret', body.slice(0, 200));

const { url } = await sendReportNow('Clara keeps asking me to sign in to Outlook', ['2026-12-08T00:00:00Z ERROR [mail] login failed for dave@example.com']);
ok(/issues\/2$/.test(url ?? '') && /sign in to Outlook/.test(issues[1]?.body ?? '') && !/dave@/.test(issues[1]?.body ?? ''), 'a problem reported by hand goes too, with recent errors cleaned', url);

await saveReports({ enabled: false });
log.error('Something else broke', new Error('boom'));
await flushReports();
ok(issues.length === 2 && !reportsStatus().enabled, 'turned off: nothing more is sent');
await saveReports({ token: '' });
ok((await keychainGet('clara.reports.token')) == null, 'clearing the token removes it from the keychain');
gh.closeAllConnections();
await new Promise((r) => gh.close(r));
await sleep(200);

console.log(fails ? `\n${fails} FAILED` : '\nall passed');
process.exit(fails ? 1 : 0);
