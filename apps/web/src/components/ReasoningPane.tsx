/**
 * 推理区：固定高度、钉在输入框上方的一块「安全距离」，以及会话流里那一行
 * 常量高度的推理标记（2026-12-07 用户反馈）。
 *
 *   [会话滚动区]        ← 高度只随消息 / 工具块变化（推理不再参与布局）
 *   [推理区]            ← 回合运行中占位（固定高度），空闲 0；内部滚动、底部渐隐
 *   [Composer]
 *
 * 两条硬约束（`scripts/reasoning-pane.test.mjs` 钉住）：
 *
 *   1. 推理正文只出现在这里；会话流里只有一行 `▸ 推理 · 第 N 步`。所以列表
 *      高度与推理 token 数**无关**，不会因为每段 delta 重排 → 不再上下闪。
 *   2. 步骤切换（新的 reasoning part）用两层叠放的 200ms 交叉淡入；高度恒定，
 *      文字更新只是改层内文本（贴底滚动），不触发任何 layout 变化。
 */

import clsx from 'clsx';
import { createContext, memo, useContext, useEffect, useMemo, useRef, useState } from 'react';

import { t } from '../lib/i18n';
import {
  REASONING_PANE_MAX_LINES,
  currentReasoning,
  tailLines,
  type ReasoningSource,
} from '../lib/reasoningPane';
import { reasoningShowsTokens } from '../lib/stableView';
import { compactTokens } from '../lib/transcript';
import type { Message, Part } from '../lib/types';
import { useLang } from '../lib/useLang';
import { useStore } from '../store/useStore';

/** A stable empty map when a mark renders outside the provider (tests, sheets). */
const NO_STEPS: ReadonlyMap<string, number> = new Map();

/**
 * Part id → 推理步序。`ChatView` 只在**结构**变化时重算（新 part / 新消息），
 * 每个 delta 都不会重建它，所以会话流里的标记是一行不会跳的常量文本。
 */
export const ReasoningStepContext = createContext<ReadonlyMap<string, number>>(NO_STEPS);

const EMPTY_IDS: string[] = [];

const ROLE_OF = (message: Message | undefined) => message?.role ?? '';

/** One message → the pane's structural input (nothing content-dependent). */
function toSource(
  id: string,
  message: Message | undefined,
  partIds: readonly string[],
  partById: Record<string, Part | undefined>,
): ReasoningSource {
  const parts: Part[] = [];
  for (const partId of partIds) {
    const part = partById[partId];
    if (part) parts.push(part);
  }
  return {
    id,
    role: ROLE_OF(message),
    steer: Boolean(message?.data?.steer_of),
    parts,
  };
}

const reasoningTokens = (
  part: Part | undefined,
  messageById: Record<string, Message | undefined>,
) => {
  if (!part) return 0;
  return messageById[part.message_id]?.usage?.reasoning_tokens ?? 0;
};

const reasoningStreaming = (
  part: Part | undefined,
  messageById: Record<string, Message | undefined>,
) => Boolean(part && messageById[part.message_id]?.status === 'streaming');

/**
 * 会话流里的推理：**常量高度的一行标记**。
 *
 * 2026-12-07 反馈前它是 `<details>` + 正文，展开后正文撑高列表；现在正文完全
 * 不进列表 —— 点击只是挂一个脱离文档流的浮层（`position: absolute` + 固定
 * `max-height` + 内部滚动），列表高度因此与推理内容的长度、行数、token 数无关。
 *
 * token 数只在完成后出现（`reasoningShowsTokens`）：流式中数字每 delta 都变。
 */
export const ReasoningMark = memo(function ReasoningMark({ partId }: { partId: string }) {
  useLang();
  const [open, setOpen] = useState(false);
  const step = useContext(ReasoningStepContext).get(partId) ?? 0;
  const part = useStore((state) => state.partById[partId]);
  /** Primitive selectors: a delta elsewhere must not re-render the marker line. */
  const tokens = useStore((state) => {
    const current = state.partById[partId];
    return current ? (state.messageById[current.message_id]?.usage?.reasoning_tokens ?? 0) : 0;
  });
  const streaming = useStore((state) => {
    const current = state.partById[partId];
    return Boolean(current && state.messageById[current.message_id]?.status === 'streaming');
  });
  const text = part?.type === 'reasoning' ? part.text : '';
  if (!text.trim()) return null;

  const label = step > 0 ? t('chat.reasoning.step', { n: step }) : t('chat.reasoning');
  const compact = reasoningShowsTokens(streaming, tokens) ? compactTokens(tokens) : '';
  return (
    <div className="reasoning-mark-wrap">
      <button
        type="button"
        className="reasoning-mark"
        data-reasoning-mark="1"
        data-step={step}
        data-state={streaming ? 'streaming' : 'done'}
        aria-expanded={open}
        onClick={() => setOpen((value) => !value)}
      >
        <span className="reasoning-mark-caret" aria-hidden="true">
          ▸
        </span>
        <span className="reasoning-mark-label">{label}</span>
      </button>
      {open && (
        <div
          className="reasoning-detail"
          data-reasoning-detail="1"
          role="group"
          aria-label={t('chat.reasoning.detail')}
        >
          <div className="reasoning-detail-head">
            <span className="reasoning-detail-title">
              {compact ? t('chat.reasoning.tokens', { tokens: compact }) : label}
            </span>
            <button type="button" className="reasoning-detail-close" onClick={() => setOpen(false)}>
              {t('chat.reasoning.collapse')}
            </button>
          </div>
          <div className="reasoning-detail-body">{text}</div>
        </div>
      )}
    </div>
  );
});

interface Layer {
  key: string;
  text: string;
}

/**
 * 输入框上方的固定高度推理区。
 *
 * - `data-active=1` 时占满 `--reasoning-pane-h`，空闲时 0 且不占位；
 *   高度只在回合开始 / 结束时变一次（`transition: height 150ms`）。
 * - 新步骤（新 reasoning part）时旧层 `is-out` 淡出、新层 `is-in` 淡入，两层
 *   叠放，容器高度恒定；同一 part 的 delta 只改文本。
 * - `prefers-reduced-motion` 下没有过渡与淡入（样式表里统一关掉）。
 */
export function ReasoningPane() {
  useLang();
  const sessionId = useStore((state) => state.activeSessionId);
  const running = useStore((state) =>
    Boolean(sessionId && state.sessions[sessionId]?.status === 'running'),
  );
  const messageIds = useStore((state) =>
    sessionId ? (state.messages[sessionId] ?? EMPTY_IDS) : EMPTY_IDS,
  );
  const partsById = useStore((state) => state.parts);
  const partById = useStore((state) => state.partById);
  const messageById = useStore((state) => state.messageById);

  /** Only the last turn is needed: walk back to the last non-steer user row. */
  const turn = useMemo(() => {
    let start = -1;
    for (let index = messageIds.length - 1; index >= 0; index -= 1) {
      const message = messageById[messageIds[index]!];
      if (!message) continue;
      if (message.role === 'user' && !message.data?.steer_of) {
        start = index;
        break;
      }
    }
    if (start < 0) return [] as ReasoningSource[];
    const sources: ReasoningSource[] = [];
    for (let index = start; index < messageIds.length; index += 1) {
      const id = messageIds[index]!;
      sources.push(toSource(id, messageById[id], partsById[id] ?? EMPTY_IDS, partById));
    }
    return sources;
  }, [messageIds, messageById, partsById, partById]);

  const current = useMemo(() => {
    const next = currentReasoning(turn, running);
    if (!next) return null;
    const part = partById[next.partId];
    return {
      ...next,
      tokens: reasoningTokens(part, messageById),
      streaming: reasoningStreaming(part, messageById),
    };
  }, [turn, running, partById, messageById]);

  const active = Boolean(current);
  const [layers, setLayers] = useState<{ prev: Layer | null; cur: Layer | null }>({
    prev: null,
    cur: null,
  });

  // A new part id = a new step → keep the old layer fading out underneath the new
  // one. A text update within the same part never restarts the fade.
  useEffect(() => {
    if (!current) {
      setLayers((old) => (old.cur || old.prev ? { prev: null, cur: null } : old));
      return;
    }
    const next: Layer = { key: current.partId, text: current.text };
    setLayers((old) => {
      if (old.cur && old.cur.key === next.key) {
        return old.cur.text === next.text ? old : { prev: old.prev, cur: next };
      }
      return { prev: old.cur, cur: next };
    });
  }, [current]);

  // Keep the freshest line visible: the pane is a tail view, not a document.
  const viewportRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const viewport = viewportRef.current;
    if (!viewport) return;
    for (const layer of viewport.querySelectorAll<HTMLElement>('.reasoning-layer')) {
      layer.scrollTop = layer.scrollHeight;
    }
  }, [layers]);

  const compact =
    current && reasoningShowsTokens(current.streaming, current.tokens)
      ? compactTokens(current.tokens)
      : '';
  const label = current
    ? current.step > 0
      ? t('chat.reasoning.step', { n: current.step })
      : t('chat.reasoning')
    : '';

  return (
    <section
      className="reasoning-pane"
      data-active={active ? '1' : '0'}
      data-step={current?.step ?? 0}
      aria-hidden={!active}
    >
      <div className="reasoning-pane-inner">
        <div className="reasoning-pane-head">
          <span className="reasoning-pane-label">{label}</span>
          {compact && (
            <span className="reasoning-pane-tokens">
              {t('chat.reasoning.tokens', { tokens: compact })}
            </span>
          )}
        </div>
        <div className="reasoning-pane-viewport" ref={viewportRef}>
          {layers.prev && (
            <div
              key={`out-${layers.prev.key}`}
              className="reasoning-layer is-out"
              aria-hidden="true"
            >
              {tailLines(layers.prev.text, REASONING_PANE_MAX_LINES).lines.join('\n')}
            </div>
          )}
          {layers.cur && (
            <div key={`in-${layers.cur.key}`} className={clsx('reasoning-layer', 'is-in')}>
              {tailLines(layers.cur.text, REASONING_PANE_MAX_LINES).lines.join('\n')}
            </div>
          )}
        </div>
      </div>
    </section>
  );
}
