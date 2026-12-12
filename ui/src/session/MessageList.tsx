import { memo, useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { Message } from '../api';
import { AgentIcon } from '../components/AgentIcon';
import { Button, EmptyState } from '../components/ui';
import { CopyButton } from './copy';
import { Markdown } from './markdown';

/** Messages rendered at once. Older ones load on request, so 1000+ message sessions stay light. */
const WINDOW = 200;
const NEAR_BOTTOM_PX = 140;
const JUMP_MIN_MESSAGES = 6;
/** Scroll position per session for this tab, so a reload opens the chat where the reader left it. */
const SCROLL_KEY = 'sessionmem.scroll:';

/** The current find match: index into `messages`, and the occurrence inside that message. */
export interface ActiveMatch {
  at: number;
  occ: number;
}

interface MessageListProps {
  /** Composite session id, keys the saved scroll position. */
  id: string;
  tool: string;
  toolName: string;
  /** Already filtered for the system-text toggle. */
  messages: Message[];
  /** Trimmed find query, or '' when find is closed. */
  query: string;
  active: ActiveMatch | null;
}

export function MessageList({ id, tool, toolName, messages, query, active }: MessageListProps) {
  const scrollRef = useRef<HTMLDivElement>(null);
  const pinned = useRef(false);
  const restored = useRef(false);
  const [shown, setShown] = useState(WINDOW);
  const [jumpVisible, setJumpVisible] = useState(false);

  // The window always covers the active match, even when it is older than the window.
  const start = Math.max(0, messages.length - shown);
  const first = active ? Math.min(start, active.at) : start;

  // Live updates: follow the newest message only when the reader is already at the bottom.
  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    if (!restored.current) {
      restored.current = true;
      // shortcut: restores within the newest WINDOW messages only; older ones need "load earlier" again.
      const saved = Number(sessionStorage.getItem(SCROLL_KEY + id));
      if (saved > 0) {
        el.scrollTop = saved;
        return;
      }
    }
    if (pinned.current) el.scrollTop = el.scrollHeight;
  }, [messages]);

  const activeKey = active ? `${active.at}:${active.occ}` : '';
  useEffect(() => {
    if (activeKey) scrollRef.current?.querySelector('[data-active]')?.scrollIntoView({ block: 'center' });
  }, [activeKey]);

  const onScroll = () => {
    const el = scrollRef.current;
    if (!el) return;
    sessionStorage.setItem(SCROLL_KEY + id, String(Math.round(el.scrollTop)));
    const gap = el.scrollHeight - el.scrollTop - el.clientHeight;
    pinned.current = gap < NEAR_BOTTOM_PX;
    setJumpVisible(gap > NEAR_BOTTOM_PX && messages.length > JUMP_MIN_MESSAGES);
  };

  if (messages.length === 0) {
    return (
      <div className="flex flex-1 flex-col">
        <EmptyState title="No readable messages in this session" description={`This ${toolName} session has no readable user or assistant turns yet.`} />
      </div>
    );
  }

  return (
    <div className="relative flex min-h-0 flex-1 flex-col">
      <div ref={scrollRef} onScroll={onScroll} className="flex-1 overflow-y-auto">
        <div className="flex animate-enter flex-col gap-6 px-6 py-6">
          {first > 0 && (
            <div className="flex justify-center">
              <Button variant="ghost" size="sm" onClick={() => setShown(messages.length - first + WINDOW)}>
                Load earlier messages ({first})
              </Button>
            </div>
          )}
          {messages.slice(first).map((message, i) => {
            const at = first + i;
            return (
              <MessageItem
                key={message.id}
                message={message}
                tool={tool}
                toolName={toolName}
                query={query}
                occ={active && active.at === at ? active.occ : -1}
              />
            );
          })}
        </div>
      </div>
      {jumpVisible && (
        <Button
          variant="secondary"
          size="sm"
          className="absolute bottom-4 left-1/2 -translate-x-1/2 bg-surface shadow-popover"
          onClick={() => scrollRef.current?.scrollTo({ top: scrollRef.current.scrollHeight, behavior: 'smooth' })}
        >
          Jump to latest
        </Button>
      )}
    </div>
  );
}

interface MessageItemProps {
  message: Message;
  tool: string;
  toolName: string;
  query: string;
  occ: number;
}

/** Memoized, so a find keystroke re-renders only the messages whose highlight changed. */
const MessageItem = memo(function MessageItem({ message, tool, toolName, query, occ }: MessageItemProps) {
  if (message.isInjected) {
    // System context is not searched, so it gets no highlight.
    return (
      <details className="rounded-md border border-hairline px-3 py-2 text-12 text-tertiary">
        <summary className="cursor-pointer select-none">
          System context <span className="tabular-nums">· {message.text.length} chars</span>
        </summary>
        <pre className="mt-2 max-h-96 overflow-auto whitespace-pre-wrap break-words font-mono text-12 text-secondary">{message.text}</pre>
      </details>
    );
  }

  const find = query ? { query, active: occ } : null;

  if (message.role === 'user') {
    return (
      <article className="group flex flex-col items-end gap-1">
        <div className="min-w-0 max-w-[80%] break-words rounded-lg bg-subtle px-4 py-2.5 text-13 leading-6 text-primary">
          <Markdown text={message.text} find={find} />
        </div>
        <div className="flex items-center gap-2 text-tertiary opacity-0 transition-opacity focus-within:opacity-100 group-hover:opacity-100">
          <span className="text-11">You</span>
          <CopyButton text={message.text} />
        </div>
      </article>
    );
  }

  return (
    <article className="group flex gap-3">
      <div className="mt-0.5 flex size-6 shrink-0 items-center justify-center rounded-pill bg-raised">
        <AgentIcon tool={tool} size={14} />
      </div>
      <div className="min-w-0 flex-1">
        <div className="text-12 text-tertiary">{toolName}</div>
        <div className="mt-1 min-w-0 break-words text-13 leading-6 text-primary">
          <Markdown text={message.text} find={find} />
        </div>
        <div className="mt-1 flex items-center gap-2 text-tertiary opacity-0 transition-opacity focus-within:opacity-100 group-hover:opacity-100">
          <CopyButton text={message.text} />
        </div>
      </div>
    </article>
  );
});
