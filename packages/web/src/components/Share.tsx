/**
 * Sharing a plugin, skill or connector with someone else's Clara: "Share" saves it as a .clara file (no keys in it),
 * and "Import shared file" shows what a file holds before anything is added.
 */
import { useRef, useState } from 'react';
import { CircleAlert, FileText, Import, LoaderCircle, Share2, Wrench } from 'lucide-react';
import type { SharePreview } from '@dot/shared';
import { post } from '../lib/api';
import { localNotice } from '../store';
import { Button, Chip, Modal } from './ui';

const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** Save text as a file in the browser's downloads. */
export function downloadText(fileName: string, text: string) {
  const url = URL.createObjectURL(new Blob([text], { type: 'application/json' }));
  const a = document.createElement('a');
  a.href = url;
  a.download = fileName;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

/** Save the item as `<name>.clara` in the browser's downloads. */
export async function shareItem(kind: SharePreview['kind'], name: string, plugin?: string) {
  try {
    const r = await post<{ fileName: string; text: string }>('/api/share/export', { kind, name, plugin });
    downloadText(r.fileName, r.text);
    localNotice(
      'success',
      `Saved ${r.fileName}`,
      `It’s in your Downloads. Send it to your partner any way you like; they open it with “Import shared file”. ${
        kind === 'connector' ? 'Your keys aren’t in it: they add their own.' : 'No keys or saved data are in it.'
      }`,
    );
  } catch (e) {
    localNotice('warning', 'Couldn’t share it', errText(e));
  }
}

export function ShareButton({ kind, name, plugin, small }: { kind: SharePreview['kind']; name: string; plugin?: string; small?: boolean }) {
  const [busy, setBusy] = useState(false);
  const go = async () => {
    setBusy(true);
    await shareItem(kind, name, plugin);
    setBusy(false);
  };
  if (small)
    return (
      <button type="button" aria-label={`Share ${name}`} title="Share as a file" disabled={busy} onClick={() => void go()} className="rounded-md p-1 text-muted hover:bg-hover hover:text-fg">
        <Share2 size={13} />
      </button>
    );
  return (
    <Button size="sm" variant="ghost" disabled={busy} icon={<Share2 size={13} />} onClick={() => void go()} title="Save it as a file to send to someone">
      Share
    </Button>
  );
}

const KIND = { plugin: 'plugin', skill: 'skill', connector: 'connector' } as const;
const kb = (n: number) => (n < 1024 ? `${n} B` : `${Math.round(n / 1024)} KB`);

function PreviewModal({ text, preview, onClose }: { text: string; preview: SharePreview | null; onClose: () => void }) {
  const [busy, setBusy] = useState(false);
  const p = preview;
  const add = async () => {
    setBusy(true);
    try {
      const r = await post<{ message: string; catalog: string | null }>('/api/share/import', { text });
      localNotice('success', p?.kind === 'connector' && r.catalog ? 'One more step' : 'Added', r.message);
      onClose();
    } catch (e) {
      localNotice('warning', 'Couldn’t add it', errText(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Modal
      open={!!p}
      onClose={onClose}
      title={p ? `Add the ${KIND[p.kind]} “${p.title}”?` : ''}
      width={600}
      footer={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button variant="primary" disabled={busy} icon={busy ? <LoaderCircle size={14} className="animate-spin" /> : undefined} onClick={() => void add()}>
            {p?.connector?.catalog ? 'OK' : p?.replaces ? 'Replace mine' : 'Add it'}
          </Button>
        </>
      }
    >
      {p && (
        <div className="space-y-4 text-[14px]">
          <p className="text-muted">
            {(p.description || 'No description').replace(/([^.!?])$/, '$1.')}
            {p.from ? ` Shared by ${p.from}` : ''}
            {p.createdAt ? `${p.from ? ',' : ' Made'} ${new Date(p.createdAt).toLocaleDateString()}.` : p.from ? '.' : ''}
          </p>

          {p.warnings.length > 0 && (
            <div className="space-y-1.5 rounded-xl bg-warn/10 px-3 py-2.5 text-[13px] text-warn">
              {p.warnings.map((w) => (
                <div key={w} className="flex items-start gap-1.5">
                  <CircleAlert size={14} className="mt-0.5 shrink-0" /> <span>{w}</span>
                </div>
              ))}
            </div>
          )}

          {p.tools.length > 0 && (
            <div>
              <div className="mb-1.5 flex items-center gap-1.5 text-[13px] font-medium">
                <Wrench size={13} /> Tools
              </div>
              <ul className="space-y-1.5">
                {p.tools.map((t) => (
                  <li key={t.name} className="flex items-start gap-2">
                    <Chip tone={t.asks ? 'info' : 'ok'}>{t.asks ? 'Asks first' : 'Runs on its own'}</Chip>
                    <span className="min-w-0 text-[13.5px] text-fg/85">{t.description}</span>
                  </li>
                ))}
              </ul>
            </div>
          )}

          {p.text && (
            <div>
              <div className="mb-1.5 text-[13px] font-medium">What it tells Clara to do</div>
              <pre className="max-h-64 overflow-auto rounded-xl border border-line bg-hover/40 px-3 py-2 font-sans text-[13px] leading-relaxed whitespace-pre-wrap">{p.text}</pre>
            </div>
          )}

          {p.connector && !p.connector.catalog && (
            <div className="rounded-xl border border-line px-3 py-2.5 text-[13px]">
              <div className="mb-1 font-medium">{p.connector.transport === 'http' ? 'Connects to' : 'Runs'}</div>
              <div className="font-mono text-[12.5px] break-all text-fg/85">{p.connector.url ?? p.connector.command}</div>
              {p.connector.keys.length > 0 && <div className="mt-2 text-muted">You’ll fill in your own: {p.connector.keys.join(', ')}</div>}
            </div>
          )}

          {p.files.length > 0 && (
            <details className="text-[13px]">
              <summary className="cursor-pointer text-muted select-none">
                {p.files.length} file{p.files.length === 1 ? '' : 's'} ({kb(p.files.reduce((n, f) => n + f.size, 0))})
              </summary>
              <ul className="mt-1.5 max-h-40 space-y-0.5 overflow-auto pl-1 font-mono text-[12px] text-muted">
                {p.files.map((f) => (
                  <li key={f.path} className="flex items-center gap-1.5">
                    <FileText size={12} className="shrink-0" /> {f.path} <span className="text-muted/70">· {kb(f.size)}</span>
                  </li>
                ))}
              </ul>
            </details>
          )}
        </div>
      )}
    </Modal>
  );
}

/** "Import shared file": pick a .clara file, see what's in it, then add it. */
export function ImportShareButton({ variant = 'ghost', size }: { variant?: 'ghost' | 'secondary'; size?: 'sm' }) {
  const input = useRef<HTMLInputElement>(null);
  const [state, setState] = useState<{ text: string; preview: SharePreview } | null>(null);
  const [busy, setBusy] = useState(false);
  const pick = async (file: File | undefined) => {
    if (!file) return;
    setBusy(true);
    try {
      if (file.size > 16 * 1024 * 1024) throw new Error('That file is too big to be a Clara share file.');
      const text = await file.text();
      const r = await post<{ preview: SharePreview }>('/api/share/preview', { text });
      setState({ text, preview: r.preview });
    } catch (e) {
      localNotice('warning', 'Can’t open that file', errText(e));
    } finally {
      setBusy(false);
      if (input.current) input.current.value = '';
    }
  };
  return (
    <>
      <input ref={input} type="file" accept=".clara,application/json" className="hidden" onChange={(e) => void pick(e.target.files?.[0])} />
      <Button
        size={size}
        variant={variant === 'secondary' ? undefined : 'ghost'}
        disabled={busy}
        icon={busy ? <LoaderCircle size={size ? 13 : 15} className="animate-spin" /> : <Import size={size ? 13 : 15} />}
        onClick={() => input.current?.click()}
        title="Add a plugin, skill or connector someone shared with you"
      >
        Import shared file
      </Button>
      <PreviewModal text={state?.text ?? ''} preview={state?.preview ?? null} onClose={() => setState(null)} />
    </>
  );
}
