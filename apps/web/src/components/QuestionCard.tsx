/**
 * 决策卡（`question` 工具）—— **内联**在对话流里该 tool 调用所在处。
 *
 * 不是模态（对照 `PermissionModal`）：审批要拦路，决策卡只是「这一轮在等你
 * 选一个」，用户随时可以滚走、等一会儿再回来（重开入口在输入坞上方）。所以
 * 这里没有 backdrop、没有 focus trap，高度也只跟着选项数走。
 *
 * 交互全部走 `lib/question.ts` 的状态机（单选点击即提交 / 多选确认 / 自己输入 /
 * 数字键 1–9 / Esc 只收起）。组件自己的职责只有三件：
 *
 *   1. 把 DOM 事件翻成一条 `QuestionDraftEvent`；
 *   2. 把 `effect.submit` 交给 `onSubmit`（答案以服务端返回的为准，见 store）；
 *   3. 已答 / 已过期时画只读态（选中项 + 谁答的 / 已过期）。
 *
 * 键盘为什么不抢输入框：window 上的监听先看 `event.target` —— 只要焦点在
 * **别人的**输入框（composer！）就整个返回，数字与 Enter 都留给对方；焦点在
 * 本卡的「自己输入」里时只认 Esc / Enter，数字是正文。
 */

import clsx from 'clsx';
import { useCallback, useEffect, useRef, useState, type RefObject } from 'react';

import { t } from '../lib/i18n';
import {
  answersFromDraft,
  hasDraftAnswer,
  initialDraftState,
  pickSubmits,
  reduceQuestionDraft,
  type QuestionDraftEvent,
  type QuestionDraftState,
} from '../lib/question';
import type { QuestionBy, QuestionEntry, QuestionReason } from '../lib/types';
import { useLang } from '../lib/useLang';

export interface QuestionCardProps {
  entry: QuestionEntry;
  /** 待答队列中的位置（`1/2`）；不是队头时为 `null`。 */
  position: { index: number; total: number } | null;
  /** 重开入口每点一次 +1：变化一次就展开并滚进来一次。 */
  expandTick?: number;
  onSubmit: (answers: string[][]) => void;
}

/** 一个可选行的键位提示（第 10 个起没有数字键，契约只给 1–9）。 */
function keyHint(index: number): string | null {
  return index < 9 ? String(index + 1) : null;
}

function byLabel(by: QuestionBy): string {
  switch (by) {
    case 'cli':
      return t('question.by.cli');
    case 'mobile':
      return t('question.by.mobile');
    case 'web':
      return t('question.by.web');
    default:
      return t('question.by.system');
  }
}

function reasonCopy(reason: QuestionReason | undefined): string | null {
  switch (reason) {
    case 'timeout':
      return t('question.reason.timeout');
    case 'restart':
      return t('question.reason.restart');
    case 'aborted':
      return t('question.reason.aborted');
    case 'no_channel':
      return t('question.reason.noChannel');
    case 'loop':
      return t('question.reason.loop');
    default:
      return null;
  }
}

/**
 * 已答 / 已过期的状态行：过期是一件事，别人答了是另一件事，自己答的是第三件
 * ——三句话必须在卡片上分得清（契约 §7 + 任务口径）。
 */
function resolutionCopy(entry: QuestionEntry): {
  text: string;
  tone: 'expired' | 'other' | 'own';
  /** 过期 / 无人回答的**原因**单独一行（状态字仍然是「已过期」）。 */
  detail: string | null;
} {
  const resolution = entry.resolution!;
  if (
    resolution.status === 'expired' ||
    resolution.reason === 'timeout' ||
    resolution.reason === 'restart'
  ) {
    return { text: t('question.expired'), tone: 'expired', detail: reasonCopy(resolution.reason) };
  }
  if (resolution.by === 'web') return { text: t('question.answered'), tone: 'own', detail: null };
  return {
    text: t('question.answeredBy', { by: byLabel(resolution.by) }),
    tone: 'other',
    detail: resolution.reason ? reasonCopy(resolution.reason) : null,
  };
}

function errorCopy(entry: QuestionEntry): string {
  const error = entry.error!;
  if (error.kind === 'unknown') return t('question.error.unknown');
  if (error.kind === 'bad_answers') return t('question.error.badAnswers');
  if (error.kind === 'network') return t('question.error.network', { message: error.message });
  return t('question.error.other', { message: error.message });
}

export function QuestionCard({ entry, position, expandTick = 0, onSubmit }: QuestionCardProps) {
  useLang();
  const request = entry.request;
  const cardRef = useRef<HTMLElement | null>(null);
  const draftRef = useRef<QuestionDraftState>(initialDraftState(request));
  const [draft, setDraftState] = useState<QuestionDraftState>(draftRef.current);
  const resolution = entry.resolution;
  const submitting = entry.submitting === true;
  const interactive = !resolution;

  /** Keep a ref mirror so the window listener never reads a stale draft. */
  const setDraft = useCallback((next: QuestionDraftState) => {
    draftRef.current = next;
    setDraftState(next);
  }, []);

  /**
   * One DOM action → one state-machine event. Returns "was this consumed?".
   *
   * `submitting` 作为 `locked` 传进去：提交在飞时键盘不能再发一次答案（选项
   * 本身已经 `disabled`，窗口监听这条捷径也必须堵上），Esc 仍然只收起。
   */
  const send = useCallback(
    (event: QuestionDraftEvent): boolean => {
      const result = reduceQuestionDraft(draftRef.current, event, request, submitting);
      if (result.state !== draftRef.current) setDraft(result.state);
      if (result.effect) onSubmit(result.effect.answers);
      return result.handled;
    },
    [onSubmit, request, setDraft, submitting],
  );

  // 重开入口：展开并滚进视野（用户的意图是「我不是要丢掉这张卡」）。
  useEffect(() => {
    if (!expandTick || resolution) return;
    send({ type: 'expand' });
    cardRef.current?.scrollIntoView({ block: 'nearest' });
  }, [expandTick, resolution, send]);

  useEffect(() => {
    if (!interactive) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.repeat) return;
      if (event.metaKey || event.ctrlKey || event.altKey) return;
      const target = event.target as HTMLElement | null;
      const inOwnInput = Boolean(target?.closest?.('[data-question-own-input]'));
      const tag = target?.tagName;
      const isField = tag === 'INPUT' || tag === 'TEXTAREA' || target?.isContentEditable === true;
      // 别人的输入框（composer 的 textarea、重命名框…）里一个键都不抢：
      // 数字要能打进正文，Enter 要能发消息。
      if (isField && !inOwnInput) return;
      if (inOwnInput) {
        const handled = send({ type: 'key', key: event.key, shift: event.shiftKey, typing: true });
        if (handled) event.preventDefault();
        return;
      }
      const handled = send({ type: 'key', key: event.key, shift: event.shiftKey, typing: false });
      if (handled) event.preventDefault();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [interactive, send]);

  const questions = request.questions;
  const ownInput = (index: number) => {
    const typed = draft.text[index] ?? '';
    if (draft.typing === index) {
      return (
        <textarea
          className="question-own-input"
          data-question-own-input={index}
          value={typed}
          autoFocus
          rows={2}
          placeholder={t('question.own.placeholder')}
          aria-label={t('question.own.placeholder')}
          onChange={(event) => send({ type: 'text', question: index, value: event.target.value })}
        />
      );
    }
    return (
      <button
        type="button"
        className={clsx('question-own', typed.trim() !== '' && 'has-value')}
        disabled={interactive && submitting}
        onClick={() => send({ type: 'own-open', question: index })}
      >
        <span aria-hidden="true">✎</span>{' '}
        {typed.trim() === '' ? t('question.own.add') : `${t('question.own.value')}: ${typed}`}
      </button>
    );
  };

  /* ------------------------------------------------------------ read-only */

  if (resolution) {
    const status = resolutionCopy(entry);
    return (
      <section
        ref={cardRef}
        className="question-card is-resolved"
        data-question-id={request.id}
        data-question-state={resolution.status}
        aria-label={t('question.aria')}
      >
        <div className="question-head">
          <span className="question-glyph" aria-hidden="true">
            ?
          </span>
          <span className="question-eyebrow">
            {questions.length > 1
              ? t('question.eyebrow') + ' · ' + String(questions.length)
              : t('question.eyebrow')}
          </span>
          <span className={clsx('question-status', `is-${status.tone}`)}>{status.text}</span>
          {status.detail && <span className="question-reason">{status.detail}</span>}
        </div>
        {questions.map((item, index) => {
          const answers = resolution.answers[index] ?? [];
          return (
            <div className="question-item" key={`${request.id}-${index}`}>
              <div className="question-item-head">
                {item.header && <span className="question-tag">{item.header}</span>}
                <span className="question-text">{item.question}</span>
              </div>
              <ul className="question-options">
                {item.options.map((option, optionIndex) => {
                  const chosen = answers.includes(option.label);
                  return (
                    <li key={option.label}>
                      <div
                        className={clsx('question-option', chosen && 'is-selected')}
                        data-chosen={chosen ? '1' : '0'}
                        aria-hidden={!chosen}
                      >
                        <span className="question-key" aria-hidden="true">
                          {chosen ? '✓' : keyHint(optionIndex)}
                        </span>
                        <span className="question-option-body">
                          <span className="question-label">{option.label}</span>
                          {option.description && (
                            <span className="question-desc">{option.description}</span>
                          )}
                        </span>
                      </div>
                    </li>
                  );
                })}
                {/* 自己输入的那段文本是契约里「append 进该题数组」的最后一项。 */}
                {answers
                  .filter((answer) => !item.options.some((option) => option.label === answer))
                  .map((answer) => (
                    <li key={`own-${answer}`}>
                      <div className="question-option is-selected is-own" data-chosen="1">
                        <span className="question-key" aria-hidden="true">
                          ✓
                        </span>
                        <span className="question-option-body">
                          <span className="question-label">{answer}</span>
                          <span className="question-desc">{t('question.own.value')}</span>
                        </span>
                      </div>
                    </li>
                  ))}
                {answers.length === 0 && (
                  <li>
                    <div className="question-option is-unanswered">
                      <span className="question-key" aria-hidden="true">
                        –
                      </span>
                      <span className="question-option-body">
                        <span className="question-label muted">{t('question.unanswered')}</span>
                      </span>
                    </div>
                  </li>
                )}
              </ul>
            </div>
          );
        })}
      </section>
    );
  }

  if (draft.collapsed) {
    return (
      <button
        ref={cardRef as unknown as RefObject<HTMLButtonElement>}
        type="button"
        className="question-card is-collapsed"
        data-question-id={request.id}
        data-question-collapsed="1"
        onClick={() => send({ type: 'expand' })}
      >
        <span className="question-glyph" aria-hidden="true">
          ?
        </span>
        <span className="question-eyebrow">
          {questions[0]?.header || t('question.eyebrow')}
        </span>
        <span className="muted small">{t('question.collapsed')}</span>
      </button>
    );
  }

  const confirmable = !pickSubmits(request);
  const canSubmit = hasDraftAnswer(draft) && !submitting;

  return (
    <section
      ref={cardRef}
      className="question-card"
      data-question-id={request.id}
      data-question-state="pending"
      aria-label={t('question.aria')}
    >
      <div className="question-head">
        <span className="question-glyph" aria-hidden="true">
          ?
        </span>
        <span className="question-eyebrow">{t('question.eyebrow')}</span>
        {position && position.total > 1 && (
          <span className="question-position" data-question-position={position.index}>
            {t('question.queue', { index: position.index, total: position.total })}
          </span>
        )}
        {submitting && (
          <span className="question-status is-pending" data-question-submitting="1">
            <span className="run-dot" aria-hidden="true">
              ●
            </span>
            {t('question.submitting')}
          </span>
        )}
      </div>

      {questions.map((item, index) => {
        const chosen = draft.chosen[index] ?? [];
        return (
          <div
            className={clsx('question-item', draft.active === index && 'is-active')}
            key={`${request.id}-${index}`}
            data-question-index={index}
            onFocus={() => send({ type: 'active', question: index })}
          >
            <div className="question-item-head">
              {item.header && <span className="question-tag">{item.header}</span>}
              <span className="question-text">{item.question}</span>
              {item.multiple && <span className="question-multiple">{t('question.multiple')}</span>}
            </div>
            <ul
              className="question-options"
              role={item.multiple ? 'group' : 'radiogroup'}
              aria-label={item.header || item.question}
            >
              {item.options.map((option, optionIndex) => {
                const selected = chosen.includes(option.label);
                return (
                  <li key={option.label}>
                    <button
                      type="button"
                      className={clsx('question-option', selected && 'is-selected')}
                      role={item.multiple ? 'checkbox' : 'radio'}
                      aria-checked={selected}
                      disabled={submitting}
                      onClick={() => send({ type: 'pick', question: index, label: option.label })}
                    >
                      <span className="question-key" aria-hidden="true">
                        {keyHint(optionIndex) ?? '·'}
                      </span>
                      <span className="question-option-body">
                        <span className="question-label">{option.label}</span>
                        {option.description && (
                          <span className="question-desc">{option.description}</span>
                        )}
                      </span>
                      {selected && (
                        <span className="question-check" aria-hidden="true">
                          ✓
                        </span>
                      )}
                    </button>
                  </li>
                );
              })}
            </ul>
            {ownInput(index)}
          </div>
        );
      })}

      {confirmable && (
        <div className="question-actions">
          <button
            type="button"
            className="btn primary question-submit"
            disabled={!canSubmit}
            onClick={() => send({ type: 'confirm' })}
          >
            {questions.length > 1 ? t('question.submitAll') : t('question.confirm')}
          </button>
        </div>
      )}

      {entry.error && (
        <div className="question-error" role="alert">
          <span className="question-error-text">{errorCopy(entry)}</span>
          <button
            type="button"
            className="btn question-retry"
            disabled={submitting}
            onClick={() => onSubmit(answersFromDraft(request, draftRef.current))}
          >
            {t('question.retry')}
          </button>
        </div>
      )}

      <p className="question-hint">{t('question.hint')}</p>
    </section>
  );
}
