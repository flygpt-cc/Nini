# 阶段 0 · 需求澄清：Nini Skill 机制

> 输入来源：用户给出的 OpenCode / Pi 对比研究；仓库现状 `packages/nini-core/nini_core/skills.py`、
> `apps/nini-service/nini_service/skills_api.py`、`packages/nini-core/nini_core/agent.py`、`permission.py`；构建计划 W1.7。
> 目标：不是复刻 OpenCode 的目录结构，而是把「发现 → 索引/摘要 → 注册 → 权限判定 → 按需加载 → 执行 → 记账」建模成一套 Nini 原义架构。

## 1. 一句话目标

设计一套 **「渐进披露、来源分层、权限先行」的 skill 机制运行时**：技能摘要常驻系统上下文（≤300 tokens），
正文由 `skill` 工具按需加载（≤4096 bytes），来源四级确定性合并，技能级 allow/ask/deny 与现有权限体系打通；
OpenCode 的 SKILL.md 契约为主基线，Pi 的扩展注册 + Codemode 收敛为可选扩展点。

## 2. 边界

| 维度 | 范围内 | 范围外（v1） |
| --- | --- | --- |
| Skill 主链 | 发现、索引、注册、权限、按需加载、注入、事件 | 技能内嵌代码执行 |
| 来源 | project / nini / remote http / opencode import | 远程签名校验、多租户隔离（v2） |
| 权限 | 技能级 allow / ask / deny | 正文内细粒度授权 |
| 加载 | 摘要常驻 + `skill` 工具按需加载 | `@skill:` 之外的新入口 |
| MCP/Codemode | 扩展点预留，不进核心 | QuickJS 沙箱、MCP schema 包装实现 |
| 子代理/后台 job | 出界（已有 ADR-0020/0021） | — |

## 3. 功能需求

1. **发现**：四来源扫描（项目 `.nini/skills/<name>/SKILL.md`、`<NINI_HOME>/skills`、远程 http 目录、`~/.config/opencode/skills` import），惰性触发——不含 `@skill:` 或技能工具调用的请求不读技能目录。
2. **索引/摘要**：`name + description + triggers + source + permission` 常驻，`tokens_est_hi ≤ 300`；超限按最近使用（LRU）裁剪到 top-N，缺省注册顺序稳定打底。
3. **按需加载**：`skill` 工具按名加载正文，单技能 `≤4096 bytes`，UTF-8 不劈半，截断注明原始尺寸。
4. **权限**：frontmatter `permission: allow|ask|deny`（缺省 ask）；索引列出始终 allow；正文加载走完整三分支。
5. **来源优先级**：`project > nini > remote > opencode`，同名 first-wins，不做跨源正文合并；`source` 字段透出。
6. **引导式 `@skill:`**：引用时只注入短引导指令（建议模型调用 `skill` 工具），正文加载统一走工具路径；unknown 引用时 400 `skill_not_found`，deny 引用时 400 `skill_denied`。
7. **远程兜底**：`manifest.json` 清单 + TTL 缓存（默认 300s）+ 离线最近缓存；断网/超时返回 `stale=true`。
8. **事件与记账**：`skill.index.loaded` / `skill.body.loaded` / `skill.denied` 进事件流；`skill.body.loaded` 记 `source/name/bytes/tokens_est`，供 `turn.finished` 聚合 `skill_tokens`。

## 4. 非功能需求

| 属性 | 要求 |
| --- | --- |
| 上下文有界 | 索引 ≤300 tokens；正文 ≤4096 bytes；工具 schema ≤400 字符 |
| 安全 | v1 只做 markdown 上下文注入，不执行代码；远程白名单；v2 签名 + 可选沙箱 |
| 可测试 | 来源走端口抽象，policy 纯函数，registry/tool 可注入 fake loader |
| 可观测 | 加载/拒绝事件 + `turn.finished` 聚合 + `GET /api/skills` 只读视图 |
| 向后兼容 | `@skill:` 语法、`GET /api/skills` 响应结构、`skills.py` re-export 不破坏 |

## 5. 硬约束（从参照平台与现状提炼，不可协商）

1. 技能是 markdown 上下文，不是代码执行；执行能力（Pi Codemode）只作扩展点，不进核心。
2. 索引列出是只读元数据，始终允许；正文加载必须先过 allow/ask/deny。
3. 同名来源合并确定性：first-wins 按固定优先级，不因扫描顺序漂移。
4. 单一正文加载路径是 `skill` 工具；`@skill:` 只引导，不绕过权限。
5. 远程离线不得硬失败：有最近成功缓存则返回并标记 stale。
6. 不破坏既有 `@skill:` 与 `GET /api/skills` 契约。

## 6. 关键假设（已由用户确认）

| # | 假设 | 状态 |
| --- | --- | --- |
| A1 | 目标是 Nini 的 skill 机制架构 | 确认 |
| A2 | OpenCode SKILL.md 契约为主基线，Pi 为补充参照 | 确认 |
| A3 | 产出标准 arch-design 产物，不写业务实现 | 确认 |
| A4 | 沿用 layering 四层（infra 0 < domain 1 < application 2 < interface 3） | 确认 |
| A5 | 「打通」是约束项，不是本次主目标 | 确认 |
| D1 | `@skill:` 升级为引导式（用户后续指定） | 确认 |
| D2 | 索引裁剪信号为最近使用 LRU（用户后续指定） | 确认 |
| D3 | 远程签名/沙箱排入 v2（用户后续指定） | 确认 |

## 7. 成功判据

- 索引常驻且 `tokens_est_hi ≤ 300`；超限 LRU 裁剪后仍 ≤300。
- `skill` 工具正文 ≤4096 bytes，UTF-8 不劈半。
- allow 直通 / ask 进审批 / deny 结构化错误；`@skill:` 引导指令不注入正文。
- 四个 source 同名合并优先级稳定；http loader 断网返回缓存且 `stale=true`。
- 既有 `test_skills.py` / `test_skills_api.py` 全绿；`GET /api/skills` 响应向后兼容。
