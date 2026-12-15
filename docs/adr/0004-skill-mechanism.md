# ADR-0004：Nini Skill 机制：渐进披露 + 来源分层 + 技能级权限

- 状态：accepted
- 日期：2026-12-04
- 决策者：Nini team

## 背景

Nini 现有 skill 机制只有一条路径：`@skill:<name>` 在请求进入时把整段
`SKILL.md` 正文展开为 turn-scoped system append（≤4096 bytes）。技能一多时：

1. 摘要与正文混在一起，模型上下文要么全量注入（膨胀），要么完全不感知；
2. 来源只有 `NINI_HOME/skills` 与 `~/.config/opencode/skills` 两处；
3. 没有技能级权限（只有全局工具 `auto_allow`）；
4. 扫描/解析/展开耦合在一个模块，难以按层测试与替换。

参照 OpenCode（SKILL.md 契约 + 摘要/正文分离 + 项目/全局/远程加载 +
allow/ask/deny）与 Pi（极简核心 + 扩展注册 + Codemode 包装 MCP），需要确定
Nini 的 skill 机制边界与依赖方向。

## 决策

1. **渐进披露为主路径**：技能摘要（name/description/triggers/source/permission）
   常驻系统上下文且 `≤300 tokens`；正文由新增的 `skill` 工具按需加载，
   单技能 `≤4096 bytes`；索引超限时按**最近使用（LRU）**裁剪到 top-N。
2. **来源分层 + first-wins**：`project > nini > remote`（2026-12-15 T1287 修订：
   移除 opencode 导入源，旧 `~/.config/opencode/skills` 不再扫描，需用户迁移到
   `NINI_HOME/skills` 或项目 `.nini/skills`）；同名冲突取高优先级，不做跨源正文合并。
3. **技能级权限**：frontmatter 支持 `permission: allow|ask|deny`（缺省 `ask`）；
   索引列出始终 allow；`skill` 工具正文加载走 allow/ask/deny；
   `@skill:<name>` 升级为**引导式**——引用时只注入「建议模型调用 `skill`
   工具」的短指令，正文实际加载仍在工具路径完整执行 allow/ask/deny；
   unknown 在引用时 400 `skill_not_found`，deny 在引用时 400 `skill_denied`。
4. **远程 http 来源**：`manifest.json` 清单 + TTL 缓存（默认 300s）+ 离线
   最近缓存兜底；v1 只做 markdown 上下文注入，不执行代码、不引入 QuickJS
   沙箱；远程**签名校验与可选沙箱执行**排入 v2。
5. **MCP/Codemode 是扩展点**：在扩展边界把原始 MCP schema 包成小函数后注册进
   `ToolRegistry`，与 skill 主链正交；本次只留端口位，不实现。
6. **分层模块**：`core.skill.contract` / `core.ports.skill-source` /
   `core.skill.policy`（domain），`app.skill-registry` / `app.skill-tool` /
   `app.tool-executor`（application），`infra.skill-loader-fs` /
   `infra.skill-loader-http`（infrastructure，实现端口），`api.skills` /
   `api.cli`（interface）。完整依赖见 manifest。

## 备选方案

| 方案 | 优点 | 缺点 | 结论 |
| --- | --- | --- | --- |
| A. 保持现状：`@skill:` 急切展开 + 按需扩源 | 改动最小 | 无索引预算、无权限、无渐进披露，上下文随技能数膨胀 | 不采纳 |
| B. 只留 `@skill:`，新增 `skill` 工具但保留整段展开 | 兼容性最好 | 正文重复注入、审批路径双份、上下文仍可能膨胀 | 不采纳 |
| C. 渐进披露 + 引导式 `@skill:` + 技能级权限（本 ADR） | 上下文有界、权限单一执行路径、可扩展 | 需新增模块与迁移 | **采纳** |
| D. 完全 OpenCode 化：引入远程签名、沙箱、子代理内置 | 功能最全 | 超范围、v1 成本高、与 Nini 现有运行时不匹配 | 部分排入 v2 |

## 后果

- 模型上下文有界：技能越多，常驻开销仍是 ≤300 tokens，正文只在需要时进入。
- 权限与现有 `PermissionManager` 打通：ask 复用审批弹窗与 session/turn scope。
- `@skill:` 语义保留但行为升级为引导式：不再整段注入正文，body 加载统一走
  `skill` 工具，权限不绕过。
- 远程技能是新的信任面：v1 无签名/沙箱，安全依赖权限策略与「markdown 不执行」；
  v2 引入签名校验与可选沙箱。
- 向后兼容：`GET /api/skills` 响应结构不破坏，`skills.py` 变薄 re-export，
  老调用方不感知迁移。
- 需新增测试：索引预算与 LRU 裁剪、来源优先级、权限三分支、引导路径、离线缓存兜底。

## 实现映射（T1287，2026-12-15）

| ADR 模块 | 实际落点（`packages/nini-core/nini_core/`） | 状态 |
| --- | --- | --- |
| `core.skill.contract`（Skill/frontmatter/权限解析/索引/正文截断/引导） | `skills.py`（`Skill`、`parse_frontmatter`、`normalize_skill_permission`、`render_skill_index`、`skill_body`、`expand_skills`、`SessionSkillState`） | 已实现 |
| `core.skill.policy`（优先级合并 / allow-ask-deny / LRU 裁剪） | `skills.py`（`load_skills` first-wins、`render_skill_index` LRU、权限三分支在工具层执行） | 已实现 |
| `app.skill-registry`（每会话来源解析 + 索引 + 按需正文 + 刷新） | `runtime.py`（`_session_skill_list`、`_resolve_skills`、`reload_skills`、`refresh_skills`、`_localize_skill`） | 已实现 |
| `app.skill-tool`（`skill` 工具：权限/正文/事件/只读根） | `tools/skill.py`（`SkillTool`、`SKILL_SCHEMA`） | 已实现 |
| `app.tool-executor`（ToolContext 挂载 skill 状态、权限、事件） | `tools/base.py`（`ToolContext.skills/request_skill_permission/publish_event`）、`agent.py` | 已实现 |
| `infra.skill-loader-fs`（project / nini 扫描，无 opencode） | `skills.py`（`scan_dir` / `load_skill` / `load_skills`，`PROJECT_SKILLS_DIR=.nini/skills`） | 已实现 |
| `infra.skill-loader-http`（manifest + TTL + 离线缓存 + permission 字段） | `skill_remote.py`（`HttpSkillSource`、`_to_skills` 带 permission） | 已实现 |
| 渐进披露与引导式 `@skill:` | `skills.py`（`render_skill_index`、`expand_skills`）、`runtime.py`（prompt 引导校验）、`agent.py`（系统提示注入索引、`skill` 工具调用） | 已实现 |
| 事件 `skill.index.loaded` / `skill.body.loaded` / `skill.denied` | `packages/nini-protocol/nini_protocol/models.py` + `schema/*.json`（`export_schema.py` 生成）；`runtime.py` / `tools/skill.py` 发布 | 已实现 |
| `api.skills`（`GET /api/skills` 的 source/permission/stale 与 400 skill_denied 映射） | `apps/nini-service/nini_service/skills_api.py` + `routes.py`（envelope `sources`/`index`/`unavailable_sources`、`/api/info.instructions`/`skills`、`SkillDenied` 400 映射测试） | 已实现（T1288） |
| `api.cli`（TUI `@` 面板对 `project` 来源的排序/展示） | `apps/nini-cli/nini_cli/tui/app.py`（`project > nini > remote` 排序）+ `commands/skill_cmd.py` / `commands/agents_cmd.py` 工程工具链 | 已实现（T1288） |

兼容与迁移：`@skill:` 语法保留但升级为引导式（不再注入正文，正文统一走 `skill` 工具）；
`GET /api/skills` 旧字段保留并新增 `permission`；旧 `~/.config/opencode/skills` 不自动加载，
迁移方式见 `docs/TUI.md` §4.1.5 / `docs/API.md`「Skills API 与技能级权限」。

## 相关

- ADR 0001（architecture）
- W1.7（skill 渐进披露）
- 设计文档：`docs/arch-design/architecture/20261204-skill-mechanism.md`
- 分层模型：`~/.config/opencode/skills/arch-design/references/layering.md`
