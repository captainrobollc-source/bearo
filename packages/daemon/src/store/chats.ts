import type { Chat } from '@dot/shared';
import { db } from '../core/db.js';
import { hub } from '../core/hub.js';
import { now, truncate, uid } from '../core/util.js';

/**
 * Conversations: one permanent main chat plus optional sub-chats.
 *
 * Each chat turn only sees its own chat's history (after the latest "fresh start" line), so a sub-chat starts with
 * fresh context. Standing rules, preferences and memory notes apply everywhere.
 * Telegram, voice, check-ins, alerts and tasks started outside a chat all report to the main chat.
 */

export const MAIN_CHAT = 'main';
export const NEW_CHAT_TITLE = 'New chat';
/** A system message with exactly this text starts a chat's context over (it must match the web app's copy). */
export const FRESH_START = 'Fresh start — Bearo won’t use anything above this line.';

interface ChatRow {
  id: string;
  title: string;
  created_at: number;
  updated_at: number;
  preview: string | null;
}

const SELECT = `SELECT c.*, (SELECT substr(m.text, 1, 120) FROM messages m WHERE m.chat_id = c.id AND m.role = 'user' ORDER BY m.created_at DESC LIMIT 1) AS preview FROM chats c`;

const toChat = (r: ChatRow): Chat => ({
  id: r.id,
  title: r.title,
  main: r.id === MAIN_CHAT,
  createdAt: r.created_at,
  updatedAt: r.updated_at,
  preview: r.preview ? r.preview.replace(/\s+/g, ' ').trim() : null,
});

const fail = (status: number, message: string) => Object.assign(new Error(message), { status });

function emit(id: string) {
  const c = chats.get(id);
  if (c) hub.send({ type: 'chat', chat: c });
  return c;
}

export const chats = {
  /** The main chat always exists (put back if a database was copied over from an old version). */
  ensureMain() {
    const ts = now();
    db.prepare('INSERT OR IGNORE INTO chats (id, title, created_at, updated_at) VALUES (?, ?, ?, ?)').run(MAIN_CHAT, 'Main chat', ts, ts);
  },

  get(id: string): Chat | null {
    const r = db.prepare(`${SELECT} WHERE c.id = ?`).get(id) as ChatRow | undefined;
    return r ? toChat(r) : null;
  },

  exists(id: string | null | undefined): id is string {
    return !!id && !!db.prepare('SELECT 1 FROM chats WHERE id = ?').get(id);
  },

  /** The main chat first, then sub-chats with the newest activity first. */
  list(limit = 200): Chat[] {
    return (db.prepare(`${SELECT} ORDER BY (c.id = '${MAIN_CHAT}') DESC, c.updated_at DESC LIMIT ?`).all(limit) as ChatRow[]).map(toChat);
  },

  /** A new sub-chat. */
  create(title = NEW_CHAT_TITLE): Chat {
    const ts = now();
    const id = uid('chat');
    db.prepare('INSERT INTO chats (id, title, created_at, updated_at) VALUES (?, ?, ?, ?)').run(id, truncate(title.trim() || NEW_CHAT_TITLE, 80), ts, ts);
    return emit(id)!;
  },

  /** A new message landed in the chat. */
  touch(id: string, ts = now()) {
    db.prepare('UPDATE chats SET updated_at = MAX(updated_at, ?) WHERE id = ?').run(ts, id);
    emit(id);
  },

  /** After a rewind: the chat's time is its latest remaining message. */
  settle(id: string) {
    db.prepare('UPDATE chats SET updated_at = COALESCE((SELECT MAX(created_at) FROM messages WHERE chat_id = ?), created_at) WHERE id = ?').run(id, id);
    emit(id);
  },

  rename(id: string, title: string): Chat | null {
    if (id === MAIN_CHAT) throw fail(400, 'The main chat keeps its name.');
    const t = title.replace(/\s+/g, ' ').trim();
    if (!t) throw fail(400, 'Give the chat a name.');
    if (!db.prepare('UPDATE chats SET title = ? WHERE id = ?').run(truncate(t, 80), id).changes) return null;
    return emit(id);
  },

  /** Name a sub-chat automatically, only while its title is still `expected` (so a name the user gave is kept). */
  autoTitle(id: string, title: string, expected = NEW_CHAT_TITLE): string | null {
    const t = truncate(title.replace(/\s+/g, ' ').replace(/^["'“]+|["'”.]+$/g, '').trim(), 60);
    if (!t || id === MAIN_CHAT) return null;
    if (!db.prepare('UPDATE chats SET title = ? WHERE id = ? AND title = ?').run(t, id, expected).changes) return null;
    emit(id);
    return t;
  },

  /** Delete a sub-chat and its messages. Tool history stays in Activity; its tasks report to the main chat from now on. */
  remove(id: string): boolean {
    if (id === MAIN_CHAT) throw fail(400, 'The main chat can’t be deleted. Use “Fresh start” or rewind instead.');
    const ids = (db.prepare('SELECT id FROM messages WHERE chat_id = ?').all(id) as Array<{ id: string }>).map((r) => r.id);
    const gone = db.transaction(() => {
      for (const m of ids) db.prepare('DELETE FROM messages_fts WHERE id = ?').run(m);
      db.prepare('DELETE FROM messages WHERE chat_id = ?').run(id);
      db.prepare('UPDATE activities SET in_chat = 0, chat_id = NULL WHERE chat_id = ?').run(id);
      db.prepare('UPDATE tasks SET chat_id = NULL WHERE chat_id = ?').run(id);
      return db.prepare('DELETE FROM chats WHERE id = ?').run(id).changes > 0;
    })();
    if (gone) hub.send({ type: 'chat.removed', id });
    return gone;
  },

  /** A chat that still exists, or the main chat. */
  resolve(id: string | null | undefined): string {
    return chats.exists(id) ? id : MAIN_CHAT;
  },
};

chats.ensureMain();
