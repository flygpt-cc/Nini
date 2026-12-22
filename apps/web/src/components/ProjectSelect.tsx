/**
 * Reusable project dropdown for the **new-session** entry points (AgentLaunch,
 * the sidebar's `.session-create` row, and the composer's context bar).
 *
 * It is deliberately the same control as the session filter row and the open
 * session's project chip: `ProjectMenu` renders 全部项目 + 有会话 group + the
 * ▸ 无会话 disclosure (menu items keep `data-testid="project-option-*"`) and
 * 「＋ 新建项目…」 when the daemon advertises `workspaces`.
 *
 * Two rules ride on the shared model, never duplicated here:
 *
 *   - **Capability gate.** Without `projects.select` (or without a project
 *     capability at all) `canSelectProject` / `projectSwitcherModel` return
 *     `null`, and the component renders **nothing** — an old daemon or a guest
 *     sees the exact pre-project DOM.
 *   - **One scope for the new session.** A pick only calls the store's
 *     `selectProject(id)` (persists the choice + re-reads the list scope);
 *     `useStore.newSession()` already sends `project` from `selectedProject`,
 *     so the list the user is looking at and the project the new session is
 *     filed under can never disagree.
 */

import clsx from 'clsx';
import { useEffect, useMemo, useRef, useState } from 'react';

import { t } from '../lib/i18n';
import { canAddProject } from '../lib/projectAdd';
import { canSelectProject, projectSwitcherModel } from '../lib/projects';
import { useLang } from '../lib/useLang';
import { useStore } from '../store/useStore';
import { ProjectAddDialog } from './ProjectAddDialog';
import { ProjectMenu } from './ProjectSwitcher';

export function ProjectSelect({
  id,
  testId = 'new-session-project-trigger',
  className,
  showLabel = true,
}: {
  /** Optional id for a `<label for>`; the trigger also carries `data-testid`. */
  id?: string;
  /** Explicit hook for tests/automation (see `data-testid`). */
  testId?: string;
  className?: string;
  /** Show the short 「项目」 caption before the trigger. */
  showLabel?: boolean;
}) {
  // Labels are copy: a language flip must re-render the menu and trigger.
  useLang();
  const server = useStore((state) => state.server);
  const connectionMode = useStore((state) => state.connectionMode);
  const projects = useStore((state) => state.projects);
  const selectedProject = useStore((state) => state.selectedProject);
  const selectProject = useStore((state) => state.selectProject);
  const [open, setOpen] = useState(false);
  const [adding, setAdding] = useState(false);
  const rootRef = useRef<HTMLDivElement | null>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);

  const model = useMemo(() => {
    if (!canSelectProject(server?.capabilities, server?.effective, connectionMode)) return null;
    return projectSwitcherModel({
      capabilities: server?.capabilities,
      projects,
      selected: selectedProject,
    });
  }, [server?.capabilities, server?.effective, connectionMode, projects, selectedProject]);

  // Click outside closes the popover; Escape is handled by the menu itself and
  // puts focus back on the trigger (keyboard users are never dropped at top).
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

  // No `projects.select`, no `projects.list`, old daemon / guest: render nothing.
  if (!model) return null;

  const canAdd = canAddProject(server?.capabilities);
  const close = () => {
    setOpen(false);
    triggerRef.current?.focus();
  };
  const pick = (value: string | null) => {
    close();
    // Persists the pick and re-reads the list under the same scope; the next
    // `newSession()` files the session under it (contract §3.1).
    void selectProject(value);
  };
  const current =
    model.options.find((option) => option.value === model.selected)?.name || t('project.all');

  return (
    <div className={clsx('project-select', className)} ref={rootRef}>
      {showLabel && <span className="project-select-label">{t('project.switcher')}</span>}
      <div className="session-project-switcher">
        <button
          id={id}
          type="button"
          ref={triggerRef}
          className="session-project-trigger"
          data-testid={testId}
          aria-haspopup="dialog"
          aria-expanded={open}
          aria-label={t('project.menu')}
          title={current}
          onClick={() => setOpen((value) => !value)}
        >
          <span className="session-project-value">{current}</span>
          <span className="session-project-caret" aria-hidden="true">
            ▾
          </span>
        </button>
        {open && (
          <ProjectMenu
            model={model}
            onSelect={pick}
            onClose={close}
            onAddProject={
              canAdd
                ? () => {
                    setOpen(false);
                    setAdding(true);
                  }
                : undefined
            }
          />
        )}
      </div>
      {/* Sibling of the switcher (not inside the popover) so outside-click /
          Escape cannot tear it down mid-submit. On success the store refreshes
          the list and selects the new row (default `select: true`). */}
      {canAdd && adding && (
        <ProjectAddDialog
          onClose={() => {
            setAdding(false);
            triggerRef.current?.focus();
          }}
        />
      )}
    </div>
  );
}
