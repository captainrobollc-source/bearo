import { useEffect, useRef, useState, type KeyboardEvent, type PointerEvent } from 'react';
import { AnimatePresence, motion } from 'framer-motion';
import { Globe, Hand, Monitor, MonitorOff, MousePointer2, X } from 'lucide-react';
import type { BrowserInputEvent, BrowserSession } from '@dot/shared';
import clsx from 'clsx';
import { post } from '../lib/api';
import { frameBus } from '../lib/frameBus';
import { dotSocket } from '../lib/ws';
import { localNotice, store } from '../store';
import { ProfilePill } from './pills';
import { Skeleton, quick, spring } from './ui';

function modifiers(e: { altKey: boolean; ctrlKey: boolean; metaKey: boolean; shiftKey: boolean }) {
  return (e.altKey ? 1 : 0) | (e.ctrlKey ? 2 : 0) | (e.metaKey ? 4 : 0) | (e.shiftKey ? 8 : 0);
}

const BUTTONS = ['left', 'middle', 'right'] as const;

export function BrowserFrame({ session, onClose }: { session: BrowserSession; onClose?: () => void }) {
  const imgRef = useRef<HTMLImageElement>(null);
  const viewRef = useRef<HTMLDivElement>(null);
  const size = useRef({ width: 1280, height: 800 });
  const [aspect, setAspect] = useState<number | null>(null);
  const [lastFrameAt, setLastFrameAt] = useState(0);
  const [live, setLive] = useState(false);
  const [busy, setBusy] = useState<'takeover' | 'window' | null>(null);
  const [editingUrl, setEditingUrl] = useState(false);
  const [urlDraft, setUrlDraft] = useState(session.url);
  const human = session.controller === 'human';
  const pendingMove = useRef<BrowserInputEvent | null>(null);
  const raf = useRef<number | null>(null);

  // Subscribe to the screencast while mounted.
  useEffect(() => {
    dotSocket.subscribe(session.id);
    const off = frameBus.on(session.id, (f) => {
      if (imgRef.current) imgRef.current.src = `data:image/jpeg;base64,${f.data}`;
      if (f.width !== size.current.width || f.height !== size.current.height || aspect === null) {
        size.current = { width: f.width, height: f.height };
        setAspect(f.width / f.height);
      }
      setLastFrameAt(f.ts || Date.now());
    });
    return () => {
      off();
      dotSocket.unsubscribe(session.id);
    };
  }, [session.id]);

  useEffect(() => {
    setLive(Date.now() - lastFrameAt < 4000);
    const t = window.setTimeout(() => setLive(false), 4000);
    return () => window.clearTimeout(t);
  }, [lastFrameAt]);

  useEffect(() => {
    if (!editingUrl) setUrlDraft(session.url);
  }, [session.url, editingUrl]);

  useEffect(() => {
    if (human) viewRef.current?.focus({ preventScroll: true });
  }, [human]);

  const send = (event: BrowserInputEvent) => {
    if (!human) return;
    dotSocket.send({ type: 'browser.input', sessionId: session.id, event });
  };

  const toPage = (clientX: number, clientY: number) => {
    const rect = imgRef.current?.getBoundingClientRect();
    if (!rect || rect.width === 0) return { x: 0, y: 0 };
    return {
      x: Math.round(((clientX - rect.left) / rect.width) * size.current.width),
      y: Math.round(((clientY - rect.top) / rect.height) * size.current.height),
    };
  };

  // Wheel needs a non-passive listener to preventDefault.
  useEffect(() => {
    const el = viewRef.current;
    if (!el || !human) return;
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      const { x, y } = toPage(e.clientX, e.clientY);
      dotSocket.send({
        type: 'browser.input',
        sessionId: session.id,
        event: { kind: 'mouse', type: 'mouseWheel', x, y, deltaX: e.deltaX, deltaY: e.deltaY, modifiers: modifiers(e) },
      });
    };
    el.addEventListener('wheel', onWheel, { passive: false });
    return () => el.removeEventListener('wheel', onWheel);
  }, [human, session.id]);

  // Paste → insert text.
  useEffect(() => {
    if (!human) return;
    const onPaste = (e: ClipboardEvent) => {
      if (!viewRef.current?.contains(document.activeElement)) return;
      const text = e.clipboardData?.getData('text/plain');
      if (text) {
        e.preventDefault();
        dotSocket.send({ type: 'browser.input', sessionId: session.id, event: { kind: 'text', text } });
      }
    };
    document.addEventListener('paste', onPaste);
    return () => document.removeEventListener('paste', onPaste);
  }, [human, session.id]);

  // Pointer events carry no click count (detail is 0), so double- and triple-clicks are counted here.
  const clicks = useRef({ at: 0, x: 0, y: 0, n: 0 });
  const onPointerDown = (e: PointerEvent<HTMLDivElement>) => {
    if (!human) return;
    e.preventDefault();
    viewRef.current?.focus({ preventScroll: true });
    (e.target as Element).setPointerCapture?.(e.pointerId);
    const { x, y } = toPage(e.clientX, e.clientY);
    const c = clicks.current;
    const t = Date.now();
    c.n = t - c.at < 500 && Math.abs(e.clientX - c.x) < 6 && Math.abs(e.clientY - c.y) < 6 ? Math.min(c.n + 1, 3) : 1;
    Object.assign(c, { at: t, x: e.clientX, y: e.clientY });
    send({
      kind: 'mouse',
      type: 'mousePressed',
      x,
      y,
      button: BUTTONS[e.button] ?? 'left',
      clickCount: clicks.current.n || 1,
      modifiers: modifiers(e),
    });
  };
  const onPointerUp = (e: PointerEvent<HTMLDivElement>) => {
    if (!human) return;
    const { x, y } = toPage(e.clientX, e.clientY);
    send({
      kind: 'mouse',
      type: 'mouseReleased',
      x,
      y,
      button: BUTTONS[e.button] ?? 'left',
      clickCount: clicks.current.n || 1,
      modifiers: modifiers(e),
    });
  };
  const onPointerMove = (e: PointerEvent<HTMLDivElement>) => {
    if (!human) return;
    const { x, y } = toPage(e.clientX, e.clientY);
    pendingMove.current = {
      kind: 'mouse',
      type: 'mouseMoved',
      x,
      y,
      button: e.buttons & 1 ? 'left' : 'none',
      modifiers: modifiers(e),
    };
    if (raf.current === null) {
      raf.current = requestAnimationFrame(() => {
        raf.current = null;
        if (pendingMove.current) send(pendingMove.current);
        pendingMove.current = null;
      });
    }
  };
  // AltGr (Ctrl+Alt on Windows) types characters like @ or € on many keyboards: that's text, not a shortcut.
  const printable = (e: KeyboardEvent<HTMLDivElement>) => e.key.length === 1 && (e.getModifierState('AltGraph') || (!e.ctrlKey && !e.metaKey && !e.altKey));
  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (!human) return;
    const mod = e.ctrlKey || e.metaKey;
    if (mod && (e.key === 'v' || e.key === 'V')) return; // handled by the paste listener
    e.preventDefault();
    if (printable(e)) {
      send({ kind: 'text', text: e.key });
      return;
    }
    send({ kind: 'key', type: 'keyDown', key: e.key, code: e.code, modifiers: modifiers(e) });
  };
  const onKeyUp = (e: KeyboardEvent<HTMLDivElement>) => {
    if (!human) return;
    if (printable(e)) return;
    e.preventDefault();
    send({ kind: 'key', type: 'keyUp', key: e.key, code: e.code, modifiers: modifiers(e) });
  };

  const toggleTakeover = async () => {
    setBusy('takeover');
    try {
      const res = await post<{ session: BrowserSession }>(`/api/browser/${session.id}/takeover`, { active: !human });
      store.upsertSession(res.session);
    } catch (err) {
      localNotice('warning', human ? 'Could not return control' : 'Could not take over', err instanceof Error ? err.message : null);
    } finally {
      setBusy(null);
    }
  };

  const toggleWindow = async () => {
    setBusy('window');
    try {
      const res = await post<{ session: BrowserSession }>(`/api/browser/${session.id}/window`, {
        visible: !session.windowVisible,
      });
      store.upsertSession(res.session);
    } catch (err) {
      localNotice('warning', 'Could not change the window', err instanceof Error ? err.message : null);
    } finally {
      setBusy(null);
    }
  };

  const submitUrl = async () => {
    setEditingUrl(false);
    let url = urlDraft.trim();
    if (!url || url === session.url) return;
    if (!/^[a-z]+:\/\//i.test(url)) url = `https://${url}`;
    try {
      const res = await post<{ session: BrowserSession }>(`/api/browser/${session.id}/navigate`, { url });
      store.upsertSession(res.session);
    } catch (err) {
      localNotice('warning', 'Navigation failed', err instanceof Error ? err.message : null);
    }
  };

  const dotTone = human ? 'bg-info' : live ? 'bg-ok' : 'bg-muted/50';

  return (
    <motion.div
      layout
      transition={spring}
      className={clsx(
        'overflow-hidden rounded-2xl border bg-sidebar transition-shadow duration-200',
        human ? 'takeover-ring border-transparent' : 'border-line',
      )}
    >
      <div className="flex h-11 items-center gap-2.5 border-b border-line px-3">
        <span className={clsx('size-2 shrink-0 rounded-full', dotTone, (live || human) && 'live-dot')} title={human ? 'You have control' : live ? 'Live' : 'No recent frames'} />
        {editingUrl ? (
          <input
            autoFocus
            value={urlDraft}
            onChange={(e) => setUrlDraft(e.target.value)}
            onBlur={() => void submitUrl()}
            onKeyDown={(e) => {
              if (e.key === 'Enter') void submitUrl();
              if (e.key === 'Escape') {
                setUrlDraft(session.url);
                setEditingUrl(false);
              }
            }}
            aria-label="URL"
            className="h-7 min-w-0 flex-1 rounded-lg bg-hover px-2 font-mono text-[12px] outline-none"
          />
        ) : (
          <button
            type="button"
            onClick={() => setEditingUrl(true)}
            title={session.url}
            className="flex h-7 min-w-0 flex-1 items-center gap-1.5 rounded-lg px-2 text-left hover:bg-hover"
          >
            <Globe size={13} className="shrink-0 text-muted" />
            <span className="truncate font-mono text-[12px] text-fg/80">{session.url || 'about:blank'}</span>
          </button>
        )}
        <ProfilePill id={session.profileId} size="xs" />
        <button
          type="button"
          onClick={() => void toggleWindow()}
          disabled={busy !== null}
          title={session.windowVisible ? 'Move the real Chrome window off-screen' : 'Bring the real Chrome window on-screen'}
          className="inline-flex h-7 items-center gap-1.5 rounded-full px-2.5 text-[12.5px] text-muted transition-colors hover:bg-hover hover:text-fg disabled:opacity-50"
        >
          {session.windowVisible ? <MonitorOff size={14} /> : <Monitor size={14} />}
          <span className="hidden sm:inline">{session.windowVisible ? 'Hide window' : 'Show window'}</span>
        </button>
        <button
          type="button"
          onClick={() => void toggleTakeover()}
          disabled={busy !== null}
          className={clsx(
            'inline-flex h-7 items-center gap-1.5 rounded-full px-3 text-[12.5px] font-medium transition-colors disabled:opacity-60',
            human ? 'bg-info text-white hover:bg-info/90' : 'border border-line text-fg hover:bg-hover',
          )}
        >
          {human ? <MousePointer2 size={13} /> : <Hand size={13} />}
          {human ? 'Return Control' : 'Take Over'}
        </button>
        {onClose && (
          <button
            type="button"
            aria-label="Close browser session"
            onClick={onClose}
            className="rounded-full p-1 text-muted hover:bg-hover hover:text-fg"
          >
            <X size={14} />
          </button>
        )}
      </div>

      <AnimatePresence initial={false}>
        {human && (
          <motion.div
            initial={{ height: 0, opacity: 0 }}
            animate={{ height: 'auto', opacity: 1 }}
            exit={{ height: 0, opacity: 0 }}
            transition={quick}
            className="overflow-hidden"
          >
            <div className="flex items-center gap-2 bg-info/10 px-3.5 py-2 text-[13px] text-info">
              <Hand size={14} />
              You have control — click Return Control when finished
            </div>
          </motion.div>
        )}
      </AnimatePresence>

      <div
        ref={viewRef}
        tabIndex={human ? 0 : -1}
        aria-label={human ? 'Remote browser — your keyboard and mouse are forwarded' : 'Live browser view'}
        onPointerDown={onPointerDown}
        onPointerUp={onPointerUp}
        onPointerMove={onPointerMove}
        onKeyDown={onKeyDown}
        onKeyUp={onKeyUp}
        onContextMenu={(e) => human && e.preventDefault()}
        className={clsx('relative w-full bg-canvas outline-none select-none', human ? 'cursor-default' : 'cursor-not-allowed')}
        style={{ aspectRatio: aspect ? `${aspect}` : '16 / 10' }}
      >
        <img
          ref={imgRef}
          alt=""
          draggable={false}
          className={clsx('absolute inset-0 h-full w-full object-contain', !aspect && 'opacity-0')}
        />
        {!aspect && (
          <div className="absolute inset-0 flex flex-col gap-3 p-6">
            <Skeleton className="h-6 w-1/3" />
            <Skeleton className="h-4 w-2/3" />
            <Skeleton className="h-4 w-1/2" />
            <div className="mt-auto text-center text-[13px] text-muted">Connecting to browser…</div>
          </div>
        )}
      </div>
    </motion.div>
  );
}
