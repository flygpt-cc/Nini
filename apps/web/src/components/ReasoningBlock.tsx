/**
 * 推理块：跟在**消息正文后面**的一行标记 + 可收起的正文（2026-12-07 第三版）。
 *
 * 用户原话：
 *   「消息下方，点击可收起 可展开。推理区内容还是挂在消息下连成一体，只是内容
 *     是自适应，高度是固定」
 *
 * 两条硬约束（`scripts/reasoning-inline.test.mjs` 钉住）：
 *
 *   1. 两态高度都只由 `open` 决定：收起 = 标记那一行 22px；展开 = 22px + 固定
 *      `--reasoning-body-h`（6 行 ≈ 9.6em）。推理再长也不改外层高度。
 *   2. 展开体渲染**完整文本**，用内部滚动消化长度（不做末 N 行截断，正文不会
 *      丢）；流式时仅当用户仍贴在底部才自动贴底。
 */

import { memo, useId, useLayoutEffect, useRef, useState } from 'react';

import { t } from '../lib/i18n';
import { REASONING_PIN_EPS, shouldPinToTail } from '../lib/reasoningPane';
import { reasoningShowsTokens } from '../lib/stableView';
import { compactTokens } from '../lib/transcript';
import { useLang } from '../lib/useLang';
import { useStore } from '../store/useStore';

const atTail = (body: HTMLDivElement) =>
  shouldPinToTail({
    open: true,
    scrollTop: body.scrollTop,
    clientHeight: body.clientHeight,
    scrollHeight: body.scrollHeight,
    eps: REASONING_PIN_EPS,
  });

/**
 * 会话流里的推理：常量高度的一行标记（`▸ 推理`），点击展开正文。
 *
 * 步骤号由 `ChatView` 的结构化 map 以 prop 传入（delta 不重建它），所以收起态
 * 的文本不会因为 token 流而抖动；展开态只订阅自己那一条 part。
 */
export const ReasoningMark = memo(function ReasoningMark({
  partId,
  step = 0,
}: {
  partId: string;
  step?: number;
}) {
  useLang();
  const [open, setOpen] = useState(false);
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
  const bodyRef = useRef<HTMLDivElement>(null);
  /** The reader is at the tail of the *body* (not the page): only then follow. */
  const stickRef = useRef(true);
  const bodyId = useId();
  const text = part?.type === 'reasoning' ? part.text : '';

  // 流式增量：只改 fix-height 的正文内部滚动，外层高度一像素都不变。
  useLayoutEffect(() => {
    const body = bodyRef.current;
    if (!body || !open || !stickRef.current) return;
    body.scrollTop = body.scrollHeight;
  }, [text, open]);

  if (!text.trim()) return null;

  // 2026-12-07 第四版：不再显示步号（「推理 · 第 N 步」），只留「推理」。`step`
  // 仍作为 `data-step` 留在 DOM 上（数据不动），但不再进文案。
  const label = t('chat.reasoning');
  const compact = reasoningShowsTokens(streaming, tokens) ? compactTokens(tokens) : '';
  const toggle = () => {
    // 展开总是从末尾开始（推理是尾部视图）；随后是否跟随由滚动位置决定。
    if (!open) stickRef.current = true;
    setOpen((value) => !value);
  };

  return (
    <div className="reasoning-block" data-reasoning-block="1" data-open={open ? '1' : '0'}>
      <button
        type="button"
        className="reasoning-mark"
        data-reasoning-mark="1"
        data-step={step}
        data-state={streaming ? 'streaming' : 'done'}
        data-open={open ? '1' : '0'}
        aria-expanded={open}
        aria-controls={bodyId}
        title={open ? t('chat.reasoning.collapse') : t('chat.reasoning.expand')}
        onClick={toggle}
      >
        <span className="reasoning-mark-caret" aria-hidden="true">
          ▸
        </span>
        <span className="reasoning-mark-label">{label}</span>
        {compact && (
          <span className="reasoning-mark-tokens">
            {t('chat.reasoning.tokens', { tokens: compact })}
          </span>
        )}
      </button>
      {/* 外层只负责 0 ↔ 9.6em 的高度过渡，自身 overflow: hidden；
          内层是固定高度 + overflow-y: auto 的滚动体，正文完整渲染。 */}
      <div className="reasoning-block-body" id={bodyId} aria-hidden={!open}>
        <div
          className="reasoning-body"
          data-reasoning-body="1"
          role="group"
          aria-label={t('chat.reasoning.detail')}
          tabIndex={open ? 0 : -1}
          ref={bodyRef}
          onScroll={(event) => {
            stickRef.current = atTail(event.currentTarget);
          }}
        >
          {text}
        </div>
      </div>
    </div>
  );
});
