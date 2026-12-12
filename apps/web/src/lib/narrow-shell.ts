/**
 * 窄屏外壳（≤900px）—— 会话列表 ↔ 对话 的两屏栈（T661）。
 *
 * 手机 App（`apps/mobile/App.tsx`）的 `screen` 栈是这里的参照物：窄屏下「会话列表」
 * 与「对话」是**两个整屏**，不是并排两栏，也不是抽屉压在主区上面。返回列表时列表
 * 那一屏只是被藏起来（`visibility: hidden`），没有卸载，所以行、筛选、选中态和
 * `scrollTop` 全都在。
 *
 * 三条规则（纯函数，node 测试直接 import）：
 *
 *   1. `screenForView()` —— 设置 / 洞察这类整页渲染在**对话那一栏**里（`/settings`
 *      与 `/insights` 复用 `.chat-col`），所以非对话视图一律落在 chat screen；
 *      不这样做，从列表页点 ⚙ 会把设置页渲染在被藏起来的那一屏里，屏幕上什么都不
 *      发生。
 *   2. `nextScreenOnSessionChange()` —— 只处理「一条会话都不剩了」：删掉最后一条
 *      时回到列表屏，不把空白对话钉在屏幕上。进对话屏永远是显式动作
 *      （`SessionList.onPick`：点行 / 本地搜索选中 / 新建成功），不靠 id 变化抢屏。
 *      落地在**列表屏**（T822 ①）：窄屏打开就是会话列表，`‹ 会话` 是对话屏里
 *      回列表的入口。商店水合恢复了 `activeSessionId` 也不进对话屏。
 *   3. `narrowConnectionName()` —— 顶栏里的「连接名」：中继给机器名、直连给 host、
 *      本机窗口给项目名、其余（浏览器 / mock）给 daemon 名。永远只有一行、可截断。
 *
 * **桌面（≥901px）一格不动**：这些函数只被窄屏分支调用，`NARROW_SHELL_QUERY` 与
 * `index.css` 的 `@media (max-width: 900px)`、`lib/bottom-tabs.ts` 的 `NARROW_QUERY`
 * 是同一个数字。
 */

import { NARROW_QUERY } from './bottom-tabs';
import { projectBasename } from './mode';

export type NarrowScreen = 'list' | 'chat';

/**
 * The two screens, list first (the landing order). Exported so the test and the
 * shell read the same list instead of re-typing `'list' | 'chat'` everywhere.
 */
export const NARROW_SCREENS: readonly NarrowScreen[] = ['list', 'chat'];

/**
 * T822 ① — where a narrow window **lands**.
 *
 * 窄屏首屏与「宽 → 窄拖拽」都落在**会话列表**：手机 App 的 `screen` 栈也是这样，
 * 打开 App 先看到会话，不是上一次那条对话。
 *
 * 这**不是**靠 `nextScreenOnSessionChange()` 做到的 —— 那个函数只处理「删空回
 * 列表」，水合时 `activeSessionId` 从 `null` 变成一条 id 时它保持 `current`。
 * 所以初值本身必须是 `list`：否则商店一恢复选中，首屏就是对话屏。
 *
 * `/settings`、`/insights` 不受影响：它们是整页视图，`screenForView()` 把它们
 * 映射到对话栏渲染，「窄屏落在哪一屏」改变不了它们的位置。
 */
export const INITIAL_NARROW_SCREEN: NarrowScreen = 'list';

/** The three top-level surfaces the bottom bar switches between. */
type TabName = 'chat' | 'entertainment' | 'creation';

/**
 * Where the entertainment stack is (T772). `home` is a list page (cards +
 * 「继续」); `run` is the game itself — a detail page, exactly like 对话.
 */
export type EntertainmentScreen = 'home' | 'run';

/**
 * Where the creation stack is (T775). `home` = 我的作品（列表页，段控 + FAB）；
 * `new` / `run`（进行中）/ `work`（作品详情）都是详情页 —— 与娱乐对局同一口径。
 */
export type CreationScreen = 'home' | 'new' | 'run' | 'work';

/** One breakpoint, three consumers (CSS / this module / bottom tabs). */
export const NARROW_SHELL_QUERY = NARROW_QUERY;

/** The narrow top bar's slots, left to right. Nothing else may be added. */
export const NARROW_BAR_SLOTS = ['status', 'connection', 'favorites', 'more', 'settings'] as const;
export type NarrowBarSlot = (typeof NARROW_BAR_SLOTS)[number];

/**
 * 顶栏**禁止**出现的槽位：主题 / 语言 / 模型 / 品牌。主题与语言已经收进
 * `/settings`（T658），模型属于会话（输入卡里的上下文行），品牌在窄屏没有位置。
 * 单测按这份清单断言「没被搬回来」。
 */
export const NARROW_BAR_FORBIDDEN = ['theme', 'lang', 'model', 'brand'] as const;

/**
 * 窄屏外壳（顶栏 + 底部 tab）只在**列表页**出现（用户 2026-12-11 17:29）：
 *
 *   · `/settings`、`/insights` 是整页详情 —— 进了详情就没有外壳；
 *   · 娱乐首页算列表页（外壳照旧）；**对局页是详情**（T772）—— 游戏自己占满
 *     整屏，返回键在它的头部，外壳收起；
 *   · 创作首页（我的作品）算列表页；**新建 / 进行中 / 作品详情是详情**（T775）——
 *     返回键在各页头部，外壳收起；
 *   · 对话 tab 里只有**会话列表那一屏**算列表页：进了对话（详情）外壳就收起来，
 *     靠会话头部自己的 `‹ 会话` 回去。
 *
 * 宽屏不消费这个判定（`AppLayout` 用 `!isNarrow || chrome` 门控 `BottomTabs`，
 * `NarrowTopBar` 本身只在窄屏渲染）。
 */
export function showsNarrowChrome(
  view: 'chat' | 'insights' | 'settings' | 'search' | undefined,
  screen: NarrowScreen,
  tab: TabName,
  entertainment: EntertainmentScreen = 'home',
  creation: CreationScreen = 'home',
): boolean {
  if ((view ?? 'chat') !== 'chat') return false;
  if (tab === 'entertainment') return entertainment === 'home';
  if (tab === 'creation') return creation === 'home';
  if (tab !== 'chat') return true;
  return screen === 'list';
}

/** Which of the two screens is in front. Non-chat pages always live in `chat`. */
export function screenForView(
  view: 'chat' | 'insights' | 'settings' | 'search' | undefined,
  screen: NarrowScreen,
): NarrowScreen {
  return (view ?? 'chat') === 'chat' ? screen : 'chat';
}

/**
 * Screen changes for the stack. Entering 对话 is always an **explicit user action**
 * (`SessionList.onPick`, which fires on a row tap, on a local-search pick and after
 * a successful 新建) — never a side effect of the store hydrating. A narrow window
 * therefore reloads onto the list (the phone does the same), even when the last
 * conversation is still selected.
 *
 * The one automatic move left is losing the selection entirely: when the last
 * session is deleted we return to 列表 instead of pinning an empty conversation.
 */
export function nextScreenOnSessionChange({
  current,
  activeId,
  previousId,
}: {
  current: NarrowScreen;
  activeId: string | null;
  previousId: string | null;
}): NarrowScreen {
  if (!activeId && previousId) return 'list';
  return current;
}

export interface ConnectionNameInput {
  /** The desktop window's role (`host` / `client`), `null` in a plain browser. */
  windowMode?: 'host' | 'client' | null;
  /** What the console dialled: direct HTTP, relay WS, or the built-in mock. */
  connectionMode?: 'direct' | 'relay' | 'mock' | null;
  relayMachine?: string | null;
  /** `host:port` of a direct connection. */
  directHost?: string | null;
  serverName?: string | null;
  workspace?: string | null;
}

export interface ConnectionName {
  kind: 'host' | 'relay' | 'direct' | 'server';
  /** One line, truncatable. Empty only when nothing at all is known. */
  name: string;
}

/**
 * The single 「连接名」 shown in the narrow bar (the phone's `中继 · <machine>` /
 * server name). Prefixes are deliberately dropped: at 390px the prefix eats the
 * machine name, and the dot right next to it already says what kind of link it is.
 */
export function narrowConnectionName(input: ConnectionNameInput): ConnectionName {
  const clean = (value?: string | null) => (value ?? '').trim();
  const server = clean(input.serverName);
  if (input.connectionMode === 'relay') {
    return { kind: 'relay', name: clean(input.relayMachine) || server };
  }
  if (input.connectionMode === 'direct') {
    return { kind: 'direct', name: clean(input.directHost) || server };
  }
  if (input.windowMode === 'host') {
    return { kind: 'host', name: projectBasename(clean(input.workspace)) || server };
  }
  return { kind: 'server', name: server || projectBasename(clean(input.workspace)) };
}

/** `host:port` out of a direct-connection URL; the raw string when unparseable. */
export function hostOf(value?: string | null): string {
  const raw = (value ?? '').trim();
  if (!raw) return '';
  try {
    return new URL(raw).host;
  } catch {
    return raw;
  }
}
