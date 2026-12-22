import { memo, useMemo, useState, type ReactNode } from 'react';
import ReactMarkdown, { type Options as MarkdownOptions } from 'react-markdown';
import remarkGfm from 'remark-gfm';
import remarkMath from 'remark-math';
import remarkBreaks from 'remark-breaks';
import rehypeRaw from 'rehype-raw';
import rehypeSanitize from 'rehype-sanitize';
import rehypeKatex from 'rehype-katex';
import rehypeHighlight from 'rehype-highlight';
import { Check, Copy } from 'lucide-react';
import { normalizeMathDelimiters, remarkDisplayDollars } from './math.ts';
import { documentSchema } from './sanitize.ts';

function CopyButton({ text, className }: { text: string; className?: string }) {
  const [done, setDone] = useState(false);
  return (
    <button type="button" className={className ?? 'icon-btn h-7 w-7'} title="Copy" aria-label="Copy"
      onClick={async () => { try { await navigator.clipboard.writeText(text); setDone(true); setTimeout(() => setDone(false), 1500); } catch { /* clipboard blocked */ } }}>
      {done ? <Check size={14} className="text-[var(--ok)]" /> : <Copy size={14} />}
    </button>
  );
}
export { CopyButton };

function textOf(node: ReactNode): string {
  if (typeof node === 'string') return node;
  if (Array.isArray(node)) return node.map(textOf).join('');
  if (node && typeof node === 'object' && 'props' in node) return textOf((node as { props: { children?: ReactNode } }).props.children);
  return '';
}

function CodeBlock({ children }: { children?: ReactNode }) {
  const child = Array.isArray(children) ? children[0] : children;
  const className: string = (child && typeof child === 'object' && 'props' in child ? (child as { props: { className?: string } }).props.className : '') ?? '';
  const lang = /language-([\w+-]+)/.exec(className)?.[1] ?? '';
  const code = textOf(children).replace(/\n$/, '');
  return (
    <div className="hl-block">
      <div className="hl-head"><span>{lang || 'text'}</span><CopyButton text={code} className="icon-btn h-6 w-6" /></div>
      <pre>{children}</pre>
    </div>
  );
}

type PluggableList = NonNullable<MarkdownOptions['rehypePlugins']>;
const CHAT_REMARK: PluggableList = [remarkGfm, remarkMath, remarkDisplayDollars];
const CHAT_REHYPE: PluggableList = [rehypeKatex, [rehypeHighlight, { detect: false, ignoreMissing: true }]];
// Documents (Course info) are written by course staff in v1's flavour: raw HTML is
// kept after sanitising, and a single newline is a line break. Sanitising runs
// before KaTeX and highlighting so their generated markup is never stripped.
const DOCUMENT_REMARK: PluggableList = [remarkGfm, remarkMath, remarkDisplayDollars, remarkBreaks];
const DOCUMENT_REHYPE: PluggableList = [rehypeRaw, [rehypeSanitize, documentSchema], ...CHAT_REHYPE];

/**
 * Markdown with GFM tables, KaTeX maths, highlighted code with copy, and links
 * that open in a new tab. `html` switches to the document flavour: sanitised
 * inline HTML and hard line breaks, as v1 rendered Course info.
 */
export const Markdown = memo(function Markdown({ text, className, html = false }: { text: string; className?: string; html?: boolean }) {
  const source = useMemo(() => normalizeMathDelimiters(text), [text]);
  return (
    <div className={`prose-chat ${className ?? ''}`}>
      <ReactMarkdown
        remarkPlugins={html ? DOCUMENT_REMARK : CHAT_REMARK}
        rehypePlugins={html ? DOCUMENT_REHYPE : CHAT_REHYPE}
        components={{
          a: ({ href, children }) => <a href={href} target="_blank" rel="noreferrer noopener">{children}</a>,
          pre: ({ children }) => <CodeBlock>{children}</CodeBlock>,
          table: ({ children }) => <div className="overflow-x-auto"><table>{children}</table></div>,
        }}
      >
        {source}
      </ReactMarkdown>
    </div>
  );
});
