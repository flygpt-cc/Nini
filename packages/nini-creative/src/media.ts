/**
 * Media orchestration: the five media forms, each planned as a list of slots and
 * run through four uniform steps — **plan → submit each → validate the artifact
 * → write the ledger back**.
 *
 * Rules this class exists to enforce:
 * - media jobs never touch `meta.tokens` (wall time is not tokens);
 * - a single bad panel retries that panel only, never the whole work;
 * - the same `hash(prompt + seed)` plus a valid artifact means "do not submit";
 * - a missing `media.generate` capability or a missing generator degrades to
 *   `skipped` / `unavailable` and still leaves the text deliverables alone.
 */
import { CreativeError, errorInfo } from './errors';
import { META_FILE, WORK_FILE, workDirPath } from './layout';
import {
  assertMediaForm,
  assetFile,
  buildSubtitle,
  coverSlot,
  formArtifactKind,
  hashJob,
  isRecord,
  musicSlot,
  parseScript,
  parseStoryboard,
  podcastSlots,
  storyboardSlots,
  utf8Bytes,
  videoSlot,
  workForm,
  COVER_EXT,
  EPISODE_EXT,
  PANEL_EXT,
  SEGMENT_EXT,
  VIDEO_EXT,
  type ScriptSegment,
  type StoryboardPanel,
} from './media-plan';
import {
  DEFAULT_MAX_ATTEMPTS,
  DEFAULT_PANEL_MS,
  MEDIA_CAPABILITY,
  MEDIA_FORMS,
  SCRIPT_FILE,
  STORYBOARD_FILE,
  SUBTITLE_FILE,
  type MediaArtifact,
  type MediaArtifactKind,
  type MediaEvent,
  type MediaFailure,
  type MediaForm,
  type MediaGenerator,
  type MediaJobSpec,
  type MediaJobStatus,
  type MediaKind,
  type MediaMeta,
  type MediaOptions,
  type MediaRunResult,
  type MediaRunStatus,
  type MediaSidecar,
  type MediaSkip,
  type MediaSlot,
  type MediaWorkContext,
} from './media-types';
import type { CreativeErrorInfo, CreativeErrorCode } from './types';

/** Codes that mean "this form was not attempted", not "this form broke". */
const SOFT_CODES = new Set<CreativeErrorCode>([
  'media_no_source',
  'media_no_generator',
  'media_dependency_failed',
  'media_cancelled',
]);

interface PanelSource {
  index: number;
  file: string;
  caption: string | null;
  duration_ms: number;
}

export class MediaOrchestrator {
  private readonly options: MediaOptions;
  private readonly forms: MediaForm[];
  private readonly maxAttempts: number;

  private generators: MediaGenerator[] = [];
  private workRaw: Record<string, unknown> | null = null;
  private metaRaw: Record<string, unknown> | null = null;
  private context: MediaWorkContext;

  private prevKeys: Record<string, string> = {};
  private readonly available = new Set<string>();
  private readonly reused = new Map<string, MediaArtifact>();

  private readonly artifacts: MediaArtifact[] = [];
  private readonly failed: MediaFailure[] = [];
  private readonly skipped: MediaSkip[] = [];
  private readonly sidecars: MediaSidecar[] = [];
  private readonly keys: Record<string, string> = {};
  private readonly errors: CreativeErrorInfo[] = [];

  private jobs = 0;
  private lastBytes = 0;
  private cover: string | null = null;
  private reason: string | null = null;
  private status: MediaRunStatus = 'done';
  private startedAt = 0;
  private currentJob: string | null = null;
  private cancelled = false;
  private running = false;
  private finished = false;
  private writeChain: Promise<void> = Promise.resolve();

  constructor(options: MediaOptions) {
    this.options = options;
    // Throws on an unsafe slug / empty workspace before anything is written.
    workDirPath(options.workspace, options.slug);
    this.maxAttempts =
      typeof options.maxAttempts === 'number' &&
      Number.isInteger(options.maxAttempts) &&
      options.maxAttempts >= 1
        ? options.maxAttempts
        : DEFAULT_MAX_ATTEMPTS;
    const requested = options.forms ?? MEDIA_FORMS;
    this.forms = requested.map((form) => assertMediaForm(form));
    this.context = {
      slug: options.slug,
      title: options.slug,
      form: 'novel',
      outline: [],
    };
  }

  async run(): Promise<MediaRunResult> {
    if (this.running) {
      throw new CreativeError('already_running', 'this media orchestrator is already running');
    }
    this.running = true;
    this.startedAt = this.nowMs();
    try {
      // The ledger is written on top of meta.json either way, so it is loaded
      // before the capability gate: "unavailable" still has to be recorded.
      await this.loadDocuments();
      const gate = this.capabilityGate();
      if (gate !== null) {
        this.status = 'unavailable';
        this.reason = gate;
        this.skip('media', null, gate);
        this.emit({ type: 'media.unavailable', reason: gate });
      } else {
        await this.execute();
      }
      await this.persistMeta();
    } catch (error) {
      this.record(error);
      this.status = 'failed';
      this.reason = this.reason ?? messageOf(error);
      await this.persistMeta().catch((persistError: unknown) => {
        this.record(persistError);
      });
    } finally {
      this.running = false;
      this.finished = true;
    }
    return this.result();
  }

  /** Idempotent: cancels the in-flight job, keeps every artifact already landed. */
  async cancel(): Promise<void> {
    if (this.finished) return;
    this.cancelled = true;
    const jobId = this.currentJob;
    if (jobId === null) return;
    try {
      await this.options.media.cancel(jobId);
    } catch (error) {
      this.record(error);
    }
  }

  // ── gates ─────────────────────────────────────────────────────────────────

  private capabilityGate(): string | null {
    const capabilities = this.options.capabilities;
    if (capabilities === undefined) return null;
    if (capabilities[MEDIA_CAPABILITY] === true) return null;
    return `capability ${MEDIA_CAPABILITY} is not granted`;
  }

  private async loadDocuments(): Promise<void> {
    this.metaRaw = await this.readJson(META_FILE);
    if (this.metaRaw === null) {
      throw new CreativeError(
        'media_meta_unavailable',
        `${META_FILE} is missing or unreadable; refusing to write a media ledger over it`,
        { path: META_FILE },
      );
    }
    this.prevKeys = mediaKeys(this.metaRaw.media);
    for (const artifact of mediaArtifacts(this.metaRaw.media)) {
      if (await this.exists(artifact.path)) {
        this.available.add(artifact.path);
        this.reused.set(artifact.path, artifact);
      }
    }

    this.workRaw = await this.readJson(WORK_FILE);
    if (this.workRaw === null) {
      this.record(
        new CreativeError(
          'work_unavailable',
          `${WORK_FILE} is missing or unreadable; media runs without a panel write-back`,
          { path: WORK_FILE },
        ),
      );
    }
    this.context = {
      slug: this.options.slug,
      title: text(this.metaRaw.title) ?? this.options.slug,
      form: workForm(this.metaRaw.form ?? this.workRaw?.form),
      outline: stringArray(this.workRaw?.outline),
    };
  }

  private async execute(): Promise<void> {
    try {
      this.generators = await this.options.media.generators();
    } catch (error) {
      this.status = 'unavailable';
      this.reason = `generator list unavailable: ${messageOf(error)}`;
      this.record(
        new CreativeError('media_unavailable', this.reason, { details: { op: 'generators' } }),
      );
      this.skip('media', null, this.reason);
      return;
    }
    for (const form of this.forms) {
      if (this.cancelled) break;
      try {
        await this.runForm(form);
      } catch (error) {
        this.record(error);
        this.failed.push({
          kind: formArtifactKind(form),
          out: null,
          index: null,
          code: codeOf(error),
          message: messageOf(error),
          attempts: 0,
        });
      }
      this.emit({ type: 'media.form.done', form, status: this.currentStatus() });
    }
  }

  // ── one form = plan + run slots ───────────────────────────────────────────

  private async runForm(form: MediaForm): Promise<void> {
    let slots: MediaSlot[];
    try {
      slots = await this.plan(form);
    } catch (error) {
      const code = codeOf(error);
      if (SOFT_CODES.has(code)) {
        this.record(error);
        this.skip(formArtifactKind(form), null, messageOf(error));
        return;
      }
      throw error;
    }
    for (const slot of slots) {
      if (this.cancelled) {
        this.skip(slot.artifact, slot.out, 'run cancelled');
        continue;
      }
      await this.runSlot(slot);
    }
  }

  private async plan(form: MediaForm): Promise<MediaSlot[]> {
    const seed = this.seed();
    switch (form) {
      case 'cover': {
        const generator = this.requireGenerator('image', COVER_EXT);
        return [coverSlot(this.context, generator, seed)];
      }
      case 'storyboard': {
        const panels = await this.readStoryboard();
        if (panels.length === 0) {
          throw new CreativeError('media_no_source', `${STORYBOARD_FILE} lists no panels`, {
            path: STORYBOARD_FILE,
          });
        }
        const generator = this.requireGenerator('image', PANEL_EXT);
        return storyboardSlots(panels, generator, seed);
      }
      case 'podcast': {
        const segments = await this.readScript();
        if (segments.length === 0) {
          throw new CreativeError('media_no_source', `${SCRIPT_FILE} lists no segments`, {
            path: SCRIPT_FILE,
          });
        }
        const audio = this.requireGenerator('audio', SEGMENT_EXT);
        // No concat backend is not fatal — the segments are still delivered —
        // but it is recorded, never silently dropped.
        const concat = this.findGenerator('concat', EPISODE_EXT);
        if (concat === null) {
          this.skip(
            'episode',
            assetFile(`episode${EPISODE_EXT}`),
            'no generator with kind=concat is installed; the episode is not stitched',
          );
        }
        return podcastSlots(segments, audio, concat, seed);
      }
      case 'video': {
        const panels = this.panelSources();
        if (panels.length === 0) {
          throw new CreativeError(
            'media_no_source',
            'no panels on disk: run the storyboard form first',
          );
        }
        const generator = this.requireGenerator('video', VIDEO_EXT);
        const subtitle = await this.writeSubtitle(panels);
        return [videoSlot(panels, generator, { seed, subtitle })];
      }
      case 'music': {
        const generator = this.findGenerator('music', null);
        if (generator === null) {
          const known = this.generators
            .filter((item) => item.kind === 'music')
            .map(
              (item) => `${item.id}${item.available ? '' : `(${item.reason ?? 'unavailable'})`}`,
            );
          throw new CreativeError(
            'media_no_generator',
            known.length === 0
              ? 'no generator with kind=music is installed; bgm slot skipped'
              : `music generators are all unavailable: ${known.join(', ')}`,
          );
        }
        return [musicSlot(this.context, generator, { seed, durationMs: this.bgmDurationMs() })];
      }
    }
  }

  // ── one slot = the four steps ─────────────────────────────────────────────

  private async runSlot(slot: MediaSlot): Promise<void> {
    const key = hashJob({ prompt: slot.prompt, seed: slot.params.seed ?? 0 });
    const missing = slot.requires.filter((path) => !this.available.has(path));
    if (missing.length > 0) {
      this.skip(slot.artifact, slot.out, `upstream artifact missing: ${missing.join(', ')}`);
      await this.persistMeta();
      return;
    }

    if (this.prevKeys[slot.out] === key && (await this.exists(slot.out))) {
      this.remember(slot);
      this.keys[slot.out] = key;
      this.emit({
        type: 'media.job.reused',
        kind: slot.jobKind,
        out: slot.out,
        bytes: this.lastBytes,
      });
      await this.persistMeta();
      return;
    }

    const spec: MediaJobSpec = {
      kind: slot.jobKind,
      work: this.options.slug,
      prompt: slot.prompt,
      out: slot.out,
      inputs: slot.inputs,
      params: slot.params,
    };

    let attempts = 0;
    let lastCode: CreativeErrorCode = 'media_job_failed';
    let lastMessage = 'job never ran';
    while (attempts < this.maxAttempts && !this.cancelled) {
      attempts += 1;
      let jobId: string;
      try {
        const submitted = await this.options.media.submit(spec);
        jobId = submitted.job_id;
      } catch (error) {
        lastCode = 'media_job_failed';
        lastMessage = `submit failed: ${messageOf(error)}`;
        continue;
      }
      this.jobs += 1;
      this.currentJob = jobId;
      this.emit({
        type: 'media.job.started',
        kind: slot.jobKind,
        out: slot.out,
        attempt: attempts,
      });
      let status: MediaJobStatus;
      try {
        status = await this.options.media.wait(jobId);
      } catch (error) {
        await this.options.media.cancel(jobId).catch(() => undefined);
        this.currentJob = null;
        lastCode = 'media_job_failed';
        lastMessage = `wait failed: ${messageOf(error)}`;
        continue;
      }
      this.currentJob = null;
      this.emit({
        type: 'media.job.finished',
        kind: slot.jobKind,
        out: slot.out,
        job_id: jobId,
        status: status.status,
        bytes: status.bytes,
        duration_ms: status.duration_ms,
        error: status.error,
      });

      const verdict = await this.judge(slot, status);
      if (verdict.ok) {
        this.keys[slot.out] = key;
        this.recordArtifact(slot, jobId, verdict.bytes);
        await this.afterArtifact(slot);
        return;
      }
      lastCode = verdict.code;
      lastMessage = verdict.message;
    }

    if (this.cancelled) lastCode = 'media_cancelled';
    this.failed.push({
      kind: slot.artifact,
      out: slot.out,
      index: slot.index,
      code: lastCode,
      message: lastMessage,
      attempts,
    });
    await this.persistMeta();
  }

  /** Job status + the file that actually landed. Both have to agree. */
  private async judge(
    slot: MediaSlot,
    status: MediaJobStatus,
  ): Promise<
    { ok: true; bytes: number } | { ok: false; code: CreativeErrorCode; message: string }
  > {
    if (status.status !== 'done') {
      return {
        ok: false,
        code: 'media_job_failed',
        message: status.error ?? `job ended with status "${status.status}"`,
      };
    }
    if (status.exit_code !== null && status.exit_code !== 0) {
      return {
        ok: false,
        code: 'media_job_failed',
        message: `exit_code ${status.exit_code}`,
      };
    }
    if (status.bytes !== null && status.bytes <= 0) {
      return { ok: false, code: 'media_artifact_empty', message: 'job reported 0 bytes' };
    }
    if (!slot.out.endsWith(slot.ext)) {
      return {
        ok: false,
        code: 'media_ext_mismatch',
        message: `${slot.out} does not end with ${slot.ext}`,
      };
    }
    const stat = await this.options.media.stat(slot.out).catch(() => ({ exists: false, bytes: 0 }));
    if (!stat.exists) {
      return { ok: false, code: 'media_artifact_missing', message: `${slot.out} was not written` };
    }
    if (stat.bytes <= 0) {
      return { ok: false, code: 'media_artifact_empty', message: `${slot.out} is 0 bytes` };
    }
    return { ok: true, bytes: stat.bytes };
  }

  private async exists(path: string): Promise<boolean> {
    const stat = await this.options.media.stat(path).catch(() => ({ exists: false, bytes: 0 }));
    return stat.exists && stat.bytes > 0;
  }

  private async afterArtifact(slot: MediaSlot): Promise<void> {
    if (slot.form === 'cover') this.cover = slot.out;
    if (slot.artifact === 'panel') {
      await this.writePanel(slot);
    }
    await this.persistMeta();
  }

  private recordArtifact(slot: MediaSlot, jobId: string, bytes: number): void {
    this.lastBytes = bytes;
    this.artifacts.push({ kind: slot.artifact, path: slot.out, job_id: jobId, bytes });
    this.available.add(slot.out);
    this.reused.delete(slot.out);
  }

  /** A reused artifact keeps its original job id when the previous ledger knew it. */
  private remember(slot: MediaSlot): void {
    const previous = this.reused.get(slot.out);
    this.lastBytes = previous?.bytes ?? 0;
    this.artifacts.push({
      kind: slot.artifact,
      path: slot.out,
      job_id: previous?.job_id ?? '',
      bytes: previous?.bytes ?? 0,
    });
    this.available.add(slot.out);
  }

  // ── sources ───────────────────────────────────────────────────────────────

  private async readStoryboard(): Promise<StoryboardPanel[]> {
    const doc = await this.readJson(STORYBOARD_FILE);
    if (doc === null) {
      throw new CreativeError(
        'media_no_source',
        `${STORYBOARD_FILE} is missing; storyboard form skipped`,
        { path: STORYBOARD_FILE },
      );
    }
    return parseStoryboard(doc, STORYBOARD_FILE);
  }

  private async readScript(): Promise<ScriptSegment[]> {
    const doc = await this.readJson(SCRIPT_FILE);
    if (doc === null) {
      throw new CreativeError(
        'media_no_source',
        `${SCRIPT_FILE} is missing; podcast form skipped`,
        {
          path: SCRIPT_FILE,
        },
      );
    }
    return parseScript(doc, SCRIPT_FILE);
  }

  /** Panels that already landed, from `work.json.panels` written by the storyboard form. */
  private panelSources(): PanelSource[] {
    const raw = this.workRaw?.panels;
    if (!Array.isArray(raw)) return [];
    const panels: PanelSource[] = [];
    for (const entry of raw) {
      if (!isRecord(entry)) continue;
      const index = typeof entry.index === 'number' ? entry.index : null;
      const file = typeof entry.file === 'string' ? entry.file : null;
      if (index === null || file === null) continue;
      if (!this.available.has(file)) continue;
      panels.push({
        index,
        file,
        caption: typeof entry.caption === 'string' ? entry.caption : null,
        duration_ms:
          typeof entry.duration_ms === 'number' && entry.duration_ms > 0
            ? entry.duration_ms
            : DEFAULT_PANEL_MS,
      });
    }
    return panels.sort((left, right) => left.index - right.index);
  }

  /** Video duration = the sum of the panels, so bgm can match the episode. */
  private bgmDurationMs(): number {
    const panels = this.panelSources();
    if (panels.length > 0) {
      return panels.reduce((sum, panel) => sum + panel.duration_ms, 0);
    }
    return 30_000;
  }

  private async writeSubtitle(panels: PanelSource[]): Promise<string | null> {
    const track = buildSubtitle(
      panels.map((panel) => ({
        caption: panel.caption,
        duration_ms: panel.duration_ms,
      })),
    );
    if (track.trim().length === 0) return null;
    try {
      await this.options.transport.writeText({ path: SUBTITLE_FILE, text: track });
    } catch (error) {
      this.record(error);
      return null;
    }
    this.sidecars.push({ kind: 'subtitle', path: SUBTITLE_FILE, bytes: utf8Bytes(track) });
    return SUBTITLE_FILE;
  }

  // ── generators ────────────────────────────────────────────────────────────

  /** `ext === null` accepts whatever the backend writes (music decides its own). */
  private findGenerator(kind: MediaKind, ext: string | null): MediaGenerator | null {
    const sameKind = this.generators.filter((generator) => generator.kind === kind);
    const usable = sameKind.filter((generator) => generator.available);
    if (ext === null) return usable[0] ?? null;
    return usable.find((generator) => generator.output_ext === ext) ?? null;
  }

  private requireGenerator(kind: MediaKind, ext: string): MediaGenerator {
    const sameKind = this.generators.filter((generator) => generator.kind === kind);
    if (sameKind.length === 0) {
      throw new CreativeError('media_no_generator', `no generator with kind=${kind} is installed`);
    }
    const usable = sameKind.filter((generator) => generator.available);
    if (usable.length === 0) {
      const reasons = sameKind
        .map((generator) => `${generator.id}: ${generator.reason ?? 'unavailable'}`)
        .join('; ');
      throw new CreativeError(
        'media_no_generator',
        `every kind=${kind} generator is unavailable (${reasons})`,
      );
    }
    const exact = usable.find((generator) => generator.output_ext === ext);
    if (!exact) {
      throw new CreativeError(
        'media_ext_mismatch',
        `kind=${kind} writes ${usable.map((generator) => generator.output_ext).join('/')} but this slot needs ${ext}`,
      );
    }
    return exact;
  }

  // ── write-back ────────────────────────────────────────────────────────────

  private async writePanel(slot: MediaSlot): Promise<void> {
    if (this.workRaw === null || slot.index === null) return;
    const panels: unknown[] = Array.isArray(this.workRaw.panels) ? [...this.workRaw.panels] : [];
    const entry: Record<string, unknown> = {
      index: slot.index,
      file: slot.out,
      caption: slot.caption ?? null,
      duration_ms: slot.duration_ms ?? DEFAULT_PANEL_MS,
      status: 'done',
    };
    const position = panels.findIndex((panel) => isRecord(panel) && panel.index === slot.index);
    if (position >= 0) {
      panels[position] = { ...(panels[position] as Record<string, unknown>), ...entry };
    } else {
      panels.push(entry);
    }
    panels.sort((left, right) => indexOf(left) - indexOf(right));
    this.workRaw.panels = panels;
    const text = `${JSON.stringify(this.workRaw, null, 2)}\n`;
    await this.writeExclusive(() => this.options.transport.writeText({ path: WORK_FILE, text }));
  }

  private async persistMeta(): Promise<void> {
    if (this.metaRaw === null) return;
    const media: MediaMeta = {
      status: this.currentStatus(),
      jobs: this.jobs,
      failed: this.failed.map((failure) => ({ ...failure })),
      skipped: this.skipped.map((skip) => ({ ...skip })),
      wall_ms: this.wallMs(),
      artifacts: this.artifacts.map((artifact) => ({ ...artifact })),
      keys: { ...this.keys },
      sidecars: this.sidecars.map((sidecar) => ({ ...sidecar })),
      reason: this.reason,
    };
    const next: Record<string, unknown> = {
      ...this.metaRaw,
      // `tokens` is deliberately untouched: media costs bytes and wall time.
      media,
      updated_at: this.nowIso(),
    };
    if (this.cover !== null) next.cover = this.cover;
    const text = `${JSON.stringify(next, null, 2)}\n`;
    await this.writeExclusive(() => this.options.transport.writeText({ path: META_FILE, text }));
  }

  private writeExclusive(operation: () => Promise<void>): Promise<void> {
    const next = this.writeChain.then(operation, operation);
    this.writeChain = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  // ── readiness / bookkeeping ───────────────────────────────────────────────

  private currentStatus(): MediaRunStatus {
    if (this.status === 'unavailable') return 'unavailable';
    const produced = this.artifacts.length + this.sidecars.length;
    if (this.failed.length > 0) return produced > 0 ? 'partial' : 'failed';
    if (this.cancelled) return produced > 0 ? 'partial' : 'skipped';
    if (produced === 0) return this.skipped.length > 0 ? 'skipped' : 'done';
    return 'done';
  }

  private result(): MediaRunResult {
    return {
      status: this.currentStatus(),
      jobs: this.jobs,
      wall_ms: this.wallMs(),
      artifacts: this.artifacts.map((artifact) => ({ ...artifact })),
      failed: this.failed.map((failure) => ({ ...failure })),
      skipped: this.skipped.map((skip) => ({ ...skip })),
      sidecars: this.sidecars.map((sidecar) => ({ ...sidecar })),
      reason: this.reason,
      errors: this.errors.map((error) => ({ ...error })),
    };
  }

  private skip(kind: MediaArtifactKind | 'media', out: string | null, reason: string): void {
    this.skipped.push({ kind, out, reason });
  }

  private record(error: unknown): CreativeErrorInfo {
    const info = errorInfo(error);
    this.errors.push(info);
    return info;
  }

  private emit(event: MediaEvent): void {
    try {
      this.options.onEvent?.(event);
    } catch {
      // An observer must never break the production line.
    }
  }

  private seed(): number {
    return this.options.seed ?? 0;
  }

  private nowMs(): number {
    return this.options.now().getTime();
  }

  private nowIso(): string {
    return this.options.now().toISOString();
  }

  private wallMs(): number {
    return Math.max(0, this.nowMs() - this.startedAt);
  }

  private async readJson(path: string): Promise<Record<string, unknown> | null> {
    let raw: string;
    try {
      raw = await this.options.transport.readText({ path });
    } catch (error) {
      if (isMissing(error)) return null;
      throw error;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch (error) {
      throw new CreativeError('media_plan_invalid', `${path}: invalid JSON (${messageOf(error)})`, {
        path,
      });
    }
    if (!isRecord(parsed)) {
      throw new CreativeError('media_plan_invalid', `${path}: expected a JSON object`, { path });
    }
    return parsed;
  }
}

// ── small helpers ───────────────────────────────────────────────────────────

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function codeOf(error: unknown): CreativeErrorCode {
  return error instanceof CreativeError ? error.code : 'unknown_error';
}

function isMissing(error: unknown): boolean {
  if (isRecord(error) && error.code === 'ENOENT') return true;
  return /ENOENT|no such file/i.test(messageOf(error));
}

function text(value: unknown): string | null {
  return typeof value === 'string' && value.trim().length > 0 ? value : null;
}

function stringArray(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === 'string')
    : [];
}

function stringRecord(value: unknown): Record<string, string> {
  if (!isRecord(value)) return {};
  const out: Record<string, string> = {};
  for (const [key, entry] of Object.entries(value)) {
    if (typeof entry === 'string') out[key] = entry;
  }
  return out;
}

function mediaKeys(media: unknown): Record<string, string> {
  return isRecord(media) ? stringRecord(media.keys) : {};
}

function mediaArtifacts(media: unknown): MediaArtifact[] {
  if (!isRecord(media) || !Array.isArray(media.artifacts)) return [];
  const artifacts: MediaArtifact[] = [];
  for (const entry of media.artifacts) {
    if (!isRecord(entry)) continue;
    const path = entry.path;
    const bytes = entry.bytes;
    const kind = entry.kind;
    if (typeof path !== 'string' || typeof bytes !== 'number') continue;
    artifacts.push({
      kind: (typeof kind === 'string' ? kind : 'cover') as MediaArtifactKind,
      path,
      job_id: typeof entry.job_id === 'string' ? entry.job_id : '',
      bytes,
    });
  }
  return artifacts;
}

function indexOf(entry: unknown): number {
  return isRecord(entry) && typeof entry.index === 'number' ? entry.index : Number.MAX_SAFE_INTEGER;
}
