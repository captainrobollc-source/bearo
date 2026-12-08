import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { AnimatePresence, motion } from 'framer-motion';
import { ChevronDown, Ellipsis, MessageSquare, Pencil, Pin, Plus, RotateCcw, SquarePen, Trash2 } from 'lucide-react';
import type { Chat, ChatMessage } from '@dot/shared';
import clsx from 'clsx';
import { create } from 'zustand';
import { del, patch, post } from '../lib/api';
import { relativeTime } from '../lib/format';
import { useClickOutside } from '../lib/hooks';
import { navigate } from '../lib/router';
import { localNotice, NEW_CHAT, sortedChats, upsertChat, useDot } from '../store';
import { modeInfo, useNewChatMode } from './ChatMode';
import { Button, Input, Modal, quick } from './ui';

// ─── Actions ────────────────────────────────────────────────────────────────

export function openChat(id: string) {
  navigate('chat', { id: id === useDot.getState().mainChatId ? null : id });
}

/** A new chat starts in the normal mode (the mode picker can change it before the first message). */
export function newChat() {
  useNewChatMode.setState({ mode: 'normal' });
  navigate('chat', { id: NEW_CHAT });
}

async function freshStart(chat: Chat) {
  try {
    await post<{ message: ChatMessage }>(`/api/chats/${encodeURIComponent(chat.id)}/fresh`);
  } catch (err) {
    localNotice('warning', 'Couldn’t start fresh', err instanceof Error ? err.message : null);
  }
}

// ─── Rename / delete dialogs (one copy, opened from the sidebar or the top bar) ──

const useChatDialog = create<{ kind: 'rename' | 'delete' | null; chat: Chat | null }>(() => ({ kind: null, chat: null }));
const openDialog = (kind: 'rename' | 'delete', chat: Chat) => useChatDialog.setState({ kind, chat });
const closeDialog = () => useChatDialog.setState({ kind: null });

export function ChatDialogs() {
  const { kind, chat } = useChatDialog();
  const [title, setTitle] = useState('');
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    if (kind === 'rename' && chat) setTitle(chat.title);
  }, [kind, chat]);

  const rename = async () => {
    if (!chat || !title.trim()) return;
    setBusy(true);
    try {
      const res = await patch<{ chat: Chat }>(`/api/chats/${encodeURIComponent(chat.id)}`, { title: title.trim() });
      upsertChat(res.chat);
      closeDialog();
    } catch (err) {
      localNotice('warning', 'Couldn’t rename the chat', err instanceof Error ? err.message : null);
    } finally {
      setBusy(false);
    }
  };

  const remove = async () => {
    if (!chat) return;
    setBusy(true);
    try {
      await del(`/api/chats/${encodeURIComponent(chat.id)}`);
      closeDialog();
    } catch (err) {
      localNotice('warning', 'Couldn’t delete the chat', err instanceof Error ? err.message : null);
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <Modal
        open={kind === 'rename'}
        onClose={closeDialog}
        title="Rename chat"
        width={420}
        footer={
          <>
            <Button onClick={closeDialog}>Cancel</Button>
            <Button variant="primary" disabled={busy || !title.trim()} onClick={() => void rename()}>
              Save
            </Button>
          </>
        }
      >
        <Input
          autoFocus
          value={title}
          maxLength={80}
          aria-label="Chat name"
          className="h-10"
          onChange={(e) => setTitle(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter') void rename();
          }}
        />
      </Modal>
      <Modal
        open={kind === 'delete'}
        onClose={closeDialog}
        title={`Delete “${chat?.title ?? 'chat'}”?`}
        width={440}
        footer={
          <>
            <Button onClick={closeDialog}>Cancel</Button>
            <Button variant="danger" disabled={busy} onClick={() => void remove()}>
              Delete chat
            </Button>
          </>
        }
      >
        <p className="text-[14px] leading-relaxed text-muted">
          Its messages are deleted for good. Tool history stays in Activity, and background tasks it started keep running and report to
          the main chat.
        </p>
      </Modal>
    </>
  );
}

// ─── Sidebar list ───────────────────────────────────────────────────────────

const MAX_SHOWN = 12;

export function ChatList({ activeChatId }: { activeChatId: string | null }) {
  const chats = useDot((s) => s.chats);
  const [all, setAll] = useState(false);
  const list = sortedChats(chats);
  const subs = list.filter((c) => !c.main);
  const shown = all ? subs : subs.slice(0, MAX_SHOWN);
  const main = list.find((c) => c.main);

  return (
    <div className="flex min-h-0 flex-1 flex-col border-t border-line pt-2">
      <div className="flex items-center px-4 pb-1">
        <span className="text-[11.5px] font-medium tracking-wide text-muted uppercase">Chats</span>
        <button
          type="button"
          onClick={newChat}
          title="New chat with fresh context"
          aria-label="New chat"
          className="ml-auto inline-flex size-7 items-center justify-center rounded-lg text-muted hover:bg-hover hover:text-fg"
        >
          <Plus size={16} />
        </button>
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto px-2 pb-2">
        {main && <ChatRow chat={main} active={activeChatId === main.id} />}
        {activeChatId === NEW_CHAT && (
          <div className="flex h-9 items-center gap-2.5 rounded-lg bg-active px-2.5 text-[13.5px] text-fg">
            <SquarePen size={15} className="shrink-0" />
            <span className="truncate">New chat</span>
          </div>
        )}
        {shown.map((c) => (
          <ChatRow key={c.id} chat={c} active={activeChatId === c.id} />
        ))}
        {subs.length > MAX_SHOWN && (
          <button type="button" onClick={() => setAll(!all)} className="mt-0.5 h-8 w-full rounded-lg px-2.5 text-left text-[12.5px] text-muted hover:bg-hover hover:text-fg">
            {all ? 'Show fewer' : `Show all ${subs.length} chats`}
          </button>
        )}
        {subs.length === 0 && activeChatId !== NEW_CHAT && (
          <p className="px-2.5 pt-1 text-[12px] leading-snug text-muted">Start a new chat for a side topic. It begins with fresh context.</p>
        )}
      </div>
    </div>
  );
}

function ChatRow({ chat, active }: { chat: Chat; active: boolean }) {
  return (
    <div
      className={clsx(
        'group relative flex h-9 items-center rounded-lg text-[13.5px] transition-colors',
        active ? 'bg-active text-fg' : 'text-fg/80 hover:bg-hover hover:text-fg',
      )}
    >
      <button
        type="button"
        onClick={() => openChat(chat.id)}
        aria-current={active ? 'page' : undefined}
        title={chat.main ? 'Your main chat. Telegram, voice and check-ins land here.' : (chat.preview ?? chat.title)}
        className="flex h-full min-w-0 flex-1 items-center gap-2.5 px-2.5 text-left"
      >
        {chat.main ? (
          <Pin size={14} className="shrink-0 text-muted" />
        ) : chat.mode !== 'normal' ? (
          <span className={clsx('shrink-0', chat.mode === 'auto' ? 'text-danger/90' : 'text-muted')} title={modeInfo(chat.mode).label}>
            {modeInfo(chat.mode).icon}
          </span>
        ) : (
          <MessageSquare size={14} className="shrink-0 text-muted" />
        )}
        <span className="truncate">{chat.title}</span>
        {!chat.main && <span className="ml-auto shrink-0 pl-1 text-[11px] text-muted group-hover:hidden">{relativeTime(chat.updatedAt)}</span>}
      </button>
      {!chat.main && (
        <div className="hidden shrink-0 items-center pr-1 group-focus-within:flex group-hover:flex">
          <button
            type="button"
            onClick={() => openDialog('rename', chat)}
            aria-label={`Rename ${chat.title}`}
            title="Rename"
            className="inline-flex size-7 items-center justify-center rounded-md text-muted hover:bg-hover hover:text-fg"
          >
            <Pencil size={13} />
          </button>
          <button
            type="button"
            onClick={() => openDialog('delete', chat)}
            aria-label={`Delete ${chat.title}`}
            title="Delete"
            className="inline-flex size-7 items-center justify-center rounded-md text-muted hover:bg-hover hover:text-danger"
          >
            <Trash2 size={13} />
          </button>
        </div>
      )}
    </div>
  );
}

// ─── Top bar: current chat name (a switcher) and its menu ───────────────────

/** The id the chat route shows: a sub-chat, the new-chat draft, or the main chat. */
export function useCurrentChatId(param: string | null): string {
  const main = useDot((s) => s.mainChatId);
  return param || main;
}

function MenuItem({ icon, children, onClick, danger }: { icon: ReactNode; children: ReactNode; onClick: () => void; danger?: boolean }) {
  return (
    <button
      type="button"
      role="menuitem"
      onClick={onClick}
      className={clsx(
        'flex w-full items-center gap-2.5 rounded-xl px-2.5 py-2 text-left text-[13.5px] hover:bg-hover',
        danger ? 'text-danger' : 'text-fg',
      )}
    >
      <span className={clsx('shrink-0', !danger && 'text-muted')}>{icon}</span>
      <span className="min-w-0 flex-1">{children}</span>
    </button>
  );
}

function Dropdown({ open, align, children }: { open: boolean; align: 'left' | 'right'; children: ReactNode }) {
  return (
    <AnimatePresence>
      {open && (
        <motion.div
          role="menu"
          initial={{ opacity: 0, y: -4, scale: 0.98 }}
          animate={{ opacity: 1, y: 0, scale: 1 }}
          exit={{ opacity: 0, y: -2, scale: 0.98 }}
          transition={quick}
          className={clsx(
            'absolute top-full z-40 mt-1.5 max-h-[60vh] w-72 overflow-y-auto rounded-2xl border border-line bg-elevated p-1.5 shadow-float',
            align === 'left' ? 'left-0' : 'right-0',
          )}
        >
          {children}
        </motion.div>
      )}
    </AnimatePresence>
  );
}

export function ChatTitle({ chatId }: { chatId: string }) {
  const chats = useDot((s) => s.chats);
  const [open, setOpen] = useState(false);
  const close = useCallback(() => setOpen(false), []);
  const ref = useClickOutside<HTMLDivElement>(open, close);
  const chat = chats[chatId];
  const title = chatId === NEW_CHAT ? 'New chat' : (chat?.title ?? '');
  const go = (fn: () => void) => () => {
    close();
    fn();
  };

  return (
    <div ref={ref} className="relative min-w-0">
      <button
        type="button"
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={() => setOpen(!open)}
        className="flex max-w-[40vw] items-center gap-1 rounded-lg px-2 py-1 text-[14px] font-medium text-fg/90 hover:bg-hover"
        title="Switch chat"
      >
        <span className="truncate">{title}</span>
        <ChevronDown size={14} className="shrink-0 text-muted" />
      </button>
      <Dropdown open={open} align="left">
        <MenuItem icon={<SquarePen size={15} />} onClick={go(newChat)}>
          New chat
        </MenuItem>
        <div className="my-1 h-px bg-line" />
        {sortedChats(chats).map((c) => (
          <button
            key={c.id}
            type="button"
            role="menuitem"
            onClick={go(() => openChat(c.id))}
            className={clsx('flex w-full items-start gap-2.5 rounded-xl px-2.5 py-2 text-left hover:bg-hover', c.id === chatId && 'bg-active')}
          >
            <span className="mt-0.5 shrink-0 text-muted" title={c.mode !== 'normal' ? modeInfo(c.mode).label : undefined}>
              {c.main ? <Pin size={14} /> : c.mode !== 'normal' ? modeInfo(c.mode).icon : <MessageSquare size={14} />}
            </span>
            <span className="min-w-0 flex-1">
              <span className="block truncate text-[13.5px]">{c.title}</span>
              {c.preview && <span className="block truncate text-[12px] text-muted">{c.preview}</span>}
            </span>
          </button>
        ))}
      </Dropdown>
    </div>
  );
}

export function ChatActions({ chatId }: { chatId: string }) {
  const chat = useDot((s) => s.chats[chatId]);
  const [open, setOpen] = useState(false);
  const close = useCallback(() => setOpen(false), []);
  const ref = useClickOutside<HTMLDivElement>(open, close);
  const go = (fn: () => void) => () => {
    close();
    fn();
  };

  return (
    <div className="flex items-center gap-1">
      <button
        type="button"
        onClick={newChat}
        title="New chat with fresh context"
        className="inline-flex h-8 items-center gap-1.5 rounded-full px-3 text-[13px] text-fg/85 hover:bg-hover"
      >
        <SquarePen size={15} /> <span className="hidden sm:inline">New chat</span>
      </button>
      {chat && (
        <div ref={ref} className="relative">
          <button
            type="button"
            aria-label="Chat options"
            title="Chat options"
            aria-haspopup="menu"
            aria-expanded={open}
            onClick={() => setOpen(!open)}
            className="inline-flex size-8 items-center justify-center rounded-full text-muted hover:bg-hover hover:text-fg"
          >
            <Ellipsis size={17} />
          </button>
          <Dropdown open={open} align="right">
            <MenuItem icon={<RotateCcw size={15} />} onClick={go(() => void freshStart(chat))}>
              Fresh start
              <span className="block text-[12px] leading-snug text-muted">Clara ignores this chat above a divider. Memory and rules stay.</span>
            </MenuItem>
            {!chat.main && (
              <>
                <MenuItem icon={<Pencil size={15} />} onClick={go(() => openDialog('rename', chat))}>
                  Rename
                </MenuItem>
                <MenuItem icon={<Trash2 size={15} />} danger onClick={go(() => openDialog('delete', chat))}>
                  Delete chat
                </MenuItem>
              </>
            )}
          </Dropdown>
        </div>
      )}
    </div>
  );
}

/** Keeps the route valid: a deleted chat falls back to the main chat. */
export function useChatRouteGuard(chatId: string) {
  const ready = useDot((s) => s.ready);
  const exists = useDot((s) => chatId === NEW_CHAT || !!s.chats[chatId]);
  const warned = useRef(false);
  useEffect(() => {
    if (!ready || exists) return;
    if (!warned.current) {
      warned.current = true;
      navigate('chat');
    }
  }, [ready, exists]);
  useEffect(() => {
    warned.current = false;
  }, [chatId]);
}

