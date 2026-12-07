/**
 * 会话上下文条 — 输入框下方那一行：`[项目 · 路径] [agent] [模型 ▾]`。
 *
 * 用户反馈（2026-12-07）：路径/项目映射、agent、模型切换前置在头部会让会话顶部
 * 信息过载；它们其实都是「这一轮从哪跑、用谁跑、用哪个模型」的输入参数，放在
 * composer 下面更顺。规则与文案都在 `lib/contextBar.ts`，这里只负责渲染和交互：
 *
 *   - 项目 chip：点击打开**同一个**项目选择器（`ProjectMenu`，与侧栏共用一个
 *     分组模型），选中别的项目后二次确认，确认才 `PATCH … {cwd}`；
 *   - agent chip：只读，点击只弹一句说明（换 agent = 换一条会话）；
 *   - 模型 chip：能力位在时就是 ModelPicker 本身（`PATCH … {model}`），不在时是
 *     一行只读文本 —— 绝不在“切不了”的 daemon 上假装能切。
 *
 * 条子在 `.chat-scroll` 之外，属于 composer 的一部分：它永远不参与消息流高度，
 * 所以滚动锚定（`stableView` / `e2e-scroll`）不受影响。
 */

import clsx from 'clsx';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import { t } from '../lib/i18n';
import {
  agentChip,
  modelChipLabel,
  modelChipMode,
  moveFailureMessage,
  projectChip,
  runProjectMove,
  type ContextProject,
  type ProjectMoveStatus,
} from '../lib/contextBar';
import { projectSwitcherModel } from '../lib/projects';
import { useLang } from '../lib/useLang';
import { useStore } from '../store/useStore';
import { ModelPicker } from './ModelPicker';
import { ProjectMenu } from './ProjectSwitcher';

export function ContextBar() {
  // Every label here is copy (`agent 在创建会话时确定…`), so a language flip
  // must re-render the whole bar.
  useLang();
  const session = useStore((state) =>
    state.activeSessionId ? state.sessions[state.activeSessionId] : undefined,
  );
  const capabilities = useStore((state) => state.server?.capabilities);
  const serverModel = useStore((state) => state.server?.model ?? null);
  const projects = useStore((state) => state.projects);
  const agents = useStore((state) => state.agents);
  const notify = useStore((state) => state.notify);
  const moveSessionToProject = useStore((state) => state.moveSessionToProject);

  // Derived from the store row, so a PATCH acknowledgement that replaces the
  // row (`project_id` / `path` / `cwd`) re-renders the chip immediately.
  const project = useMemo(
    () => projectChip({ capabilities, projects, session }),
    [capabilities, projects, session],
  );
  const switcher = useMemo(
    () =>
      project
        ? projectSwitcherModel({
            capabilities,
            projects,
            selected: project.projectId,
          })
        : null,
    [capabilities, projects, project],
  );
  const agent = useMemo(() => agentChip({ catalogue: agents, session }), [agents, session]);
  const mode = modelChipMode({ capabilities, hasSession: Boolean(session) });
  const readonlyModel = modelChipLabel(session?.model ?? serverModel, t('model.none'));

  const [picking, setPicking] = useState(false);
  /** The confirm dialog's copy; `null` while it is closed. */
  const [dialog, setDialog] = useState<{ project: ContextProject; question: string } | null>(null);
  /** The pick being confirmed (read synchronously by `ask`). */
  const pendingRef = useRef<ContextProject | null>(null);
  const answerRef = useRef<((ok: boolean) => void) | null>(null);
  const dialogRef = useRef<HTMLDivElement | null>(null);
  const [moving, setMoving] = useState(false);
  const rootRef = useRef<HTMLDivElement | null>(null);

  // Click outside closes the project popover (the dialog has its own buttons).
  useEffect(() => {
    if (!picking) return;
    const onPointer = (event: PointerEvent) => {
      if (!(event.target instanceof Node)) return;
      if (rootRef.current?.contains(event.target)) return;
      setPicking(false);
    };
    window.addEventListener('pointerdown', onPointer);
    return () => window.removeEventListener('pointerdown', onPointer);
  }, [picking]);

  // Clicking anywhere outside the confirm popover means "not now" — the same
  // escape hatch the project menu has (and it never sends a request).
  useEffect(() => {
    if (!dialog) return;
    const onPointer = (event: PointerEvent) => {
      if (!(event.target instanceof Node)) return;
      if (dialogRef.current?.contains(event.target)) return;
      const resolve = answerRef.current;
      answerRef.current = null;
      setDialog(null);
      resolve?.(false);
    };
    window.addEventListener('pointerdown', onPointer);
    return () => window.removeEventListener('pointerdown', onPointer);
  }, [dialog]);

  /**
   * Publish the bar's height (bottom margin included) as `--context-bar-h`.
   *
   * The bar is part of the composer block: the phone permission sheet and the
   * toasts are pinned above the input with `--composer-h`, and without this
   * they would sit on top of the chips instead of above the whole block.
   */
  useEffect(() => {
    const element = rootRef.current;
    if (!element) return;
    const publish = () => {
      const rect = element.getBoundingClientRect();
      const margin = Number.parseFloat(window.getComputedStyle(element).marginBottom) || 0;
      document.documentElement.style.setProperty(
        '--context-bar-h',
        `${Math.ceil(rect.height + margin)}px`,
      );
    };
    publish();
    const observer = new ResizeObserver(publish);
    observer.observe(element);
    window.addEventListener('resize', publish);
    return () => {
      observer.disconnect();
      window.removeEventListener('resize', publish);
      document.documentElement.style.removeProperty('--context-bar-h');
    };
  }, []);

  /** The dialog as a promise: `runProjectMove` awaits the user's answer. */
  const ask = useCallback(
    (question: string) =>
      new Promise<boolean>((resolve) => {
        const picked = pendingRef.current;
        if (!picked) {
          resolve(false);
          return;
        }
        answerRef.current = resolve;
        setDialog({ project: picked, question });
      }),
    [],
  );

  const answer = (ok: boolean) => {
    const resolve = answerRef.current;
    answerRef.current = null;
    setDialog(null);
    resolve?.(ok);
  };

  const pickProject = useCallback(
    async (id: string | null) => {
      setPicking(false);
      // `null` is 全部项目 — a *list* scope, not a session move.
      if (!id || !session) return;
      const picked = (projects ?? []).find((item) => item.id === id);
      if (!picked) return;
      const target: ContextProject = { id: picked.id, name: picked.name, path: picked.path };
      pendingRef.current = target;
      setMoving(true);
      let result: { status: ProjectMoveStatus; message?: string };
      try {
        result = await runProjectMove({
          sessionId: session.id,
          session,
          project: target,
          confirm: ask,
          move: moveSessionToProject,
        });
      } catch (error) {
        // Transport-level surprise: same readable line the store would produce.
        result = { status: 'failed', message: moveFailureMessage(error) };
      } finally {
        setMoving(false);
        pendingRef.current = null;
      }
      if (result.status === 'moved') {
        notify(t('context.project.moved', { project: target.name }), 'success');
      } else if (result.status === 'failed' || result.status === 'blocked') {
        notify(result.message || t('context.project.moveFailedFallback'), 'error');
      }
    },
    [ask, moveSessionToProject, notify, projects, session],
  );

  return (
    <div className="context-bar-wrap" ref={rootRef}>
      <div
        className="context-bar"
        role="group"
        aria-label={t('context.bar')}
        aria-busy={moving || undefined}
        data-testid="context-bar"
      >
        {project && switcher && (
          <div className="context-item">
            <button
              type="button"
              className={clsx('context-chip', 'context-project', picking && 'is-open')}
              data-context="project"
              data-testid="context-project"
              aria-haspopup="dialog"
              aria-expanded={picking}
              aria-label={t('context.project.chip', { name: project.label })}
              title={t('context.project.choose')}
              disabled={moving}
              onClick={() => setPicking((value) => !value)}
            >
              <span className="context-chip-glyph" aria-hidden="true">
                ▤
              </span>
              <span className="context-chip-text" data-project-label="1">
                {project.label}
              </span>
              <span className="context-chip-caret" aria-hidden="true">
                ▾
              </span>
            </button>
            {picking && (
              <div className="context-pop">
                <ProjectMenu
                  model={switcher}
                  onSelect={(id) => void pickProject(id)}
                  onClose={() => setPicking(false)}
                />
              </div>
            )}
          </div>
        )}

        {agent && (
          <button
            type="button"
            className="context-chip context-agent"
            data-context="agent"
            data-testid="context-agent"
            data-agent={agent.id || undefined}
            title={agent.title}
            aria-label={agent.title}
            onClick={() => notify(agent.note, 'info')}
          >
            <span className="context-chip-glyph" aria-hidden="true">
              ◇
            </span>
            <span className="context-chip-text">{agent.label}</span>
          </button>
        )}

        {mode === 'switch' ? (
          <span className="context-item context-model" data-context="model">
            <ModelPicker />
          </span>
        ) : (
          <span
            className="context-chip context-model is-readonly"
            data-context="model"
            data-testid="context-model-readonly"
            title={t('context.model.readonly')}
            aria-label={t('context.model.chip', { model: readonlyModel })}
          >
            <span className="context-chip-glyph" aria-hidden="true">
              ◆
            </span>
            <span className="context-chip-text">{readonlyModel}</span>
          </span>
        )}
      </div>

      {dialog && (
        <div
          ref={dialogRef}
          className="context-dialog"
          role="dialog"
          aria-modal="true"
          aria-label={t('context.project.moveTitle')}
          data-testid="context-move-dialog"
          data-project={dialog.project.id}
        >
          <p className="context-dialog-text">{dialog.question}</p>
          <div className="context-dialog-actions">
            <button type="button" className="btn" onClick={() => answer(false)}>
              {t('action.close')}
            </button>
            <button
              type="button"
              className="btn primary"
              data-testid="context-move-confirm"
              onClick={() => answer(true)}
            >
              {t('context.project.move')}
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
