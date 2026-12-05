# 架构设计 skill 日志

> 由 `log.ts show` 生成，勿手改本文件。

## 调用记录

- `2026-12-04T16:03:26.522Z` 调用：设计 skill 机制架构：以 OpenCode（电池内置/daemon/SKILL.md/原生子代理）与 Pi（极简可编程 harness/扩展+Codemode）为参照，二者可打通（session=- agent=nini）
- `2026-12-05T03:39:39.580Z` 调用：盘点 nini 架构设计方案中待实施项的数量（session=- agent=-）
- `2026-12-05T06:44:16.795Z` 调用：设计 WorkBuddy(C方案) 接入 Nini Runtime Adapter 的架构（session=- agent=-）

## 修改记录

- `2026-12-04T16:23:53.357Z` create docs/arch-design/architecture/20261204-skill-mechanism.md（artifact）：skill 机制架构方案：渐进披露 + 来源四级 + 技能级权限 + MCP/Codemode 扩展点
- `2026-12-04T16:23:55.547Z` create docs/arch-design/architecture/assets/20261204-skill-mechanism.manifest.json（artifact）：10 模块 manifest，依赖无环、无向上依赖
- `2026-12-04T16:23:57.448Z` create docs/adr/0004-skill-mechanism.md（adr）：ADR 0004：渐进披露 + 来源分层 + 技能级权限
- `2026-12-04T17:00:12.822Z` update docs/arch-design/architecture/20261204-skill-mechanism.md（artifact）：v2 排期：远程签名+沙箱；@skill: 引导式；索引裁剪信号定为 LRU
- `2026-12-04T17:00:13.784Z` update docs/adr/0004-skill-mechanism.md（adr）：ADR 0004 决策更新：引导式 @skill:、LRU 裁剪、v2 签名/沙箱
- `2026-12-04T17:16:30.152Z` update docs/arch-design/architecture/20261204-skill-mechanism.md（artifact）：补齐 ADR 索引与评分报告（R1 4/5 通过门禁）
- `2026-12-04T17:16:32.293Z` update docs/adr/0004-skill-mechanism.md（artifact）：ADR 0004 对齐模板：补备选方案/决策者/相关
- `2026-12-04T17:49:38.056Z` create docs/arch-design/requirements/20261204-skill-mechanism-requirements.md（artifact）：阶段0需求小结：渐进披露/来源四级/权限先行，8功能+7非功能+5成功判据
- `2026-12-04T17:49:39.332Z` create docs/arch-design/review/20261204-skill-mechanism-review.md（artifact）：arch-reviewer 复核：无P0/P1，5项P2（迁移标注/schema示例/TTL状态机/端口多实现/度量口径）
- `2026-12-04T17:49:41.730Z` create docs/arch-design/review/20261204-skill-mechanism-score.md（artifact）：arch-scorer 评分：4/5，无P0/P1，门禁通过
- `2026-12-04T17:50:41.685Z` update docs/adr/0004-skill-mechanism.md（adr）：ADR 0004 状态确认：proposed → accepted
- `2026-12-04T17:50:43.269Z` update docs/arch-design/architecture/20261204-skill-mechanism.md（artifact）：方案状态定稿：candidate → accepted
- `2026-12-05T07:12:52.653Z` create docs/arch-design/requirements/20261205-workbuddy-acp-adapter-requirements.md（artifact）：WorkBuddy ACP Adapter 需求澄清（阶段0）
- `2026-12-05T07:12:55.062Z` create docs/arch-design/architecture/20261205-workbuddy-acp-adapter.md（artifact）：WorkBuddy ACP Adapter 主方案（阶段1）
- `2026-12-05T07:12:56.618Z` create docs/arch-design/architecture/assets/20261205-workbuddy-acp-adapter.manifest.json（artifact）：WorkBuddy ACP Adapter manifest 15 模块
- `2026-12-05T07:12:59.128Z` create docs/arch-design/review/20261205-workbuddy-acp-adapter-review.md（artifact）：WorkBuddy ACP Adapter 评审（0 P0/P1，4 P2）
- `2026-12-05T07:13:00.967Z` create docs/arch-design/review/20261205-workbuddy-acp-adapter-score.md（artifact）：WorkBuddy ACP Adapter 评分 4/5，门禁通过
- `2026-12-05T07:13:02.144Z` create docs/adr/0005-workbuddy-acp-adapter-以-acp-为接入面的协议桥接.md（artifact）：ADR-0005 WorkBuddy ACP 接入决策