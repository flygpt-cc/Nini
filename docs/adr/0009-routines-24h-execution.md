# ADR-0009：Routine —— daemon 自己按 cron 开新会话执行（24H 不间断执行的落点）

- 状态：Accepted
- 日期：2026-12-26
- 关系：规范正文在 [`docs/ROUTINES.md`](../ROUTINES.md)；能力位遵守 §21.8「没有位就不画入口」（见 `docs/API.md`）；审批沿用 `/loop` 的全放行语义
- 范围：`apps/nini-service/nini_service/routines_api.py`（路由 + 存储 + tick 调度）、`apps/nini-service/nini_service/keepawake.py`（休眠断言）、`routes.py` 的 `/api/info` 能力位、`apps/nini-cli/nini_cli/commands/routine_cmd.py`

## 背景

需求是「24H 不间断的 AI 执行」：到点自动跑一件事，不需要人守着。放在 nini 之外只有两条路——
`launchd` / `cron` 外挂脚本去调 `nini run`，或者新起一个常驻 agent 进程。前者要自己管锁、
日志和失效，后者在 nini 已有 `/loop`（同一会话内按节奏重复）的情况下是重复建设。结论是包装进
nini 产品内：daemon 自己就是那个常驻进程。

## 决策

1. **例程是 daemon 里的一行 `{name, schedule, prompt, enabled}`**，`schedule` 是 5 段 cron，
   读**机器本地时钟**（每条例程没有独立时区：一台 daemon 只在一台机器上）。
2. **每次触发开一个新会话**，而不是往旧会话里追加。触发走的路径与 `/loop` 共用：例程存
   `acknowledged`，创建时确认一次（`--yes` / 路由要求 `acknowledged: true`），之后每次触发
   沿用 loop 的全放行策略，不再逐次问审批。
3. **先迁移再调度**：`routines` / `routine_runs` 的建表迁移必须先于 scheduler 启动；错过的槽位
   只补一次（不补跑历史），新例程不回填创建之前的槽位。
4. **目标会话里已有 `running` 的 loop 就跳过**，记一条 `skipped` run，不排队堆叠。
5. **触发记录是通知出口**：`GET /api/routines/{id}/runs` 的 run ledger（每次触发一行，带
   `status` / `error` / `session_id`，每条例程保留最新 200 条）；CLI 的 `nini routine runs --json`
   是脚本侧可读的那一行。`_notify("fired", ...)` 只留钩子，v1 不新造推送通道。
6. **host-only**：`/api/routines/**` 不进 `ROUTE_RULES`，按 §43「没有条目的路径对 guest 是 deny」；
   例程是机器主人花自己 quota 的长期指令，不给 guest 留口子。
7. **能力位如实反映能力**：`/api/info` 的 `capabilities` 出 `routines`（端点存在）与
   `routines.scheduler`（`routines_tick_s > 0` 且 tick loop 真在跑）。tick 关掉时两个端点仍可用，
   但 `routines.scheduler` 缺席，客户端就能说「这条例程不会自己跑」而不是替 daemon 许愿。
8. **CLI 直连路由**：`nini routine ls/add/rm/run/runs/enable/disable` 用同一个 bearer token 打
   `/api/routines`，不等 Python SDK 学会它（同 `nini search` 的做法）。
9. **保活做进 daemon（`SleepGuard`）**：只要有 `enabled` 例程，daemon 就持一个 OS 休眠断言
   （macOS `caffeinate -i -w <pid>`；Linux `systemd-inhibit --what=idle:sleep --mode=block`），
   全部禁用/删除后释放。状态而非调用方计数：`RoutineScheduler` 在启动、每次 tick、`stop()` 里
   `keepawake.sync(enabled)`，路由不需要记得通知。断言是平台子进程（不引第三方依赖、不用 sudo、
   不写电源策略），spawn 失败只记 `WARNING` 不影响 daemon 启动；其余平台 no-op 并打一行 INFO。

## 后果

- 24H 执行的可靠性 = daemon 的可靠性：tick loop 随服务一起起，重启后处于 `paused` 的例程不会被
  偷偷当成「在跑」。
- 机器休眠靠决策 9 的断言顶住：有 `enabled` 例程时不让系统空闲休眠；但**合盖 / 手动睡眠 /
  断电 / 非 macOS-Linux 平台**仍在保证范围外，错过的槽位按决策 3 只补一次。
- 断言的代价是有例程时机器不休眠（耗电）；这正是「只在真有 enabled 例程时才持」的原因。
- 桌面端 / Web / 移动端还没有入口（`docs/CLI.md` 能力矩阵记 `TODO(N24)`）；能力位已经先给出来，
  谁先画入口谁就照 `capabilities.routines` 判断。
