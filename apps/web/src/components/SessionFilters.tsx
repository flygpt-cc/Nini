/**
 * Session filter row — the two dropdowns directly **under the search box**:
 *
 *   [项目 ▾ 全部项目]   [Agent ▾ Nini]
 *
 * The top-of-list project switcher used to live *above* the search input; the
 * user asked for both filters in one line under it, so this component owns the
 * row and the old `<ProjectSwitcher>` entry in the sidebar is gone (the
 * component itself stays: the composer's context bar opens the same menu).
 *
 * * **Project** — reuses `ProjectMenu` (全部项目 / 有会话 / 无会话 disclosure /
 *   「＋ 新建项目…」) so grouping, counts and the add-project dialog behave
 *   exactly as they did above the search box. The model is `null` without
 *   `projects.select` (a guest may list projects but not pick one — T818), and
 *   then the dropdown is simply not rendered.
 * * **Agent** — `所有 agent` + every `/api/agents` row, the `transport: core`
 *   one badged 「主引擎」. The model is `null` without a catalogue (old daemon),
 *   and then the dropdown is not rendered either: the list is all agents and a
 *   one-row menu would only be noise. The **default** pick is that core agent
 *   (`lib/sessionAgentFilter.ts`), so the sidebar opens on Nini's own sessions.
 *   The virtual echo fallback is never a row (T818).
 *
 * Both picks go through the store (`selectProject` / `selectAgentFilter`), which
 * resets the loaded rows + keyset cursor and pulls exactly one new first page;
 * this component only renders.
 */

import clsx from 'clsx';
import { useEffect, useRef, useState } from 'react';

import { t } from '../lib/i18n';
import { isMultiAgent } from '../lib/agents';
import { canAddProject } from '../lib/projectAdd';
import { canSelectProject, projectSwitcherModel } from '../lib/projects';
import { agentFilterModel, canUseAgentFilter } from '../lib/sessionAgentFilter';
import { useStore } from '../store/useStore';
import { ProjectAddDialog } from './ProjectAddDialog';
import { ProjectMenu } from './ProjectSwitcher';

/**
 * One dropdown: a trigger that names the current pick and a popover body.
 * Outside-click and Escape close it (the trigger is never dropped off the page).
 */
function Dropdown({
  testId,
  triggerLabel,
  keyLabel,
  value,
  align,
  children,
}: {
  testId: string;
  /** Accessible name (`选择项目` / `选择 Agent`). */
  triggerLabel: string;
  /** Short caption inside the trigger (`项目` / `Agent`) — saves a column. */
  keyLabel: string;
  /** Visible current pick. */
  value: string;
  /** `end` right-aligns the popover (the right-hand dropdown). */
  align?: 'end';
  children: (close: () => void) => React.ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement | null>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);

  useEffect(() => {
    if (!open) return;
    const onPointer = (event: PointerEvent) => {
      if (!(event.target instanceof Node)) return;
      if (rootRef.current?.contains(event.target)) return;
      setOpen(false);
    };
    window.addEventListener('pointerdown', onPointer);
    return () => window.removeEventListener('pointerdown', onPointer);
  }, [open]);

  const close = () => {
    setOpen(false);
    triggerRef.current?.focus();
  };

  return (
    <div className={clsx('session-project-switcher', align === 'end' && 'is-end')} ref={rootRef}>
      {/* The caption sits **above** the trigger: the sidebar is 258px wide, so
          two dropdowns side by side each get ~113px — enough for the value
          (`全部项目`), not for a label *and* the value on one line. */}
      <span className="session-filter-key">{keyLabel}</span>
      <button
        type="button"
        ref={triggerRef}
        className="session-project-trigger"
        data-testid={testId}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-label={triggerLabel}
        title={value}
        onClick={() => setOpen((current) => !current)}
      >
        <span className="session-project-value">{value}</span>
        <span className="session-project-caret" aria-hidden="true">
          ▾
        </span>
      </button>
      {open && children(close)}
    </div>
  );
}

export function SessionFilters() {
  const server = useStore((state) => state.server);
  const connectionMode = useStore((state) => state.connectionMode);
  const projects = useStore((state) => state.projects);
  const selectedProject = useStore((state) => state.selectedProject);
  const selectProject = useStore((state) => state.selectProject);
  const agents = useStore((state) => state.agents);
  const agentFilter = useStore((state) => state.agentFilter);
  const selectAgentFilter = useStore((state) => state.selectAgentFilter);
  /** The 「＋ 新建项目…」 dialog (reuses the flow the switcher owned). */
  const [adding, setAdding] = useState(false);

  // T818: the project dropdown is gated by `projects.select`, not
  // `projects.list`. A guest may be allowed to list projects and still not pick
  // one (the data layer then files sessions in the echo bucket); rendering the
  // selector there would only produce a 403 after the click.
  const projectModel = canSelectProject(
    server?.capabilities,
    server?.effective,
    connectionMode,
  )
    ? projectSwitcherModel({
        capabilities: server?.capabilities,
        projects,
        selected: selectedProject,
      })
    : null;
  // T840: the agent dropdown is a **router** control. A single-profile daemon
  // can now answer a catalogue too (so the picker names its external agent), but
  // its list has one agent per row and `?agent=<core>` is a 404 there — a
  // dropdown over it would only offer a way to empty the sidebar.
  // T1036 — intentional UI form difference between the two consoles: Web renders
  // this filter as a dropdown above the list, while the App renders an
  // `agent-chip` on the Sessions toolbar that opens `ProjectFilterSheet`. Both
  // gate on `isMultiAgent(capabilities)` and read the same catalogue; do not
  // "fix" one end to look like the other.
  // T1300 / T1302: only `agents.select` opens the agent filter entry — a
  // default guest (`agents.use` only) cannot pick another agent, and the
  // built-in-engine default would only empty the list against one. Old daemons
  // (no `effective`) keep the pre-T1300 multi-agent + catalogue behaviour.
  const agentModel =
    canUseAgentFilter(server?.effective) && isMultiAgent(server?.capabilities)
      ? agentFilterModel(agents, agentFilter)
      : null;
  if (!projectModel && !agentModel) return null;

  // The trigger names the scope (the count lives in the menu rows): the sidebar
  // is 258px wide, and `All projects (2)` does not fit a 113px column.
  const projectValue =
    projectModel?.options.find((option) => option.value === projectModel.selected)?.name ||
    t('project.all');
  const agentValue =
    agentModel?.options.find((option) => option.value === agentModel.selected)?.label ??
    agentModel?.all.label ??
    t('session.filter.allAgents');

  return (
    <div className="session-filters" data-testid="session-filters">
      {projectModel ? (
        <Dropdown
          testId="project-filter-trigger"
          triggerLabel={t('project.menu')}
          keyLabel={t('project.switcher')}
          value={projectValue}
        >
          {(close) => (
            <ProjectMenu
              model={projectModel}
              onSelect={(id) => {
                close();
                void selectProject(id);
              }}
              onClose={close}
              onAddProject={
                canAddProject(server?.capabilities)
                  ? () => {
                      close();
                      setAdding(true);
                    }
                  : undefined
              }
            />
          )}
        </Dropdown>
      ) : null}

      {agentModel && (
        <Dropdown
          testId="agent-filter-trigger"
          triggerLabel={agentModel.label}
          keyLabel={t('session.filter.agentKey')}
          value={agentValue}
          align="end"
        >
          {(close) => (
            <div
              className="session-project-pop is-end"
              role="dialog"
              aria-label={agentModel.label}
              data-testid="agent-filter-menu"
              onKeyDown={(event) => {
                if (event.key !== 'Escape') return;
                event.stopPropagation();
                close();
              }}
            >
              <button
                type="button"
                aria-current={agentModel.selected === '' ? 'true' : undefined}
                className={clsx(
                  'session-project-option',
                  agentModel.selected === '' && 'is-current',
                )}
                data-testid="agent-option-all"
                onClick={() => {
                  close();
                  void selectAgentFilter(null);
                }}
              >
                <span className="session-project-option-name">{agentModel.all.label}</span>
                {agentModel.selected === '' && (
                  <span className="session-project-option-check" aria-hidden="true">
                    ✓
                  </span>
                )}
              </button>
              {agentModel.options.map((option) => (
                <button
                  type="button"
                  key={option.value}
                  aria-current={option.value === agentModel.selected ? 'true' : undefined}
                  className={clsx(
                    'session-project-option',
                    option.value === agentModel.selected && 'is-current',
                  )}
                  data-testid={`agent-option-${option.value}`}
                  onClick={() => {
                    close();
                    void selectAgentFilter(option.value);
                  }}
                >
                  <span className="session-project-option-name">{option.label}</span>
                  {option.core && (
                    <span className="session-filter-core" data-testid="agent-core-badge">
                      {t('session.filter.core')}
                    </span>
                  )}
                  {option.value === agentModel.selected && (
                    <span className="session-project-option-check" aria-hidden="true">
                      ✓
                    </span>
                  )}
                </button>
              ))}
            </div>
          )}
        </Dropdown>
      )}

      {/* The dialog lives next to the row (not inside the popover) so the
          popover's outside-click / Escape handlers cannot close it mid-submit. */}
      {adding && <ProjectAddDialog onClose={() => setAdding(false)} />}
    </div>
  );
}
