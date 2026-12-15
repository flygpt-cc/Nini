/**
 * 对局页（T772，窄屏）—— 只渲染引擎的投影，不判断任何规则。
 *
 * 屏幕上每一块都来自 `GameSession.snapshot`（一次 `step()` 的结果）：叙述流、
 * 选项、公开状态、结算。这个文件没有 `startRun` / `step` 的 import，也没有
 * `/api` 路径 —— 规则错了只能去改包或引擎，不能在渲染层「顺手修一下」。
 *
 * 它自己负责的三件诚实的事：
 *   · 计时器只在场景声明 `timeout.seconds` 时存在；页面不可见（切 tab / 窗口
 *     隐藏）时暂停，不在后台偷偷推进；
 *   · 成本条只写真实观察到的用量，拿不到就写「未获取到用量」；
 *   · AI 不可用时挂一条「本地固定台词」的横幅，不假装有 agent 在答。
 */

import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';

import type { GamePack, GameValue } from '@nini/game-runtime';

import {
  buildShareCard,
  usageTextKey,
  type GameSession,
  type Usage,
} from '../lib/entertainment/shared';
import { t } from '../lib/i18n';

export interface EntertainmentRunProps {
  pack: GamePack;
  session: GameSession;
  resumed: boolean;
  /** False while the pane is kept mounted but hidden (switched to another tab). */
  active: boolean;
  onExit(options: { replay: boolean; ended: boolean; outcome: string | null }): void;
  onReplay?: () => void;
}

export function EntertainmentRun({
  pack,
  session,
  resumed,
  active,
  onExit,
  onReplay,
}: EntertainmentRunProps) {
  const snapshot = useSyncExternalStore(
    session.subscribe,
    () => session.snapshot,
    () => session.snapshot,
  );
  const [draft, setDraft] = useState('');
  const [shareNote, setShareNote] = useState<string | null>(null);
  const turnKey = `${snapshot.view?.scene ?? ''}:${snapshot.view?.turn ?? 0}`;
  const [left, setLeft] = useState<number | null>(() => session.timerSeconds());
  const fired = useRef('');
  const transcript = useRef<HTMLDivElement | null>(null);
  const [visible, setVisible] = useState(() =>
    typeof document === 'undefined' ? true : document.visibilityState !== 'hidden',
  );

  // The cost sheet was confirmed on the previous screen; this is the start.
  useEffect(() => {
    void session.confirm();
  }, [session]);

  useEffect(() => {
    setLeft(session.timerSeconds());
  }, [session, turnKey]);

  useEffect(() => {
    if (typeof document === 'undefined') return;
    const update = () => setVisible(document.visibilityState !== 'hidden');
    update();
    document.addEventListener('visibilitychange', update);
    return () => document.removeEventListener('visibilitychange', update);
  }, []);

  // Background = pause: hidden window or another tab never burns the timer.
  useEffect(() => {
    if (left === null || snapshot.ended || snapshot.awaiting || !active || !visible) return;
    if (left <= 0) {
      if (fired.current === turnKey) return;
      fired.current = turnKey;
      void session.timeOut();
      return;
    }
    const handle = window.setTimeout(() => setLeft((value) => (value === null ? null : value - 1)), 1000);
    return () => window.clearTimeout(handle);
  }, [active, visible, left, snapshot.ended, snapshot.awaiting, session, turnKey]);

  const lineCount = snapshot.lines.length;
  useEffect(() => {
    const el = transcript.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [lineCount, snapshot.awaiting]);

  const send = useCallback(() => {
    const text = draft.trim();
    if (!text) return;
    setDraft('');
    void session.submit(text);
  }, [draft, session]);

  const exit = (replay: boolean): void => {
    onExit({ replay, ended: snapshot.ended, outcome: snapshot.outcome });
  };

  const shareCard = () =>
    buildShareCard({
      title: pack.title,
      turns: snapshot.view?.turn ?? 0,
      outcomeTitle: snapshot.outcome
        ? (pack.outcomes?.[snapshot.outcome]?.title ?? snapshot.outcome)
        : null,
      calls: snapshot.calls,
      usage: snapshot.usage,
    });

  const copyShare = async (): Promise<void> => {
    try {
      await navigator.clipboard.writeText(shareCard().text);
      setShareNote(t('entertainment.share.copied'));
    } catch {
      setShareNote(shareCard().text);
    }
  };

  const downloadShare = (): void => {
    if (typeof document === 'undefined') return;
    const card = shareCard();
    const blob = new Blob([card.text], { type: 'text/markdown' });
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement('a');
    anchor.href = url;
    anchor.download = card.fileName;
    anchor.click();
    URL.revokeObjectURL(url);
  };

  const choices = snapshot.view?.choices ?? [];
  const pending = snapshot.pending;
  const outcome = snapshot.outcome ? pack.outcomes?.[snapshot.outcome] : undefined;
  const usage: Usage | null = snapshot.usage;
  const usageLine = usage
    ? t(usageTextKey(usage), { input: usage.input, output: usage.output, cached: usage.cached })
    : t(usageTextKey(null));

  return (
    <div className="ent-page ent-run" data-testid="entertainment-run">
      <header className="ent-run-head">
        <button
          type="button"
          className="ent-back"
          data-testid="entertainment-exit"
          onClick={() => exit(false)}
        >
          ‹ {t('entertainment.home.title')}
        </button>
        <span className="ent-run-title" title={pack.title}>
          {pack.title}
        </span>
        <span className="ent-run-turn">
          {t('entertainment.run.turn', { turn: snapshot.view?.turn ?? 0 })}
        </span>
      </header>

      {snapshot.degraded ? (
        <p className="ent-banner" data-testid="entertainment-degraded" role="status">
          {t('entertainment.run.local')}
        </p>
      ) : null}
      {resumed ? <p className="ent-banner-muted">{t('entertainment.run.paused')}</p> : null}
      {snapshot.capReached ? (
        <p className="ent-banner-muted">{t('entertainment.run.capReached')}</p>
      ) : null}

      <div
        className="ent-transcript"
        data-testid="entertainment-transcript"
        role="log"
        aria-label={t('entertainment.run.transcript')}
        ref={transcript}
      >
        {snapshot.lines.map((line) => (
          <p
            key={line.id}
            className={
              line.kind === 'user'
                ? 'ent-line is-user'
                : line.kind === 'narration'
                  ? 'ent-line is-narration'
                  : 'ent-line is-system'
            }
          >
            {line.text}
          </p>
        ))}
        {snapshot.lines.length === 0 ? <p className="ent-line is-system">…</p> : null}
        {snapshot.awaiting ? <p className="ent-thinking">{t('entertainment.run.thinking')}</p> : null}
      </div>

      <div className="ent-state" data-testid="entertainment-state">
        {publicVars(pack, snapshot.view?.vars ?? {}).map(([name, value]) => (
          <span key={name} className="ent-state-row">
            {name} · {renderValue(value)}
          </span>
        ))}
        <span className="ent-state-row">{t('entertainment.run.calls', { calls: snapshot.calls })}</span>
      </div>

      <p className="ent-timer" data-testid="entertainment-timer">
        {left === null
          ? t('entertainment.run.noTimer')
          : t('entertainment.run.timer', { seconds: Math.max(0, left) })}
      </p>

      {choices.length > 0 && !snapshot.ended ? (
        <div className="ent-options" data-testid="entertainment-options">
          {choices.map((choice) => (
            <button
              key={choice.id}
              type="button"
              className="ent-option"
              data-testid={`entertainment-option-${choice.id}`}
              onClick={() => void session.choose(choice.id)}
              disabled={snapshot.awaiting}
            >
              {choice.label}
            </button>
          ))}
        </div>
      ) : null}

      {pending?.kind === 'text' && !snapshot.ended ? (
        <div className="ent-input-row" data-testid="entertainment-input">
          <textarea
            className="ent-input"
            value={draft}
            rows={1}
            onChange={(event) => setDraft(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Enter' && !event.shiftKey) {
                event.preventDefault();
                send();
              }
            }}
            placeholder={pending.placeholder ?? t('entertainment.run.input')}
            maxLength={pending.max_chars}
            disabled={snapshot.awaiting}
            aria-label={pending.label ?? t('entertainment.run.input')}
          />
          <button
            type="button"
            className="ent-btn ent-btn-primary"
            data-testid="entertainment-send"
            onClick={send}
            disabled={snapshot.awaiting || draft.trim() === ''}
          >
            {t('entertainment.run.send')}
          </button>
        </div>
      ) : null}

      <div className="ent-cost" data-testid="entertainment-cost-bar">
        <span>{t('entertainment.run.calls', { calls: snapshot.calls })}</span>
        <span>{usageLine}</span>
      </div>

      {snapshot.ended ? (
        <div className="ent-outcome" data-testid="entertainment-outcome">
          <h3 className="ent-outcome-title">{outcome?.title ?? t('entertainment.run.outcome')}</h3>
          {outcome?.text ? <p className="ent-outcome-text">{outcome.text}</p> : null}
          <p className="ent-cost-text">{usageLine}</p>
          <div className="ent-sheet-actions">
            <button
              type="button"
              className="ent-btn ent-btn-secondary"
              data-testid="entertainment-share-copy"
              onClick={() => void copyShare()}
            >
              {t('entertainment.share.copy')}
            </button>
            <button
              type="button"
              className="ent-btn ent-btn-secondary"
              data-testid="entertainment-share-download"
              onClick={downloadShare}
            >
              {t('entertainment.share.download')}
            </button>
            {onReplay ? (
              <button
                type="button"
                className="ent-btn ent-btn-secondary"
                data-testid="entertainment-replay-open"
                onClick={onReplay}
              >
                {t('entertainment.replay.open')}
              </button>
            ) : null}
          </div>
          {shareNote ? (
            <p className="ent-notice" data-testid="entertainment-share-note" role="status">
              {shareNote}
            </p>
          ) : null}
          <div className="ent-sheet-actions">
            <button
              type="button"
              className="ent-btn ent-btn-secondary"
              data-testid="entertainment-back"
              onClick={() => exit(false)}
            >
              {t('entertainment.run.back')}
            </button>
            <button
              type="button"
              className="ent-btn ent-btn-primary"
              data-testid="entertainment-again"
              onClick={() => exit(true)}
            >
              {t('entertainment.run.again')}
            </button>
          </div>
        </div>
      ) : null}
    </div>
  );
}

/**
 * 状态面板只放**公开计数**（§4.4：分数 / 轮次 / 剩余次数）。字符串与列表是
 * 叙述侧数据（verdict / reply / answer），摆在这里会像调试输出。
 */
function publicVars(pack: GamePack, vars: Record<string, GameValue>): [string, GameValue][] {
  return Object.keys(vars)
    .filter((name) => pack.vars[name]?.scope === 'public')
    .filter((name) => {
      const value = vars[name];
      return typeof value === 'number' || typeof value === 'boolean';
    })
    .slice(0, 5)
    .map((name) => [name, vars[name]] as [string, GameValue]);
}

function renderValue(value: GameValue): string {
  if (Array.isArray(value)) return value.join(' / ');
  if (typeof value === 'boolean') return value ? '✓' : '—';
  return String(value);
}
