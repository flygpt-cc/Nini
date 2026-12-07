/**
 * Reading-position stability for the inverted transcript (design §6.2).
 *
 * 用户反馈（2026-12-07）：「如果对话页面用户屏幕向上滑动看历史消息，不应该因为
 * 对话内容持续输出而导致视图不稳定，应该停在当前视图。」
 *
 * The list is `inverted`, so `offset === 0` is the newest block and "at the
 * tail" means "near zero". Two pure helpers keep the screen still while a turn
 * streams:
 *
 *   - `shouldFollow` is the single definition of "the user is still at the
 *     tail": any growth may move the view **only** while this is true. Scrolling
 *     up past the threshold must freeze the viewport for *every* kind of growth
 *     (new message, streaming prose, tool rows).
 *   - `createFollowScheduler` coalesces the follow calls: `onContentSizeChange`
 *     fires on every streamed delta, and one native `scrollToOffset` per token
 *     is exactly the jitter we are removing. Within the window only the first
 *     request runs; the rest are dropped (the native
 *     `maintainVisibleContentPosition` keeps the offset pinned in between).
 *
 * No React / RN imports: the node test suite imports this file directly.
 */

/** Inverted list: an offset below this many points still counts as "at the tail". */
export const FOLLOW_THRESHOLD = 48;

/**
 * One follow per 100 ms. 100 ms is ~6 frames at 60 fps: fast enough that new
 * content still lands before the user notices, slow enough that a token-by-token
 * stream (dozens of deltas per second) issues at most a handful of scrolls
 * instead of one per delta.
 */
export const FOLLOW_THROTTLE_MS = 100;

/** Does a scroll offset still count as "reading the newest message"? */
export function shouldFollow(offset: number, threshold: number = FOLLOW_THRESHOLD): boolean {
  return offset < threshold;
}

export interface FollowScheduler {
  /** `true` when this request actually scrolled (callers/tests can count it). */
  notify(now?: number): boolean;
  /** Forget the last run (session switch / explicit jump-to-latest). */
  reset(): void;
}

/** Coalesces content-growth follows to at most one per `windowMs`. */
export function createFollowScheduler(
  scroll: () => void,
  windowMs: number = FOLLOW_THROTTLE_MS,
): FollowScheduler {
  let last = Number.NEGATIVE_INFINITY;
  return {
    notify(now: number = Date.now()): boolean {
      if (now - last < windowMs) return false;
      last = now;
      scroll();
      return true;
    },
    reset(): void {
      last = Number.NEGATIVE_INFINITY;
    },
  };
}
