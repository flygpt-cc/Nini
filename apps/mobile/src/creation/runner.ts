/**
 * `CreationRunner` — the run controller between the screen and the runtime.
 *
 * **The only place the text pipeline is started.** The screen never composes a
 * prompt: it asks the runner to run, and the runner hands the work directory to
 * `@nini/creative`'s `CreativePipeline`. That is what makes 一章一回合 a
 * property of the code rather than of the UI copy — the pipeline builds one
 * chapter prompt per turn and refuses a two-chapter prompt before it reaches the
 * transport (`assertSingleChapterPrompt`).
 *
 * What this file owns:
 *   - **no request before `confirm()`**: `start()` without it is a refusal, and
 *     nothing (not even a session) has been created;
 *   - **one run at a time**; a second `start()` while running is a no-op;
 *   - `pause()` = the runtime's idempotent `cancel()`: the in-flight turn is
 *     aborted, chapters already on disk stay, the stop is stamped in `meta.json`;
 *   - `start()` again = resume: the pipeline skips every chapter whose file has
 *     content, so 已落盘的章 never get rewritten and a failed chapter is retried
 *     by simply running again;
 *   - usage is the **real** console-log number, and `null` reads as
 *     「未获取到用量」 — never a call-count × average guess.
 *
 * React binds to this through `subscribe` + `snapshot` (useSyncExternalStore).
 */

import {
  CreativePipeline,
  type ChapterStatus,
  type CreativeErrorInfo,
  type CreativeEvent,
  type CreativeTransport,
  type PipelineOptions,
  type PipelineResult,
  type StopReason,
  type WorkForm,
} from '@nini/creative';

import type { ConsoleUsage } from './transport';

export type RunnerPhase = 'idle' | 'running' | 'paused' | 'done' | 'failed';

export interface RunnerChapter {
  index: number;
  status: ChapterStatus;
}

export interface RunnerSnapshot {
  /** The cost sheet was acknowledged; only then may a turn be sent. */
  confirmed: boolean;
  phase: RunnerPhase;
  running: boolean;
  /** The chapter in flight, or the chapter a retry would target. */
  chapter: number | null;
  chapters: RunnerChapter[];
  units: number;
  done: number;
  /** Real console-log usage, `null` while nothing has been observed. */
  usage: ConsoleUsage | null;
  stopReason: StopReason | null;
  /** The last structured refusal worth showing (code + message). */
  error: CreativeErrorInfo | null;
  /** Turns actually sent by this runner. */
  promptCalls: number;
}

export interface RunnerWork {
  workspace: string;
  slug: string;
  title: string;
  form: WorkForm;
  /** `meta.budget.tokens` — the plan's optimistic ceiling. */
  budgetTokens: number;
  /** `work.json` chapters, so progress paints before the first event. */
  chapters: RunnerChapter[];
}

export interface CreationRunnerDeps {
  work: RunnerWork;
  transport: CreativeTransport;
  /** Clock for the runtime's meta timestamps. */
  now?: () => Date;
  /** `console-log` reader; absent = usage stays unknown (「未获取到用量」). */
  readUsage?: () => Promise<ConsoleUsage | null>;
  estimation?: PipelineOptions['estimation'];
  /** Injected in the test; the real one is the runtime's pipeline. */
  createPipeline?: (options: PipelineOptions) => {
    run(): Promise<PipelineResult>;
    cancel(): Promise<void>;
  };
}

export interface RunOutcome {
  ok: boolean;
  error?: 'not_confirmed' | 'running' | 'failed' | 'unavailable';
}

export interface CreationRunner {
  readonly snapshot: RunnerSnapshot;
  subscribe(listener: () => void): () => void;
  /** The cost confirmation: the only unlock for `start()`. Idempotent. */
  confirm(): void;
  /** Run (or resume) the text pipeline. Refused before `confirm()`. */
  start(): Promise<RunOutcome>;
  /** Abort the in-flight turn; finished chapters stay on disk. Idempotent. */
  pause(): Promise<void>;
  dispose(): void;
}

/** i18n key for the usage line: real numbers, or the honest missing label. */
export function usageTextKey(usage: ConsoleUsage | null): string {
  return usage === null ? 'creation.usage.missing' : 'creation.usage.real';
}

export function createCreationRunner(deps: CreationRunnerDeps): CreationRunner {
  const { work, transport } = deps;
  const now = deps.now ?? (() => new Date());
  const factory =
    deps.createPipeline ?? ((options: PipelineOptions) => new CreativePipeline(options));

  let confirmed = false;
  let phase: RunnerPhase = 'idle';
  let running = false;
  let finished = false;
  let stopReason: StopReason | null = null;
  let error: CreativeErrorInfo | null = null;
  let promptCalls = 0;
  let usage: ConsoleUsage | null = null;
  let chapters: RunnerChapter[] = work.chapters.map((chapter) => ({ ...chapter }));
  let chapterInFlight: number | null = null;
  let pipeline: { run(): Promise<PipelineResult>; cancel(): Promise<void> } | null = null;
  const listeners = new Set<() => void>();

  let usageReads = 0;

  /**
   * Pull the real usage again (console-log). Called after every finished chapter
   * so the panel shows measured tokens *while* the book is still being written —
   * never a per-chapter average, and never a number that only lands at the end.
   */
  const refreshUsage = async (): Promise<void> => {
    if (!deps.readUsage) return;
    const seq = (usageReads += 1);
    try {
      const next = await deps.readUsage();
      if (seq !== usageReads) return;
      usage = next;
      publish();
    } catch {
      // A failed read keeps the last measured value; it never zeroes it.
    }
  };

  const units = (): number => chapters.length;
  const doneCount = (): number => chapters.filter((chapter) => chapter.status === 'done').length;

  const build = (): RunnerSnapshot => ({
    confirmed,
    phase,
    running,
    chapter: chapterInFlight,
    chapters: chapters.map((chapter) => ({ ...chapter })),
    units: units(),
    done: doneCount(),
    usage,
    stopReason,
    error,
    promptCalls,
  });

  /**
   * `useSyncExternalStore` compares snapshots with `Object.is`, so the object is
   * built once per change and cached until the next one. Returning a fresh
   * object from the getter would re-render the run screen forever.
   */
  let cached: RunnerSnapshot = build();

  const publish = (): void => {
    cached = build();
    for (const listener of listeners) listener();
  };

  const markChapter = (index: number, status: ChapterStatus): void => {
    const existing = chapters.find((chapter) => chapter.index === index);
    if (existing) existing.status = status;
    else chapters = [...chapters, { index, status }].sort((a, b) => a.index - b.index);
  };

  /** The retry target: the first chapter that is not done. */
  const retryTarget = (): number | null => {
    const pending = chapters.find((chapter) => chapter.status !== 'done');
    return pending ? pending.index : null;
  };

  const onEvent = (event: CreativeEvent): void => {
    switch (event.type) {
      case 'chapter:start':
        chapterInFlight = event.chapter;
        markChapter(event.chapter, 'writing');
        break;
      case 'chapter:done':
        markChapter(event.chapter, 'done');
        chapterInFlight = retryTarget();
        void refreshUsage();
        break;
      case 'chapter:failed':
        markChapter(event.chapter, 'failed');
        error = event.error;
        chapterInFlight = event.chapter;
        void refreshUsage();
        break;
      case 'stopped':
        stopReason = event.reason;
        void refreshUsage();
        break;
      default:
        break;
    }
    publish();
  };

  const start = async (): Promise<RunOutcome> => {
    if (!confirmed) return { ok: false, error: 'not_confirmed' };
    if (running) return { ok: false, error: 'running' };
    if (finished) {
      // A finished run can still be resumed (a chapter may have been edited and
      // deleted on the daemon); the pipeline re-reads `work.json` either way.
      finished = false;
    }

    running = true;
    phase = 'running';
    stopReason = null;
    error = null;
    chapterInFlight = retryTarget();
    publish();

    const run = factory({
      transport,
      workspace: work.workspace,
      slug: work.slug,
      now,
      budget: { tokens: work.budgetTokens },
      ...(deps.estimation ? { estimation: deps.estimation } : {}),
      onEvent,
    });
    pipeline = run;

    let result: PipelineResult | null = null;
    try {
      result = await run.run();
    } catch {
      // A throwing runtime is reported below as `unknown_error`; `result` keeps
      // its `null` so the snapshot never claims chapters it never saw.
    } finally {
      pipeline = null;
    }

    if (result) {
      promptCalls += result.promptCalls;
      chapters = result.chapters.map((chapter) => ({
        index: chapter.index,
        status: chapter.status,
      }));
      stopReason = result.stopReason;
      // A user stop is not an error: it keeps 「本次已消耗 N tokens · 已生成的章节保留」.
      error =
        result.stopReason === 'cancelled'
          ? null
          : ([...result.errors].reverse().find((entry) => entry.code !== 'cancelled') ?? null);
    } else {
      error = { code: 'unknown_error', message: 'the creative runtime threw' };
    }

    await refreshUsage();

    const allDone = chapters.length > 0 && chapters.every((chapter) => chapter.status === 'done');
    if (allDone) {
      phase = 'done';
      chapterInFlight = null;
    } else if (stopReason === 'cancelled') {
      phase = 'paused';
      chapterInFlight = retryTarget();
    } else {
      phase = 'failed';
      chapterInFlight = retryTarget();
    }
    running = false;
    finished = phase === 'done';
    publish();
    return { ok: true, ...(phase === 'failed' ? { error: 'failed' as const } : {}) };
  };

  return {
    get snapshot() {
      return cached;
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    confirm() {
      if (confirmed) return;
      confirmed = true;
      publish();
    },
    start,
    async pause() {
      if (!running || !pipeline) return;
      await pipeline.cancel();
    },
    dispose() {
      listeners.clear();
      pipeline = null;
    },
  };
}
