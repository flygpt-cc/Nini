/**
 * ADR-0006 agent selector + session badge.
 *
 * Both pieces render **nothing** unless `/api/info` advertises
 * `agents.multi` *and* a catalogue row exists, so a single-agent daemon keeps
 * the console pixel-identical to the pre-selector build (no spacer, no hidden
 * label — the flex row simply has one child fewer).
 *
 * The selector only changes where the *next* session binds; switching agents
 * never touches an open session (a session keeps its `agent` for its lifetime).
 * Sending a message to a stopped/errored agent is still allowed — the daemon
 * owns the error, and blocking the composer here would hide the real reason.
 */

import clsx from 'clsx';
import { useCallback, useEffect, useRef, useState } from 'react';

import { agentAddEntryVisible } from '../lib/agentAdd';
import {
  agentById,
  agentLabel,
  agentState,
  agentStateKey,
  agentTooltip,
  isMultiAgent,
  sessionAgentId,
  type AgentInfo,
} from '../lib/agents';
import { t } from '../lib/i18n';
import type { Session } from '../lib/types';
import { useLang } from '../lib/useLang';
import { useStore } from '../store/useStore';
import { AgentAddDialog, AgentRemoveDialog } from './AgentAddDialog';

/**
 * Inline "this agent needs a login" row: badge + a real link to the URL the
 * agent announced. Renders **nothing** unless `auth.required` is set, so an
 * older daemon (no `auth` field) and a healthy agent look exactly as before.
 */
export function AgentAuthHint({ agentId }: { agentId?: string | null }) {
  useLang();
  const catalogue = useStore((state) => state.agents);
  const agent = agentById(catalogue, agentId);
  const auth = agent?.auth;
  if (!auth || !auth.required || !auth.url) return null;
  return (
    <span className="agent-auth-hint" data-testid="agent-auth-hint" data-agent={agent.id}>
      <span className="agent-auth-badge">{t('agents.auth.required')}</span>
      <a className="agent-auth-link" href={auth.url} target="_blank" rel="noopener">
        {t('agents.auth.open')}
      </a>
    </span>
  );
}

/**
 * 「新会话使用哪个 agent」 — a custom dropdown (not a native `<select>`) so the
 * list can carry per-row hover actions and a 「＋ 添加 Agent」 footer.
 *
 * It renders **nothing** unless `/api/info` advertises `agents.multi` and a
 * catalogue exists, exactly like the native selector it replaces. The add
 * footer and per-row 「移除」 appear only when `agents.manage` is advertised
 * **and** `GET /api/agents/presets` answered 200 (`agentPresets !== null`);
 * a 404 from an older daemon leaves the list pixel-identical to before.
 */
export function AgentSelect({ id = 'agent-select' }: { id?: string }) {
  // Labels and the state suffix are copy: re-render on a language flip.
  useLang();
  const catalogue = useStore((state) => state.agents);
  const selection = useStore((state) => state.agentSelection);
  const selectAgent = useStore((state) => state.selectAgent);
  const multi = useStore((state) => isMultiAgent(state.server?.capabilities));
  const canManage = useStore((state) =>
    agentAddEntryVisible(state.server?.capabilities, state.agentPresets),
  );
  const presetsError = useStore((state) => state.agentPresetsError);
  const [open, setOpen] = useState(false);
  const [adding, setAdding] = useState(false);
  const [removing, setRemoving] = useState<AgentInfo | null>(null);
  const rootRef = useRef<HTMLDivElement>(null);

  // Pointer-down outside closes the menu; the dialogs keep their own trap.
  useEffect(() => {
    if (!open) return undefined;
    const onDown = (event: MouseEvent): void => {
      if (!rootRef.current?.contains(event.target as Node)) setOpen(false);
    };
    document.addEventListener('mousedown', onDown);
    return () => document.removeEventListener('mousedown', onDown);
  }, [open]);

  if (!multi || !catalogue || catalogue.items.length === 0) return null;
  const current = selection ?? catalogue.default;
  const currentAgent = agentById(catalogue, current) ?? catalogue.items[0] ?? null;
  const currentState = agentState(currentAgent);
  const currentSuffix = currentState === 'running' ? '' : ` · ${t(agentStateKey(currentAgent))}`;

  return (
    <div
      className="agent-select"
      ref={rootRef}
      title={t('agents.newSession')}
      onKeyDown={(event) => {
        if (event.key === 'Escape' && open) {
          event.stopPropagation();
          setOpen(false);
        }
      }}
    >
      <span className="agent-select-label">{t('agents.label')}</span>
      <div className="agent-select-control">
        <button
          id={id}
          type="button"
          className="agent-select-trigger"
          aria-haspopup="listbox"
          aria-expanded={open}
          aria-label={t('agents.choose')}
          data-testid="agent-select-trigger"
          onClick={() => setOpen((value) => !value)}
        >
          <span className="agent-select-value">
            {agentLabel(currentAgent)}
            {currentAgent?.default ? ` (${t('agents.defaultTag')})` : ''}
            {currentSuffix}
          </span>
          <span className="agent-select-caret" aria-hidden="true">
            ▾
          </span>
        </button>
        {open && (
          <div
            className="agent-menu"
            role="listbox"
            aria-label={t('agents.choose')}
            data-testid="agent-menu"
          >
            {catalogue.items.map((agent) => {
              const state = agentState(agent);
              const selected = agent.id === current;
              return (
                <div
                  key={agent.id}
                  className={clsx('agent-menu-row', selected && 'is-current')}
                  data-agent={agent.id}
                  data-agent-state={state}
                >
                  <button
                    type="button"
                    role="option"
                    aria-selected={selected}
                    className="agent-menu-pick"
                    title={agentTooltip(agent, t(agentStateKey(agent)))}
                    onClick={() => {
                      selectAgent(agent.id);
                      setOpen(false);
                    }}
                  >
                    <span className="agent-menu-name">
                      {agentLabel(agent)}
                      {agent.default ? ` (${t('agents.defaultTag')})` : ''}
                    </span>
                    {state !== 'running' && (
                      <span className={clsx('agent-menu-state', `is-${state}`)}>
                        {t(agentStateKey(agent))}
                      </span>
                    )}
                  </button>
                  {canManage && (
                    <button
                      type="button"
                      className="agent-menu-remove"
                      aria-label={`${t('agentAdd.action.remove')} ${agentLabel(agent)}`}
                      title={t('agentAdd.action.remove')}
                      data-testid="agent-menu-remove"
                      onClick={() => {
                        setOpen(false);
                        setRemoving(agent);
                      }}
                    >
                      ×
                    </button>
                  )}
                </div>
              );
            })}
            {canManage && (
              <button
                type="button"
                className="agent-menu-add"
                data-testid="agent-menu-add"
                title={presetsError ? t('agentAdd.error.unsupported') : t('agentAdd.entry')}
                onClick={() => {
                  setOpen(false);
                  setAdding(true);
                }}
              >
                <span aria-hidden="true">＋</span> {t('agentAdd.entry')}
              </button>
            )}
          </div>
        )}
      </div>
      <AgentAuthHint agentId={currentAgent?.id} />
      {adding && <AgentAddDialog onClose={() => setAdding(false)} />}
      {removing && (
        <AgentRemoveDialog
          agent={removing}
          onCancel={() => setRemoving(null)}
          onRemoved={() => setRemoving(null)}
        />
      )}
    </div>
  );
}

/**
 * The session-head badge. The title carries transport + live state (and the
 * daemon's error), so a stopped agent is readable on hover without opening a
 * panel; the warning tint is the only non-text signal.
 */
export function AgentBadge({ session }: { session: Session }) {
  useLang();
  const catalogue = useStore((state) => state.agents);
  const multi = useStore((state) => isMultiAgent(state.server?.capabilities));
  const agentId = sessionAgentId(session);
  const agent = multi ? agentById(catalogue, agentId) : null;
  if (!multi || !agent) return null;

  const state = agentState(agent);
  const name = agentLabel(agent);
  const title = [
    agentTooltip(agent, t(agentStateKey(agent))),
    state === 'error' ? t('agents.errorHint') : '',
    state === 'stopped' ? t('agents.idleHint') : '',
  ]
    .filter(Boolean)
    .join(' · ');

  return (
    <span
      className={clsx('agent-badge', state === 'error' && 'is-warn')}
      data-agent={agent.id}
      data-agent-state={state}
      title={title}
      aria-label={t('agents.badgeAria', { name })}
    >
      <span className="agent-badge-glyph" aria-hidden="true">
        ◇
      </span>
      <span className="agent-badge-name">{name}</span>
    </span>
  );
}

/** Empty-chat launch row (no session open): pick an agent, then create one. */
export function AgentLaunch() {
  useLang();
  const multi = useStore((state) => isMultiAgent(state.server?.capabilities));
  const catalogue = useStore((state) => state.agents);
  const newSession = useStore((state) => state.newSession);
  const connected = useStore((state) => state.status === 'connected');
  const create = useCallback(() => void newSession(), [newSession]);
  if (!multi || !catalogue || catalogue.items.length === 0) return null;
  return (
    <div className="agent-launch">
      <AgentSelect id="agent-launch-select" />
      <button type="button" className="btn small primary" disabled={!connected} onClick={create}>
        {t('action.newSession')}
      </button>
    </div>
  );
}
