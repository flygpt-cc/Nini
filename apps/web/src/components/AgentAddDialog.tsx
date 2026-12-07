/**
 * 「添加 Agent」 弹窗 + 「移除 agent」 二次确认.
 *
 * Both are only reachable from `AgentPicker` when `/api/info.capabilities`
 * carries `agents.manage` **and** `GET /api/agents/presets` answered 200 (see
 * `lib/agentAdd.ts#canManageAgents`). The wire calls live in the store, which
 * delegates to `lib/agentAdd.ts`; this file only renders and keeps keyboard
 * focus inside the dialog (Esc / Tab / Enter), matching `SessionDeleteDialog`.
 */

import { useCallback, useEffect, useRef, useState, type RefObject } from 'react';

import {
  agentAddClosesDialog,
  agentAddFailure,
  agentPresetCardView,
  hasAgentCreateErrors,
  validateAgentCreate,
  type AgentCreateErrors,
  type AgentCreateInput,
  type AgentPreset,
} from '../lib/agentAdd';
import type { AgentInfo } from '../lib/agents';
import { t } from '../lib/i18n';
import { useLang } from '../lib/useLang';
import { useStore } from '../store/useStore';

const FOCUSABLE =
  'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

/** True when `how_to_fix` is a URL and should render as a link. */
function isLink(value: string): boolean {
  return /^https?:\/\//i.test(value);
}

/**
 * Shared keyboard contract for the two dialogs:
 *  - Esc closes (ignored while a request is in flight);
 *  - Tab / Shift+Tab cycle inside the dialog;
 *  - Enter confirms unless focus is on a button/textarea (those own Enter).
 */
function useDialogKeys(
  ref: RefObject<HTMLDivElement | null>,
  options: { busy: boolean; onClose: () => void; onEnter: () => void },
) {
  const { busy, onClose, onEnter } = options;
  const onKeyDown = useCallback(
    (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        if (busy) return;
        event.preventDefault();
        onClose();
        return;
      }
      const root = ref.current;
      if (!root) return;
      if (event.key === 'Enter') {
        const target = event.target as HTMLElement | null;
        const tag = target?.tagName ?? '';
        if (busy || tag === 'BUTTON' || tag === 'TEXTAREA') return;
        if (!root.contains(target)) return;
        event.preventDefault();
        onEnter();
        return;
      }
      if (event.key !== 'Tab') return;
      const focusable = Array.from(root.querySelectorAll<HTMLElement>(FOCUSABLE)).filter(
        (element) => element.offsetParent !== null || element === document.activeElement,
      );
      if (focusable.length === 0) {
        event.preventDefault();
        return;
      }
      const first = focusable[0];
      const last = focusable[focusable.length - 1];
      const active = document.activeElement as HTMLElement | null;
      if (event.shiftKey && (active === first || !root.contains(active))) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && active === last) {
        event.preventDefault();
        first.focus();
      }
    },
    [busy, onClose, onEnter, ref],
  );
  useEffect(() => {
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [onKeyDown]);
}

/**
 * One preset card. Kept exported and hook-free so the node test can pin the
 * fields it renders (name, detail, disabled state, how_to_fix, login link).
 */
export function AgentPresetCard({
  preset,
  selected,
  onPick,
}: {
  preset: AgentPreset;
  selected: boolean;
  onPick: (preset: AgentPreset) => void;
}) {
  const view = agentPresetCardView(preset);
  return (
    <div
      className={`agent-preset-card${selected ? ' is-selected' : ''}${
        view.disabled ? ' is-disabled' : ''
      }`}
      data-testid="agent-preset-card"
      data-preset={view.id}
      data-available={String(!view.disabled)}
    >
      <button
        type="button"
        className="agent-preset-pick"
        disabled={view.disabled}
        aria-pressed={selected}
        onClick={() => onPick(preset)}
      >
        <span className="agent-preset-head">
          <span className="agent-preset-name">{view.name}</span>
          {view.authRequired && (
            <span className="agent-preset-badge" data-testid="agent-preset-auth">
              {t('agentAdd.authBadge')}
            </span>
          )}
          {view.disabled && <span className="agent-preset-off">{t('agentAdd.unavailable')}</span>}
        </span>
        {view.detail && <span className="agent-preset-detail">{view.detail}</span>}
      </button>
      {view.howToFix && (
        <span className="agent-preset-fix" data-testid="agent-preset-howtofix">
          <span className="agent-preset-fix-label">{t('agentAdd.howToFix')}：</span>
          {isLink(view.howToFix) ? (
            <a href={view.howToFix} target="_blank" rel="noopener">
              {view.howToFix}
            </a>
          ) : (
            <span>{view.howToFix}</span>
          )}
        </span>
      )}
      {view.authRequired && (
        <a
          className="agent-preset-login"
          href={view.authUrl}
          target="_blank"
          rel="noopener"
          data-testid="agent-preset-login"
        >
          {t('agentAdd.login')}
        </a>
      )}
    </div>
  );
}

/** The add dialog: preset cards on top, a collapsible custom form below. */
export function AgentAddDialog({ onClose }: { onClose: () => void }) {
  useLang();
  const presets = useStore((state) => state.agentPresets);
  const loadAgentPresets = useStore((state) => state.loadAgentPresets);
  const createAgent = useStore((state) => state.createAgent);
  const workspace = useStore((state) => state.server?.workspace ?? '');

  const [selected, setSelected] = useState<string | null>(null);
  const [customOpen, setCustomOpen] = useState(false);
  const [id, setId] = useState('');
  const [name, setName] = useState('');
  const [command, setCommand] = useState('');
  const [cwd, setCwd] = useState(workspace);
  const [errors, setErrors] = useState<AgentCreateErrors>({});
  const [error, setError] = useState<string | null>(null);
  const [phase, setPhase] = useState<'idle' | 'busy' | 'restarting'>('idle');

  const dialogRef = useRef<HTMLDivElement>(null);
  const cancelRef = useRef<HTMLButtonElement>(null);
  const busy = phase !== 'idle';

  useEffect(() => {
    cancelRef.current?.focus();
  }, []);

  // The bootstrap read may have raced the dialog, or the daemon may have
  // rotated ids; one idempotent refresh keeps the list honest.
  useEffect(() => {
    if (!presets) void loadAgentPresets();
  }, [presets, loadAgentPresets]);

  const selectedPreset = presets?.items.find((item) => item.id === selected) ?? null;

  const pickPreset = (preset: AgentPreset) => {
    setSelected(preset.id);
    setCustomOpen(false);
    setErrors({});
    setError(null);
  };

  const openCustom = () => {
    setSelected(null);
    setCustomOpen(true);
    setError(null);
  };

  const submit = useCallback(async () => {
    if (phase === 'busy') return;
    const input: AgentCreateInput = selectedPreset
      ? { preset: selectedPreset, id: '', name: '', command: '', cwd: cwd.trim() }
      : { preset: null, id, name, command, cwd: cwd || workspace };
    if (!selectedPreset) {
      const found = validateAgentCreate(input);
      setErrors(found);
      if (hasAgentCreateErrors(found)) return;
    }
    setErrors({});
    setError(null);
    setPhase('busy');
    const outcome = await createAgent(input);
    if (!outcome.ok) {
      const failure = agentAddFailure(outcome);
      const message = outcome.message ?? '';
      setError(
        failure.key
          ? t(failure.key, { message })
          : (failure.message ?? t('agentAdd.error.failed', { message })),
      );
      setPhase('idle');
      return;
    }
    if (outcome.restarting) {
      // The daemon is going down to pick up the new agent; the connection is
      // already being rebuilt through the existing reconnect path.
      setPhase('restarting');
      return;
    }
    if (agentAddClosesDialog(outcome)) onClose();
  }, [createAgent, cwd, id, name, command, onClose, phase, selectedPreset, workspace]);

  useDialogKeys(dialogRef, {
    busy,
    onClose,
    onEnter: () => void submit(),
  });

  return (
    <div
      className="modal-backdrop"
      onMouseDown={(event) => {
        if (event.target !== event.currentTarget || busy) return;
        onClose();
      }}
    >
      <div
        ref={dialogRef}
        className="modal agent-add-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby="agent-add-title"
        data-testid="agent-add-dialog"
        data-phase={phase}
      >
        <h2 id="agent-add-title">{t('agentAdd.title')}</h2>
        <p className="insights-hint">{t('agentAdd.hint')}</p>

        <section className="agent-add-section">
          <h3 className="agent-add-label">{t('agentAdd.presets')}</h3>
          <div className="agent-preset-list">
            {(presets?.items ?? []).map((preset) => (
              <AgentPresetCard
                key={preset.id}
                preset={preset}
                selected={selected === preset.id}
                onPick={pickPreset}
              />
            ))}
          </div>
          {presets && presets.items.length === 0 && (
            <p className="insights-hint" data-testid="agent-preset-empty">
              {t('agentAdd.customHint')}
            </p>
          )}
        </section>

        <section className="agent-add-section">
          <button
            type="button"
            className="agent-add-custom-toggle"
            aria-expanded={customOpen}
            data-testid="agent-add-custom-toggle"
            onClick={() => {
              if (customOpen) setCustomOpen(false);
              else openCustom();
            }}
          >
            <span aria-hidden="true">{customOpen ? '−' : '＋'}</span> {t('agentAdd.custom')}
          </button>
          {customOpen && (
            <div className="agent-add-custom" data-testid="agent-add-custom">
              <p className="insights-hint">{t('agentAdd.customHint')}</p>
              <label className="agent-add-field">
                <span>{t('agentAdd.field.id')}</span>
                <input
                  value={id}
                  onChange={(event) => setId(event.target.value)}
                  aria-invalid={Boolean(errors.id)}
                  data-testid="agent-add-id"
                />
              </label>
              {errors.id && <p className="agent-add-error">{t(errors.id)}</p>}
              <label className="agent-add-field">
                <span>{t('agentAdd.field.name')}</span>
                <input
                  value={name}
                  onChange={(event) => setName(event.target.value)}
                  aria-invalid={Boolean(errors.name)}
                  data-testid="agent-add-name"
                />
              </label>
              {errors.name && <p className="agent-add-error">{t(errors.name)}</p>}
              <label className="agent-add-field">
                <span>{t('agentAdd.field.command')}</span>
                <input
                  value={command}
                  placeholder={'codebuddy --acp'}
                  onChange={(event) => setCommand(event.target.value)}
                  aria-invalid={Boolean(errors.command)}
                  data-testid="agent-add-command"
                />
              </label>
              {errors.command ? (
                <p className="agent-add-error">{t(errors.command)}</p>
              ) : (
                <p className="agent-add-hint">{t('agentAdd.commandHint')}</p>
              )}
              <label className="agent-add-field">
                <span>{t('agentAdd.field.cwd')}</span>
                <input
                  value={cwd}
                  placeholder="/abs/path"
                  onChange={(event) => setCwd(event.target.value)}
                  aria-invalid={Boolean(errors.cwd)}
                  data-testid="agent-add-cwd"
                />
              </label>
              {errors.cwd && <p className="agent-add-error">{t(errors.cwd)}</p>}
            </div>
          )}
        </section>

        {error && (
          <p className="agent-add-error" role="alert" data-testid="agent-add-error">
            {error}
          </p>
        )}
        {phase === 'restarting' && (
          <p className="agent-add-restarting" role="status" data-testid="agent-add-restarting">
            {t('agentAdd.restarting')}
          </p>
        )}

        <div className="modal-actions">
          <button
            ref={cancelRef}
            type="button"
            className="btn ghost"
            disabled={busy}
            onClick={onClose}
            data-testid="agent-add-cancel"
          >
            {phase === 'restarting' ? t('action.close') : t('action.cancel')}
          </button>
          <button
            type="button"
            className="btn primary"
            disabled={busy || (!selectedPreset && !customOpen)}
            aria-busy={phase === 'busy'}
            onClick={() => void submit()}
            data-testid="agent-add-submit"
          >
            {phase === 'busy' ? t('agentAdd.action.adding') : t('agentAdd.action.add')}
          </button>
        </div>
      </div>
    </div>
  );
}

/** Second confirmation before `DELETE /api/agents/{id}`. */
export function AgentRemoveDialog({
  agent,
  onCancel,
  onRemoved,
}: {
  agent: AgentInfo;
  onCancel: () => void;
  onRemoved: () => void;
}) {
  useLang();
  const removeAgent = useStore((state) => state.removeAgent);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const dialogRef = useRef<HTMLDivElement>(null);
  const cancelRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    cancelRef.current?.focus();
  }, []);

  const confirm = useCallback(async () => {
    if (busy) return;
    setBusy(true);
    setError(null);
    const outcome = await removeAgent(agent.id);
    if (outcome.ok) {
      onRemoved();
      return;
    }
    setBusy(false);
    setError(t('agentAdd.remove.failed', { message: outcome.message || outcome.code || '' }));
  }, [agent.id, busy, onRemoved, removeAgent]);

  useDialogKeys(dialogRef, { busy, onClose: onCancel, onEnter: () => {} });

  return (
    <div
      className="modal-backdrop"
      onMouseDown={(event) => {
        if (event.target !== event.currentTarget || busy) return;
        onCancel();
      }}
    >
      <div
        ref={dialogRef}
        className="modal session-delete-dialog"
        role="alertdialog"
        aria-modal="true"
        aria-labelledby="agent-remove-title"
        data-testid="agent-remove-dialog"
      >
        <div className="modal-eyebrow modal-eyebrow-danger">{t('agentAdd.remove.title')}</div>
        <h2 id="agent-remove-title">{t('agentAdd.remove.title')}</h2>
        <p className="session-delete-body">
          {t('agentAdd.remove.body', { name: agent.name || agent.id })}
        </p>
        {error && (
          <p className="session-delete-error" role="alert" data-testid="agent-remove-error">
            {error}
          </p>
        )}
        <div className="modal-actions">
          <button
            ref={cancelRef}
            type="button"
            className="btn ghost"
            disabled={busy}
            onClick={onCancel}
            data-testid="agent-remove-cancel"
          >
            {t('action.cancel')}
          </button>
          <button
            type="button"
            className="btn danger-solid"
            disabled={busy}
            aria-busy={busy}
            onClick={() => void confirm()}
            data-testid="agent-remove-confirm"
          >
            {busy ? t('agentAdd.remove.removing') : t('agentAdd.remove.confirm')}
          </button>
        </div>
      </div>
    </div>
  );
}
