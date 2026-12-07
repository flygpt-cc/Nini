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
import { useCallback } from 'react';

import {
  agentById,
  agentLabel,
  agentState,
  agentStateKey,
  agentTooltip,
  isMultiAgent,
  sessionAgentId,
} from '../lib/agents';
import { t } from '../lib/i18n';
import type { Session } from '../lib/types';
import { useLang } from '../lib/useLang';
import { useStore } from '../store/useStore';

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
      <a
        className="agent-auth-link"
        href={auth.url}
        target="_blank"
        rel="noopener"
      >
        {t('agents.auth.open')}
      </a>
    </span>
  );
}

/** One `<select>` for 「新会话使用哪个 agent」; `null` when single-agent. */
export function AgentSelect({ id = 'agent-select' }: { id?: string }) {
  // Labels and the state suffix are copy: re-render on a language flip.
  useLang();
  const catalogue = useStore((state) => state.agents);
  const selection = useStore((state) => state.agentSelection);
  const selectAgent = useStore((state) => state.selectAgent);
  const multi = useStore((state) => isMultiAgent(state.server?.capabilities));
  if (!multi || !catalogue || catalogue.items.length === 0) return null;
  const current = selection ?? catalogue.default;

  return (
    <>
      <label className="agent-select" htmlFor={id} title={t('agents.newSession')}>
        <span className="agent-select-label">{t('agents.label')}</span>
        <select
          id={id}
          className="agent-select-input"
          value={current}
          aria-label={t('agents.choose')}
          onChange={(event) => selectAgent(event.target.value)}
        >
          {catalogue.items.map((agent) => {
            const state = agentState(agent);
            const suffix = state === 'running' ? '' : ` · ${t(agentStateKey(agent))}`;
            return (
              <option key={agent.id} value={agent.id}>
                {agentLabel(agent)}
                {agent.default ? ` (${t('agents.defaultTag')})` : ''}
                {suffix}
              </option>
            );
          })}
        </select>
      </label>
      <AgentAuthHint agentId={current} />
    </>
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
    state !== 'running' ? t('agents.errorHint') : '',
  ]
    .filter(Boolean)
    .join(' · ');

  return (
    <span
      className={clsx('agent-badge', state !== 'running' && 'is-warn')}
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
