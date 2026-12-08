import fs from 'node:fs';
import Database from 'better-sqlite3';
import { paths } from './config.js';

/** Set when the database was damaged at startup and a fresh one was made: what happened, for a notice. */
export let dbRecovered: string | null = null;

/**
 * Open the database. One that is damaged (not a database, or corrupt) would stop Clara from starting at all, and
 * the supervisor would restart it forever: it is moved aside (kept, with its journal files) and a fresh one made.
 */
function open(): Database.Database {
  try {
    const d = new Database(paths.db);
    d.pragma('user_version', { simple: true });
    d.prepare('SELECT count(*) FROM sqlite_master').get();
    return d;
  } catch (e) {
    const code = (e as { code?: string }).code ?? '';
    if (!/SQLITE_(CORRUPT|NOTADB)/.test(code)) throw e;
    const aside = `${paths.db}.damaged-${Date.now()}`;
    for (const ext of ['', '-wal', '-shm']) {
      try {
        if (fs.existsSync(`${paths.db}${ext}`)) fs.renameSync(`${paths.db}${ext}`, `${aside}${ext}`);
      } catch {
        /* leave it */
      }
    }
    dbRecovered = `The database couldn't be read (${code}), so Clara started with a fresh one: tasks, chat history and trackers are empty. The damaged file is ${aside}.`;
    return new Database(paths.db);
  }
}

export const db = open();
db.pragma('journal_mode = WAL');
db.pragma('synchronous = NORMAL');
db.pragma('foreign_keys = ON');
db.pragma('busy_timeout = 5000');

const migrations: string[] = [
  /* 1 */ `
  CREATE TABLE kv (key TEXT PRIMARY KEY, value TEXT NOT NULL);

  CREATE TABLE messages (
    id TEXT PRIMARY KEY, role TEXT NOT NULL, text TEXT NOT NULL, profile_ids TEXT NOT NULL,
    task_id TEXT, source TEXT NOT NULL, created_at INTEGER NOT NULL, attachments TEXT NOT NULL,
    suggested_rule TEXT
  );
  CREATE INDEX messages_created ON messages(created_at);
  CREATE VIRTUAL TABLE messages_fts USING fts5(id UNINDEXED, profile_ids UNINDEXED, text);

  CREATE TABLE activities (
    id TEXT PRIMARY KEY, task_id TEXT, tool TEXT NOT NULL, title TEXT NOT NULL, summary TEXT,
    status TEXT NOT NULL, tier INTEGER NOT NULL, profile_id TEXT, created_at INTEGER NOT NULL,
    ended_at INTEGER, input TEXT, output TEXT, browser_session_id TEXT, approval_id TEXT,
    in_chat INTEGER NOT NULL DEFAULT 0
  );
  CREATE INDEX activities_task ON activities(task_id, created_at);
  CREATE INDEX activities_created ON activities(created_at);

  CREATE TABLE tasks (
    id TEXT PRIMARY KEY, title TEXT NOT NULL, goal TEXT NOT NULL, profile_ids TEXT NOT NULL,
    status TEXT NOT NULL, origin TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
    wake_at INTEGER, summary TEXT, progress TEXT, browser_session_id TEXT, error TEXT,
    state TEXT NOT NULL DEFAULT '{}', foreground INTEGER NOT NULL DEFAULT 0,
    reply_channel TEXT NOT NULL DEFAULT 'app', parent_task_id TEXT
  );
  CREATE INDEX tasks_status ON tasks(status);
  CREATE INDEX tasks_updated ON tasks(updated_at);

  CREATE TABLE task_steps (
    id TEXT PRIMARY KEY, task_id TEXT NOT NULL, ts INTEGER NOT NULL, kind TEXT NOT NULL,
    text TEXT NOT NULL, detail TEXT
  );
  CREATE INDEX task_steps_task ON task_steps(task_id, ts);

  CREATE TABLE approvals (
    id TEXT PRIMARY KEY, task_id TEXT, profile_id TEXT, tool TEXT NOT NULL, kind TEXT NOT NULL,
    title TEXT NOT NULL, summary TEXT NOT NULL, reason TEXT NOT NULL, payload TEXT NOT NULL,
    editable TEXT NOT NULL, status TEXT NOT NULL, created_at INTEGER NOT NULL, decided_at INTEGER,
    decided_via TEXT, note TEXT, tool_call_id TEXT, args TEXT NOT NULL, activity_id TEXT,
    telegram_message_id INTEGER
  );
  CREATE INDEX approvals_status ON approvals(status, created_at);

  CREATE TABLE documents (
    id TEXT PRIMARY KEY, profile_id TEXT NOT NULL, name TEXT NOT NULL, mime TEXT NOT NULL,
    size INTEGER NOT NULL, sha256 TEXT NOT NULL, path TEXT NOT NULL, source TEXT NOT NULL,
    status TEXT NOT NULL, title TEXT, doc_type TEXT, summary TEXT, facts TEXT NOT NULL DEFAULT '[]',
    dates TEXT NOT NULL DEFAULT '[]', text TEXT, created_at INTEGER NOT NULL, error TEXT
  );
  CREATE INDEX documents_profile ON documents(profile_id, created_at);

  CREATE TABLE memory (
    id TEXT PRIMARY KEY, profile_id TEXT, kind TEXT NOT NULL, title TEXT NOT NULL, body TEXT NOT NULL,
    tags TEXT NOT NULL DEFAULT '[]', pinned INTEGER NOT NULL DEFAULT 0, source_document_id TEXT,
    created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
  );
  CREATE INDEX memory_scope ON memory(profile_id, kind);

  -- Unified retrieval index for memory notes + document chunks.
  CREATE TABLE chunks (
    id TEXT PRIMARY KEY, owner_kind TEXT NOT NULL, owner_id TEXT NOT NULL, profile_id TEXT,
    idx INTEGER NOT NULL, text TEXT NOT NULL, embedding BLOB
  );
  CREATE INDEX chunks_owner ON chunks(owner_kind, owner_id);
  CREATE VIRTUAL TABLE chunks_fts USING fts5(id UNINDEXED, owner_kind UNINDEXED, owner_id UNINDEXED, profile_id UNINDEXED, text);

  CREATE TABLE rules (
    id TEXT PRIMARY KEY, profile_id TEXT, name TEXT NOT NULL, description TEXT NOT NULL,
    enabled INTEGER NOT NULL, tools TEXT NOT NULL, conditions TEXT NOT NULL,
    created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, last_used_at INTEGER,
    use_count INTEGER NOT NULL DEFAULT 0
  );

  CREATE TABLE audit_log (
    id INTEGER PRIMARY KEY AUTOINCREMENT, ts INTEGER NOT NULL, task_id TEXT, profile_id TEXT,
    tool TEXT NOT NULL, tier INTEGER NOT NULL, decision TEXT NOT NULL, rule_id TEXT,
    args TEXT, result TEXT
  );
  CREATE INDEX audit_ts ON audit_log(ts);

  -- Dedupe for proactive monitoring (an email/assignment/event is surfaced once).
  CREATE TABLE seen (
    key TEXT PRIMARY KEY, profile_id TEXT, kind TEXT NOT NULL, first_seen INTEGER NOT NULL, data TEXT
  );

  CREATE TABLE observations (
    id TEXT PRIMARY KEY, profile_id TEXT NOT NULL, source TEXT NOT NULL, kind TEXT NOT NULL,
    title TEXT NOT NULL, body TEXT, data TEXT, urgency TEXT NOT NULL DEFAULT 'normal',
    created_at INTEGER NOT NULL, processed_at INTEGER
  );
  CREATE INDEX observations_pending ON observations(profile_id, processed_at);

  -- Cached calendar events (for conflict detection and fast availability checks).
  CREATE TABLE calendar_cache (
    id TEXT PRIMARY KEY, account_id TEXT NOT NULL, profile_id TEXT NOT NULL, calendar TEXT NOT NULL,
    title TEXT NOT NULL, start_ts INTEGER NOT NULL, end_ts INTEGER NOT NULL, all_day INTEGER NOT NULL,
    data TEXT, synced_at INTEGER NOT NULL
  );
  CREATE INDEX calendar_cache_time ON calendar_cache(profile_id, start_ts);
  `,
  // v2: trackers — web watches, bills & subscriptions, packages, follow-up nudges.
  `
  CREATE TABLE watches (
    id TEXT PRIMARY KEY, profile_id TEXT NOT NULL, name TEXT NOT NULL, url TEXT NOT NULL, mode TEXT NOT NULL,
    target TEXT, threshold REAL, interval_min INTEGER NOT NULL, use_browser INTEGER NOT NULL DEFAULT 0, enabled INTEGER NOT NULL DEFAULT 1,
    last_value TEXT, last_text TEXT, lowest_price REAL, last_checked_at INTEGER, last_changed_at INTEGER, triggered_at INTEGER,
    last_change TEXT, error TEXT, fail_count INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL
  );
  CREATE TABLE bills (
    id TEXT PRIMARY KEY, profile_id TEXT NOT NULL, kind TEXT NOT NULL, name TEXT NOT NULL, amount REAL, currency TEXT NOT NULL,
    cadence TEXT NOT NULL, next_due INTEGER, autopay INTEGER NOT NULL DEFAULT 0, status TEXT NOT NULL, source TEXT NOT NULL,
    url TEXT, notes TEXT, last_paid_at INTEGER, reminded_for INTEGER, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
  );
  CREATE INDEX bills_due ON bills(status, next_due);
  CREATE TABLE shipments (
    id TEXT PRIMARY KEY, profile_id TEXT NOT NULL, carrier TEXT NOT NULL, tracking_number TEXT, description TEXT NOT NULL,
    status TEXT NOT NULL, status_detail TEXT, eta TEXT, source TEXT NOT NULL, source_ref TEXT, last_checked_at INTEGER,
    delivered_at INTEGER, archived INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
  );
  CREATE UNIQUE INDEX shipments_number ON shipments(profile_id, tracking_number) WHERE tracking_number IS NOT NULL;
  CREATE TABLE followups (
    id TEXT PRIMARY KEY, profile_id TEXT NOT NULL, account_id TEXT NOT NULL, message_id TEXT NOT NULL, thread_id TEXT,
    rfc_message_id TEXT, recipients TEXT NOT NULL, subject TEXT NOT NULL, sent_at INTEGER NOT NULL, remind_at INTEGER NOT NULL,
    status TEXT NOT NULL, draft_id TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
  );
  CREATE UNIQUE INDEX followups_msg ON followups(account_id, message_id);
  `,
  /* 3 */ `
  ALTER TABLE bills ADD COLUMN due_day INTEGER;
  UPDATE bills SET due_day = CAST(strftime('%d', next_due / 1000, 'unixepoch', 'localtime') AS INTEGER) WHERE next_due IS NOT NULL;
  `,
  // v4: what the user wrote in a followed-up email (a short excerpt), for the nudge draft.
  /* 4 */ `
  ALTER TABLE followups ADD COLUMN excerpt TEXT;
  `,
  // v5: a permanent main chat plus optional sub-chats. Everything said so far belongs to the main chat.
  /* 5 */ `
  CREATE TABLE chats (id TEXT PRIMARY KEY, title TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
  ALTER TABLE messages ADD COLUMN chat_id TEXT;
  ALTER TABLE tasks ADD COLUMN chat_id TEXT;
  ALTER TABLE activities ADD COLUMN chat_id TEXT;
  CREATE INDEX messages_chat ON messages(chat_id, created_at);
  CREATE INDEX activities_chat ON activities(chat_id, created_at);
  INSERT INTO chats (id, title, created_at, updated_at)
    VALUES ('main', 'Main chat',
      COALESCE((SELECT MIN(created_at) FROM messages), CAST(strftime('%s', 'now') AS INTEGER) * 1000),
      COALESCE((SELECT MAX(created_at) FROM messages), CAST(strftime('%s', 'now') AS INTEGER) * 1000));
  UPDATE messages SET chat_id = 'main';
  UPDATE tasks SET chat_id = 'main' WHERE foreground = 1;
  UPDATE activities SET chat_id = 'main' WHERE in_chat = 1;
  `,
  // v6: a permission mode per chat (readonly / ask / normal / auto). Existing chats keep the usual behaviour.
  /* 6 */ `
  ALTER TABLE chats ADD COLUMN mode TEXT NOT NULL DEFAULT 'normal';
  `,
];

const current = db.pragma('user_version', { simple: true }) as number;
for (let v = current; v < migrations.length; v++) {
  db.transaction(() => {
    db.exec(migrations[v]!);
    db.pragma(`user_version = ${v + 1}`);
  })();
}

export function kvGet<T>(key: string, fallback: T): T {
  const row = db.prepare('SELECT value FROM kv WHERE key = ?').get(key) as { value: string } | undefined;
  if (!row) return fallback;
  try {
    return JSON.parse(row.value) as T;
  } catch {
    return fallback;
  }
}

export function kvSet(key: string, value: unknown) {
  db.prepare('INSERT INTO kv (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(
    key,
    JSON.stringify(value),
  );
}

/** Build a safe FTS5 MATCH expression from free text. */
export function ftsQuery(text: string): string | null {
  const terms = text
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s@._-]/gu, ' ')
    .split(/\s+/)
    .map((t) => t.replace(/^[._-]+|[._-]+$/g, ''))
    .filter((t) => t.length > 1)
    .slice(0, 16);
  if (!terms.length) return null;
  return terms.map((t) => `"${t.replace(/"/g, '')}"*`).join(' OR ');
}
