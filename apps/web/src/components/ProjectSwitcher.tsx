/**
 * Project switcher — the dropdown above the session search.
 *
 * **Moved (session filters):** the sidebar entry now lives in the filter row
 * *under* the search box (`SessionFilters.tsx`, `project-filter-trigger`), and
 * `SessionList` no longer renders this wrapper. `ProjectSwitcher` itself is kept
 * for now because {@link ProjectMenu} — the grouping, the counts and
 * 「＋ 新建项目…」 — is still shared by two callers (the filter row and the
 * composer's context bar); delete or re-home the wrapper on request.
 *
 * `GET /api/projects` deliberately answers **every** registered root: the
 * service must not guess what the UI wants to show. With 19 roots and two of
 * them carrying sessions, a flat `<select>` drowns the two useful rows in
 * seventeen `(0)` lines. This control keeps the whole list (a new session has
 * to bind to a project, so an empty project must stay pickable) but groups it:
 *
 *   全部项目
 *   ── 有会话 ──          (header only when both blocks exist)
 *     nini-6a44f17c (15)
 *     jerry-ce6a8f5b (2)
 *   ▸ 无会话（17）         ← disclosure, collapsed by default, in-memory only
 *       …the empty roots, rendered only once opened…
 *
 * The picked project is never folded away (a zero-session scope stays visible),
 * and a pick is still exactly one `?project=<id>` list read — the store owns
 * the request, the persistence and the `404 project_not_found` fallback; this
 * component only renders the model from `lib/projects.ts`.
 *
 * {@link ProjectMenu} is exported on its own: the composer's context bar
 * (`ContextBar.tsx`) and the filter row (`SessionFilters.tsx`) open the *same*
 * list from their own triggers, so the entries can never disagree about
 * grouping, counts or the disclosure state.
 */

import clsx from 'clsx';
import { useEffect, useRef, useState } from 'react';

import { t } from '../lib/i18n';
import { switcherOptions, type ProjectSwitcher as ProjectSwitcherModel } from '../lib/projects';
import { ProjectAddDialog } from './ProjectAddDialog';

/**
 * The popover body: 全部项目, the 有会话 block, then the 无会话 disclosure.
 * Owns only the disclosure state (memory-only, collapsed by default).
 */
export function ProjectMenu({
  model,
  onSelect,
  onClose,
  onAddProject,
  initialEmptyOpen = false,
}: {
  model: ProjectSwitcherModel;
  /** `null` selects 全部项目. */
  onSelect: (project: string | null) => void;
  /** Escape: the caller closes its popover (focus restoration is its job). */
  onClose?: () => void;
  /**
   * 「＋ 新建项目…」 — both callers pass it and both gate it on the same
   * `canAddProject(capabilities)`: the sidebar's filter row and the composer's
   * context bar. Adding a project must not depend on which picker was opened.
   */
  onAddProject?: () => void;
  /**
   * Start with the 无会话 disclosure unfolded. Only read on mount (the popover
   * unmounts the menu, so a fresh mount always applies it). The context bar
   * re-opens its picker after a registration with this on: a brand-new project
   * has zero sessions, so otherwise the row the user just added would be the
   * one thing hidden behind 「▸ 无会话」.
   */
  initialEmptyOpen?: boolean;
}) {
  /** Disclosure state: memory only (no `localStorage`), collapsed by default. */
  const [emptyOpen, setEmptyOpen] = useState(initialEmptyOpen);
  // One row list for both disclosure states; the header + disclosure are
  // interleaved at fixed boundaries, so the rendered rows and the tested row
  // count can never disagree.
  const rows = switcherOptions(model, emptyOpen);
  const above = rows.slice(0, model.options.length); // [全部项目, ...active, ...lifted]
  const unfolded = rows.slice(model.options.length); // the 无会话 group, when open
  const activeRows = model.active;

  const renderOption = (option: (typeof model.options)[number]) => (
    <button
      type="button"
      key={option.value || 'all'}
      aria-current={option.value === model.selected ? 'true' : undefined}
      className={clsx('session-project-option', option.value === model.selected && 'is-current')}
      data-testid={`project-option-${option.value || 'all'}`}
      onClick={() => onSelect(option.value || null)}
    >
      <span className="session-project-option-name">{option.label}</span>
      {option.value === model.selected && (
        <span className="session-project-option-check" aria-hidden="true">
          ✓
        </span>
      )}
    </button>
  );

  return (
    <div
      className="session-project-pop"
      role="dialog"
      aria-label={t('project.menu')}
      data-testid="project-switcher-menu"
      onKeyDown={(event) => {
        if (event.key !== 'Escape') return;
        event.stopPropagation();
        onClose?.();
      }}
    >
      {renderOption(above[0])}
      {model.activeLabel && (
        <div className="session-project-group-head" role="presentation">
          {model.activeLabel}
        </div>
      )}
      {above.slice(1, 1 + activeRows.length).map(renderOption)}
      {above.slice(1 + activeRows.length).map(renderOption)}
      {model.emptyLabel && (
        <button
          type="button"
          className={clsx('session-project-disclosure', emptyOpen && 'is-open')}
          aria-expanded={emptyOpen}
          aria-label={
            emptyOpen
              ? t('project.group.collapse')
              : t('project.group.expand', { count: model.empty.length })
          }
          data-testid="project-empty-toggle"
          onClick={() => setEmptyOpen((value) => !value)}
        >
          <span className="session-project-caret" aria-hidden="true">
            {emptyOpen ? '▾' : '▸'}
          </span>
          <span>{model.emptyLabel}</span>
        </button>
      )}
      {emptyOpen && unfolded.map(renderOption)}
      {onAddProject && (
        <button
          type="button"
          className="session-project-add"
          data-testid="project-add-entry"
          onClick={() => onAddProject()}
        >
          {t('project.add.entry')}
        </button>
      )}
    </div>
  );
}

export function ProjectSwitcher({
  model,
  onSelect,
  canAddProject = false,
}: {
  model: ProjectSwitcherModel;
  /** `null` selects 全部项目. */
  onSelect: (project: string | null) => void;
  /** `workspaces` advertised: the menu grows 「＋ 新建项目…」 and its dialog. */
  canAddProject?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const [adding, setAdding] = useState(false);
  const rootRef = useRef<HTMLDivElement | null>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);

  // Click outside closes the popover; Escape closes it and puts focus back on
  // the trigger so keyboard users are never dropped at the top of the page.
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

  const pick = (value: string | null) => {
    close();
    onSelect(value);
  };

  const current = model.options.find((option) => option.value === model.selected) ?? model.all;

  return (
    <div className="session-project-bar">
      <span className="session-project-label">{model.label}</span>
      <div className="session-project-switcher" ref={rootRef}>
        <button
          type="button"
          ref={triggerRef}
          className="session-project-trigger"
          data-testid="project-switcher"
          aria-haspopup="dialog"
          aria-expanded={open}
          aria-label={t('project.menu')}
          title={current.label}
          onClick={() => setOpen((value) => !value)}
        >
          <span className="session-project-value">{current.label}</span>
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
              canAddProject
                ? () => {
                    setOpen(false);
                    setAdding(true);
                  }
                : undefined
            }
          />
        )}
      </div>
      {/* The dialog lives next to the switcher (not inside the popover) so the
          popover's outside-click / Escape handlers cannot close it mid-submit.
          On success the store re-reads the list and selects the new project;
          the dialog only reports and closes. */}
      {canAddProject && adding && (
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
