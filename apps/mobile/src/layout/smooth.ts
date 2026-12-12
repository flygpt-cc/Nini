/**
 * 平滑更新（2026-12-12，T754）—— 哪些重排值得一次 `LayoutAnimation`。
 *
 * 用户要求：「原地也要平滑更新，用户无感知」。这里只回答「要不要动画」：
 *
 *   1. **只对结构性变化**：一组 id 变了（合并一页 / 新增一行 / 多一条消息）才动
 *      画。流式 delta 不换 id，所以**每个 token 都不会**触发重排动画。
 *   2. **首帧不动画**：`previous === null` 或上一份为空时，画的是「从无到有」的
 *      第一帧——那正是冷启动最怕的「闪一下」，直接画出来。
 *
 * 纯函数、无 import（node 的类型擦除可以直接 import，测试断言的正是这两条
 * 判据）。真正调 RN `LayoutAnimation` 的地方在 `smooth-native.ts`。
 */

/** One list's structure, as a value a ref can remember between renders. */
export function layoutSignature(ids: ReadonlyArray<string>): string {
  return ids.join('\u0000');
}

/**
 * `true` = 这一次重排值得动画。
 *
 * `previous === null` 表示「还没有画过」（首帧）；`previous` 为空串表示「上一帧
 * 是空的」——两者都是「从无到有」，直接画，不做淡入。
 */
export function shouldAnimateLayout(previous: string | null, next: string): boolean {
  if (previous === null || previous.length === 0) return false;
  return previous !== next;
}
