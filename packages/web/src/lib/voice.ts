import { api } from './api';

// Minimal Web Speech API typings (not in lib.dom).
interface SpeechRecognitionAlternativeLike {
  transcript: string;
}
interface SpeechRecognitionResultLike {
  isFinal: boolean;
  0: SpeechRecognitionAlternativeLike;
}
interface SpeechRecognitionEventLike {
  resultIndex: number;
  results: ArrayLike<SpeechRecognitionResultLike>;
}
interface SpeechRecognitionLike {
  continuous: boolean;
  interimResults: boolean;
  lang: string;
  onresult: ((e: SpeechRecognitionEventLike) => void) | null;
  onerror: ((e: { error: string }) => void) | null;
  onend: (() => void) | null;
  start(): void;
  stop(): void;
  abort(): void;
}
type SpeechRecognitionCtor = new () => SpeechRecognitionLike;

function speechCtor(): SpeechRecognitionCtor | null {
  const w = window as unknown as {
    SpeechRecognition?: SpeechRecognitionCtor;
    webkitSpeechRecognition?: SpeechRecognitionCtor;
  };
  return w.SpeechRecognition ?? w.webkitSpeechRecognition ?? null;
}

export const webSpeechAvailable = () => speechCtor() !== null;

export interface VoiceSession {
  /** Stop listening and resolve with the final transcript. */
  stop(): Promise<string>;
  cancel(): void;
}

/** Web Speech API dictation with live interim results. */
export function startWebSpeech(onInterim: (text: string) => void): VoiceSession {
  const Ctor = speechCtor();
  if (!Ctor) throw new Error('Speech recognition is not available in this browser');
  const rec = new Ctor();
  rec.continuous = true;
  rec.interimResults = true;
  rec.lang = navigator.language || 'en-US';
  let finalText = '';
  let interim = '';
  let resolveEnd: (() => void) | null = null;
  const ended = new Promise<void>((r) => (resolveEnd = r));
  rec.onresult = (e) => {
    interim = '';
    for (let i = e.resultIndex; i < e.results.length; i++) {
      const r = e.results[i];
      if (!r) continue;
      if (r.isFinal) finalText += r[0].transcript;
      else interim += r[0].transcript;
    }
    onInterim((finalText + interim).trim());
  };
  rec.onerror = () => resolveEnd?.();
  rec.onend = () => resolveEnd?.();
  rec.start();
  return {
    async stop() {
      rec.stop();
      await Promise.race([ended, new Promise((r) => setTimeout(r, 1500))]);
      return (finalText + interim).trim();
    },
    cancel() {
      rec.abort();
    },
  };
}

/** MediaRecorder capture, transcribed by the daemon (Whisper or compatible). */
export async function startRecorder(): Promise<VoiceSession> {
  const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
  const mime = MediaRecorder.isTypeSupported('audio/webm;codecs=opus') ? 'audio/webm;codecs=opus' : 'audio/webm';
  const rec = new MediaRecorder(stream, { mimeType: mime });
  const chunks: Blob[] = [];
  rec.ondataavailable = (e) => {
    if (e.data.size > 0) chunks.push(e.data);
  };
  rec.start(250);
  const release = () => stream.getTracks().forEach((t) => t.stop());
  return {
    async stop() {
      const done = new Promise<void>((r) => (rec.onstop = () => r()));
      rec.stop();
      await done;
      release();
      const blob = new Blob(chunks, { type: 'audio/webm' });
      if (blob.size < 1200) return '';
      const res = await api<{ text: string }>('/api/transcribe', {
        method: 'POST',
        raw: blob,
        contentType: 'audio/webm',
      });
      return res.text.trim();
    },
    cancel() {
      try {
        rec.stop();
      } catch {
        /* ignore */
      }
      release();
    },
  };
}
