/**
 * 「进行中的子代理 + 后台任务」收纳入口（2026-12-07 用户需求）。
 *
 * 原话：「增加当前会话子代理 + 后台任务 进行中未结束的收纳图标，用来手动结束。
 * 子代理点开以模态框进行内容展示」
 *
 * 三块 UI，逻辑全部在 `lib/runningPanel.ts`（那里有 node 测试）：
 *   - T1376：左下角悬浮的 `⇉ 2 ▣ 1` 浮标（opencode 风格，`.chat` 内绝对定位、
 *     在输入框上方，不占头部）：两半都为 0 时整体不渲染，计数变化时 150ms
 *     淡入淡出而不是跳变；两半的显示都按 `runningCapsForSession()` 用会话所属
 *     agent 的能力位门控（不只是 daemon 并集）；
 *   - 侧边面板：`子代理 (N)` / `后台任务 (M)` 两段，只列未结束项；会话挂载
 *     期间持续轮询（T1381：关闭面板不停，切换会话 / 卸载才停；2026-12-24 起
 *     live / 面板打开 / 有计数时 2s，空闲零计数 20s，页面隐藏暂停）；
 *     子代理的「结束」要二次确认，后台任务一次点击即可；
 *   - 只读 transcript 模态：点子代理行打开，`snapshot?limit=50` 按需拉取，
 *     可加载更早，没有发送框。
 *
 * 与 steer / 队列 / 审批互不干扰：只有面板、确认框、模态打开时才挂全局
 * `keydown`，Esc 按「最上层先关」的顺序处理并 `stopPropagation`，不会误关
 * 下面的审批条或输入框。
 */

import clsx from 'clsx';
import { useCallback, useEffect, useRef, useState, type KeyboardEvent } from 'react';

import {
  abortSubagent,
  badgeSegments,
  cycleFocusIndex,
  emptyRunningPanelState,
  endShellJob,
  fetchRunningChildren,
  fetchRunningJobs,
  fetchTranscriptPage,
  hasRunning,
  RUNNING_BADGE_FADE_MS,
  runningCapsForSession,
  runningPanelCopy,
  RunningPanelController,
  type RunningPanelState,
  type TranscriptPage,
} from '../lib/runningPanel';
import { type SubagentChild } from '../lib/sessions';
import type { Message } from '../lib/types';
import { useLang } from '../lib/useLang';
import { useStore } from '../store/useStore';
import type { NiniClient } from '../lib/api';
import { Markdown } from './Markdown';
import { statusDotClass } from '../lib/sessions';
import { sessionHasActiveTool, sessionHasStreamingMessage } from './TurnStatus';
import '../styles/running-tasks.css';

/* --------------------------------------------------------------- 控制器接线 */

function useRunningPanel(
  sessionId: string,
  transport: NiniClient | null,
  subagents: boolean,
  jobs: boolean,
  fastPoll: boolean,
  visible: boolean,
): { state: RunningPanelState; controller: RunningPanelController | null } {
  const [state, setState] = useState<RunningPanelState>(emptyRunningPanelState);
  const [controller, setController] = useState<RunningPanelController | null>(null);

  useEffect(() => {
    setState(emptyRunningPanelState());
    if (!transport || !sessionId || (!subagents && !jobs)) {
      setController(null);
      return;
    }
    const ctrl = new RunningPanelController({
      subagents,
      jobs,
      fastPoll,
      visible,
      sources: {
        listChildren: () => fetchRunningChildren(transport, sessionId),
        listJobs: () => fetchRunningJobs(transport, sessionId),
        abortChild: (childId) => abortSubagent(transport, childId),
        endJob: (jobId) => endShellJob(transport, jobId),
      },
      onChange: setState,
    });
    setController(ctrl);
    // T1381: the session's running list polls for as long as the conversation
    // is mounted — the floating pill has to appear / change even while the
    // panel is closed. `dimensions` (session / transport / caps) are the effect
    // deps, so switching sessions or losing a capability disposes the timer.
    void ctrl.startPolling();
    return () => {
      ctrl.dispose();
      setController(null);
    };
    // `fastPoll` / `visible` are applied by the effects below without tearing
    // down the controller (session identity is what owns its lifetime).
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sessionId, transport, subagents, jobs]);

  // 2026-12-24: 2 s polling only while a turn/panel is live; idle+zero falls
  // back to the controller's slow interval, hidden page pauses the timer.
  useEffect(() => {
    controller?.setFastPoll(fastPoll);
  }, [controller, fastPoll]);
  useEffect(() => {
    controller?.setVisible(visible);
  }, [controller, visible]);

  return { state, controller };
}

/** 计数从有到无时保留 150ms 让 CSS 淡出，再真正卸载（不跳变）。 */
function usePresence(visible: boolean): { mounted: boolean; leaving: boolean } {
  const [mounted, setMounted] = useState(visible);
  const [leaving, setLeaving] = useState(false);

  useEffect(() => {
    if (visible) {
      setLeaving(false);
      setMounted(true);
      return undefined;
    }
    if (!mounted) return undefined;
    setLeaving(true);
    const timer = setTimeout(() => {
      setMounted(false);
      setLeaving(false);
    }, RUNNING_BADGE_FADE_MS);
    return () => clearTimeout(timer);
  }, [visible, mounted]);

  return { mounted, leaving };
}

/** `Tab` / `Shift+Tab` 在对话框内部循环（不跑到背后的输入框里）。 */
function trapTab(event: KeyboardEvent<HTMLElement>): void {
  if (event.key !== 'Tab') return;
  const focusable = Array.from(
    event.currentTarget.querySelectorAll<HTMLElement>(
      'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])',
    ),
  ).filter((element) => element.offsetParent !== null);
  if (focusable.length === 0) return;
  const current = focusable.indexOf(document.activeElement as HTMLElement);
  const next = cycleFocusIndex(current, focusable.length, event.shiftKey);
  if (next < 0) return;
  event.preventDefault();
  focusable[next]?.focus();
}

/* ------------------------------------------------------------------ 入口 */

export function RunningTasks({ turnRunning = false }: { turnRunning?: boolean }) {
  const session = useStore((state) =>
    state.activeSessionId ? state.sessions[state.activeSessionId] : undefined,
  );
  const transport = useStore((state) => state.transport);
  const agents = useStore((state) => state.agents);
  const capabilities = useStore((state) => state.server?.capabilities);
  // T1376: both halves are gated by the daemon union **and** this session's
  // agent (`/api/agents`), so an opencode job panel never appears on a core
  // session just because some connected agent can serve one.
  const sessionCaps = runningCapsForSession(capabilities, agents, session);

  // `runningPanelCopy()` reads the active language; this re-renders on flip.
  useLang();
  const copy = runningPanelCopy();

  const sessionId = session?.id ?? '';
  // T1382: a live turn (streaming text / unsettled tool) keeps the badge lit
  // even when `/children` and `/shell/jobs` are empty — same for nini and
  // opencode (this fallback is engine-agnostic, like the caller's turnRunning).
  const streaming = useStore((state) =>
    sessionId ? sessionHasStreamingMessage(sessionId, state) : false,
  );
  const activeTool = useStore((state) =>
    sessionId ? sessionHasActiveTool(sessionId, state) : false,
  );
  const turnLive = turnRunning || streaming || activeTool;
  // Page visibility (set by the store on `visibilitychange`): hidden pauses polling.
  const visible = useStore((state) => state.visible);
  const [open, setOpen] = useState(false);
  const [transcript, setTranscript] = useState<SubagentChild | null>(null);
  const { state, controller } = useRunningPanel(
    sessionId,
    transport,
    sessionCaps.subagents,
    sessionCaps.jobs,
    turnLive || open,
    visible,
  );
  // The badge only paints segments this agent can actually have.
  const counts = {
    subagents: sessionCaps.subagents ? state.counts.subagents : 0,
    jobs: sessionCaps.jobs ? state.counts.jobs : 0,
  };
  const presence = usePresence(hasRunning(counts, turnLive));

  // Switching sessions closes every surface of the previous one.
  useEffect(() => {
    setOpen(false);
    setTranscript(null);
  }, [sessionId]);

  // T1381: opening the panel only asks for one immediate refresh; the 2 s poll
  // belongs to the mounted session (`useRunningPanel`), so closing the panel
  // never stops the floating badge from updating.
  useEffect(() => {
    if (!controller || !open) return;
    void controller.refresh(true);
  }, [controller, open]);

  // Esc closes the top-most surface first, and never reaches what is below it.
  useEffect(() => {
    if (!open && !state.pendingAbort && !transcript) return undefined;
    const onKey = (event: globalThis.KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      event.stopPropagation();
      if (transcript) setTranscript(null);
      else if (state.pendingAbort) controller?.cancelAbort();
      else setOpen(false);
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [open, state.pendingAbort, transcript, controller]);

  const openTranscript = useCallback((child: SubagentChild) => setTranscript(child), []);

  return (
    <>
      {presence.mounted && (
        <button
          type="button"
          className={clsx('running-badge', presence.leaving && 'is-leaving')}
          data-testid="running-badge"
          data-subagents={counts.subagents}
          data-jobs={counts.jobs}
          data-running={turnLive ? '1' : '0'}
          aria-label={copy.badgeAria(counts, turnLive)}
          aria-haspopup="dialog"
          aria-expanded={open}
          title={copy.badgeAria(counts, turnLive)}
          onClick={() => setOpen(true)}
        >
          {badgeSegments(counts, turnLive).map((segment) => (
            <span
              key={segment.glyph}
              className={clsx('running-badge-seg', segment.running && 'is-running')}
            >
              <span
                className={clsx('running-badge-glyph', segment.running && 'run-dot')}
                aria-hidden="true"
              >
                {segment.glyph}
              </span>
              {segment.count > 0 && <span className="running-badge-count">{segment.count}</span>}
            </span>
          ))}
        </button>
      )}

      {open && (
        <RunningPanel
          state={state}
          copy={copy}
          showSubagents={sessionCaps.subagents}
          showJobs={sessionCaps.jobs}
          turnRunning={turnLive}
          onClose={() => setOpen(false)}
          onRetry={() => void controller?.refresh(true)}
          onOpenChild={openTranscript}
          onRequestAbort={(id) => controller?.requestAbort(id)}
          onEndJob={(id) => void controller?.endJob(id)}
        />
      )}

      {state.pendingAbort && (
        <ConfirmAbort
          child={state.pendingAbort}
          copy={copy}
          onCancel={() => controller?.cancelAbort()}
          onConfirm={() => void controller?.confirmAbort()}
        />
      )}

      {transcript && (
        <TranscriptModal
          child={transcript}
          copy={copy}
          transport={transport}
          onClose={() => setTranscript(null)}
        />
      )}
    </>
  );
}

/* ------------------------------------------------------------------ 面板 */

function RunningPanel({
  state,
  copy,
  showSubagents,
  showJobs,
  turnRunning,
  onClose,
  onRetry,
  onOpenChild,
  onRequestAbort,
  onEndJob,
}: {
  state: RunningPanelState;
  copy: ReturnType<typeof runningPanelCopy>;
  /** ADR-0006: the agent cannot have subagents → no section, no requests. */
  showSubagents: boolean;
  /** T1376: the agent has no background jobs → no jobs section. */
  showJobs: boolean;
  /** T1382: the main turn is running even if both counts are zero. */
  turnRunning: boolean;
  onClose: () => void;
  onRetry: () => void;
  onOpenChild: (child: SubagentChild) => void;
  onRequestAbort: (childId: string) => void;
  onEndJob: (jobId: string) => void;
}) {
  const ref = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    ref.current?.focus();
  }, []);

  const total =
    (showSubagents ? state.runningChildren.length : 0) + (showJobs ? state.runningJobs.length : 0);
  const showEmpty = !state.loading && total === 0 && !turnRunning;

  return (
    <>
      <button
        type="button"
        className="running-scrim"
        aria-label={copy.close}
        data-testid="running-scrim"
        onClick={onClose}
      />
      <div
        ref={ref}
        className="running-panel"
        role="dialog"
        aria-modal="true"
        aria-label={copy.panelTitle}
        data-testid="running-panel"
        tabIndex={-1}
        onKeyDown={trapTab}
      >
        <header className="running-panel-head">
          <div>
            <h2>{copy.panelTitle}</h2>
            <p className="running-panel-hint">{copy.panelHint}</p>
          </div>
          <button
            type="button"
            className="icon-btn"
            aria-label={copy.close}
            data-testid="running-close"
            onClick={onClose}
          >
            ×
          </button>
        </header>
        <div className="running-panel-body">
          {state.loading && total === 0 && (
            <p className="running-panel-note" role="status">
              {copy.loading}
            </p>
          )}
          {state.error && (
            <div className="running-panel-error" role="alert">
              <span>{copy.loadFailed}</span>
              <button
                type="button"
                className="btn small ghost"
                data-testid="running-retry"
                onClick={onRetry}
              >
                {copy.retry}
              </button>
            </div>
          )}
          {turnRunning && (
            <p className="running-panel-note" data-testid="running-turn-active">
              {copy.turnRunning}
            </p>
          )}
          {showEmpty && (
            <p className="running-panel-empty" data-testid="running-empty">
              {copy.empty}
            </p>
          )}

          {showSubagents && (
            <section
              className="running-section"
              data-testid="running-section-subagents"
              aria-label={copy.sectionSubagents(state.runningChildren.length)}
            >
              <h3 className="running-section-title">
                {copy.sectionSubagents(state.runningChildren.length)}
              </h3>
              {state.runningChildren.length === 0 ? (
                <p className="running-panel-note">—</p>
              ) : (
                <ul className="running-list">
                  {state.runningChildren.map((child) => (
                    <li
                      key={child.id}
                      className="running-row"
                      data-testid={`running-child-${child.id}`}
                    >
                      <button
                        type="button"
                        className="running-row-main"
                        data-testid={`running-child-open-${child.id}`}
                        onClick={() => onOpenChild(child)}
                      >
                        <span
                          className={clsx('dot', statusDotClass(child.status))}
                          aria-hidden="true"
                        />
                        <span className="running-row-label">{child.label}</span>
                        <span className="running-row-meta">{copy.childMeta(child)}</span>
                      </button>
                      <button
                        type="button"
                        className="running-row-end"
                        data-testid={`running-child-end-${child.id}`}
                        disabled={state.ending.includes(child.id)}
                        onClick={() => onRequestAbort(child.id)}
                      >
                        {state.ending.includes(child.id) ? copy.ending : copy.end}
                      </button>
                    </li>
                  ))}
                </ul>
              )}
            </section>
          )}

          {showJobs && (
            <section
              className="running-section"
              data-testid="running-section-jobs"
              aria-label={copy.sectionJobs(state.runningJobs.length)}
            >
              <h3 className="running-section-title">
                {copy.sectionJobs(state.runningJobs.length)}
              </h3>
              {state.runningJobs.length === 0 ? (
                <p className="running-panel-note">—</p>
              ) : (
                <ul className="running-list">
                  {state.runningJobs.map((job) => (
                    <li key={job.id} className="running-row" data-testid={`running-job-${job.id}`}>
                      <span className="running-row-body">
                        <code className="running-row-command">{job.command ?? job.id}</code>
                        <span className="running-row-meta">{copy.jobMeta(job)}</span>
                      </span>
                      <button
                        type="button"
                        className="running-row-end"
                        data-testid={`running-job-end-${job.id}`}
                        disabled={state.ending.includes(job.id)}
                        onClick={() => onEndJob(job.id)}
                      >
                        {state.ending.includes(job.id) ? copy.ending : copy.end}
                      </button>
                    </li>
                  ))}
                </ul>
              )}
            </section>
          )}
        </div>
      </div>
    </>
  );
}

/* ------------------------------------------------------- 结束子代理确认框 */

function ConfirmAbort({
  child,
  copy,
  onCancel,
  onConfirm,
}: {
  child: SubagentChild;
  copy: ReturnType<typeof runningPanelCopy>;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  return (
    <div
      className="modal-backdrop running-confirm-backdrop"
      onMouseDown={(event) => {
        if (event.target !== event.currentTarget) return;
        onCancel();
      }}
    >
      <div
        className="modal running-confirm"
        role="alertdialog"
        aria-modal="true"
        aria-labelledby="running-confirm-title"
        aria-describedby="running-confirm-body"
        data-testid="running-confirm"
        onKeyDown={trapTab}
      >
        <div className="modal-eyebrow modal-eyebrow-danger">{copy.panelTitle}</div>
        <h2 id="running-confirm-title">{copy.confirmTitle}</h2>
        <p id="running-confirm-body" className="running-confirm-body">
          {copy.confirmBody(child.label)}
        </p>
        <div className="modal-actions">
          <button
            type="button"
            className="btn ghost"
            data-testid="running-abort-cancel"
            onClick={onCancel}
          >
            {copy.confirmCancel}
          </button>
          <button
            type="button"
            className="btn danger"
            data-testid="running-abort-confirm"
            onClick={onConfirm}
          >
            {copy.confirmOk}
          </button>
        </div>
      </div>
    </div>
  );
}

/* ---------------------------------------------------- 子代理只读 transcript */

type TranscriptState = {
  loading: boolean;
  error: boolean;
  messages: Message[];
  hasMore: boolean;
  cursor: string | null;
};

function TranscriptModal({
  child,
  copy,
  transport,
  onClose,
}: {
  child: SubagentChild;
  copy: ReturnType<typeof runningPanelCopy>;
  transport: NiniClient | null;
  onClose: () => void;
}) {
  const ref = useRef<HTMLDivElement | null>(null);
  const [state, setState] = useState<TranscriptState>({
    loading: true,
    error: false,
    messages: [],
    hasMore: false,
    cursor: null,
  });
  const [loadingOlder, setLoadingOlder] = useState(false);

  useEffect(() => {
    ref.current?.focus();
  }, []);

  useEffect(() => {
    let alive = true;
    setState({ loading: true, error: false, messages: [], hasMore: false, cursor: null });
    if (!transport) {
      setState({ loading: false, error: true, messages: [], hasMore: false, cursor: null });
      return () => {
        alive = false;
      };
    }
    fetchTranscriptPage(transport, child.id, null)
      .then((page) => {
        if (!alive) return;
        setState({
          loading: false,
          error: false,
          messages: page.messages,
          hasMore: page.hasMore,
          cursor: page.cursor,
        });
      })
      .catch(() => {
        if (alive)
          setState({ loading: false, error: true, messages: [], hasMore: false, cursor: null });
      });
    return () => {
      alive = false;
    };
  }, [child.id, transport]);

  const loadOlder = useCallback(async () => {
    if (!transport || !state.cursor || loadingOlder) return;
    setLoadingOlder(true);
    try {
      const page: TranscriptPage = await fetchTranscriptPage(transport, child.id, state.cursor);
      setState((current) => ({
        ...current,
        messages: [...page.messages, ...current.messages],
        hasMore: page.hasMore,
        cursor: page.cursor,
      }));
    } catch {
      setState((current) => ({ ...current, error: true }));
    } finally {
      setLoadingOlder(false);
    }
  }, [child.id, loadingOlder, state.cursor, transport]);

  return (
    <div
      className="modal-backdrop running-transcript-backdrop"
      onMouseDown={(event) => {
        if (event.target !== event.currentTarget) return;
        onClose();
      }}
    >
      <div
        ref={ref}
        className="modal running-transcript"
        role="dialog"
        aria-modal="true"
        aria-label={child.label}
        data-testid="running-transcript"
        tabIndex={-1}
        onKeyDown={trapTab}
      >
        <header className="running-transcript-head">
          <div className="running-transcript-title">
            <span className="running-transcript-glyph" aria-hidden="true">
              ⇉
            </span>
            <h2>{child.label}</h2>
            <span className="running-transcript-readonly">{copy.transcriptHint}</span>
          </div>
          <button
            type="button"
            className="icon-btn"
            aria-label={copy.close}
            data-testid="running-transcript-close"
            onClick={onClose}
          >
            ×
          </button>
        </header>
        <div className="running-transcript-body">
          {state.hasMore && (
            <button
              type="button"
              className="btn small ghost running-transcript-older"
              data-testid="running-transcript-older"
              disabled={loadingOlder}
              onClick={() => void loadOlder()}
            >
              {loadingOlder ? copy.loading : copy.loadOlder}
            </button>
          )}
          {state.loading && (
            <p className="running-panel-note" role="status">
              {copy.transcriptLoading}
            </p>
          )}
          {state.error && !state.loading && (
            <p className="running-panel-note" role="alert">
              {copy.transcriptFailed}
            </p>
          )}
          {!state.loading && !state.error && state.messages.length === 0 && (
            <p className="running-panel-empty">{copy.transcriptEmpty}</p>
          )}
          {state.messages.map((message) => (
            <TranscriptMessage key={message.id} message={message} />
          ))}
        </div>
      </div>
    </div>
  );
}

const ROLE_LABEL: Record<Message['role'], string> = {
  user: 'user',
  assistant: 'assistant',
  system: 'system',
  synthetic: 'system',
};

function TranscriptMessage({ message }: { message: Message }) {
  const parts = message.parts ?? [];
  return (
    <article className={clsx('running-msg', `is-${message.role}`)}>
      <span className="running-msg-role">{ROLE_LABEL[message.role]}</span>
      {parts.map((part) => {
        if (part.type === 'text' || part.type === 'reasoning') {
          return part.text ? <Markdown key={part.id} text={part.text} /> : null;
        }
        if (part.type === 'tool') {
          return (
            <details key={part.id} className="running-tool">
              <summary className="running-tool-summary">
                <span aria-hidden="true">⚙</span> {part.tool}
                <span className="running-tool-status">{part.state.status}</span>
              </summary>
              <pre className="running-tool-body">
                {JSON.stringify(part.state.input ?? null, null, 2)}
              </pre>
            </details>
          );
        }
        return null;
      })}
    </article>
  );
}
