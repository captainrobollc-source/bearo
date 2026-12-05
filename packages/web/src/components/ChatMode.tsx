import { useCallback, useState, type ReactNode } from 'react';
import { AnimatePresence, motion } from 'framer-motion';
import { Check, Eye, Hand, Shield, Zap } from 'lucide-react';
import type { Chat, ChatMode } from '@dot/shared';
import clsx from 'clsx';
import { create } from 'zustand';
import { patch } from '../lib/api';
import { useClickOutside } from '../lib/hooks';
import { navigate } from '../lib/router';
import { localNotice, NEW_CHAT, upsertChat, useDot } from '../store';
import { quick } from './ui';

/** Permission modes, from the most careful to the least. Only the user changes them; Bearo can't. */
export const MODES: Array<{ id: ChatMode; label: string; icon: ReactNode; blurb: string; footer: string }> = [
  {
    id: 'readonly',
    label: 'Read-only',
    icon: <Eye size={14} />,
    blurb: 'Reads, searches and browses. Won’t send, save, click buttons or change anything.',
    footer: 'Read-only: Bearo looks things up here but won’t send, save or change anything.',
  },
  {
    id: 'ask',
    label: 'Ask first',
    icon: <Hand size={14} />,
    blurb: 'Asks before every change, even notes, drafts and button clicks. Your rules are paused here.',
    footer: 'Ask first: Bearo checks with you before every change in this chat.',
  },
  {
    id: 'normal',
    label: 'Normal',
    icon: <Shield size={14} />,
    blurb: 'Reads freely, follows your rules, asks before Tier 3 actions.',
    footer: 'Bearo reads freely, follows your rules, and always asks before Tier 3 actions.',
  },
  {
    id: 'auto',
    label: 'Auto-approve',
    icon: <Zap size={14} />,
    blurb: 'No cards for anything a rule could approve. Money, deleting, sensitive data and commands still ask.',
    footer: 'Auto-approve: routine actions run without asking. Money, deleting, sensitive data and commands still ask.',
  },
];

export const modeInfo = (m: ChatMode | undefined) => MODES.find((x) => x.id === m) ?? MODES[2]!;

/** The mode the next new chat starts in (picked before its first message is sent). */
export const useNewChatMode = create<{ mode: ChatMode }>(() => ({ mode: 'normal' }));

/** The mode a chat runs in; a chat not created yet uses the picked new-chat mode. */
export function useChatMode(chatId: string): ChatMode {
  const saved = useDot((s) => s.chats[chatId]?.mode);
  const pending = useNewChatMode((s) => s.mode);
  return chatId === NEW_CHAT ? pending : (saved ?? 'normal');
}

export function ModeSelector({ chatId }: { chatId: string }) {
  const isMain = useDot((s) => chatId === s.mainChatId);
  const mode = useChatMode(chatId);
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const close = useCallback(() => setOpen(false), []);
  const ref = useClickOutside<HTMLDivElement>(open, close);
  const current = modeInfo(mode);

  const pick = async (m: ChatMode) => {
    close();
    if (m === mode) return;
    if (chatId === NEW_CHAT) {
      useNewChatMode.setState({ mode: m });
      return;
    }
    if (isMain) {
      // The main chat (Telegram, check-ins, background updates) always uses the normal approvals.
      useNewChatMode.setState({ mode: m });
      navigate('chat', { id: NEW_CHAT });
      return;
    }
    setBusy(true);
    try {
      const res = await patch<{ chat: Chat }>(`/api/chats/${encodeURIComponent(chatId)}`, { mode: m });
      upsertChat(res.chat);
    } catch (err) {
      localNotice('warning', 'Couldn’t change the mode', err instanceof Error ? err.message : null);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div ref={ref} className="relative">
      <button
        type="button"
        aria-haspopup="listbox"
        aria-expanded={open}
        disabled={busy}
        onClick={() => setOpen((v) => !v)}
        className={clsx(
          'inline-flex h-8 items-center gap-1.5 rounded-full border px-3 text-[13px] transition-colors hover:bg-hover disabled:opacity-60',
          mode === 'normal' ? 'border-line text-fg/85' : 'border-line-strong bg-active text-fg',
        )}
        title="Permission mode: how much Bearo asks before acting in this chat"
      >
        <span className={clsx(mode === 'auto' ? 'text-danger/90' : 'text-muted')}>{current.icon}</span>
        <span className="hidden sm:inline">{current.label}</span>
      </button>
      <AnimatePresence>
        {open && (
          <motion.ul
            role="listbox"
            aria-label="Permission mode"
            initial={{ opacity: 0, y: 6, scale: 0.98 }}
            animate={{ opacity: 1, y: 0, scale: 1 }}
            exit={{ opacity: 0, y: 4, scale: 0.98 }}
            transition={quick}
            className="absolute bottom-full left-0 z-30 mb-2 w-80 rounded-2xl border border-line bg-elevated p-1.5 shadow-float"
          >
            <li className="px-2.5 pt-1.5 pb-1 text-[12px] text-muted">
              {isMain ? 'The main chat always uses Normal. Another mode starts a new chat.' : 'Applies to this chat and the tasks it starts.'}
            </li>
            {MODES.map((m) => (
              <li key={m.id}>
                <button
                  type="button"
                  role="option"
                  aria-selected={mode === m.id}
                  onClick={() => void pick(m.id)}
                  className="flex w-full items-start gap-2.5 rounded-xl px-2.5 py-2 text-left hover:bg-hover"
                >
                  <span className={clsx('mt-1', m.id === 'auto' ? 'text-danger/90' : 'text-muted')}>{m.icon}</span>
                  <span className="min-w-0 flex-1">
                    <span className="block text-[14px]">
                      {m.label}
                      {isMain && m.id !== 'normal' && <span className="text-[12px] text-muted"> · new chat</span>}
                    </span>
                    <span className="block text-[12px] leading-snug text-muted">{m.blurb}</span>
                  </span>
                  {mode === m.id && <Check size={14} className="mt-1" />}
                </button>
              </li>
            ))}
          </motion.ul>
        )}
      </AnimatePresence>
    </div>
  );
}
