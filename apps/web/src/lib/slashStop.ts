/**
 * `/stop` — end the running turn from the composer (web console + desktop shell).
 *
 * 2026-12-08：停止按钮早就在了，但斜杠命令表里没有 `/stop` —— 输入框里敲
 * `/stop` 只会被当成一句普通 prompt 发出去。这里把「决定 + 文案 + 调用」收进
 * 一个依赖-free 的模块，node 的 type stripping 直接导入（`scripts/slash-stop.test.mjs`）：
 *
 *   - 有回合在跑（`turnIsRunning` 的三个来源任一为真）→ `abort()`（store 现有
 *     动作，不新写请求）；
 *   - 空闲 → 只给中性的 info「没有正在进行的回合」，**不发任何请求**、不弹 error；
 *   - `/stop` 永不 `POST /prompt`：composer 在 `submit()` 之前就把它拦下。
 *
 * The `abort` dependency is the existing store action; callers pass
 * `() => abort({ silent: true })` so the one user-facing line is this command's
 * own (the raw action's wording is an implementation detail of the button path).
 */

/** What the composer matches: `/stop` exactly, nothing else. */
export const STOP_COMMAND = '/stop';

/** Which info line a `/stop` leaves behind; the caller resolves the i18n key. */
export type StopNotice = 'stopped' | 'idle';

/** i18n keys, one per notice — copy lives in `lib/i18n.ts`, never inline here. */
export const STOP_NOTICE_KEYS: Record<StopNotice, string> = {
  stopped: 'composer.notice.stopped',
  idle: 'composer.notice.noTurn',
};

export interface StopCommandDeps {
  /** `turnIsRunning({ pendingTurn, sending, status })` — the same input as the button. */
  running: boolean;
  /** The existing store action (`POST …/abort`); never a prompt send. */
  abort: () => Promise<void>;
  /** Show one info line for the outcome. */
  notify: (notice: StopNotice, i18nKey: string) => void;
}

/** True for the one local command this module owns: `/stop` (trim-tolerant). */
export function isStopCommand(text: string): boolean {
  return text.trim() === STOP_COMMAND;
}

/**
 * Run `/stop`: abort a running turn, otherwise say there is nothing to stop.
 * Returns the outcome so a caller/test can assert which branch ran.
 */
export async function runStopCommand(deps: StopCommandDeps): Promise<StopNotice> {
  if (!deps.running) {
    deps.notify('idle', STOP_NOTICE_KEYS.idle);
    return 'idle';
  }
  await deps.abort();
  deps.notify('stopped', STOP_NOTICE_KEYS.stopped);
  return 'stopped';
}
