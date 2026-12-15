/** Public types for the creative runtime. Pure data — no I/O, no clock. */
import type { MediaMeta } from './media-types';

export const WORK_FORMS = ['novel', 'storyboard', 'podcast-script', 'template-pack'] as const;
export type WorkForm = (typeof WORK_FORMS)[number];

export const CHAPTER_STATUSES = ['planned', 'writing', 'done', 'failed'] as const;
export type ChapterStatus = (typeof CHAPTER_STATUSES)[number];

export interface WorkChapter {
  index: number;
  /** Path relative to the work directory, e.g. `chapters/ch-01.md`. */
  file: string;
  status: ChapterStatus;
}

/** `work.json` — the agent-written production plan. */
export interface WorkDoc {
  title: string;
  form: WorkForm;
  outline: string[];
  chapters: WorkChapter[];
}

export interface TokenUsage {
  input: number;
  output: number;
  reasoning: number;
  total: number;
}

export interface Budget {
  tokens: number;
}

/**
 * `meta.json` — the client-written sidecar.
 *
 * `cover` started as a reserved v1 `null`; the image form now fills it with a
 * work-relative artifact path (`assets/cover.png`), so it is `string | null`.
 * `media` is the media ledger — it carries wall time and bytes, never tokens.
 */
export interface MetaDoc {
  slug: string;
  title: string;
  form: WorkForm;
  cover: string | null;
  created_at: string;
  updated_at: string;
  tokens: TokenUsage;
  chapters_done: number;
  budget: Budget;
  cancelled_at: string | null;
  media?: MediaMeta;
  /**
   * T882: new works require `CHAPTER_END_MARKER` at the end of a chapter file
   * before it counts as complete. Absent on legacy works (content-only).
   */
  chapter_end_marker?: boolean;
}

/**
 * The only boundary the runtime talks to. Everything is injected so the same
 * pipeline runs against a daemon, a browser shim or the test fake.
 */
export interface CreativeTransport {
  createSession(input: { cwd: string; title: string }): Promise<{ sessionId: string }>;
  prompt(input: { sessionId: string; text: string }): Promise<void>;
  /**
   * Stop the in-flight turn. The daemon answers `{ aborted: boolean }`, where
   * `false` means "there was nothing left to abort" — the turn had already
   * finished. That answer is a **diagnostic only**: a chapter's terminal state
   * is decided by the file on disk, never by this boolean (T820).
   */
  abort(input: { sessionId: string }): Promise<void | { aborted?: boolean }>;
  readText(input: { path: string }): Promise<string>;
  writeText(input: { path: string; text: string }): Promise<void>;
  listDir(input: { path: string }): Promise<{ name: string; kind: 'file' | 'dir' }[]>;
  tokens(input: {
    sessionId: string;
  }): Promise<{ input: number; output: number; reasoning: number }>;
}

export type CreativeErrorCode =
  | 'invalid_json'
  | 'missing_field'
  | 'invalid_field'
  | 'invalid_form'
  | 'invalid_cover'
  | 'invalid_slug'
  | 'invalid_path'
  | 'invalid_chapter_status'
  | 'duplicate_chapter'
  | 'no_chapters'
  | 'work_unavailable'
  | 'work_recovered'
  | 'meta_recovered'
  | 'chapter_file_missing'
  | 'chapter_file_empty'
  | 'chapter_partial'
  | 'chapter_recovered'
  | 'budget_exhausted'
  | 'cancelled'
  | 'transport_error'
  | 'prompt_multi_chapter'
  | 'prompt_already_sent'
  | 'already_running'
  | 'media_unavailable'
  | 'media_meta_unavailable'
  | 'media_plan_invalid'
  | 'media_no_source'
  | 'media_no_generator'
  | 'media_ext_mismatch'
  | 'media_job_failed'
  | 'media_artifact_missing'
  | 'media_artifact_empty'
  | 'media_dependency_failed'
  | 'media_cancelled'
  | 'unknown_error';

export interface CreativeErrorInfo {
  code: CreativeErrorCode;
  message: string;
  path?: string;
  chapter?: number;
  details?: Record<string, unknown>;
}

export interface EstimationOptions {
  charsPerToken?: number;
  outputTokensPerCall?: number;
  /** Turns per chapter. v1 pins this to 1 (one chapter = one turn). */
  callsPerChapter?: number;
  callsPerOutline?: number;
  /** Callers of `estimatePromptTokens` may override the call count directly. */
  calls?: number;
}

export interface TokenEstimate {
  calls: number;
  chars: number;
  tokensIn: number;
  tokensOut: number;
  tokens: number;
}

export interface CreateWorkOptions {
  transport: CreativeTransport;
  workspace: string;
  slug: string;
  title: string;
  form: WorkForm;
  outline?: string[];
  /** Explicit chapter list; when omitted one planned chapter per outline beat. */
  chapters?: { index: number; file?: string }[];
  /** Reserved: v1 only accepts `null` (and rejects any non-null cover). */
  cover?: null;
  budget?: Budget;
  now: () => Date;
}

export interface CreatedWork {
  dir: string;
  work: WorkDoc;
  meta: MetaDoc;
}

export type PipelineStage = 'draft' | 'outline' | 'chapter' | 'done';
export type StopReason = 'budget' | 'cancelled' | 'error';

/** Why a chapter was kept as `done` without the usual "turn finished" path. */
export type ChapterRecoveryReason =
  /** `abort()` landed after the turn had written the chapter (取消晚到手). */
  | 'cancelled_turn_wrote_chapter'
  /** `work.json` said `failed`, but the chapter file already had text. */
  | 'content_ahead_of_status';

export type CreativeEvent =
  | { type: 'stage:outline' }
  | { type: 'stage:chapter' }
  | { type: 'chapter:start'; chapter: number }
  | {
      type: 'chapter:done';
      chapter: number;
      tokens: TokenUsage;
      /** `true` when the content, not the turn, decided the status (T820). */
      recovered?: boolean;
      reason?: ChapterRecoveryReason;
    }
  | { type: 'chapter:failed'; chapter: number; error: CreativeErrorInfo }
  | { type: 'chapter:partial'; chapter: number; error: CreativeErrorInfo }
  | { type: 'stopped'; reason: StopReason };

export interface PipelineResult {
  status: 'done' | 'stopped' | 'failed';
  stage: PipelineStage;
  stopReason: StopReason | null;
  promptCalls: number;
  chapters: WorkChapter[];
  tokens: TokenUsage;
  errors: CreativeErrorInfo[];
  sessionId: string | null;
}

export interface PipelineOptions {
  transport: CreativeTransport;
  workspace: string;
  slug: string;
  /** Clock is injected: the runtime never reads `Date.now()` itself. */
  now: () => Date;
  budget?: Budget;
  estimation?: EstimationOptions;
  onEvent?: (event: CreativeEvent) => void;
}
