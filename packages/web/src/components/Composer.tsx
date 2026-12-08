import {
  forwardRef,
  useCallback,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent,
} from 'react';
import { AnimatePresence, motion } from 'framer-motion';
import { ArrowUp, Check, FileText, LoaderCircle, Mic, Paperclip, Sparkles, Square, X } from 'lucide-react';
import type { AttachmentRef, Chat, ChatMessage, DocumentRecord } from '@dot/shared';
import clsx from 'clsx';
import { post, uploadDocument } from '../lib/api';
import { bytes } from '../lib/format';
import { useClickOutside, useLocalStorage } from '../lib/hooks';
import { startRecorder, startWebSpeech, webSpeechAvailable, type VoiceSession } from '../lib/voice';
import {
  addLocalMessage,
  chatBusy,
  localNotice,
  NEW_CHAT,
  removeMessage,
  replaceLocalMessage,
  setChatPending,
  upsertChat,
  useDot,
} from '../store';
import { modeInfo, ModeSelector, useChatMode, useNewChatMode } from './ChatMode';
import { ProfileDot } from './pills';
import { quick, spring } from './ui';

interface PendingAttachment {
  key: string;
  name: string;
  size: number;
  mime: string;
  progress: number;
  status: 'uploading' | 'ready' | 'error';
  doc: DocumentRecord | null;
  error: string | null;
}

export interface ComposerHandle {
  addFiles(files: File[]): void;
  setText(text: string): void;
  /** After a rewind: put a message back in the box to edit. */
  restore(text: string, attachments: AttachmentRef[]): void;
  send(text: string): void;
  focus(): void;
}

export interface ComposerProps {
  /** The chat messages go to, or NEW_CHAT to start a sub-chat with the first one. */
  chatId: string;
  onChatCreated?: (chat: Chat) => void;
}

/** Unsent text per chat, so switching chats doesn't lose a draft. */
const drafts = new Map<string, string>();

function ProfileSelector({ value, onChange }: { value: string | null; onChange: (v: string | null) => void }) {
  const profiles = useDot((s) => s.profiles);
  const [open, setOpen] = useState(false);
  const close = useCallback(() => setOpen(false), []);
  const ref = useClickOutside<HTMLDivElement>(open, close);
  const current = profiles.find((p) => p.id === value);

  return (
    <div ref={ref} className="relative">
      <button
        type="button"
        aria-haspopup="listbox"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
        className="inline-flex h-8 items-center gap-1.5 rounded-full border border-line px-3 text-[13px] text-fg/85 transition-colors hover:bg-hover"
        title="Account context"
      >
        {current ? <ProfileDot color={current.color} /> : <Sparkles size={13} className="text-muted" />}
        {current?.name ?? 'Auto'}
      </button>
      <AnimatePresence>
        {open && (
          <motion.ul
            role="listbox"
            initial={{ opacity: 0, y: 6, scale: 0.98 }}
            animate={{ opacity: 1, y: 0, scale: 1 }}
            exit={{ opacity: 0, y: 4, scale: 0.98 }}
            transition={quick}
            className="absolute bottom-full left-0 z-30 mb-2 w-60 rounded-2xl border border-line bg-elevated p-1.5 shadow-float"
          >
            <li>
              <button
                type="button"
                role="option"
                aria-selected={value === null}
                onClick={() => {
                  onChange(null);
                  close();
                }}
                className="flex w-full items-start gap-2.5 rounded-xl px-2.5 py-2 text-left hover:bg-hover"
              >
                <Sparkles size={14} className="mt-1 text-muted" />
                <span className="min-w-0 flex-1">
                  <span className="block text-[14px]">Auto</span>
                  <span className="block text-[12px] leading-snug text-muted">
                    Infer from the profiles you mention
                  </span>
                </span>
                {value === null && <Check size={14} className="mt-1" />}
              </button>
            </li>
            {profiles.map((p) => (
              <li key={p.id}>
                <button
                  type="button"
                  role="option"
                  aria-selected={value === p.id}
                  onClick={() => {
                    onChange(p.id);
                    close();
                  }}
                  className="flex w-full items-center gap-2.5 rounded-xl px-2.5 py-2 text-left hover:bg-hover"
                >
                  <ProfileDot color={p.color} className="mx-[3.5px]" />
                  <span className="flex-1 truncate text-[14px]">{p.name}</span>
                  {value === p.id && <Check size={14} />}
                </button>
              </li>
            ))}
          </motion.ul>
        )}
      </AnimatePresence>
    </div>
  );
}

function AttachmentChip({ a, onRemove }: { a: PendingAttachment; onRemove: () => void }) {
  return (
    <motion.div
      layout
      initial={{ opacity: 0, scale: 0.96 }}
      animate={{ opacity: 1, scale: 1 }}
      exit={{ opacity: 0, scale: 0.96 }}
      transition={spring}
      className={clsx(
        'relative flex h-12 max-w-[240px] items-center gap-2.5 overflow-hidden rounded-xl border bg-canvas/60 pr-8 pl-2.5',
        a.status === 'error' ? 'border-danger/40' : 'border-line',
      )}
      title={a.error ?? a.name}
    >
      <span className="flex size-8 shrink-0 items-center justify-center rounded-lg bg-hover">
        {a.status === 'uploading' ? (
          <LoaderCircle size={15} className="animate-spin text-muted" />
        ) : (
          <FileText size={15} className={a.status === 'error' ? 'text-danger' : 'text-muted'} />
        )}
      </span>
      <span className="min-w-0">
        <span className="block truncate text-[13px] leading-tight">{a.name}</span>
        <span className="block text-[11.5px] leading-tight text-muted">
          {a.status === 'error' ? 'Upload failed' : a.status === 'uploading' ? `${Math.round(a.progress * 100)}%` : bytes(a.size)}
        </span>
      </span>
      {a.status === 'uploading' && (
        <span className="absolute bottom-0 left-0 h-[2px] bg-fg/40 transition-[width]" style={{ width: `${a.progress * 100}%` }} />
      )}
      <button
        type="button"
        aria-label={`Remove ${a.name}`}
        onClick={onRemove}
        className="absolute top-1/2 right-1.5 -translate-y-1/2 rounded-full p-1 text-muted hover:bg-hover hover:text-fg"
      >
        <X size={13} />
      </button>
    </motion.div>
  );
}

export const Composer = forwardRef<ComposerHandle, ComposerProps>(function Composer({ chatId, onChatCreated }, ref) {
  const [draft, setDraftState] = useState(() => drafts.get(chatId) ?? '');
  const chatRef = useRef(chatId);
  const setDraft = useCallback((t: string) => {
    setDraftState(t);
    if (t) drafts.set(chatRef.current, t);
    else drafts.delete(chatRef.current);
  }, []);
  // Switching chats swaps in that chat's draft.
  useEffect(() => {
    if (chatRef.current === chatId) return;
    chatRef.current = chatId;
    setDraftState(drafts.get(chatId) ?? '');
    setAtts([]);
  }, [chatId]);
  const [profileId, setProfileId] = useLocalStorage<string | null>('dot.composerProfile', null);
  const [atts, setAtts] = useState<PendingAttachment[]>([]);
  const [voice, setVoice] = useState<'idle' | 'listening' | 'transcribing'>('idle');
  const busy = useDot((s) => chatBusy(s, chatId));
  const chatMode = useChatMode(chatId);
  const voiceEngine = useDot((s) => s.settings?.voiceEngine ?? 'webspeech');
  const profiles = useDot((s) => s.profiles);
  const taRef = useRef<HTMLTextAreaElement>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const sourceRef = useRef<'app' | 'voice'>('app');

  // Drop a stale profile selection (profile removed from config).
  useEffect(() => {
    if (profileId && profiles.length > 0 && !profiles.some((p) => p.id === profileId)) setProfileId(null);
  }, [profileId, profiles, setProfileId]);

  useLayoutEffect(() => {
    const ta = taRef.current;
    if (!ta) return;
    ta.style.height = '0px';
    ta.style.height = `${Math.min(ta.scrollHeight, 220)}px`;
  }, [draft]);

  const addFiles = useCallback(
    (files: File[]) => {
      for (const file of files) {
        const key = `${file.name}-${file.size}-${Math.random().toString(36).slice(2)}`;
        const entry: PendingAttachment = {
          key,
          name: file.name,
          size: file.size,
          mime: file.type || 'application/octet-stream',
          progress: 0,
          status: 'uploading',
          doc: null,
          error: null,
        };
        setAtts((prev) => [...prev, entry]);
        const patchEntry = (p: Partial<PendingAttachment>) =>
          setAtts((prev) => prev.map((x) => (x.key === key ? { ...x, ...p } : x)));
        uploadDocument(file, { profileId, source: 'chat' }, (f) => patchEntry({ progress: f }))
          .then((doc) => patchEntry({ status: 'ready', doc, progress: 1 }))
          .catch((err: unknown) =>
            patchEntry({ status: 'error', error: err instanceof Error ? err.message : 'Upload failed' }),
          );
      }
    },
    [profileId],
  );

  const send = useCallback(
    async (textArg?: string, sourceArg?: 'app' | 'voice') => {
      const text = (textArg ?? draft).trim();
      const ready = atts.filter((a) => a.status === 'ready' && a.doc);
      if (!text && ready.length === 0) return;
      if (atts.some((a) => a.status === 'uploading')) {
        localNotice('info', 'Still uploading', 'Your attachments will be ready in a moment.');
        return;
      }
      const source = sourceArg ?? sourceRef.current;
      sourceRef.current = 'app';
      const localId = `local-${Math.random().toString(36).slice(2)}`;
      const now = Date.now();
      const target = chatId;
      const local: ChatMessage = {
        id: localId,
        chatId: target,
        role: 'user',
        text,
        profileIds: profileId ? [profileId] : [],
        taskId: null,
        source,
        createdAt: now,
        attachments: ready.map((a) => ({
          documentId: a.doc!.id,
          name: a.name,
          mime: a.mime,
          size: a.size,
        })),
        streaming: false,
        suggestedRule: null,
      };
      addLocalMessage(local);
      setChatPending({ chatId: target, since: now });
      setDraft('');
      setAtts([]);
      try {
        const res = await post<{ message: ChatMessage; chat: Chat }>('/api/chat', {
          text,
          profileId,
          attachments: ready.map((a) => a.doc!.id),
          source,
          chatId: target === NEW_CHAT ? null : target,
          newChat: target === NEW_CHAT,
          ...(target === NEW_CHAT ? { mode: useNewChatMode.getState().mode } : {}),
        });
        upsertChat(res.chat);
        replaceLocalMessage(localId, res.message);
        if (target === NEW_CHAT) {
          useNewChatMode.setState({ mode: 'normal' });
          const p = useDot.getState().chatPending;
          if (p?.chatId === NEW_CHAT) setChatPending({ chatId: res.chat.id, since: p.since });
          onChatCreated?.(res.chat);
        }
      } catch (err) {
        removeMessage(localId);
        setChatPending(null);
        setDraft(text);
        localNotice('warning', 'Message not sent', err instanceof Error ? err.message : null);
      }
    },
    [atts, draft, profileId, chatId, onChatCreated, setDraft],
  );

  const stop = useCallback(async () => {
    if (useDot.getState().chatPending?.chatId === chatId) setChatPending(null);
    try {
      await post('/api/chat/stop', { chatId });
    } catch (err) {
      localNotice('warning', 'Could not stop', err instanceof Error ? err.message : null);
    }
  }, [chatId]);

  useImperativeHandle(
    ref,
    () => ({
      addFiles,
      setText: (t: string) => {
        setDraft(t);
        taRef.current?.focus();
      },
      restore: (t: string, refs: AttachmentRef[]) => {
        setDraft(t);
        const docs = useDot.getState().documents;
        setAtts(
          refs
            .filter((r) => docs[r.documentId])
            .map((r) => ({
              key: `${r.documentId}-${Math.random().toString(36).slice(2)}`,
              name: r.name,
              size: r.size,
              mime: r.mime,
              progress: 1,
              status: 'ready' as const,
              doc: docs[r.documentId]!,
              error: null,
            })),
        );
        requestAnimationFrame(() => {
          const ta = taRef.current;
          if (!ta) return;
          ta.focus();
          ta.setSelectionRange(ta.value.length, ta.value.length);
        });
      },
      send: (t: string) => void send(t, 'app'),
      focus: () => taRef.current?.focus(),
    }),
    [addFiles, send, setDraft],
  );

  // ─── Voice (push-to-talk: hold to talk & send, click to toggle dictation) ──
  const session = useRef<VoiceSession | null>(null);
  const mode = useRef<'hold' | 'toggle'>('hold');
  const pressedAt = useRef(0);
  const held = useRef(false);
  const base = useRef('');

  const join = (a: string, b: string) => (a && b ? `${a.replace(/\s+$/, '')} ${b}` : a || b);

  // Leaving the chat while listening must not leave the microphone on.
  useEffect(
    () => () => {
      session.current?.cancel();
      session.current = null;
    },
    [],
  );

  const finishVoice = useCallback(
    async (autoSend: boolean) => {
      const s = session.current;
      session.current = null;
      if (!s) return;
      setVoice('transcribing');
      try {
        const text = await s.stop();
        const full = join(base.current, text);
        setDraft(full);
        if (autoSend && text) await send(full, 'voice');
        else {
          if (text) sourceRef.current = 'voice';
          taRef.current?.focus();
        }
      } catch (err) {
        localNotice('warning', 'Voice input failed', err instanceof Error ? err.message : null);
      } finally {
        setVoice('idle');
      }
    },
    [send],
  );

  const startVoice = useCallback(async () => {
    base.current = draft;
    mode.current = 'hold';
    pressedAt.current = Date.now();
    try {
      const useWeb = voiceEngine === 'webspeech' && webSpeechAvailable();
      session.current = useWeb
        ? startWebSpeech((t) => setDraft(join(base.current, t)))
        : await startRecorder();
      setVoice('listening');
      // Released before the recorder came up → treat as a click (toggle mode).
      if (!held.current) mode.current = 'toggle';
    } catch (err) {
      session.current = null;
      setVoice('idle');
      localNotice('warning', 'Microphone unavailable', err instanceof Error ? err.message : null);
    }
  }, [draft, voiceEngine]);

  const onMicDown = () => {
    held.current = true;
    if (voice === 'listening') {
      if (mode.current === 'toggle') void finishVoice(false);
      return;
    }
    if (voice === 'idle') void startVoice();
  };
  const onMicUp = () => {
    held.current = false;
    if (voice !== 'listening' || mode.current !== 'hold') return;
    if (Date.now() - pressedAt.current >= 350) void finishVoice(true);
    else mode.current = 'toggle';
  };
  const onMicKey = (e: KeyboardEvent<HTMLButtonElement>) => {
    if (e.key !== 'Enter' && e.key !== ' ') return;
    e.preventDefault();
    if (voice === 'listening') void finishVoice(false);
    else if (voice === 'idle') {
      held.current = false;
      void startVoice().then(() => (mode.current = 'toggle'));
    }
  };

  const onKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
      e.preventDefault();
      if (!busy) void send();
    }
  };

  const canSend = (draft.trim().length > 0 || atts.some((a) => a.status === 'ready')) && !atts.some((a) => a.status === 'uploading');

  return (
    <div className="pointer-events-none absolute inset-x-0 bottom-0 z-10">
      <div className="composer-fade h-10" />
      <div className="pointer-events-auto bg-canvas px-4 pb-3">
        <div className="mx-auto max-w-[760px]">
          <div
            className={clsx(
              'rounded-[26px] border bg-elevated shadow-float transition-colors duration-200',
              voice === 'listening' ? 'border-line-strong' : 'border-line',
            )}
          >
            <AnimatePresence initial={false}>
              {atts.length > 0 && (
                <motion.div
                  initial={{ height: 0, opacity: 0 }}
                  animate={{ height: 'auto', opacity: 1 }}
                  exit={{ height: 0, opacity: 0 }}
                  transition={spring}
                  className="overflow-hidden"
                >
                  <div className="flex flex-wrap gap-2 px-3 pt-3">
                    <AnimatePresence initial={false}>
                      {atts.map((a) => (
                        <AttachmentChip
                          key={a.key}
                          a={a}
                          onRemove={() => setAtts((prev) => prev.filter((x) => x.key !== a.key))}
                        />
                      ))}
                    </AnimatePresence>
                  </div>
                </motion.div>
              )}
            </AnimatePresence>

            <textarea
              ref={taRef}
              value={draft}
              onChange={(e) => setDraft(e.target.value)}
              onKeyDown={onKeyDown}
              onPaste={(e) => {
                const files = Array.from(e.clipboardData.files);
                if (files.length) {
                  e.preventDefault();
                  addFiles(files);
                }
              }}
              rows={1}
              placeholder={voice === 'listening' ? 'Listening…' : 'Message Clara'}
              aria-label="Message Clara"
              className="block max-h-[220px] w-full resize-none bg-transparent px-5 pt-3.5 pb-1 text-[15.5px] leading-[1.6] text-fg outline-none placeholder:text-muted/80"
            />

            <div className="flex items-center gap-1.5 px-2.5 pt-1 pb-2.5">
              <button
                type="button"
                aria-label="Attach files"
                title="Attach files"
                onClick={() => fileRef.current?.click()}
                className="inline-flex size-8 items-center justify-center rounded-full text-muted transition-colors hover:bg-hover hover:text-fg"
              >
                <Paperclip size={17} />
              </button>
              <input
                ref={fileRef}
                type="file"
                multiple
                hidden
                onChange={(e) => {
                  addFiles(Array.from(e.target.files ?? []));
                  e.target.value = '';
                }}
              />
              <ProfileSelector value={profileId} onChange={setProfileId} />
              <ModeSelector chatId={chatId} />

              <div className="ml-auto flex items-center gap-1.5">
                <button
                  type="button"
                  aria-label={voice === 'listening' ? 'Stop listening' : 'Voice input (hold to talk)'}
                  title={voice === 'listening' ? 'Release or click to stop' : 'Hold to talk · click to dictate'}
                  aria-pressed={voice === 'listening'}
                  onPointerDown={onMicDown}
                  onPointerUp={onMicUp}
                  onPointerLeave={() => {
                    if (held.current) onMicUp();
                  }}
                  onKeyDown={onMicKey}
                  className={clsx(
                    'relative inline-flex size-8 touch-none items-center justify-center rounded-full transition-colors select-none',
                    voice === 'listening' ? 'bg-fg text-canvas' : 'text-muted hover:bg-hover hover:text-fg',
                  )}
                >
                  {voice === 'transcribing' ? (
                    <LoaderCircle size={16} className="animate-spin" />
                  ) : (
                    <Mic size={17} />
                  )}
                  {voice === 'listening' && (
                    <motion.span
                      className="absolute inset-0 rounded-full border border-fg/40"
                      animate={{ scale: [1, 1.45], opacity: [0.6, 0] }}
                      transition={{ duration: 1.2, repeat: Infinity, ease: 'easeOut' }}
                    />
                  )}
                </button>

                <AnimatePresence mode="popLayout" initial={false}>
                  {busy ? (
                    <motion.button
                      key="stop"
                      type="button"
                      aria-label="Stop"
                      title="Stop"
                      onClick={() => void stop()}
                      initial={{ scale: 0.7, opacity: 0 }}
                      animate={{ scale: 1, opacity: 1 }}
                      exit={{ scale: 0.7, opacity: 0 }}
                      transition={spring}
                      className="inline-flex size-9 items-center justify-center rounded-full bg-fg text-canvas"
                    >
                      <Square size={13} fill="currentColor" />
                    </motion.button>
                  ) : (
                    <motion.button
                      key="send"
                      type="button"
                      aria-label="Send"
                      title="Send"
                      disabled={!canSend}
                      onClick={() => void send()}
                      initial={{ scale: 0.7, opacity: 0 }}
                      animate={{ scale: 1, opacity: 1 }}
                      exit={{ scale: 0.7, opacity: 0 }}
                      transition={spring}
                      className="inline-flex size-9 items-center justify-center rounded-full bg-fg text-canvas transition-opacity disabled:opacity-25"
                    >
                      <ArrowUp size={18} strokeWidth={2} />
                    </motion.button>
                  )}
                </AnimatePresence>
              </div>
            </div>
          </div>
          <p className="mt-2 text-center text-[12px] text-muted/80">
            {voice === 'listening'
              ? mode.current === 'hold'
                ? 'Release to send'
                : 'Listening — click the mic to finish'
              : modeInfo(chatMode).footer}
          </p>
        </div>
      </div>
    </div>
  );
});

