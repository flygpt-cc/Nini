/**
 * 一次 turn = 一次 prompt：窄屏创作的「生成一章 / 生成大纲」。
 *
 * 为什么不直接跑 `CreativePipeline`（T773 的 `pipeline.ts`）：那个类是为了
 * **一次跑完整本**写的循环（outline → 第 1 章 → … → 第 N 章）。窄屏的产品口径是
 * **用户点一次 = 一个 turn = 一章**（设计文档 §5.3：一章一 turn 不是审美，是引擎
 * 现实 —— 单 turn 32 步 / 1800s / 40 万 token 预算），所以这里只做「一个单元」
 * 的那一段，并且复用包里的同一套 prompt 与守卫：
 *
 *   buildOutlinePrompt / buildChapterPrompt   ← 包里的文字规格
 *   assertSingleChapterPrompt                ← 一章一 turn 的硬闸
 *   CreativeTransport                         ← 同一个传输接口
 *
 * **禁止一次塞多章**有三层，任何一层单独成立都能拦住：
 *   1. prompt 由 `buildChapterPrompt` 生成，它只写当前这一章（模板里只有一个 marker）；
 *   2. 发出去之前 `assertSingleChapterPrompt` 再数一遍 marker：不是「恰好一个且是
 *      本章」就抛 `prompt_multi_chapter`，**transport.prompt 一次都不会被调用**；
 *   3. 同一个 turn 对象只允许提交一次（`prompt_already_sent`），重试要新建一个
 *      turn 对象 —— 否则「点两下」会变成两个 turn。
 *
 * **取消是 abort，不是本地隐藏**：`cancel()` 调 `transport.abort({sessionId})`
 * （daemon 侧 `POST /api/sessions/{id}/abort`，幂等），并且只调一次。竞态：
 * 如果取消发生在 `createSession` 还在飞的时刻，会话一回来就立刻 abort，**prompt
 * 永不发出**（否则用户点了停止，章节还在写）。
 *
 * **abort 的答复只是诊断**（T884，与包层 T820 对齐）：`aborted: false` 的意思是
 * 「这一轮已经结束，没东西可停」，abort 请求本身失败也只是断线。两者都进
 * `snapshot.abortReport`，**不进 `error`** —— 章节终态由文件决定，不由这个布尔值决定。
 *
 * 这个类不读时钟、不发请求、不写文件：`now` 与 `transport` 都是注入的。
 */

import {
  CreativeError,
  assertSingleChapterPrompt,
  buildChapterPrompt,
  buildOutlinePrompt,
  chapterMarkers,
  type CreativeErrorInfo,
  type CreativeTransport,
  type WorkChapter,
  type WorkDoc,
} from './shared';

export type CreationTurnKind = 'outline' | 'chapter';

export type CreationTurnPhase =
  /** 还没提交。 */
  | 'idle'
  /** 正在建会话 / 正在发 prompt。 */
  | 'submitting'
  /** prompt 已经发出，daemon 在写。 */
  | 'running'
  /** 用户点了停止，abort 已发（或正在发）。 */
  | 'stopping'
  /** 用户停止后停下：已写的章节保留。 */
  | 'stopped'
  /** 这一章/大纲写完了（由调用方根据 work.json + 文件判定后 `settle`）。 */
  | 'done'
  /** 失败（transport 错误 / 守卫拒绝 / 调用方判定失败）。 */
  | 'failed';

export interface CreationTurnSnapshot {
  kind: CreationTurnKind;
  /** 章节 turn 的章号；大纲 turn 是 `null`。 */
  chapter: number | null;
  phase: CreationTurnPhase;
  sessionId: string | null;
  /** 本 turn 发出的 prompt 条数：**永远 ≤ 1**。 */
  promptCalls: number;
  /** 停止的原因（只有用户点停止才是 `'user'`）。 */
  stopReason: 'user' | null;
  error: CreativeErrorInfo | null;
  /**
   * abort 的答复 —— **诊断，不是失败**（T820 / T884）。
   *
   * `aborted: false` 只说明「这一轮已经结束了，没东西可停」，章节终态由文件决定；
   * abort 请求本身失败（连接断了）也只记在这里，不进 `error`：状态仍落到
   * `stopped`，「已停止 · 已生成的章节保留」这句话依然成立，界面不该把断线
   * 写成「这一章失败了」。
   */
  abortReport: CreationTurnAbortReport | null;
  startedAt: string | null;
  updatedAt: string | null;
}

/** `transport.abort()` 的答复 + 它为什么没答复。两者都只供诊断。 */
export interface CreationTurnAbortReport {
  /** `true` / `false` 来自 daemon；`null` = 请求失败，没拿到答复。 */
  aborted: boolean | null;
  error: CreativeErrorInfo | null;
}

export interface CreationTurnOptions {
  transport: CreativeTransport;
  work: WorkDoc;
  kind: CreationTurnKind;
  /** 章节 turn 必填。 */
  chapter?: WorkChapter | null;
  /** 作品目录的**绝对**路径（daemon 的 `POST /api/sessions` 只接受已存在的目录）。 */
  workDir: string;
  /**
   * 生成 prompt 文字的函数。默认就是包里的 `buildTurnPrompt`；注入点存在的唯一
   * 理由是**让测试能把一段多章 prompt 塞进控制器**，证明「守卫在 submit 里」而不是
   * 只证明「守卫函数本身会抛」。
   */
  buildPrompt?: (work: WorkDoc, kind: CreationTurnKind, chapter: WorkChapter | null) => string;
  /** 已有会话就复用（作品详情里同一个作品的所有 turn 共用一个会话）。 */
  sessionId?: string | null;
  now: () => Date;
}

export interface CreationTurn {
  readonly snapshot: CreationTurnSnapshot;
  /** 发这一次 prompt。成功 = 已受理（不是已写完）。 */
  submit(): Promise<{ ok: boolean; error: CreativeErrorInfo | null }>;
  /** 停止：abort 该会话上的 turn（幂等，最多一次）。 */
  cancel(): Promise<void>;
  /** 调用方观察到本轮结束后落状态（`done` / `failed`）。 */
  settle(result: { ok: boolean; error?: CreativeErrorInfo | null }): void;
}

/** 把包的错误变成快照里的形状（未知错误也要有 code，不能是 `undefined`）。 */
function infoOf(error: unknown): CreativeErrorInfo {
  if (error instanceof CreativeError) {
    return {
      code: error.code,
      message: error.message,
      ...(error.details ? { details: error.details } : {}),
    };
  }
  return {
    code: 'unknown_error',
    message: error instanceof Error ? error.message : String(error),
  };
}

/** 本轮要发出去的那一段文字。大纲 turn 与章节 turn 是包里两段不同的规格。 */
export function buildTurnPrompt(
  work: WorkDoc,
  kind: CreationTurnKind,
  chapter?: WorkChapter | null,
): string {
  if (kind === 'outline') return buildOutlinePrompt(work);
  if (!chapter) {
    throw new CreativeError('missing_field', 'chapter turn needs a chapter to write');
  }
  return buildChapterPrompt(work, chapter);
}

/**
 * 发出去之前的最后一道闸。
 *
 * - 章节 turn：`assertSingleChapterPrompt`（恰好一个 marker，且是本章）；
 * - 大纲 turn：**一个 marker 都不许有** —— 大纲是唯一允许谈整本书的 turn，
 *   它一旦带上章号 marker，就等于把「这一章也写了吧」塞进了同一个 prompt。
 */
export function assertSingleTurnPrompt(
  text: string,
  kind: CreationTurnKind,
  chapter?: WorkChapter | null,
): void {
  if (kind === 'outline') {
    const markers = chapterMarkers(text);
    if (markers.length > 0) {
      throw new CreativeError(
        'prompt_multi_chapter',
        `outline prompt must not carry chapter markers (got [${markers.join(', ')}])`,
        { details: { markers } },
      );
    }
    return;
  }
  if (!chapter) {
    throw new CreativeError('missing_field', 'chapter turn needs a chapter to write');
  }
  assertSingleChapterPrompt(text, chapter);
}

export function createCreationTurn(options: CreationTurnOptions): CreationTurn {
  const { transport, work, kind, now } = options;
  const chapter = options.chapter ?? null;
  const buildPrompt = options.buildPrompt ?? buildTurnPrompt;

  let sessionId: string | null = options.sessionId ?? null;
  let phase: CreationTurnPhase = 'idle';
  let promptCalls = 0;
  let stopReason: 'user' | null = null;
  let error: CreativeErrorInfo | null = null;
  let abortReport: CreationTurnAbortReport | null = null;
  let startedAt: string | null = null;
  let updatedAt: string | null = null;

  let cancelled = false;
  /** abort 只发一次：重复点「停止」不该在 daemon 上留一串请求。 */
  let abortSent = false;
  let abortPromise: Promise<void> | null = null;
  /** `submit()` 在飞的时候 cancel 来了：等会话回来再决定 abort / 不发 prompt。 */
  let submitting = false;

  const stamp = () => {
    updatedAt = now().toISOString();
  };

  const snapshot = (): CreationTurnSnapshot => ({
    kind,
    chapter: chapter ? chapter.index : null,
    phase,
    sessionId,
    promptCalls,
    stopReason,
    error: error ? { ...error } : null,
    abortReport: abortReport ? { ...abortReport } : null,
    startedAt,
    updatedAt,
  });

  async function abort(): Promise<void> {
    // 没有会话可 abort：等 `submit()` 把会话建好之后自己调（否则这里把
    // `abortSent` 打上标记，等会话回来就再也不会 abort 了 —— 那正是「点了停止
    // 章节还在写」的竞态）。
    if (!sessionId || abortSent) return abortPromise ?? undefined;
    abortSent = true;
    const target = sessionId;
    abortPromise = (async () => {
      try {
        const report = await transport.abort({ sessionId: target });
        // `aborted: false` = 这一轮已经结束，没东西可停 —— 它**不说明**这一章失败，
        // 章节终态由文件决定（T820）。所以只留诊断。
        const aborted =
          report && typeof report === 'object' && typeof report.aborted === 'boolean'
            ? report.aborted
            : null;
        if (aborted !== null) abortReport = { aborted, error: null };
      } catch (failure) {
        // abort 失败不能把 UI 卡在 stopping：状态仍要落到 stopped，但**不能记成
        // error**（T884）：用户点的是「停止」，断线不代表这一章失败，也不影响
        // 「已生成的章节保留」。原因留作诊断。
        abortReport = { aborted: null, error: infoOf(failure) };
      }
    })();
    return abortPromise;
  }

  return {
    get snapshot() {
      return snapshot();
    },

    async submit() {
      if (promptCalls > 0) {
        // 一次 turn 一次 prompt：重试必须新建 turn（否则「继续」和「重试」会重叠）。
        error = {
          code: 'prompt_already_sent',
          message: 'one turn = one prompt; create a new turn to retry',
        };
        stamp();
        return { ok: false, error };
      }
      if (phase === 'submitting' || phase === 'running') {
        // 还没发出去但已经在发：再点一次不能排第二个 prompt。
        error = {
          code: 'already_running',
          message: 'this turn is already submitting its prompt',
        };
        stamp();
        return { ok: false, error };
      }
      if (cancelled) {
        error = { code: 'cancelled', message: 'turn was cancelled before the prompt was sent' };
        stamp();
        return { ok: false, error };
      }

      // 1. 先建文字，再过闸 —— 守卫不通过就一个请求都不发。
      let text: string;
      try {
        text = buildPrompt(work, kind, chapter);
        assertSingleTurnPrompt(text, kind, chapter);
      } catch (failure) {
        error = infoOf(failure);
        phase = 'failed';
        stamp();
        return { ok: false, error };
      }

      submitting = true;
      phase = 'submitting';
      startedAt = now().toISOString();
      stamp();

      try {
        if (!sessionId) {
          const session = await transport.createSession({
            cwd: options.workDir,
            title: work.title,
          });
          sessionId = session.sessionId;
          stamp();
          if (cancelled) {
            // 竞态：会话回来时用户已经点了停止 → 立刻 abort，prompt 不发出。
            phase = 'stopping';
            await abort();
            phase = 'stopped';
            stamp();
            return { ok: false, error: { code: 'cancelled', message: 'cancelled while opening the session' } };
          }
        }
        if (cancelled) {
          phase = 'stopping';
          await abort();
          phase = 'stopped';
          stamp();
          return { ok: false, error: { code: 'cancelled', message: 'cancelled before the prompt was sent' } };
        }

        await transport.prompt({ sessionId, text });
        promptCalls += 1;
        phase = 'running';
        stamp();
        return { ok: true, error: null };
      } catch (failure) {
        error = infoOf(failure);
        phase = 'failed';
        stamp();
        return { ok: false, error };
      } finally {
        submitting = false;
      }
    },

    async cancel() {
      if (phase === 'done' || phase === 'failed' || phase === 'stopped') return;
      cancelled = true;
      stopReason = 'user';
      // 还没提交（idle / 守卫已拒）→ 只是取消，不产生任何请求。
      if (promptCalls === 0 && !submitting) {
        phase = 'stopped';
        stamp();
        return;
      }
      phase = 'stopping';
      stamp();
      await abort();
      // 提交还在飞时，`submit()` 自己会把状态落到 stopped（见上面的竞态分支）；
      // 这里不抢着写，避免「stopping → stopped」两处同时落。
      if (!submitting) {
        phase = 'stopped';
        stamp();
      }
    },

    settle(result) {
      if (result.ok) {
        phase = 'done';
        error = null;
      } else {
        phase = 'failed';
        error = result.error ?? error;
      }
      stamp();
    },
  };
}
