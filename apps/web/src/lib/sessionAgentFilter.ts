/**
 * Session-list **agent filter** (ADR-0006) — the second dropdown under the
 * search box, next to the project one.
 *
 * Wire: `GET /api/sessions?agent=<id>` (the daemon filters `items` + `pinned`
 * exactly like `?project=`; an unknown id is `404 unknown_agent`). Everything
 * that decides *which* id is sent lives here, so the desktop filter bar, the
 * store and the node test share one rule:
 *
 *   1. **Default = the built-in engine.** The catalogue row with
 *      `transport === 'core'` is the daemon's own runtime (`nini` on the stock
 *      install). "Every session" is *not* the default: the machine-wide list
 *      mixes agents, and the user asked for Nini's own conversations.
 *   2. **No catalogue ⇒ no filter.** A single-agent daemon answers
 *      `/api/agents` with 404 (and a brand-new daemon may have no core row), so
 *      the default has to fall back to 所有 agent instead of emptying the list
 *      on a `?agent=` the service cannot resolve. Same for a stored id the
 *      catalogue no longer lists.
 *   3. **The pick survives a reload**, in
 *      `localStorage['nini.web.agentFilter']` — the mechanism the project pick
 *      already uses (`lib/projects.ts`), so the two filters never behave
 *      differently.
 *
 * T758 ⑤ — 「用户显式选了所有 agent」与「从没存过」是**两个**状态，虽然两者都
 * 读成 `null`。存成「删 key」时读回来分不出是哪一种，`loadAgents()`（连接 /
 * 重连 / 增删 Agent 都会跑）就把用户选的所有 agent 改回主引擎。所以显式选定
 * 所有 agent 时写一个哨兵值 {@link AGENT_FILTER_ALL}：`readAgentFilter()` 仍
 * 然给调用方 `null`（所有调用点语义不变），`agentFilterChosenAll()` 才回答
 * 「这是用户选的，别再替我决定」。{@link clearAgentFilter} 才是「回到从没存过」。
 *
 * Dependency-light on purpose: the node test compiles this file directly.
 */

import { t } from './i18n';
import { ECHO_ENGINE, type AgentCatalogue } from './agents';
import { agentFilterAllowed } from '../../../mobile/src/sessions/effective-policy';

/** Where the agent pick survives a reload. */
export const AGENT_FILTER_STORAGE_KEY = 'nini.web.agentFilter';

/**
 * T758 ⑤ — the stored value that means 「用户显式选了所有 agent」.
 *
 * An agent id is a plain id (`nini`), so a value no catalogue can ever carry is
 * free to use; `*` also matches how "everything" is spelled elsewhere in the
 * console's docs. Older builds read it back as an id the catalogue does not
 * list, which `effectiveAgentFilter` already folds to `null` — a downgrade is a
 * 所有 agent list, never an empty one.
 */
export const AGENT_FILTER_ALL = '*';

/** `transport` of the daemon's own in-process runtime (ADR-0006 core profile). */
export const CORE_TRANSPORT = 'core';

/**
 * T1300 / T1302 — may this caller see the session-list agent filter? Thin
 * wrapper over the shared rule (`apps/mobile/src/sessions/effective-policy.ts`):
 * an `/api/info.effective` snapshot without `agents.select` hides the filter and
 * sends no `?agent=` (the default guest has `agents.use` only); an old daemon
 * without `effective` keeps the pre-T1300 multi-agent + catalogue behaviour.
 */
export function canUseAgentFilter(effective?: unknown): boolean {
  return agentFilterAllowed(effective);
}

/** `?agent=` value: a non-empty trimmed id, or `null` for 所有 agent. */
export function agentQueryValue(agent: unknown): string | null {
  return typeof agent === 'string' && agent.trim() ? agent.trim() : null;
}

/** The id of the built-in engine in this catalogue, or `null` (no core row). */
export function coreAgentId(catalogue: AgentCatalogue | null | undefined): string | null {
  const items = catalogue?.items ?? [];
  const core = items.find((item) => item.transport === CORE_TRANSPORT);
  return core && typeof core.id === 'string' && core.id ? core.id : null;
}

/**
 * The id the next request may carry.
 *
 * `null` whenever the catalogue cannot vouch for it: no `/api/agents` (old or
 * single-agent daemon), a stored id that no longer exists, or 所有 agent. That
 * is what keeps a stale pick from turning the sidebar into an empty list on a
 * daemon that has never heard of agents.
 */
export function effectiveAgentFilter(
  catalogue: AgentCatalogue | null | undefined,
  selected: unknown,
): string | null {
  const id = agentQueryValue(selected);
  if (!id || !catalogue) return null;
  if (id === ECHO_ENGINE) return null;
  return catalogue.items.some((item) => item.id === id) ? id : null;
}

/**
 * The filter the store lands on after `/api/agents` answered: the stored pick
 * when the catalogue still lists it, else the built-in engine, else 所有 agent.
 *
 * T758 ⑤: `explicitAll` is 「the user picked 所有 agent themselves」 (the stored
 * sentinel). That is a decision, so it is kept — the core default only applies
 * to the **first** decision, the one nothing was stored for. Everything else is
 * unchanged: a pick the catalogue still lists is kept, and a stale id still
 * falls back to the built-in engine (never to an empty selection while a
 * catalogue exists).
 */
export function defaultAgentFilter(
  catalogue: AgentCatalogue | null | undefined,
  stored: unknown,
  options: { explicitAll?: boolean } = {},
): string | null {
  const id = effectiveAgentFilter(catalogue, stored);
  if (id) return id;
  if (options.explicitAll) return null;
  return coreAgentId(catalogue);
}

export interface AgentFilterOption {
  /** Row value — `''` means 所有 agent. */
  value: string;
  /** Visible text: `所有 agent` / `Nini` (the agent's own name). */
  label: string;
  /** `主引擎` badge: the core profile. */
  core: boolean;
}

export interface AgentFilterModel {
  /** Accessible name of the control (`选择 Agent`). */
  label: string;
  /** 所有 agent, always first. */
  all: AgentFilterOption;
  /** The catalogue rows, in catalogue order. */
  options: AgentFilterOption[];
  /** The effective selection (`''` for 所有 agent). */
  selected: string;
}

/**
 * The dropdown's view model, or `null` when there is nothing to pick from.
 *
 * `null` ⇒ the control is not rendered at all: a daemon without `/api/agents`
 * has exactly one way to list sessions, and a dropdown with a single
 * 「所有 agent」 row would only add noise to the sidebar.
 */
export function agentFilterModel(
  catalogue: AgentCatalogue | null | undefined,
  selected?: unknown,
): AgentFilterModel | null {
  // T818: the virtual echo fallback never becomes a filter row (server-only;
  // the parser already drops it, this keeps a hand-built catalogue honest too).
  const items = (catalogue?.items ?? []).filter((item) => item.id !== ECHO_ENGINE);
  if (items.length === 0) return null;
  const all: AgentFilterOption = {
    value: '',
    label: t('session.filter.allAgents'),
    core: false,
  };
  const options: AgentFilterOption[] = items.map((item) => ({
    value: item.id,
    label: item.name || item.id,
    core: item.transport === CORE_TRANSPORT,
  }));
  return {
    label: t('session.filter.agentMenu'),
    all,
    options,
    selected: effectiveAgentFilter(catalogue, selected) ?? '',
  };
}

/**
 * `404 unknown_agent` — the agent this filter names is gone (removed through
 * 「添加 Agent」, or the daemon was re-configured under us).
 *
 * Duck-typed like `isProjectGone`, so this module never imports the SDK error
 * class: the store passes a real `NiniApiError`, the node test a plain object.
 */
export function isAgentGone(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const record = error as { code?: unknown; status?: unknown; body?: unknown };
  if (record.code === 'unknown_agent') return true;
  if (record.status !== 404) return false;
  const body =
    record.body && typeof record.body === 'object' ? (record.body as Record<string, unknown>) : {};
  return body.code === 'unknown_agent';
}

/* ------------------------------------------------------------- persistence */
function storage(): Storage | null {
  try {
    if (typeof localStorage === 'undefined') return null;
    return localStorage;
  } catch {
    return null;
  }
}

/** The stored pick, or `null` (no localStorage ⇒ 所有 agent is remembered). */
export function readAgentFilter(): string | null {
  try {
    const raw = storage()?.getItem(AGENT_FILTER_STORAGE_KEY) ?? null;
    // T758 ⑤: the sentinel is 所有 agent for every caller (the wire value and
    // the dropdown's value are both `null`); only `agentFilterChosenAll` tells
    // the two "所有 agent" states apart.
    if (raw === AGENT_FILTER_ALL) return null;
    return agentQueryValue(raw);
  } catch {
    return null;
  }
}

/**
 * T758 ⑤ — did the user **pick** 所有 agent (as opposed to never picking)?
 *
 * `loadAgents()` asks this before applying the built-in-engine default: the
 * default belongs to the first decision only, or a reconnect would keep
 * rewriting a deliberate 「所有 agent」 back to the core agent.
 */
export function agentFilterChosenAll(): boolean {
  try {
    return storage()?.getItem(AGENT_FILTER_STORAGE_KEY) === AGENT_FILTER_ALL;
  } catch {
    return false;
  }
}

/**
 * Persist the pick: an agent id, or 所有 agent when `null`.
 *
 * T758 ⑤: `null` is written as the {@link AGENT_FILTER_ALL} sentinel, not as a
 * removed key — removing it is what made 「选了所有 agent」 indistinguishable
 * from 「从没选过」. Use {@link clearAgentFilter} for the latter.
 */
export function writeAgentFilter(agent: string | null): void {
  try {
    const store = storage();
    if (!store) return;
    const value = agentQueryValue(agent);
    store.setItem(AGENT_FILTER_STORAGE_KEY, value ?? AGENT_FILTER_ALL);
  } catch {
    /* the current page still filters; only persistence is lost */
  }
}

/**
 * Forget the pick entirely: the next `/api/agents` answer decides again (the
 * built-in engine). This is the pre-T758 `writeAgentFilter(null)` behaviour, kept
 * for the one caller that must not record a user decision — `unknown_agent`
 * (the agent was removed under us), where re-defaulting is the honest answer.
 */
export function clearAgentFilter(): void {
  try {
    storage()?.removeItem(AGENT_FILTER_STORAGE_KEY);
  } catch {
    /* the current page still filters; only persistence is lost */
  }
}
