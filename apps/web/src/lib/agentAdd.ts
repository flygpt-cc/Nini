/**
 * 「添加 Agent」 — every wire call, parser and pure decision lives here.
 *
 * The daemon contract is deliberately small and additive:
 *
 *   GET    /api/agents/presets  200 {items:[{id,name,preset,available,detail,
 *                                         how_to_fix,auth}]}; 404 ⇒ old daemon
 *   POST   /api/agents          201 {agent,restarting}; 409 agent_exists;
 *                               422 bad_request; 501 agents_manage_unsupported
 *   DELETE /api/agents/{id}     200 {removed,restarting}
 *
 * The UI is only rendered when `/api/info.capabilities` advertises
 * `agents.manage` **and** the preset probe answered 200, so an older daemon
 * never gets a button that would 404 at click time. Components import from here
 * instead of touching `transport.request` themselves; when the real service
 * lands, only this file changes.
 */

import type { NiniClient, RequestOptions } from '@nini/sdk-ts';

/** `/api/info.capabilities` bit that makes the whole entry meaningful. */
export const AGENTS_MANAGE = 'agents.manage';

/**
 * `true` only when the daemon literally advertises the manage bit.
 *
 * A missing capability list (pre-feature daemon) and a single-agent daemon both
 * answer `false` — no entry, no dialog, byte-identical to the old console.
 */
export function canManageAgents(capabilities: unknown): boolean {
  return Array.isArray(capabilities) && capabilities.includes(AGENTS_MANAGE);
}

/**
 * The full gate for the 「＋ 添加 Agent」 footer and per-row 「移除」.
 *
 * `presets === null` is the 404 answer from an older daemon (or a failed
 * probe): the capability may be present, but the entry still must not render.
 */
export function agentAddEntryVisible(
  capabilities: unknown,
  presets: AgentPresetCatalogue | null,
): boolean {
  return canManageAgents(capabilities) && presets !== null;
}

/** The login a preset announced, when it needs one. */
export interface AgentPresetAuth {
  required: boolean;
  /** The URL a human opens; empty when the daemon sent none. */
  url: string;
  method: string | null;
}

/** One row of `GET /api/agents/presets`. */
export interface AgentPreset {
  id: string;
  name: string;
  /** Servers mark catalogue rows `preset: true`; kept for forwards-compat. */
  preset: boolean;
  /** `false` ⇒ card is disabled and `how_to_fix` explains what to install. */
  available: boolean;
  /** Human sentence: 「检测到 WorkBuddy.app」 / 「在 PATH 上」. */
  detail: string;
  /** Install/fix instructions, rendered as a link when it is a URL. */
  howToFix: string | null;
  auth: AgentPresetAuth | null;
}

export interface AgentPresetCatalogue {
  items: AgentPreset[];
}

function rec(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function str(value: unknown, fallback = ''): string {
  return typeof value === 'string' ? value : fallback;
}

/** `items[].auth` → the login block, or `null` when nothing is required. */
export function parsePresetAuth(value: unknown): AgentPresetAuth | null {
  const r = rec(value);
  if (r.required !== true) return null;
  const url = str(r.url).trim();
  if (!url) return null;
  const method = str(r.method).trim();
  return { required: true, url, method: method || null };
}

/** One preset row; `null` when it has no usable id. */
export function parseAgentPreset(raw: unknown): AgentPreset | null {
  const r = rec(raw);
  const id = str(r.id).trim();
  if (!id) return null;
  const detail = str(r.detail).trim();
  const howToFix = str(r.how_to_fix).trim();
  return {
    id,
    name: str(r.name).trim() || id,
    preset: r.preset !== false,
    available: r.available !== false,
    detail,
    howToFix: howToFix || null,
    auth: parsePresetAuth(r.auth),
  };
}

/**
 * Parse `/api/agents/presets`. Accepts the documented envelope and a bare
 * array; junk rows and duplicate ids are dropped so a malformed answer renders
 * an empty list instead of throwing.
 */
export function parseAgentPresets(raw: unknown): AgentPresetCatalogue {
  const r = rec(raw);
  const source = Array.isArray(raw) ? raw : Array.isArray(r.items) ? r.items : [];
  const items: AgentPreset[] = [];
  const seen = new Set<string>();
  for (const entry of source) {
    const preset = parseAgentPreset(entry);
    if (!preset || seen.has(preset.id)) continue;
    seen.add(preset.id);
    items.push(preset);
  }
  return { items };
}

/** The card facts the dialog renders (pure, so the node test can pin them). */
export interface AgentPresetCardView {
  id: string;
  name: string;
  detail: string;
  /** Greyed out and unpickable when the agent is not installed. */
  disabled: boolean;
  howToFix: string | null;
  /** `true` ⇒ the 「未登录」 badge + 「打开登录链接」 anchor are rendered. */
  authRequired: boolean;
  authUrl: string;
}

export function agentPresetCardView(preset: AgentPreset): AgentPresetCardView {
  return {
    id: preset.id,
    name: preset.name,
    detail: preset.detail,
    disabled: !preset.available,
    howToFix: preset.howToFix,
    authRequired: Boolean(preset.auth?.required && preset.auth.url),
    authUrl: preset.auth?.url ?? '',
  };
}

/**
 * Split a human-typed command line into argv, honouring single/double quotes
 * and backslash escapes. `codebuddy --acp` → `["codebuddy","--acp"]`;
 * `"code buddy" --flag="a b"` → `["code buddy","--flag=a b"]`.
 *
 * An unterminated quote simply ends at EOF (the service still gets what the
 * user typed instead of a client-side crash).
 */
export function parseCommandLine(text: string): string[] {
  const out: string[] = [];
  let current = '';
  let quote: '"' | "'" | null = null;
  let started = false;
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index] ?? '';
    if (quote) {
      if (char === quote) {
        quote = null;
      } else if (char === '\\' && quote === '"' && index + 1 < text.length) {
        index += 1;
        current += text[index] ?? '';
      } else {
        current += char;
      }
      continue;
    }
    if (char === '"' || char === "'") {
      quote = char;
      started = true;
      continue;
    }
    if (/\s/.test(char)) {
      if (started || current) {
        out.push(current);
        current = '';
        started = false;
      }
      continue;
    }
    if (char === '\\' && index + 1 < text.length) {
      index += 1;
      current += text[index] ?? '';
      started = true;
      continue;
    }
    current += char;
    started = true;
  }
  if (started || current) out.push(current);
  return out;
}

/** What the dialog collects; `preset` wins over the custom fields. */
export interface AgentCreateInput {
  preset: AgentPreset | null;
  id: string;
  name: string;
  /** Raw, space-separated command line (custom agents only). */
  command: string;
  cwd: string;
}

/** The exact `POST /api/agents` body (contract shape, both branches). */
export interface AgentCreateBody {
  preset: string | null;
  id: string;
  name: string;
  command: string[];
  cwd: string;
  restart: boolean;
}

export function buildAgentCreateBody(input: AgentCreateInput): AgentCreateBody {
  const preset = input.preset;
  const id = preset ? preset.id : input.id.trim();
  const name = preset ? preset.name : input.name.trim() || id;
  return {
    preset: preset ? preset.id : null,
    id,
    name,
    command: preset ? [] : parseCommandLine(input.command),
    cwd: input.cwd.trim(),
    restart: true,
  };
}

/** Field → i18n key of the first problem; `{}` when the form is valid. */
export interface AgentCreateErrors {
  id?: string;
  name?: string;
  command?: string;
  cwd?: string;
}

export function validateAgentCreate(input: AgentCreateInput): AgentCreateErrors {
  if (input.preset) return {};
  const errors: AgentCreateErrors = {};
  const id = input.id.trim();
  if (!id) errors.id = 'agentAdd.error.idRequired';
  else if (!/^[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(id)) errors.id = 'agentAdd.error.idInvalid';
  if (!input.name.trim()) errors.name = 'agentAdd.error.nameRequired';
  if (parseCommandLine(input.command).length === 0)
    errors.command = 'agentAdd.error.commandRequired';
  const cwd = input.cwd.trim();
  if (!cwd) errors.cwd = 'agentAdd.error.cwdRequired';
  else if (!cwd.startsWith('/')) errors.cwd = 'agentAdd.error.cwdAbsolute';
  return errors;
}

export function hasAgentCreateErrors(errors: AgentCreateErrors): boolean {
  return Object.keys(errors).length > 0;
}

/* ------------------------------------------------------------------- wire */

/** Shape the store needs while the daemon restarts after a successful add. */
export interface AgentAddOutcome {
  ok: boolean;
  restarting?: boolean;
  agentId?: string;
  code?: string;
  message?: string;
}

export interface AgentRemoveOutcome {
  ok: boolean;
  code?: string;
  message?: string;
}

function statusOf(error: unknown): number {
  const value = rec(error).status;
  return typeof value === 'number' ? value : 0;
}

function failureOf(error: unknown): { code: string; message: string } {
  const r = rec(error);
  const body = rec(r.body);
  const code =
    (typeof r.code === 'string' && r.code) ||
    (typeof body.code === 'string' && body.code) ||
    'unknown';
  const message =
    (typeof r.message === 'string' && r.message) ||
    (typeof body.message === 'string' && body.message) ||
    '';
  return { code, message };
}

/**
 * `GET /api/agents/presets`. A 404 means "old daemon": `null` (hide the whole
 * entry), never an exception the dialog would have to interpret.
 */
export async function fetchAgentPresets(
  client: NiniClient,
  options?: RequestOptions,
): Promise<AgentPresetCatalogue | null> {
  try {
    const raw = await client.transport.request<unknown>(
      'GET',
      '/api/agents/presets',
      undefined,
      options,
    );
    return parseAgentPresets(raw);
  } catch (error) {
    if (statusOf(error) === 404) return null;
    throw error;
  }
}

/** `DELETE /api/agents/{id}`. */
export async function removeAgentOnServer(
  client: NiniClient,
  id: string,
  options?: RequestOptions,
): Promise<unknown> {
  return client.transport.request<unknown>(
    'DELETE',
    `/api/agents/${encodeURIComponent(id)}`,
    undefined,
    options,
  );
}

/** The dependency seam `performAgentCreate` needs; the store supplies it. */
export interface AgentCreateDeps {
  request(method: string, path: string, body?: unknown): Promise<unknown>;
  /** Existing reconnect path (`store.reconnectAfterAgentAdd`) — no new polling. */
  reconnect(): void | Promise<void>;
}

/**
 * POST once, then hand the restart to the **existing** reconnect path.
 *
 * `restarting:true` means the daemon is going down to pick up the new agent, so
 * the outcome is still a success (the dialog shows 「正在重启，稍后自动重连…」)
 * and `deps.reconnect()` is awaited before resolving.
 */
export async function performAgentCreate(
  deps: AgentCreateDeps,
  body: AgentCreateBody,
): Promise<AgentAddOutcome> {
  try {
    const raw = await deps.request('POST', '/api/agents', body);
    const record = rec(raw);
    const agent = rec(record.agent);
    const restarting = record.restarting === true;
    if (restarting) await deps.reconnect();
    return {
      ok: true,
      restarting,
      agentId: str(agent.id).trim() || body.id,
    };
  } catch (error) {
    const failure = failureOf(error);
    return { ok: false, code: failure.code, message: failure.message };
  }
}

/**
 * DELETE, but only if the user confirmed. The confirm callback is injected so
 * the node test can assert that 「取消」 sends **no** request at all.
 */
export interface AgentRemoveResult {
  /** `false` when the user cancelled: no request was sent. */
  requested: boolean;
  outcome?: AgentRemoveOutcome;
}

export async function performAgentRemove(
  deps: { request(method: string, path: string): Promise<unknown> },
  id: string,
  confirm: (id: string) => boolean | Promise<boolean>,
): Promise<AgentRemoveResult> {
  const confirmed = await confirm(id);
  if (!confirmed) return { requested: false };
  try {
    await deps.request('DELETE', `/api/agents/${encodeURIComponent(id)}`);
    return { requested: true, outcome: { ok: true } };
  } catch (error) {
    const failure = failureOf(error);
    return {
      requested: true,
      outcome: { ok: false, code: failure.code, message: failure.message },
    };
  }
}

/** How the dialog closes after a POST settles: only a real (non-restart) add. */
export function agentAddClosesDialog(outcome: AgentAddOutcome): boolean {
  return outcome.ok && outcome.restarting !== true;
}

/** How the dialog renders a failed POST; `key` wins over a raw `message`. */
export interface AgentAddFailure {
  key: string | null;
  message: string | null;
}

export function agentAddFailure(outcome: AgentAddOutcome): AgentAddFailure {
  if (outcome.code === 'agent_exists') return { key: 'agentAdd.error.exists', message: null };
  if (outcome.code === 'agents_manage_unsupported')
    return { key: 'agentAdd.error.unsupported', message: null };
  if (outcome.code === 'bad_request') return { key: null, message: outcome.message || null };
  return { key: 'agentAdd.error.failed', message: outcome.message || null };
}
