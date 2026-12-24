/**
 * 推理块：跟在**消息正文后面**的一行标记 + 可收起的正文 + 「详细」浮层。
 *
 * 用户原话：
 *   「消息下方，点击可收起 可展开。推理区内容还是挂在消息下连成一体，只是内容
 *     是自适应，高度是固定」
 *   「每一次的推理展示不断闪烁，可以给固定的高度，内容在里面流畅滚动展示，点击
 *     详细包含所有推理（标明序号）」
 *
 * 硬约束（`scripts/reasoning-inline.test.mjs` 钉住）：
 *
 *   1. 两态高度都只由 `open` 决定：收起 = 标记那一行 22px；展开 = 22px + 固定
 *      `--reasoning-body-h`（6 行 ≈ 9.6em）。推理再长也不改外层高度。
 *   2. 展开体渲染**完整文本**，用内部滚动消化长度（不做末 N 行截断，正文不会
 *      丢）；流式时仅当用户仍贴在底部才自动贴底，用 rAF 合并同一帧的多次 delta。
 *   3. 「详细」浮层列出**当前回合**的全部推理，按 1..N 标明序号。
 */

import { memo, useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';

import { t } from '../lib/i18n';
import {
  REASONING_PIN_EPS,
  shouldPinToTail,
  turnReasoningItems,
  type ReasoningPartLike,
  type ReasoningSource,
} from '../lib/reasoningPane';
import { reasoningShowsTokens } from '../lib/stableView';
import { compactTokens } from '../lib/transcript';
import { useLang } from '../lib/useLang';
import { useStore } from '../store/useStore';

/** Stable empty part order, shared by the dialog selectors. */
const EMPTY_IDS: readonly string[] = [];

const atTail = (body: HTMLDivElement) =>
  shouldPinToTail({
    open: true,
    scrollTop: body.scrollTop,
    clientHeight: body.clientHeight,
    scrollHeight: body.scrollHeight,
    eps: REASONING_PIN_EPS,
  });

/**
 * 「详细」浮层：按顺序列出当前回合所有 reasoning 步骤（完整文本 + 序号）。
 *
 * 订阅 store 的若干切片：流式中的当前步骤还会继续增长，打开着浮层也能实时看到。
 */
function ReasoningDetailDialog({ partId, onClose }: { partId: string; onClose: () => void }) {
  useLang();
  const titleId = useId();
  const closeRef = useRef<HTMLButtonElement>(null);
  const messageIds = useStore((state) =>
    state.activeSessionId ? (state.messages[state.activeSessionId] ?? EMPTY_IDS) : EMPTY_IDS,
  );
  const messageById = useStore((state) => state.messageById);
  const parts = useStore((state) => state.parts);
  const partById = useStore((state) => state.partById);

  const items = useMemo(() => {
    const sources: ReasoningSource[] = [];
    for (const id of messageIds) {
      const message = messageById[id];
      if (!message) continue;
      const list: ReasoningPartLike[] = [];
      for (const partOrderId of parts[id] ?? EMPTY_IDS) {
        const part = partById[partOrderId];
        if (!part) continue;
        list.push({
          id: part.id,
          type: part.type,
          text: part.type === 'reasoning' ? part.text : undefined,
        });
      }
      sources.push({
        id: message.id,
        role: message.role,
        steer: Boolean(message.data?.steer_of),
        status: message.status,
        parts: list,
      });
    }
    return turnReasoningItems(sources, partId);
  }, [messageIds, messageById, parts, partById, partId]);

  useEffect(() => {
    closeRef.current?.focus();
  }, []);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.stopPropagation();
        onClose();
      }
    };
    window.addEventListener('keydown', onKey);
    const previous = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    return () => {
      window.removeEventListener('keydown', onKey);
      document.body.style.overflow = previous;
    };
  }, [onClose]);

  return (
    <div
      className="reasoning-detail-overlay"
      data-testid="reasoning-detail-overlay"
      onClick={onClose}
    >
      <div
        className="reasoning-detail-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        data-testid="reasoning-detail-dialog"
        onClick={(event) => event.stopPropagation()}
      >
        <div className="reasoning-detail-head">
          <h2 className="reasoning-detail-title" id={titleId}>
            {t('chat.reasoning.detailTitle')}
          </h2>
          <button
            ref={closeRef}
            type="button"
            className="reasoning-detail-close"
            data-testid="reasoning-detail-close"
            aria-label={t('chat.reasoning.detailClose')}
            title={t('chat.reasoning.detailClose')}
            onClick={onClose}
          >
            ×
          </button>
        </div>
        <div className="reasoning-detail-body" data-testid="reasoning-detail-body" tabIndex={0}>
          {items.length === 0 ? (
            <p className="reasoning-detail-empty">{t('chat.reasoning.detailEmpty')}</p>
          ) : (
            items.map((item) => (
              <section
                key={item.partId}
                className="reasoning-detail-item"
                data-step={item.step}
                data-part-id={item.partId}
                data-streaming={item.streaming ? '1' : '0'}
              >
                <div className="reasoning-detail-step">
                  {t('chat.reasoning.detailStep', { n: item.step })}
                  {item.streaming ? ` · ${t('chat.reasoning.detailStreaming')}` : ''}
                </div>
                <div className="reasoning-detail-text">{item.text}</div>
              </section>
            ))
          )}
        </div>
      </div>
    </div>
  );
}

/**
 * 会话流里的推理：常量高度的一行标记（`▸ 推理 N`），点击展开正文，旁边「详细」
 * 打开当前回合全部推理。
 *
 * 步骤号由 `ChatView` 的结构化 map 以 prop 传入（结构不变就复用同一张表），
 * 收起态的文本不会因为 token 流而抖动；展开态只订阅自己那一条 part。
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
  const [detailOpen, setDetailOpen] = useState(false);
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
  const detailButtonRef = useRef<HTMLButtonElement>(null);
  /** The reader is at the tail of the *body* (not the page): only then follow. */
  const stickRef = useRef(true);
  /** Pending auto-follow frame: coalesces every delta inside one frame. */
  const rafRef = useRef<number | null>(null);
  const bodyId = useId();
  const text = part?.type === 'reasoning' ? part.text : '';

  /**
   * 流式增量：只改固定高度正文内部的滚动。用 rAF 合并同一帧里的多次 delta，
   * 且只有「展开 && 用户仍贴底 && 目标位置真的变了」才写 scrollTop —— 不在每次
   * text 变化同步写布局属性，避免滚动条抖动。收起或卸载时取消挂起的 rAF。
   */
  useEffect(() => {
    if (!open || !stickRef.current) return;
    if (rafRef.current !== null) return;
    rafRef.current = requestAnimationFrame(() => {
      rafRef.current = null;
      const body = bodyRef.current;
      if (!body || !stickRef.current) return;
      const next = body.scrollHeight - body.clientHeight;
      if (next > 0 && body.scrollTop !== next) {
        body.scrollTop = next;
      }
    });
    return () => {
      if (rafRef.current !== null) {
        cancelAnimationFrame(rafRef.current);
        rafRef.current = null;
      }
    };
  }, [text, open]);

  const closeDetail = useCallback(() => {
    setDetailOpen(false);
    detailButtonRef.current?.focus();
  }, []);

  if (!text.trim()) return null;

  // 2026-12-22：用户要求「标明序号」，标记显示 `推理 N`（step 为 0 时退回 `推理`）。
  const label = step > 0 ? t('chat.reasoning.step', { step }) : t('chat.reasoning');
  const compact = reasoningShowsTokens(streaming, tokens) ? compactTokens(tokens) : '';
  const toggle = () => {
    // 展开总是从末尾开始（推理是尾部视图）；随后是否跟随由滚动位置决定。
    if (!open) stickRef.current = true;
    setOpen((value) => !value);
  };

  return (
    <div className="reasoning-block" data-reasoning-block="1" data-open={open ? '1' : '0'}>
      <div className="reasoning-head">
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
        <button
          ref={detailButtonRef}
          type="button"
          className="reasoning-detail-open"
          data-testid="reasoning-detail-open"
          aria-haspopup="dialog"
          aria-label={t('chat.reasoning.detailOpen')}
          title={t('chat.reasoning.detailOpen')}
          onClick={(event) => {
            event.stopPropagation();
            setDetailOpen(true);
          }}
        >
          {t('chat.reasoning.detailAction')}
        </button>
      </div>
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
          {/* 2026-12-24：收起态不挂整段文本节点（历史会话里上千条 reasoning
              × 全文会让离屏 DOM 膨胀、每次布局都参与测量）。展开或仍在流式时
              才挂正文；`aria-hidden={!open}` 与固定高度保持不变。 */}
          {open || streaming ? <>{text}</> : null}
        </div>
      </div>
      {detailOpen && <ReasoningDetailDialog partId={partId} onClose={closeDetail} />}
    </div>
  );
});
