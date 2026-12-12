/**
 * `AgentPort` — the one place a game talks to a model (§2.1 / §2.2).
 *
 * Two implementations:
 *
 *   `createLocalAgentPort()`  always `{ok:false}`. The engine then runs the
 *                             pack's own `on_error` ops, so a run without a
 *                             model plays the pack's written lines instead of
 *                             pretending an agent answered. `calls` stays 0.
 *
 *   `createNiniAgentPort()`   opens one private daemon session, sends the
 *                             rendered prompt, polls the snapshot until the turn
 *                             is idle, extracts the JSON answer, and reads real
 *                             usage from `console-log`. Any failure (no daemon,
 *                             404 `/api/sessions`, 501 console-log, timeout,
 *                             non-JSON) returns `{ok:false}` — never throws —
 *                             so the game degrades instead of breaking.
 *
 * What it never does: execute model output, retry a turn behind the user's back,
 * invent usage numbers, or depend on `GET /api/agents` (v1 packs are single
 * agent by construction — B/D/E need one host, so an old daemon is enough).
 */

import type { AskOutcome } from '@nini/game-runtime';
import { sumUsage, type Usage } from './cost';

export interface AgentAsk {
  /** Already rendered: no `{{var}}` left, no expressions. */
  prompt: string;
  /** The pack's answer schema — appended verbatim as an instruction. */
  schema: unknown;
}

export interface AgentPort {
  readonly kind: 'nini' | 'local';
  /** Completed model calls; a failed call is not counted. */
  readonly calls: number;
  ask(request: AgentAsk): Promise<AskOutcome>;
  /** Real usage observed so far, `null` while nothing has been observed. */
  usage(): Usage | null;
  dispose(): Promise<void>;
}

export type RequestFn = (method: string, path: string, body?: unknown) => Promise<unknown>;

const JSON_RULE = '只返回一个 JSON 对象，不要代码块、不要解释、不要多余文字。';

/**
 * The stable prefix (§3.3.1): title + objective + mood + rule. Identical for
 * every call in one run so the daemon's prompt cache has something to hit.
 */
export function gamePromptPrefix(input: {
  title: string;
  objective?: string;
  mood?: string;
}): string {
  return [
    `你在陪用户玩一局名为「${input.title}」的文字游戏。`,
    input.objective ? `本局目标：${input.objective}` : '',
    input.mood ? `氛围：${input.mood}` : '',
    '不能提及自己是模型或助手；不能输出任何代码、命令或链接；只做局内的事。',
  ]
    .filter(Boolean)
    .join('\n');
}

/** The full prompt sent to the daemon: stable prefix + rendered ask + schema. */
export function composePrompt(prefix: string, ask: AgentAsk): string {
  return [
    prefix,
    '',
    ask.prompt,
    '',
    `回答必须符合这个 JSON Schema：${JSON.stringify(ask.schema)}`,
    JSON_RULE,
  ].join('\n');
}

/**
 * Pull one JSON object out of a chatty reply (models like to wrap it in fences).
 * Returns `null` when there is nothing parseable — the pack's `on_error` then
 * runs, which is exactly the "invalid answer = fixed line" path of §2.2.
 */
export function extractJson(text: string): unknown | null {
  if (typeof text !== 'string' || text.length === 0) return null;
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(text);
  const candidate = fenced ? fenced[1] : text;
  const start = candidate.indexOf('{');
  const end = candidate.lastIndexOf('}');
  if (start < 0 || end <= start) return null;
  try {
    return JSON.parse(candidate.slice(start, end + 1));
  } catch {
    return null;
  }
}

export function createLocalAgentPort(): AgentPort {
  return {
    kind: 'local',
    calls: 0,
    async ask() {
      return { ok: false, error: 'no-model' };
    },
    usage() {
      return null;
    },
    async dispose() {},
  };
}

export interface NiniAgentOptions {
  request: RequestFn;
  prefix: string;
  /** Session title on the daemon, so the row is recognisable in 对话. */
  title?: string;
  /** Per-call deadline; the packs declare `model_policy.timeout_s` (10–180). */
  timeoutMs?: number;
  pollMs?: number;
  /** Injected so the test does not need a clock. */
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  /** Injected in tests; defaults to an incrementing request id. */
  requestId?: () => string;
}

interface SnapshotMessage {
  id?: unknown;
  role?: unknown;
  parts?: unknown;
}

function textOf(message: SnapshotMessage | undefined): string {
  if (!message || !Array.isArray(message.parts)) return '';
  let out = '';
  for (const part of message.parts) {
    if (!part || typeof part !== 'object') continue;
    const entry = part as { type?: unknown; text?: unknown };
    if (entry.type === 'text' && typeof entry.text === 'string') out += entry.text;
  }
  return out;
}

function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : {};
}

export function createNiniAgentPort(options: NiniAgentOptions): AgentPort {
  const {
    request,
    prefix,
    title = '游戏',
    timeoutMs = 45_000,
    pollMs = 400,
    now = () => Date.now(),
    sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)),
    requestId = (() => {
      let n = 0;
      return () => `nini-game-${(n += 1)}`;
    })(),
  } = options;

  let sessionId: string | null = null;
  let calls = 0;
  const seen = new Set<string>();
  let usage: Usage | null = null;
  const usageRows: Usage[] = [];
  let disposed = false;

  const ensureSession = async (): Promise<string> => {
    if (sessionId) return sessionId;
    const raw = await request('POST', '/api/sessions', { title: `娱乐 · ${title}` });
    const record = asRecord(raw);
    const session = asRecord(record.session);
    const id = session.id ?? record.id;
    if (typeof id !== 'string' || id === '') throw new Error('no session id');
    sessionId = id;
    return id;
  };

  const refreshUsage = async (id: string): Promise<void> => {
    try {
      const raw = await request('GET', `/api/sessions/${encodeURIComponent(id)}/console-log?limit=100`);
      const items = asRecord(raw).items;
      if (!Array.isArray(items)) return;
      for (const item of items) {
        const row = asRecord(item);
        const key = typeof row.id === 'string' ? row.id : '';
        if (!key || seen.has(key)) continue;
        seen.add(key);
        const u = asRecord(row.usage);
        usageRows.push({
          input: Number(u.input) || 0,
          output: Number(u.output) || 0,
          cached: Number(u.cached) || 0,
          reasoning: Number(u.reasoning) || 0,
        });
      }
      usage = sumUsage(usageRows);
    } catch {
      // 404 (old daemon) / 501 (agent without the hook) / offline: usage stays
      // unknown. It is never guessed from call count × a made-up average.
    }
  };

  const ask = async (input: AgentAsk): Promise<AskOutcome> => {
    if (disposed) return { ok: false, error: 'disposed' };
    let id: string;
    let messageId: string | null = null;
    try {
      id = await ensureSession();
      const raw = await request('POST', `/api/sessions/${encodeURIComponent(id)}/prompt`, {
        text: composePrompt(prefix, input),
        client_request_id: requestId(),
      });
      const record = asRecord(raw);
      messageId = typeof record.message_id === 'string' ? record.message_id : null;
    } catch {
      return { ok: false, error: 'request-failed' };
    }

    const deadline = now() + timeoutMs;
    for (;;) {
      let snapshot: Record<string, unknown>;
      try {
        snapshot = asRecord(await request('GET', `/api/sessions/${encodeURIComponent(id)}/snapshot`));
      } catch {
        return { ok: false, error: 'snapshot-failed' };
      }
      const messages = Array.isArray(snapshot.messages) ? (snapshot.messages as SnapshotMessage[]) : [];
      const target = messageId
        ? messages.find((message) => message.id === messageId)
        : [...messages].reverse().find((message) => message.role === 'assistant');
      const text = textOf(target);
      const status = asRecord(snapshot.session).status;
      if (text !== '' && status !== 'running') {
        calls += 1;
        await refreshUsage(id);
        const data = extractJson(text);
        if (data === null) return { ok: false, error: 'not-json' };
        return { ok: true, data };
      }
      if (now() >= deadline) {
        await request('POST', `/api/sessions/${encodeURIComponent(id)}/abort`).catch(() => undefined);
        return { ok: false, error: 'timeout' };
      }
      await sleep(pollMs);
    }
  };

  return {
    kind: 'nini',
    get calls() {
      return calls;
    },
    ask,
    usage() {
      return usage;
    },
    async dispose() {
      if (disposed) return;
      disposed = true;
      const id = sessionId;
      sessionId = null;
      if (!id) return;
      // Best effort: the game's private session should not pile up in 对话.
      await request('DELETE', `/api/sessions/${encodeURIComponent(id)}`).catch(() => undefined);
    },
  };
}
