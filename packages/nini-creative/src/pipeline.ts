import { CreativeError, errorInfo, transportError } from './errors';
import { estimatePromptTokens, resolveEstimation } from './estimate';
import {
  DEFAULT_BUDGET_TOKENS,
  META_FILE,
  WORK_FILE,
  chapterFilePath,
  workDirPath,
} from './layout';
import {
  CHAPTER_END_MARKER,
  assertSingleChapterPrompt,
  buildChapterPrompt,
  buildOutlinePrompt,
} from './prompt';
import { normalizeMeta, normalizeWork, parseMetaJson } from './validate';
import type {
  ChapterStatus,
  CreativeErrorInfo,
  CreativeEvent,
  CreativeTransport,
  MetaDoc,
  PipelineOptions,
  PipelineResult,
  PipelineStage,
  StopReason,
  TokenEstimate,
  TokenUsage,
  WorkChapter,
  WorkDoc,
} from './types';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function emptyUsage(): TokenUsage {
  return { input: 0, output: 0, reasoning: 0, total: 0 };
}

/**
 * **Content is the terminal state** (T820) — the one judgement, exported (T884).
 *
 * `work.json` is written by the client while `chapters/` is written by the
 * agent's turn, so the two can disagree: a stop that lands after the turn
 * finished leaves `failed` next to a full chapter. The file is the authority,
 * and this is the only place that says what "has content" means — text that is
 * not whitespace.
 *
 * `null` / `undefined` = the file could not be read → `false`: the pipeline
 * treats an unreadable chapter as unwritten and retries it.
 */
export function chapterHasContent(content: string | null | undefined): boolean {
  return typeof content === 'string' && content.trim().length > 0;
}

/**
 * T882: is a chapter file **complete**?
 *
 * - `empty`: no non-whitespace text → not written;
 * - `partial`: text exists but does not end with `CHAPTER_END_MARKER` (when the
 *   work requires it) → a turn was killed mid-write; it must be rewritten;
 * - `complete`: text ends with the marker (or the work predates the marker).
 */
export type ChapterContentState = 'empty' | 'partial' | 'complete';

export function chapterContentState(
  content: string | null | undefined,
  options: { requireMarker?: boolean } = {},
): ChapterContentState {
  if (!chapterHasContent(content)) return 'empty';
  const text = (content as string).trimEnd();
  if (options.requireMarker) {
    if (!text.endsWith(CHAPTER_END_MARKER)) return 'partial';
  }
  return 'complete';
}

/**
 * Is this chapter already written? — content first, `status` only as a fallback
 * for when the content cannot be read at all.
 *
 * Exported because a client that picks the next chapter by `status !== 'done'`
 * makes the user pay a second time for a chapter that already landed (T884).
 *
 * `content` has two honest shapes, because the daemon answers two questions:
 *
 *   - the chapter text (`string`) — what the pipeline and a detail page read;
 *   - the byte count (`number`) from `GET /api/files/tree`, where one listing
 *     covers every chapter and `> 0` means the file holds bytes. Reading 30
 *     chapter files just to pick the next one would cost 30 requests; a chapter
 *     file that is only whitespace is the one case this cannot see, and the
 *     pipeline re-checks the text on its next run anyway.
 *
 * `null` / `undefined` = unknown (no listing / an older daemon): fall back to
 * `status === 'done'`, so a finished work never reads as "write chapter 1".
 * A *known* empty file is not written whatever `status` claims — that is the
 * whole point of content-first.
 */
export function chapterIsWritten(
  chapter: Pick<WorkChapter, 'status'>,
  content: string | number | null | undefined,
): boolean {
  if (typeof content === 'number') return Number.isFinite(content) && content > 0;
  if (typeof content === 'string') return chapterHasContent(content);
  return chapter.status === 'done';
}

/**
 * `draft → outline → chapter(i) → … → done`, one prompt per chapter.
 *
 * The pipeline owns *chapter status* in `work.json`; the agent owns title,
 * form, outline and the chapter list. All I/O, time and usage numbers come from
 * the injected transport/clock, so the same object runs in the tests and in the
 * daemon.
 */
export class CreativePipeline {
  private readonly options: PipelineOptions;
  private readonly transport: CreativeTransport;
  private readonly dir: string;
  private readonly estimation: ReturnType<typeof resolveEstimation>;
  private readonly errors: CreativeErrorInfo[] = [];

  private work: WorkDoc | null = null;
  private workRaw: Record<string, unknown> | null = null;
  private meta: MetaDoc | null = null;
  private sessionId: string | null = null;

  private currentChapter: number | null = null;
  private readonly sentChapters = new Set<number>();
  private promptCalls = 0;
  private committedEstimate = 0;
  private lastTokenSnapshot = { input: 0, output: 0, reasoning: 0 };

  private stage: PipelineStage = 'draft';
  private stopReason: StopReason | null = null;
  private cancelled = false;
  private cancelledAt: string | null = null;
  private cancelPromise: Promise<void> | null = null;
  private abortSent = false;
  /** What `transport.abort()` answered — recorded, never obeyed (see `settleStoppedChapter`). */
  private abortReport: { aborted?: boolean } | null = null;
  /** A prompt is on the wire for `currentChapter` (so a stop has a turn to settle). */
  private promptInFlight = false;
  /** Chapters whose stop has already been recorded once. */
  private readonly stoppedChapters = new Set<number>();
  /** Chapters already reported as `recovered` — one event, one entry per chapter. */
  private readonly recoveredChapters = new Set<number>();
  /** Chapters already reported as `partial` (one event / error per chapter). */
  private readonly partialChapters = new Set<number>();
  private running = false;
  private finished = false;
  private writeChain: Promise<void> = Promise.resolve();

  constructor(options: PipelineOptions) {
    this.options = options;
    this.transport = options.transport;
    this.dir = workDirPath(options.workspace, options.slug);
    this.estimation = resolveEstimation(options.estimation);
  }

  async run(): Promise<PipelineResult> {
    if (this.running) {
      throw new CreativeError('already_running', 'this pipeline is already running');
    }
    this.running = true;
    try {
      await this.execute();
    } catch (error) {
      this.record(error);
      this.stopReason = 'error';
      try {
        await this.persistMeta();
      } catch (persistError) {
        this.record(persistError);
      }
    } finally {
      this.running = false;
      this.finished = true;
    }
    return this.buildResult();
  }

  /**
   * Idempotent cancel: abort the in-flight turn, keep finished chapters, and
   * settle the in-flight chapter **by its file** — a stop that arrives after the
   * turn wrote the chapter must not turn it into a retry (T820).
   */
  async cancel(): Promise<void> {
    if (this.finished) return;
    if (this.cancelPromise) return this.cancelPromise;
    this.cancelled = true;
    this.cancelledAt = this.nowIso();
    this.cancelPromise = this.cancelInternal();
    return this.cancelPromise;
  }

  private async cancelInternal(): Promise<void> {
    await this.abortSession();
    const chapter =
      this.currentChapter === null
        ? null
        : (this.work?.chapters.find((item) => item.index === this.currentChapter) ?? null);
    if (chapter) {
      if (this.promptInFlight) {
        try {
          await this.settleStoppedChapter(chapter);
        } catch (error) {
          this.record(error);
        }
      } else {
        // The turn was never sent (the stop arrived while the session or the
        // prompt guard was still in flight): nothing was spent, nothing failed.
        // A leftover `writing` row would read as progress in the UI, so it goes
        // back to `planned`.
        if (chapter.status === 'writing') await this.markChapter(chapter.index, 'planned');
        this.record(
          new CreativeError('cancelled', `run stopped before chapter ${chapter.index} was sent`, {
            chapter: chapter.index,
          }),
        );
      }
    }
    if (this.meta) {
      try {
        this.meta.cancelled_at = this.cancelledAt;
        await this.persistMeta();
      } catch (error) {
        this.record(error);
      }
    }
  }

  private async execute(): Promise<void> {
    await this.loadWorkOrRecover();
    await this.ensureMeta();
    if (this.options.budget) {
      this.meta!.budget = { tokens: this.options.budget.tokens };
    }
    await this.persistMeta();

    if (!this.cancelled) {
      if (this.work!.chapters.length === 0) {
        await this.runOutlineStage();
      }
      if (!this.cancelled && this.work!.chapters.length > 0) {
        this.stage = 'chapter';
        this.emit({ type: 'stage:chapter' });
        await this.runChapterLoop();
      }
    }

    await this.settle();
  }

  private async runOutlineStage(): Promise<void> {
    this.stage = 'outline';
    this.emit({ type: 'stage:outline' });

    const promptText = buildOutlinePrompt(this.work!);
    const estimate = this.estimateFor(promptText, this.estimation.callsPerOutline);
    if (!this.canAfford(estimate.tokens)) {
      this.stopReason = 'budget';
      this.record(
        new CreativeError(
          'budget_exhausted',
          `outline turn needs ~${estimate.tokens} tokens, budget is ${this.budgetTokens()} (already spent ${this.spentTokens()})`,
          { details: { estimate: estimate.tokens, budget: this.budgetTokens() } },
        ),
      );
      this.emit({ type: 'stopped', reason: 'budget' });
      return;
    }
    this.committedEstimate += estimate.tokens;

    const sessionId = await this.ensureSession();
    if (this.cancelled) {
      await this.abortSession();
      return;
    }
    try {
      await this.promptOutline(sessionId, promptText);
    } catch (error) {
      await this.snapshotTokens();
      if (this.cancelled) return;
      throw error;
    }
    await this.snapshotTokens();
    if (this.cancelled) return;

    try {
      await this.refreshWork();
    } catch (error) {
      this.record(error);
      throw new CreativeError('no_chapters', 'outline turn left work.json unreadable');
    }
    if (this.work!.chapters.length === 0) {
      throw new CreativeError(
        'no_chapters',
        'outline turn finished but work.json still lists no chapters',
      );
    }
  }

  private async runChapterLoop(): Promise<void> {
    const indexes = this.work!.chapters.map((chapter) => chapter.index);
    for (const index of indexes) {
      if (this.cancelled) break;

      try {
        await this.refreshWork();
      } catch (error) {
        this.record(error);
      }
      const chapter = this.work!.chapters.find((item) => item.index === index);
      if (!chapter) {
        this.record(
          new CreativeError('missing_field', `chapter ${index} disappeared from work.json`, {
            chapter: index,
          }),
        );
        continue;
      }
      // Content is the authority (T820): any chapter whose file already has text
      // is written, whatever `work.json` says. A `failed` (or `writing`) row with
      // content used to fall through to `prompt` — that is the "取消晚到手会重写
      // 一章" money bug: the user pays for a turn that already landed.
      if (await this.settleFromContent(chapter)) continue;

      const promptText = buildChapterPrompt(this.work!, chapter);
      // One chapter per turn is checked, not assumed: two markers never pass.
      assertSingleChapterPrompt(promptText, chapter);

      const estimate = this.estimateFor(promptText, this.estimation.callsPerChapter);
      if (!this.canAfford(estimate.tokens)) {
        await this.markChapter(index, 'failed');
        this.stopReason = 'budget';
        const info = this.record(
          new CreativeError(
            'budget_exhausted',
            `chapter ${index} needs ~${estimate.tokens} tokens, budget is ${this.budgetTokens()} (already spent ${this.spentTokens()})`,
            { chapter: index, details: { estimate: estimate.tokens, budget: this.budgetTokens() } },
          ),
        );
        this.emit({ type: 'chapter:failed', chapter: index, error: info });
        this.emit({ type: 'stopped', reason: 'budget' });
        break;
      }
      this.committedEstimate += estimate.tokens;

      await this.markChapter(index, 'writing');
      this.currentChapter = index;
      this.emit({ type: 'chapter:start', chapter: index });
      if (this.cancelled) break;

      const sessionId = await this.ensureSession();
      if (this.cancelled) {
        await this.abortSession();
        break;
      }

      try {
        this.promptInFlight = true;
        await this.promptChapter(sessionId, promptText, chapter);
      } catch (error) {
        await this.snapshotTokens();
        const wasCancelled = this.cancelled;
        this.currentChapter = null;
        this.promptInFlight = false;
        if (wasCancelled) {
          // The turn died — but it may have written the chapter before dying, and
          // `abort()` cannot tell us (`aborted: false` just means "too late").
          await this.settleStoppedChapter(chapter);
          break;
        }
        await this.markChapter(index, 'failed');
        const info = this.record(error, { chapter: index });
        this.emit({ type: 'chapter:failed', chapter: index, error: info });
        continue;
      }

      await this.snapshotTokens();
      this.currentChapter = null;
      this.promptInFlight = false;
      if (this.cancelled) {
        // Same rule as above: only the file decides.
        await this.settleStoppedChapter(chapter);
        break;
      }

      if (this.spentTokens() > this.budgetTokens()) {
        await this.markChapter(index, 'failed');
        this.stopReason = 'budget';
        const info = this.record(
          new CreativeError(
            'budget_exhausted',
            `chapter ${index} pushed spend to ${this.spentTokens()} tokens, over the ${this.budgetTokens()} budget`,
            { chapter: index, details: { spent: this.spentTokens(), budget: this.budgetTokens() } },
          ),
        );
        this.emit({ type: 'chapter:failed', chapter: index, error: info });
        this.emit({ type: 'stopped', reason: 'budget' });
        break;
      }

      const content = await this.readChapterFile(chapter.file);
      if (content === null || content.trim().length === 0) {
        const code = content === null ? 'chapter_file_missing' : 'chapter_file_empty';
        await this.markChapter(index, 'failed');
        const info = this.record(
          new CreativeError(
            code,
            content === null
              ? `chapter ${index} finished but ${chapter.file} was never written`
              : `chapter ${index} finished but ${chapter.file} is empty`,
            { chapter: index, path: chapter.file },
          ),
        );
        this.emit({ type: 'chapter:failed', chapter: index, error: info });
        continue;
      }
      if (this.chapterContentStateOf(content) === 'partial') {
        await this.markChapter(index, 'failed');
        this.reportPartial(index, chapter.file);
        continue;
      }

      await this.markChapter(index, 'done');
      this.emit({ type: 'chapter:done', chapter: index, tokens: this.currentTokens() });
    }
  }

  private async settle(): Promise<void> {
    if (this.cancelled) {
      this.stopReason = this.stopReason ?? 'cancelled';
      if (this.meta && this.meta.cancelled_at === null) {
        this.meta.cancelled_at = this.cancelledAt ?? this.nowIso();
      }
      this.emit({ type: 'stopped', reason: 'cancelled' });
    }
    // A run never *ends* with a chapter left `writing`: no turn is in flight any
    // more, so the file decides — `done` when it has text, `planned` when it does
    // not (T820; also covers a stop that raced the `writing` write).
    for (const chapter of this.work?.chapters ?? []) {
      if (chapter.status !== 'writing') continue;
      try {
        await this.settleFromContent(chapter);
      } catch (error) {
        this.record(error);
      }
    }
    try {
      await this.persistMeta();
    } catch (error) {
      this.record(error);
    }
  }

  // ── work / meta loading ───────────────────────────────────────────────────

  private async loadWorkOrRecover(): Promise<void> {
    try {
      await this.refreshWork();
      return;
    } catch (error) {
      this.record(error);
    }

    const recovered = await this.recoverFromChapters();
    if (!recovered) {
      throw new CreativeError(
        'work_unavailable',
        'work.json is unreadable and chapters/ cannot stand in for it',
        { path: WORK_FILE },
      );
    }
    this.work = recovered;
    this.workRaw = null;
    this.record(
      new CreativeError(
        'work_recovered',
        `recovered ${recovered.chapters.length} chapters from chapters/`,
      ),
    );
    await this.persistWork();
  }

  private async refreshWork(): Promise<void> {
    let text: string;
    try {
      text = await this.transport.readText({ path: WORK_FILE });
    } catch (error) {
      throw transportError('readText', error);
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new CreativeError('invalid_json', `${WORK_FILE}: invalid JSON (${message})`, {
        path: WORK_FILE,
      });
    }
    const doc = normalizeWork(parsed, WORK_FILE);
    this.workRaw = isRecord(parsed) ? parsed : null;
    this.work = doc;
  }

  /** An unreadable work.json can still be reconstructed from `chapters/`. */
  private async recoverFromChapters(): Promise<WorkDoc | null> {
    let entries: { name: string; kind: 'file' | 'dir' }[];
    try {
      entries = await this.transport.listDir({ path: 'chapters' });
    } catch {
      return null;
    }
    const indexes = entries
      .filter((entry) => entry.kind === 'file' && /^ch-\d+\.md$/.test(entry.name))
      .map((entry) => Number(/^ch-(\d+)\.md$/.exec(entry.name)![1]))
      .sort((a, b) => a - b);
    if (indexes.length === 0) return null;

    const hint = await this.readMetaHint();
    const chapters: WorkChapter[] = [];
    for (const index of indexes) {
      const file = chapterFilePath(index);
      const content = await this.readChapterFile(file);
      chapters.push({
        index,
        file,
        status: this.chapterContentStateOf(content) === 'complete' ? 'done' : 'planned',
      });
    }
    return {
      title: hint?.title ?? this.options.slug,
      form: hint?.form ?? 'novel',
      outline: hint?.outline ?? [],
      chapters,
    };
  }

  private async readMetaHint(): Promise<{
    title?: string;
    form?: WorkDoc['form'];
    outline?: string[];
  } | null> {
    try {
      const text = await this.transport.readText({ path: META_FILE });
      const parsed: unknown = JSON.parse(text);
      if (!isRecord(parsed)) return null;
      return {
        ...(typeof parsed.title === 'string' ? { title: parsed.title } : {}),
        ...(parsed.form === 'novel' ||
        parsed.form === 'storyboard' ||
        parsed.form === 'podcast-script' ||
        parsed.form === 'template-pack'
          ? { form: parsed.form }
          : {}),
        ...(Array.isArray(parsed.outline)
          ? { outline: parsed.outline.filter((item): item is string => typeof item === 'string') }
          : {}),
      };
    } catch {
      return null;
    }
  }

  private async ensureMeta(): Promise<void> {
    try {
      const text = await this.transport.readText({ path: META_FILE });
      this.meta = parseMetaJson(text, META_FILE);
      return;
    } catch (error) {
      this.record(error);
    }
    const work = this.work!;
    this.meta = {
      slug: this.options.slug,
      title: work.title,
      form: work.form,
      cover: null,
      created_at: this.nowIso(),
      updated_at: this.nowIso(),
      tokens: emptyUsage(),
      chapters_done: this.doneCount(),
      budget: this.options.budget ?? { tokens: DEFAULT_BUDGET_TOKENS },
      cancelled_at: null,
    };
    normalizeMeta(this.meta, META_FILE);
    this.record(
      new CreativeError(
        'meta_recovered',
        'meta.json was missing or invalid; rebuilt from work.json',
      ),
    );
    await this.persistMeta();
  }

  private async persistWork(): Promise<void> {
    if (!this.work) return;
    const raw = this.workRaw ?? {};
    raw.title = this.work.title;
    raw.form = this.work.form;
    raw.outline = this.work.outline;
    raw.chapters = this.work.chapters;
    this.workRaw = raw;
    const text = `${JSON.stringify(raw, null, 2)}\n`;
    await this.writeExclusive(async () => {
      try {
        await this.transport.writeText({ path: WORK_FILE, text });
      } catch (error) {
        throw transportError('writeText', error);
      }
    });
  }

  private async persistMeta(): Promise<void> {
    const meta = this.meta;
    if (!meta) return;
    meta.tokens.total = meta.tokens.input + meta.tokens.output + meta.tokens.reasoning;
    meta.chapters_done = this.doneCount();
    meta.updated_at = this.nowIso();
    const text = `${JSON.stringify(meta, null, 2)}\n`;
    await this.writeExclusive(async () => {
      try {
        await this.transport.writeText({ path: META_FILE, text });
      } catch (error) {
        throw transportError('writeText', error);
      }
    });
  }

  // ── session / prompts / tokens ────────────────────────────────────────────

  private async ensureSession(): Promise<string> {
    if (this.sessionId) return this.sessionId;
    try {
      const session = await this.transport.createSession({
        cwd: this.dir,
        title: this.work?.title ?? this.options.slug,
      });
      this.sessionId = session.sessionId;
      return this.sessionId;
    } catch (error) {
      throw transportError('createSession', error);
    }
  }

  private async abortSession(): Promise<void> {
    if (!this.sessionId || this.abortSent) return;
    this.abortSent = true;
    try {
      const report = await this.transport.abort({ sessionId: this.sessionId });
      // Recorded for the diagnostic only. `aborted: false` means the turn had
      // already finished — it says nothing about the chapter, so nothing on the
      // status path may read this field (T820).
      if (isRecord(report)) this.abortReport = { aborted: report.aborted === true };
    } catch (error) {
      this.record(transportError('abort', error));
    }
  }

  private async promptOutline(sessionId: string, text: string): Promise<void> {
    this.promptCalls += 1;
    try {
      await this.transport.prompt({ sessionId, text });
    } catch (error) {
      throw transportError('prompt', error);
    }
  }

  private async promptChapter(
    sessionId: string,
    text: string,
    chapter: WorkChapter,
  ): Promise<void> {
    if (this.sentChapters.has(chapter.index)) {
      throw new CreativeError(
        'prompt_already_sent',
        `chapter ${chapter.index} already consumed a turn in this run`,
        { chapter: chapter.index },
      );
    }
    this.sentChapters.add(chapter.index);
    this.promptCalls += 1;
    try {
      await this.transport.prompt({ sessionId, text });
    } catch (error) {
      throw transportError('prompt', error, chapter.index);
    }
  }

  /** Real usage only: every channel comes from `transport.tokens()`. */
  private async snapshotTokens(): Promise<void> {
    if (!this.sessionId || !this.meta) return;
    let usage: { input: number; output: number; reasoning: number };
    try {
      usage = await this.transport.tokens({ sessionId: this.sessionId });
    } catch (error) {
      this.record(transportError('tokens', error));
      return;
    }
    const previous = this.lastTokenSnapshot;
    const reset =
      usage.input < previous.input ||
      usage.output < previous.output ||
      usage.reasoning < previous.reasoning;
    const delta = reset
      ? usage
      : {
          input: usage.input - previous.input,
          output: usage.output - previous.output,
          reasoning: usage.reasoning - previous.reasoning,
        };
    this.lastTokenSnapshot = {
      input: usage.input,
      output: usage.output,
      reasoning: usage.reasoning,
    };
    this.meta.tokens.input += delta.input;
    this.meta.tokens.output += delta.output;
    this.meta.tokens.reasoning += delta.reasoning;
    this.meta.tokens.total =
      this.meta.tokens.input + this.meta.tokens.output + this.meta.tokens.reasoning;
  }

  // ── budget ────────────────────────────────────────────────────────────────

  private estimateFor(text: string, calls: number): TokenEstimate {
    return estimatePromptTokens(text, { ...this.estimation, calls });
  }

  /** Budget gate: what is already committed (estimate or actual) + this turn. */
  private canAfford(nextTokens: number): boolean {
    return Math.max(this.spentTokens(), this.committedEstimate) + nextTokens <= this.budgetTokens();
  }

  private budgetTokens(): number {
    return this.options.budget?.tokens ?? this.meta?.budget.tokens ?? DEFAULT_BUDGET_TOKENS;
  }

  private spentTokens(): number {
    return this.meta?.tokens.total ?? 0;
  }

  // ── helpers ───────────────────────────────────────────────────────────────

  private async markChapter(index: number, status: ChapterStatus): Promise<void> {
    const chapter = this.work?.chapters.find((item) => item.index === index);
    if (!chapter) return;
    chapter.status = status;
    await this.persistWork();
  }

  /**
   * **Content is the terminal state** (T820).
   *
   * `work.json` is written by the client while the agent writes `chapters/` from
   * another turn, so the two can disagree: a stop that lands after the turn
   * finished leaves `failed` next to a full chapter. Reading the file is the only
   * way to tell "the chapter was never written" from "the status just lagged".
   *
   * Returns `true` when the chapter already had text (nothing to do).
   */
  private async settleFromContent(chapter: WorkChapter): Promise<boolean> {
    const statusBefore = chapter.status;
    const state = this.chapterContentStateOf(await this.readChapterFile(chapter.file));
    if (state === 'empty') {
      // `writing` / `done` with no text is not a written chapter: retry it. The
      // reset is persisted so a paused run never leaves a `writing` row behind
      // (no turn is in flight once the run is over).
      if (statusBefore !== 'planned') await this.markChapter(chapter.index, 'planned');
      return false;
    }
    if (state === 'partial') {
      // T882: a half-written file is not a finished chapter — even if `status`
      // says `failed` / `writing` / `done`. Mark it failed and rewrite it.
      if (statusBefore !== 'failed') await this.markChapter(chapter.index, 'failed');
      this.reportPartial(chapter.index, chapter.file);
      return false;
    }
    if (statusBefore === 'done') return true;

    await this.markChapter(chapter.index, 'done');
    this.emitRecovered(chapter.index, chapter.file, 'content_ahead_of_status', statusBefore);
    return true;
  }

  /**
   * Settle the chapter a stop interrupted — by reading its file, never by
   * `abort()`'s boolean (which is `false` exactly when the turn was too late,
   * i.e. usually when the chapter *did* land).
   */
  private async settleStoppedChapter(chapter: WorkChapter): Promise<'done' | 'failed'> {
    const index = chapter.index;
    const state = this.chapterContentStateOf(await this.readChapterFile(chapter.file));
    if (state === 'complete') {
      const statusBefore = chapter.status;
      await this.markChapter(index, 'done');
      this.emitRecovered(index, chapter.file, 'cancelled_turn_wrote_chapter', statusBefore);
      return 'done';
    }
    if (state === 'partial') {
      this.reportPartial(index, chapter.file);
    }
    await this.markChapter(index, 'failed');
    if (!this.stoppedChapters.has(index)) {
      this.stoppedChapters.add(index);
      // NB: extras go *flat* (errorInfo hoists `path`/`chapter` and puts the rest
      // under `details`); the older `{ details: { … } }` call sites in this file
      // predate that and are left alone (out of T820's scope).
      this.record(
        new CreativeError('cancelled', `chapter ${index} stopped by user`, {
          chapter: index,
          ...(this.abortReport ? { abort: this.abortReport } : {}),
        }),
      );
    }
    return 'failed';
  }

  /** One `chapter:done` + one `reason` entry per recovered chapter, no duplicates. */
  private emitRecovered(
    index: number,
    file: string,
    reason: 'cancelled_turn_wrote_chapter' | 'content_ahead_of_status',
    statusBefore: ChapterStatus,
  ): void {
    if (this.recoveredChapters.has(index)) return;
    this.recoveredChapters.add(index);
    this.emit({
      type: 'chapter:done',
      chapter: index,
      tokens: this.currentTokens(),
      recovered: true,
      reason,
    });
    const detail = {
      recovered: true,
      status_before: statusBefore,
      ...(this.abortReport ? { abort: this.abortReport } : {}),
    };
    this.record(
      new CreativeError(
        reason === 'content_ahead_of_status' ? 'chapter_recovered' : 'cancelled',
        reason === 'content_ahead_of_status'
          ? `chapter ${index} was marked ${statusBefore} but ${file} has content; kept as done`
          : `chapter ${index} was stopped but ${file} already had content; kept as done`,
        { chapter: index, path: file, ...detail },
      ),
    );
  }

  private chapterContentStateOf(content: string | null | undefined): ChapterContentState {
    return chapterContentState(content, {
      requireMarker: this.meta?.chapter_end_marker === true,
    });
  }

  private reportPartial(index: number, file: string): CreativeErrorInfo {
    if (this.partialChapters.has(index)) {
      return (
        this.lastPartialInfo(index) ?? {
          code: 'chapter_partial',
          message: `chapter ${index} (${file}) is incomplete: missing ${CHAPTER_END_MARKER}`,
          chapter: index,
          path: file,
        }
      );
    }
    this.partialChapters.add(index);
    const info = this.record(
      new CreativeError(
        'chapter_partial',
        `chapter ${index} (${file}) is a partial file (missing ${CHAPTER_END_MARKER}); it will be rewritten`,
        { chapter: index, path: file },
      ),
    );
    this.emit({ type: 'chapter:partial', chapter: index, error: info });
    return info;
  }

  private lastPartialInfo(index: number): CreativeErrorInfo | undefined {
    for (let i = this.errors.length - 1; i >= 0; i -= 1) {
      const error = this.errors[i];
      if (error.code === 'chapter_partial' && error.chapter === index) return error;
    }
    return undefined;
  }

  private async readChapterFile(path: string): Promise<string | null> {
    try {
      return await this.transport.readText({ path });
    } catch {
      return null;
    }
  }

  private doneCount(): number {
    return this.work?.chapters.filter((chapter) => chapter.status === 'done').length ?? 0;
  }

  private currentTokens(): TokenUsage {
    return { ...(this.meta?.tokens ?? emptyUsage()) };
  }

  private nowIso(): string {
    return this.options.now().toISOString();
  }

  private writeExclusive<T>(operation: () => Promise<T>): Promise<T> {
    const next = this.writeChain.then(operation, operation);
    this.writeChain = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  private record(
    error: unknown,
    extra: { chapter?: number; path?: string } = {},
  ): CreativeErrorInfo {
    const info = errorInfo(error, extra);
    this.errors.push(info);
    return info;
  }

  private emit(event: CreativeEvent): void {
    try {
      this.options.onEvent?.(event);
    } catch {
      // An observer must never break the production line.
    }
  }

  private buildResult(): PipelineResult {
    const chapters = (this.work?.chapters ?? []).map((chapter) => ({ ...chapter }));
    const allDone = chapters.length > 0 && chapters.every((chapter) => chapter.status === 'done');
    if (allDone) this.stage = 'done';

    let status: PipelineResult['status'];
    if (allDone) status = 'done';
    else if (this.stopReason === 'error' || this.stopReason === null) status = 'failed';
    else status = 'stopped';

    return {
      status,
      stage: this.stage,
      stopReason: this.stopReason,
      promptCalls: this.promptCalls,
      chapters,
      tokens: this.currentTokens(),
      errors: this.errors.map((error) => ({ ...error })),
      sessionId: this.sessionId,
    };
  }
}
