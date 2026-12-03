# N73 模型引用归一 + 409 语义 — 证据

任务 `task-nini-n73-409-469026`：桌面端向导入会话 `oc_ses_fixture0000000000000000005` 发消息报
`HTTP 409`。两层原因：

1. 会话 `model = deepseek-oversea/deepseek-flash`，当前默认 provider 是 `deepseek-mainland`；
   `agent._run` 只剥「与当前 provider_id 相同」的前缀，整串发到网关 → `503 model_not_found`；
2. 失败回合的收尾不完整（状态 `error`、审批行残留），随后发送会得到 `409 session_busy`，
   而客户端把 body 里的 session id 原样显示成「发送失败：<session>（HTTP 409）」。

## 1. 归一规则（`nini_core.providers.normalize_model_ref`）

| 会话 `model` | 当前 provider | `providers.json` | 实际发给网关 |
| --- | --- | --- | --- |
| `deepseek-mainland/deepseek-flash` | `deepseek-mainland` | 有 | `deepseek-flash` |
| `deepseek-oversea/deepseek-flash` | `deepseek-mainland` | 有 `deepseek-oversea` | `deepseek-flash` |
| `anthropic/claude-sonnet-4` | `deepseek-mainland` | 无 `anthropic` | 原样（模型 id，不是 provider 引用） |
| `deepseek/deepseek-chat:free` | `openrouter` | openrouter 的 `models` 含该条 | 原样（聚合商命名空间） |
| `openrouter/openai/gpt-5` | `openrouter` | 有 | `openai/gpt-5`（自己的前缀只剥一层） |
| `deepseek-flash` / `None` / `/x` / `p/` | 任意 | 任意 | 原样（不丢字符） |

`known_provider_ids` 来自 `providers.load()`，读不出来时为空集（退化成「只剥当前 provider
前缀」）；`own_models` 是当前 provider 在目录里的模型列表，用来保住 OpenRouter 这类
`deepseek/deepseek-chat:free`（即使目录里另有同名的 `deepseek` provider）。

真实请求证据（stub 网关记录 HTTP body，`model` 字段）：

```
[1] session.model           = deepseek-oversea/deepseek-flash
[1] gateway received model  = deepseek-flash
[1] openrouter received model = deepseek/deepseek-chat:free
```

## 2. 失败不残留 + 409 语义

### core（`agent.py` / `runtime.py`）

* `_finish_failed`：assistant 消息收尾为 `message.completed{error, provider_id, model}`（不再
  伪装成 `aborted:true`）、清 `idle`、把仍在等待的审批结清为 `deny/by=system`；
  `finally` 里再兜一层 `_set_status(idle)`，收尾本身失败也不会留下「跑着的回合」。
* `_finish_aborted` 同样结清 pending 审批（此前只是 future 没了，DB 行仍 `pending`）。
* `Agent.running_info()` 给出 `running_ms`；`SessionBusy` 带 `session` + `running_ms`。
* `RuntimeBase.force_idle()` / `Agent.force_idle()`：没有活任务 → 清 task/scope/state、
  结清审批、状态复位 `idle`；**有活任务 → `SessionBusy`（409）**。

### service

* 引擎错误映射：`409 {"code":"session_busy","message":"a turn is still running for this
  session (12.4s)","running_ms":12400}`（不再把 session id 当 message）。
* 新路由 `POST /api/sessions/{id}/force-idle`（走 `/api` 的 token 中间件）：
  有活任务 409、`reset` 后用假任务/残留行两种分支都有测试。
* 服务内 `runtime_stub` 同步实现 `force_idle` / `running_info`（服务单测用）。

实测（真实 uvicorn + 真实 core runtime + 慢 stream）：

```
[2] second prompt (busy)    = 409 {"code": "session_busy", "message": "a turn is still running for this session (0.4s)", "running_ms": 408}
[2] force-idle while live   = 409 {"code": "session_busy", "message": "a turn is still running for this session (0.4s)", "running_ms": 412}
[2] prompt after abort      = 200
[3] session.status          = running
[3] force-idle (stale row)  = 200 {"ok": true, "status": "idle", "previous_status": "running", "reset": true, "running": false}
[3] prompt after reset      = 200
```

## 3. 客户端可读（web + mobile）

* web：`promptBusyCopy(body)` 把 409 分类成 copy；`sendPrompt` 遇 `running_ms>0` 显示
  `.busy-turn` 提示条「上一回合仍在运行 / 已运行 12 秒，可等待或中止」+「中止」「关闭」，
  不再出现裸 `HTTP 409` 或 session id；`running_ms<=0`（stale）先 `force-idle` 再**只重试一次**。
  「中止」= `abort` → 重发原草稿（气泡里保留被拒的文字）。
* mobile：`src/api/session-busy.ts`（`sessionBusyFrom` + `promptWithRecovery`），
  `ErrorBanner` 新增可选 action（「中止」= abort → 重发）。
* 失败回合错误信息带 provider/model：`error` 事件现在发 `provider_id`/`model`，web 的 toast
  显示为 `http_503（deepseek-mainland · deepseek-flash）: …`。
* i18n：web/mobile 各加 `error.sessionBusy.title|body|message`、`action.abortTurn`、
  `error.providerModel`（中英双语）。

## 4. 测试与截图

| 命令 | 结果 |
| --- | --- |
| `uv run pytest packages/nini-core apps/nini-service -q` | **488 passed**（基线 470 + 新增 18） |
| `pnpm -C apps/web build` | exit 0（`tsc --noEmit` + vite build） |
| `pnpm -C apps/mobile typecheck` | exit 0 |
| `pnpm -C apps/web test` | 10 个 node 套件全绿（新增 4 条 409 copy + 2 条 error 事件带 provider/model 用例） |
| `pnpm -C apps/mobile test` | 11 个 node 套件全绿（含新增 `session-busy.test.mjs` 6 条） |
| `node apps/web/scripts/e2e-session-busy.mjs` | **19 passed / 0 failed** |
| `node apps/web/scripts/e2e-real-service.mjs` | **54 passed / 0 failed**（direct + relay，真实 service/relay/PTY） |
| `node apps/web/scripts/e2e-direct-web.mjs` | 39 passed / 0 failed |
| `node apps/web/scripts/e2e-relay-web.mjs` | 43 passed / 0 failed |
| `uv run python scripts/e2e_three_ends.py` | 8/8 steps passed |

新增单测：

* `packages/nini-core/tests/test_model_ref.py`（12 条）：5 条纯规则 + 3 条真实 HTTP body
  断言（含 stub 网关）+ 失败回合可立即再发 + abort 结清审批 + force-idle 两分支。
* `apps/nini-service/tests/test_session_busy.py`（6 条）：409 body/`running_ms`、force-idle
  live→409 / stale→200 / 未知会话 404 / 无 token 401 / `error|running` 两种残留状态复位。

截图 `docs/evidence/n73/session-busy-409.png`（web，1360×900，`?lang=zh`）：

* 提示条：「上一回合仍在运行　已运行 12 秒，可等待或中止。」+「中止」「关闭」；
* 同一次 e2e 断言页面里**没有** `HTTP 409`、没有 session id、没有「发送失败」toast。

E2E 注意：本机 swap 占用高于 harness 阈值，Chrome 启动被守护拦下，运行时显式给了
`NINI_E2E_ALLOW_HIGH_SWAP=1`（当时系统空闲内存 75%，仅影响是否放行 headless Chrome）。

## 5. 残留风险

* **聚合商命名空间与 provider 同名**：若用户既有 provider `deepseek` 又用 OpenRouter 发
  `deepseek/deepseek-chat:free`，而 openrouter 的 `models` 里**没有**登记该条，前缀会被当成
  provider 引用剥掉。登记了该模型（正常通过 /models 探测或导入）就保得住。
* **老 service**：新客户端对 `code` 不是 `session_busy` 的 409 仍走通用错误路径（可读性差，
  但不会误触发 force-idle）。
* **force-idle 的判定依据是进程内 task**：两个 daemon 共享同一 DB 时，另一个进程的回合看不到，
  会把状态复位成 idle。单 daemon 是产品的既定形态（`docs/ARCHITECTURE.md`），未新增跨进程锁。
* 手机端只有 `tsc` + node 单测，没有新的模拟器截图（本轮没有起 iOS simulator）；文案与 web
  同一套 i18n，交互由 `session-busy.test.mjs` 的 fake client 覆盖。
