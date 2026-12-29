/**
 * The message composer.
 *
 * Two inline menus live here, both driven by `lib/composerTrigger.ts`:
 *
 *  - `/` at the start of a word → command palette (`/new`, `/model`, …). It is a
 *    *composer* menu, not a separate screen: the draft stays visible and Esc
 *    simply puts it away.
 *  - `@` at the start of a word → workspace file completion fed by
 *    `GET /api/files/search` (150 ms debounce). Enter inserts `@path`; a
 *    directory inserts `@dir/` and immediately re-opens on the new segment.
 *    The same panel lists Skills from `GET /api/skills` under a second group;
 *    a pick inserts `@skill:<name> ` (the service turns that token into this
 *    turn's system append — the wire protocol is untouched). Skills are fetched
 *    lazily, once, the first time `@` opens the panel; a daemon that answers
 *    404 just leaves the file group behind (no toast).
 *
 * The menu is anchored above the textarea (`bottom: 100%`) so it never covers
 * what the user is typing, and every row is a real `<button>` for keyboard and
 * screen-reader parity. `@path` is plain text: the wire protocol is untouched.
 */

import clsx from 'clsx';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { KeyboardEvent as ReactKeyboardEvent, UIEvent as ReactUIEvent } from 'react';

import { hasSessionAgentCap } from '../lib/agentCaps';
import {
  COMPACT_CAPABILITY,
  COMPACT_COMMAND,
  COMPACT_RUNNING_KEY,
  isCompactCommand,
  runCompactCommand,
} from '../lib/compact';
import { COMMANDS, commandSearchText, type CommandId } from '../lib/composerCommands';
import { handleConsoleLogSubmit } from '../lib/consoleLog';
import { composerVisual, showQueueFallbackHint, showSteerHint } from '../lib/composerState';
import {
  applyCompletion,
  fileInsertion,
  findTrigger,
  fuzzyScore,
  type Trigger,
} from '../lib/composerTrigger';
import {
  desktopInvoke,
  isDesktop,
  listenFileDrop,
  pickFiles,
  pickImageFiles,
  readClipboardImage,
  readImageFiles,
} from '../lib/desktop';
import { t } from '../lib/i18n';
import { turnIsRunning } from '../lib/pendingTurn';
import { isStopCommand, runStopCommand } from '../lib/slashStop';
import {
  resolveComposerEnter,
  resolveComposerStop,
  supportsSteer,
  type Delivery,
} from '../lib/steer';
import {
  SKILL_PAGE,
  normalizeSkills,
  pageSkills,
  rankSkills,
  skillDetail,
  skillInsertion,
  skillQuery,
  skillSourceLabel,
  type SkillHit,
} from '../lib/skillsMenu';
import {
  IMAGE_ACCEPT,
  MAX_DIRECT_IMAGES,
  MAX_RELAY_IMAGES,
  UPLOAD_ERROR_MESSAGE,
  buildDirectAttachment,
  buildRelayAttachment,
  canSendPrompt,
  fileFromDesktopImage,
  formatBytes,
  isImageMime,
  normalizeImageMime,
  readFileAsBase64,
  splitImagePaths,
  uploadImageDirect,
  validateImageFile,
  type DesktopImagePayload,
  type PromptAttachment,
  type UploadErrorCode,
  type UploadMode,
} from '../lib/upload';
import { useLang } from '../lib/useLang';
import { useStore } from '../store/useStore';
import { ContextBar } from './ContextBar';

/** One staged attachment chip: preview + upload state + the prompt object. */
interface PendingAttachment {
  key: string;
  name: string;
  mime: string;
  size: number;
  file: File;
  /** Object URL for the chip thumbnail (revoked on remove/send/unmount). */
  preview: string;
  status: 'uploading' | 'ready' | 'error';
  errorKey?: string;
  attachment?: PromptAttachment;
}

/** One validated candidate before a chip is staged. */
interface IncomingImage {
  name: string;
  mime: string;
  size: number;
  /** Built only after the size/count rules accept the candidate. */
  file: () => File;
}

let attachmentSeq = 0;

/** Images hidden inside a paste/drop ClipboardData/DataTransfer. */
function transferImages(data: DataTransfer | null | undefined): File[] {
  if (!data) return [];
  const out: File[] = [];
  const seen = new Set<string>();
  const push = (file: File | null) => {
    if (!file) return;
    if (!isImageMime(normalizeImageMime(file.name, file.type))) return;
    const stamp = `${file.name}:${file.size}:${file.lastModified}`;
    if (seen.has(stamp)) return;
    seen.add(stamp);
    out.push(file);
  };
  if (data.items)
    for (const item of Array.from(data.items)) if (item.kind === 'file') push(item.getAsFile());
  if (out.length === 0 && data.files) for (const file of Array.from(data.files)) push(file);
  return out;
}

interface FileHit {
  path: string;
  kind: 'file' | 'dir';
  size?: number;
  mtime?: number;
}

interface MenuRowBase {
  key: string;
  label: string;
  detail?: string;
  icon?: string;
}

type MenuRow =
  | (MenuRowBase & { kind: 'command'; command: CommandId })
  | (MenuRowBase & { kind: 'file'; file: FileHit })
  | (MenuRowBase & { kind: 'skill'; skill: SkillHit })
  | (MenuRowBase & { kind: 'hint' });

/** One titled block inside the `@` panel (`文件` / `Skills`). */
interface MenuSection {
  key: string;
  /** Header text; dropped for a lone file group (the old header-less look). */
  label?: string;
  rows: MenuRow[];
}

const FILE_LIMIT = 20;
const DEBOUNCE_MS = 150;

/** Small, monochrome glyph per file type — no emoji, archive-style. */
function fileGlyph(hit: FileHit): string {
  if (hit.kind === 'dir') return '▤';
  const name = hit.path.split('/').pop() ?? hit.path;
  const ext = name.includes('.') ? name.split('.').pop()?.toLowerCase() : '';
  if (
    ['ts', 'tsx', 'js', 'jsx', 'py', 'go', 'rs', 'java', 'rb', 'c', 'cpp', 'sh'].includes(ext ?? '')
  )
    return '‹›';
  if (['md', 'mdx', 'txt'].includes(ext ?? '')) return '¶';
  if (ext === 'json' || ext === 'yaml' || ext === 'yml' || ext === 'toml') return '{}';
  if (['png', 'jpg', 'jpeg', 'gif', 'svg', 'webp'].includes(ext ?? '')) return '▧';
  return '·';
}

/* ------------------------------------------------ 组词 / 外部写入互斥（缺陷 A）
 * 2026-12-10：库内 `msg_001a25dfccaaec88b182b` 的正文是
 * 「仓库是sitin-next仓库是sitin-next」（26 字，13×2，无分隔），而该条消息只有
 * 1 个 `message.created` + 1 个 `part.updated` —— 说明**发送前输入框里就已经
 * 重复了**，不是发送链路重放。
 *
 * 根因：受控 textarea（`value={text}`）在拼音组词期间被外部 `setText` 改写了
 * `value`（`draftRefill` / `insertPaths` / 发送失败回填三处），WebKit 随后把
 * 同一段组词再提交一次；旧 `onCompositionEnd` 又无条件回写 DOM 值，再补一次。
 *
 * 这里的判定全部是纯函数，组件只接线；`scripts/composer-composition.test.mjs`
 * 截取两个 marker 之间的源码单独编译后断言（node 不解析 `.tsx` 的 JSX）。
 * 这段里不许出现 JSX / import / 组件状态。
 */
// @pure:composition:start
export interface DeferredWrite {
  /** 现在就该写进 state 的草稿。 */
  text: string;
  /** 组词结束后要补写的内容；`null` = 没有排队。 */
  pending: string | null;
  /** 是否立刻生效（`false` = 已排队，UI 必须保持旧值）。 */
  applied: boolean;
}

export interface CompositionEnd {
  /** 需要写入 state 的草稿；`null` = 不动（不产生一次多余的 setText）。 */
  text: string | null;
  /** `compositionend` 一定把队列清空。 */
  pending: null;
  /** 这次写入的来源；`null` = 没有写入。 */
  source: 'pending' | 'dom' | null;
}

/**
 * 外部写入（`draftRefill` / `insertPaths` / 发送失败回填）。
 *
 * 组词中一律排队：直接 `setText` 会在 IME 提交前改掉 `value`，WebKit 会把同一段
 * 话再提交一次。多次写入**后者覆盖前者** —— 草稿只有一份，最后表达的那次才是
 * 用户意图；按顺序叠加反而会把 `@a` / `@b` 拼成谁都没要求的草稿。
 */
export function applyExternalWrite(args: {
  state: string;
  composing: boolean;
  pending: string | null;
  next: string;
}): DeferredWrite {
  if (args.composing) return { text: args.state, pending: args.next, applied: false };
  // 不在组词中：立刻生效，并丢掉任何过期队列（新写入比旧队列新）。
  return { text: args.next, pending: null, applied: true };
}

/**
 * `compositionend`：先补写队列，再决定要不要把 DOM 值同步回 state。
 *
 * - 有排队写入：**以队列为准，且不回写 DOM**。DOM 里只有刚提交的组词，回写会
 *   吞掉排队插入的文件路径 / 回填草稿；两者拼接则会直接制造重复。
 * - 没有排队且 `domValue === state`：什么都不做 —— 旧实现无条件回写，等于对同一
 *   段文字再 `setText` 一次，这正是重复提交的触发点。
 * - 其余（用户删字 / 粘贴等改变了 DOM）：回写一次。
 */
export function finishComposition(args: {
  domValue: string;
  state: string;
  pending: string | null;
}): CompositionEnd {
  if (args.pending !== null) return { text: args.pending, pending: null, source: 'pending' };
  if (args.domValue !== args.state) return { text: args.domValue, pending: null, source: 'dom' };
  return { text: null, pending: null, source: null };
}
// @pure:composition:end

export function Composer() {
  const session = useStore((state) =>
    state.activeSessionId ? state.sessions[state.activeSessionId] : undefined,
  );
  const sending = useStore((state) =>
    state.activeSessionId ? state.sending[state.activeSessionId] === true : false,
  );
  /**
   * 回合态（2026-12-08）：提交成功后 `sending` 立刻 false，而 `turn.started` 还要
   * 晚到几百毫秒 —— 中间这段由 `pendingTurn` 接力，否则停止按钮会「闪没」。
   */
  const pendingTurn = useStore((state) =>
    state.activeSessionId ? state.pendingTurn[state.activeSessionId] === true : false,
  );
  const connected = useStore((state) => state.status === 'connected');
  const offlineMode = useStore((state) => state.offline);
  const client = useStore((state) => state.transport);
  const mode = useStore((state) => state.mode);
  const connectionMode = useStore((state) => state.connectionMode);
  const uploadBaseUrl = useStore((state) => state.uploadBaseUrl);
  const uploadToken = useStore((state) => state.uploadToken);
  const sendPrompt = useStore((state) => state.sendPrompt);
  const newSession = useStore((state) => state.newSession);
  const notify = useStore((state) => state.notify);
  const abort = useStore((state) => state.abort);
  const compactSession = useStore((state) => state.compactSession);
  const refreshSessionSnapshot = useStore((state) => state.refreshSessionSnapshot);
  /** `prompt.steer` gates every new key/Stop/break behaviour (§5). */
  const capabilities = useStore((state) => state.server?.capabilities);
  /**
   * ADR-0006: the daemon union is not this conversation's agent. `steer` and
   * `queue` are re-read **per session** from `/api/agents` (unknown ⇒ on).
   */
  const agents = useStore((state) => state.agents);
  /** The daemon can steer at all (older daemons cannot, and their Enter is a send). */
  const daemonSteer = supportsSteer(capabilities);
  const steerOn = daemonSteer && hasSessionAgentCap(agents, session, 'prompt.steer');
  const queueOn = hasSessionAgentCap(agents, session, 'prompt.queue');
  /**
   * `/compact` (API §24): the daemon advertises `context.compact` only when an
   * engine that owns its stored transcript is connected. A missing bit is an
   * older daemon — the command answers "not supported" without a request.
   */
  const compactSupported = Array.isArray(capabilities) && capabilities.includes(COMPACT_CAPABILITY);
  /** Menu copy (group titles, hints) is `t()`-built inside a memo: re-render
   *  and re-compute when the language flips. */
  const lang = useLang();

  const [text, setText] = useState('');
  /**
   * `text` 的同步镜像。`compositionend` 与外部写入的判定都发生在下一次 render
   * 之前，闭包里的 `text` 已经过期，必须读 ref。
   */
  const textRef = useRef(text);
  /** 组词期间收到的外部写入，`compositionend` 之后再补写（见 finishComposition）。 */
  const pendingWriteRef = useRef<string | null>(null);

  /** 草稿的唯一写入口：state 与 ref 一起走，两者不会在事件之间错开。 */
  const writeText = useCallback((next: string) => {
    textRef.current = next;
    setText(next);
  }, []);

  /**
   * `/compact` 在跑（模型调用 + 快照刷新期间）。与回合运行态共用同一套 running
   * 视觉（呼吸的 indigo 边），只是不出现 Stop 按钮 —— 这里没有一个回合可停。
   */
  const [compacting, setCompacting] = useState(false);
  const compactingRef = useRef(false);
  const [trigger, setTrigger] = useState<Trigger | null>(null);
  const [active, setActive] = useState(0);
  /** Which page of the skills list is on screen; reset when the query changes. */
  const [skillPage, setSkillPage] = useState(0);
  /** A wheel gesture fires many `scroll` events — load at most one page each. */
  const scrollLoadRef = useRef(false);
  /** Last observed menu scrollTop, to tell "wheel down" from "list shrank". */
  const lastScrollTopRef = useRef(0);
  const menuRef = useRef<HTMLDivElement | null>(null);
  /** Esc closed the menu for this trigger run; typing re-arms it. */
  const [suppressed, setSuppressed] = useState(false);
  /** Same flag as a ref: `keyup` fires before React commits the state update. */
  const suppressedRef = useRef(false);
  const [hits, setHits] = useState<FileHit[]>([]);
  const [searching, setSearching] = useState(false);
  const [searchError, setSearchError] = useState(false);
  /** `null` until the first `@` triggered the one-shot fetch; `[]` = none installed. */
  const [skills, setSkills] = useState<SkillHit[] | null>(null);
  const [skillsFailed, setSkillsFailed] = useState(false);
  const [attachments, setAttachments] = useState<PendingAttachment[]>([]);
  /** `:focus-within` mirrored into React so the label can say `输入中`. */
  const [focused, setFocused] = useState(false);
  /** IME composing: a half-typed pinyin buffer must never open the menu. */
  const composingRef = useRef(false);

  /**
   * 外部写入（store 回填 / Finder 插入 / 发送失败回填）：组词期间只排队，绝不
   * 在 IME 提交前改 `value`。返回 `true` = 已经生效，调用方可以立刻移光标。
   */
  const writeExternal = useCallback(
    (next: string): boolean => {
      const outcome = applyExternalWrite({
        state: textRef.current,
        composing: composingRef.current,
        pending: pendingWriteRef.current,
        next,
      });
      pendingWriteRef.current = outcome.pending;
      if (!outcome.applied) return false;
      writeText(outcome.text);
      return true;
    },
    [writeText],
  );

  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const rootRef = useRef<HTMLDivElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  /** Mirror of `attachments` so a batch validation sees the real slot count. */
  const attachmentsRef = useRef<PendingAttachment[]>([]);
  const requestSeq = useRef(0);
  /** `/api/skills` is fetched at most once per composer mount. */
  const skillsRequested = useRef(false);

  /** Demo mode has no service to upload to. */
  const mock = mode === 'mock';
  const uploadMode: UploadMode = connectionMode === 'relay' ? 'relay' : 'direct';
  const maxImages = uploadMode === 'relay' ? MAX_RELAY_IMAGES : MAX_DIRECT_IMAGES;

  const commitAttachments = useCallback((next: PendingAttachment[]) => {
    attachmentsRef.current = next;
    setAttachments(next);
  }, []);

  // Publish the composer's height as `--composer-h` so the phone bottom sheet
  // (permission card) and the floating panel dock can sit exactly above it
  // instead of guessing a magic number. The **bottom margin** counts: it holds
  // the page's breathing room + `env(safe-area-inset-bottom)`, and a sheet that
  // ignored it would be pushed off-screen by exactly that much.
  //
  // 2026-12-07: the context row lives inside this card now, so its height is
  // part of `--composer-h`; the whole bottom band (queue strip + banners + card)
  // is measured by `ComposerDock` as `--composer-dock-h`, which is what the
  // overlay-aware consumers use.
  useEffect(() => {
    const element = rootRef.current;
    if (!element) return;
    const publish = () => {
      const height = element.getBoundingClientRect().height;
      const margin = Number.parseFloat(window.getComputedStyle(element).marginBottom) || 0;
      document.documentElement.style.setProperty('--composer-h', `${Math.ceil(height + margin)}px`);
    };
    publish();
    const observer = new ResizeObserver(publish);
    observer.observe(element);
    // A resize that only changes the margin (safe-area / breakpoint) still has
    // to be picked up: `ResizeObserver` reports content boxes, not margins.
    window.addEventListener('resize', publish);
    return () => {
      observer.disconnect();
      window.removeEventListener('resize', publish);
    };
  }, []);

  const running = turnIsRunning({ pendingTurn, sending, status: session?.status });
  const readyAttachments = attachments.flatMap((item) =>
    item.status === 'ready' && item.attachment ? [item.attachment] : [],
  );
  const uploadingAttachment = attachments.some((item) => item.status === 'uploading');
  // An image-only turn is valid; uploads in flight block send because clearing
  // the chips would orphan the request the user cannot retry. A *running* turn
  // no longer blocks send: the prompt is queued (§28) instead of refused.
  const canSend =
    Boolean(session) &&
    connected &&
    !sending &&
    !uploadingAttachment &&
    !compacting &&
    canSendPrompt(text, readyAttachments);

  // One weight ladder for all three clients (`docs/brand/COMPOSER.md`).
  const hasDraft = text.trim().length > 0 || attachments.length > 0;
  const offline = !session || !connected;
  const visual = composerVisual({
    offline,
    // `/compact` reuses the running weight (breathing indigo edge) instead of
    // inventing a second busy look; only the Stop square is withheld below.
    running: running || compacting,
    hasText: hasDraft,
    focused,
    sendable: canSend,
  });
  /** A turn in flight offers stop; a draft offers send. Never two filled squares. */
  const showStop = visual.primary === 'stop' && !compacting;

  // ---------------------------------------------------------------- triggers
  const syncTrigger = useCallback((value: string, caret: number) => {
    setTrigger(findTrigger(value, caret));
  }, []);

  const setMenuSuppressed = useCallback((value: boolean) => {
    suppressedRef.current = value;
    setSuppressed(value);
  }, []);

  const onChange = (value: string, caret: number) => {
    // 组词中的中间态也必须跟上（受控组件），但它不是「外部写入」，因此不排队。
    writeText(value);
    // A pinyin buffer can contain `@` (`@` is typed by shift+2 on some IMEs);
    // the panel must stay shut until the composition commits.
    if (composingRef.current) {
      setTrigger(null);
      return;
    }
    setMenuSuppressed(false);
    syncTrigger(value, caret);
  };

  /** Caret moved without typing (arrows, click): follow the new position. */
  const onCaretMove = () => {
    const element = textareaRef.current;
    if (!element || suppressedRef.current || composingRef.current) return;
    syncTrigger(element.value, element.selectionStart ?? element.value.length);
  };

  // Skills paging: rank the *whole* registry for the current needle, then paint
  // every page loaded so far (`page` is how many pages have been appended). The
  // footer numbers come from the single-page slice. `null` means "not a skills
  // list" (loading / failed / empty) — the hint rows below answer those.
  const skillPaging = useMemo(() => {
    if (!trigger || trigger.kind !== 'at') return null;
    if (skillsFailed || skills === null || skills.length === 0) return null;
    const mode = skillQuery(trigger.query);
    const ranked = rankSkills(skills, mode.needle);
    const page = pageSkills(ranked, skillPage, SKILL_PAGE);
    // Append semantics: rows appended stay on screen, so the list grows 10 at a
    // time (never replaced), matching the "keep scrolling" footer.
    const shown = ranked.slice(0, page.offset + page.items.length);
    return { page, shown };
  }, [trigger, skills, skillsFailed, skillPage]);

  // Menu rows: commands are filtered locally, files come from the service and
  // skills from the lazily-fetched registry. `@` renders them as titled groups.
  const sections = useMemo<MenuSection[]>(() => {
    if (!trigger) return [];
    if (trigger.kind === 'slash') {
      const matched = COMMANDS.map((command) => ({
        command,
        score: fuzzyScore(trigger.query, commandSearchText(command, t(command.descriptionKey))),
      }))
        .filter((entry) => entry.score !== null)
        .sort((a, b) => (a.score ?? 0) - (b.score ?? 0))
        .map((entry) => ({
          key: `cmd:${entry.command.id}`,
          kind: 'command' as const,
          label: entry.command.insert,
          detail: t(entry.command.descriptionKey),
          command: entry.command.id,
        }));
      if (matched.length > 0) return [{ key: 'commands', rows: matched }];
      return [
        {
          key: 'commands',
          rows: [
            {
              key: 'hint:unknown',
              kind: 'hint',
              label: t('composer.menu.unknown', { name: trigger.query }),
              detail: t('composer.menu.unknownHint'),
            },
          ],
        },
      ];
    }

    const mode = skillQuery(trigger.query);
    const query = trigger.query.trim();

    const fileRows: MenuRow[] = (() => {
      if (query.length === 0) {
        return [{ key: 'hint:type', kind: 'hint', label: t('composer.menu.filesHint') }];
      }
      if (searching) {
        return [{ key: 'hint:loading', kind: 'hint', label: t('composer.menu.searching') }];
      }
      if (searchError) {
        return [{ key: 'hint:error', kind: 'hint', label: t('composer.menu.searchFailed') }];
      }
      if (hits.length === 0) {
        return [{ key: 'hint:none', kind: 'hint', label: t('composer.menu.noFiles') }];
      }
      return hits.map((hit) => ({
        key: `file:${hit.path}`,
        kind: 'file' as const,
        label: hit.path,
        icon: fileGlyph(hit),
        detail: hit.kind === 'dir' ? t('composer.menu.dirTag') : undefined,
        file: hit,
      }));
    })();

    const skillRows: MenuRow[] = (() => {
      // A failed / still-running fetch is silent in the mixed view: the file
      // group already answers, and toasting would fire on every `@`.
      if (skillsFailed) {
        return mode.skillsOnly
          ? [{ key: 'hint:skills-failed', kind: 'hint', label: t('composer.skills.unavailable') }]
          : [];
      }
      if (skills === null) {
        return mode.skillsOnly
          ? [{ key: 'hint:skills-loading', kind: 'hint', label: t('composer.skills.loading') }]
          : [];
      }
      if (skills.length === 0) {
        return [{ key: 'hint:skills-empty', kind: 'hint', label: t('composer.skills.empty') }];
      }
      const matched = skillPaging?.shown ?? [];
      if (matched.length === 0) {
        return mode.skillsOnly
          ? [{ key: 'hint:skills-none', kind: 'hint', label: t('composer.skills.noMatch') }]
          : [];
      }
      return matched.map((skill) => ({
        key: `skill:${skill.name}`,
        kind: 'skill' as const,
        label: skill.name,
        icon: '◆',
        detail: skillDetail(skill, t('composer.skills.noDescription')),
        skill,
      }));
    })();

    const out: MenuSection[] = [];
    if (!mode.skillsOnly) {
      out.push({ key: 'files', label: t('composer.menu.groupFiles'), rows: fileRows });
    }
    if (skillRows.length > 0) {
      out.push({ key: 'skills', label: t('composer.menu.groupSkills'), rows: skillRows });
    }
    // The lone file group keeps the old header-less look; a Skills list always
    // says so (that is the new thing in the panel).
    return out.length < 2 && out[0]?.key === 'files'
      ? out.map((section) => ({ ...section, label: undefined }))
      : out;
  }, [trigger, hits, searching, searchError, skills, skillsFailed, skillPaging, lang]);

  /** Flat, selectable-in-order view (group headers are not rows). */
  const rows = useMemo(() => sections.flatMap((section) => section.rows), [sections]);

  // A new trigger (typing, or clicking into another `@`) restarts the cursor
  // and rewinds skills paging: `@` → `@sk` → `@skill:xxx` always starts at 1.
  useEffect(() => {
    setActive(0);
    setSkillPage(0);
    // A new query starts at the top of a fresh page (and stops a shrink from
    // looking like "scrolled to the bottom" — see `onMenuScroll`).
    if (menuRef.current) menuRef.current.scrollTop = 0;
    lastScrollTopRef.current = 0;
  }, [trigger?.kind, trigger?.start, trigger?.query]);

  const menuOpen = trigger !== null && !suppressed && rows.length > 0;
  /** Rows can shrink under the cursor (typing); clamp instead of going blank. */
  const activeIndex = rows.length === 0 ? 0 : Math.min(active, rows.length - 1);

  // Where the Skills group begins in the flat `rows` array. Appending a page
  // leaves that start fixed, so the first new row is `start + shown`.
  const skillSectionStart = useMemo(() => {
    const index = sections.findIndex((section) => section.key === 'skills');
    if (index < 0) return -1;
    return sections.slice(0, index).reduce((total, section) => total + section.rows.length, 0);
  }, [sections]);

  /**
   * Append the next skills page and move the highlight onto its first row.
   * The keyboard (↓ on the last row) and the wheel (scrolled to the bottom)
   * both call this — `skillPage` is the single source of truth for what is
   * painted, so the two triggers can never double-append.
   */
  const loadMoreSkills = useCallback(() => {
    if (!skillPaging?.page.hasMore) return;
    const firstNew =
      skillSectionStart >= 0 ? skillSectionStart + skillPaging.shown.length : rows.length;
    setSkillPage((page) => page + 1);
    setActive(firstNew);
  }, [skillPaging, skillSectionStart, rows.length]);

  /** Wheel / trackpad reached the bottom of the painted pages. */
  const onMenuScroll = (event: ReactUIEvent<HTMLDivElement>) => {
    const el = event.currentTarget;
    const previous = lastScrollTopRef.current;
    lastScrollTopRef.current = el.scrollTop;
    // Scrolling *up* (or a shrinking list clamping scrollTop) is not a request
    // for more rows — only a downward wheel that reaches the bottom is.
    if (el.scrollTop < previous) return;
    if (!skillPaging?.page.hasMore || scrollLoadRef.current) return;
    if (el.scrollHeight - el.scrollTop - el.clientHeight < 4) {
      // The next append grows the list; ignore the rest of this gesture's
      // scroll flood until React has re-rendered the new rows.
      scrollLoadRef.current = true;
      loadMoreSkills();
    }
  };

  // Re-arm the wheel once the appended rows are on screen (`rows.length` grows).
  useEffect(() => {
    scrollLoadRef.current = false;
  }, [rows.length]);

  // Skills: one lazy fetch the first time `@` opens the panel. A daemon that
  // predates `/api/skills` degrades to files only — no retry, no toast.
  useEffect(() => {
    if (trigger?.kind !== 'at' || skillsRequested.current || !client) return;
    skillsRequested.current = true;
    void (async () => {
      try {
        const body = await client.transport.request<{ items: unknown }>(
          'GET',
          '/api/skills',
          undefined,
          { cache: false },
        );
        setSkills(normalizeSkills(body?.items));
      } catch {
        setSkillsFailed(true);
        setSkills([]);
      }
    })();
  }, [trigger?.kind, client]);

  // 150 ms debounce; responses that lost the race are dropped by sequence.
  useEffect(() => {
    if (!trigger || trigger.kind !== 'at' || suppressed) return;
    const query = trigger.query.trim();
    // `@sk` / `@skill:` asked for skills alone — do not spend a file search.
    if (skillQuery(trigger.query).skillsOnly) {
      setHits([]);
      setSearching(false);
      setSearchError(false);
      return;
    }
    if (!query || !client) {
      setHits([]);
      setSearching(false);
      return;
    }
    setSearching(true);
    setSearchError(false);
    const seq = (requestSeq.current += 1);
    const timer = window.setTimeout(() => {
      void (async () => {
        try {
          const body = await client.transport.request<{ items: FileHit[] }>(
            'GET',
            `/api/files/search?q=${encodeURIComponent(query)}&limit=${FILE_LIMIT}`,
            undefined,
            { cache: false },
          );
          if (seq !== requestSeq.current) return;
          setHits(Array.isArray(body?.items) ? body.items.slice(0, FILE_LIMIT) : []);
          setSearching(false);
        } catch {
          if (seq !== requestSeq.current) return;
          setSearchError(true);
          setSearching(false);
        }
      })();
    }, DEBOUNCE_MS);
    return () => window.clearTimeout(timer);
  }, [trigger, suppressed, client]);

  // ---------------------------------------------------------------- actions
  const focusEnd = (caret?: number) => {
    window.requestAnimationFrame(() => {
      const element = textareaRef.current;
      if (!element) return;
      element.focus();
      if (caret !== undefined) element.setSelectionRange(caret, caret);
    });
  };

  const closeMenu = () => {
    setMenuSuppressed(true);
  };

  const insertFile = (hit: FileHit) => {
    const element = textareaRef.current;
    const caret = element?.selectionStart ?? text.length;
    const live = findTrigger(text, caret) ?? trigger;
    if (!live) return;
    const insertion = fileInsertion(hit.path, hit.kind, live.start === 0);
    const next = applyCompletion(text, caret, live, insertion);
    writeText(next.text);
    // A directory keeps the menu alive on the new segment (`@src/`); a file
    // closes it so the next Enter sends the prompt.
    setMenuSuppressed(hit.kind !== 'dir');
    focusEnd(next.caret);
    if (hit.kind === 'dir') setTrigger(findTrigger(next.text, next.caret));
  };

  /**
   * A skill pick inserts `@skill:<name> ` and closes the panel. The service
   * (not this composer) expands the token into a turn-scoped system append, so
   * the draft is plain text all the way to `POST /prompt`.
   */
  const insertSkill = (skill: SkillHit) => {
    const element = textareaRef.current;
    const caret = element?.selectionStart ?? text.length;
    const live = findTrigger(text, caret) ?? trigger;
    if (!live) return;
    const next = applyCompletion(text, caret, live, skillInsertion(skill.name));
    writeText(next.text);
    setMenuSuppressed(true);
    setTrigger(null);
    focusEnd(next.caret);
  };

  const runCommand = (id: CommandId) => {
    writeText('');
    setTrigger(null);
    setMenuSuppressed(true);
    switch (id) {
      case 'new':
        void newSession();
        break;
      case 'sessions':
        window.dispatchEvent(new CustomEvent('nini:open-sessions'));
        break;
      case 'model':
        window.dispatchEvent(new CustomEvent('nini:open-model'));
        break;
      case 'stop':
        // 回合态：有回合在跑才 abort（store 现有动作，不新写请求）；空闲只给一条
        // 中性 info，不发请求、不报错。`silent` 只是让 store 不再自己弹第二条
        // toast —— 线上语义（POST …/abort + 清 FIFO）完全不变。
        void runStopCommand({
          running,
          abort: () => abort({ silent: true }),
          notify: (_notice, key) => notify(t(key), 'info'),
        });
        break;
      case 'compact':
        // Palette pick == typing it: the same guarded path, no prompt send.
        // The draft may still be the half-typed trigger (`/com`) — a palette
        // pick means "run the command", so fall back to the bare `/compact`.
        void submitCompact(isCompactCommand(text) ? text : COMPACT_COMMAND);
        break;
      case 'files':
        window.dispatchEvent(new CustomEvent('nini:open-panel', { detail: 'files' }));
        break;
      case 'terminal':
        window.dispatchEvent(new CustomEvent('nini:open-panel', { detail: 'terminal' }));
        break;
      case 'theme':
        // Opens the top-bar appearance menu (three radio options); choosing a
        // row goes through the same `applyTheme` used by the cycle button.
        // The menu takes focus, so do not bounce focus back to the textarea.
        window.dispatchEvent(new CustomEvent('nini:open-appearance'));
        return;
      case 'clear':
        break;
      case 'consolelog':
        window.dispatchEvent(new CustomEvent('nini:toggle-console-log'));
        break;
      case 'help':
        notify(t('composer.help.body'));
        break;
      case 'mcp':
        notify(t('composer.notice.mcp'));
        break;
      case 'import':
        // The desktop shell can read opencode.db; the browser cannot. Prefer
        // the native Import window and only fall back to the notice.
        if (isDesktop()) {
          void desktopInvoke('nini_desktop_open_import').catch(() =>
            notify(t('composer.notice.import')),
          );
          return;
        }
        notify(t('composer.notice.import'));
        break;
    }
    focusEnd();
  };

  const acceptRow = (row: MenuRow | undefined) => {
    if (!row) return;
    if (row.kind === 'file' && row.file) {
      insertFile(row.file);
      return;
    }
    if (row.kind === 'command' && row.command) {
      runCommand(row.command);
      return;
    }
    if (row.kind === 'skill' && row.skill) {
      insertSkill(row.skill);
      return;
    }
  };

  /** Tab completes the command *name* into the draft, without executing. */
  const completeRow = (row: MenuRow | undefined) => {
    if (!row) return;
    if (row.kind === 'file' && row.file) {
      insertFile(row.file);
      return;
    }
    if (row.kind === 'skill' && row.skill) {
      insertSkill(row.skill);
      return;
    }
    if (row.kind === 'command' && trigger) {
      const next = applyCompletion(
        text,
        textareaRef.current?.selectionStart ?? text.length,
        trigger,
        row.label,
      );
      writeText(next.text);
      setMenuSuppressed(false);
      focusEnd(next.caret);
      setTrigger({ ...trigger, query: row.label.slice(1), start: trigger.start });
    }
  };

  const unknownCommand = () => {
    const name = trigger?.query ?? '';
    closeMenu();
    notify(t('composer.menu.unknown', { name: `/${name}` }), 'error');
    focusEnd();
  };

  // ------------------------------------------------------------- attachments
  const patchAttachment = useCallback(
    (key: string, patch: Partial<PendingAttachment>) => {
      commitAttachments(
        attachmentsRef.current.map((item) => (item.key === key ? { ...item, ...patch } : item)),
      );
    },
    [commitAttachments],
  );

  const removeAttachment = useCallback(
    (key: string) => {
      const target = attachmentsRef.current.find((item) => item.key === key);
      if (target) URL.revokeObjectURL(target.preview);
      commitAttachments(attachmentsRef.current.filter((item) => item.key !== key));
    },
    [commitAttachments],
  );

  const clearAttachments = useCallback(() => {
    for (const item of attachmentsRef.current) URL.revokeObjectURL(item.preview);
    commitAttachments([]);
  }, [commitAttachments]);

  /** Direct mode posts raw bytes; relay mode inlines base64 (≤1.5 MiB). */
  const uploadOne = useCallback(
    async (item: PendingAttachment) => {
      patchAttachment(item.key, { status: 'uploading', errorKey: undefined });
      try {
        let attachment: PromptAttachment;
        if (uploadMode === 'direct') {
          const result = await uploadImageDirect({
            baseUrl: uploadBaseUrl ?? '',
            token: uploadToken ?? '',
            file: item.file,
            mime: item.mime,
            name: item.name,
          });
          attachment = buildDirectAttachment(result, item);
        } else {
          const data = await readFileAsBase64(item.file);
          attachment = buildRelayAttachment({
            name: item.name,
            mime: item.mime,
            size: item.size,
            data,
          });
        }
        patchAttachment(item.key, { status: 'ready', attachment, errorKey: undefined });
      } catch (error) {
        const code = (error as { code?: string } | null)?.code;
        // `400 invalid_image` is the service's magic-byte verdict (docs/UPLOADS.md)
        // — the same user-facing fix as a disallowed type, not a generic failure.
        const errorKey =
          code === 'too_large'
            ? UPLOAD_ERROR_MESSAGE.too_large
            : code === 'invalid_image'
              ? UPLOAD_ERROR_MESSAGE.bad_type
              : 'composer.attach.failed';
        patchAttachment(item.key, { status: 'error', errorKey });
      }
    },
    [uploadMode, uploadBaseUrl, uploadToken, patchAttachment],
  );

  /**
   * Validate a whole paste/drop/picker batch: accepted files are staged at once
   * (so a 5-file drop shows four chips and one readable error), then each
   * uploads independently — one failure never blocks the others or the draft.
   *
   * `file` is a thunk because a desktop payload can legitimately arrive without
   * bytes: the shell reports `size` but skips inlining a >11 MiB file, so the
   * chip must be rejected by size *before* a `File` is ever decoded.
   */
  const addIncoming = useCallback(
    (incoming: IncomingImage[]) => {
      if (mock || !session || !connected) return;
      const accepted: PendingAttachment[] = [];
      let firstError: UploadErrorCode | null = null;
      for (const item of incoming) {
        const verdict = validateImageFile(
          { name: item.name, mime: item.mime, size: item.size },
          { mode: uploadMode, count: attachmentsRef.current.length + accepted.length },
        );
        if (!verdict.ok) {
          firstError ??= verdict.code;
          continue;
        }
        let file: File;
        try {
          file = item.file();
        } catch {
          // A payload whose base64 failed to decode is not an image we can send.
          firstError ??= 'bad_type';
          continue;
        }
        attachmentSeq += 1;
        accepted.push({
          key: `att_${attachmentSeq}`,
          name: item.name,
          mime: item.mime,
          size: item.size,
          file,
          preview: URL.createObjectURL(file),
          status: 'uploading',
        });
      }
      if (accepted.length > 0) commitAttachments([...attachmentsRef.current, ...accepted]);
      if (firstError) {
        notify(
          t(UPLOAD_ERROR_MESSAGE[firstError], {
            n: maxImages,
            size: formatBytes(uploadMode === 'relay' ? 1.5 * 1024 * 1024 : 10 * 1024 * 1024),
          }),
          'error',
        );
      }
      for (const item of accepted) void uploadOne(item);
    },
    [mock, session, connected, uploadMode, maxImages, commitAttachments, uploadOne, notify],
  );

  /** Browser `File`s (paste, DOM drop, `<input type=file>`). */
  const addFiles = useCallback(
    (incoming: FileList | File[] | null | undefined) => {
      if (!incoming) return;
      const files = Array.from(incoming as ArrayLike<File>);
      addIncoming(
        files.map((file) => ({
          name: file.name,
          mime: normalizeImageMime(file.name, file.type),
          size: file.size,
          file: () => file,
        })),
      );
    },
    [addIncoming],
  );

  /** Shell payloads (Finder drop, ⌘V pasteboard, native picker). */
  const addDesktopImages = useCallback(
    (payloads: DesktopImagePayload[]) => {
      addIncoming(
        payloads.map((payload) => ({
          name: payload.name,
          mime: normalizeImageMime(payload.name, payload.mime),
          size: payload.size,
          file: () => fileFromDesktopImage(payload),
        })),
      );
    },
    [addIncoming],
  );

  // Unsent attachments belong to the session they were staged in: a switch
  // (including the sidebar) drops them instead of sending them to another chat.
  const sessionId = session?.id;
  const lastSessionIdRef = useRef<string | undefined>(sessionId);
  useEffect(() => {
    if (lastSessionIdRef.current === sessionId) return;
    lastSessionIdRef.current = sessionId;
    clearAttachments();
  }, [sessionId, clearAttachments]);

  // ADR-0007 stage 3: a chip withdrawal hands its body back through the store
  // (the store cannot reach this textarea). `nonce` re-applies a repeat take.
  const draftRefill = useStore((state) => state.draftRefill);
  const lastRefillNonce = useRef(0);
  useEffect(() => {
    if (!draftRefill || draftRefill.sessionId !== sessionId) return;
    if (draftRefill.nonce <= lastRefillNonce.current) return;
    lastRefillNonce.current = draftRefill.nonce;
    // 组词中只排队，`compositionend` 之后才落到输入框（不能丢）。
    if (writeExternal(draftRefill.text)) focusEnd(draftRefill.text.length);
    setTrigger(null);
  }, [draftRefill, sessionId, writeExternal]);

  // Object URLs outlive a state update; revoke them when the composer unmounts.
  useEffect(
    () => () => {
      for (const item of attachmentsRef.current) URL.revokeObjectURL(item.preview);
    },
    [],
  );

  /**
   * `/compact` (API §24): clear the draft first (the field then shows 「压缩中…」
   * for the length of the model call), run the command, and only put the text
   * back when the argument was malformed — a usage line must never eat what the
   * user typed. Never a `POST /prompt`: the only write is `POST …/compact`.
   */
  const submitCompact = async (command: string = text) => {
    if (compactingRef.current) return;
    const draft = command;
    const target = session?.id ?? null;
    writeText('');
    setTrigger(null);
    setMenuSuppressed(true);
    focusEnd();
    const outcome = await runCompactCommand({
      text: draft,
      sessionId: target,
      running,
      supported: compactSupported,
      compact: async (id, keep) => {
        compactingRef.current = true;
        setCompacting(true);
        try {
          return await compactSession(id, keep);
        } finally {
          compactingRef.current = false;
          setCompacting(false);
        }
      },
      notify: ({ key, params, level }) => notify(t(key, params), level),
      refresh: (result) => {
        if (!target) return;
        return refreshSessionSnapshot(target, { droppedMessages: result.dropped_messages });
      },
    });
    if (outcome.kind === 'bad-arg') {
      writeText(draft);
      focusEnd(draft.length);
    }
  };

  const submit = async (options?: { priority?: boolean; delivery?: Delivery }) => {
    // A compaction holds the transcript the daemon would summarise, and this
    // composer must not fire a second one: repeat Enter is a no-op, not a toast.
    if (compactingRef.current) return;
    // `/stop` is a **local** command: it ends the running turn and never reaches
    // `sendPrompt`. The check sits before every other branch so a closed `/`
    // menu (Esc) followed by Enter cannot turn `/stop` into a prompt either.
    if (isStopCommand(text)) {
      runCommand('stop');
      return;
    }
    // `/consolelog` is a **local** command: it toggles the dev window and never
    // reaches `sendPrompt` (no POST /prompt, no message in the transcript).
    if (handleConsoleLogSubmit(text, window)) {
      writeText('');
      setTrigger(null);
      setMenuSuppressed(true);
      focusEnd();
      return;
    }
    // `/compact` is a **local** command too: the service folds the older
    // transcript into a summary (`POST …/compact`) and this composer never sends
    // `POST /prompt` for it. Same layer as `/stop` and `/consolelog`, and before
    // `canSend` so a `/` menu closed with Esc cannot leak the word as a prompt.
    if (isCompactCommand(text)) {
      void submitCompact();
      return;
    }
    if (!canSend) return;
    const value = text;
    const images = readyAttachments;
    // Keep the staged chips (and their object URLs) aside: a full queue (429)
    // hands the exact same draft back, so nothing the user attached is lost.
    const staged = attachmentsRef.current;
    // Clear optimistically, like before: a service that answers only through the
    // event stream must never leave the composer stuck with a sent draft.
    writeText('');
    setTrigger(null);
    commitAttachments([]);
    const outcome = await sendPrompt(value, images, options);
    if (outcome === 'queue-full' || (outcome === 'failed' && options?.delivery === 'break')) {
      // 「队列已满」 / a refused break is not a send: restore the draft + chips.
      writeExternal(value);
      commitAttachments(staged);
    } else {
      for (const item of staged) URL.revokeObjectURL(item.preview);
    }
    focusEnd();
  };

  /**
   * The filled slot while a turn runs: `break` on a steer-capable runtime
   * (interrupts and sends the draft, without clearing the FIFO), the legacy
   * `abort` otherwise (§8). `break` needs a body — the service rejects an empty
   * prompt — so an empty draft falls back to `abort`.
   */
  const onStop = () => {
    const action = resolveComposerStop(steerOn);
    if (action === 'break' && canSend) {
      void submit({ delivery: 'break' });
      return;
    }
    void abort();
  };

  // ------------------------------------------------------------- desktop glue
  const insertPaths = useCallback(
    (paths: string[]) => {
      const element = textareaRef.current;
      const caret = element?.selectionStart ?? text.length;
      const prefix = caret === 0 || /\s/.test(text[caret - 1]) ? '' : ' ';
      const body = paths.map((path) => `@${path}`).join(' ');
      const next = `${text.slice(0, caret)}${prefix}${body}${text.slice(caret)}`;
      // 组词中只排队：`compositionend` 之后再补写，并把光标落到末尾。
      const applied = writeExternal(next);
      setTrigger(null);
      setMenuSuppressed(true);
      if (applied) focusEnd(caret + prefix.length + body.length);
    },
    [text, setMenuSuppressed, setTrigger, writeExternal],
  );

  /**
   * Finder drop. Images are read through Rust (the event carries paths, not
   * `File`s) and staged like any other attachment; everything else keeps the
   * long-standing `@path` insertion.
   */
  useEffect(() => {
    let teardown: (() => void) | null = null;
    let cancelled = false;
    void listenFileDrop((paths) => {
      const { images, others } = splitImagePaths(paths);
      if (others.length > 0) insertPaths(others);
      if (images.length === 0) return;
      void readImageFiles(images).then((payloads) => {
        if (payloads.length > 0) {
          addDesktopImages(payloads);
        } else {
          notify(t('composer.attach.readFailed'), 'error');
        }
      });
    }).then((off) => {
      if (cancelled) off();
      else teardown = off;
    });
    return () => {
      cancelled = true;
      teardown?.();
    };
  }, [insertPaths, addDesktopImages, notify]);

  /**
   * ⌘V in the desktop shell. WebKit's `clipboardData` usually has no image file
   * for a macOS screenshot, so when the synchronous event has none we ask the
   * shell for the pasteboard image (PNG bytes → same upload path).
   */
  useEffect(() => {
    if (!isDesktop()) return;
    const onWindowPaste = (event: ClipboardEvent) => {
      const images = transferImages(event.clipboardData);
      if (images.length > 0) {
        event.preventDefault();
        addFiles(images);
        return;
      }
      void readClipboardImage().then((payload) => {
        if (payload) addDesktopImages([payload]);
      });
    };
    window.addEventListener('paste', onWindowPaste);
    return () => window.removeEventListener('paste', onWindowPaste);
  }, [addFiles, addDesktopImages]);

  /**
   * The attach button. Desktop opens the native image picker and reads bytes
   * from the returned paths; a browser uses its own `<input type=file>`.
   */
  const openImagePicker = useCallback(async () => {
    if (!isDesktop()) {
      fileInputRef.current?.click();
      return;
    }
    let paths: string[];
    try {
      paths = await pickImageFiles();
    } catch {
      notify(t('composer.attach.readFailed'), 'error');
      return;
    }
    if (paths.length === 0) return;
    const { images, others } = splitImagePaths(paths);
    if (others.length > 0) insertPaths(others);
    if (images.length === 0) return;
    const payloads = await readImageFiles(images);
    if (payloads.length > 0) {
      addDesktopImages(payloads);
    } else {
      notify(t('composer.attach.readFailed'), 'error');
    }
  }, [insertPaths, addDesktopImages, notify]);

  const onKeyDown = (event: ReactKeyboardEvent<HTMLTextAreaElement>) => {
    // While an IME composition is in flight every key belongs to the candidate
    // window: Enter must not send, arrows must not move the menu highlight.
    if (composingRef.current || event.nativeEvent.isComposing) return;
    const open = menuOpen;
    if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'o') {
      event.preventDefault();
      void pickFiles().then((paths) => {
        if (paths.length > 0) insertPaths(paths);
      });
      return;
    }
    if (open) {
      if (event.key === 'Escape') {
        event.preventDefault();
        closeMenu();
        return;
      }
      if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
        event.preventDefault();
        const step = event.key === 'ArrowDown' ? 1 : -1;
        // Past the last row: append the next skills page (highlight its first
        // row) instead of wrapping back to the top.
        if (step === 1 && activeIndex === rows.length - 1 && skillPaging?.page.hasMore) {
          loadMoreSkills();
          return;
        }
        setActive((current) => {
          const size = rows.length;
          return (current + step + size) % size;
        });
        return;
      }
      if (event.key === 'Tab') {
        event.preventDefault();
        completeRow(rows[activeIndex]);
        return;
      }
      if (event.key === 'Enter' && !event.shiftKey) {
        event.preventDefault();
        if (trigger?.kind === 'slash') {
          const row = rows[activeIndex];
          if (row?.kind === 'command') runCommand(row.command);
          else unknownCommand();
          return;
        }
        const row = rows[activeIndex];
        if (row?.kind === 'file') insertFile(row.file);
        else if (row?.kind === 'skill') insertSkill(row.skill);
        else closeMenu();
        return;
      }
    }
    if (event.key === 'Enter' && !event.shiftKey) {
      event.preventDefault();
      // §8 mapping: busy + `prompt.steer` → Enter steers, ctrl+Enter queues.
      // Idle / no capability → today's send, with no `delivery` on the wire.
      const decision = resolveComposerEnter({
        key: event.key,
        shiftKey: event.shiftKey,
        ctrlKey: event.ctrlKey,
        metaKey: event.metaKey,
        altKey: event.altKey,
        busy: running,
        supportsSteer: steerOn,
        supportsQueue: queueOn,
      });
      if (decision.action === 'submit') {
        void submit({ priority: decision.priority, delivery: decision.delivery });
      }
    }
  };

  const placeholder = compacting
    ? t(COMPACT_RUNNING_KEY)
    : session
      ? connected
        ? t('composer.placeholder')
        : offlineMode
          ? t('status.offlineReadOnly')
          : t('status.offlineComposer')
      : t('composer.placeholder.noSession');

  // 2026-12-07：常驻的键盘提示/`输入`标签整行删掉（用户反馈「输入框无用的文案也
  // 去掉」）。键盘只在**真的有用**时说一次：回合运行中且有草稿，会在上下文行尾部
  // 出现 `⏎ 插话 · ⌘/Ctrl+Enter 排队`；`esc 中断` 只在运行中贴在 Stop 旁边。
  // 该 agent 没有 `prompt.queue` 时只留 `⏎ 插话`（不承诺一个不存在的选项）。
  const steerHint = showSteerHint({ running, hasDraft, steer: steerOn });
  // `opencode` / `workbuddy`: the daemon steers, this agent does not, so Enter
  // queues. Say it plainly rather than letting the send look broken.
  const steerUnavailable = showQueueFallbackHint({
    running,
    daemonSteer,
    steer: steerOn,
    queue: queueOn,
  });

  return (
    <div
      className="composer"
      ref={rootRef}
      role="group"
      aria-label={t('composer.aria')}
      data-state={visual.state}
      data-compacting={compacting ? '1' : undefined}
      aria-busy={compacting || undefined}
      onFocus={() => setFocused(true)}
      onBlur={(event) => {
        // Focus moving between the textarea and the send/attach buttons stays
        // "inside": only a real exit drops the lit state.
        if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setFocused(false);
      }}
      onDragOver={(event) => {
        // Only claim file drags so text drops inside the textarea still work.
        if (event.dataTransfer?.types?.includes('Files')) event.preventDefault();
      }}
      onDrop={(event) => {
        if (!event.dataTransfer?.files || event.dataTransfer.files.length === 0) return;
        // Never let the browser navigate away from the console on a file drop.
        event.preventDefault();
        addFiles(transferImages(event.dataTransfer));
      }}
    >
      {menuOpen && (
        <div
          className="composer-menu"
          ref={menuRef}
          data-kind={trigger?.kind}
          role="listbox"
          aria-label={
            trigger?.kind === 'slash' ? t('composer.menu.commands') : t('composer.menu.mention')
          }
          onScroll={onMenuScroll}
        >
          <div className="composer-menu-head">
            <span>
              {trigger?.kind === 'slash' ? t('composer.menu.commands') : t('composer.menu.mention')}
            </span>
            <span className="composer-menu-keys">{t('composer.menu.keys')}</span>
          </div>
          {sections.map((section, sectionIndex) => {
            // Group headers are inert; the flat index into `rows` keeps ↑↓ and
            // Enter in step with what is actually selectable.
            const offset = sections
              .slice(0, sectionIndex)
              .reduce((total, item) => total + item.rows.length, 0);
            return (
              <div className="composer-menu-group-block" key={`section:${section.key}`}>
                {section.label && (
                  <div
                    className="composer-menu-group"
                    role="group"
                    aria-label={section.label}
                    data-group={section.key}
                  >
                    {section.label}
                  </div>
                )}
                {section.rows.map((row, rowIndex) => {
                  const index = offset + rowIndex;
                  return (
                    <button
                      key={row.key}
                      type="button"
                      role="option"
                      aria-selected={index === activeIndex}
                      className={clsx(
                        'composer-menu-item',
                        index === activeIndex && 'is-active',
                        row.kind === 'hint' && 'is-hint',
                        row.kind === 'skill' && 'is-skill',
                      )}
                      data-id={row.key}
                      data-group={section.key}
                      onMouseDown={(event) => event.preventDefault()}
                      onMouseEnter={() => setActive(index)}
                      onClick={() => acceptRow(row)}
                    >
                      {row.icon ? (
                        <span className="composer-menu-icon" aria-hidden="true">
                          {row.icon}
                        </span>
                      ) : null}
                      {row.kind === 'skill' ? (
                        <span className="composer-menu-skill">
                          <span className="composer-menu-skill-head">
                            <span className="composer-menu-skill-name">{row.label}</span>
                            {row.skill?.source ? (
                              <span
                                className="composer-menu-skill-source"
                                data-source={skillSourceLabel(row.skill.source)}
                              >
                                {skillSourceLabel(row.skill.source)}
                              </span>
                            ) : null}
                          </span>
                          <span className="composer-menu-skill-desc">
                            {row.detail ?? t('composer.skills.noDescription')}
                          </span>
                        </span>
                      ) : (
                        <span className="composer-menu-label">{row.label}</span>
                      )}
                      {row.detail && row.kind !== 'skill' && (
                        <span className="composer-menu-detail">{row.detail}</span>
                      )}
                    </button>
                  );
                })}
              </div>
            );
          })}
          {skillPaging && skillPaging.page.total > 0 && (
            <div
              className="composer-menu-footer"
              data-kind={skillPaging.page.hasMore ? 'more' : 'total'}
              data-remaining={skillPaging.page.remaining}
              aria-live="polite"
            >
              {skillPaging.page.hasMore
                ? t('composer.skills.more', { n: skillPaging.page.remaining })
                : t('composer.skills.total', { n: skillPaging.page.total })}
            </div>
          )}
        </div>
      )}
      {attachments.length > 0 && (
        <ul className="attach-chips" aria-label={t('composer.attach.list')}>
          {attachments.map((item) => (
            <li
              key={item.key}
              className={clsx('attach-chip', `is-${item.status}`)}
              data-upload-chip="1"
              data-status={item.status}
            >
              <img className="attach-thumb" src={item.preview} alt="" aria-hidden="true" />
              <span className="attach-meta">
                <span className="attach-name" title={item.name}>
                  {item.name}
                </span>
                <span className="attach-size">
                  {formatBytes(item.size)}
                  {item.status === 'uploading' && (
                    <>
                      {' '}
                      · <span className="attach-spinner" aria-hidden="true" />
                      {t('composer.attach.uploading')}
                    </>
                  )}
                  {item.status === 'error' && (
                    <> · {t(item.errorKey ?? 'composer.attach.failed')}</>
                  )}
                </span>
              </span>
              {item.status === 'error' && (
                <button type="button" className="attach-retry" onClick={() => void uploadOne(item)}>
                  {t('action.retry')}
                </button>
              )}
              <button
                type="button"
                className="attach-remove"
                aria-label={t('composer.attach.remove', { name: item.name })}
                onClick={() => removeAttachment(item.key)}
              >
                ×
              </button>
            </li>
          ))}
        </ul>
      )}
      <div className="composer-body">
        <div className="composer-field">
          <span className="composer-prompt" aria-hidden="true">
            ›
          </span>
          {/* 1–8 rows (`docs/brand/COMPOSER.md` § Feature parity): the field
           *  grows with the draft and scrolls past 8; the CSS min-height keeps
           *  a 44px floor so a one-line draft never looks collapsed. */}
          <textarea
            ref={textareaRef}
            value={text}
            rows={Math.min(8, Math.max(1, text.split('\n').length))}
            placeholder={placeholder}
            disabled={!session || !connected}
            aria-label={t('composer.input.label')}
            data-composer-input="1"
            onChange={(event) =>
              onChange(event.target.value, event.target.selectionStart ?? event.target.value.length)
            }
            onKeyDown={onKeyDown}
            onKeyUp={onCaretMove}
            onClick={onCaretMove}
            onCompositionStart={() => {
              composingRef.current = true;
              // A composition can start inside an already-open panel (user hit
              // shift+2 for `@` in pinyin input); put the panel away.
              setTrigger(null);
            }}
            onCompositionEnd={(event) => {
              composingRef.current = false;
              const element = event.currentTarget;
              // 先补写队列，再决定要不要把 DOM 值同步回 state（见 finishComposition）。
              const outcome = finishComposition({
                domValue: element.value,
                state: textRef.current,
                pending: pendingWriteRef.current,
              });
              pendingWriteRef.current = outcome.pending;
              if (outcome.text === null) {
                // DOM 值已经和 state 相同（IME 提交时 onChange 已把中间态同步进来），
                // 不需要再写一次 state —— 但**仍要重新判定触发词**：用户用 IME 提交
                // `@` 时，组词期间面板被刻意收起，提交后不重新判定就再也打不开。
                setMenuSuppressed(false);
                syncTrigger(element.value, element.selectionStart ?? element.value.length);
                return;
              }
              writeText(outcome.text);
              if (outcome.source === 'pending') {
                // 排队写入落在末尾（插入的路径 / 回填的草稿），菜单也不再需要。
                setTrigger(null);
                focusEnd(outcome.text.length);
                return;
              }
              setMenuSuppressed(false);
              syncTrigger(outcome.text, element.selectionStart ?? outcome.text.length);
            }}
            onPaste={(event) => {
              // Desktop: the window-level listener owns paste — WebKit usually
              // exposes no image `File` for a macOS screenshot.
              if (mock || isDesktop()) return;
              const images = transferImages(event.clipboardData);
              if (images.length === 0) return;
              event.preventDefault();
              addFiles(images);
            }}
          />
        </div>
        <div className="composer-actions">
          <button
            type="button"
            className="composer-attach"
            aria-label={t('composer.attach.aria')}
            title={mock ? t('composer.attach.mock') : t('composer.attach.aria')}
            disabled={mock || !session || !connected}
            data-composer-attach="1"
            data-composer-image-pick="1"
            // Keep the caret in the textarea: picking a file must not steal
            // focus from what the user is writing.
            onMouseDown={(event) => event.preventDefault()}
            onClick={() => void openImagePicker()}
          >
            <span className="composer-attach-plus" aria-hidden="true">
              +
            </span>
            <span className="composer-attach-glyph" aria-hidden="true">
              ▧
            </span>
            <span className="composer-attach-text">{t('composer.attach.button')}</span>
          </button>
          <input
            ref={fileInputRef}
            className="composer-file-input"
            type="file"
            accept={IMAGE_ACCEPT}
            multiple
            hidden
            data-composer-file-input="1"
            onChange={(event) => {
              const files = event.target.files;
              if (files && files.length > 0) addFiles(files);
              // Re-selecting the same file must fire change again.
              event.target.value = '';
            }}
          />
          <button
            type="button"
            className="btn primary composer-send"
            data-composer-send="1"
            data-tone={visual.sendTone}
            aria-label={t('action.send')}
            title={running ? t('composer.send.queue') : t('action.send')}
            disabled={!canSend}
            onClick={() => void submit()}
          >
            <span className="composer-send-glyph" aria-hidden="true">
              ↵
            </span>
          </button>
          {showStop && (
            <>
              {/* 运行中唯一保留的键盘提示：贴在 Stop 旁边，不再常驻。 */}
              <span className="composer-stop-hint" data-composer-stop-hint="1">
                {t('composer.hint.interrupt')}
              </span>
              <button
                type="button"
                className="btn danger composer-send is-stop"
                data-composer-stop="1"
                data-tone="stop"
                data-composer-stop-mode={steerOn ? 'break' : 'abort'}
                aria-label={t('action.stop')}
                title={t('action.stop')}
                onClick={onStop}
              >
                <span className="composer-send-glyph" aria-hidden="true">
                  ■
                </span>
              </button>
            </>
          )}
        </div>
      </div>
      {/* 项目 · 路径 / agent / 模型 —— 同一张悬浮卡的下沿（2026-12-07）：
       * 一行弱化文字，用 1px 内分隔与输入区分开，不再是自己一块的兄弟条。
       * `steerHint`：仅「运行中 && 有草稿」时在行尾补一句插话/排队快捷键。 */}
      <ContextBar steerHint={steerHint} steerQueue={queueOn} steerUnavailable={steerUnavailable} />
    </div>
  );
}
