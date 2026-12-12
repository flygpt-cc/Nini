/**
 * Media orchestration types.
 *
 * A second, deliberately separate boundary: the text line keeps
 * `src/pipeline.ts` and `CreativeTransport`, while every image / audio / video
 * job goes through an injected `MediaTransport`. This package still never calls
 * `fetch`, never reads `Date.now()` and never spawns a process.
 *
 * Cost model: a media job costs **wall time and bytes, never tokens**. Nothing
 * here may write `meta.tokens`; media accounting lives in `meta.media`.
 */
import type { CreativeErrorCode, CreativeErrorInfo, CreativeTransport, WorkForm } from './types';

/** What a generator can produce, and what a job asks for. */
export const MEDIA_KINDS = ['image', 'audio', 'video', 'music', 'concat'] as const;
export type MediaKind = (typeof MEDIA_KINDS)[number];

/** The five media forms this orchestrator knows how to run. */
export const MEDIA_FORMS = ['cover', 'storyboard', 'podcast', 'video', 'music'] as const;
export type MediaForm = (typeof MEDIA_FORMS)[number];

/** What a produced file *is*, as recorded in `meta.media.artifacts[].kind`. */
export const MEDIA_ARTIFACT_KINDS = [
  'cover',
  'panel',
  'segment',
  'episode',
  'video',
  'bgm',
] as const;
export type MediaArtifactKind = (typeof MEDIA_ARTIFACT_KINDS)[number];

export const MEDIA_RUN_STATUSES = ['done', 'partial', 'failed', 'skipped', 'unavailable'] as const;
export type MediaRunStatus = (typeof MEDIA_RUN_STATUSES)[number];

/** The capability bit the control plane has to grant for any media job. */
export const MEDIA_CAPABILITY = 'media.generate';

export const ASSET_DIR = 'assets';
export const STORYBOARD_FILE = 'storyboard.json';
export const SCRIPT_FILE = 'script.json';
export const SUBTITLE_FILE = 'assets/episode.srt';
/** Fallback panel length, in milliseconds, when `storyboard.json` omits one. */
export const DEFAULT_PANEL_MS = 3000;
/** One retry per slot: a single bad panel must never re-run the whole book. */
export const DEFAULT_MAX_ATTEMPTS = 2;

/** `GET /api/media/generators` — one row per installed backend. */
export interface MediaGenerator {
  id: string;
  kind: MediaKind;
  label: string;
  available: boolean;
  /** Why an unavailable generator cannot run (shown verbatim in skip reasons). */
  reason: string | null;
  /** Extension the backend actually writes, e.g. `.png`. */
  output_ext: string;
}

/** `params` of `POST /api/media/jobs`. `duration` is in seconds. */
export interface MediaJobParams {
  duration?: number;
  size?: string;
  seed?: number;
}

/**
 * `POST /api/media/jobs` body.
 *
 * `inputs` is the one field the server shape in this card does not spell out:
 * a video needs the generated panels and a concat needs the segments, and a
 * job that only names `out` cannot express that. It is kept top-level (next to
 * `out`, not buried in `params`) and the same paths are also listed in
 * `prompt`, so a backend that only reads `prompt` still sees them.
 */
export interface MediaJobSpec {
  kind: MediaKind;
  /** Work slug — the server uses it to mount the work directory. */
  work: string;
  prompt: string;
  /** Artifact path relative to the work directory, e.g. `assets/cover.png`. */
  out: string;
  inputs: string[];
  params: MediaJobParams;
}

export type MediaJobState = 'queued' | 'running' | 'done' | 'failed';

/** `GET /api/media/jobs/{id}`. */
export interface MediaJobStatus {
  job_id: string;
  status: MediaJobState;
  exit_code: number | null;
  duration_ms: number | null;
  bytes: number | null;
  error: string | null;
}

export interface ArtifactStat {
  exists: boolean;
  bytes: number;
}

/**
 * The media boundary. `generators / submit / wait / cancel` map 1:1 to the
 * server routes; `stat` is not a server call — it probes the mounted work
 * directory, because "bytes > 0" has to be checked against the file that
 * actually landed, not against what the job claimed.
 */
export interface MediaTransport {
  generators(): Promise<MediaGenerator[]>;
  submit(job: MediaJobSpec): Promise<{ job_id: string; status: MediaJobState }>;
  wait(jobId: string): Promise<MediaJobStatus>;
  cancel(jobId: string): Promise<void>;
  stat(out: string): Promise<ArtifactStat>;
}

export interface MediaArtifact {
  kind: MediaArtifactKind;
  path: string;
  job_id: string;
  bytes: number;
}

export interface MediaFailure {
  kind: MediaArtifactKind | 'media';
  out: string | null;
  index: number | null;
  code: CreativeErrorCode;
  message: string;
  /** How many jobs this slot burned before giving up (0 = never submitted). */
  attempts: number;
}

export interface MediaSkip {
  kind: MediaArtifactKind | 'media';
  out: string | null;
  reason: string;
}

/** A file the orchestrator writes itself (no job), e.g. the burned-in subtitle. */
export interface MediaSidecar {
  kind: 'subtitle';
  path: string;
  bytes: number;
}

/** `meta.media` — the whole media ledger, rewritten per run. */
export interface MediaMeta {
  status: MediaRunStatus;
  /** How many jobs this run actually submitted (failed attempts included). */
  jobs: number;
  failed: MediaFailure[];
  skipped: MediaSkip[];
  wall_ms: number;
  artifacts: MediaArtifact[];
  /** `hash(prompt + seed)` per artifact path — the idempotency key. */
  keys: Record<string, string>;
  sidecars: MediaSidecar[];
  reason: string | null;
}

/** One unit of work: exactly one job, or one reused artifact. */
export interface MediaSlot {
  form: MediaForm;
  artifact: MediaArtifactKind;
  /** Panel / segment ordinal; `null` for singletons (cover, episode, video). */
  index: number | null;
  out: string;
  ext: string;
  jobKind: MediaKind;
  prompt: string;
  inputs: string[];
  params: MediaJobParams;
  /** Artifacts that must already exist before this slot may be submitted. */
  requires: string[];
  /** Kept for write-back and for the subtitle track; not sent to the server. */
  duration_ms?: number;
  caption?: string | null;
  generator: MediaGenerator;
}

export type MediaEvent =
  | { type: 'media.job.started'; kind: MediaKind; out: string; attempt: number }
  | {
      type: 'media.job.finished';
      kind: MediaKind;
      out: string;
      job_id: string;
      status: MediaJobState;
      bytes: number | null;
      duration_ms: number | null;
      error: string | null;
    }
  | { type: 'media.job.reused'; kind: MediaKind; out: string; bytes: number }
  | { type: 'media.form.done'; form: MediaForm; status: MediaRunStatus }
  | { type: 'media.unavailable'; reason: string };

export interface MediaOptions {
  /** Text I/O for the work directory (work.json / meta.json / storyboard.json). */
  transport: CreativeTransport;
  media: MediaTransport;
  workspace: string;
  slug: string;
  now: () => Date;
  /**
   * Capability bits from the control plane. **Omitted** means "not advertised",
   * which keeps media on (providing a `MediaTransport` is the opt-in). Once the
   * object is passed, `media.generate` must be literally `true`.
   */
  capabilities?: Record<string, boolean>;
  /** Defaults to all five forms; each one still gates on its own sources. */
  forms?: readonly MediaForm[];
  maxAttempts?: number;
  seed?: number;
  onEvent?: (event: MediaEvent) => void;
}

export interface MediaRunResult {
  status: MediaRunStatus;
  jobs: number;
  wall_ms: number;
  artifacts: MediaArtifact[];
  failed: MediaFailure[];
  skipped: MediaSkip[];
  sidecars: MediaSidecar[];
  reason: string | null;
  errors: CreativeErrorInfo[];
}

/** Everything the planners need about the work, resolved once per run. */
export interface MediaWorkContext {
  slug: string;
  title: string;
  form: WorkForm;
  outline: string[];
}
