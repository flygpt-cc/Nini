import clsx from 'clsx';
import {
  Fragment,
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';

import { timeAgo } from '../lib/format';
import { imageUnsupportedCopy } from '../lib/errorCopy';
import { t } from '../lib/i18n';
import { panelTabs, type PanelKind } from '../lib/panelTabs';
import type { FilePart, Message, PolicyNotice } from '../lib/types';
import { attachmentImageSrc, isRenderableImage } from '../lib/upload';
import { useLang } from '../lib/useLang';
import { useStore } from '../store/useStore';
import { Composer } from './Composer';
import { ImageLightbox } from './ImageLightbox';
import { Markdown } from './Markdown';
import { PolicySummary } from './PolicySummary';
import { QueueBar } from './QueueBar';
import { ToolCard } from './ToolCard';

const EMPTY_IDS: string[] = [];

/** Under this distance from the tail the view follows new messages. */
const BOTTOM_EPS = 32;
/** The floating "back to bottom" button appears past this distance. */
const JUMP_VISIBLE_AT = 240;
/** Scrolling this close to the top pulls the previous page. */
const LOAD_OLDER_AT = 120;

/** The row at the top of the scroll port (what the user is reading). */
function visibleAnchor(element: HTMLElement): { id: string; offset: number } | null {
  const top = element.getBoundingClientRect().top;
  for (const row of element.querySelectorAll<HTMLElement>('[data-message-id]')) {
    const rect = row.getBoundingClientRect();
    if (rect.bottom > top + 2) {
      const id = row.dataset.messageId;
      return id ? { id, offset: rect.top - top } : null;
    }
  }
  return null;
}

const ROLE_KEY: Record<Message['role'], string> = {
  user: 'chat.role.user',
  assistant: 'chat.role.assistant',
  system: 'chat.role.system',
};

const PART_FILE_FALLBACK = '';

/**
 * A `file` part whose `state.mime` is a known raster type renders as a
 * thumbnail; anything else keeps the plain text chip so `@path` attachments
 * and future file kinds never regress.
 */
const ImageAttachment = memo(function ImageAttachment({ part }: { part: FilePart }) {
  // `memo` compares props only; the copy must re-render on a language flip.
  useLang();
  const baseUrl = useStore((state) => state.uploadBaseUrl);
  const token = useStore((state) => state.uploadToken);
  const [open, setOpen] = useState(false);
  const label = part.state?.name || part.path || part.text || PART_FILE_FALLBACK;
  const src = isRenderableImage(part.state)
    ? attachmentImageSrc(part.state, { baseUrl, token })
    : null;
  if (!src) {
    return (
      <div className="file-part">
        {t('chat.attachment', { path: part.path ?? part.text ?? '' })}
      </div>
    );
  }
  return (
    <>
      <button
        type="button"
        className="msg-image-btn"
        data-message-image="1"
        aria-label={t('chat.image.open', { name: label })}
        onClick={() => setOpen(true)}
      >
        <img className="msg-image" src={src} alt={label} loading="lazy" />
      </button>
      {open && <ImageLightbox src={src} alt={label} onClose={() => setOpen(false)} />}
    </>
  );
});

/**
 * Both rows subscribe to their own slice but their *parent* re-renders on every
 * `lastSeq` tick, so `memo` keeps a hot stream from re-parsing every message's
 * markdown on each delta.
 */
const PartView = memo(function PartView({ id }: { id: string }) {
  // See ImageAttachment: memoised rows still need the language subscription.
  useLang();
  const part = useStore((state) => state.partById[id]);
  if (!part) return null;
  switch (part.type) {
    case 'tool':
      return <ToolCard part={part} />;
    case 'reasoning':
      return (
        <details className="reasoning">
          <summary>{t('chat.reasoning')}</summary>
          <Markdown text={part.text} />
        </details>
      );
    case 'file':
      return <ImageAttachment part={part} />;
    default:
      return part.text ? <Markdown text={part.text} /> : null;
  }
});

const MessageRow = memo(function MessageRow({ id }: { id: string }) {
  // Role labels + relative time are copy: resubscribe so a switch updates them.
  useLang();
  const message = useStore((state) => state.messageById[id]);
  const partIds = useStore((state) => state.parts[id] ?? EMPTY_IDS);
  if (!message) return null;
  const streaming = message.status === 'streaming';
  return (
    <article className={clsx('msg', `msg-${message.role}`)} data-message-id={message.id}>
      <header className="msg-head">
        <span className={clsx('msg-role', `is-${message.role}`)}>{t(ROLE_KEY[message.role])}</span>
        <time className="muted small" dateTime={message.created_at}>
          {timeAgo(message.created_at)}
        </time>
        {message.usage?.output_tokens !== undefined && (
          <span className="muted small">
            {message.usage.input_tokens ?? 0} → {message.usage.output_tokens}
            {message.usage.reasoning_tokens ? ` (r ${message.usage.reasoning_tokens})` : ''} tokens
          </span>
        )}
      </header>
      <div className="msg-body">
        {partIds.map((partId) => (
          <PartView key={partId} id={partId} />
        ))}
        {streaming && <span className="stream-cursor" aria-label={t('chat.generating')} />}
        {partIds.length === 0 && streaming && (
          <span className="muted small">{t('chat.thinking')}</span>
        )}
      </div>
    </article>
  );
});

export function ChatView({
  panel,
  onPanel,
}: {
  /** Which side panel is open (`AppLayout` owns the state). */
  panel: PanelKind | null;
  /** Same handler as `/files` / `/terminal` and the panel tabs themselves. */
  onPanel: (next: PanelKind) => void;
}) {
  const session = useStore((state) =>
    state.activeSessionId ? state.sessions[state.activeSessionId] : undefined,
  );
  const messageIds = useStore((state) =>
    state.activeSessionId ? (state.messages[state.activeSessionId] ?? EMPTY_IDS) : EMPTY_IDS,
  );
  const history = useStore((state) =>
    state.activeSessionId ? state.history[state.activeSessionId] : undefined,
  );
  const lastSeq = useStore((state) => state.lastSeq);
  const status = useStore((state) => state.status);
  const loadOlder = useStore((state) => state.loadOlder);
  const policyNotices = useStore((state) => state.policyNotices);
  const messageById = useStore((state) => state.messageById);
  const busyNotice = useStore((state) => state.busyNotice);
  const retryBlockedSend = useStore((state) => state.retryBlockedSend);
  const dismissBusy = useStore((state) => state.dismissBusy);
  const imageNotice = useStore((state) => state.imageNotice);
  const dismissImageNotice = useStore((state) => state.dismissImageNotice);

  // 「文件 / 终端」只属于一个真实会话；空态页（下面提前 return）没有它们。
  const tabs = panelTabs(Boolean(session));

  /**
   * The notice keeps the raw fields, so the banner reads in whatever language
   * is active *now* (the user may switch zh/en after the refusal).
   */
  const imageCopy = useMemo(
    () => (imageNotice ? imageUnsupportedCopy(imageNotice) : null),
    [imageNotice],
  );

  /**
   * A turn's policy summary belongs after the turn's *last assistant* message,
   * never between the user prompt and the reply. Turn keys are the user message
   * ids, so prepended history cannot relocate a summary.
   */
  const turnEnds = useMemo(() => {
    const endForTurn = new Map<string, string>();
    let turn = '';
    let lastId = '';
    let lastAssistantId: string | null = null;
    const commit = () => {
      if (turn) endForTurn.set(turn, lastAssistantId ?? lastId);
    };
    for (const id of messageIds) {
      const message = messageById[id];
      if (!message) continue;
      if (message.role === 'user') {
        commit();
        turn = message.id;
        lastAssistantId = null;
        lastId = id;
        continue;
      }
      if (!turn) continue;
      lastId = id;
      if (message.role === 'assistant') lastAssistantId = id;
    }
    commit();
    return endForTurn;
  }, [messageIds, messageById]);

  /** `(turn, tool)` buckets, already folded by the reducer. */
  const noticesByTurn = useMemo(() => {
    const map = new Map<string, PolicyNotice[]>();
    for (const notice of policyNotices) {
      if (notice.session !== session?.id) continue;
      const list = map.get(notice.turn);
      if (list) list.push(notice);
      else map.set(notice.turn, [notice]);
    }
    return map;
  }, [policyNotices, session?.id]);

  /** Message id → the turn it closes (so the row can be drawn right after it). */
  const noticeAt = useMemo(() => {
    const map = new Map<string, string>();
    for (const [turn, messageId] of turnEnds) {
      if (noticesByTurn.has(turn)) map.set(messageId, turn);
    }
    return map;
  }, [turnEnds, noticesByTurn]);

  const placedTurns = new Set(turnEnds.keys());
  const unplaced = [...noticesByTurn.entries()]
    .filter(([turn]) => !placedTurns.has(turn))
    .map(([, notices]) => notices);

  const scrollerRef = useRef<HTMLDivElement>(null);
  /** True while the view sits at the tail (new messages follow). */
  const stickRef = useRef(true);
  /** The user has landed on the tail at least once; guards auto-paging. */
  const settledRef = useRef(false);
  /** A page request is in flight (`history.loading` lags one render). */
  const pagingRef = useRef(false);
  /**
   * The first visible row when a page was requested. After the prepend the
   * layout effect puts that same row back at the same on-screen offset, so the
   * viewport never jumps (scrolling by `scrollHeight` delta alone drifts by one
   * row when anything else — the loading hint, the jump button — resizes).
   */
  const anchorRef = useRef<{ id: string; offset: number } | null>(null);
  const prevCountRef = useRef(0);
  const sessionRef = useRef<string | undefined>(undefined);

  const [showJump, setShowJump] = useState(false);
  const [unread, setUnread] = useState(false);

  /**
   * Pin to the tail after two frames: images/fonts/markdown can grow the
   * content *after* the first layout, and scrolling once would leave the view
   * a few hundred pixels above the latest message.
   */
  const scrollToTail = useCallback(() => {
    requestAnimationFrame(() =>
      requestAnimationFrame(() => {
        const element = scrollerRef.current;
        if (!element) return;
        element.scrollTop = element.scrollHeight;
        stickRef.current = true;
        settledRef.current = true;
        setShowJump(false);
        setUnread(false);
        // Cold-start instrumentation: ms since navigation started until the
        // latest message is actually on screen (read by e2e-scroll.mjs).
        if (!element.dataset.renderedAt) {
          element.dataset.renderedAt = String(performance.now());
        }
      }),
    );
  }, []);

  const backToTail = useCallback(() => {
    const element = scrollerRef.current;
    if (!element) return;
    stickRef.current = true;
    settledRef.current = true;
    setShowJump(false);
    setUnread(false);
    element.scrollTo({ top: element.scrollHeight, behavior: 'smooth' });
  }, []);

  // New session: reset the follow state and sit on the latest message.
  useEffect(() => {
    const id = session?.id;
    if (sessionRef.current === id) return;
    sessionRef.current = id;
    stickRef.current = true;
    settledRef.current = false;
    pagingRef.current = false;
    anchorRef.current = null;
    prevCountRef.current = 0;
    setShowJump(false);
    setUnread(false);
    const element = scrollerRef.current;
    if (element) delete element.dataset.renderedAt;
    if (id) scrollToTail();
  }, [session?.id, scrollToTail]);

  // A page prepended on top must not move what the user is reading: put the
  // anchor row back where it was before the prepend.
  useLayoutEffect(() => {
    const element = scrollerRef.current;
    const anchor = anchorRef.current;
    if (!element || !anchor) return;
    anchorRef.current = null;
    const row = element.querySelector<HTMLElement>(`[data-message-id="${anchor.id}"]`);
    if (!row) return;
    const offset = row.getBoundingClientRect().top - element.getBoundingClientRect().top;
    element.scrollTop += offset - anchor.offset;
  }, [messageIds.length]);

  // Any growth *after* the first page: follow if at the tail, otherwise badge it.
  useEffect(() => {
    const count = messageIds.length;
    const grew = count > prevCountRef.current;
    prevCountRef.current = count;
    if (!grew) return;
    if (anchorRef.current) return; // prepended page; the layout effect handles it
    if (stickRef.current) {
      scrollToTail();
    } else {
      setUnread(true);
    }
  }, [messageIds.length, scrollToTail]);

  // Streaming deltas grow rows without changing the count: keep a following
  // view pinned to the tail. A user who scrolled up is left exactly where they are.
  useEffect(() => {
    if (!stickRef.current) return;
    const element = scrollerRef.current;
    if (element) element.scrollTop = element.scrollHeight;
  }, [lastSeq]);

  const requestOlder = useCallback(async () => {
    const id = useStore.getState().activeSessionId;
    const element = scrollerRef.current;
    if (!id || !element || pagingRef.current || !settledRef.current) return;
    const entry = useStore.getState().history[id];
    if (!entry?.hasMore) return;
    pagingRef.current = true;
    anchorRef.current = visibleAnchor(element);
    try {
      const added = await loadOlder(id);
      if (added === 0) anchorRef.current = null;
    } finally {
      pagingRef.current = false;
    }
  }, [loadOlder]);

  const onScroll = () => {
    const element = scrollerRef.current;
    if (!element) return;
    const distance = element.scrollHeight - element.scrollTop - element.clientHeight;
    const atTail = distance < BOTTOM_EPS;
    stickRef.current = atTail;
    if (atTail) {
      settledRef.current = true;
      setUnread(false);
    }
    setShowJump(distance > JUMP_VISIBLE_AT);
    // Auto-page near the top (the floating button only covers "go down").
    if (element.scrollTop < LOAD_OLDER_AT) void requestOlder();
  };

  if (!session) {
    return (
      <section className="chat">
        <div className="empty">
          <h2>{t('empty.chat.title')}</h2>
          <p className="muted">{t('empty.chat.body')}</p>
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
            <span className={clsx('dot', `dot-${session.status}`)} />{' '}
            {t(`status.session.${session.status}`)}
            {session.model ? ` · ${session.model}` : ''}
            {session.cwd ? ` · ${session.cwd}` : ''}
          </div>
        </div>
        {status === 'reconnecting' && (
          <span className="chat-warning">{t('status.reconnectBanner')}</span>
        )}
        {/* Session-scoped side panels: these used to sit in the global top bar,
            which the user reported as crowded and out of place. */}
        <div className="chat-panel-tabs" role="group" aria-label={t('app.filesTerminal')}>
          {tabs.map((tab) => (
            <button
              key={tab.kind}
              type="button"
              className={clsx('chat-panel-tab', panel === tab.kind && 'is-active')}
              data-panel-tab={tab.kind}
              aria-pressed={panel === tab.kind}
              title={t(tab.labelKey)}
              onClick={() => onPanel(tab.kind)}
            >
              {t(tab.labelKey)}
            </button>
          ))}
        </div>
      </header>
      <div
        className="chat-scroll"
        ref={scrollerRef}
        onScroll={onScroll}
        data-loaded={messageIds.length}
        data-has-more={history?.hasMore ? '1' : '0'}
      >
        {messageIds.length === 0 ? (
          <div className="empty">
            <p className="muted">{t('empty.messages')}</p>
          </div>
        ) : (
          messageIds.map((id) => {
            const turn = noticeAt.get(id);
            return (
              <Fragment key={id}>
                <MessageRow id={id} />
                {turn && <PolicySummary notices={noticesByTurn.get(turn) ?? []} />}
              </Fragment>
            );
          })
        )}
        {unplaced.map((notices) => (
          <PolicySummary key={notices[0]?.turn ?? 'unplaced'} notices={notices} />
        ))}
        {history?.loading && messageIds.length > 0 && (
          <div className="muted small chat-paging" aria-live="polite">
            {t('empty.history.loading')}
          </div>
        )}
        {showJump && messageIds.length > 0 && (
          <button
            type="button"
            className="scroll-jump"
            aria-label={unread ? t('chat.jump.aria.new') : t('chat.jump.aria')}
            onClick={backToTail}
          >
            <span className="scroll-jump-icon" aria-hidden="true">
              ↓
            </span>
            {unread && <span className="scroll-jump-dot" data-unread="1" aria-hidden="true" />}
          </button>
        )}
      </div>
      {imageNotice && imageNotice.sessionId === session.id && imageCopy && (
        <div className="image-turn" role="alert">
          <div className="image-turn-text">
            <strong>{imageCopy.title}</strong>
            {imageCopy.scope && <span className="image-turn-scope">{imageCopy.scope}</span>}
            <span className="muted small">{imageCopy.body}</span>
          </div>
          <div className="busy-turn-actions">
            <button type="button" className="btn" onClick={dismissImageNotice}>
              {t('action.close')}
            </button>
          </div>
        </div>
      )}
      {busyNotice && busyNotice.sessionId === session.id && (
        <div className="busy-turn" role="alert">
          <div className="busy-turn-text">
            <strong>{t('error.sessionBusy.title')}</strong>
            <span className="muted small">
              {' '}
              {t('error.sessionBusy.body', { seconds: busyNotice.seconds })}
            </span>
          </div>
          <div className="busy-turn-actions">
            <button type="button" className="btn danger" onClick={() => void retryBlockedSend()}>
              {t('action.abortTurn')}
            </button>
            <button type="button" className="btn" onClick={dismissBusy}>
              {t('action.close')}
            </button>
          </div>
        </div>
      )}
      <QueueBar />
      <Composer />
    </section>
  );
}
