---
kind: feature
title: "T824 访客名册与三档策略进库（schema v15）"
date: 2026-12-13
status: pass
e2e: pass
---

# 测试报告：T824 访客名册与三档策略进库（schema v15）

- 类型：功能开发（必须端到端测试）
- 日期：2026-12-13
- 关联检查点：`22f15087`（rebase 到 `main@71dde5a6` 后为 `cb39842f` 等 4 个提交）
- 分支：`feat/t824-guest-tables`（worktree `/Users/jerry/nini-t824`）

## 1. 测试范围

- **需求 / 缺陷**：配对码原来「一张码 = 一个人」（`~/.nini/pairing.json`，一条记录一张码），
  而产品要的是「一个人可以有手机 + 电脑」。T824 把访客变成一等公民：`guest_users`
  （一行一个人，码存在该行 `codes` JSON 里）+ `guest_policy`（`scope/ref/capability/state`），
  策略按 **code 覆盖 > 用户模板 > default** 三档解析；旧的两个 JSON 文件只在启动时迁移一次
  并改名留证。
- **影响模块**：
  - `packages/nini-core/nini_core/store.py`：**迁移 v15**（`SCHEMA_VERSION` 14→15，
    `_DDL_V15`，`_REQUIRED_INDEXES` 增加 `idx_guest_users_name`）
  - `apps/nini-service/nini_service/pairing_store.py`（重写存储层，公开 API 保持）
  - `apps/nini-service/nini_service/guest_policy.py`（三档解析、角色、`is_super_admin`）
  - `apps/nini-service/nini_service/guest_db.py`（**新增**：连接/WAL/事务/迁移改名）
  - `apps/nini-service/nini_service/guest_api.py`（**新增**：host-only 名册 API）
  - `apps/nini-service/nini_service/{app,relay,rpc,ws,routes}.py`（接线、角色解析、`actor_info`）
  - `docs/protocol/contract-v1.md` §43.2 / §43.9 / §44.2，`docs/ARCHITECTURE.md`、`docs/FAQ.md`
- **启动方式**：
  `NINI_E2E=required NINI_RELAY_ENABLED=0 .venv/bin/python -m nini_service --home <tmp> --workspace <tmp> --port 45931 --no-watch`
  （token 在 `<home>/token`；种子数据＝一份含 2 条码的 `pairing.json` + 一份 `guest-policy.json`）
- **环境**：macOS（darwin 24.x，arm64）、CPython 3.12.16、Node v26.13.0（仅用于报告 harness）、
  SQLite（Python 内置 `sqlite3`，WAL）。依赖：`uv sync` 安装的 `.venv`（**不是**主 checkout 的软链）。

## 2. 用例与结果

单元 / 集成用例（`apps/nini-service/tests/test_guest_users.py` 新增 43 条 +
`packages/nini-core/tests/test_guest_tables_v15.py` 新增 5 条），对应派发卡 14 条要求：

| # | 场景 | 步骤 | 预期 | 结果 | 证据 |
| --- | --- | --- | --- | --- | --- |
| 1 | 两张码并入同一用户 | `create_user` → `add_code`×2 → `GET /api/guest/users` | 名册 1 行、`codes` 长度 2、`user_for_code` 指向同一 id | 通过 | `test_two_codes_can_belong_to_one_person` |
| 2 | **并发加码不丢** | 2 个 `PairingStore`（两条 sqlite 连接）× 6 线程 barrier 对齐同时 `add_code` | 6 张码全在（红证：去掉事务只剩 1 条） | 通过 | 截图 02 下半 + `test_two_concurrent_writers_never_lose_a_code` |
| 3 | `PATCH name` 重复 | 两人分别改名 `甲` | 409 `name_taken` | 通过 | 截图 01「duplicate」段 |
| 4 | 解析三档 | 默认 deny → 用户模板 allow → 该码覆盖 deny | 依次 code > user > default；未知码只吃 default | 通过 | `test_resolution_is_code_then_user_then_default` |
| 5 | 改模板对已连接的另一码立即生效 | 真 §17 密封通道握手两张码 → 改用户模板 deny/allow | 不重连：两张已开通道的下一次请求分别 403 / 201 | 通过 | `test_a_template_change_reaches_an_already_connected_code` |
| 6 | `enabled=0` | 关掉用户 → `digests()` | 两张码的 digest 全部消失（握手拒绝），行与 `entry_for` 保留 | 通过 | `test_disabling_a_user_removes_every_digest_and_keeps_the_rows` |
| 7 | 撤销码 | `DELETE .../codes/{code_id}` | `revoked_at` 有值、条目保留、幂等、不再进 `digests()` | 通过 | 截图 01「revoke」段 |
| 8 | 删用户 | 有有效码 → 撤销后 | 先 409 `codes_active`，撤销后 200 | 通过 | 截图 01「DELETE users/u1」两段 |
| 9 | 迁移（码） | 2 条码的 `pairing.json` 启动 | 2 个 `未命名` 用户、文件改名 `*.migrated.<ts>`、**字节不变** | 通过 | 截图 01「files + rows」段（sha 前后一致） |
| 10 | 损坏文件 | `{not json` / `[1,2,3]` 启动 | 不崩、原文件保留、按空/内置默认继续 | 通过 | `test_a_damaged_pairing_file_...` / `test_a_damaged_policy_file_...` |
| 11 | `persist=False`（`NINI_E2E=off`） | 带旧文件启动 | 库里 0 行、不迁移、文件不动、不建库 | 通过 | `test_persist_off_writes_no_rows_and_migrates_nothing` |
| 12 | 访客调新端点 | 11 个 `/api/guest/**` 路由 × guest actor | 全部 403 `guest_forbidden` + `reason=host_only` | 通过 | `test_a_guest_is_refused_on_every_roster_endpoint` |
| 13 | `is_super_admin` / 最后一个 admin | member/admin/host/未解析；降级唯一 admin；停用/撤销后掉 admin | 假/真/恒真/默认 member；409 `last_admin`；停用或撤销 → member | 通过 | `test_is_super_admin_is_the_single_role_check` 等 4 条 |
| 14 | T816 `as_json()` 形状不回归 | 取一张码的公开投影 | 仍为 `{id,label,expires_at}`，无 digest/machine_id | 通过 | `test_the_t816_public_projection_is_unchanged` |

端到端（真 daemon，真 HTTP，截图 01）：

| # | 场景 | 步骤 | 预期 | 结果 | 证据 |
| --- | --- | --- | --- | --- | --- |
| E1 | 启动即迁移 | 种入 2 条码的 `pairing.json` + `guest-policy.json` → 起服务 | `/api/guest/users` 返回 2 个 `未命名`，策略 default 为迁移后的 allow，`user_version=15`，两个文件改名为 `*.migrated.*` | 通过 | 截图 01 |
| E2 | 主流程 | 改名 → 给同一人加第 2 张码 → 撤销 → 删人 | 200 / 200 / `revoked_at` 有值 / 200；`/api/relay/pairings` 撤销后 0 条 | 通过 | 截图 01 |
| E3 | 关键异常 | 撞名、带活码删人 | 409 `name_taken` / 409 `codes_active` | 通过 | 截图 01 |
| E4 | 重启 | 同一 home 再起一个 daemon | 不再迁移（无旧文件），名册原样 | 通过 | 截图 01 末段 |

## 3. 回归清单

- [x] 受影响范围测试：`apps/nini-service` **1112 passed**（基线 1062；rebase 后的 main 自身已增加 6 条），
      `packages/nini-core` **967 passed**（基线 962），`packages/nini-protocol` **190 passed**（不变）
- [x] 构建 / 类型检查 / lint：`ruff check apps packages` 全绿、`ruff format --check` 632 files 已格式化、
      `export_schema.py --check` **71 files up to date**（未新增协议模型，生成文件无需改动）
- [x] 冒烟（服务可启动、关键接口可访问）：真 daemon 起在 45931，`/health` 200、`/api/info` 带
      `actor_role=host`、`/api/guest/users`、`/api/policy/guest` 均正常（截图 01）
- [x] 相邻功能回归：
  - 访客策略闸门 / 作用域：`test_guest_policy.py`（135）、`test_guest_scope.py`
  - relay §17 握手与重连：`test_e2e.py`（18）、`test_relay.py`
  - 消息作者（T816）：`test_message_authors_*`、`test_pairing_identity.py`（7）
  - 会话/信息接口：`test_sessions*`、`test_echo_area.py`（T828/T849 的共享访客区）

## 4. 截图

本卡是纯后端改动（不改 web / mobile / cli），没有 UI 面可截；按报告规范「终端 / 接口类功能可截取
命令与响应」，两张证据图都是**真实命令输出**的渲染（`cupsfilter` 文本→PDF→PNG，非手绘）：

![真 daemon 的迁移 + 名册 API 全流程](assets/20261213-1234-t824-guest-roster-and-three-tier-policy-in-the-daemon-db/01-live-daemon-roster-api.png)

*截图 01：`/tmp/t824_smoke.sh` 的完整输出——迁移 2 条码、改名、409 撞名、给同一人加第二张码、
带活码删人 409、撤销（`revoked_at`）、删人 200、`pairing.json` sha 前后一致、`user_version=15`、重启后名册仍在。*

![三套测试与 lint 门禁，以及并发丢码的红→绿](assets/20261213-1234-t824-guest-roster-and-three-tier-policy-in-the-daemon-db/02-gates-and-concurrency-red-green.png)

*截图 02：上半是三套测试 + `export_schema --check` + ruff 的真实退出码；下半是并发红证（把
`BEGIN IMMEDIATE` 换成 no-op 事务 → 6 条只剩 1 条「LOST」）与同一用例在真实实现下通过。*

## 5. 异常与边界场景（工程评测数据）

| 评测 ID | 场景 | 类型 | 严重度 | 处理 |
| --- | --- | --- | --- | --- |
| EVAL-20261213-001 | 并发给同一用户加码时 `codes` 整列读改写丢码 | data | P0 | resolved：全部读改写走 `BEGIN IMMEDIATE` + WAL + `busy_timeout=5000`，红→绿用例固定 |
| EVAL-20261213-002 | `nini.db` 路径被非 sqlite 文件占用时启动崩溃 | exception | P2 | resolved：读文件头，不匹配则回落内存 + warning，不覆盖用户文件 |
| EVAL-20261213-003 | 改名撞上已有真实姓名没有任何拦截 | boundary | P2 | ruled：部分唯一索引（`name <> '未命名'`）+ 409 `name_taken` |
| EVAL-20261213-004 | 降级最后一个超级管理员后无人可管理访客 | boundary | P1 | resolved：`LastAdmin` → 409 `last_admin` |
| EVAL-20261213-005 | 旧 `pairing.json` / `guest-policy.json` 损坏或半迁移 | data | P1 | resolved：单事务导入，成功后才 rename；解析失败只 warning、文件不动 |
| EVAL-20261213-006 | 报告 harness 在符号链接路径下静默不执行 | environment | P2 | accepted：本卡用 `realpath` 调用取真实结果；修 harness 不在本模块范围 |

## 6. 结论

- 总体：**通过**（三套测试 + lint + schema + 真 daemon E2E 全绿；派发卡 14 条要求逐条有对应用例）
- 本次引入的问题：无（EVAL-20261213-001 是本次要防的核心风险，实现与用例同时落地）
- 既有问题（不扩大范围）：
  - `packages/nini-core` 在一次连跑里出现过 **1 条**瞬时失败（`1 failed, 966 passed`，未捕获到用例名），
    随后同一命令**连续 7 次全绿**（967 passed），无法复现；本次只新增 5 条表结构断言，未改该套件的
    其余用例，判为环境瞬时抖动而非本次引入。如实记录，不勾选为「已验证通过」以外的结论。
  - `pr.sh open` 的 `tr[@]` 在空数组 + `set -u` 下报 unbound（EVAL-20261213-006 同族，脚本侧问题，未改）
  - 本机 `~/.nini` 下没有任何 `pairing.json`／`guest-policy.json`（早前未配对），因此**真实数据迁移
    量为 0 条码 / 0 行策略**；迁移正确性由 2 条码 + 1 个 default 覆盖的标本验证（截图 01）
- 是否允许 checkpoint：是
- 关联检查点：`22f15087`（rebase 前）/ `cb39842f`（rebase 到 `main@71dde5a6` 后）
