/**
 * `GameSession` — the run controller. **The only place `step()` is called.**
 *
 * One user action → one turn consumed through the engine. The controller
 * renders the pack's `ask.prompt`, hands the answer in, and projects the
 * engine's result. It never decides a rule itself: choices, win conditions,
 * timeouts and fixed lines all live in the pack + engine.
 *
 * Invariants this file owns:
 *   - nothing (no request, no engine start) happens before `confirm()`;
 *   - `apply()` is the single `step()` call site (the test counts it);
 *   - an `auto` turn is driven by the host, never by a fake tap;
 *   - `callsCap` stops *asking*; the game keeps going on the pack's `on_error`;
 *   - after every consumed turn the run is checkpointed (state + pack identity);
 *   - a failed/low-signal model is reported (`degraded`), never smoothed over.
 *
 * React binds to this through `subscribe` + `snapshot` (useSyncExternalStore).
 */

import { projectView, renderTemplate, startRun, step as engineStep } from '@nini/game-runtime';
import type {
  AskOutcome,
  GamePack,
  GameState,
  GameView,
  RunLog,
  StepInput,
  TurnRequest,
} from '@nini/game-runtime';
import { appendReplayTurn, startReplayLog } from './replay';
import type { AgentPort } from './agent';
import type { Usage } from './cost';
import { buildSave, type GameSave } from './save';

export type LogKind = 'narration' | 'user' | 'system';

export interface LogLine {
  id: number;
  kind: LogKind;
  text: string;
}

export interface GameSessionSnapshot {
  /** The cost sheet was acknowledged; only then may anything be requested. */
  confirmed: boolean;
  started: boolean;
  ended: boolean;
  outcome: string | null;
  pending: TurnRequest | null;
  view: GameView | null;
  lines: LogLine[];
  calls: number;
  usage: Usage | null;
  /** A model call is in flight (the transcript shows "正在想…"). */
  awaiting: boolean;
  /** A rejected input or a transport failure worth surfacing. */
  error: string | null;
  /** True when the AI side is not available and the pack's own lines are used. */
  degraded: boolean;
  /** The per-run call ceiling was reached; asks stop, the run continues. */
  capReached: boolean;
  /** T783: hash-chain log of this run (null when resumed without a log). */
  replay: RunLog | null;
  /** Player-facing label for each recorded turn (choice label / typed text). */
  labels: string[];
  seed: number;
}

export interface GameSessionDeps {
  pack: GamePack;
  port: AgentPort;
  seed?: number;
  /** Injected clock (ms) for the save timestamp + the confirm test. */
  now?: () => number;
  /** Called after every consumed turn. */
  onSave?: (save: GameSave) => void;
  /** Resume: the engine state restored from a save. */
  resumeState?: GameState;
  /** Resume: the saved hash-chain log + labels (keeps replay verifiable). */
  resumeLog?: RunLog | null;
  resumeLabels?: string[];
  /** Overrides `model_policy.calls_cap` (tests, or a stricter local budget). */
  callsCap?: number;
  /** Injected in the test to count steps; the real one is the engine. */
  step?: typeof engineStep;
}

export interface GameSession {
  readonly snapshot: GameSessionSnapshot;
  subscribe(listener: () => void): () => void;
  /** Idempotent: the cost confirmation IS the start. */
  confirm(): Promise<void>;
  choose(choiceId: string): Promise<void>;
  submit(text: string): Promise<void>;
  /** The scene's timer ran out; the pack's `timeout.ops` decide what happens. */
  timeOut(): Promise<void>;
  /** Seconds declared by the current scene's timer, or null. */
  timerSeconds(): number | null;
  dispose(): Promise<void>;
}

/** Hard stop for an `auto` chain that never settles (a pack bug, not a loop). */
const MAX_AUTO_STEPS = 20;

/**
 * Turn metadata for *rendering*. The engine remains the judge of legality —
 * every input still goes through `step()` and an unavailable choice is
 * rejected there. This only reads a scene's declared `turn` fields, which is
 * how a resumed run recovers "what do I show?" without a private rule engine.
 */
function pendingFromView(pack: GamePack, view: GameView): TurnRequest | null {
  const turn = pack.scenes[view.scene]?.turn;
  if (!turn || view.ended) return null;
  if (turn.kind === 'choice') {
    return { kind: 'choice', label: turn.label, choices: view.choices };
  }
  if (turn.kind === 'text') {
    return {
      kind: 'text',
      label: turn.label,
      placeholder: turn.placeholder,
      max_chars: turn.max_chars ?? 500,
    };
  }
  if (turn.kind === 'auto') return { kind: 'auto', label: turn.label };
  return { kind: 'round', label: turn.label, phases: [], alive: Object.keys(view.alive) };
}

export function createGameSession(deps: GameSessionDeps): GameSession {
  const { pack, port } = deps;
  const stepFn = deps.step ?? engineStep;
  const cap = deps.callsCap ?? pack.model_policy?.calls_cap ?? 40;

  let state: GameState | null = null;
  let view: GameView | null = null;
  let pending: TurnRequest | null = null;
  const lines: LogLine[] = [];
  let lineId = 0;
  let error: string | null = null;
  let awaiting = false;
  let busy = false;
  let capReached = false;
  let failures = 0;
  let runLog: RunLog | null = null;
  let labels: string[] = [];
  const seed = deps.seed ?? 0;
  const listeners = new Set<() => void>();

  let current: GameSessionSnapshot = {
    confirmed: false,
    started: false,
    ended: false,
    outcome: null,
    pending: null,
    view: null,
    lines: [],
    calls: 0,
    usage: null,
    awaiting: false,
    error: null,
    degraded: port.kind === 'local' && pack.requires_model !== false,
    capReached: false,
    replay: null,
    labels: [],
    seed,
  };

  const notify = (): void => {
    current = {
      confirmed: current.confirmed,
      started: state !== null,
      ended: state?.ended ?? false,
      outcome: state?.outcome ?? null,
      pending,
      view,
      lines: lines.slice(),
      calls: port.calls,
      usage: port.usage(),
      awaiting,
      error,
      // "No AI" only means something for a pack that has an AI role: the three
      // zero-call packs (谜题集 / 雨夜列车 / 成语接龙) are fully local by
      // design, not degraded.
      degraded: (port.kind === 'local' || failures > 0) && pack.requires_model !== false,
      capReached,
      replay: runLog,
      labels: labels.slice(),
      seed,
    };
    for (const listener of listeners) listener();
  };

  const pushLine = (kind: LogKind, text: string): void => {
    const trimmed = typeof text === 'string' ? text.trim() : '';
    if (!trimmed) return;
    lineId += 1;
    lines.push({ id: lineId, kind, text: trimmed });
  };

  const checkpoint = (): void => {
    if (!state || !deps.onSave) return;
    deps.onSave(
      buildSave(pack, state, {
        narration: lines.map((line) => line.text),
        calls: port.calls,
        usage: port.usage(),
        now: new Date(deps.now ? deps.now() : Date.now()).toISOString(),
        seed,
        replay: runLog,
        labels,
      }),
    );
  };

  /** The one and only `step()` call site. */
  const apply = (input: StepInput, label?: string): boolean => {
    if (!state) return false;
    if (label) pushLine('user', label);
    const result = stepFn(pack, state, input);
    if (!result.ok) {
      error = result.error?.message ?? 'step-failed';
      notify();
      return false;
    }
    if (runLog) {
      runLog = appendReplayTurn(pack, runLog, input, result);
    }
    if (label) labels.push(label);
    else if (input.kind === 'text') labels.push(input.text);
    else if (input.kind === 'choice') labels.push(input.id);
    else if (input.kind === 'timeout') labels.push('timeout');
    else labels.push(input.kind);
    for (const line of result.narration) pushLine('narration', line);
    state = result.state;
    view = result.view;
    pending = result.pending;
    error = null;
    checkpoint();
    notify();
    return true;
  };

  const askFor = async (prompt: string, schema: unknown): Promise<AskOutcome> => {
    if (port.calls >= cap) {
      capReached = true;
      notify();
      return { ok: false, error: 'calls-cap' };
    }
    awaiting = true;
    notify();
    try {
      const outcome = await port.ask({ prompt, schema });
      if (!outcome.ok) failures += 1;
      return outcome;
    } finally {
      awaiting = false;
      notify();
    }
  };

  /** Drive every `auto` turn the engine is waiting on (bounded). */
  const drain = async (): Promise<void> => {
    let guard = 0;
    while (pending && pending.kind === 'auto' && state && !state.ended) {
      if (guard > MAX_AUTO_STEPS) {
        error = 'auto-loop';
        notify();
        return;
      }
      guard += 1;
      const turn = pack.scenes[state.scene]?.turn;
      let answer: AskOutcome | undefined;
      if (turn?.handler?.kind === 'ask') {
        const ask = turn.handler.ask;
        answer = await askFor(renderTemplate(ask.prompt, state.vars, {}), ask.schema);
      }
      if (!apply({ kind: 'auto', answer })) return;
    }
  };

  const confirm = async (): Promise<void> => {
    if (current.confirmed) return;
    error = null;
    if (deps.resumeState) {
      state = deps.resumeState;
      view = projectView(pack, state, { kind: 'public' });
      pending = pendingFromView(pack, view);
      if (deps.resumeLog && deps.resumeLog.packHash === state.packHash) {
        runLog = deps.resumeLog;
        labels = Array.isArray(deps.resumeLabels) ? deps.resumeLabels.slice() : [];
      }
    } else {
      const result = startRun(pack, { seed });
      runLog = startReplayLog(pack, seed);
      for (const line of result.narration) pushLine('narration', line);
      state = result.state;
      view = result.view;
      pending = result.pending;
    }
    current = { ...current, confirmed: true };
    notify();
    await drain();
  };

  const guardAction = (): boolean => current.confirmed && !busy && !!state && !state.ended;

  const choose = async (choiceId: string): Promise<void> => {
    if (!guardAction()) return;
    const id = typeof choiceId === 'string' ? choiceId : '';
    if (!id) return;
    const label = pending?.kind === 'choice'
      ? pending.choices.find((choice) => choice.id === id)?.label
      : undefined;
    busy = true;
    try {
      if (apply({ kind: 'choice', id }, label)) await drain();
    } finally {
      busy = false;
      notify();
    }
  };

  const submit = async (text: string): Promise<void> => {
    if (!guardAction()) return;
    const value = typeof text === 'string' ? text : '';
    if (!value.trim()) return;
    const turn = state ? pack.scenes[state.scene]?.turn : undefined;
    busy = true;
    try {
      let answer: AskOutcome | undefined;
      if (turn?.handler?.kind === 'ask' && state) {
        const ask = turn.handler.ask;
        answer = await askFor(renderTemplate(ask.prompt, state.vars, { input: value }), ask.schema);
      }
      if (apply({ kind: 'text', text: value, answer }, value)) await drain();
    } finally {
      busy = false;
      notify();
    }
  };

  const timeOut = async (): Promise<void> => {
    if (!guardAction()) return;
    const scene = state ? pack.scenes[state.scene] : undefined;
    if (!scene?.timeout) return;
    if (pending?.kind === 'auto') return;
    busy = true;
    try {
      if (apply({ kind: 'timeout' }, '（超时）')) await drain();
    } finally {
      busy = false;
      notify();
    }
  };

  const timerSeconds = (): number | null => {
    if (!state) return null;
    const scene = pack.scenes[state.scene];
    return scene?.timeout?.seconds ?? null;
  };

  return {
    get snapshot() {
      return current;
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    confirm,
    choose,
    submit,
    timeOut,
    timerSeconds,
    async dispose() {
      listeners.clear();
      await port.dispose();
    },
  };
}
