# 对话降噪（Transcript noise reduction）

状态：现行，2026-12-04。适用：Web / 桌面（内嵌 Web）/ iOS+iPadOS / Android / TUI。
实现必须逐条对齐本文；各端可以有不同的视觉，但**可见内容与折叠规则必须一致**。

## 为什么

真实库（`~/.nini/nini.db`，1.2G）实测：

```
assistant messages   105,380
其中 tool-only        91,830   (87%)
system messages          423
parts: tool 114,413 · reasoning 76,980 · text 19,273
```

87% 的行是「只有工具调用、没有正文」的 assistant 消息，每条还带一个消息头
（`Nini · 2 分钟前 · 812 tokens`）。对话页因此被工具噪音淹没。

参照 opencode 的做法：工具调用不单独占据消息行，连续工具收成紧凑块；reasoning
默认折叠；内部 system 事件不渲染。

## 规则（必须全部满足）

### R1 工具段（tool-only 合并）

- 判定：assistant 消息**没有非空 text part**（只有 tool / reasoning / 空 part）。
- 连续 N 条这样的消息合并为**一个**折叠块，文案：
  `⚙ N 次工具调用` + 可选 `· M 失败` + 可选 `· 41s`（首末消息时间差）。
- 折叠状态**不显示消息头**（角色 / 时间 / tokens）。
- 展开后按原顺序显示各工具卡；单张卡的折叠行为保留。

### R2 消息头

- 只有**含正文**的消息显示消息头：user 消息、assistant 里有 text 的消息。
- tool-only 段、system 行不显示消息头。

### R3 system 消息默认隐藏

- 默认不渲染 `role=system` 的消息。
- 提供一个持久化开关「显示系统事件」：Web 用 `localStorage["nini.web.showSystem"]`，
  App 用 `AsyncStorage["nini.app.showSystem"]`，TUI 用 `[appearance] show_system_events`。
- 打开后以极简样式显示：一行小字 + 时间，无头像、无角色标签、无 tokens。

### R4 reasoning 默认折叠

- summary 文案带信息量：`思考 · 1.2k tokens`；拿不到 tokens 时只显示 `思考`。
- 展开后按 Markdown 渲染。

### R5 空 part 不渲染

- text 为空或只有空白 → 跳过；reasoning 同理。

### R6 性能

- 分组计算必须 memo 化（按消息 id + part 数量做键），不得在每个 delta 上全量重算。
- 单会话 9.7k parts（实测最大）滚动保持 60fps 目标，至少不卡顿。

## 各端接入点

| 端 | 文件 |
| --- | --- |
| Web / 桌面 | `apps/web/src/components/ChatView.tsx`（`PartView` / `MessageRow`）、`ToolCard.tsx` |
| App | `apps/mobile/src/screens/ChatScreen.tsx`、`components/MessageBubble.tsx`、`ToolCard.tsx` |
| TUI | `apps/nini-cli/nini_cli/tui/widgets.py`（transcript 渲染）、`store.py` 的消息分组 |

## 验收（每端都要跑）

1. 打开 tool-heavy 会话，默认只看到：user 消息、assistant 正文、若干「⚙ N 次工具调用」块。
2. 展开工具段 → 逐张工具卡；再展开可看参数/输出。
3. system 开关默认关闭；打开后可见且样式极简。
4. 空 part 不出现。
5. 各端测试全绿，并各留一张 collapsed / expanded / system-on 截图。
