/**
 * 「文件 / 终端」是**当前会话**的工具，不是全局导航。
 *
 * 用户反馈（2026-12-03）：这两个按钮挂在会话列表页头部，既拥挤又不属于顶部
 * 导航——列表页还没进入任何会话，它们没有可作用的上下文。现在它们只出现在
 * `ChatScreen` 的标题行：有会话才有；点开走的仍是 `App.tsx` 里同一套
 * `files` / `terminal` 路由与同一个 `FilesScreen` / `TerminalScreen`。
 *
 * 纯函数模块：`ChatScreen` 只负责把这里返回的列表渲染成按钮，「有没有会话」
 * 可以在没有设备的情况下断言。
 */

export type ChatTool = 'files' | 'terminal';

export interface ChatToolTab {
  tool: ChatTool;
  /** i18n key — the label is read through `t()` at render time. */
  labelKey: 'files.title' | 'terminal.title';
  /** Same glyph vocabulary as the session row / web console. */
  glyph: string;
  testID: string;
}

/**
 * No session → no file/terminal context: the chat header renders no tools at
 * all (there is nothing for them to act on).
 */
export function chatToolTabs(hasSession: boolean): ChatToolTab[] {
  if (!hasSession) return [];
  return [
    { tool: 'files', labelKey: 'files.title', glyph: '▤', testID: 'chat-files' },
    { tool: 'terminal', labelKey: 'terminal.title', glyph: '>_', testID: 'chat-terminal' },
  ];
}
