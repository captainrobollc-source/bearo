/**
 * Run Clara at login, always-on:
 *   Windows → Task Scheduler task (at logon, restart on failure) launching a hidden VBS wrapper
 *   macOS   → ~/Library/LaunchAgents LaunchAgent (RunAtLoad + KeepAlive)
 *   Linux   → systemd --user unit
 * Runs as the logged-in user (the browser needs the desktop session).
 */
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ROOT, paths } from '../core/config.js';
import { askSupervisorSync } from '../core/instance.js';

const LABEL = 'com.dotclone.daemon';
const TASK = 'DotClone Daemon';
const supervisor = path.join(ROOT, 'packages', 'daemon', 'dist', 'supervisor.js');
const node = process.execPath;

const xmlEsc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

function sh(cmd: string, args: string[], opts: { allowFail?: boolean } = {}): string {
  try {
    return execFileSync(cmd, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
  } catch (e) {
    if (opts.allowFail) return (e as { stdout?: string }).stdout ?? '';
    const err = e as { stderr?: string; message: string };
    throw new Error(`${cmd} ${args.join(' ')} failed: ${err.stderr?.trim() || err.message}`);
  }
}

function ensureBuilt() {
  if (!fs.existsSync(supervisor)) throw new Error(`Build first: ${supervisor} is missing. Run "npm run build".`);
}

// ─── Windows ────────────────────────────────────────────────────────────────

function windowsFiles() {
  const dir = path.join(paths.data, 'service');
  fs.mkdirSync(dir, { recursive: true });
  const vbs = path.join(dir, 'dot-hidden.vbs');
  // VBS wrapper so the console window never appears; 0 = hidden, True = wait (Task Scheduler tracks it).
  const q = (s: string) => s.replace(/"/g, '""');
  // UTF-16 with a BOM: Windows Script Host reads anything else in the system code page (an accented user name breaks).
  fs.writeFileSync(
    vbs,
    `\uFEFFSet sh = CreateObject("WScript.Shell")\r\nsh.CurrentDirectory = "${q(ROOT)}"\r\nWScript.Quit sh.Run("""${q(node)}"" ""${q(supervisor)}""", 0, True)\r\n`,
    'utf16le',
  );
  const user = `${process.env.USERDOMAIN ?? os.hostname()}\\${os.userInfo().username}`;
  const xml = `<?xml version="1.0" encoding="UTF-16"?>
<Task version="1.4" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">
  <RegistrationInfo><Description>Clara — always-on local agent daemon</Description></RegistrationInfo>
  <Triggers>
    <LogonTrigger><Enabled>true</Enabled><UserId>${xmlEsc(user)}</UserId><Delay>PT20S</Delay></LogonTrigger>
  </Triggers>
  <Principals>
    <Principal id="Author"><UserId>${xmlEsc(user)}</UserId><LogonType>InteractiveToken</LogonType><RunLevel>LeastPrivilege</RunLevel></Principal>
  </Principals>
  <Settings>
    <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>
    <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>
    <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>
    <AllowHardTerminate>true</AllowHardTerminate>
    <StartWhenAvailable>true</StartWhenAvailable>
    <RunOnlyIfNetworkAvailable>false</RunOnlyIfNetworkAvailable>
    <IdleSettings><StopOnIdleEnd>false</StopOnIdleEnd><RestartOnIdle>false</RestartOnIdle></IdleSettings>
    <AllowStartOnDemand>true</AllowStartOnDemand>
    <Enabled>true</Enabled>
    <Hidden>false</Hidden>
    <RunOnlyIfIdle>false</RunOnlyIfIdle>
    <WakeToRun>false</WakeToRun>
    <ExecutionTimeLimit>PT0S</ExecutionTimeLimit>
    <Priority>7</Priority>
    <RestartOnFailure><Interval>PT1M</Interval><Count>999</Count></RestartOnFailure>
  </Settings>
  <Actions Context="Author">
    <Exec><Command>wscript.exe</Command><Arguments>"${xmlEsc(vbs)}"</Arguments><WorkingDirectory>${xmlEsc(ROOT)}</WorkingDirectory></Exec>
  </Actions>
</Task>`;
  const xmlPath = path.join(dir, 'dot-task.xml');
  // Task Scheduler expects UTF-16LE with BOM for this declaration.
  fs.writeFileSync(xmlPath, Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(xml, 'utf16le')]));
  return { xmlPath, vbs };
}

/** Fallback when Task Scheduler refuses (logon triggers can need admin): a hidden launcher in the Startup folder. */
const startupLauncher = () =>
  path.join(process.env.APPDATA ?? path.join(os.homedir(), 'AppData', 'Roaming'), 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'Startup', 'DotClone.vbs');

/**
 * Start the launcher through Explorer so Clara gets your normal login environment
 * (exactly what it gets at logon), not whatever the installing terminal had set.
 */
function launchHidden(vbs: string) {
  spawn('explorer.exe', [vbs], { detached: true, stdio: 'ignore', windowsHide: true }).unref();
}

function taskInstalled() {
  return !!sh('schtasks', ['/Query', '/TN', TASK], { allowFail: true }).trim();
}

// ─── macOS ──────────────────────────────────────────────────────────────────

const plistPath = () => path.join(os.homedir(), 'Library', 'LaunchAgents', `${LABEL}.plist`);

function macPlist() {
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>${LABEL}</string>
  <key>ProgramArguments</key>
  <array><string>${xmlEsc(node)}</string><string>${xmlEsc(supervisor)}</string></array>
  <key>WorkingDirectory</key><string>${xmlEsc(ROOT)}</string>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>ProcessType</key><string>Interactive</string>
  <key>ThrottleInterval</key><integer>10</integer>
  <key>StandardOutPath</key><string>${xmlEsc(path.join(paths.logs, 'launchd.out.log'))}</string>
  <key>StandardErrorPath</key><string>${xmlEsc(path.join(paths.logs, 'launchd.err.log'))}</string>
  <key>EnvironmentVariables</key>
  <dict><key>PATH</key><string>${xmlEsc(`${path.dirname(node)}:/usr/local/bin:/opt/homebrew/bin:/usr/bin:/bin`)}</string></dict>
</dict>
</plist>
`;
}

// ─── Linux ──────────────────────────────────────────────────────────────────

const unitPath = () => path.join(os.homedir(), '.config', 'systemd', 'user', 'dot-clone.service');

/** systemd: % starts a specifier; ExecStart splits on spaces unless the word is quoted. */
const sdPath = (s: string) => s.replace(/%/g, '%%');
const sdArg = (s: string) => `"${sdPath(s).replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;

function linuxUnit() {
  return `[Unit]
Description=Clara always-on agent daemon
After=graphical-session.target network-online.target

[Service]
WorkingDirectory=${sdPath(ROOT)}
ExecStart=${sdArg(node)} ${sdArg(supervisor)}
Restart=always
RestartSec=5

[Install]
WantedBy=default.target
`;
}

// ─── public API ─────────────────────────────────────────────────────────────

export function installService(): string {
  ensureBuilt();
  if (process.platform === 'win32') {
    const { xmlPath, vbs } = windowsFiles();
    try {
      sh('schtasks', ['/Create', '/TN', TASK, '/XML', xmlPath, '/F']);
      fs.rmSync(startupLauncher(), { force: true });
      sh('schtasks', ['/Run', '/TN', TASK], { allowFail: true });
      return `Installed Task Scheduler task "${TASK}" (runs at logon, restarts on failure) and started it.`;
    } catch (e) {
      // Standard (non-admin) accounts often can't register logon-triggered tasks.
      fs.mkdirSync(path.dirname(startupLauncher()), { recursive: true });
      fs.copyFileSync(vbs, startupLauncher());
      launchHidden(startupLauncher());
      const why = (e as Error).message.split(/\r?\n/)[0]!.slice(0, 160);
      return [
        `Task Scheduler refused: ${why}`,
        `Installed a hidden launcher in your Startup folder instead (${startupLauncher()}).`,
        'Clara starts at every logon and the supervisor restarts it if it crashes. Started it now.',
      ].join('\n');
    }
  }
  if (process.platform === 'darwin') {
    fs.mkdirSync(path.dirname(plistPath()), { recursive: true });
    fs.writeFileSync(plistPath(), macPlist());
    const domain = `gui/${process.getuid?.() ?? 501}`;
    sh('launchctl', ['bootout', `${domain}/${LABEL}`], { allowFail: true });
    sh('launchctl', ['bootstrap', domain, plistPath()]);
    return `Installed LaunchAgent ${plistPath()} (RunAtLoad + KeepAlive) and started it.`;
  }
  fs.mkdirSync(path.dirname(unitPath()), { recursive: true });
  fs.writeFileSync(unitPath(), linuxUnit());
  sh('systemctl', ['--user', 'daemon-reload']);
  sh('systemctl', ['--user', 'enable', '--now', 'dot-clone.service']);
  return `Installed systemd user unit ${unitPath()} and started it. (Run "loginctl enable-linger $USER" to keep it running while logged out.)`;
}

export function uninstallService(): string {
  if (process.platform === 'win32') {
    const hadTask = taskInstalled();
    sh('schtasks', ['/End', '/TN', TASK], { allowFail: true });
    sh('schtasks', ['/Delete', '/TN', TASK, '/F'], { allowFail: true });
    const hadStartup = fs.existsSync(startupLauncher());
    fs.rmSync(startupLauncher(), { force: true });
    stopByPidFile();
    return [hadTask && `Removed Task Scheduler task "${TASK}".`, hadStartup && 'Removed the Startup-folder launcher.', 'Stopped Clara.'].filter(Boolean).join(' ');
  }
  if (process.platform === 'darwin') {
    sh('launchctl', ['bootout', `gui/${process.getuid?.() ?? 501}/${LABEL}`], { allowFail: true });
    fs.rmSync(plistPath(), { force: true });
    return `Removed LaunchAgent ${LABEL}.`;
  }
  sh('systemctl', ['--user', 'disable', '--now', 'dot-clone.service'], { allowFail: true });
  fs.rmSync(unitPath(), { force: true });
  sh('systemctl', ['--user', 'daemon-reload'], { allowFail: true });
  return 'Removed systemd user unit dot-clone.service.';
}

/** Is this pid a Node process? (Guards the old pid file, which can name anything after a reboot.) */
function isNode(pid: number): boolean {
  if (process.platform === 'win32')
    return /^"node(\.exe)?"/i.test(sh('tasklist', ['/FI', `PID eq ${pid}`, '/FO', 'CSV', '/NH'], { allowFail: true }).trim());
  return /(^|\/)node$/.test(sh('ps', ['-p', String(pid), '-o', 'comm='], { allowFail: true }).trim());
}

/** The running supervisor's pid: it answers on its pipe. A supervisor started before the pipe lock only has a pid file. */
function livePid(): number | null {
  const pid = askSupervisorSync();
  if (pid) return pid;
  try {
    const old = Number(fs.readFileSync(path.join(paths.data, 'supervisor.pid'), 'utf8').trim());
    if (Number.isInteger(old) && old > 0 && old !== process.pid && isNode(old)) return old;
  } catch {
    /* no pid file */
  }
  return null;
}

/** Task Scheduler's /End kills wscript, not node: stop the supervisor itself. */
function stopByPidFile() {
  const pid = livePid();
  try {
    if (pid) process.kill(pid);
  } catch {
    /* not running */
  }
}

export function serviceStatus(): string {
  const lines: string[] = [];
  if (process.platform === 'win32') {
    const out = sh('schtasks', ['/Query', '/TN', TASK, '/FO', 'LIST'], { allowFail: true });
    if (out.trim()) lines.push(out.trim());
    else if (fs.existsSync(startupLauncher())) lines.push(`Installed as a Startup-folder launcher: ${startupLauncher()}`);
    else lines.push('Not installed.');
  } else if (process.platform === 'darwin') {
    const out = sh('launchctl', ['print', `gui/${process.getuid?.() ?? 501}/${LABEL}`], { allowFail: true });
    lines.push(out ? out.split('\n').filter((l) => /state|pid|last exit/i.test(l)).join('\n') : 'LaunchAgent not loaded.');
  } else {
    lines.push(sh('systemctl', ['--user', 'status', 'dot-clone.service', '--no-pager'], { allowFail: true }) || 'Unit not installed.');
  }
  const pid = livePid();
  lines.push(`Supervisor: ${pid ? `running (pid ${pid})` : 'not running'}`);
  return lines.join('\n');
}

export function stopService(): string {
  if (process.platform === 'win32') {
    if (taskInstalled()) sh('schtasks', ['/End', '/TN', TASK], { allowFail: true });
    stopByPidFile();
  } else if (process.platform === 'darwin') sh('launchctl', ['kill', 'SIGTERM', `gui/${process.getuid?.() ?? 501}/${LABEL}`], { allowFail: true });
  else sh('systemctl', ['--user', 'stop', 'dot-clone.service'], { allowFail: true });
  return 'Stop signal sent.';
}

export function startService(): string {
  if (process.platform === 'win32') {
    if (taskInstalled()) sh('schtasks', ['/Run', '/TN', TASK]);
    else if (fs.existsSync(startupLauncher())) launchHidden(startupLauncher());
    else throw new Error('Not installed — run "npm run service:install" first.');
  }
  else if (process.platform === 'darwin') sh('launchctl', ['kickstart', `gui/${process.getuid?.() ?? 501}/${LABEL}`]);
  else sh('systemctl', ['--user', 'start', 'dot-clone.service']);
  return 'Started.';
}
