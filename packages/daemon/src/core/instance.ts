/**
 * One supervisor per data folder. The lock is a named pipe (Windows) or a socket (elsewhere) that only a live
 * supervisor holds, and that answers with its pid: unlike a pid file, it can't name an unrelated process after a reboot.
 */
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { paths } from './config.js';

export function supervisorPipe(): string {
  const dir = path.resolve(paths.data);
  const id = createHash('sha256')
    .update(process.platform === 'win32' ? dir.toLowerCase() : dir)
    .digest('hex')
    .slice(0, 16);
  // Named when Clara was called Bearo; kept so a new version can still reach (and stop) one already running.
  if (process.platform === 'win32') return `\\\\.\\pipe\\bearo-supervisor-${id}`;
  return path.join(process.env.XDG_RUNTIME_DIR || os.tmpdir(), `bearo-supervisor-${id}.sock`);
}

const validPid = (s: string) => {
  const n = Number(s.trim());
  return Number.isInteger(n) && n > 0 ? n : null;
};

/** The running supervisor's pid, or null when none answers. */
export function askSupervisor(timeoutMs = 1500): Promise<number | null> {
  return new Promise((resolve) => {
    let data = '';
    const sock = net.connect(supervisorPipe());
    const done = (v: number | null) => {
      sock.destroy();
      resolve(v);
    };
    sock.setTimeout(timeoutMs, () => done(null));
    sock.on('data', (c) => (data += c));
    sock.on('end', () => done(validPid(data)));
    sock.on('error', () => done(null));
  });
}

/** The same, for synchronous callers (the service commands). */
export function askSupervisorSync(timeoutMs = 1500): number | null {
  const script =
    "const s=require('net').connect(process.argv[1]);let d='';" +
    `s.setTimeout(${timeoutMs},()=>process.exit(1));` +
    "s.on('data',c=>d+=c);s.on('end',()=>{process.stdout.write(d);process.exit(0)});s.on('error',()=>process.exit(1));";
  const r = spawnSync(process.execPath, ['-e', script, supervisorPipe()], {
    encoding: 'utf8',
    timeout: timeoutMs + 3000,
    windowsHide: true,
  });
  return r.status === 0 ? validPid(r.stdout ?? '') : null;
}
