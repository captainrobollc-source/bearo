import { isValidElement, memo, useState, type ReactNode } from 'react';
import ReactMarkdown, { type Components } from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { Check, Copy } from 'lucide-react';
import clsx from 'clsx';
import { copyText } from '../lib/hooks';

function textOf(node: ReactNode): string {
  if (node === null || node === undefined || typeof node === 'boolean') return '';
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(textOf).join('');
  if (isValidElement<{ children?: ReactNode }>(node)) return textOf(node.props.children);
  return '';
}

export function CopyButton({ text, className, label = 'Copy' }: { text: string; className?: string; label?: string }) {
  const [done, setDone] = useState(false);
  return (
    <button
      type="button"
      aria-label={label}
      onClick={async () => {
        if (await copyText(text)) {
          setDone(true);
          window.setTimeout(() => setDone(false), 1400);
        }
      }}
      className={clsx(
        'inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-[12px] text-muted transition-colors hover:bg-hover hover:text-fg',
        className,
      )}
    >
      {done ? <Check size={13} /> : <Copy size={13} />}
      {done ? 'Copied' : label}
    </button>
  );
}

function CodeBlock({ children }: { children?: ReactNode }) {
  const child = Array.isArray(children) ? children[0] : children;
  let lang = '';
  if (isValidElement<{ className?: string }>(child)) {
    const m = /language-([\w-]+)/.exec(child.props.className ?? '');
    if (m) lang = m[1] ?? '';
  }
  const code = textOf(children).replace(/\n$/, '');
  return (
    <div className="not-prose my-3 overflow-hidden rounded-xl border border-line bg-sidebar">
      <div className="flex items-center justify-between border-b border-line px-3 py-1">
        <span className="font-mono text-[11.5px] text-muted">{lang || 'text'}</span>
        <CopyButton text={code} />
      </div>
      <pre className="overflow-x-auto px-4 py-3 font-mono text-[13px] leading-[1.6]">
        <code>{code}</code>
      </pre>
    </div>
  );
}

const components: Components = {
  pre: ({ children }) => <CodeBlock>{children}</CodeBlock>,
  a: ({ href, children }) => (
    <a href={href} target="_blank" rel="noreferrer noopener">
      {children}
    </a>
  ),
  // Never load a remote image on its own: a reply shaped by an email or web page could carry data out in the URL.
  // Show a link the user can choose to open instead.
  img: ({ src, alt }) =>
    typeof src === 'string' && src ? (
      <a href={src} target="_blank" rel="noreferrer noopener">
        {`🖼 ${alt || 'image'}`}
      </a>
    ) : null,
};

export const Markdown = memo(function Markdown({
  text,
  streaming,
  className,
}: {
  text: string;
  streaming?: boolean;
  className?: string;
}) {
  return (
    <div className={clsx('prose-dot', streaming && 'md-streaming', className)}>
      <ReactMarkdown remarkPlugins={[remarkGfm]} components={components}>
        {text}
      </ReactMarkdown>
    </div>
  );
});

export function JsonView({ value, maxHeight = 280 }: { value: unknown; maxHeight?: number }) {
  if (value === undefined || value === null) return <div className="font-mono text-[12px] text-muted">—</div>;
  const text = typeof value === 'string' ? value : JSON.stringify(value, null, 2);
  return (
    <div className="group relative">
      <pre
        className="overflow-auto rounded-lg bg-sidebar px-3 py-2 font-mono text-[12px] leading-[1.55] whitespace-pre-wrap text-fg/85"
        style={{ maxHeight }}
      >
        {text}
      </pre>
      <CopyButton text={text} className="absolute top-1 right-1 bg-sidebar opacity-0 group-hover:opacity-100 focus:opacity-100" />
    </div>
  );
}
