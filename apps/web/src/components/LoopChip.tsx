/**
 * `/loop` 托管模式的入口、运行态 chip 与详情 sheet（设计 §5）。
 *
 * 位置：`ContextBar` 行首，与 `[项目][agent][模型]` 同排。三种形态：
 *
 *   - 能力位缺失 → **什么都不渲染**（老 daemon 不显示入口，也不显示 chip）；
 *   - 有 `loop` 位、没有活跃 run → 一枚 `⏳ 托管` 入口，点开启动表单；
 *   - 有活跃 run → `⏳ 3/30 · 0→1` chip，点开 sheet（暂停 / 继续 / 停止 / 审计）。
 *
 * 启动必须勾选风险（默认不勾），未勾选不发请求 —— 由 `planLoopStart` 返回
 * `null` 保证，按钮的 disabled 只是提示。停止必须二次确认且只发一次 `DELETE`
 * （`stopLoop`）。文案与窄屏折叠规则都在 `lib/loop.ts`。
 */

import { useCallback, useEffect, useMemo, useState } from 'react';

import { t } from '../lib/i18n';
import {
  hasLoopAuditCapability,
  loopChipText,
  loopChipVisible,
  loopEntryVisible,
  loopSheetModel,
  parseLoopState,
  planLoopAction,
  planLoopAudit,
  planLoopStart,
  planLoopStop,
} from '../lib/loop';
import { useLang } from '../lib/useLang';
import { useLoopStore } from '../store/loop';
import { useStore } from '../store/useStore';

/** 窄屏阈值：与 `context-bar` 的 CSS 断点同一意图（小于 640px 只留 `⏳ N/M`）。 */
const NARROW_PX = 640;

export function LoopChip() {
  useLang();
  const sessionId = useStore((state) => state.activeSessionId);
  const capabilities = useStore((state) => state.server?.capabilities);
  const transport = useStore((state) => state.transport);
  const notify = useStore((state) => state.notify);

  const loopBySession = useLoopStore((store) => store.bySession);
  const setLoopState = useLoopStore((store) => store.set);
  const state = sessionId ? (loopBySession[sessionId] ?? null) : null;
  const [startOpen, setStartOpen] = useState(false);
  const [sheetOpen, setSheetOpen] = useState(false);
  const [stopConfirm, setStopConfirm] = useState(false);
  const [audit, setAudit] = useState<Array<Record<string, unknown>> | null>(null);
  const [narrow, setNarrow] = useState(() =>
    typeof window === 'undefined' ? false : window.innerWidth < NARROW_PX,
  );

  const capable = loopEntryVisible(capabilities);
  const auditCapable = hasLoopAuditCapability(capabilities);

  useEffect(() => {
    const onResize = () => setNarrow(window.innerWidth < NARROW_PX);
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, []);

  // `GET …/loop` on the open session: the chip must survive a reload.
  useEffect(() => {
    setSheetOpen(false);
    setStartOpen(false);
    if (!capable || !transport || !sessionId) return;
    let alive = true;
    void transport.transport
      .request<unknown>('GET', `/api/sessions/${encodeURIComponent(sessionId)}/loop`)
      .then((raw) => {
        if (alive && sessionId) setLoopState(sessionId, parseLoopState(raw));
      })
      .catch(() => {
        // An older daemon that advertises `loop` but 404s the route is simply
        // "no loop yet"; the entry still lets the user try.
        if (alive && sessionId) setLoopState(sessionId, null);
      });
    return () => {
      alive = false;
    };
  }, [capable, transport, sessionId, setLoopState]);

  const perform = useCallback(
    async (action: 'pause' | 'resume' | 'done') => {
      if (!sessionId || !transport) return;
      const plan = planLoopAction(sessionId, action);
      if (!plan) return;
      try {
        const raw = await transport.transport.request<unknown>(plan.method, plan.path, plan.body);
        if (sessionId) setLoopState(sessionId, parseLoopState(raw) ?? state);
        notify(
          t(
            action === 'pause'
              ? 'loop.notice.paused'
              : action === 'resume'
                ? 'loop.notice.resumed'
                : 'loop.notice.stopped',
          ),
          'success',
        );
      } catch (error) {
        notify(t('loop.notice.failed', { message: messageOf(error) }), 'error');
      }
    },
    [notify, sessionId, setLoopState, state, transport],
  );

  const askStop = useCallback(async (): Promise<boolean> => {
    // The confirm dialog's copy is owned by the sheet; stopping here is the
    // second click that the user already made deliberate.
    if (!sessionId || !transport) return false;
    const plan = planLoopStop(sessionId);
    if (!plan) return false;
    setStopConfirm(false);
    try {
      await transport.transport.request(plan.method, plan.path, plan.body);
      if (sessionId) setLoopState(sessionId, null);
      setSheetOpen(false);
      notify(t('loop.notice.stopped'), 'success');
      return true;
    } catch (error) {
      notify(t('loop.notice.failed', { message: messageOf(error) }), 'error');
      return false;
    }
  }, [notify, sessionId, setLoopState, transport]);

  const openAudit = useCallback(async () => {
    if (!sessionId || !transport) return;
    const plan = planLoopAudit(sessionId, { last: 20 });
    if (!plan) return;
    try {
      const raw = await transport.transport.request<unknown>(plan.method, plan.path);
      const items = (raw as { items?: unknown })?.items;
      setAudit(Array.isArray(items) ? (items as Array<Record<string, unknown>>) : []);
    } catch (error) {
      notify(t('loop.notice.failed', { message: messageOf(error) }), 'error');
    }
  }, [notify, sessionId, transport]);

  const model = useMemo(() => (state ? loopSheetModel(state, { audit: auditCapable }) : null), [
    state,
    auditCapable,
  ]);

  if (!capable) return null;

  const active = loopChipVisible(state);

  return (
    <>
      {active && state ? (
        <div className="context-item">
          <button
            type="button"
            className="context-chip context-loop"
            data-context="loop"
            data-testid="loop-chip"
            aria-label={t('loop.entry.aria')}
            title={state.goal}
            onClick={() => setSheetOpen(true)}
          >
            <span className="context-chip-text">{loopChipText(state, { narrow })}</span>
          </button>
        </div>
      ) : sessionId ? (
        <div className="context-item">
          <button
            type="button"
            className="context-chip context-loop is-idle"
            data-context="loop-entry"
            data-testid="loop-entry"
            aria-label={t('loop.entry.aria')}
            title={t('loop.entry')}
            onClick={() => setStartOpen(true)}
          >
            <span className="context-chip-text">⏳ {t('loop.entry')}</span>
          </button>
        </div>
      ) : null}

      {startOpen && (
        <LoopStartDialog
          onClose={() => setStartOpen(false)}
          onSubmit={async (goal, acknowledged) => {
            if (!sessionId || !transport) return false;
            const plan = planLoopStart(sessionId, goal, acknowledged);
            if (!plan) return false;
            try {
              const raw = await transport.transport.request<unknown>(plan.method, plan.path, plan.body);
              if (sessionId) setLoopState(sessionId, parseLoopState(raw));
              setStartOpen(false);
              notify(t('loop.notice.started'), 'success');
              return true;
            } catch (error) {
              notify(t('loop.notice.failed', { message: messageOf(error) }), 'error');
              return false;
            }
          }}
        />
      )}

      {sheetOpen && state && model && (
        <div className="context-loop-sheet" role="dialog" aria-modal="true" data-testid="loop-sheet">
          <h3>{model.title}</h3>
          <p className="muted">{state.goal}</p>
          <dl>
            <dt>{model.round}</dt>
            <dd>{model.phase}</dd>
            <dt>{model.spent}</dt>
            <dd>{model.checks}</dd>
            <dt>{t('loop.reason')}</dt>
            <dd>{model.reason}</dd>
          </dl>
          <div className="context-dialog-actions">
            {model.actions.includes('pause') && (
              <button type="button" className="btn" onClick={() => void perform('pause')}>
                {t('loop.action.pause')}
              </button>
            )}
            {model.actions.includes('resume') && (
              <button type="button" className="btn" onClick={() => void perform('resume')}>
                {t('loop.action.resume')}
              </button>
            )}
            {model.actions.includes('stop') && (
              <button
                type="button"
                className="btn danger"
                data-testid="loop-stop"
                onClick={() => setStopConfirm(true)}
              >
                {t('loop.action.stop')}
              </button>
            )}
            {model.actions.includes('audit') && (
              <button type="button" className="btn" onClick={() => void openAudit()}>
                {t('loop.action.audit')}
              </button>
            )}
          </div>
          {audit && (
            <ul className="loop-audit" data-testid="loop-audit">
              {audit.map((item, index) => (
                <li key={`${String(item.at ?? '')}-${index}`}>
                  {String(item.tool ?? '')} · {String(item.argv_digest ?? '').slice(0, 8)}
                </li>
              ))}
            </ul>
          )}
          {stopConfirm && (
            <div className="context-dialog" data-testid="loop-stop-dialog">
              <p className="context-dialog-text">{t('loop.stop.confirm')}</p>
              <div className="context-dialog-actions">
                <button type="button" className="btn" onClick={() => setStopConfirm(false)}>
                  {t('action.close')}
                </button>
                <button
                  type="button"
                  className="btn primary"
                  data-testid="loop-stop-confirm"
                  onClick={() => void askStop()}
                >
                  {t('loop.stop.confirmAction')}
                </button>
              </div>
            </div>
          )}
          <div className="context-dialog-actions">
            <button type="button" className="btn" onClick={() => setSheetOpen(false)}>
              {t('action.close')}
            </button>
          </div>
        </div>
      )}
    </>
  );
}

/** The start form: goal + an **unchecked** risk box. */
function LoopStartDialog({
  onClose,
  onSubmit,
}: {
  onClose: () => void;
  onSubmit: (goal: string, acknowledged: boolean) => Promise<boolean>;
}) {
  const [goal, setGoal] = useState('');
  const [ack, setAck] = useState(false);
  const [sending, setSending] = useState(false);
  const canSubmit = goal.trim().length > 0 && ack && !sending;

  return (
    <div className="context-dialog" role="dialog" aria-modal="true" data-testid="loop-start-dialog">
      <h3>{t('loop.start.title')}</h3>
      <label className="loop-field">
        <span>{t('loop.start.goal')}</span>
        <textarea
          value={goal}
          data-testid="loop-goal"
          rows={3}
          onChange={(event) => setGoal(event.target.value)}
        />
      </label>
      <label className="loop-risk">
        <input
          type="checkbox"
          checked={ack}
          data-testid="loop-ack"
          onChange={(event) => setAck(event.target.checked)}
        />
        <span>{t('loop.start.risk')}</span>
      </label>
      <div className="context-dialog-actions">
        <button type="button" className="btn" onClick={onClose}>
          {t('action.close')}
        </button>
        <button
          type="button"
          className="btn primary"
          data-testid="loop-start-submit"
          disabled={!canSubmit}
          title={!ack ? t('loop.start.needAck') : !goal.trim() ? t('loop.start.needGoal') : ''}
          onClick={() => {
            setSending(true);
            void onSubmit(goal, ack).finally(() => setSending(false));
          }}
        >
          {t('loop.start.submit')}
        </button>
      </div>
    </div>
  );
}

function messageOf(error: unknown): string {
  if (error && typeof error === 'object' && 'message' in error) {
    return String((error as { message?: unknown }).message ?? error);
  }
  return String(error);
}

/** Kept for the transcript: `<LoopDivider>` is a plain row, never a user bubble. */
export function LoopDivider({ text }: { text: string }) {
  return (
    <div className="loop-divider" data-testid="loop-divider" role="separator">
      <span>{text}</span>
    </div>
  );
}
