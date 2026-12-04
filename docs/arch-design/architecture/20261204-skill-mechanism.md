# Nini Skill 机制架构设计

- 状态：accepted（2026-12-04 主 agent 确认；arch-scorer 4/5；无 P0/P1）
- 日期：2026-12-04
- 上游：OpenCode / Pi skill 机制对比（用户输入）；构建计划 W1.7（skill 渐进披露）
- 分层模型：`~/.config/opencode/skills/arch-design/references/layering.md`（infrastructure 0 < domain 1 < application 2 < interface 3）

---

## 1. 目标与范围

### 1.1 一句话目标

给 Nini 设计一套 **skill 机制运行时**：技能从「发现 → 索引/摘要 → 注册 → 权限判定 → 按需加载 → 注入上下文 → 记账」全链路清晰分层，以 **OpenCode 的 SKILL.md 契约 + 渐进披露为主基线**，把 **Pi 的扩展注册 + Codemode 包装 MCP** 收敛为可选扩展点，二者可打通但打通不是本次主目标。

### 1.2 范围

| 维度 | 范围内 | 范围外（v1） |
| --- | --- | --- |
| Skill 主链 | 发现、索引（≤300 tokens）、注册、权限、按需加载、注入、事件 | 技能内嵌代码执行 |
| 来源 | 项目 / 全局（NINI_HOME）/ 远程 http / opencode import | 远程签名校验、多租户隔离（v2） |
| 权限 | 技能级 allow / ask / deny | 正文内细粒度授权 |
| 加载 | 摘要常驻 + `skill` 工具按需加载正文 | `@skill:` 之外的新入口 |
| MCP/Codemode | 作为扩展点预留，不进核心 | QuickJS 沙箱、MCP schema 包装实现 |
| 子代理/后台 job | 出界（已有 ADR-0020 / 0021） | — |

### 1.3 成功判据

| # | 判据 | 验证方式 |
| --- | --- | --- |
| S1 | 索引常驻且 ≤300 tokens | `render_skill_index` 输出经 `tokens_est_hi` 断言 |
| S2 | 正文按需加载且 ≤4096 bytes | `skill` 工具返回，复用现有截断契约 |
| S3 | allow/ask/deny 生效 | `skill` 工具：allow 直通、ask 走审批、deny 结构化错误 |
| S4 | 来源优先级确定性 | 同名校验 project > nini > remote > opencode，first-wins |
| S5 | 远程离线兜底 | http loader 断网时用最近缓存，registry 带 `stale` 标记 |
| S6 | 向后兼容 | 既有 `@skill:` 展开、`GET /api/skills` 契约与测试不破坏 |

---

## 2. 需求与约束

### 2.1 现状缺口（`packages/nini-core/nini_core/skills.py`）

1. 只有「`@skill:` 展开为 turn-scoped system append」一条路径：正文在请求进入时**一次性**注入，没有「先摘要后按需加载」的渐进披露。
2. 索引没有预算上限，技能一多会直接占满系统上下文；正文只截断 4KB，没有摘要/正文分离。
3. 来源只有 `NINI_HOME/skills` + `~/.config/opencode/skills` 两处，无项目级、无远程 http。
4. 权限只有全局工具级 `auto_allow`，没有技能级 allow/ask/deny。
5. 「扫描 + 解析 + 展开」耦合在一个模块里，无法按层测试与替换。

### 2.2 约束（从参照平台抽取，必须遵守）

- **摘要优先**：模型上下文里常驻的是技能摘要（name/description/triggers），正文只在需要时加载。
- **上下文有界**：索引 ≤300 tokens；单技能正文 ≤4096 bytes；`skill` 工具 schema ≤400 字符。
- **来源分层**：项目 / 全局 / 远程 / import 四级，确定性优先级；远程离线有缓存兜底。
- **权限先行**：正文加载过 allow/ask/deny；索引列出是只读元数据，始终允许。
- **契约兼容**：`@skill:<name>` 语义、`GET /api/skills` 响应结构不破坏。

### 2.3 非功能约束

- **安全**：远程技能是「markdown 上下文注入」，不是代码执行；v1 不引入 QuickJS 沙箱。远程技能获得与本地技能相同的指令可信度，风险由权限策略兜底。
- **可测试性**：来源加载通过端口抽象，policy 是纯函数，registry/tool 可注入 fake loader。
- **向后兼容**：`skills.py` 保留为薄 re-export，老调用方不感知迁移。

---

## 3. 分层模块与依赖

| 模块 | 层 | 职责 | dependsOn | implements |
| --- | --- | --- | --- | --- |
| `core.skill.contract` | domain | `Skill`/`SkillSummary`、frontmatter 解析、索引渲染（≤300）、正文截断（≤4KB） | — | — |
| `core.ports.skill-source` | domain | 技能来源端口：`list` / `read_body` / `source_id` / `stale` | `core.skill.contract` | — |
| `core.skill.policy` | domain | 纯函数：来源优先级合并、allow/ask/deny 判定、索引预算裁剪、远程来源允许列表 | `core.skill.contract` | — |
| `app.skill-registry` | application | 组合多个 source → 去重 → 摘要索引 → 按需正文 → 刷新 | `core.skill.contract` `core.skill.policy` `core.ports.skill-source` | — |
| `app.skill-tool` | application | `skill` 工具：按名加载正文，权限判定，结构化返回 | `core.skill.contract` `core.skill.policy` `app.skill-registry` | — |
| `app.tool-executor` | application | ToolContext 挂载 registry/policy，注册 `skill` 工具 | `app.skill-tool` | — |
| `infra.skill-loader-fs` | infrastructure | 项目 / NINI_HOME / opencode 三处本地 SKILL.md 扫描 | — | `core.ports.skill-source` |
| `infra.skill-loader-http` | infrastructure | 远程 http 目录清单 + TTL 缓存 + 离线 fallback | — | `core.ports.skill-source` |
| `api.skills` | interface | `GET /api/skills`（加 source/permission/stale 字段） | `app.skill-registry` | — |
| `api.cli` | interface | TUI `@` 面板 / `/skills` 消费同一 registry | `app.skill-registry` | — |

依赖方向校验（order 单调不升）：

- domain(1) → domain(1) 合法；application(2) → domain(1)/application(2) 合法；infrastructure(0) 不 `dependsOn` 任何上层，仅 `implements` 端口；interface(3) → application(2) 合法。
- 无环：contract → policy → registry → skill-tool → tool-executor；接口层只读 registry。

---

## 4. 核心决策

### 4.1 渐进披露：索引常驻 + 工具按需（对齐 OpenCode，替换裸 `@skill:` 为主路径）

- **索引**：`render_skill_index(skills)` 输出 `name + description + triggers + source + permission` 的紧凑块，经 `tokens_est_hi` 校验 ≤300 tokens；超限按**最近使用（LRU）**裁剪到 top-N（缺省用注册顺序稳定打底），并加 `[已裁剪]` 说明。trigger 命中只用于触发提示，不参与裁剪排序。
- **正文**：新增 `skill` 工具（`skill(name)` / `skill(name="x", detail=true)` 单参数 schema ≤400 字符），正文按需注入，≤4096 bytes。
- **`@skill:` 升级为引导式**：不再整段急切展开正文，而是注入一条短引导指令（见 4.3），由模型调用 `skill` 工具完成正文加载。

### 4.2 来源四级 + first-wins

优先级：`project`（`<workspace>/.nini/skills/<name>/SKILL.md`，git 可跟踪） > `nini`（`<NINI_HOME>/skills`） > `remote`（http 目录） > `opencode`（`~/.config/opencode/skills`，只读 import）。

同名冲突取高优先级；不做跨源正文合并（确定性、安全、可解释）。`source` 字段透出到索引与 API。

### 4.3 技能级权限 allow/ask/deny

- frontmatter 增加可选 `permission: allow|ask|deny`，缺省 `ask`。
- **索引列出**：只读元数据，始终 allow（不泄露正文）。
- **`skill` 工具正文加载**：allow 直通；ask 走现有 PermissionManager 审批弹窗（复用 session/turn scope）；deny 返回结构化 `ToolResult{ok:false, code:"skill_denied"}`。
- **`@skill:<name>` 引导式**（决定）：引用时只注入一条短引导指令，不注入正文——
  - 未知名称 → 400 `skill_not_found`（请求进入前失败）；
  - 权限 `deny` → 400 `skill_denied`（引用时快速失败，不进入正文）；
  - 权限 `allow`/`ask` → 注入引导指令，如
    `可用技能 <name>：如需加载其正文，请调用 skill(name="<name>")`。
    正文实际加载仍走 `skill` 工具，allow/ask/deny 在工具路径完整生效。
- 该方案消除 v1 的「ask 简化」妥协：引导指令不泄露正文，也不在 turn 开始前绕过审批；`@skill:` 变成「推荐器」，单一执行路径是 `skill` 工具。

### 4.4 远程 http 来源与离线兜底

- 远程目录协议：`GET <base>/manifest.json` 返回 `[{name, description, triggers, permission, path}]`；正文 `GET <base>/<path>`。
- 缓存：`<NINI_HOME>/skills-cache/<source_id>/`，TTL 默认 300s；离线或超时用最近成功缓存，`stale=true`。
- 安全：v1 只允许 http(s)，技能是 markdown；不做代码执行，不引入 QuickJS 沙箱。远程允许列表由 policy 配置。
- **v2 路线**：远程技能**签名校验**（`manifest.json` 附签名，验证来源完整性）与**可选沙箱执行**（引入 QuickJS 或等价沙箱，只对显式声明可执行的技能开放）在 v2 引入；v1 只做 markdown 上下文注入。

### 4.5 Codemode/MCP 是扩展点，不是核心

- 核心只认「技能 = SKILL.md markdown + frontmatter 权限」。
- MCP/Codemode 在扩展边界解决 schema 膨胀：未来 MCP connector 先把原始 MCP schema 包成小 JS/TS 函数（Pi Codemode 思路），再注册进 `ToolRegistry`，与 skill 主链正交。本次只留端口位与约束说明，不实现。

### 4.6 事件与记账

- `skill.index.loaded` / `skill.body.loaded` / `skill.denied` 事件进 JSONL 事件流；`skill.body.loaded` 记录 `source`/`name`/`bytes`/`tokens_est`，供 `turn.finished` 聚合（`skill_tokens`）。

### 4.7 ADR 索引

| ADR | 决策 | 状态 |
| --- | --- | --- |
| ADR-0004 | 渐进披露 + 来源分层 + 技能级权限；`@skill:` 引导式；LRU 裁剪；v2 签名/沙箱 | accepted |

---

## 5. 数据流

### 5.1 索引加载（启动 / reload）

```
runtime.reload_skills()
  → app.skill-registry.list()
      → for source in [fs(project, nini, opencode), http(remote)]:
            source.list()
      → core.skill.policy.merge(sources)   # first-wins
      → core.skill.contract.render_index() # ≤300 tokens
  → agent 系统上下文（常驻）
  → 发布 skill.index.loaded
```

### 5.2 按需正文加载（主路径）

```
模型调用 skill(name="x")
  → app.skill-tool
      → core.skill.policy.decide(permission)   # allow/ask/deny
      → allow: registry.read_body(name)        # fs 或 http+cache
      → contract.skill_body()                  # ≤4096 bytes
      → ToolResult{ok:true, output: body, meta:{source, bytes, tokens_est}}
      → 发布 skill.body.loaded
      → ask: PermissionManager 审批；deny: ToolResult{ok:false, code:"skill_denied"}
```

### 5.3 引导路径（`@skill:name` 引用）

```
用户请求含 @skill:x
  → runtime 调 registry.guide()    # 复用 registry + policy，不读正文
      → unknown → 400 skill_not_found
      → deny    → 400 skill_denied
      → allow/ask → 生成 turn-scoped 引导指令（不注入正文）
  → 模型按指令调用 skill(name="x")
      → 正文加载走 5.2 的 allow/ask/deny 路径
```

---

## 6. 文件落点

| 模块 | 文件 |
| --- | --- |
| `core.skill.contract` | `packages/nini-core/nini_core/skill_contract.py`（新） |
| `core.ports.skill-source` | `packages/nini-core/nini_core/ports/skill_source.py`（新） |
| `core.skill.policy` | `packages/nini-core/nini_core/skill_policy.py`（新） |
| `app.skill-registry` | `packages/nini-core/nini_core/skill_registry.py`（新）；`skills.py` 变薄 re-export |
| `app.skill-tool` | `packages/nini-core/nini_core/tools/skill.py`（新） |
| `app.tool-executor` | `packages/nini-core/nini_core/tools/base.py` + `tools/__init__.py` + `agent.py`（扩展） |
| `infra.skill-loader-fs` | `packages/nini-core/nini_core/skill_loader_fs.py`（新） |
| `infra.skill-loader-http` | `packages/nini-core/nini_core/skill_loader_http.py`（新） |
| `api.skills` | `apps/nini-service/nini_service/skills_api.py`（扩展） |
| `api.cli` | `apps/nini-cli` TUI picker 消费层（扩展） |

---

## 7. 验证与测试

| 判据 | 测试 |
| --- | --- |
| S1 | 单测：`render_skill_index` 输出 `tokens_est_hi ≤ 300`；超限按 LRU 裁剪后仍 ≤300 |
| S2 | 单测 + 集成：`skill` 工具正文 ≤4096 bytes，UTF-8 不劈半 |
| S3 | 集成：allow 直通 / ask 进审批 / deny 结构化错误；`@skill:` 引导指令不注入正文 |
| S4 | 单测：四个 source 同名合并优先级稳定 |
| S5 | 集成：http loader 用本地 stub 断网，返回缓存且 `stale=true` |
| S6 | 既有 `test_skills.py` / `test_skills_api.py` 全绿；`GET /api/skills` 响应向后兼容 |

---

## 8. 评审与评分

### 8.1 自评审（arch-reviewer 流程由主 agent 执行，本轮为主 agent 自检）

- **分层合规**：机器校验通过——无向上依赖、依赖目标存在、无环。
- **端口闭合**：`core.ports.skill-source` 有两个实现（fs / http），无其它端口。
- **向后兼容**：`skills.py` re-export、`GET /api/skills` 只加字段不删字段、`@skill:` 语义保留（从急切展开升级为引导式）。
- **风险与限制**：v1 不引入 QuickJS 沙箱；远程技能无签名校验。二者已明确进 v2，非阻断。
- **支持文件**：需求小结见 `../requirements/20261204-skill-mechanism-requirements.md`；独立复核见 `../review/20261204-skill-mechanism-review.md`（5 项 P2，无 P0/P1）；评分见 `../review/20261204-skill-mechanism-score.md`。

### 8.2 评分报告（arch-scorer，星级轨迹）

| 轮次 | 星级 | 备注 | 门禁 |
| --- | --- | --- | --- |
| R1 | 4 / 5 | 架构清晰、边界合理、可扩展；`@skill:` 引导式已消除 ask 简化妥协，仅剩「远程来源无签名/沙箱（v2 路线）」一处 v1 边界 | ≥3 且无 P0/P1 → 通过 |

- 门禁结论：**通过**（4 ≥ 3，无 P0/P1）。

---

## 9. 风险与未决

### 9.1 风险

| 风险 | 等级 | 缓解 |
| --- | --- | --- |
| 远程技能无签名/沙箱，恶意来源可注入误导指令 | 中 | v1 仅允许白名单 http(s)；v2 签名校验 + 可选沙箱 |
| 引导式 `@skill:` 多一轮工具调用，模型不调用则正文不加载 | 低 | 引导指令明示调用 `skill` 工具；触发命中时也可显式推荐 |
| LRU 冷启动时裁剪排序信号弱 | 低 | 缺省用注册顺序稳定打底，实现时用真实技能集校准 |

### 9.2 未决与升级

- **已决定**：`@skill:` 升级为**引导式**；索引裁剪排序信号定为**最近使用（LRU）**。
- **已排期 v2**：远程技能**签名校验 + 可选沙箱执行**。
- **待实现时校准**：LRU 的容量窗口与「缺省注册顺序打底」的具体权重，需用真实技能集校准。
- 发现「两技能必须写同一文件 / 跨模块改动」不适用（本轮不写实现）；若进入实现，交 `lead` 按 plan.json 拆分。
