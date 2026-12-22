/**
 * 会话上下文行 — 悬浮输入卡**内部**的下沿：`[项目 · 路径] [agent] [模型 ▾]`。
 *
 * 用户反馈（2026-12-07）：路径/项目映射、agent、模型切换前置在头部会让会话顶部
 * 信息过载；它们其实都是「这一轮从哪跑、用谁跑、用哪个模型」的输入参数，放在
 * composer 下面更顺。第二轮反馈把这行搬进卡片：输入区 + 选择器是一张悬浮卡，
 * 这行只用一条 1px 内分隔与输入区分开（同一个圆角、同一个背景）。
 * 规则与文案都在 `lib/contextBar.ts`，这里只负责渲染和交互：
 *
 *   - 项目 chip：点击打开**同一个**项目选择器（`ProjectMenu`，与侧栏共用一个
 *     分组模型），选中别的项目后二次确认，确认才 `PATCH … {cwd}`；菜单底部
 *     的「＋ 新建项目…」（daemon 有 `workspaces` 时才出现，与侧栏同一道门）
 *     打开 `ProjectAddDialog`，注册成功后菜单原地重开一次，新项目就在列表里；
 *     **不**自动把当前会话迁过去 —— 移动仍要用户自己点；
 *   - agent chip：T1091 — 多选项目录时可改绑（PATCH `{agent}`）：501 说不支持、
 *     无重试；422 给出可选 agent 一键换；没有别的 agent 时点击只弹说明；
 *   - 模型 chip：T818 三态 —— 主引擎（nini）在时就是 ModelPicker 本身
 *     （`PATCH … {model}` / 新会话 `PUT default`）；其它 agent 只给一行只读文案
 *     「模型由该 agent 自己管理」；`engine === "echo"` 时 agent / 项目两项不渲染，
 *     但模型 chip **保留** ModelPicker（T1113：它是 `ProviderDialog` 的唯一入口，
 *     演示态必须能配置第一个真实 provider；文案不出现 echo）。
 *
 * 能力位缺失时的降级（三处都必须成立）：
 *
 *   - 无 `projects.select` → {@link projectChip} 返回 `null`，项目 chip 不渲染
 *     （`projects.list` 只说明有项目行，不代表能选项目）；
 *   - 无 `sessions.model` → nini 的会话模型退回只读文本；
 *   - echo 会话 → agent / 项目不渲染，模型 chip 保留（见 `lib/engine.ts#modelControlMode`）。
 *
 * 视觉：去胶囊 —— 静息态只有文字和 `·`，hover 才有浅底；模型前不再挂 ◆，
 * 只保留 `▾`。行在 `.chat-scroll` 之外（属于底部覆盖层），永远不参与消息流
 * 高度，所以滚动锚定（`stableView` / `e2e-scroll`）不受影响。
 *
 * `steerHint`：唯一还会出现的键盘提示 —— 运行中且有草稿时，行尾补一句
 * `⏎ 插话 · ⌘/Ctrl+Enter 排队`。常驻的 `Enter 发送 · Shift+Enter 换行` 已删除。
 */

import clsx from 'clsx';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import { t } from '../lib/i18n';
import { modelSwitchBlock } from '../lib/agentCaps';
import {
  agentChip,
  modelChipLabel,
  modelChipMode,
  moveFailureMessage,
  newSessionProjectChip,
  projectChip,
  runProjectMove,
  type ContextProject,
  type ModelChipMode,
  type ProjectMoveStatus,
} from '../lib/contextBar';
import {
  agentManagedModelLabel,
  engineAgent,
  engineChoices,
  isEchoEngine,
  isNiniEngine,
  modelControlMode,
  newSessionEngine,
  sessionEngine,
  type ModelControlMode,
} from '../lib/engine';
import type { SwitchAgentOutcome } from '../lib/sessionAgent';
import { projectSwitcherModel } from '../lib/projects';
import { canAddProject } from '../lib/projectAdd';
import { useLang } from '../lib/useLang';
import { useStore } from '../store/useStore';
import { ModelPicker } from './ModelPicker';
import { ProjectAddDialog } from './ProjectAddDialog';
import { ProjectMenu } from './ProjectSwitcher';
import { GitChip } from './GitChip';
import { LoopChip } from './LoopChip';

export function ContextBar({
  steerHint = false,
  steerQueue = true,
  steerUnavailable = false,
}: { steerHint?: boolean; steerQueue?: boolean; steerUnavailable?: boolean } = {}) {
  // Every label here is copy (`agent 在创建会话时确定…`), so a language flip
  // must re-render the whole bar.
  useLang();
  const session = useStore((state) =>
    state.activeSessionId ? state.sessions[state.activeSessionId] : undefined,
  );
  const server = useStore((state) => state.server);
  const connectionMode = useStore((state) => state.connectionMode);
  const capabilities = server?.capabilities;
  const serverModel = server?.model ?? null;
  const projects = useStore((state) => state.projects);
  const selectedProject = useStore((state) => state.selectedProject);
  const selectProject = useStore((state) => state.selectProject);
  const agents = useStore((state) => state.agents);
  const agentSelection = useStore((state) => state.agentSelection);
  const notify = useStore((state) => state.notify);
  const moveSessionToProject = useStore((state) => state.moveSessionToProject);
  const switchSessionAgent = useStore((state) => state.switchSessionAgent);
  // Writable roots (workspace ∪ registered project roots) decide whether a move
  // can run directly or must register the directory first (§「项目可选但不可
  // 移动」). Read lazily: the move asks for it only when it might register.
  const roots = useStore((state) => state.workspaceRoots);
  const ensureWorkspaceRoots = useStore((state) => state.ensureWorkspaceRoots);
  const registerProjectRoot = useStore((state) => state.registerProjectRoot);

  /**
   * T818 — the engine this bar describes. An open conversation answers from its
   * row (`session.engine`, with the pre-T812 `agent/model` inference); the
   * new-session state answers from the picker's current row. Echo hides the
   * project/agent chips but keeps the model picker (T1113).
   */
  const engine = useMemo(
    () => (session ? sessionEngine(session) : newSessionEngine(agents, server, agentSelection)),
    [session, agents, server, agentSelection],
  );
  const echo = isEchoEngine(engine);
  const control: ModelControlMode = modelControlMode({
    engine,
    hasSession: Boolean(session),
    capabilities,
  });

  // Derived from the store row, so a PATCH acknowledgement that replaces the
  // row (`project_id` / `path` / `cwd`) re-renders the chip immediately.
  // `projectChip` itself requires `projects.select`; echo has no project at all.
  const project = useMemo(
    () =>
      echo
        ? null
        : projectChip({
            capabilities,
            effective: server?.effective,
            transport: connectionMode,
            projects,
            session,
          }),
    [echo, capabilities, server?.effective, connectionMode, projects, session],
  );
  // T1362 — the no-session (new-session) state has no row to name a project
  // from, so its chip follows the stored pick instead: 「全部项目」 or the
  // selected project's name. Same capability gate as `projectChip`; echo still
  // has no project.
  const newProject = useMemo(
    () =>
      echo || session
        ? null
        : newSessionProjectChip({
            capabilities,
            effective: server?.effective,
            transport: connectionMode,
            projects,
            selected: selectedProject,
          }),
    [echo, session, capabilities, server?.effective, connectionMode, projects, selectedProject],
  );
  const switcher = useMemo(
    () =>
      project || newProject
        ? projectSwitcherModel({
            capabilities,
            projects,
            selected: project ? project.projectId : selectedProject,
          })
        : null,
    [capabilities, projects, project, newProject, selectedProject],
  );
  const agent = useMemo(
    () => (echo ? null : agentChip({ catalogue: agents, session, engine })),
    [echo, agents, session, engine],
  );
  // T1091 — the other selectable agents for a session rebind (built-in first,
  // then `/api/agents`; the current engine is not offered as a "switch").
  const agentChoices = useMemo(() => {
    if (echo || !session) return [];
    return engineChoices(agents, server).filter(
      (choice) => choice.id !== engine && !(choice.core && isNiniEngine(engine)),
    );
  }, [echo, session, agents, server, engine]);
  const canSwitchAgent = Boolean(session && agentChoices.length > 0);
  const [agentMenuOpen, setAgentMenuOpen] = useState(false);
  const [agentBusy, setAgentBusy] = useState<string | null>(null);
  const [agentOutcome, setAgentOutcome] = useState<SwitchAgentOutcome | null>(null);
  // §35.5 gate: a *session* switches the model only when the daemon AND this
  // conversation's agent both declare `sessions.model`. The reason decides the
  // read-only chip's tooltip; the picker is not mounted at all when blocked.
  const modelBlock = useMemo(
    () => modelSwitchBlock(capabilities, agents, session, Boolean(session)),
    [capabilities, agents, session],
  );
  const canSwitch =
    control === 'picker' &&
    (modelChipMode({ capabilities, hasSession: Boolean(session) }) === 'switch' || !session) &&
    !modelBlock;
  const mode: ModelChipMode = canSwitch ? 'switch' : 'readonly';
  const managedModel = Boolean(engine && !isEchoEngine(engine) && !isNiniEngine(engine));
  // T818: the read-only line follows the **agent**, not the daemon default —
  // `/api/agents[].model` is what that agent reports for a new session.
  const engineRow = useMemo(() => engineAgent(agents, engine), [agents, engine]);
  const modelShown = session?.model ?? engineRow?.model ?? serverModel;
  const modelTooltip =
    control === 'hidden'
      ? ''
      : managedModel
        ? t('engine.model.agentManaged')
        : modelBlock === 'agent'
          ? t('context.model.agentDisabled')
          : t('context.model.readonly');
  const readonlyModel = managedModel
    ? agentManagedModelLabel(modelShown)
    : modelChipLabel(modelShown, t('model.none'));

  const [picking, setPicking] = useState(false);
  /**
   * The 「＋ 新建项目…」 dialog. Deliberately its **own** boolean: the picker
   * closes when it opens, and the dialog must not be torn down by the popover's
   * outside-click / Escape handlers (it is rendered next to the bar, not
   * inside the popover).
   */
  const [adding, setAdding] = useState(false);
  /**
   * True only for the picker that re-opens **after** a successful registration:
   * the new project has no sessions, so the menu must unfold 「▸ 无会话」 for the
   * row to be clickable right away. Cleared whenever the picker closes, so the
   * next manual open is the ordinary collapsed one.
   */
  const [revealNew, setRevealNew] = useState(false);
  /** Same gate as the sidebar's filter row: no `workspaces` ⇒ no entry at all. */
  const canAdd = canAddProject(capabilities);
  /** The confirm dialog's copy; `null` while it is closed. */
  const [dialog, setDialog] = useState<{ project: ContextProject; question: string } | null>(null);
  /** The pick being confirmed (read synchronously by `ask`). */
  const pendingRef = useRef<ContextProject | null>(null);
  const answerRef = useRef<((ok: boolean) => void) | null>(null);
  const dialogRef = useRef<HTMLDivElement | null>(null);
  const [moving, setMoving] = useState(false);
  const rootRef = useRef<HTMLDivElement | null>(null);

  // T1091 — clicking outside the agent popover (or its chip) closes it; the
  // popover never traps the page. A failed switch stays open to show its copy.
  useEffect(() => {
    if (!agentMenuOpen) return;
    const onPointer = (event: PointerEvent) => {
      if (!(event.target instanceof Element)) return;
      if (
        event.target.closest('.context-agent-pop') ||
        event.target.closest('[data-testid="context-agent"]')
      ) {
        return;
      }
      setAgentMenuOpen(false);
      setAgentOutcome(null);
    };
    window.addEventListener('pointerdown', onPointer);
    return () => window.removeEventListener('pointerdown', onPointer);
  }, [agentMenuOpen]);

  const toggleAgentMenu = () => {
    if (!canSwitchAgent) {
      notify(agent?.note ?? '', 'info');
      return;
    }
    setAgentOutcome(null);
    setAgentMenuOpen((open) => !open);
  };

  const pickAgent = useCallback(
    async (agentId: string) => {
      if (!session) return;
      setAgentBusy(agentId);
      setAgentOutcome(null);
      try {
        const outcome = await switchSessionAgent(session.id, agentId);
        if (outcome.ok) {
          const label = agentChoices.find((choice) => choice.id === agentId)?.label ?? agentId;
          setAgentMenuOpen(false);
          notify(t('context.agent.switched', { agent: label }), 'success');
          return;
        }
        setAgentOutcome(outcome);
      } finally {
        setAgentBusy(null);
      }
    },
    [agentChoices, notify, session, switchSessionAgent],
  );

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

  // A closed picker forgets 「show me the row that was just added」: the unfold is
  // good for exactly one opening (the one right after a registration).
  useEffect(() => {
    if (!picking) setRevealNew(false);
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
   * Publish the context row's height as `--context-bar-h`.
   *
   * 2026-12-07: the row lives **inside** the composer card (bottom of the same
   * floating dock), so this is only the row's own height (no bottom margin any
   * more). Two consumers use it: the card's left rail stops above the 1px
   * divider, and the phone rules keep a degraded `--composer-h + --context-bar-h`
   * fallback for the frame before `ComposerDock` publishes `--composer-dock-h`.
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
      // T1362: in the new-session state the chip only chooses the project the
      // next session is filed under — `selectProject` persists the pick and
      // re-reads the list scope. There is no session to move: no confirm
      // dialog and no PATCH.
      if (!session) {
        void selectProject(id);
        return;
      }
      // `null` is 全部项目 — a *list* scope, not a session move.
      if (!id) return;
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
          capabilities,
          roots,
          loadRoots: ensureWorkspaceRoots,
          confirm: ask,
          move: moveSessionToProject,
          register: registerProjectRoot,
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
    [
      ask,
      moveSessionToProject,
      notify,
      projects,
      session,
      capabilities,
      roots,
      ensureWorkspaceRoots,
      registerProjectRoot,
      selectProject,
    ],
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
        {/* 设计 §5：托管 chip 在行首，与 项目/agent/模型 同排。能力位缺失时
            `LoopChip` 自己返回 null（连入口都不渲染）。 */}
        <LoopChip />
        {/* 只有当前目录是 git 仓库根目录时才出现（GitChip 自己探测）。 */}
        <GitChip />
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
              <span className="context-chip-text" data-project-label="1">
                {project.label}
              </span>
            </button>
            {picking && (
              <div className="context-pop">
                <ProjectMenu
                  model={switcher}
                  initialEmptyOpen={revealNew}
                  onSelect={(id) => void pickProject(id)}
                  onClose={() => setPicking(false)}
                  onAddProject={
                    canAdd
                      ? () => {
                          // The popover goes away first: its outside-click
                          // listener must not race the dialog that replaces it.
                          setRevealNew(false);
                          setPicking(false);
                          setAdding(true);
                        }
                      : undefined
                  }
                />
              </div>
            )}
          </div>
        )}

        {/* T1362: new-session state — same chip/menu, but a pick only calls
            `selectProject` (no move confirmation, no PATCH). Echo never gets
            here (`newProject` is null for echo). */}
        {!project && newProject && switcher && (
          <div className="context-item">
            <button
              type="button"
              className={clsx('context-chip', 'context-project', picking && 'is-open')}
              data-context="project"
              data-testid="context-project"
              aria-haspopup="dialog"
              aria-expanded={picking}
              aria-label={t('context.project.chip', { name: newProject.label })}
              title={t('context.project.chooseNew')}
              onClick={() => setPicking((value) => !value)}
            >
              <span className="context-chip-text" data-project-label="1">
                {newProject.label}
              </span>
            </button>
            {picking && (
              <div className="context-pop">
                <ProjectMenu
                  model={switcher}
                  initialEmptyOpen={revealNew}
                  onSelect={(id) => void pickProject(id)}
                  onClose={() => setPicking(false)}
                  onAddProject={
                    canAdd
                      ? () => {
                          setRevealNew(false);
                          setPicking(false);
                          setAdding(true);
                        }
                      : undefined
                  }
                />
              </div>
            )}
          </div>
        )}

        {agent && (
          <div className="context-item">
            <button
              type="button"
              className={clsx('context-chip context-agent', agentMenuOpen && 'is-open')}
              data-context="agent"
              data-testid="context-agent"
              data-agent={agent.id || undefined}
              title={agent.title}
              aria-label={agent.title}
              aria-haspopup={canSwitchAgent ? 'listbox' : undefined}
              aria-expanded={canSwitchAgent ? agentMenuOpen : undefined}
              onClick={toggleAgentMenu}
            >
              <span className="context-chip-text">{agent.label}</span>
            </button>
          </div>
        )}

        {control !== 'hidden' &&
          (mode === 'switch' ? (
            <span className="context-item context-model" data-context="model">
              <ModelPicker />
            </span>
          ) : (
            <span
              className="context-item context-chip context-model is-readonly"
              data-context="model"
              data-testid="context-model-readonly"
              title={modelTooltip}
              aria-label={t('context.model.chip', { model: readonlyModel })}
            >
              <span className="context-chip-text">{readonlyModel}</span>
            </span>
          ))}

        {/* 唯一保留的键盘提示：运行中 + 有草稿才出现，行尾弱化一句。 */}
        {steerUnavailable ? (
          // 该 agent 不支持插话（opencode / workbuddy）：回车会排队，先说清楚。
          <span
            className="context-steer-hint"
            data-composer-steer-hint="unavailable"
            title={t('context.steerUnavailable')}
          >
            {t('context.steerUnavailable')}
          </span>
        ) : steerHint ? (
          <span className="context-steer-hint" data-composer-steer-hint="1">
            {steerQueue ? t('context.steerHint') : t('context.steerHint.noQueue')}
          </span>
        ) : null}
      </div>

      {agentMenuOpen && agent && session && (
        <div
          className="context-agent-pop"
          role="listbox"
          aria-label={t('context.agent.switchTitle')}
          data-testid="agent-switch-menu"
        >
          <p className="context-agent-pop-title">{t('context.agent.switchTitle')}</p>
          {agentBusy && (
            <p className="muted small" data-testid="agent-switch-busy">
              {t('context.agent.switching')}
            </p>
          )}
          {(!agentOutcome || agentOutcome.kind === 'failed') && (
            <div className="context-agent-options" data-testid="agent-switch-options">
              {agentChoices.map((choice) => (
                <button
                  key={choice.id}
                  type="button"
                  role="option"
                  aria-selected={false}
                  className="context-agent-option"
                  data-testid={`agent-switch-option-${choice.id}`}
                  data-agent={choice.id}
                  disabled={agentBusy !== null}
                  onClick={() => void pickAgent(choice.id)}
                >
                  {choice.label}
                </button>
              ))}
            </div>
          )}
          {agentOutcome && (
            <div
              className={clsx('context-agent-result', `is-${agentOutcome.kind}`)}
              data-testid={`agent-switch-${agentOutcome.kind}`}
            >
              <p className="context-agent-result-text">{agentOutcome.message}</p>
              {agentOutcome.kind === 'not_available' && (agentOutcome.options?.length ?? 0) > 0 && (
                <div className="context-agent-options" data-testid="agent-switch-available">
                  {agentOutcome.options?.map((option) => (
                    <button
                      key={option.id}
                      type="button"
                      className="context-agent-option"
                      data-testid={`agent-switch-pick-${option.id}`}
                      data-agent={option.id}
                      disabled={agentBusy !== null}
                      onClick={() => void pickAgent(option.id)}
                    >
                      {option.label}
                    </button>
                  ))}
                </div>
              )}
            </div>
          )}
        </div>
      )}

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
      {/* Sibling of the bar (never inside `.context-pop`): the popover's
          outside-click / Escape handlers can no longer close it mid-submit.
          On success the picker re-opens **once** so the new row is one click
          away; the session itself is not moved — that is still the user's pick. */}
      {adding && (
        <ProjectAddDialog
          keepScope
          onClose={() => setAdding(false)}
          onAdded={() => {
            // Unfold 「无会话」 once: the row that was just registered lives there.
            setRevealNew(true);
            setAdding(false);
            setPicking(true);
          }}
        />
      )}
    </div>
  );
}
