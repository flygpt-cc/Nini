import clsx from 'clsx';
import { memo, useEffect, useRef } from 'react';

import { timeAgo } from '../lib/format';
import type { Message } from '../lib/types';
import { useStore } from '../store/useStore';
import { Composer } from './Composer';
import { Markdown } from './Markdown';
import { ToolCard } from './ToolCard';

const EMPTY_IDS: string[] = [];

const ROLE_LABEL: Record<Message['role'], string> = {
  user: '你',
  assistant: 'Nini',
  system: '系统',
};

/**
 * Both rows subscribe to their own slice but their *parent* re-renders on every
 * `lastSeq` tick, so `memo` keeps a hot stream from re-parsing every message's
 * markdown on each delta.
 */
const PartView = memo(function PartView({ id }: { id: string }) {
  const part = useStore((state) => state.partById[id]);
  if (!part) return null;
  switch (part.type) {
    case 'tool':
      return <ToolCard part={part} />;
    case 'reasoning':
      return (
        <details className="reasoning">
          <summary>思考过程</summary>
          <Markdown text={part.text} />
        </details>
      );
    case 'file':
      return <div className="file-part">附件 {part.path ?? part.text ?? ''}</div>;
    default:
      return part.text ? <Markdown text={part.text} /> : null;
  }
});

const MessageRow = memo(function MessageRow({ id }: { id: string }) {
  const message = useStore((state) => state.messageById[id]);
  const partIds = useStore((state) => state.parts[id] ?? EMPTY_IDS);
  if (!message) return null;
  const streaming = message.status === 'streaming';
  return (
    <article className={clsx('msg', `msg-${message.role}`)}>
      <header className="msg-head">
        <span className={clsx('msg-role', `is-${message.role}`)}>{ROLE_LABEL[message.role]}</span>
        <time className="muted small" dateTime={message.created_at}>
          {timeAgo(message.created_at)}
        </time>
        {message.usage?.output_tokens !== undefined && (
          <span className="muted small">
            {message.usage.input_tokens ?? 0} → {message.usage.output_tokens} tokens
          </span>
        )}
      </header>
      <div className="msg-body">
        {partIds.map((partId) => (
          <PartView key={partId} id={partId} />
        ))}
        {streaming && <span className="stream-cursor" aria-label="正在生成" />}
        {partIds.length === 0 && streaming && <span className="muted small">思考中…</span>}
      </div>
    </article>
  );
});

export function ChatView() {
  const session = useStore((state) =>
    state.activeSessionId ? state.sessions[state.activeSessionId] : undefined,
  );
  const messageIds = useStore((state) =>
    state.activeSessionId ? (state.messages[state.activeSessionId] ?? EMPTY_IDS) : EMPTY_IDS,
  );
  const lastSeq = useStore((state) => state.lastSeq);
  const status = useStore((state) => state.status);
  const scrollerRef = useRef<HTMLDivElement>(null);
  const stickRef = useRef(true);

  useEffect(() => {
    const element = scrollerRef.current;
    if (element && stickRef.current) element.scrollTop = element.scrollHeight;
  }, [lastSeq, session?.id, messageIds.length]);

  const onScroll = () => {
    const element = scrollerRef.current;
    if (!element) return;
    stickRef.current = element.scrollHeight - element.scrollTop - element.clientHeight < 80;
  };

  if (!session) {
    return (
      <section className="chat">
        <div className="empty">
          <h2>还没有选中的会话</h2>
          <p className="muted">在左侧新建一个会话开始对话。</p>
        </div>
        <Composer />
      </section>
    );
  }

  return (
    <section className="chat">
      <header className="chat-head">
        <div className="chat-title">
          <h2>{session.title}</h2>
          <div className="chat-sub muted small">
            <span className={clsx('dot', `dot-${session.status}`)} /> {session.status}
            {session.model ? ` · ${session.model}` : ''}
            {session.cwd ? ` · ${session.cwd}` : ''}
          </div>
        </div>
        {status === 'reconnecting' && <span className="chat-warning">连接中断，正在重连…</span>}
      </header>
      <div className="chat-scroll" ref={scrollerRef} onScroll={onScroll}>
        {messageIds.length === 0 ? (
          <div className="empty">
            <p className="muted">还没有消息，发一条试试。</p>
          </div>
        ) : (
          messageIds.map((id) => <MessageRow key={id} id={id} />)
        )}
      </div>
      <Composer />
    </section>
  );
}
