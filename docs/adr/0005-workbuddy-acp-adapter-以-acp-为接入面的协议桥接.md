# ADR-0005：WorkBuddy ACP Adapter：以 ACP 为接入面的协议桥接

- 状态：accepted
- 日期：2026-12-05
- 决策者：<角色/人>

## 背景
C 方案：把 WorkBuddy 当作完整 agent（模型+工具+记忆）接入 Nini。已确认 codebuddy CLI 支持 ACP（session/new|load|prompt|update|cancel 等）与 --serve HTTP/SSE 两条进程面；Nini 侧有 Runtime Adapter 协议（contract-v1.md §25，9 个方法）与 packages/nini-adapter 骨架。

## 决策
新增 workbuddy-acp-bridge：以 AdapterServer 为骨架，把 §25 九方法翻译为 ACP；ACP transport 走端口倒置（stdio 主 + HTTP/SSE 备）；两套 seq 分离；会话以 Nini host 为唯一事实源，bridge 只做协议翻译；身份用 authenticate mode=auto 复用桌面登录态；删除仅删 Nini 侧记录。

## 备选方案
| 方案 | 优点 | 缺点 | 结论 |
| --- | --- | --- | --- |
| ... | ... | ... | ... |

## 后果
正面：五端 UI 原生接管 WorkBuddy；不用改 WorkBuddy 或把模型配进 provider；transport 可替换。负面：ACP payload 未公开需 spike 冻结；headless 登录态/额度链路未验证；删除语义与 pin/rename 不覆盖（v2）。

## 相关
<关联 ADR、文档、模块>
