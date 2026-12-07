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
import {
  checkpointMarkers,
  continueLabel,
  continuationSend,
  markerText,
  markerTitle,
  pauseText,
  type CheckpointMarker,
} from '../lib/checkpoint';
import { errorCopyText, messageCopyAction } from '../lib/copySource';
import { imageUnsupportedCopy } from '../lib/errorCopy';
import { t } from '../lib/i18n';
import { panelTabs, type PanelKind } from '../lib/panelTabs';
import { sessionHeaderLocation } from '../lib/projects';
import { growthAction, reasoningShowsTokens, shouldStick } from '../lib/stableView';
import {
  compactTokens,
  formatToolDuration,
  group,
  parseSummaryKey,
  readShowSystem,
  summarizeRun,
  summaryKey,
  writeShowSystem,
  type BackgroundBlock,
  type RunBlock,
  type ShellJobLike,
  type SubagentBlock,
  type TranscriptMessage,
} from '../lib/transcript';
import type { FilePart, Message, Part, PolicyNotice, BreakLine } from '../lib/types';
import { subagentSummaryOf } from '../lib/sessions';
import { attachmentImageSrc, isRenderableImage } from '../lib/upload';
import { useLang } from '../lib/useLang';
import { useStore } from '../store/useStore';
import { AgentBadge, AgentLaunch } from './AgentPicker';
import { Composer } from './Composer';
import { CopyButton } from './CopyButton';
import { ImageLightbox } from './ImageLightbox';
import { Markdown } from './Markdown';
import { PolicySummary } from './PolicySummary';
import { QueueBar } from './QueueBar';
import { SessionRenameDialog } from './SessionRenameDialog';
import { BreakMark, EvictedMark, SteerChipLine } from './SteerChip';
import { ToolCard } from './ToolCard';

const EMPTY_IDS: string[] = [];
/** A stable empty list when the open session has no background jobs. */
const EMPTY_JOBS: ShellJobLike[] = [];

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
 * A reasoning part, folded by default.
 *
 * 2026-12-07 用户反馈：回合内每一步的推理内容不断闪现，展开后没有高度上限，
 * summary 里的 token 数又在流式中不停跳字，整块上下闪。这里的规格：
 *
 *   - 折叠态正文固定最多 6 行（`.reasoning-body` 的 `max-height: 9.3em`），
 *     超出裁剪 + 底部渐隐，并给「展开全部 / 收起」（`data-expanded` 解除上限）；
 *   - `status === 'streaming'` 时 summary 只显示标签；完成后才追加 `· N tokens`；
 *   - 高度由 CSS 上限兜底，流式增字只改滚动内容，不改变块的视觉高度。
 */
const ReasoningBlock = memo(function ReasoningBlock({
  text,
  tokens,
  streaming,
}: {
  text: string;
  tokens: number;
  streaming: boolean;
}) {
  useLang();
  const [open, setOpen] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const [clipped, setClipped] = useState(false);
  const bodyRef = useRef<HTMLDivElement>(null);

  // Overflow is a layout fact: measure only while the block is open and folded.
  // A streaming delta re-runs this, but the CSS cap keeps the height constant.
  useLayoutEffect(() => {
    const element = bodyRef.current;
    if (!element || !open || expanded) {
      setClipped(false);
      return;
    }
    setClipped(element.scrollHeight - element.clientHeight > 1);
  }, [open, expanded, text, streaming]);

  const compact = reasoningShowsTokens(streaming, tokens) ? compactTokens(tokens) : '';
  return (
    <details
      className="reasoning"
      data-reasoning="1"
      data-state={streaming ? 'streaming' : 'done'}
      onToggle={(event) => setOpen(event.currentTarget.open)}
    >
      <summary>
        {compact ? t('chat.reasoning.tokens', { tokens: compact }) : t('chat.reasoning')}
      </summary>
      <div
        className="reasoning-body"
        ref={bodyRef}
        data-expanded={expanded ? '1' : '0'}
        data-clipped={clipped ? '1' : '0'}
      >
        <Markdown text={text} />
      </div>
      {open && (clipped || expanded) && (
        <button
          type="button"
          className="reasoning-more"
          aria-expanded={expanded}
          onClick={() => setExpanded((value) => !value)}
        >
          {expanded ? t('chat.reasoning.collapse') : t('chat.reasoning.expand')}
        </button>
      )}
    </details>
  );
});

/**
 * Both rows subscribe to their own slice but their *parent* re-renders on every
 * `lastSeq` tick, so `memo` keeps a hot stream from re-parsing every message's
 * markdown on each delta.
 *
 * Empty parts render nothing: the store creates a text part before its first
 * delta, and a `reasoning` part can arrive blank — neither is worth a line.
 */
const PartView = memo(function PartView({ id }: { id: string }) {
  // See ImageAttachment: memoised rows still need the language subscription.
  useLang();
  const part = useStore((state) => state.partById[id]);
  /** Reasoning token count lives on the message (part carries only text). */
  const tokens = useStore((state) => {
    if (!part || part.type !== 'reasoning') return 0;
    return state.messageById[part.message_id]?.usage?.reasoning_tokens ?? 0;
  });
  /** Status gates the token label: a live count jitters every delta. */
  const streaming = useStore((state) => {
    if (!part) return false;
    return state.messageById[part.message_id]?.status === 'streaming';
  });
  if (!part) return null;
  switch (part.type) {
    case 'tool':
      return <ToolCard part={part} />;
    case 'reasoning': {
      if (!part.text || !part.text.trim()) return null;
      return <ReasoningBlock text={part.text} tokens={tokens} streaming={streaming} />;
    }
    case 'file':
      return <ImageAttachment part={part} />;
    default:
      return part.text && part.text.trim() ? <Markdown text={part.text} /> : null;
  }
});

/**
 * One part inside a folded run. The run hides every message header, so a tool
 * card is handed the message's timestamp — the expanded row still answers
 * "when did this call happen?" (the run header only carries the span).
 */
const RunPart = memo(function RunPart({ id }: { id: string }) {
  const part = useStore((state) => state.partById[id]);
  const time = useStore((state) =>
    part ? state.messageById[part.message_id]?.created_at : undefined,
  );
  if (part?.type === 'tool') return <ToolCard part={part} time={time} />;
  return <PartView id={id} />;
});

/**
 * A fold over a stretch of tool-only assistant messages.
 *
 * 用户反馈（2026-12-04）：87% 的 assistant 消息只有工具调用，旧视图给每条都画
 * 消息头 + 工具卡。现在它们收成一行 `⚙ 12 次工具调用 · 2 失败 · 41s`，展开后
 * 才按原顺序露出每张卡（卡片自己的折叠行为不变）。
 *
 * The tally is a *string* selector so the header only re-renders when a count
 * actually changes — a token delta elsewhere in the session does not touch it.
 */
const ToolRunRow = memo(function ToolRunRow({ block }: { block: RunBlock }) {
  useLang();
  const [open, setOpen] = useState(false);
  const { partIds } = block;
  const tally = useStore((state) =>
    summaryKey(summarizeRun(partIds.map((partId) => state.partById[partId]))),
  );
  const { calls, failed, denied, active, approved } = parseSummaryKey(tally);
  const duration = formatToolDuration(block.durationMs);

  const body = (
    <div className="tool-run-body">
      {partIds.map((partId) => (
        <RunPart key={partId} id={partId} />
      ))}
    </div>
  );

  // A run of reasoning-only messages has no tools to count: show its parts
  // (each reasoning block is still collapsed) without a misleading `⚙ 0`.
  if (calls === 0) {
    return (
      <div className="tool-run is-quiet" data-message-id={block.ids[0]}>
        {body}
      </div>
    );
  }

  return (
    <div className="tool-run" data-message-id={block.ids[0]} data-tool-run={calls}>
      <button
        type="button"
        className="tool-run-head"
        aria-expanded={open}
        onClick={() => setOpen((value) => !value)}
      >
        <span className="tool-run-caret" aria-hidden="true">
          {open ? '▾' : '▸'}
        </span>
        <span className="tool-run-icon" aria-hidden="true">
          ⚙
        </span>
        <span className="tool-run-label">{t('chat.tools.summary', { n: calls })}</span>
        {failed > 0 && (
          <span className="tool-run-failed">{t('chat.tools.failed', { n: failed })}</span>
        )}
        {denied > 0 && (
          <span className="tool-run-denied">{t('chat.tools.denied', { n: denied })}</span>
        )}
        {active > 0 && (
          <span className="tool-run-active" data-state="running">
            <span className="run-dot" aria-hidden="true">
              ●
            </span>
            {t('chat.tools.active', { n: active })}
          </span>
        )}
        {approved > 0 && (
          <span className="tool-run-approved">{t('chat.tools.approved', { n: approved })}</span>
        )}
        {duration && <span className="tool-run-duration">{duration}</span>}
      </button>
      {open && body}
    </div>
  );
});

/**
 * One internal `system` event (injected prompt context, date bump, …).
 *
 * Off by default (`显示系统事件`), and when on it is a single muted line —
 * no avatar, no role label, no card.
 */
const SystemRow = memo(function SystemRow({ id }: { id: string }) {
  useLang();
  const message = useStore((state) => state.messageById[id]);
  const partIds = useStore((state) => state.parts[id] ?? EMPTY_IDS);
  if (!message) return null;
  return (
    <div className="sys-line" data-message-id={id} data-system-message="1">
      <time className="sys-time" dateTime={message.created_at}>
        {timeAgo(message.created_at)}
      </time>
      <span className="sys-text">
        {partIds.map((partId) => (
          <SystemPart key={partId} id={partId} />
        ))}
      </span>
    </div>
  );
});

const SystemPart = memo(function SystemPart({ id }: { id: string }) {
  const part = useStore((state) => state.partById[id]);
  const text = (part?.type === 'text' || part?.type === 'reasoning' ? part.text : '') ?? '';
  if (!text.trim()) return null;
  return (
    <span className="sys-chunk" title={text}>
      {text.replace(/\s+/g, ' ').trim()}
    </span>
  );
});

/**
 * A turn that died before producing any prose.
 *
 * 用户反馈（2026-12-07）：一整轮 20 次工具调用跑了 6 分钟，模型最后返回
 * `http_error`，页面上只剩一行 `⚙ 20 次工具调用 · 5m59s` —— 没有任何「失败」的
 * 痕迹，用户以为它在偷懒。失败的一轮在库里是一条**没有 part** 的消息，错误只写在
 * `data.error` 里（`provider_id` / `model` 同在），所以这一行必须自己把话说完：
 * 哪家 provider、哪个模型、没有产出回答。
 *
 * 只读 `message.data`，不发请求；`useLang` 让语言切换能重绘。
 */
const TurnErrorRow = memo(function TurnErrorRow({ id }: { id: string }) {
  useLang();
  const message = useStore((state) => state.messageById[id]);
  /** The error block's own content: machine code + provider/model (no chips). */
  const copyText = useStore((state) => errorCopyText(state.messageById[id]?.data));
  if (!message) return null;
  const data = message.data ?? {};
  const code = data.error || 'error';
  const model = data.model || data.provider_id || '';
  return (
    <div className="turn-error" data-message-id={id} data-turn-error={code} role="status">
      <span className="turn-error-icon" aria-hidden="true">
        ⚠
      </span>
      <span className="turn-error-body">
        <span className="turn-error-title">{t('chat.turn.error.title')}</span>
        <span className="turn-error-detail">
          {model
            ? t('chat.turn.error.detail', { code, model })
            : t('chat.turn.error.detailPlain', { code })}
        </span>
      </span>
      {copyText && <CopyButton text={copyText} className="turn-error-copy" />}
      <time className="turn-error-time" dateTime={message.created_at}>
        {timeAgo(message.created_at)}
      </time>
    </div>
  );
});

const MessageRow = memo(function MessageRow({ id }: { id: string }) {
  // Role labels + relative time are copy: resubscribe so a switch updates them.
  useLang();
  const message = useStore((state) => state.messageById[id]);
  const partIds = useStore((state) => state.parts[id] ?? EMPTY_IDS);
  /**
   * The block's copy payload: the raw `text` parts (markdown source, verbatim).
   * A string selector, so a token delta elsewhere does not re-render the header;
   * `null` for a tool-only / reasoning-only message, and then no button renders.
   */
  const copyText = useStore((state) => {
    const ids = state.parts[id] ?? EMPTY_IDS;
    return messageCopyAction(ids.map((partId) => state.partById[partId]));
  });
  if (!message) return null;
  const streaming = message.status === 'streaming';
  // No usage means no label: an engine notice (checkpoint / empty / tool-only)
  // carries zeroes, and "0 → 0 tokens" is noise, not information.
  const usageTotal = (message.usage?.input_tokens ?? 0) + (message.usage?.output_tokens ?? 0);
  return (
    <article className={clsx('msg', `msg-${message.role}`)} data-message-id={message.id}>
      <header className="msg-head">
        <span className={clsx('msg-role', `is-${message.role}`)}>{t(ROLE_KEY[message.role])}</span>
        <time className="muted small" dateTime={message.created_at}>
          {timeAgo(message.created_at)}
        </time>
        {usageTotal > 0 && (
          <span className="muted small">
            {message.usage?.input_tokens ?? 0} → {message.usage?.output_tokens}
            {message.usage?.reasoning_tokens ? ` (r ${message.usage.reasoning_tokens})` : ''} tokens
          </span>
        )}
        {copyText && <CopyButton text={copyText} className="msg-copy" />}
      </header>
      <div className="msg-body">
        {message.role === 'user' && message.data?.steer_of && (
          <SteerChipLine messageId={message.id} />
        )}
        {partIds.map((partId) => (
          <PartView key={partId} id={partId} />
        ))}
        {message.data?.notice && (
          <div className="msg-notice" data-notice={message.data.notice}>
            {t(`chat.notice.${message.data.notice}`)}
          </div>
        )}
        {streaming && <span className="stream-cursor" aria-label={t('chat.generating')} />}
        {partIds.length === 0 && streaming && (
          <span className="muted small">{t('chat.thinking')}</span>
        )}
      </div>
    </article>
  );
});

/**
 * §34 checkpoint trace: one quiet line **after** the message the engine paused on.
 *
 * Deliberately not a message: no header, no role, no card, no part — just a
 * dim 11.5px `↳ 已自动继续 ×2` indented under the row it belongs to. It must not
 * disturb message headers (R1/R2) or the tool-run fold, so it renders as a
 * sibling *between* blocks, never inside one.
 */
const CheckpointMark = memo(function CheckpointMark({ marker }: { marker: CheckpointMarker }) {
  // Copy: resubscribe so a language flip re-renders the line.
  useLang();
  return (
    <div
      className="checkpoint-mark"
      data-checkpoint-mark={marker.count}
      data-checkpoint-attempt={marker.n}
      title={markerTitle(marker.latest)}
    >
      <span className="checkpoint-arrow" aria-hidden="true">
        ↳
      </span>
      <span className="checkpoint-text">{markerText(marker.n)}</span>
    </div>
  );
});

/**
 * §5.2 tail block: subagent aggregate, fixed at the end of the transcript
 * (before `background`). One folded row; expanding lists the child samples.
 * Icon `⇉` is the §4 `subagent_running` glyph (distinct from `checkpoint`'s `↳`).
 */
const SubagentRow = memo(function SubagentRow({ block }: { block: SubagentBlock }) {
  useLang();
  const done = Math.max(0, block.total - block.running);
  return (
    <details className="tail-block tail-subagent" data-subagent-row={block.total}>
      <summary className="tail-row">
        <span className="tail-icon" aria-hidden="true">
          ⇉
        </span>
        <span
          className="tail-label"
          data-state="subagent_running"
          data-running={block.running > 0 ? '1' : '0'}
        >
          {block.running > 0 && (
            <span className="run-dot" aria-hidden="true">
              ●
            </span>
          )}
          {t('chat.subagent.row', { total: block.total, running: block.running, done })}
        </span>
        <span className="tail-expand" aria-hidden="true">
          {t('chat.subagent.expand')} ▸
        </span>
      </summary>
      <ul className="tail-list">
        {block.children.map((child, index) => {
          const c = (child ?? {}) as Record<string, unknown>;
          const label =
            typeof c.label === 'string'
              ? c.label
              : typeof c.agent === 'string'
                ? c.agent
                : 'subagent';
          const status = typeof c.status === 'string' ? c.status : 'unknown';
          const tools = typeof c.tool_calls === 'number' ? c.tool_calls : 0;
          const id = typeof c.id === 'string' && c.id ? c.id : `child-${index}`;
          return (
            <li key={id} className="tail-item">
              {t('chat.subagent.child', { label, status, tools })}
            </li>
          );
        })}
      </ul>
    </details>
  );
});

/**
 * Background shell jobs (`GET /api/shell/jobs`), second and last tail block.
 * Only appears when the caller passes jobs **and** the daemon advertises
 * `shell.background` (a pre-§25 adapter owns its own terminal). Icon `▣`.
 */
const BackgroundRow = memo(function BackgroundRow({ block }: { block: BackgroundBlock }) {
  useLang();
  return (
    <details className="tail-block tail-background" data-background-row={block.total}>
      <summary className="tail-row">
        <span className="tail-icon" aria-hidden="true">
          ▣
        </span>
        <span
          className="tail-label"
          data-state="background_running"
          data-running={block.running > 0 ? '1' : '0'}
        >
          {block.running > 0 && (
            <span className="run-dot" aria-hidden="true">
              ●
            </span>
          )}
          {t('chat.background.row', { total: block.total, running: block.running })}
        </span>
        <span className="tail-expand" aria-hidden="true">
          {t('chat.background.expand')} ▸
        </span>
      </summary>
      <ul className="tail-list">
        {block.jobs.map((job) => (
          <li key={job.id} className="tail-item">
            {t('chat.background.job', {
              command: job.command ?? job.id,
              status: job.status ?? 'unknown',
            })}
          </li>
        ))}
      </ul>
    </details>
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
  // Projects: the header line is `项目名 · 相对路径` on a daemon with
  // `projects.list`, and stays the pre-project `· <cwd>` text otherwise. It is
  // derived from the *store row*, so a `PATCH /api/sessions/{id}` whose
  // acknowledgement replaces the row (cwd / path) re-renders immediately.
  const projects = useStore((state) => state.projects);
  const server = useStore((state) => state.server);
  const loadOlder = useStore((state) => state.loadOlder);
  const policyNotices = useStore((state) => state.policyNotices);
  const messageById = useStore((state) => state.messageById);
  const busyNotice = useStore((state) => state.busyNotice);
  const retryBlockedSend = useStore((state) => state.retryBlockedSend);
  const dismissBusy = useStore((state) => state.dismissBusy);
  const abort = useStore((state) => state.abort);
  const imageNotice = useStore((state) => state.imageNotice);
  const dismissImageNotice = useStore((state) => state.dismissImageNotice);
  /** §34: checkpoints of the open session (null/undefined for an old service). */
  const checkpoints = useStore((state) =>
    state.activeSessionId ? state.checkpoints?.[state.activeSessionId] : undefined,
  );
  /** §34: the turn paused at the auto-continue ceiling (banner below). */
  const paused = useStore((state) =>
    state.activeSessionId ? state.checkpointExhausted?.[state.activeSessionId] : undefined,
  );
  /** ADR-0007: locally withdrawn steer ids (hidden until a reload). */
  const steerRetracted = useStore((state) => state.steerRetracted);
  /** ADR-0007: break lines keyed by their message id. */
  const breakLines = useStore((state) => state.breakLines);
  /** §7.6: steers that slid out of the window in the last turn. */
  const evictedCount = useStore((state) =>
    state.activeSessionId ? (state.evicted?.[state.activeSessionId] ?? 0) : 0,
  );
  const sendPrompt = useStore((state) => state.sendPrompt);
  const renameSession = useStore((state) => state.renameSession);
  /** Contract §35: `sessions.rename` gates the header entry (old daemon → hidden). */
  const canRename = useStore((state) =>
    Boolean(state.server?.capabilities?.includes('sessions.rename')),
  );
  /** Part order per message (structural: changes only when parts are added). */
  const partsById = useStore((state) => state.parts);
  /**
   * Part contents. Deliberately read but *not* a grouping dependency: a delta
   * rewrites `partById` on every token, while the grouping only needs types and
   * emptiness (see the memo below).
   */
  const partById = useStore((state) => state.partById);

  // 「文件 / 终端」只属于一个真实会话；空态页（下面提前 return）没有它们。
  const tabs = panelTabs(Boolean(session));

  /** `显示系统事件` — off by default (423 injected rows in one real library). */
  const [showSystem, setShowSystem] = useState(readShowSystem);
  const toggleSystem = useCallback(() => {
    setShowSystem((value) => {
      writeShowSystem(!value);
      return !value;
    });
  }, []);

  /**
   * §33/§5.2: the tail `subagent` block's input. Recomputed only when the
   * session row changes (`subagent_summary` is patched onto it in place).
   */
  const subagents = useMemo(() => subagentSummaryOf(session), [session]);
  /** True while earlier messages exist outside the loaded window (§8-7 keying). */
  const hasOlder = Boolean(history?.hasMore);
  /**
   * §5.1: background shell jobs of the open session (`loadJobs` fills them per
   * session, gated by `shell.background`). A stable empty list when none exist.
   */
  const jobs = useStore((state) =>
    state.activeSessionId ? (state.jobs[state.activeSessionId] ?? EMPTY_JOBS) : EMPTY_JOBS,
  );

  /**
   * The visible transcript: rows, tool runs, hidden system events.
   *
   * 一个会话可能有上千条 part（真实库 `oc_ses_e0806adfffe…` 有 9697 个），所以分组
   * 只在**结构**变化时重算：新增消息、新增 part、消息状态（streaming→completed）、
   * 开关切换。`partById` 的内容（token 级 delta、工具状态）不参与分组，卡片与计数
   * 各自订阅自己的切片。
   */
  const blocks = useMemo(() => {
    const entries: TranscriptMessage[] = [];
    for (const id of messageIds) {
      const message = messageById[id];
      if (!message) continue;
      // ADR-0007 stage 3: a locally withdrawn steer disappears from the page.
      if (steerRetracted?.[id]) continue;
      const partIds = partsById[id] ?? EMPTY_IDS;
      entries.push({
        id: message.id,
        role: message.role,
        created_at: message.created_at,
        status: message.status,
        error: message.data?.error ?? null,
        notice: message.data?.notice ?? null,
        parts: partIds
          .map((partId) => partById[partId])
          .filter((part): part is Part => Boolean(part)),
      });
    }
    // §5.1: the tail `background` row appears only when the open session has
    // jobs; `loadJobs` (store) owns the fetch and the capability gate.
    return group(entries, { showSystem, subagents, jobs, hasOlder });
    // `partById` is intentionally not a dependency: deltas rewrite it on every
    // token, and only the *structure* (`parts`) can change a block's kind.
  }, [messageIds, messageById, partsById, showSystem, steerRetracted, subagents, hasOlder, jobs]);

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
        // ADR-0007: a steer row belongs to the running turn, so it must not
        // open a new policy bucket (`turn` stays the opening user message).
        if (message.data?.steer_of) {
          lastId = id;
          continue;
        }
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

  /**
   * §34: message id → the `↳` line drawn right after that row. Built once per
   * checkpoint batch (`checkpoints` is replaced only when one arrives, so this
   * is not a per-delta cost).
   */
  const checkpointAt = useMemo(() => checkpointMarkers(checkpoints), [checkpoints]);

  /**
   * ADR-0007: break lines that belong to the open session, split into those
   * whose message row is on screen (drawn after that row) and the rest (drawn
   * at the tail, e.g. a 202 break whose message has not been dequeued yet).
   */
  const { breakAt, unplacedBreak } = useMemo(() => {
    const at = new Map<string, BreakLine>();
    const tail: BreakLine[] = [];
    if (!session) return { breakAt: at, unplacedBreak: tail };
    const loaded = new Set(messageIds);
    for (const [messageId, info] of Object.entries(breakLines ?? {})) {
      const owner = messageById[messageId]?.session;
      // A line with no loaded message is only ours if the store says so; keep
      // it at the tail rather than guessing, and let the next turn clear it.
      if (owner && owner !== session.id) continue;
      if (owner === session.id && loaded.has(messageId)) at.set(messageId, info);
      else if (!owner) tail.push(info);
    }
    return { breakAt: at, unplacedBreak: tail };
  }, [breakLines, messageIds, messageById, session]);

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
   * §34: the `at` of the pause banner the user already acted on. Hiding it
   * immediately makes the click feel acknowledged; a failed send puts it back
   * (nothing else would).
   */
  const [dismissedPauseAt, setDismissedPauseAt] = useState<number | null>(null);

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
    setDismissedPauseAt(null);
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
  // 用户上滑看历史时，增长只允许改动徽标 —— 不碰 scrollTop（`badge` 分支）。
  useEffect(() => {
    const count = messageIds.length;
    const grew = count > prevCountRef.current;
    prevCountRef.current = count;
    const action = growthAction(grew, stickRef.current, Boolean(anchorRef.current));
    if (action === 'prepend') return; // the layout effect restores the anchor
    if (action === 'follow') scrollToTail();
    else if (action === 'badge') setUnread(true);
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
    const atTail = shouldStick(distance);
    stickRef.current = atTail;
    if (atTail) {
      settledRef.current = true;
      setUnread(false);
    }
    setShowJump(distance > JUMP_VISIBLE_AT);
    // Auto-page near the top (the floating button only covers "go down").
    if (element.scrollTop < LOAD_OLDER_AT) void requestOlder();
  };

  /**
   * §34: 「继续」 sends a normal prompt in the same session (`继续`, tagged
   * `continuation:true` for the UI only). It is never sent automatically — the
   * user decides whether the paused turn is worth another run.
   *
   * Declared before the empty-state early return: hooks must run in the same
   * order whether or not a session is open.
   */
  const continuePaused = useCallback(async () => {
    if (!paused) return;
    const { text, options } = continuationSend();
    setDismissedPauseAt(paused.at);
    const outcome = await sendPrompt(text, undefined, options);
    if (outcome === 'failed') setDismissedPauseAt(null);
  }, [paused, sendPrompt]);

  /* ---------------------------------------------- contract §35: rename */

  const [renaming, setRenaming] = useState(false);
  const [renameSaving, setRenameSaving] = useState(false);
  const [renameError, setRenameError] = useState<string | null>(null);
  const closeRename = useCallback(() => {
    setRenaming(false);
    setRenameSaving(false);
    setRenameError(null);
  }, []);
  const confirmRename = useCallback(
    async (title: string) => {
      const id = session?.id;
      if (!id || renameSaving) return;
      setRenameSaving(true);
      setRenameError(null);
      const outcome = await renameSession(id, title);
      if (outcome.ok) {
        closeRename();
        return;
      }
      setRenameSaving(false);
      setRenameError(t('session.renameFailed', { message: outcome.message ?? outcome.code ?? '' }));
    },
    [closeRename, renameSaving, renameSession, session?.id],
  );

  if (!session) {
    return (
      <section className="chat">
        <div className="empty">
          <h2>{t('empty.chat.title')}</h2>
          <p className="muted">{t('empty.chat.body')}</p>
          {/* ADR-0006: no session yet, so the agent pick belongs here too. */}
          <AgentLaunch />
        </div>
        <Composer />
      </section>
    );
  }

  /** The banner stays up until the user acts on it (or another turn starts). */
  const pauseRecord = paused && dismissedPauseAt !== paused.at ? paused : null;

  // `项目名 · 相对路径` on a project-aware daemon; `null` keeps the old cwd text.
  const location = sessionHeaderLocation({
    capabilities: server?.capabilities,
    projects,
    session,
  });

  return (
    <section className="chat">
      <header className="chat-head">
        <div className="chat-title">
          <div className="chat-title-row">
            <h2>{session.title}</h2>
            {canRename && (
              <button
                type="button"
                className="chat-rename"
                title={t('session.rename')}
                aria-label={t('session.renameAria', { title: session.title })}
                data-testid="chat-rename"
                onClick={() => setRenaming(true)}
              >
                ✎
              </button>
            )}
          </div>
          <div className="chat-sub muted small">
            <span className={clsx('dot', `dot-${session.status}`)} />{' '}
            {t(`status.session.${session.status}`)}
            {session.model ? ` · ${session.model}` : ''}
            {location ? (
              <span className="chat-location" data-testid="chat-location">
                {` · ${location}`}
              </span>
            ) : session.cwd ? (
              ` · ${session.cwd}`
            ) : null}
            <AgentBadge session={session} />
          </div>
        </div>
        {status === 'reconnecting' && (
          <span className="chat-warning">{t('status.reconnectBanner')}</span>
        )}
        {/* Session-scoped side panels: these used to sit in the global top bar,
            which the user reported as crowded and out of place. */}
        <div className="chat-head-actions">
          {/* A turn started anywhere (CLI, phone) is visible and stoppable here,
              not only from the composer's filled square. */}
          {session.status === 'running' && (
            <button
              type="button"
              className="chat-stop-turn"
              data-chat-stop="1"
              data-state="running"
              aria-label={t('action.stop')}
              title={t('action.stop')}
              onClick={() => void abort()}
            >
              <span className="run-dot" aria-hidden="true">
                ●
              </span>
              <span aria-hidden="true">■</span> {t('action.stop')}
            </button>
          )}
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
          {/* 内部 system 事件默认不渲染；打开后是一行小字（无头像、无角色标签）。 */}
          <button
            type="button"
            className={clsx('chat-sys-toggle', showSystem && 'is-active')}
            aria-pressed={showSystem}
            data-testid="chat-system-toggle"
            title={t('chat.system.toggle')}
            onClick={toggleSystem}
          >
            {t('chat.system.toggle')}
          </button>
        </div>
      </header>
      <div
        className="chat-scroll"
        ref={scrollerRef}
        onScroll={onScroll}
        data-loaded={messageIds.length}
        data-has-more={history?.hasMore ? '1' : '0'}
        data-blocks={blocks.length}
      >
        {messageIds.length === 0 ? (
          <div className="empty">
            <p className="muted">{t('empty.messages')}</p>
          </div>
        ) : (
          blocks.map((block) => {
            // The policy summary follows the row that *ends* the turn; a run
            // owns several messages, so it is looked up by its last id. Tail
            // blocks (subagent/background) have no message id.
            const tailId =
              block.kind === 'run'
                ? block.ids[block.ids.length - 1]!
                : block.kind === 'message' || block.kind === 'system' || block.kind === 'error'
                  ? block.id
                  : null;
            const turn = tailId ? noticeAt.get(tailId) : undefined;
            // §34: a checkpoint marks the message it happened on. Inside a folded
            // tool run that message has no row of its own, so its mark follows
            // the run (still "after the message", without breaking the fold).
            const marks: CheckpointMarker[] = [];
            if (block.kind === 'run') {
              for (const id of block.ids) {
                const mark = checkpointAt.get(id);
                if (mark) marks.push(mark);
              }
            } else if (
              block.kind === 'message' ||
              block.kind === 'system' ||
              block.kind === 'error'
            ) {
              const mark = checkpointAt.get(block.id);
              if (mark) marks.push(mark);
            }
            return (
              <Fragment key={block.key}>
                {block.kind === 'message' ? (
                  <MessageRow id={block.id} />
                ) : block.kind === 'system' ? (
                  <SystemRow id={block.id} />
                ) : block.kind === 'error' ? (
                  <TurnErrorRow id={block.id} />
                ) : block.kind === 'subagent' ? (
                  <SubagentRow block={block} />
                ) : block.kind === 'background' ? (
                  <BackgroundRow block={block} />
                ) : (
                  <ToolRunRow block={block} />
                )}
                {marks.map((mark, index) => (
                  <CheckpointMark key={`${block.key}-cp-${index}`} marker={mark} />
                ))}
                {turn && <PolicySummary notices={noticesByTurn.get(turn) ?? []} />}
                {tailId && breakAt.get(tailId) && (
                  <BreakMark key={`${block.key}-break`} info={breakAt.get(tailId) as BreakLine} />
                )}
              </Fragment>
            );
          })
        )}
        {unplaced.map((notices) => (
          <PolicySummary key={notices[0]?.turn ?? 'unplaced'} notices={notices} />
        ))}
        {unplacedBreak.map((info, index) => (
          <BreakMark key={`break-tail-${index}`} info={info} />
        ))}
        {evictedCount > 0 && <EvictedMark count={evictedCount} />}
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
      {/* §34: the turn paused at the auto-continue ceiling. The transcript stays
          as-is; this is the only affordance and it never fires on its own. */}
      {pauseRecord && (
        <div className="checkpoint-turn" role="status" data-checkpoint-exhausted="1">
          <span className="checkpoint-turn-text">{pauseText(pauseRecord)}</span>
          <button
            type="button"
            className="btn checkpoint-continue"
            data-checkpoint-continue="1"
            disabled={session.status === 'running'}
            onClick={() => void continuePaused()}
          >
            {continueLabel()}
          </button>
        </div>
      )}
      <QueueBar />
      <Composer />

      {/* Contract §35: the header entry reuses the one dialog the list uses. */}
      {renaming && (
        <SessionRenameDialog
          session={session}
          saving={renameSaving}
          error={renameError}
          onCancel={closeRename}
          onConfirm={(title) => void confirmRename(title)}
        />
      )}
    </section>
  );
}
