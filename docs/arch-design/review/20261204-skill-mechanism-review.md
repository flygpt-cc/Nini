# Nini Skill 机制架构复核（arch-reviewer）

- 日期：2026-12-04
- 评审对象：`docs/arch-design/architecture/20261204-skill-mechanism.md` + `assets/20261204-skill-mechanism.manifest.json` + `docs/adr/0004-skill-mechanism.md`
- 评审清单：`~/.config/opencode/skills/arch-design/references/layering.md`
- 机器校验：manifest 解析、依赖目标存在、拓扑无环、无向上依赖（证据见文末）
- 评审方式：只读；本轮环境无 subagent，本报告由主控代落盘

---

## 1. 逐项评审结论表

| 检查项 | 结论 | 定位 |
| --- | --- | --- |
| 清单完整 | PASS | manifest 10 模块，project/layers/modules 齐全 |
| 依赖目标存在 | PASS | 0 悬空引用 |
| 无环 | PASS | 拓扑排序 10/10 |
| 依赖方向 | PASS | 0 向上依赖 |
| application→infra | PASS | 0 直接依赖边 |
| 端口闭合 | PASS | `core.ports.skill-source` 由 fs/http 两个 loader 实现 |
| interface 不含业务规则 | PASS | `api.skills`/`api.cli` 只读 registry |
| domain 纯函数 | PASS | contract/policy 无框架依赖 |
| infrastructure 实现上层端口 | PASS | fs/http 均 `implements core.ports.skill-source` |
| 每个关键决策有 ADR | PASS | 渐进披露/来源/权限/引导式/远程/v2 全部入 ADR-0004 |
| 依赖图语义真实 | PASS | interface 只依赖 `app.skill-registry` |
| 命名一致 | PASS | `core.skill.*` / `app.skill-*` / `infra.skill-loader-*` 口径统一 |

---

## 2. 问题清单（按严重度排序）

### P0

无。

### P1

无。

### P2

**P2-1 · `@skill:` 行为升级缺少显式迁移语义标注**

- 定位：设计文档 §4.1/§4.3；`skills.py.expand_skills` 现有实现（急切展开正文）。
- 事实：`@skill:<name>` 从「注入正文」变为「注入引导指令」，语法兼容但运行期拿到的内容不同；任何断言「system append 含正文」的旧测试都会挂，且调用方 `runtime.py` 的 `skill_append` 语义需要同步改。
- 风险：实现期若只改 `expand_skills` 不改迁移说明，会把行为变更误判为「向后兼容」漏掉回归。
- 修法：在迁移节显式列出「语法兼容 / 行为变更」矩阵，并给旧 `expand_skills` 保留一个 `expand_skills_legacy` 别名或版本开关。

**P2-2 · `skill` 工具 schema ≤400 字符未给裁剪后最小示例**

- 定位：设计文档 §4.1。
- 事实：约束给出（`schema ≤400 字符`），但未给出裁剪后最小 schema，实现时容易超限。
- 修法：补最小 schema 示例（如 `{"name":{"type":"string","description":"技能名","required":true}}`），并明确 400 字符口径是否含 JSON 键名。

**P2-3 · 远程 TTL/stale 状态机未闭环**

- 定位：设计文档 §4.4。
- 事实：写「TTL 默认 300s；离线或超时用最近成功缓存，`stale=true`」，但未定义：TTL 过期而网络正常时，先回源还是先给缓存？缓存保留几份、多久淘汰？「超时」与「离线」是否同一条 fallback 分支？
- 修法：补远程 loader 状态机：`fresh → revalidate → stale → hard-fail`，给每跳条件与缓存淘汰策略。

**P2-4 · `implements` 一端口两实现的语义需在机器校验中显式声明合法**

- 定位：`assets/20261204-skill-mechanism.manifest.json`。
- 事实：`core.ports.skill-source` 有两个实现（fs / http）；layering 未禁止一对多，但若实现期校验脚本写成 1:1 会误判。
- 修法：review 证据注明「端口多实现合法」，实现期校验脚本按「端口至少一个实现」而非「恰好一个」。

**P2-5 · 度量口径混用（tokens / bytes / 字符）**

- 定位：设计文档 §2.2/§4.1。
- 事实：索引预算用 tokens（≤300），正文用 bytes（≤4096），工具 schema 用字符（≤400）；三种口径并存但未说明换算边界（`tokens_est_hi` 是否含 markup、4096 bytes 是原文还是 JSON 转义后）。
- 修法：加一节「度量口径」统一说明：tokens 用 `tokens_est_hi`（含 markup）；bytes 用 UTF-8 编码后字节数；字符用 Unicode 码点。

---

## 3. 评审结论

- **结论：通过（pass）**。无 P0、无 P1，5 项 P2 为契约表述完整度与实现期注意点，不改变门禁。
- 机器层（分层合规）全绿：10 模块、0 悬空依赖、无环、0 向上依赖、`app.*→infra.*` 为 0。
- 建议 arch-designer 在进入实现前吸收 P2-1 ~ P2-5。

---

## 4. 机器校验证据

- `python3` 脚本校验 manifest：
  - `modules: 10`
  - `missing_deps: []`
  - `upward_deps: []`
  - `app_to_infra: []`
  - `topo_ok: True`
  - `implements: core.ports.skill-source → [infra.skill-loader-fs, infra.skill-loader-http]`
- 文档章节门禁：`## 1` ~ `## 9` 全部存在。
- 退出码：0（校验脚本）。
