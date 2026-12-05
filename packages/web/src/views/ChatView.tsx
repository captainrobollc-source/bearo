import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type DragEvent } from 'react';
import { AnimatePresence, motion } from 'framer-motion';
import {
  ArrowDown,
  BookmarkPlus,
  CalendarClock,
  Check,
  FileText,
  GraduationCap,
  Inbox,
  Mic,
  Paperclip,
  Pencil,
  Send,
  Undo2,
  Workflow,
} from 'lucide-react';
import type { ChatMessage, MemoryNote, RewindResult, ToolActivity } from '@dot/shared';
import clsx from 'clsx';
import { api, post } from '../lib/api';
import { clockTime, truncate } from '../lib/format';
import { navigate } from '../lib/router';
import { chatBusy, FRESH_START, localNotice, mergeHistory, NEW_CHAT, setChatPending, store, upsertChat, useDot } from '../store';
import { Composer, type ComposerHandle } from '../components/Composer';
import { openChat, useChatRouteGuard } from '../components/chats';
import { CopyButton, Markdown } from '../components/Markdown';
import { Orb } from '../components/Orb';
import { ToolPill } from '../components/ToolPill';
import { ProfilePills } from '../components/pills';
import { Button, Modal, Skeleton, quick, spring } from '../components/ui';

type StreamItem = { kind: 'message'; at: number; m: ChatMessage } | { kind: 'tool'; at: number; a: ToolActivity };

const SUGGESTIONS = [
  { icon: <Inbox size={16} />, text: 'Check all my inboxes for anything urgent' },
  { icon: <GraduationCap size={16} />, text: "What's due on Canvas this week?" },
  { icon: <CalendarClock size={16} />, text: 'Find conflicts on my calendars for the next 7 days' },
  { icon: <Workflow size={16} />, text: 'Track my latest order and ask support for an update' },
];

function SourceIcon({ source }: { source: ChatMessage['source'] }) {
  if (source === 'telegram')
    return (
      <span title="Sent from Telegram" className="text-muted">
        <Send size={12} />
      </span>
    );
  if (source === 'voice')
    return (
      <span title="Voice" className="text-muted">
        <Mic size={12} />
      </span>
    );
  return null;
}

function AttachmentList({ m }: { m: ChatMessage }) {
  if (m.attachments.length === 0) return null;
  return (
    <div className={clsx('flex flex-wrap gap-1.5', m.role === 'user' ? 'justify-end' : 'justify-start')}>
      {m.attachments.map((a) => (
        <button
          key={a.documentId}
          type="button"
          onClick={() => navigate('documents', { focus: a.documentId })}
          className="inline-flex h-9 max-w-[240px] items-center gap-2 rounded-xl border border-line px-2.5 text-[13px] text-fg/85 hover:bg-hover"
        >
          <FileText size={14} className="shrink-0 text-muted" />
          <span className="truncate">{a.name}</span>
        </button>
      ))}
    </div>
  );
}

async function saveAsRule(title: string, body: string, profileId: string | null) {
  try {
    const res = await post<{ note: MemoryNote }>('/api/memory', {
      kind: 'feedback',
      profileId,
      title: truncate(title, 60),
      body,
    });
    store.upsertMemory(res.note);
    localNotice('success', 'Saved as a standing rule', 'Bearo will follow it from now on.');
    return true;
  } catch (err) {
    localNotice('warning', 'Could not save rule', err instanceof Error ? err.message : null);
    return false;
  }
}

type RewindFn = (m: ChatMessage) => void;

function RewindButton({ m, onRewind, label, title }: { m: ChatMessage; onRewind: RewindFn; label: string; title: string }) {
  return (
    <button
      type="button"
      onClick={() => onRewind(m)}
      title={title}
      className="inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-[12px] text-muted hover:bg-hover hover:text-fg"
    >
      {m.role === 'user' ? <Pencil size={13} /> : <Undo2 size={13} />}
      {label}
    </button>
  );
}

const UserMessage = memo(function UserMessage({ m, onRewind }: { m: ChatMessage; onRewind: RewindFn }) {
  const [saved, setSaved] = useState(false);
  const pending = m.id.startsWith('local-');
  return (
    <div className="group flex flex-col items-end gap-1.5">
      <AttachmentList m={m} />
      {m.text && (
        <div
          className={clsx(
            'max-w-[85%] rounded-3xl bg-elevated px-5 py-2.5 text-[15.5px] leading-[1.6] whitespace-pre-wrap [overflow-wrap:anywhere] text-fg transition-opacity',
            pending && 'opacity-70',
          )}
        >
          {m.text}
        </div>
      )}
      <div className="flex h-7 items-center gap-1 text-muted opacity-0 transition-opacity group-focus-within:opacity-100 group-hover:opacity-100">
        <SourceIcon source={m.source} />
        <ProfilePills ids={m.profileIds} size="xs" />
        <span className="px-1 text-[11.5px]">{clockTime(m.createdAt)}</span>
        {m.text && <CopyButton text={m.text} label="Copy" />}
        {!pending && <RewindButton m={m} onRewind={onRewind} label="Edit" title="Rewind to before this message and edit it" />}
        {m.text && !pending && (
          <button
            type="button"
            disabled={saved}
            onClick={async () => setSaved(await saveAsRule(m.text, m.text, m.profileIds[0] ?? null))}
            className="inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-[12px] hover:bg-hover hover:text-fg"
            title="Promote this correction into a permanent standing rule"
          >
            {saved ? <Check size={13} /> : <BookmarkPlus size={13} />}
            {saved ? 'Saved' : 'Save as standing rule'}
          </button>
        )}
      </div>
    </div>
  );
});

const AssistantMessage = memo(function AssistantMessage({ m, onRewind, last }: { m: ChatMessage; onRewind: RewindFn; last: boolean }) {
  const [saved, setSaved] = useState(false);
  const meta = m.profileIds.length > 0 || m.taskId || m.source === 'telegram' || m.source === 'heartbeat';
  return (
    <div className="group">
      {meta && (
        <div className="mb-1.5 flex flex-wrap items-center gap-1.5">
          <ProfilePills ids={m.profileIds} size="xs" />
          {m.taskId && (
            <button
              type="button"
              onClick={() => navigate('activity', { task: m.taskId })}
              className="inline-flex h-[20px] items-center gap-1 rounded-full px-1.5 text-[11.5px] text-muted hover:bg-hover hover:text-fg"
            >
              <Workflow size={12} /> Background task
            </button>
          )}
          {m.source === 'heartbeat' && <span className="text-[11.5px] text-muted">Proactive check-in</span>}
          <SourceIcon source={m.source} />
        </div>
      )}
      <AttachmentList m={m} />
      <Markdown text={m.text} streaming={m.streaming} />
      {m.suggestedRule && (
        <motion.div
          initial={{ opacity: 0, y: 4 }}
          animate={{ opacity: 1, y: 0 }}
          transition={quick}
          className="mt-3 flex items-start gap-3 rounded-2xl border border-line px-4 py-3"
        >
          <BookmarkPlus size={16} className="mt-0.5 shrink-0 text-muted" />
          <div className="min-w-0 flex-1">
            <div className="text-[13.5px] font-medium">{m.suggestedRule.title}</div>
            <div className="text-[13px] text-muted">{m.suggestedRule.body}</div>
          </div>
          <button
            type="button"
            disabled={saved}
            onClick={async () =>
              setSaved(await saveAsRule(m.suggestedRule!.title, m.suggestedRule!.body, m.suggestedRule!.profileId))
            }
            className="inline-flex h-8 shrink-0 items-center gap-1.5 rounded-full bg-fg px-3 text-[13px] font-medium text-canvas disabled:opacity-60"
          >
            {saved ? <Check size={14} /> : null}
            {saved ? 'Saved' : 'Save as standing rule'}
          </button>
        </motion.div>
      )}
      {!m.streaming && m.text && (
        <div className="mt-1 flex h-7 items-center gap-1 opacity-0 transition-opacity group-focus-within:opacity-100 group-hover:opacity-100">
          <CopyButton text={m.text} />
          {!last && <RewindButton m={m} onRewind={onRewind} label="Rewind here" title="Remove everything after this reply" />}
          <span className="text-[11.5px] text-muted">{clockTime(m.createdAt)}</span>
        </div>
      )}
    </div>
  );
});

function FreshStartLine({ m, last, onRewind }: { m: ChatMessage; last: boolean; onRewind: RewindFn }) {
  return (
    <div className="group flex items-center gap-3 py-2 text-[12.5px] text-muted" role="separator">
      <span className="h-px flex-1 bg-line" />
      <span className="text-center">{m.text}</span>
      {last && (
        <button type="button" onClick={() => onRewind(m)} className="rounded-md px-1.5 py-0.5 text-[12px] hover:bg-hover hover:text-fg" title="Remove this line">
          Undo
        </button>
      )}
      <span className="h-px flex-1 bg-line" />
    </div>
  );
}

function StreamRow({ item, onRewind, last }: { item: StreamItem; onRewind: RewindFn; last: boolean }) {
  if (item.kind === 'tool') return <ToolPill activity={item.a} showProfile />;
  const m = item.m;
  if (m.role === 'user') return <UserMessage m={m} onRewind={onRewind} />;
  if (m.role === 'system') {
    if (m.text === FRESH_START) return <FreshStartLine m={m} last={last} onRewind={onRewind} />;
    return <div className="py-1 text-center text-[12.5px] text-muted">{m.text}</div>;
  }
  return <AssistantMessage m={m} onRewind={onRewind} last={last} />;
}

function EmptyChat({ onPick, sub }: { onPick: (t: string) => void; sub: boolean }) {
  const status = useDot((s) => s.status);
  const llmReady = status?.llm.configured ?? true;
  return (
    <div className="flex min-h-[60vh] flex-col items-center justify-center px-4 text-center">
      <Orb state={status?.orb ?? 'idle'} paused={status?.paused} size={26} />
      <h2 className="mt-5 text-[26px] font-semibold tracking-[-0.015em]">{sub ? 'New chat' : 'What should I keep an eye on?'}</h2>
      <p className="mt-2 max-w-md text-[15px] text-muted">
        {sub
          ? 'This chat starts with fresh context: Bearo won’t see your other chats here. Your memory notes, standing rules and connections still apply.'
          : 'I check your accounts on a heartbeat, work in the background, and ask before anything that leaves your machine.'}
      </p>
      {!llmReady && (
        <p className="mt-4 rounded-xl bg-warn/10 px-4 py-2 text-[13.5px] text-warn">
          No model provider is configured yet —{' '}
          <button type="button" className="underline underline-offset-2 hover:text-fg" onClick={() => navigate('settings')}>
            add an API key in Settings
          </button>
          .
        </p>
      )}
      <div className="mt-8 grid w-full max-w-[620px] grid-cols-1 gap-2 sm:grid-cols-2">
        {SUGGESTIONS.map((s) => (
          <button
            key={s.text}
            type="button"
            onClick={() => onPick(s.text)}
            className="flex items-start gap-3 rounded-2xl border border-line px-4 py-3 text-left text-[14px] text-fg/85 transition-colors hover:bg-hover"
          >
            <span className="mt-0.5 text-muted">{s.icon}</span>
            {s.text}
          </button>
        ))}
      </div>
    </div>
  );
}

const PAGE = 60;

export function ChatView({ chatId }: { chatId: string }) {
  const ready = useDot((s) => s.ready);
  const messages = useDot((s) => s.messages);
  const activities = useDot((s) => s.activities);
  const hasMore = useDot((s) => s.moreHistory[chatId] ?? false);
  const loaded = useDot((s) => chatId === NEW_CHAT || s.moreHistory[chatId] !== undefined);
  const connection = useDot((s) => s.connection);
  const isMain = useDot((s) => chatId === s.mainChatId);
  const chatPending = useDot((s) => s.chatPending);
  const composer = useRef<ComposerHandle>(null);
  const scroller = useRef<HTMLDivElement>(null);
  const topSentinel = useRef<HTMLDivElement>(null);
  const [atBottom, setAtBottom] = useState(true);
  const [dragging, setDragging] = useState(false);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const dragDepth = useRef(0);
  const [rewind, setRewind] = useState<{ m: ChatMessage; after: number; busy: boolean } | null>(null);
  useChatRouteGuard(chatId);

  const items = useMemo<StreamItem[]>(() => {
    const out: StreamItem[] = [];
    for (const m of Object.values(messages)) {
      if (m.chatId !== chatId) continue;
      if (m.role === 'assistant' && !m.streaming && !m.text.trim() && !m.suggestedRule) continue;
      out.push({ kind: 'message', at: m.createdAt, m });
    }
    for (const a of Object.values(activities)) if (a.inChat && a.chatId === chatId) out.push({ kind: 'tool', at: a.createdAt, a });
    out.sort((x, y) => x.at - y.at);
    return out;
  }, [messages, activities, chatId]);
  const lastMessageId = useMemo(() => {
    for (let i = items.length - 1; i >= 0; i--) {
      const it = items[i]!;
      if (it.kind === 'message' && !it.m.id.startsWith('local-')) return it.m.id;
    }
    return null;
  }, [items]);

  // A sub-chat's latest messages load when it opens (and again after a reconnect); the main chat comes with the app.
  useEffect(() => {
    if (!ready || chatId === NEW_CHAT || connection !== 'open') return;
    if (isMain && useDot.getState().moreHistory[chatId] !== undefined) return;
    let cancelled = false;
    api<{ messages: ChatMessage[]; activities: ToolActivity[] }>(`/api/messages?chatId=${encodeURIComponent(chatId)}&limit=${PAGE}`)
      .then((res) => {
        if (!cancelled) mergeHistory(chatId, res.messages, res.activities, PAGE, false);
      })
      .catch(() => {
        /* a deleted chat is handled by the route guard; anything else retries on the next open */
      });
    return () => {
      cancelled = true;
    };
  }, [chatId, ready, connection, isMain]);

  // Safety: clear a stuck "in flight" state if the daemon never answered.
  useEffect(() => {
    if (chatPending === null) return;
    const t = window.setTimeout(() => {
      const s = useDot.getState();
      if (s.chatPending === chatPending && !s.status?.foregroundBusy) setChatPending(null);
    }, 180_000);
    return () => window.clearTimeout(t);
  }, [chatPending]);

  const doRewind = useCallback(async (m: ChatMessage) => {
    setRewind(null);
    try {
      const res = await post<RewindResult>(`/api/chats/${encodeURIComponent(m.chatId)}/rewind`, { messageId: m.id });
      upsertChat(res.chat);
      if (res.text || res.attachments.length) composer.current?.restore(res.text, res.attachments);
      if (res.stillRunning.length) {
        localNotice(
          'info',
          res.stillRunning.length === 1 ? 'A background task is still running' : `${res.stillRunning.length} background tasks are still running`,
          `${res.stillRunning.map((t) => t.title).join(', ')}. Stop ${res.stillRunning.length === 1 ? 'it' : 'them'} in Activity if you don’t need ${res.stillRunning.length === 1 ? 'it' : 'them'}.`,
        );
      }
    } catch (err) {
      localNotice('warning', 'Couldn’t rewind', err instanceof Error ? err.message : null);
    }
  }, []);

  /** Ask first unless nothing would be lost (editing your latest message while nothing is running). */
  const askRewind = useCallback(
    (m: ChatMessage) => {
      const s = useDot.getState();
      let after = 0;
      for (const x of Object.values(s.messages)) if (x.chatId === m.chatId && x.id !== m.id && !x.id.startsWith('local-') && x.createdAt > m.createdAt) after++;
      const busy = chatBusy(s, m.chatId);
      if (after === 0 && !busy && (m.role === 'user' || m.role === 'system')) void doRewind(m);
      else setRewind({ m, after, busy });
    },
    [doRewind],
  );

  // Stick to bottom when new content arrives (if the user was already there).
  const lastKey = items.length ? `${items.length}:${items[items.length - 1]!.kind === 'message' ? (items[items.length - 1] as { m: ChatMessage }).m.text.length : 0}` : '0';
  useLayoutEffect(() => {
    const el = scroller.current;
    if (el && atBottom) el.scrollTop = el.scrollHeight;
  }, [lastKey]);

  useLayoutEffect(() => {
    // Jump to the bottom on load and when switching chats.
    setAtBottom(true);
    const el = scroller.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [ready, chatId]);

  const onScroll = () => {
    const el = scroller.current;
    if (!el) return;
    setAtBottom(el.scrollHeight - el.scrollTop - el.clientHeight < 80);
  };

  const loadOlder = useCallback(async () => {
    if (loadingOlder || !hasMore) return;
    const s = useDot.getState();
    const oldest = Object.values(s.messages)
      .filter((m) => m.chatId === chatId && !m.id.startsWith('local-'))
      .reduce<number | null>((min, m) => (min === null || m.createdAt < min ? m.createdAt : min), null);
    if (oldest === null) return;
    const el = scroller.current;
    const prevHeight = el?.scrollHeight ?? 0;
    setLoadingOlder(true);
    try {
      const res = await api<{ messages: ChatMessage[]; activities: ToolActivity[] }>(
        `/api/messages?chatId=${encodeURIComponent(chatId)}&before=${oldest}&limit=${PAGE}`,
      );
      mergeHistory(chatId, res.messages, res.activities, PAGE, true);
      requestAnimationFrame(() => {
        if (el) el.scrollTop += el.scrollHeight - prevHeight;
      });
    } catch {
      /* transient; sentinel will retry */
    } finally {
      setLoadingOlder(false);
    }
  }, [hasMore, loadingOlder, chatId]);

  useEffect(() => {
    const el = topSentinel.current;
    const root = scroller.current;
    if (!el || !root) return;
    const io = new IntersectionObserver(
      (entries) => {
        if (entries.some((e) => e.isIntersecting)) void loadOlder();
      },
      { root, rootMargin: '200px 0px 0px 0px' },
    );
    io.observe(el);
    return () => io.disconnect();
  }, [loadOlder]);

  const onDragEnter = (e: DragEvent) => {
    if (!e.dataTransfer.types.includes('Files')) return;
    dragDepth.current += 1;
    setDragging(true);
  };
  const onDragLeave = () => {
    dragDepth.current = Math.max(0, dragDepth.current - 1);
    if (dragDepth.current === 0) setDragging(false);
  };
  const onDrop = (e: DragEvent) => {
    e.preventDefault();
    dragDepth.current = 0;
    setDragging(false);
    const files = Array.from(e.dataTransfer.files);
    if (files.length) composer.current?.addFiles(files);
  };

  const empty = ready && loaded && items.length === 0;

  return (
    <div
      className="relative flex h-full min-h-0 flex-col"
      onDragEnter={onDragEnter}
      onDragLeave={onDragLeave}
      onDragOver={(e) => e.preventDefault()}
      onDrop={onDrop}
    >
      <div ref={scroller} onScroll={onScroll} className="min-h-0 flex-1 overflow-y-auto">
        <div className="mx-auto w-full max-w-[760px] px-4 pt-4 pb-48">
          <div ref={topSentinel} className="h-px" />
          {loadingOlder && (
            <div className="space-y-2 py-4">
              <Skeleton className="h-4 w-2/3" />
              <Skeleton className="h-4 w-1/2" />
            </div>
          )}
          {!ready || !loaded ? (
            <div className="space-y-6 py-10">
              <Skeleton className="ml-auto h-10 w-1/2 rounded-3xl" />
              <div className="space-y-2">
                <Skeleton className="h-4 w-11/12" />
                <Skeleton className="h-4 w-4/5" />
                <Skeleton className="h-4 w-3/5" />
              </div>
            </div>
          ) : empty ? (
            <EmptyChat sub={!isMain} onPick={(t) => composer.current?.send(t)} />
          ) : (
            <div className="flex flex-col">
              {items.map((item, i) => {
                const prev = items[i - 1];
                const gap =
                  !prev ? '' : item.kind === 'tool' && prev.kind === 'tool' ? 'mt-0.5' : item.kind === 'tool' || prev.kind === 'tool' ? 'mt-3' : 'mt-7';
                return (
                  <motion.div
                    key={item.kind === 'message' ? item.m.id : item.a.id}
                    initial={{ opacity: 0, y: 6 }}
                    animate={{ opacity: 1, y: 0 }}
                    transition={quick}
                    className={gap}
                  >
                    <StreamRow item={item} onRewind={askRewind} last={item.kind === 'message' && item.m.id === lastMessageId} />
                  </motion.div>
                );
              })}
            </div>
          )}
        </div>
      </div>

      <AnimatePresence>
        {!atBottom && !empty && (
          <motion.button
            type="button"
            aria-label="Scroll to bottom"
            initial={{ opacity: 0, y: 8 }}
            animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0, y: 8 }}
            transition={spring}
            onClick={() => {
              const el = scroller.current;
              if (el) el.scrollTo({ top: el.scrollHeight, behavior: 'smooth' });
            }}
            className="absolute bottom-40 left-1/2 z-20 inline-flex size-9 -translate-x-1/2 items-center justify-center rounded-full border border-line bg-canvas text-fg shadow-float hover:bg-elevated"
          >
            <ArrowDown size={16} />
          </motion.button>
        )}
      </AnimatePresence>

      <Composer ref={composer} chatId={chatId} onChatCreated={(c) => openChat(c.id)} />

      <Modal
        open={!!rewind}
        onClose={() => setRewind(null)}
        title={rewind?.m.role === 'user' ? 'Edit this message?' : 'Rewind to here?'}
        width={460}
        footer={
          <>
            <Button onClick={() => setRewind(null)}>Cancel</Button>
            <Button variant="primary" onClick={() => rewind && void doRewind(rewind.m)}>
              {rewind?.m.role === 'user' ? 'Rewind and edit' : 'Rewind'}
            </Button>
          </>
        }
      >
        {rewind && (
          <div className="space-y-2 text-[14px] leading-relaxed text-muted">
            <p>
              {rewind.m.role === 'user' ? 'This message' : 'Everything after this reply'}
              {rewind.m.role === 'user' && rewind.after > 0 ? ` and the ${rewind.after === 1 ? 'message' : `${rewind.after} messages`} after it` : ''}
              {rewind.m.role !== 'user' && rewind.after > 0 ? ` (${rewind.after === 1 ? '1 message' : `${rewind.after} messages`})` : ''} will be
              removed from the chat, and Bearo forgets {rewind.after + (rewind.m.role === 'user' ? 1 : 0) === 1 ? 'it' : 'them'}.
              {rewind.m.role === 'user' ? ' Your message goes back in the box so you can change it and send it again.' : ''}
              {rewind.busy ? ' The reply in progress stops.' : ''}
            </p>
            <p>Anything Bearo already did, like sending an email or saving a note, stays done.</p>
          </div>
        )}
      </Modal>

      <AnimatePresence>
        {dragging && (
          <motion.div
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            transition={quick}
            className="pointer-events-none absolute inset-3 z-30 flex items-center justify-center rounded-3xl border border-dashed border-line-strong bg-canvas/85 backdrop-blur-sm"
          >
            <div className="text-center">
              <Paperclip size={22} className="mx-auto text-muted" />
              <div className="mt-2 text-[15px] font-medium">Drop files to attach</div>
              <div className="text-[13px] text-muted">Receipts, syllabi, screenshots, contracts</div>
            </div>
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  );
}
