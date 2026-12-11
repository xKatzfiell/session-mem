import { Fragment, type ReactNode } from 'react';
import { CopyButton } from './copy';

// Markdown for transcript text. Ported from the legacy renderer (web/index.html renderMarkdown).
// It builds React elements, never HTML strings: React escapes all text. Links pass only http(s).

/** Find-in-transcript state for one message: `active` is the current occurrence index, or -1. */
export interface FindHighlight {
  query: string;
  active: number;
}

/** Per-render counter. Occurrences are numbered in document order, so `active` picks one mark. */
interface Ctx {
  query: string;
  active: number;
  seen: number;
}

const HEADINGS = ['h1', 'h1', 'h2', 'h3', 'h4'] as const;
const HEADING_SIZE = ['', 'text-16', 'text-14', 'text-13', 'text-13'];
const MARK = 'rounded-xs bg-highlight-bg text-highlight-ink';
const MARK_ACTIVE = 'rounded-xs bg-highlight-bg text-highlight-ink outline outline-1 outline-accent';
const FENCE = /```([^\n`]*)\n([\s\S]*?)```/g;
// Alternatives in order: `code`, [label](href), bare URL, **bold**, __bold__, ~~strike~~, *italic*.
const INLINE = /`([^`\n]+)`|\[([^\]\n]+)\]\(([^)\s]+)\)|(?<![^\s(])(https?:\/\/[^\s<)"']+)|\*\*([^*\n]+)\*\*|__([^_\n]+)__|~~([^~\n]+)~~|(?<![*\w])\*([^*\n]+)\*(?![*\w])/g;

export function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Only http and https links become anchors. Anything else stays plain text. */
export function safeUrl(raw: string): string | null {
  const trimmed = raw.trim();
  if (!/^https?:\/\//i.test(trimmed)) return null;
  try {
    const url = new URL(trimmed);
    return url.protocol === 'http:' || url.protocol === 'https:' ? url.href : null;
  } catch {
    return null;
  }
}

/** Plain text, with the query wrapped in <mark> when find is open. */
function leaf(text: string, ctx: Ctx): ReactNode[] {
  if (!ctx.query) return [text];
  const re = new RegExp(escapeRegExp(ctx.query), 'gi');
  const parts: ReactNode[] = [];
  let last = 0;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    if (m.index > last) parts.push(text.slice(last, m.index));
    const current = ctx.seen === ctx.active;
    parts.push(
      <mark key={`m${ctx.seen}`} data-active={current || undefined} className={current ? MARK_ACTIVE : MARK}>
        {m[0]}
      </mark>,
    );
    ctx.seen++;
    last = m.index + m[0].length;
  }
  if (last < text.length) parts.push(text.slice(last));
  return parts;
}

function inline(text: string, ctx: Ctx): ReactNode[] {
  const out: ReactNode[] = [];
  const push = (node: ReactNode) => out.push(<Fragment key={out.length}>{node}</Fragment>);
  const re = new RegExp(INLINE);
  let last = 0;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    if (m.index > last) push(leaf(text.slice(last, m.index), ctx));
    if (m[1] !== undefined) {
      push(<code className="rounded-xs bg-code-header px-1 font-mono text-[0.9em]">{leaf(m[1], ctx)}</code>);
    } else if (m[2] !== undefined) {
      const href = safeUrl(m[3]);
      push(
        href ? (
          <a href={href} target="_blank" rel="noopener noreferrer" className="text-accent underline underline-offset-2">
            {leaf(m[2], ctx)}
          </a>
        ) : (
          <>{leaf(m[2], ctx)}{leaf(` (${m[3]})`, ctx)}</>
        ),
      );
    } else if (m[4] !== undefined) {
      // A trailing period or bracket belongs to the sentence, not the URL.
      let url = m[4];
      while (/[.,;:!?)]$/.test(url)) url = url.slice(0, -1);
      re.lastIndex = m.index + url.length;
      push(
        <a href={url} target="_blank" rel="noopener noreferrer" className="text-accent underline underline-offset-2">
          {leaf(url, ctx)}
        </a>,
      );
    } else if (m[5] !== undefined) {
      push(<strong className="font-semibold">{inline(m[5], ctx)}</strong>);
    } else if (m[6] !== undefined) {
      push(<strong className="font-semibold">{inline(m[6], ctx)}</strong>);
    } else if (m[7] !== undefined) {
      push(<del>{inline(m[7], ctx)}</del>);
    } else if (m[8] !== undefined) {
      push(<em>{inline(m[8], ctx)}</em>);
    }
    last = re.lastIndex;
  }
  if (last < text.length) push(leaf(text.slice(last), ctx));
  return out;
}

function CodeBlock({ lang, code, children }: { lang: string; code: string; children: ReactNode }) {
  return (
    <div className="my-3 overflow-hidden rounded-md border border-hairline">
      <div className="flex h-7 items-center justify-between bg-code-header px-3 text-11 text-tertiary">
        <span>{lang || 'code'}</span>
        <CopyButton text={code} />
      </div>
      <pre className="overflow-x-auto bg-code-bg p-3 font-mono text-12 leading-5 text-primary">
        <code>{children}</code>
      </pre>
    </div>
  );
}

const LIST_ITEM = /^\s*[-*+]\s+/;
const ORDERED_ITEM = /^\s*\d+\.\s+/;
const HR = /^([-*_])\1{2,}$/;
const QUOTE = /^>\s?/;

/** Lines that start a new block, so a paragraph stops before them. */
function startsBlock(line: string): boolean {
  const trimmed = line.trim();
  return trimmed === '' || /^#{1,4}\s+/.test(line) || HR.test(trimmed) || QUOTE.test(trimmed) || LIST_ITEM.test(line) || ORDERED_ITEM.test(line);
}

/** Block-level pass over text that has no code fences. */
function blockNodes(text: string, ctx: Ctx): ReactNode[] {
  const lines = text.split('\n');
  const out: ReactNode[] = [];
  const add = (node: ReactNode) => out.push(<Fragment key={out.length}>{node}</Fragment>);
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];
    const trimmed = line.trim();
    if (!trimmed) {
      i++;
      continue;
    }

    const heading = line.match(/^(#{1,4})\s+(.+)$/);
    if (heading) {
      const level = heading[1].length;
      const H = HEADINGS[level];
      add(<H className={`mt-3 font-semibold text-primary ${HEADING_SIZE[level]}`}>{inline(heading[2].trim(), ctx)}</H>);
      i++;
      continue;
    }

    if (HR.test(trimmed)) {
      add(<hr className="my-4 border-hairline" />);
      i++;
      continue;
    }

    if (QUOTE.test(trimmed)) {
      const quoted: string[] = [];
      while (i < lines.length && QUOTE.test(lines[i].trim())) {
        quoted.push(lines[i].trim().replace(QUOTE, ''));
        i++;
      }
      add(
        <blockquote className="my-2 border-l-2 border-strong pl-3 text-secondary">
          {quoted.map((q, k) => (
            <Fragment key={k}>
              {k > 0 && <br />}
              {inline(q, ctx)}
            </Fragment>
          ))}
        </blockquote>,
      );
      continue;
    }

    if (line.includes('|') && i + 1 < lines.length && /^\s*\|?[\s:-]+\|[\s|:-]*$/.test(lines[i + 1])) {
      const cells = (row: string) => row.trim().replace(/^\|/, '').replace(/\|$/, '').split('|').map((c) => c.trim());
      const headers = cells(line);
      i += 2;
      const rows: string[][] = [];
      while (i < lines.length && lines[i].includes('|') && lines[i].trim() !== '') {
        rows.push(cells(lines[i]));
        i++;
      }
      add(
        <div className="my-3 overflow-x-auto rounded-md border border-hairline">
          <table className="w-full border-collapse text-left text-13">
            <thead>
              <tr>
                {headers.map((h, c) => (
                  <th key={c} className="border-b border-hairline px-3 py-1.5 font-semibold">{inline(h, ctx)}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {rows.map((row, r) => (
                <tr key={r}>
                  {headers.map((_, c) => (
                    <td key={c} className="border-b border-hairline px-3 py-1.5">{inline(row[c] ?? '', ctx)}</td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>,
      );
      continue;
    }

    if (LIST_ITEM.test(line) || ORDERED_ITEM.test(line)) {
      const ordered = ORDERED_ITEM.test(line);
      const pattern = ordered ? ORDERED_ITEM : LIST_ITEM;
      const items: string[] = [];
      while (i < lines.length && pattern.test(lines[i])) {
        items.push(lines[i].replace(pattern, ''));
        i++;
      }
      const list = items.map((item, k) => <li key={k}>{inline(item, ctx)}</li>);
      add(ordered ? <ol className="my-2 list-decimal space-y-1 pl-5">{list}</ol> : <ul className="my-2 list-disc space-y-1 pl-5">{list}</ul>);
      continue;
    }

    // The first line is always taken, so a line that only looks like a block cannot stall the loop.
    const para: string[] = [];
    do {
      para.push(lines[i]);
      i++;
    } while (i < lines.length && !startsBlock(lines[i]));
    add(
      <p className="my-2">
        {para.map((l, k) => (
          <Fragment key={k}>
            {k > 0 && <br />}
            {inline(l, ctx)}
          </Fragment>
        ))}
      </p>,
    );
  }
  return out;
}

/** Renders one message's markdown. `find` marks the query inside text and the active occurrence. */
export function Markdown({ text, find }: { text: string; find: FindHighlight | null }) {
  // Built fresh per render. Nodes are created eagerly, in document order, so the occurrence numbers line up.
  const ctx: Ctx = { query: find?.query ?? '', active: find?.active ?? -1, seen: 0 };
  const source = text.replace(/\r\n/g, '\n');
  const out: ReactNode[] = [];
  const fence = new RegExp(FENCE);
  let last = 0;
  let m: RegExpExecArray | null;

  while ((m = fence.exec(source)) !== null) {
    out.push(<Fragment key={`t${last}`}>{blockNodes(source.slice(last, m.index), ctx)}</Fragment>);
    const code = m[2].replace(/\n$/, '');
    const lang = m[1].trim().split(/\s+/)[0];
    out.push(
      <CodeBlock key={`c${m.index}`} lang={lang} code={code}>
        {leaf(code, ctx)}
      </CodeBlock>,
    );
    last = fence.lastIndex;
  }
  out.push(<Fragment key="tail">{blockNodes(source.slice(last), ctx)}</Fragment>);
  return <>{out}</>;
}
