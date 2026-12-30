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
  type CSSProperties,
} from 'react';

import { timeAgo } from '../lib/format';
import {
  checkpointMarkers,
  continueLabel,
  continuationSend,
  isCheckpointPauseCode,
  markerText,
  markerTitle,
  pauseText,
  type CheckpointMarker,
} from '../lib/checkpoint';
import { errorCopyText } from '../lib/copySource';
import { deriveMessageParts, messagePartsKey } from '../lib/messageDerived';
import { hasSessionAgentCap } from '../lib/agentCaps';
import { compactionAnchorKey, compactionDivider, parseCompaction } from '../lib/compact';
import { imageUnsupportedCopy } from '../lib/errorCopy';
import { authorBadgeOf } from '../lib/messageAuthor';
import { ChatReplicaNotice } from './CopyMark';
import { t } from '../lib/i18n';
import { panelTabs, type PanelKind } from '../lib/panelTabs';
import { turnIsRunning } from '../lib/pendingTurn';
import { growthAction, shouldStick } from '../lib/stableView';
import { transcriptPlaceholder } from '../lib/transcriptPlaceholder';
import {
  reasoningStructureKey,
  stepMapOf,
  type ReasoningPartLike,
  type ReasoningSource,
} from '../lib/reasoningPane';
import {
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
import type {
  BreakLine,
  FilePart,
  Message,
  Part,
  PolicyNotice,
  QuestionEntry,
  ToolPart,
} from '../lib/types';
import { subagentSummaryOf } from '../lib/sessions';
import {
  attachmentImageSrc,
  isInlineAttachmentSrc,
  releaseAttachmentImage,
  retainAttachmentImage,
} from '../lib/upload';
import { useLang } from '../lib/useLang';
import { echoNoticeKey } from '../lib/echoNotice';
import {
  hasQuestionCapability,
  headQuestion,
  questionCardMode,
  questionForPart,
  questionPosition,
} from '../lib/question';
import { loopFinishDivider, loopRoundDividers } from '../lib/loop';
import { isMediaPart, mediaCaps } from '../lib/media';
import { requestMediaGenerate } from '../lib/mediaRuntime';
import { useLoopStore } from '../store/loop';
import { outboundCopyKey } from '../store/outbound';
import { useStore } from '../store/useStore';
import { AgentLaunch } from './AgentPicker';
import { Composer } from './Composer';
import { ComposerDock } from './ComposerDock';
import { TurnBudgetBar } from './TurnBudgetBar';
import { EchoNotice } from './EchoNotice';
import { CopyButton } from './CopyButton';
import { copyText as copyToClipboard, copyWithFeedback } from '../lib/clipboard';
import { ContextMenu, type ContextMenuItem } from './ContextMenu';
import {
  openSharePage,
  parseShareLink,
  shareCreateRequest,
  shareErrorMessage,
  shareRevokeRequest,
  type ShareLink,
} from '../lib/shareLink';
import { downloadTurn, messageTurnDocument } from '../lib/messageExport';
import { steerAnchors } from '../lib/steer';
import { ImageLightbox } from './ImageLightbox';
import { Markdown } from './Markdown';
import { MediaArtifactPart } from './MediaArtifactPart';
import { MediaGenerateRow } from './MediaGenerateRow';
import { PolicySummary } from './PolicySummary';
import { QuestionCard } from './QuestionCard';
import { QuestionDock } from './QuestionDock';
import { QueueBar } from './QueueBar';
import { ReasoningMark } from './ReasoningBlock';
import { RunningTasks } from './RunningTasks';
import { SessionRenameDialog } from './SessionRenameDialog';
import { BreakMark, EvictedMark, SteerChipLine } from './SteerChip';
import { ToolCard } from './ToolCard';
import { LoopDivider } from './LoopChip';

const EMPTY_IDS: string[] = [];
/** A stable empty list for the decision-card slice (partial-state fixtures). */
const EMPTY_QUESTIONS: QuestionEntry[] = [];
/** A stable empty list when the open session has no background jobs. */
const EMPTY_JOBS: ShellJobLike[] = [];

/* ------------------------------------------------ 「继续」在途锁（缺陷 B）
 * 2026-12-10：`continuePaused` 旧实现只判 `if (!paused) return;`，按钮禁用态又只看
 * `session.status === 'running'`。但 `sendTo` 收到 **202 排队**时会 `restoreStatus()`
 * 把 status 退回 `idle`（`store/useStore.ts`），按钮立刻复活；用户再点一次就是
 * **两次不同 `client_request_id` 的「继续」→ 库里两行**（「继续攻克」重复的现场）。
 *
 * 在途锁 = ref（同步判定，两次点击之间没有 await）+ state（让按钮重渲染变灰）。
 * 判定与释放是纯函数，`scripts/composer-composition.test.mjs` 截取断言。
 */
// @pure:continue:start
export interface ContinueState {
  paused: boolean;
  inFlight: boolean;
  status?: string;
}

/** 能不能发这一次「继续」：暂停记录在、没有在途、且回合确实没在跑。 */
export function canContinue(state: ContinueState): boolean {
  return state.paused && !state.inFlight && state.status !== 'running';
}

/**
 * 拿到锁后执行一次 `task`；已有在途调用则**直接忽略**（返回 `undefined`）。
 * `finally` 保证异常 / 早退都会释放 —— 发送失败后必须能再点，不能永久锁死。
 */
export async function runContinueOnce<T>(
  lock: { current: boolean },
  task: () => Promise<T>,
): Promise<T | undefined> {
  if (lock.current) return undefined;
  lock.current = true;
  try {
    return await task();
  } finally {
    lock.current = false;
  }
}
// @pure:continue:end

/** The floating "back to bottom" button appears past this distance. */
const JUMP_VISIBLE_AT = 240;
/** Scrolling this close to the top pulls the previous page. */
const LOAD_OLDER_AT = 120;
/**
 * T1415：内容不足一屏且还有更早的消息时，每个会话最多自动向前补这么多页
 * （补到填满一屏 / `hasMore=false` / `loadOlder` 返回 0 就提前停）。
 * 手动点「加载更早的消息」不受这个上限限制。
 */
const MAX_AUTO_FILL_PAGES = 3;
/** `scrollHeight - clientHeight` 不超过这个像素数就算「没填满一屏」。 */
const AUTO_FILL_SLACK = 1;
/**
 * 2026-12-25: §23 的授权摘要放在 880px 消息栏左侧的空白里。空白窄于这个值
 * 就退回流内（窄窗 / 手机端原样），宽度上限则让长句在空白里换行而不是溢出。
 */
/** 连「bash ×5」短标签都放不下（含展开箭头 ~62px + 10px 边距）就退回原来的流内布局。 */
const POLICY_GUTTER_MIN = 80;
/** 低于这个宽度就放不下一行完整摘要（~235px），改显短标签。 */
const POLICY_GUTTER_COMPACT = 240;
const POLICY_GUTTER_MAX = 260;

/**
 * 2026-12-30 用户反馈：转录末尾的子代理 / 后台任务汇总（`.tail-block`）原本是
 * 流内一行、没有任何样式，渲染成浏览器默认 `<details>` 裸文本贴在页面最左下角，
 * 还会压在悬浮输入卡上。用户要求「放在左侧空白区域，但是和对话区域不共行」：
 * 宽屏时移到 `.chat` 内、`.chat-scroll` 之外的左侧 gutter 浮动栏
 * （`.chat-tail-rail`），保持 880px 对话列不动；空白放不下（窗口窄 / 右侧面板
 * 打开）时回退到转录流内一行。
 *
 * 这些数字与 index.css 的 `.chat-tail-rail` 选择器一一对应（left / gap / 宽度
 * 上限）：`gutter >= LEFT + MIN_W + GAP` 才进 rail，宽度夹在 [MIN_W, MAX_W]。
 */
const TAIL_RAIL_LEFT = 18;
const TAIL_RAIL_GAP = 10;
const TAIL_RAIL_MIN_W = 160;
const TAIL_RAIL_MAX_W = 220;
/** 对话列宽度上限（与 index.css `.msg` / `.tool-run` 的 max-width 一致）。 */
const CHAT_COLUMN_MAX_W = 880;

/**
 * Keep `drift()` at zero for a few ticks.
 *
 * Rows carry `content-visibility: auto` + `contain-intrinsic-size` (see
 * index.css `.msg`): off-screen rows take part in layout with an *estimated*
 * height and only swap in their real one once they scroll into the viewport.
 * A single synchronous `scrollTop` correction is therefore computed from the
 * estimates and drifts by tens of pixels over the next frames. Re-applying the
 * correction a few times absorbs that, and it uses `setInterval` rather than
 * `requestAnimationFrame`: headless / backgrounded tabs throttle rAF to nearly
 * zero, which left the earlier rAF-only version never running at all.
 *
 * `keepGoing` gates the work so a correction never fights the user: stop as
 * soon as the caller's condition stops holding. `stopWhenSettled` is off when
 * the caller starts out already in place (`0` drift) but expects the content to
 * grow afterwards — pinning to the tail is exactly that: right after the first
 * `scrollTop = scrollHeight` the distance is 0, and the growth only lands a few
 * ticks later.
 */
type SettleOptions = {
  keepGoing?: () => boolean;
  stopWhenSettled?: boolean;
  budget?: number;
};

function settleScroll(
  element: HTMLElement,
  drift: () => number,
  options: SettleOptions = {},
): void {
  const { keepGoing = () => true, stopWhenSettled = true, budget = 12 } = options;
  let tries = 0;
  const timer = window.setInterval(() => {
    if (!element.isConnected || !keepGoing() || ++tries > budget) {
      window.clearInterval(timer);
      return;
    }
    const delta = drift();
    if (Math.abs(delta) > 1) element.scrollTop += delta;
    else if (stopWhenSettled) window.clearInterval(timer);
  }, 16);
}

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
  // A harness-authored `<system-update>` row (ADR-0008); read as a system note.
  synthetic: 'chat.role.system',
};

const PART_FILE_FALLBACK = '';

/**
 * The `<img>` src for one attachment (T1056).
 *
 * A relay attachment carries `data:` bytes and paints directly. A direct upload
 * is a URL with **no credential** in it: `<img>` cannot send a header, so the
 * bytes are fetched with `Authorization: Bearer` and painted from a `blob:` URL
 * (`retainAttachmentImage` keeps one object URL per image, so re-renders and
 * re-mounts do not re-download; `releaseAttachmentImage` on unmount lets the
 * cache revoke it — a `blob:` URL pins a whole image in memory until revoked,
 * so an image that is never released is a leak, T1078).
 *
 * `pending` is the "bytes are still coming" state: the caller draws nothing for
 * it and the filename chip only after a failure, so a slow image never looks
 * like a broken one.
 */
function useAttachmentSrc(
  state: FilePart['state'],
  baseUrl: string | null,
  token: string | null,
): { src: string | null; pending: boolean } {
  const plain = useMemo(() => attachmentImageSrc(state, { baseUrl }), [state, baseUrl]);
  const inline = plain !== null && isInlineAttachmentSrc(plain);
  const remote = plain !== null && !inline ? plain : null;
  const [loaded, setLoaded] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    setLoaded(null);
    setFailed(false);
    if (!remote) return;
    let live = true;
    retainAttachmentImage(remote, token ?? '')
      .then((url) => {
        if (live) setLoaded(url);
      })
      .catch(() => {
        if (live) setFailed(true);
      });
    return () => {
      live = false;
      // The `<img>` is going away; the object URL may now be revoked once it
      // falls out of the cache window. This cleanup is the *only* release, so
      // the retain above must never be skipped. The token identifies the cache
      // entry — the same upload fetched with two credentials is two entries.
      releaseAttachmentImage(remote, token ?? '');
    };
  }, [remote, token]);

  if (plain !== null && inline) return { src: plain, pending: false };
  if (failed) return { src: null, pending: false };
  return { src: loaded, pending: remote !== null && loaded === null };
}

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
  /** The src that failed to decode/paint — a revoked blob URL lands here. */
  const [brokenSrc, setBrokenSrc] = useState<string | null>(null);
  const label = part.state?.name || part.path || part.text || PART_FILE_FALLBACK;
  const image = useAttachmentSrc(part.state, baseUrl, token);
  const src = image.src;
  if (!src && image.pending) return null;
  if (!src || brokenSrc === src) {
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
        <img
          className="msg-image"
          src={src}
          alt={label}
          loading="lazy"
          // A `blob:` URL that was revoked (or bytes that failed to decode)
          // must not paint the browser's broken-image glyph: fall back to the
          // same filename chip a failed fetch shows.
          onError={() => setBrokenSrc(src)}
        />
      </button>
      {open && <ImageLightbox src={src} alt={label} onClose={() => setOpen(false)} />}
    </>
  );
});

/**
 * 一个 tool part 的正确画法。
 *
 * `question` 工具的 part 画成**内联决策卡**（`QuestionCard`），位置就是它在
 * 对话流里的位置 —— 与 `ToolCard` 同层次，不是模态。三种情况走普通工具行：
 * 能力位缺席（老 daemon，契约 §4）、排队在后面不是队头的待答卡（契约 §7「先展示
 * 最早的一条」）、以及这一帧从来没带过提问（历史回放里只剩工具行）。
 */
const QuestionAwareTool = memo(function QuestionAwareTool({
  part,
  time,
  sessionId,
}: {
  part: ToolPart;
  time?: string;
  sessionId: string | undefined;
}) {
  const entry = useStore((state) =>
    questionForPart(state.questions ?? [], part.id, sessionId, part.call_id),
  );
  const questions = useStore((state) => state.questions ?? EMPTY_QUESTIONS);
  const submitQuestion = useStore((state) => state.submitQuestion);
  const expand = useStore((state) => state.questionExpand);
  const capabilities = useStore((state) => state.server?.capabilities);
  const mode = hasQuestionCapability(capabilities)
    ? questionCardMode(entry, questions, sessionId)
    : null;
  if (!entry || !mode || mode === 'queued') return <ToolCard part={part} time={time} />;
  const id = entry.request.id;
  return (
    <QuestionCard
      entry={entry}
      position={mode === 'interactive' ? questionPosition(questions, id, sessionId) : null}
      expandTick={expand?.id === id ? expand.tick : 0}
      onSubmit={(answers) => {
        void submitQuestion(id, answers);
      }}
    />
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
const PartView = memo(function PartView({
  id,
  steps,
}: {
  id: string;
  steps: ReadonlyMap<string, number>;
}) {
  // See ImageAttachment: memoised rows still need the language subscription.
  useLang();
  const part = useStore((state) => state.partById[id]);
  const sessionId = useStore((state) =>
    part ? state.messageById[part.message_id]?.session : undefined,
  );
  if (!part) return null;
  switch (part.type) {
    case 'tool':
      return part.tool === 'question' ? (
        <QuestionAwareTool part={part} sessionId={sessionId} />
      ) : (
        <ToolCard part={part} />
      );
    case 'reasoning':
      // 2026-12-07: the reasoning block lives **under its message** (正文后面),
      // collapsed to a one-line mark; expanding it is a fixed-height body, so
      // the transcript height still never depends on how much the model reasoned.
      if (!part.text || !part.text.trim()) return null;
      return <ReasoningMark partId={id} step={steps.get(id) ?? 0} />;
    case 'file':
      // T797 — a `file` part carrying a media descriptor renders the media
      // card (image / audio / video / storyboard); a plain attachment keeps the
      // thumbnail path. `isMediaPart` is the single switch, so a part can never
      // be painted by both renderers.
      return isMediaPart(part) ? (
        <MediaArtifactPart part={part} />
      ) : (
        <ImageAttachment part={part} />
      );
    default:
      return part.text && part.text.trim() ? <Markdown text={part.text} /> : null;
  }
});

/**
 * One part inside a folded run. The run hides every message header, so a tool
 * card is handed the message's timestamp — the expanded row still answers
 * "when did this call happen?" (the run header only carries the span).
 */
const RunPart = memo(function RunPart({
  id,
  steps,
}: {
  id: string;
  steps: ReadonlyMap<string, number>;
}) {
  const part = useStore((state) => state.partById[id]);
  const time = useStore((state) =>
    part ? state.messageById[part.message_id]?.created_at : undefined,
  );
  const sessionId = useStore((state) =>
    part ? state.messageById[part.message_id]?.session : undefined,
  );
  if (part?.type === 'tool') {
    return part.tool === 'question' ? (
      <QuestionAwareTool part={part} time={time} sessionId={sessionId} />
    ) : (
      <ToolCard part={part} time={time} />
    );
  }
  return <PartView id={id} steps={steps} />;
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
const ToolRunRow = memo(function ToolRunRow({
  block,
  steps,
}: {
  block: RunBlock;
  steps: ReadonlyMap<string, number>;
}) {
  useLang();
  const [open, setOpen] = useState(false);
  const { partIds } = block;
  const tally = useStore((state) =>
    summaryKey(summarizeRun(partIds.map((partId) => state.partById[partId]))),
  );
  const { calls, failed, denied, active, approved } = parseSummaryKey(tally);
  const duration = formatToolDuration(block.durationMs);
  /**
   * 待答的决策卡必须**看得见**：它若是这段折叠里的某个 tool 调用，用户不展开
   * 这段就永远看不到问题（重开入口只给计数，不给答案）。所以队头问题的调用落
   * 在这段里时，这段强制展开；答完就恢复折叠行为。
   */
  const liveQuestion = useStore((state) => {
    const head = headQuestion(state.questions ?? []);
    if (!head) return false;
    const callId = head.request.tool_call_id;
    if (callId) {
      // T1293: a run holds parts by `part.id`; the head card names the model
      // call id, which lives on the part's `call_id` (or, for old producers,
      // equals the part id).
      return partIds.some((partId) => {
        if (partId === callId) return true;
        const part = state.partById[partId];
        return part?.type === 'tool' && part.call_id === callId;
      });
    }
    return partIds.some((partId) => {
      const part = state.partById[partId];
      return part?.type === 'tool' && part.tool === 'question';
    });
  });
  const shown = open || liveQuestion;

  const body = (
    <div className="tool-run-body">
      {partIds.map((partId) => (
        <RunPart key={partId} id={partId} steps={steps} />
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
        aria-expanded={shown}
        onClick={() => setOpen((value) => !value)}
      >
        <span className="tool-run-caret" aria-hidden="true">
          {shown ? '▾' : '▸'}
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
        {duration && <span className="tool-run-duration">{duration}</span>}
        {/* §4: `approved` is **not** a `summary` segment (it is live-only, not
            derivable from `partIds`); the render layer appends its own tally
            after the span, and the expanded single row carries the ✓ mark. */}
        {approved > 0 && (
          <span className="tool-run-approved">{t('chat.tools.approved', { n: approved })}</span>
        )}
      </button>
      {shown && body}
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
  // §34 checkpoint pause (checkpoint_exhausted / legacy max_iterations) is not
  // a failure: neutral amber hint telling the user to press 「继续」 below.
  if (isCheckpointPauseCode(code)) {
    return (
      <div className="turn-paused" data-message-id={id} data-turn-paused={code} role="status">
        <span className="turn-paused-icon" aria-hidden="true">
          ⏸
        </span>
        <span className="turn-paused-body">
          <span className="turn-paused-title">{t('chat.turn.paused.title')}</span>
          <span className="turn-paused-detail">{t('chat.turn.paused.detail')}</span>
        </span>
        <time className="turn-paused-time" dateTime={message.created_at}>
          {timeAgo(message.created_at)}
        </time>
      </div>
    );
  }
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

/** Stable empty list: a row without steers must not get a new array per render. */
const EMPTY_STEER_IDS: readonly string[] = [];

const MessageRow = memo(function MessageRow({
  id,
  steps,
  steerIds = EMPTY_STEER_IDS,
  sessionHasGuest,
}: {
  id: string;
  steps: ReadonlyMap<string, number>;
  /**
   * ADR-0007 §4.1: chips of the steers this turn read (`data.steer_of` points
   * at this row). A steer row itself never becomes a `MessageRow` — its chip
   * under the message it belongs to is its only representation.
   */
  steerIds?: readonly string[];
  /**
   * T817 / §44: computed **once** in ChatView and passed down. Computing it per
   * row selector walked every message in the session on every store write
   * (O(N²) for 1k+ message transcripts).
   */
  sessionHasGuest: boolean;
}) {
  // Role labels + relative time are copy: resubscribe so a switch updates them.
  useLang();
  const message = useStore((state) => state.messageById[id]);
  const partIds = useStore((state) => state.parts[id] ?? EMPTY_IDS);
  /**
   * The block's copy payload: the raw `text` parts (markdown source, verbatim).
   * A string selector, so a token delta elsewhere does not re-render the header;
   * `null` for a tool-only / reasoning-only message, and then no button renders.
   */
  const favorites = useStore((state) => state.favorites);
  const toggleFavorite = useStore((state) => state.toggleFavorite);
  const notify = useStore((state) => state.notify);
  /**
   * T626: the local-first delivery state of this row (absent for server truth).
   * The object identity changes on every transition, so the memo re-renders
   * exactly when the state (or the 5 s 「仍在发送」 flag) actually moves.
   */
  const outbound = useStore((state) => state.outbound[id]);
  const retryOutbound = useStore((state) => state.retryOutbound);
  const sessionId = useStore((state) => state.activeSessionId);
  const session = useStore((state) =>
    state.activeSessionId ? state.sessions[state.activeSessionId] : undefined,
  );
  /**
   * T817 / contract §44: sender badges need to know whether the session has
   * any guest-authored user row. `sessionHasGuest` arrives as a prop (one scan
   * in ChatView, memoized by message list identity) instead of being rescanned
   * in every row's selector.
   *
   * `copyText` / `hasMedia`: the selector returns a **structural key** built
   * from part ids + immutable part-object versions (see lib/messageDerived.ts);
   * the actual scan (`deriveMessageParts`) only runs when that key changes, so
   * a store write elsewhere in the session does not re-scan 1k messages' parts.
   */
  const partsKey = useStore((state) =>
    messagePartsKey(id, state.parts[id] ?? EMPTY_IDS, state.partById),
  );
  const derivedRef = useRef<{
    key: string;
    value: ReturnType<typeof deriveMessageParts>;
  } | null>(null);
  if (!derivedRef.current || derivedRef.current.key !== partsKey) {
    const state = useStore.getState();
    derivedRef.current = {
      key: partsKey,
      value: deriveMessageParts(state.parts[id] ?? EMPTY_IDS, state.partById),
    };
  }
  const { copyText, hasMedia } = derivedRef.current.value;
  const capabilities = useStore((state) => state.server?.capabilities);
  /** T1337: this message's share link (create / copy / revoke). */
  const share = useMessageShare(sessionId ?? null, id);
  /** T1368: right-click quick actions on this message row. */
  const [messageMenu, setMessageMenu] = useState<{ x: number; y: number } | null>(null);
  const closeMessageMenu = useCallback(() => setMessageMenu(null), []);
  if (!message) return null;
  const streaming = message.status === 'streaming';
  // §34: a checkpoint pause carries `data.error = checkpoint_exhausted` (or the
  // legacy `max_iterations`) but is NOT a failure — the prose notice and the
  // 「继续」 banner already explain it, so skip the red `失败 · <code>` row.
  const failedError =
    message.data?.error && !isCheckpointPauseCode(message.data.error) ? message.data.error : null;
  // No usage means no label: an engine notice (checkpoint / empty / tool-only)
  // carries zeroes, and "0 → 0 tokens" is noise, not information.
  const usageTotal = (message.usage?.input_tokens ?? 0) + (message.usage?.output_tokens ?? 0);
  // T817 / contract §44: sender badge (guest only; see lib/messageAuthor.ts).
  const authorBadge = authorBadgeOf({
    role: message.role,
    author: message.author,
    sessionHasGuest,
    fallbackGuest: t('chat.author.guest'),
    fallbackUnknown: t('chat.author.unknown'),
  });
  const badgeTitle = authorBadge ? t('chat.author.by', { label: authorBadge.fullLabel }) : '';
  const badgeStyle =
    authorBadge && authorBadge.hue !== null
      ? ({ '--author-hue': authorBadge.hue } as CSSProperties)
      : undefined;

  /* ------------------------------------------- T1368 消息右键快捷菜单 */
  // 复用现有动作，不新造状态：复制走 copyWithFeedback（与 CopyButton 同文案），
  // 收藏走 store.toggleFavorite（离线/上限逻辑在 store 里），分享走 useMessageShare。
  const messageMenuItems: ContextMenuItem[] = [];
  if (messageMenu) {
    const favoriteNow = favorites.some((item) => item.id === message.id);
    messageMenuItems.push({
      label: t('action.copy'),
      glyph: '⧉',
      disabled: !copyText,
      title: t('chat.copy.aria'),
      ariaLabel: t('chat.copy.aria'),
      testId: 'message-context-copy',
      onSelect: () => {
        if (!copyText) return;
        void copyWithFeedback(copyText).then((toast) => notify(toast.text, toast.kind));
      },
    });
    const starLabel = t(favoriteNow ? 'favorites.unstar' : 'favorites.star');
    messageMenuItems.push({
      label: starLabel,
      glyph: favoriteNow ? '★' : '☆',
      disabled: !copyText,
      title: starLabel,
      ariaLabel: starLabel,
      testId: 'message-context-favorite',
      onSelect: () => {
        if (!copyText) return;
        toggleFavorite({
          id: message.id,
          sessionId: sessionId ?? null,
          sessionTitle: session?.title ?? null,
          role: message.role,
          text: copyText,
          model: session?.model ?? null,
          at: message.created_at,
        });
      },
    });
    if (share.link) {
      messageMenuItems.push({
        label: t('share.copy'),
        glyph: '⧉',
        disabled: share.busy !== null,
        title: t('share.copy'),
        ariaLabel: t('share.copy'),
        testId: 'message-context-share-copy',
        onSelect: () => void share.copy(),
      });
      messageMenuItems.push({
        label: share.busy === 'revoke' ? t('share.revoking') : t('share.revoke'),
        glyph: '⊘',
        disabled: share.busy !== null,
        title: t('share.revoke'),
        ariaLabel: t('share.revoke'),
        testId: 'message-context-share-revoke',
        onSelect: () => void share.revoke(),
      });
    } else {
      messageMenuItems.push({
        label: t('share.action'),
        glyph: '↗',
        disabled: !copyText || share.busy !== null,
        title: t('share.action'),
        ariaLabel: t('share.action'),
        testId: 'message-context-share',
        onSelect: () => void share.create(),
      });
    }
    messageMenuItems.push({
      label: t('favorites.download'),
      glyph: '⤓',
      disabled: !copyText,
      title: t('favorites.download'),
      ariaLabel: t('favorites.download'),
      testId: 'message-context-download',
      onSelect: () => {
        if (!copyText) return;
        const ok = downloadTurn(
          messageTurnDocument({
            text: copyText,
            role: message.role,
            model: session?.model ?? null,
            createdAt: message.created_at,
            title: session?.title ?? null,
            sessionId,
          }),
        );
        notify(
          t(ok ? 'favorites.downloaded' : 'favorites.downloadFailed'),
          ok ? 'success' : 'error',
        );
      },
    });
  }

  return (
    <article
      className={clsx('msg', `msg-${message.role}`)}
      data-message-id={message.id}
      onContextMenu={(event) => {
        // T1368：右键 = 快捷操作；拦住 WebView 原生菜单，子元素（代码块/按钮）
        // 冒泡上来也只在这里开一个菜单。
        event.preventDefault();
        event.stopPropagation();
        setMessageMenu({ x: event.clientX, y: event.clientY });
      }}
    >
      <div className="msg-frame">
        <header className="msg-head">
          {authorBadge && (
            <span
              className="msg-author"
              data-author-kind={authorBadge.kind}
              style={badgeStyle}
              title={badgeTitle}
              aria-label={badgeTitle}
            >
              {t('chat.author.badge', { label: authorBadge.shortLabel })}
            </span>
          )}
          {/* Alignment + the filled bubble already say "you" for a user row;
              only the other roles need the label (`Nini` for the assistant). */}
          {message.role !== 'user' && (
            <span className={clsx('msg-role', `is-${message.role}`)}>
              {t(ROLE_KEY[message.role])}
            </span>
          )}
          <time className="muted small" dateTime={message.created_at}>
            {timeAgo(message.created_at)}
          </time>
          {usageTotal > 0 && (
            <span className="muted small">
              {message.usage?.input_tokens ?? 0} → {message.usage?.output_tokens}
              {message.usage?.reasoning_tokens ? ` (r ${message.usage.reasoning_tokens})` : ''}{' '}
              tokens
            </span>
          )}
          {copyText && <CopyButton text={copyText} className="msg-copy" />}
          {copyText && (
            <button
              type="button"
              className="copy-btn msg-share"
              onClick={() => void share.create()}
              disabled={share.busy !== null || share.link !== null}
              aria-label={t('share.action')}
              title={t('share.action')}
              data-testid="msg-share"
            >
              <span className="copy-btn-visual">{t('share.action')}</span>
            </button>
          )}
          {copyText && (
            <MessageTurnActions
              text={copyText}
              role={message.role}
              model={session?.model ?? null}
              createdAt={message.created_at}
              title={session?.title ?? null}
              sessionId={sessionId ?? null}
              favorite={favorites.some((item) => item.id === message.id)}
              onToggleFavorite={() =>
                toggleFavorite({
                  id: message.id,
                  sessionId: sessionId ?? null,
                  sessionTitle: session?.title ?? null,
                  role: message.role,
                  text: copyText,
                  model: session?.model ?? null,
                  at: message.created_at,
                })
              }
              onDownload={() => {
                const ok = downloadTurn(
                  messageTurnDocument({
                    text: copyText,
                    role: message.role,
                    model: session?.model ?? null,
                    createdAt: message.created_at,
                    title: session?.title ?? null,
                    sessionId,
                  }),
                );
                notify(
                  t(ok ? 'favorites.downloaded' : 'favorites.downloadFailed'),
                  ok ? 'success' : 'error',
                );
              }}
            />
          )}
        </header>
        {/* T1337: the share bar sits between the header and the body, so a link
            / error never mixes into the message text. */}
        {copyText && (share.link || share.error) && (
          <div className="share-link-row">
            {share.link && (
              <div className="share-link-bar" data-testid="share-link-bar" role="status">
                <span className="share-link-url" data-testid="share-link-url">
                  {share.link.url}
                </span>
                <button
                  type="button"
                  className="share-link-btn"
                  data-testid="share-link-copy"
                  onClick={() => void share.copy()}
                >
                  {t('share.copy')}
                </button>
                <button
                  type="button"
                  className="share-link-btn"
                  data-testid="share-link-revoke"
                  onClick={() => void share.revoke()}
                  disabled={share.busy !== null}
                >
                  {share.busy === 'revoke' ? t('share.revoking') : t('share.revoke')}
                </button>
                <button
                  type="button"
                  className="share-link-btn"
                  data-testid="share-link-close"
                  onClick={share.close}
                >
                  {t('action.close')}
                </button>
              </div>
            )}
            {share.error && (
              <div className="share-link-error" data-testid="share-link-error" role="alert">
                {share.error}
              </div>
            )}
          </div>
        )}
        <div className="msg-body">
          {steerIds.map((steerId) => (
            <SteerChipLine key={steerId} messageId={steerId} />
          ))}
          {partIds.map((partId) => (
            <PartView key={partId} id={partId} steps={steps} />
          ))}
          {hasMedia && (
            <MediaGenerateRow
              caps={mediaCaps(capabilities)}
              onGenerate={() =>
                requestMediaGenerate(useStore.getState().transport?.transport ?? null, {
                  sessionId: message.session,
                })
              }
            />
          )}
          {/* 「答到一半失败」：正文留着，失败补一行 —— 绝不用 error 块顶掉正文。 */}
          {failedError && (
            <div
              className="msg-failed"
              data-msg-error={failedError}
              data-testid="message-failed"
              role="status"
            >
              <span className="msg-failed-icon" aria-hidden="true">
                ✕
              </span>
              <span className="msg-failed-text">
                {t('chat.turn.error.afterBody', { code: failedError })}
              </span>
            </div>
          )}
          {outbound && (
            <div
              className="msg-delivery"
              data-status={outbound.status}
              data-stale={outbound.stale === true ? 'true' : 'false'}
            >
              <span className="msg-delivery-text">{t(outboundCopyKey(outbound))}</span>
              {outbound.status === 'failed' && (
                <>
                  <span className="msg-delivery-sep" aria-hidden="true">
                    ·
                  </span>
                  <button
                    type="button"
                    className="msg-delivery-retry"
                    data-testid="send-retry"
                    onClick={() => void retryOutbound(id)}
                  >
                    {t('action.retry')}
                  </button>
                </>
              )}
            </div>
          )}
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
      </div>
      {messageMenu && messageMenuItems.length > 0 && (
        <ContextMenu
          x={messageMenu.x}
          y={messageMenu.y}
          items={messageMenuItems}
          onClose={closeMessageMenu}
          label={t('contextMenu.message')}
          testId="message-context-menu"
        />
      )}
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
          {t('chat.subagent.expand')}
          <span className="tail-caret" />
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
          {t('chat.background.expand')}
          <span className="tail-caret" />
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

/**
 * 窄屏（≤900）详情页的返回入口（T661，2026-12-11 17:29）。
 *
 * 外壳的顶栏与底部 tab 只出现在列表页，对话页没有导航 —— `‹ 会话` 必须长在会话
 * 头部。`onBack` 只在窄屏由 `AppLayout` 传进来（宽屏根本不渲染这个节点，不是用
 * CSS 藏起来），所以桌面 DOM 与改动前逐字相同。
 */
function ChatBack({ onBack }: { onBack: () => void }) {
  return (
    <button
      type="button"
      className="chat-back"
      data-testid="chat-back"
      title={t('narrow.backAria')}
      aria-label={t('narrow.backAria')}
      onClick={onBack}
    >
      <span className="chat-back-glyph" aria-hidden="true">
        ‹
      </span>
      <span className="chat-back-label">{t('session.title')}</span>
    </button>
  );
}

export function ChatView({
  panel,
  onPanel,
  onBack,
}: {
  /** Which side panel is open (`AppLayout` owns the state). */
  panel: PanelKind | null;
  /** Same handler as `/files` / `/terminal` and the panel tabs themselves. */
  onPanel: (next: PanelKind) => void;
  /** §T661：窄屏详情页的 `‹ 会话`（宽屏传 undefined → 节点不渲染）。 */
  onBack?: () => void;
}) {
  const session = useStore((state) =>
    state.activeSessionId ? state.sessions[state.activeSessionId] : undefined,
  );
  // `/loop` 运行态（设计 §5）：只用于转录里的轮次分隔线；chip 与 sheet 在
  // `ContextBar` 里读同一个 store。没有 session 时是 `null`。
  const loopState = useLoopStore((store) =>
    session?.id ? (store.bySession[session.id] ?? null) : null,
  );
  const messageIds = useStore((state) =>
    state.activeSessionId ? (state.messages[state.activeSessionId] ?? EMPTY_IDS) : EMPTY_IDS,
  );
  // 切会话时旧消息立刻消失、新消息还没到：这一段由骨架行担住（2026-12-11），
  // 而不是让页面看起来像被截断/丢了几条（用户反馈：「顶上消息丢失」）。
  const historyReady = useStore((state) =>
    state.activeSessionId ? state.historyLoaded[state.activeSessionId] === true : false,
  );
  // 2026-12-11 用户要求：「进入对话页把加载逻辑去掉」。六态见
  // `lib/transcriptPlaceholder.ts`（T696 §7.1）：有消息 → 直接渲染；没读到 →
  // 骨架；读完了确实为空 → `empty.messages`；T656 离线 → 明确文案；T696 补
  // `failed`（本次读有错因）与 `stalled`（等太久）——两者都停止画骨架条，
  // 只留一行文案 + 重试。判据函数是唯一真相，这里只传参。
  const offline = useStore((state) => state.status === 'error');
  const historyError = useStore((state) =>
    state.activeSessionId ? state.historyError[state.activeSessionId] : undefined,
  );
  const stalled = useStore((state) =>
    state.activeSessionId ? state.firstFrame[state.activeSessionId]?.stalled === true : false,
  );
  const retryFirstFrame = useStore((state) => state.retryFirstFrame);
  const placeholder = transcriptPlaceholder({
    messageCount: messageIds.length,
    historyReady,
    offline,
    failed: Boolean(historyError),
    stalled,
  });
  // Safety net: a conversation opened while the page was hidden never read its
  // first page, and nothing else would retry — ask for it as soon as we can see.
  const visibleNow = useStore((state) => state.visible);
  const ensureHistory = useStore((state) => state.ensureHistory);
  useEffect(() => {
    const id = session?.id;
    if (!id || !visibleNow) return;
    if (useStore.getState().historyLoaded[id]) return;
    void ensureHistory(id);
  }, [session?.id, visibleNow, ensureHistory, historyReady]);

  const history = useStore((state) =>
    state.activeSessionId ? state.history[state.activeSessionId] : undefined,
  );
  const lastSeq = useStore((state) => state.lastSeq);
  const status = useStore((state) => state.status);
  // 2026-12-07: 项目/路径、agent、模型三项从头部搬到 composer 下方（`ContextBar`）。
  // 头部只留标题、状态与操作按钮，避免会话顶部前置信息过多。
  const loadOlder = useStore((state) => state.loadOlder);
  const policyNotices = useStore((state) => state.policyNotices);
  const messageById = useStore((state) => state.messageById);
  const busyNotice = useStore((state) => state.busyNotice);
  const retryBlockedSend = useStore((state) => state.retryBlockedSend);
  const dismissBusy = useStore((state) => state.dismissBusy);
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
  /**
   * 回合态（2026-12-08）：头部那颗停止按钮也必须跟回合走 —— 提交后到
   * `turn.started` 之间会话还是 `idle`，只看 `status` 会让按钮跟着「闪没」。
   */
  const pendingTurn = useStore((state) =>
    state.activeSessionId ? state.pendingTurn[state.activeSessionId] === true : false,
  );
  const sending = useStore((state) =>
    state.activeSessionId ? state.sending[state.activeSessionId] === true : false,
  );
  const renameSession = useStore((state) => state.renameSession);
  const agents = useStore((state) => state.agents);
  /** Contract §35: `sessions.rename` gates the header entry (old daemon → hidden).
   *  ADR-0006: also per this session's agent (unknown agent ⇒ unchanged). */
  const canRename = useStore((state) =>
    Boolean(state.server?.capabilities?.includes('sessions.rename')),
  );
  const sessionCanRename = canRename && hasSessionAgentCap(agents, session, 'sessions.rename');
  /** Part order per message (structural: changes only when parts are added). */
  const partsById = useStore((state) => state.parts);
  /**
   * Part contents. Deliberately read but *not* a grouping dependency: a delta
   * rewrites `partById` on every token, while the grouping only needs types and
   * emptiness (see the memo below).
   */
  const partById = useStore((state) => state.partById);

  // T1284 / EVAL-20261214-002 — the visitor echo notice (App T826 parity).
  // Only a paired guest on an echo session sees it; the host never does, and
  // the line never prints the hidden engine word. Before a prompt it explains
  // the rule, after one it says the message was stored and the host must turn
  // on model replies. Hooks live above the empty-state early return.
  const actorRole = useStore((state) => state.server?.actor_role);
  const connectionMode = useStore((state) => state.connectionMode);
  // T1304: `nini pair --host` keeps actor_role "admin" but effective.source "host".
  const effectiveSource = useStore((state) => state.server?.effective?.source);
  const hasUserMessage = useMemo(
    () => messageIds.some((id) => messageById[id]?.role === 'user'),
    [messageIds, messageById],
  );
  /**
   * T817 / §44: scanned once per message-list change and passed as a prop to
   * every MessageRow (previously each row's selector walked all messages).
   */
  const sessionHasGuest = useMemo(() => {
    for (const mid of messageIds) {
      const row = messageById[mid];
      if (row?.role === 'user' && row.author?.kind === 'guest') return true;
    }
    return false;
  }, [messageIds, messageById]);
  const echoNotice = useMemo(
    () => echoNoticeKey({ session, actorRole, connectionMode, effectiveSource, hasUserMessage }),
    [session, actorRole, connectionMode, effectiveSource, hasUserMessage],
  );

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
   * ADR-0006: an agent without `sessions.subagents` never renders the row
   * (opencode has no subagents at all) — `null` is "no tail block".
   */
  const subagents = useMemo(
    () =>
      hasSessionAgentCap(agents, session, 'sessions.subagents') ? subagentSummaryOf(session) : null,
    [agents, session],
  );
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
      const partIds = partsById[id] ?? EMPTY_IDS;
      entries.push({
        id: message.id,
        role: message.role,
        created_at: message.created_at,
        status: message.status,
        error: message.data?.error ?? null,
        notice: message.data?.notice ?? null,
        // ADR-0007: a steer row is not a turn — it owns no block, but it does
        // end the tool run (the tools above it belong to the turn before).
        // A locally withdrawn steer still breaks the run: the boundary really
        // happened, withdrawing the chip cannot un-happen it.
        steer:
          message.role === 'user' && Boolean(message.data?.steer_of || message.data?.steer_state),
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
  }, [messageIds, messageById, partsById, showSystem, subagents, hasOlder, jobs]);

  /**
   * 2026-12-30：tail 汇总（子代理 / 后台任务）从对话流拆出来。数据与 `group()`
   * 的产出不变，只决定挂载位置：宽屏进 `.chat-tail-rail`（`.chat` 内、在
   * `.chat-scroll` 之外），窄屏回退到 `.chat-scroll-flow` 末尾（原来的位置）。
   */
  const flowBlocks = useMemo(
    () => blocks.filter((block) => block.kind !== 'subagent' && block.kind !== 'background'),
    [blocks],
  );
  const tailBlocks = useMemo(
    () => blocks.filter((block) => block.kind === 'subagent' || block.kind === 'background'),
    [blocks],
  );
  const renderTailBlocks = (blocksToRender: typeof tailBlocks) =>
    blocksToRender.map((block) =>
      block.kind === 'subagent' ? (
        <SubagentRow key={block.key} block={block} />
      ) : (
        <BackgroundRow key={block.key} block={block} />
      ),
    );

  /**
   * ADR-0007 §4.1: a steer's chip hangs under the message it belongs to
   * (`data.steer_of` → the user message that opened the turn), never on a user
   * row of its own. A locally withdrawn steer disappears from here (it still
   * breaks the run in `group()`, which happens upstream of this map).
   *
   * `steerAnchors` (lib/steer.ts) owns the fallback: a legacy row whose
   * `steer_of` is a `turn_…` id, or one whose opener is paged out, hangs under
   * the nearest preceding non-steer user message instead of going invisible;
   * with no such message it is an `orphan` rendered at the transcript tail.
   */
  const steerAnchored = useMemo(() => {
    const rows = [];
    for (const id of messageIds) {
      const message = messageById[id];
      if (!message || steerRetracted?.[id]) continue;
      rows.push(message);
    }
    const anchorable = new Set<string>();
    for (const block of blocks) {
      if (block.kind === 'message') anchorable.add(block.id);
    }
    return steerAnchors(rows, anchorable);
  }, [messageIds, messageById, steerRetracted, blocks]);
  const steerChildren = steerAnchored.children;

  /**
   * `/loop` 转录分隔（设计 §5）：`loop.round` 一条「第 N 轮 · 0→1 · 12s」，
   * 锚在该轮最后一条 assistant 消息**之前**；结束一条「已收工/已停」放尾部。
   * synthetic prompt 不产用户气泡 —— 这里只返回分隔文案，永远没有 role。
   */
  const loopDividers = useMemo(() => {
    const map = new Map<string, string>();
    for (const divider of loopRoundDividers(loopState)) {
      if (divider.messageId) map.set(divider.messageId, divider.text);
    }
    return map;
  }, [loopState]);
  const loopFinish = useMemo(() => loopFinishDivider(loopState), [loopState]);

  /**
   * `/compact` 转录分隔（API §24.4）：会话行带 `{count, at, floor, summary_chars}`，
   * 分隔线只锚在 `floor` 那条消息所在的块上 —— 定位不到（比已加载窗口更早、
   * 或被隐藏）就什么都不画，绝不猜一个位置。
   *
   * 文案里的「折叠 N 条」只来自**本次** `/compact` 的 `dropped_messages`；
   * 冷启动读到的会话行没有这个数，就用无数字的通用文案（`count` 是压缩了几次，
   * 不是几条，绝不拿来充数）。
   */
  const compaction = parseCompaction(session?.compaction);
  const compactionFloor = compaction?.floor ?? null;
  const compactionAnchor = useMemo(
    () => compactionAnchorKey(blocks, compactionFloor),
    [blocks, compactionFloor],
  );
  const compactionText = compaction
    ? t(compactionDivider(compaction).key, compactionDivider(compaction).params)
    : null;

  /**
   * Part id → 推理步序（界面显示 `▸ 推理 N`），以 prop 传给每条消息里的推理块。
   *
   * `reasoningSources` / `reasoningStructureKey` 只读**结构**（消息 id / role /
   * steer 与 part 的 id / type），delta 改写的 `text` 不参与。即使上游在某次
   * 流式事件里换掉了 `messageById` / `partsById` 的引用，只要结构没变，key
   * 就一样，`reasoningSteps` 复用同一张 Map（`useRef` 缓存），所有 `MessageRow`
   * / `PartView` 的 memo 不会因为新 Map 身份被连带重渲染 —— 这是「不断闪烁」
   * 的结构性根因。`partById` 只用来读 `type`（part 创建时确定、永不变化），
   * 所以从 `getState()` 取当前值就够。
   */
  const reasoningSources = useMemo<ReasoningSource[]>(() => {
    const partByIdNow = useStore.getState().partById;
    const sources: ReasoningSource[] = [];
    for (const id of messageIds) {
      const message = messageById[id];
      if (!message) continue;
      const parts: ReasoningPartLike[] = [];
      for (const partId of partsById[id] ?? EMPTY_IDS) {
        const part = partByIdNow[partId];
        if (part) {
          parts.push({ id: part.id, type: part.type });
        }
      }
      sources.push({
        id: message.id,
        role: message.role,
        steer: Boolean(message.data?.steer_of),
        parts,
      });
    }
    return sources;
  }, [messageIds, messageById, partsById]);

  const reasoningStructure = useMemo(
    () => reasoningStructureKey(reasoningSources),
    [reasoningSources],
  );

  const reasoningStepsRef = useRef<{
    structure: string;
    steps: ReadonlyMap<string, number>;
  }>({ structure: '\u0000', steps: new Map() });

  const reasoningSteps = useMemo(() => {
    const cached = reasoningStepsRef.current;
    if (cached.structure === reasoningStructure) return cached.steps;
    const next = {
      structure: reasoningStructure,
      steps: stepMapOf(reasoningSources),
    };
    reasoningStepsRef.current = next;
    return next.steps;
  }, [reasoningStructure, reasoningSources]);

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

  const chatRef = useRef<HTMLElement>(null);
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
  /** T1415：本会话已经自动补过的页数（上限 `MAX_AUTO_FILL_PAGES`）。 */
  const autoFillRef = useRef(0);
  /** T1415：`loadOlder` 返回 0 后本会话停止自动补页（手动点击会清掉）。 */
  const autoFillStopRef = useRef(false);

  const [showJump, setShowJump] = useState(false);
  const [unread, setUnread] = useState(false);
  /**
   * T1415：每次分页请求结束 +1，让「短转录自动补页」的 effect 重新量一次
   * （`pagingRef` 是 ref，不会触发渲染；页落地后内容可能已经填满一屏）。
   */
  const [pagingTick, setPagingTick] = useState(0);
  /**
   * §34: the `at` of the pause banner the user already acted on. Hiding it
   * immediately makes the click feel acknowledged; a failed send puts it back
   * (nothing else would).
   */
  const [dismissedPauseAt, setDismissedPauseAt] = useState<number | null>(null);

  /**
   * 2026-12-25: §23 的授权摘要（「已按「本会话」授权自动放行 …」）是会话级的备注，
   * 不是对话内容，不该占对话行高。宽屏时它被绝对定位进 880px 消息栏左边的空白
   * （见 index.css 的 `.policy-summary`）：这里只负责量「消息栏左侧还剩多少空白」，
   * 写成 `data-policy-float` + `--policy-gutter`。空白放不下一句完整摘要（< 240px，
   * 比如默认 1360 窗口）但还够放短标签时写 `data-policy-float="compact"`（CSS 换成
   * 「bash ×5」，完整一句留在 `title`）；再窄（右侧面板开着 / 手机端）就把属性去掉，
   * 摘要退回原来的流内布局。量 `.msg` 的真实行盒而不是写死断点，消息栏宽度改了、
   * 侧栏开合、字号变大都能自己跟上。
   */
  useEffect(() => {
    const element = scrollerRef.current;
    if (!element) return;
    const measure = () => {
      const row = element.querySelector<HTMLElement>('.msg');
      const style = getComputedStyle(element);
      const left = element.getBoundingClientRect().left + (parseFloat(style.paddingLeft) || 0);
      const gutter = row ? Math.floor(row.getBoundingClientRect().left - left) : 0;
      if (gutter < POLICY_GUTTER_MIN) {
        delete element.dataset.policyFloat;
        element.style.removeProperty('--policy-gutter');
        return;
      }
      element.dataset.policyFloat = gutter < POLICY_GUTTER_COMPACT ? 'compact' : '1';
      element.style.setProperty('--policy-gutter', `${Math.min(gutter - 10, POLICY_GUTTER_MAX)}px`);
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, [session?.id, messageIds.length]);

  /**
   * 2026-12-30：量 `.chat` 里 880px 对话列左边还剩多少空白，决定 tail 汇总
   * （子代理 / 后台任务）是放进左侧 gutter 浮动栏还是回退到转录流内。
   * 观察 `.chat` 与 `.chat-scroll`（侧栏 / 右侧面板开合、窗口缩放都会改它们的
   * 宽度），不用全局窗口宽度猜；量的是真实内容列 `.msg` 的左边缘，
   * 与 policy 摘要的 gutter 测量同一口径。
   */
  const [tailRail, setTailRail] = useState<{ on: boolean; width: number }>({
    on: false,
    width: 0,
  });
  useLayoutEffect(() => {
    if (placeholder !== 'content') {
      setTailRail((current) =>
        current.on || current.width !== 0 ? { on: false, width: 0 } : current,
      );
      return undefined;
    }
    const chat = chatRef.current;
    const scroller = scrollerRef.current;
    if (!chat || !scroller) return undefined;
    const measure = () => {
      const chatRect = chat.getBoundingClientRect();
      const row =
        scroller.querySelector<HTMLElement>('.msg') ??
        scroller.querySelector<HTMLElement>('.tool-run');
      let gutter: number;
      if (row) {
        gutter = Math.floor(row.getBoundingClientRect().left - chatRect.left);
      } else {
        const style = getComputedStyle(scroller);
        const padLeft = parseFloat(style.paddingLeft) || 0;
        const padRight = parseFloat(style.paddingRight) || 0;
        const inner = scroller.clientWidth - padLeft - padRight;
        gutter = Math.floor(padLeft + Math.max(0, (inner - CHAT_COLUMN_MAX_W) / 2));
      }
      const needed = TAIL_RAIL_LEFT + TAIL_RAIL_MIN_W + TAIL_RAIL_GAP;
      const next =
        gutter >= needed
          ? {
              on: true,
              width: Math.min(TAIL_RAIL_MAX_W, gutter - TAIL_RAIL_LEFT - TAIL_RAIL_GAP),
            }
          : { on: false, width: 0 };
      setTailRail((current) =>
        current.on === next.on && current.width === next.width ? current : next,
      );
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(chat);
    observer.observe(scroller);
    return () => observer.disconnect();
  }, [placeholder, session?.id, messageIds.length]);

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
        // The freshly mounted rows still carry estimated heights, so the first
        // assignment does not reach the real bottom; converge while the view is
        // supposed to stay pinned (a user scroll flips `stickRef` and wins).
        settleScroll(
          element,
          () => element.scrollHeight - element.scrollTop - element.clientHeight,
          {
            keepGoing: () => stickRef.current,
            stopWhenSettled: false,
            budget: 30,
          },
        );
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
    // T1415：自动补页按会话计数（换会话重新给最多 3 页的额度）。
    autoFillRef.current = 0;
    autoFillStopRef.current = false;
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
    const drift = () =>
      row.getBoundingClientRect().top - element.getBoundingClientRect().top - anchor.offset;
    element.scrollTop += drift();
    // One correction is not enough: the page that just landed above is still
    // laid out with estimated heights, so the pixels it really occupies only
    // show up a frame or two later (see `settleScroll`).
    settleScroll(element, drift);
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

  // Favorites jump: the store already opened the session and paged back until
  // the id is loaded. Scroll once per click (`nonce`), then flash the row. The
  // ref keeps later message growth from yanking the view back to the target.
  const reveal = useStore((state) => state.reveal);
  const revealNonce = useRef<number | null>(null);
  useEffect(() => {
    if (!reveal || reveal.sessionId !== session?.id) return;
    if (revealNonce.current === reveal.nonce) return;
    const element = scrollerRef.current;
    if (!element) return;
    const escaped =
      typeof CSS !== 'undefined' && typeof CSS.escape === 'function'
        ? CSS.escape(reveal.messageId)
        : reveal.messageId.replace(/["\\]/g, '\\$&');
    const target = element.querySelector<HTMLElement>(`[data-message-id="${escaped}"]`);
    if (!target) return; // older page still loading; messageIds.length retries
    revealNonce.current = reveal.nonce;
    target.scrollIntoView({ block: 'center', behavior: 'smooth' });
    target.classList.add('is-revealed');
    const timer = window.setTimeout(() => target.classList.remove('is-revealed'), 1800);
    return () => {
      window.clearTimeout(timer);
      target.classList.remove('is-revealed');
    };
  }, [reveal, session?.id, messageIds.length]);

  const requestOlder = useCallback(
    async (options?: { force?: boolean; auto?: boolean }): Promise<number> => {
      const id = useStore.getState().activeSessionId;
      const element = scrollerRef.current;
      if (!id || !element || pagingRef.current) return 0;
      // `force` 是显式请求（分页按钮 / 短转录自动补页）：不必等用户先滚动
      // 到过底部（`settledRef`）才放行。
      if (!options?.force && !settledRef.current) return 0;
      const entry = useStore.getState().history[id];
      if (!entry?.hasMore || entry.loading) return 0;
      pagingRef.current = true;
      anchorRef.current = visibleAnchor(element);
      try {
        const added = await loadOlder(id);
        if (added === 0) {
          anchorRef.current = null;
          // T1415：自动补页一页没加到（没有更早的行 / 请求失败）就停在本会话，
          // 赶在 pagingTick 触发的下一次测量之前落标记，避免空转。
          if (options?.auto) autoFillStopRef.current = true;
        }
        return added;
      } finally {
        pagingRef.current = false;
        setPagingTick((tick) => tick + 1);
      }
    },
    [loadOlder],
  );

  /**
   * T1415：内容不足一屏（例如最新一页 99 条工具调用折叠成一行）时，页面
   * 顶部只有「加载更早的消息」按钮和大片空白。这里按会话自动向前补页：
   * 一次一页、补完重新量，填满一屏 / `hasMore=false` / `loadOlder` 返回 0 /
   * 到 `MAX_AUTO_FILL_PAGES` 页就停。补页走 `requestOlder({ force, auto })`：
   * 同样设 `anchorRef`、复用现有锚点恢复；补完 `scrollToTail()` 停在最新
   * 消息（仍不足一屏时 `.chat-scroll-flow` 负责底部对齐，超出一屏就落在
   * tail）。不依赖 `onScroll`，所以不会因为没有滚动条而永不触发。
   */
  useEffect(() => {
    if (!visibleNow) return;
    if (placeholder !== 'content') return;
    const id = session?.id;
    if (!id || messageIds.length === 0) return;
    if (!history?.hasMore || history.loading) return;
    if (pagingRef.current) return;
    if (autoFillStopRef.current) return;
    if (autoFillRef.current >= MAX_AUTO_FILL_PAGES) return;
    const element = scrollerRef.current;
    if (!element || element.clientHeight <= 0) return; // hidden / not laid out
    if (element.scrollHeight > element.clientHeight + AUTO_FILL_SLACK) return; // fills the screen
    autoFillRef.current += 1;
    void (async () => {
      const added = await requestOlder({ force: true, auto: true });
      // 补页期间换了会话：切换 effect 已经重置计数并把视口交给新会话。
      if (sessionRef.current !== id) return;
      if (added === 0) return; // the stop flag is already set inside requestOlder
      // 一页落地后仍停在最新消息：还不足一屏由 flow 压到底，超出一屏落 tail。
      scrollToTail();
    })();
  }, [
    visibleNow,
    placeholder,
    session?.id,
    messageIds.length,
    history?.hasMore,
    history?.loading,
    pagingTick,
    requestOlder,
    scrollToTail,
  ]);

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
  const [continueInFlight, setContinueInFlight] = useState(false);
  /** 同一 flag 的 ref 形态：两次点击之间没有 await，state 来不及生效。 */
  const continueLockRef = useRef(false);
  const continuePaused = useCallback(async () => {
    if (!paused) return;
    // 在途锁：`ref` 同步判定（连点同帧只进一次），`state` 让按钮立刻变灰。
    if (
      !canContinue({ paused: true, inFlight: continueLockRef.current, status: session?.status })
    ) {
      return;
    }
    setContinueInFlight(true);
    try {
      await runContinueOnce(continueLockRef, async () => {
        const { text, options } = continuationSend();
        setDismissedPauseAt(paused.at);
        const outcome = await sendPrompt(text, undefined, options);
        if (outcome === 'failed') setDismissedPauseAt(null);
      });
    } finally {
      // 202 排队会把 status 退回 idle：锁只能靠这里释放，不能靠 status。
      setContinueInFlight(false);
    }
  }, [paused, sendPrompt, session?.status]);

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
        {/* 没有会话也是详情页：没有外壳，返回只能是页面自己的头部。 */}
        {onBack && (
          <header className="chat-head chat-head-empty">
            <ChatBack onBack={onBack} />
          </header>
        )}
        <div className="empty">
          <h2>{t('empty.chat.title')}</h2>
          <p className="muted">{t('empty.chat.body')}</p>
          {/* ADR-0006: no session yet, so the agent pick belongs here too. */}
          <AgentLaunch />
        </div>
        <ComposerDock>
          {/* No session: the card still carries the model chip (the
              new-session default), so `/model`, `/` and Cmd+P stay reachable. */}
          <Composer />
        </ComposerDock>
      </section>
    );
  }

  /** The banner stays up until the user acts on it (or another turn starts). */
  const pauseRecord = paused && dismissedPauseAt !== paused.at ? paused : null;
  /** 回合态运行判定：pending（已提交、回合未宣布）或服务宣布 running。 */
  const turnRunning = turnIsRunning({ pendingTurn, sending, status: session.status });

  return (
    <section className="chat" ref={chatRef}>
      <header className={clsx('chat-head', onBack && 'has-back')}>
        {onBack && <ChatBack onBack={onBack} />}
        <div className="chat-title">
          <div className="chat-title-row">
            <h2>{session.title}</h2>
            {sessionCanRename && (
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
          {/* T1382: the header no longer paints a turn slogan (模型输出中 / 回合进行中);
              the live turn is shown only by the bottom-left running badge. */}
        </div>
        {status === 'reconnecting' && (
          <span className="chat-warning">{t('status.reconnectBanner')}</span>
        )}
        {/* Session-scoped side panels: these used to sit in the global top bar,
            which the user reported as crowded and out of place. */}
        <div className="chat-head-actions">
          {/* T1382: the header Stop button is gone — the composer's filled square
              stays the one stop control. T1376: 进行中的子代理 + 后台任务 live in the
              bottom-left floating entry below (`<RunningTasks />`). */}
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
      {/* T730：本地副本状态条（ADR §8.1）。只在 localStorage 行
          `local_state === 'replicas'` 时出现；`truncated` 是它的第二句。
          没有会话行时（空态）不渲染任何东西。 */}
      <ChatReplicaNotice session={session} />
      <div
        // 换会话时整块重建：旧对话的 DOM 不会在新会话里多留一帧
        // （用户反馈：切换过程中会先看到上一个会话的消息）。
        key={session?.id ?? 'no-session'}
        className="chat-scroll"
        ref={scrollerRef}
        onScroll={onScroll}
        data-loaded={messageIds.length}
        data-has-more={history?.hasMore ? '1' : '0'}
        data-blocks={blocks.length}
      >
        {/* 真实转录（content）在 `.chat-scroll-flow` 里：短转录用
            `margin-top:auto` 把内容顶到 composer dock 上沿（设计意图是停在
            最新消息），长转录时 auto margin 归 0、滚动行为不变。
            skeleton/stalled/failed/offline/empty 占位保持原布局，不进 flow。 */}
        {placeholder === 'skeleton' ? (
          // T696 §8：骨架与真实消息**同构** —— 4 块 A/U 交替、880px 栏宽、14px
          // 段距、无动画。容器不加 padding（内边距复用 `.chat-scroll`），色块静态、
          // 无 shimmer，保证截图/回归稳定。`aria-hidden` 装饰性占位。
          <div
            className="chat-skeleton"
            data-testid="chat-skeleton"
            role="status"
            aria-busy="true"
            aria-label={t('chat.loading')}
          >
            <div
              className="chat-skeleton-block"
              data-role="assistant"
              data-testid="chat-skeleton-block"
              aria-hidden="true"
            >
              <span className="chat-skeleton-role" />
              <div className="chat-skeleton-lines">
                <span className="chat-skeleton-line" style={{ width: '100%' }} />
                <span className="chat-skeleton-line" style={{ width: '86%' }} />
                <span className="chat-skeleton-line" style={{ width: '62%' }} />
              </div>
            </div>
            <div
              className="chat-skeleton-block"
              data-role="user"
              data-testid="chat-skeleton-block"
              aria-hidden="true"
            >
              <div className="chat-skeleton-bubble">
                <span className="chat-skeleton-line" style={{ width: '100%' }} />
                <span className="chat-skeleton-line" style={{ width: '70%' }} />
              </div>
            </div>
            <div
              className="chat-skeleton-block"
              data-role="assistant"
              data-testid="chat-skeleton-block"
              aria-hidden="true"
            >
              <span className="chat-skeleton-role" />
              <div className="chat-skeleton-lines">
                <span className="chat-skeleton-line" style={{ width: '100%' }} />
                <span className="chat-skeleton-line" style={{ width: '94%' }} />
                <span className="chat-skeleton-line" style={{ width: '88%' }} />
                <span className="chat-skeleton-line" style={{ width: '48%' }} />
              </div>
            </div>
            <div
              className="chat-skeleton-block"
              data-role="user"
              data-testid="chat-skeleton-block"
              aria-hidden="true"
            >
              <div className="chat-skeleton-bubble">
                <span className="chat-skeleton-line" style={{ width: '100%' }} />
              </div>
            </div>
          </div>
        ) : placeholder === 'stalled' ? (
          // T696 §7.2：等太久（store 的 4s 计时器到点）—— 停止画骨架条，只留一行
          // 文案 + 重试（一次重试只发 1 个请求）。
          <div className="empty" data-testid="chat-first-frame-stalled">
            <p className="muted">{t('chat.firstFrame.stalled')}</p>
            <button
              type="button"
              className="btn small ghost"
              data-testid="chat-first-frame-retry"
              onClick={() => {
                if (session?.id) void retryFirstFrame(session.id);
              }}
            >
              {t('chat.firstFrame.retry')}
            </button>
          </div>
        ) : placeholder === 'failed' ? (
          // T696 §7.1：本次读有明确错因 —— 失败优先于超时，同样只留文案 + 重试。
          // T730：文案由 `localStateUi.historyFailureText()` 分类后写进
          // `historyError`（`session_missing` / 404 说「已经不在了」，其他错误
          // 仍是中性「加载失败」），页面上不再出现 `…（HTTP 409）`。
          <div className="empty" data-testid="chat-first-frame-failed">
            <p className="muted">{historyError ?? t('chat.firstFrame.failed')}</p>
            <button
              type="button"
              className="btn small ghost"
              data-testid="chat-first-frame-retry"
              onClick={() => {
                if (session?.id) void retryFirstFrame(session.id);
              }}
            >
              {t('chat.firstFrame.retry')}
            </button>
          </div>
        ) : placeholder === 'offline' ? (
          // T656：离线且本地没缓存这段会话 —— 给一句明确的话，而不是一个会一直
          // 转到联网为止的骨架。
          <div className="empty" data-testid="chat-offline-unsynced">
            <p className="muted">{t('chat.offline.unsynced')}</p>
          </div>
        ) : placeholder === 'empty' ? (
          <div className="empty">
            <p className="muted">{t('empty.messages')}</p>
          </div>
        ) : (
          <div className="chat-scroll-flow" data-testid="chat-scroll-flow">
            {history?.hasMore && messageIds.length > 0 && (
              <div className="chat-paging is-top">
                <button
                  type="button"
                  className="btn small ghost"
                  data-testid="chat-load-older"
                  disabled={Boolean(history.loading)}
                  onClick={() => {
                    // 显式点击：「加载更早的消息」是兜底，不受自动补页的 3 页
                    // 上限 / 停止标记限制（清掉停止标记，剩余额度继续可用）。
                    autoFillStopRef.current = false;
                    void requestOlder({ force: true });
                  }}
                >
                  {t(history.loading ? 'empty.history.loading' : 'chat.loadOlder')}
                </button>
              </div>
            )}
            {flowBlocks.map((block) => {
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
              // `/loop`: 分隔线锚在该轮第一条消息之前（run 块用它的第一条 id）。
              const headId =
                block.kind === 'run' ? block.ids[0] : block.kind === 'message' ? block.id : null;
              const loopDivider = headId ? loopDividers.get(headId) : undefined;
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
                  {loopDivider && <LoopDivider text={loopDivider} />}
                  {compactionText && block.key === compactionAnchor && (
                    <div className="compact-divider" data-testid="compact-divider" role="separator">
                      <span>{compactionText}</span>
                    </div>
                  )}
                  {block.kind === 'message' ? (
                    <MessageRow
                      id={block.id}
                      steps={reasoningSteps}
                      steerIds={steerChildren.get(block.id) ?? EMPTY_STEER_IDS}
                      sessionHasGuest={sessionHasGuest}
                    />
                  ) : block.kind === 'system' ? (
                    <SystemRow id={block.id} />
                  ) : block.kind === 'error' ? (
                    <TurnErrorRow id={block.id} />
                  ) : (
                    <ToolRunRow block={block} steps={reasoningSteps} />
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
            })}
            {/* 窄屏 / 没有左侧 gutter 时，tail 汇总回退到转录流末尾（与改动前
                的位置一致；宽屏时它们挂在 `.chat-tail-rail`，不在 flow 里）。
                `.tail-flow` 底部给左下角 RunningTasks 浮标留出高度，避免贴底时
                浮标压在最后一行上。 */}
            {!tailRail.on && tailBlocks.length > 0 && (
              <div className="tail-flow" data-testid="tail-flow">
                {renderTailBlocks(tailBlocks)}
              </div>
            )}
            {unplaced.map((notices) => (
              <PolicySummary key={notices[0]?.turn ?? 'unplaced'} notices={notices} />
            ))}
            {unplacedBreak.map((info, index) => (
              <BreakMark key={`break-tail-${index}`} info={info} />
            ))}
            {loopFinish && <LoopDivider text={loopFinish.text} />}
            {/* §4.1 fallback: a steer with no anchorable message in the loaded
            window still shows its chip — at the tail, never dropped. */}
            {steerAnchored.orphan.map((steerId) => (
              <SteerChipLine key={steerId} messageId={steerId} />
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
        )}
      </div>
      {/* 2026-12-30：tail 汇总的左侧 gutter 浮动栏 —— `.chat` 内、`.chat-scroll`
          之外，绝对定位在内容列左边的空白里，与 880px 对话列不同行、不遮挡消息
          和悬浮输入卡，排在左下角 `RunningTasks` 浮标上方（见 index.css）。
          没有足够空白时 ChatView 把 `tailRail.on` 置 false，改为在 flow 里渲染。 */}
      {placeholder === 'content' && tailRail.on && tailBlocks.length > 0 && (
        <div
          className="chat-tail-rail"
          data-testid="chat-tail-rail"
          data-rail-width={tailRail.width}
          style={{ width: `${tailRail.width}px` }}
        >
          {renderTailBlocks(tailBlocks)}
        </div>
      )}
      {/* One floating band over the transcript: 审批/暂停/队列 banners and the
          composer card. `ComposerDock` publishes the band's height so the
          scroll padding and the floating buttons can clear it. */}
      <ComposerDock>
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
        {/* §34: remaining token / time budget of the current turn + the
          auto-continue switch. Hidden when the daemon does not report the
          budget fields (old service / stub / pure external adapter). */}
        <TurnBudgetBar sessionId={session.id} />
        {/* §34: the turn paused at the auto-continue ceiling. The transcript stays
          as-is; this is the only affordance and it never fires on its own. */}
        {pauseRecord && (
          <div className="checkpoint-turn" role="status" data-checkpoint-exhausted="1">
            <span className="checkpoint-turn-text">{pauseText(pauseRecord)}</span>
            <button
              type="button"
              className="btn checkpoint-continue"
              data-checkpoint-continue="1"
              disabled={
                !canContinue({
                  paused: true,
                  inFlight: continueInFlight,
                  status: session.status,
                })
              }
              onClick={() => void continuePaused()}
            >
              {continueLabel()}
            </button>
          </div>
        )}
        <QuestionDock />
        <QueueBar />
        <EchoNotice notice={echoNotice} />
        <Composer />
      </ComposerDock>

      {/* T1376: bottom-left floating entry (opencode-style). Both halves zero
          → nothing renders; sits above the composer dock, never inside it. */}
      <RunningTasks turnRunning={turnRunning} />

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

/**
 * T1337 — one message's share-link state.
 *
 * `POST /api/share { session_id, message_id }` creates a public read-only link
 * for this message only; `DELETE /api/share/{id}` revokes it. Requests ride the
 * existing host transport (`client.transport.request`) — never TOS / relay
 * directly — and every failure is both shown in the bar and toasted.
 */
function useMessageShare(sessionId: string | null, messageId: string) {
  const client = useStore((state) => state.transport);
  const notify = useStore((state) => state.notify);
  const [link, setLink] = useState<ShareLink | null>(null);
  const [busy, setBusy] = useState<'create' | 'revoke' | null>(null);
  const [error, setError] = useState<string | null>(null);

  const reportError = useCallback(
    (text: string) => {
      setError(text);
      notify(text, 'error');
    },
    [notify],
  );

  const create = useCallback(async () => {
    if (busy !== null || link !== null) return;
    if (!sessionId) {
      reportError(t('share.error.sessionNotFound'));
      return;
    }
    if (!client) {
      reportError(t('share.error.offline'));
      return;
    }
    setBusy('create');
    setError(null);
    try {
      const req = shareCreateRequest(sessionId, messageId);
      const raw = await client.transport.request<unknown>(req.method, req.path, req.body);
      const parsed = parseShareLink(raw);
      if (!parsed) {
        reportError(t('share.error.invalidResponse'));
        return;
      }
      setLink(parsed);
      // 打开公开页本身（接收者看到的那一页）；被弹窗拦截时分享条仍在，
      // 并提示用下面的链接复制打开。
      if (!openSharePage(parsed.url)) notify(t('share.openBlocked'), 'error');
    } catch (err) {
      reportError(shareErrorMessage(err));
    } finally {
      setBusy(null);
    }
  }, [busy, client, link, messageId, notify, reportError, sessionId]);

  const copy = useCallback(async () => {
    if (!link) return;
    const ok = await copyToClipboard(link.url);
    notify(ok ? t('share.copied') : t('share.copyFailed'), ok ? 'success' : 'error');
  }, [link, notify]);

  const revoke = useCallback(async () => {
    if (!link || busy !== null) return;
    if (!client) {
      reportError(t('share.error.offline'));
      return;
    }
    setBusy('revoke');
    setError(null);
    try {
      const req = shareRevokeRequest(link.id);
      await client.transport.request<unknown>(req.method, req.path, req.body);
      setLink(null);
      notify(t('share.revoked'), 'success');
    } catch (err) {
      reportError(t('share.revokeFailed', { message: shareErrorMessage(err) }));
    } finally {
      setBusy(null);
    }
  }, [busy, client, link, notify, reportError]);

  const close = useCallback(() => {
    setLink(null);
    setError(null);
  }, []);

  return { link, busy, error, create, copy, revoke, close };
}

/**
 * 收藏 / 下载 md 两个动作（每个回合的文本结果）。
 *
 * 收藏按消息 id 去重，正文取转录里的 `text` parts 原文；下载在本地生成 Markdown，
 * 不经过服务端。两者都只在有文本的回合出现（工具/推理-only 的回合没有按钮）。
 */
function MessageTurnActions({
  favorite,
  onToggleFavorite,
  onDownload,
}: {
  text: string;
  role: string;
  model: string | null;
  createdAt: string;
  title: string | null;
  sessionId: string | null;
  favorite: boolean;
  onToggleFavorite: () => void;
  onDownload: () => void;
}) {
  useLang();
  const starLabel = t(favorite ? 'favorites.unstar' : 'favorites.star');
  return (
    <span className="msg-turn-actions">
      <button
        type="button"
        className={favorite ? 'icon-btn msg-star is-on' : 'icon-btn msg-star'}
        onClick={onToggleFavorite}
        aria-pressed={favorite}
        aria-label={starLabel}
        title={starLabel}
        data-testid="msg-favorite"
      >
        {favorite ? '★' : '☆'}
      </button>
      <button
        type="button"
        className="icon-btn msg-download"
        onClick={onDownload}
        aria-label={t('favorites.download')}
        title={t('favorites.download')}
        data-testid="msg-download"
      >
        ⤓
      </button>
    </span>
  );
}
