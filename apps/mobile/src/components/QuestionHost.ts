/**
 * 决策卡的「宿主」：当前打开的会话 + 「滚到这张卡」。
 *
 * 卡片在虚拟化列表的深处（`FlatList` 的某一行），只有屏幕自己拿得到
 * `scrollToIndex`；卡片也需要知道自己在哪个会话里（tool part 本身不带
 * session）。所以屏幕在 `ChatScreen` 里放一个 provider，卡片与吸底条共用：
 *
 *   - 卡片输入框聚焦 / 吸底条被点按 → `focusQuestion(id)`（滚到 + 展开）；
 *   - 卡片按 part 找自己 → `sessionId`（`questionForPart` 的兜底需要它）。
 *
 * 值为 `null`（组件测试 / 屏幕外渲染）时调用方用 `?.` 直接跳过，不抛。
 */
import { createContext, useContext } from 'react';

export interface QuestionHostValue {
  /** 当前打开的会话（`null` = 还没选会话）。 */
  sessionId: string | null;
  /** 把某张卡滚进可见区并展开；找不到行时静默。 */
  focusQuestion(questionId: string): void;
  /** 最近一次「滚到这张卡」的 id + 递增 tick（卡片据此展开）。 */
  focusTick: { id: string; tick: number } | null;
}

export const QuestionHostContext = createContext<QuestionHostValue | null>(null);

export function useQuestionHost(): QuestionHostValue | null {
  return useContext(QuestionHostContext);
}
