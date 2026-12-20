/**
 * "Back" destination for the phone shell's screen stack — pure, dependency-free,
 * unit-tested by `scripts/swipe-back-wiring.test.mjs`.
 *
 * The shell has **three** ways to go back and they must all land on the same
 * page: the header button, the left-edge swipe (`SwipeBack`), and the Android
 * hardware key (`BackHandler`). When only the button knew the table, the swipe
 * silently ran into a no-op — the T760 report 「设置页滑动屏幕退回不到上一页」
 * (settings had no case in `goBack()`, so the page slid out and snapped back).
 *
 * So every detail page names its target here, once:
 *
 *   settings          → `settingsReturn` — where the ⚙ was pressed. Settings is
 *                       opened from the session list *and* from a conversation;
 *                       returning to the list would drop the open session.
 *   files / terminal  → `backTo` — the session the tool belongs to. Opening one
 *                       tool from another keeps the original target.
 *   share             → `backTo` — the conversation the shared message is in.
 *   chat              → the session list (the root of the 对话 tab).
 *   connect / sessions→ `none` — nothing to pop; the OS closes the app instead.
 *
 * A `Record<ScreenName, …>` on purpose: adding a screen to `layout/bottom-tabs.ts`
 * is a compile error until its back behaviour is decided.
 */

import type { ScreenName } from './bottom-tabs';

/** What a detail page pops to. `none` = there is no previous page. */
export type BackKind = 'none' | 'sessions' | 'backTo' | 'settingsReturn';

const BACK_KIND: Record<ScreenName, BackKind> = {
  connect: 'none',
  sessions: 'none',
  chat: 'sessions',
  files: 'backTo',
  media: 'backTo',
  terminal: 'backTo',
  share: 'backTo',
  settings: 'settingsReturn',
};

/** The back target of `name`, as a kind the shell resolves to a `Screen`. */
export function backKind(name: ScreenName): BackKind {
  return BACK_KIND[name];
}
