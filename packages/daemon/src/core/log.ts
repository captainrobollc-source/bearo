import fs from 'node:fs';
import path from 'node:path';

type Level = 'debug' | 'info' | 'warn' | 'error';
const order: Record<Level, number> = { debug: 10, info: 20, warn: 30, error: 40 };
const minLevel: Level = (process.env.DOT_LOG_LEVEL as Level) || 'info';

let stream: fs.WriteStream | null = null;
const redactors: Array<(s: string) => string> = [];

export function initLogFile(dir: string) {
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'daemon.log');
  try {
    // Simple rotation: keep the previous log once it grows past 10 MB.
    if (fs.existsSync(file) && fs.statSync(file).size > 10 * 1024 * 1024) {
      fs.renameSync(file, path.join(dir, 'daemon.1.log'));
    }
  } catch {
    /* ignore */
  }
  stream = fs.createWriteStream(file, { flags: 'a' });
}

type Listener = (level: Level, scope: string, text: string) => void;
const listeners: Listener[] = [];

/** Called with each line written (its message and error, secrets already masked). Error reports use it. */
export function onLogLine(fn: Listener) {
  listeners.push(fn);
}

/** Registered by the vault so resolved secrets never reach a log line. */
export function addLogRedactor(fn: (s: string) => string) {
  redactors.push(fn);
}

function write(level: Level, scope: string, msg: string, extra?: unknown) {
  if (order[level] < order[minLevel]) return;
  let tail = '';
  if (extra !== undefined) {
    if (extra instanceof Error) tail = ` ${extra.message}${extra.stack ? `\n${extra.stack}` : ''}`;
    else {
      try {
        tail = ` ${JSON.stringify(extra)}`;
      } catch {
        tail = ` ${String(extra)}`;
      }
    }
  }
  const head = `${new Date().toISOString()} ${level.toUpperCase().padEnd(5)} [${scope}] `;
  let line = `${head}${msg}${tail}`;
  for (const r of redactors) line = r(line);
  for (const l of listeners) {
    try {
      l(level, scope, line.slice(head.length));
    } catch {
      /* a listener never breaks logging */
    }
  }
  (level === 'error' || level === 'warn' ? console.error : console.log)(line);
  stream?.write(`${line}\n`);
}

export function logger(scope: string) {
  return {
    debug: (m: string, e?: unknown) => write('debug', scope, m, e),
    info: (m: string, e?: unknown) => write('info', scope, m, e),
    warn: (m: string, e?: unknown) => write('warn', scope, m, e),
    error: (m: string, e?: unknown) => write('error', scope, m, e),
  };
}
