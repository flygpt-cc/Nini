/**
 * T822 ③ — **when** a stream rebuild is worth a toast, and when the status line
 * is enough.
 *
 * 用户反馈的形态是「同一条『事件流缺口超出补发上限，正在用快照重建』反复弹」。
 * 根因有两个，这个文件只管第二个（第一个在 `useStore.resync` 的游标里）：
 * 重建是**自动**发生的（socket 掉线、回到前台、后台暂停后恢复），所以把它当
 * 用户动作那样 `notify()` 一条，等于把后台维护工作当成事故播报。
 *
 * 规则（纯函数，真值表在 `status-resync.test.mjs`）：
 *
 *   1. 页面在后台 ⇒ 只有状态行（`statusDetail`），不弹；
 *   2. 刚回到前台（`RESYNC_LIVE_GAP_MS` 内 resume 过）⇒ 同上 —— 那是后台恢复；
 *   3. 静默期（超过 `RESYNC_LIVE_GAP_MS` 没有事件）后的重连 ⇒ 同上 —— 自动重连；
 *   4. 用户正看着的实时缺口 ⇒ 可以弹**一条**，但同一个窗口
 *      （`RESYNC_NOTICE_WINDOW_MS`）内最多一条。
 *
 * **这个函数只回答「弹不弹」，不回答「重建不重建」**：重建永远执行（它没有
 * 任何 skip / delay 字段），降噪只作用于提示层。
 */

/** At most one rebuild toast per this window. */
export const RESYNC_NOTICE_WINDOW_MS = 10 * 60 * 1000;

/** A gap seen within this window after the last event counts as "live". */
export const RESYNC_LIVE_GAP_MS = 5_000;

export interface ResyncNoticeInput {
  nowMs: number;
  /** Is the document in the foreground? */
  visible: boolean;
  /** When the last protocol event arrived (`null` before the first one). */
  lastEventAt: number | null;
  /** When the tab last came back from the background (`null` if never). */
  resumedAt: number | null;
  /** When a rebuild toast was last shown (`null` if never). */
  lastToastAt: number | null;
}

export type ResyncNoticeReason = 'live-gap' | 'duplicate' | 'background' | 'idle';

export interface ResyncNotice {
  /** False ⇒ status line only. Never means "skip the rebuild". */
  toast: boolean;
  reason: ResyncNoticeReason;
}

/** Does this rebuild deserve a toast? (It is rebuilt either way.) */
export function resyncNotice(input: ResyncNoticeInput): ResyncNotice {
  if (!input.visible) return { toast: false, reason: 'background' };
  if (input.resumedAt !== null && input.nowMs - input.resumedAt <= RESYNC_LIVE_GAP_MS) {
    return { toast: false, reason: 'background' };
  }
  if (input.lastEventAt === null || input.nowMs - input.lastEventAt > RESYNC_LIVE_GAP_MS) {
    return { toast: false, reason: 'idle' };
  }
  if (
    input.lastToastAt !== null &&
    input.nowMs - input.lastToastAt < RESYNC_NOTICE_WINDOW_MS
  ) {
    return { toast: false, reason: 'duplicate' };
  }
  return { toast: true, reason: 'live-gap' };
}
