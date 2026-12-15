# WALLCLOCK.md — 墙钟判据登记清单

> **用法（唯一要求）：新增一条带 `sleep` / 时间比的断言前，先看这份清单，说明为什么这一条不会被负载影响。**

一句话：**没有任何一条断言可以"因为机器慢"而变红或变绿**。要么断言的是结构（顺序、所有权、事件序列、
计数），要么断言的时间项必须有 `≥ 5×` 的真实余量、并且在慢机器上只会**变绿**不会变红。

本清单由 T1173 全树扫描产出，登记而不是审判：多数条目是**合理**的，写在这里是为了下一轮不要再把同一份清单
当成罪证重扫一遍。

---

## 1. 这份清单为什么存在（本轮实测）

同一个病、四个文件、四次红：

| 出处 | 墙钟判据 | 后果 |
| --- | --- | --- |
| `packages/nini-core/tests/test_bus.py` | `publish_ms < replay_ms / 2` | CI 0.83 → 红；本机 ratio 0.2–2.4%（T1165，已改按锁持有者采样） |
| `apps/nini-service/tests/test_media_api.py:517` | `time.sleep(0.1)` 后数 `running == 2` | T1140 冷跑唯一失败（T1161） |
| `apps/nini-cli/tests/test_tui_keymap.py:502` | `leader_timeout_ms = 120` + `_wait_until` 墙钟上限 | 全量跑偶发红（T1130） |
| `apps/web/scripts/e2e-drawer.mjs` | Linux `hover:none` → 5 条断言 **0 执行** | CI 绿但没测（T1118/T1150） |

四次红都是"判据不成立"，不是"产品坏了"。而此前没有人扫过全树 —— 这份清单就是那次扫描。

## 2. 口径

- **范围**：`packages/*/tests/`、`apps/*/tests/`、`apps/web/scripts/**`、`scripts/*.py`（含 `e2e_*.py`）。
- **排除**：`node_modules`、`.venv`、`dist`、`__pycache__`。
- **判定方向**（本清单的分类轴，比"哪一类"更重要）：
  - **会假绿**（最危险）：产品行为被改坏，断言**仍然通过**。
  - **会假红**（噪音）：负载下可能误报，产品没问题。
  - **合理**：判据本身就是"慢"或"等"，或者时间余量 ≥ 5×，慢机器只往安全方向偏。
- 复现命令写在各节开头；手工排除的理由写在表格的「处置 / 理由」列。

## 3. 统计

| 类别 | 处数 | 其中会假绿 | 说明 |
| --- | --- | --- | --- |
| **A 类** 墙钟阈值断言 | **35** | **0** | 会假红 **25** 处（其中 **8** 处贴线：`test_prompt_timeout.py:142`、`test_acp_auth.py:141`、`test_migrate.py:354`、`test_console_log_ttft.py:103/193`、`test_write_budget_by_path.py:231`、`test_lazy_startup.py:267`、`test_tui_sessions.py:351`；另 17 处余量 >5×）、合理 **5** 处、性能门 **5** 处 |
| **B 类** `sleep` 后立刻断言 | **161** 对（直接 `sleep`）+ **342** 处 `settle()` | **5**（`test_watch_burst.py:233` 已修；`test_adapter_approval_author.py:385`、`test_workspaces_api.py:363`、`test_prompt_queue.py:206`、`test_lazy_startup.py:330` 未修） | `settle()` 是 6 个 TUI 文件里 `asyncio.sleep(delay) + pilot.pause()` 的包装 |
| **C 类** 轮询上限是墙钟 | **11** 个 `wait` helper / **262** 个调用点（另加 `wait_for_event` 与若干内联 deadline 循环） | **0** | 超时抛 `AssertionError`，方向安全；只有 2.0s 这类偏紧上限有假红风险 |
| **D 类** 依赖平台模态 / 字体 / DPI | **8** | **2**（`e2e-touch-targets.mjs` 的 `hoverNone` 从不断言；`session-actions.test.mjs:192` 只匹配块头） | 见 §7 |
| **合计** | **35 + 161 + 262 + 8 = 466 处判据**（不含 342 个 `settle()` 调用） | **7 处会假绿（其中 1 处已由本卡修复）** | |

**一条结论：全树还有 466 处墙钟判据，其中 7 处会假绿 —— 1 处已由本卡改掉，6 处未修（2 处 P1、1 处 P2、3 处 P3）。**

## 4. A 类：墙钟阈值断言（35 处，0 处会假绿）

> 表末另附 **1 行非阈值对照**（`test_console_log_v10.py:237`，只比大小关系），不计入 35。
>
> 四条正则的实际命中面（供复核）：`_ms < …_ms` 只匹配到 `test_bus.py` 的两行**注释**（判据已在 T1165 删除），
> `duration <` 与 `ratio <` **零命中**；真正的时间判据分布是 `elapsed <` 25 行（23 py + 2 web）、
> `assert … < …_ms` 5 行、`p95 <` 4 行（1 py + 3 web）、`Date.now() - started < N` 1 行 —— 合计 35。
> 这正是"已经修了一处、但同类根因还散在别处"的典型形状：**单看某一类正则会漏掉 34 处**。

复现：

```bash
cd /Users/jerry/nini-t1173
grep -rnE 'elapsed\s*(<|<=)' --include='*.py' packages/*/tests apps/*/tests scripts | grep -v .venv
grep -rnE 'assert\b.*(<|<=).*_ms\b' --include='*.py' packages/*/tests apps/*/tests scripts | grep -v .venv
grep -rnE '\b[a-z_]*_ms\s*(<|<=)\s*[a-z_]*\s*_ms\b' --include='*.py' packages/*/tests apps/*/tests scripts | grep -v .venv
grep -rnE 'assert\.(ok|strictEqual)\([^)]*\b(elapsed|ms|took|duration|latency|p95|p99)\w*\s*<' --include='*.mjs' apps/web/scripts | grep -v node_modules
```

| 文件:行 | 判据原文 | 风险 | 处置 / 理由 |
| --- | --- | --- | --- |
| `packages/nini-acp-bridge/tests/test_prompt_timeout.py:142` | `assert elapsed < 2.0  # flat budget (0.3s)` | 会假红 | **冗余**：下一行已断言 `session/new did not answer within 0.3s` 文案，墙钟可删 |
| `packages/nini-acp-bridge/tests/test_acp_auth.py:141` | `assert elapsed < 2.0` | 会假红 | 上限 = 期望的 6.7×，贴线；建议改断言 `auth_timeout` 值 |
| `packages/nini-acp-bridge/tests/test_acp_auth.py:315` | `assert elapsed < 2.0` | 会假红(低) | 余量 > 5×，可留 |
| `packages/nini-acp-bridge/tests/test_acp_auth.py:416` | `assert elapsed < 5.0  # auth_retry_wait` | 会假红(低) | 余量充足 |
| `packages/nini-acp-bridge/tests/test_acp_auth.py:469` | `assert elapsed < 2.0` | 会假红(低) | 同上 |
| `packages/nini-acp-bridge/tests/test_acp_auth.py:502` | `assert elapsed < 5.0` | 会假红(低) | 同上 |
| `packages/nini-acp-bridge/tests/test_auth_quiet.py:247` | `assert elapsed >= 0.3` / `assert elapsed < 3.0` | 下界合理 / 上界会假红(低) | 10× 余量 |
| `packages/nini-core/tests/test_agent.py:544` | `assert elapsed < 1.0  # no human, no 120s stall` | **合理** | 期望 120s 的路径上限 1s = 120× 余量，只抓量级回归 |
| `packages/nini-core/tests/test_agent.py:711` | `assert elapsed < 5.0` | 会假红(低) | 余量充足 |
| `packages/nini-core/tests/test_migrate.py:354` | `assert elapsed_ms < 250` (5k parts) | **会假红** | 纯 CPU，2 核 CI 上 5k 行极易超 250ms；建议改结构性计数 |
| `packages/nini-core/tests/test_migrate.py:837` | `assert elapsed < 5.0` (1000 sessions) | 会假红(低) | 余量充足 |
| `packages/nini-core/tests/test_autocompact.py:239` | `assert elapsed < 1.0` | 会假红(低) | 判据本身是"不等待"，1s 宽松 |
| `packages/nini-core/tests/test_console_log_ttft.py:103` | `assert 80 <= first_token_ms <= 200` | **会假红** | 双向区间，最脆；假 provider 的延迟是真实 sleep |
| `packages/nini-core/tests/test_console_log_ttft.py:193` | `assert 80 <= first_token_ms <= 200` | **会假红** | 同上 |
| `packages/nini-core/tests/test_write_budget_by_path.py:231` | `assert refused_ms * 2 < released_after_ms` | **会假红** | **与 T1165 同病**：两个实测时长做比值；docstring 声称"慢机器不影响"，T1165 已证明该假设不成立 |
| `packages/nini-core/tests/test_console_log_v10.py:237` | `assert duration_ms is not None and duration_ms >= first_token_ms` | **合理** | 只比大小关系，不是阈值 |
| `apps/nini-cli/tests/test_tui_markdown.py:346` | `assert elapsed < 2.0` (startup) | 会假红(低) | — |
| `apps/nini-cli/tests/test_lazy_startup.py:267` | `assert elapsed < 3 * _DELAY` | **会假红** | 上界只 1.5× 名义值 |
| `apps/nini-cli/tests/test_lazy_startup.py:291` | `assert elapsed < status_cmd.PROBE_TIMEOUT + 1.0` | **合理** | 判据语义就是"只跑一轮探测"，上界 = 超时 + 1s |
| `apps/nini-cli/tests/test_lazy_startup.py:292` | `assert elapsed < 5.0` | 会假红(低) | 已文档化上限 |
| `apps/nini-cli/tests/test_tui_app.py:982` | `assert elapsed < 2.0` | 会假红(低) | — |
| `apps/nini-cli/tests/test_turn_questions.py:150` | `assert result.elapsed < 3.0  # no 30 s / 1800 s wait` | **合理** | 10×+ 余量 |
| `apps/nini-cli/tests/test_tui_sessions.py:351` | `assert elapsed < 0.25` (刷新 40 行) | **会假红** | 纯内存刷新 + 250ms 上限，CI 上最容易误报的之一 |
| `apps/nini-cli/tests/test_tui_store.py:411` | `assert elapsed < 1.0` | 会假红(低) | — |
| `apps/nini-cli/tests/test_tui_splash.py:530` | `assert elapsed < 0.2` (`: no wait for the 1400 ms entry`) | **合理** | 7× 余量 |
| `apps/nini-cli/tests/test_tui_splash.py:566` | `assert elapsed < 1.0` | 会假红(低) | — |
| `apps/nini-cli/tests/test_tui_performance.py:481` | `assert startup_ms < 1500` | **性能门** | 有意为之；假红源，需固定机器/或改相对基线 |
| `apps/nini-service/tests/test_agents_api.py:325` | `assert elapsed < 1.0` | 会假红(低) | — |
| `apps/nini-service/tests/test_service_restart_api.py:70` | `assert elapsed < 1.0` | 会假红(低) | — |
| `apps/nini-service/tests/test_search_api.py:421` | `assert p95 < 0.2` (5000 条) | **性能门** | 已文档化预算；假红源 |
| `apps/web/scripts/unsaved-diff.test.mjs:186` | `assert.ok(elapsed < 3000, "放弃必须快")` | **合理** | 3s 上限测"及时放弃"，不是测吞吐 |
| `apps/web/scripts/sqlite-wasm.test.mjs:439` | `assert.ok(Date.now() - started < 2000)` | 会假红(低) | 判据是"超时结束了等待"，2s 宽松 |
| `apps/web/scripts/local-search.test.mjs:446` | `assert.ok(elapsed < 1_000)` | 会假红(低) | 判据是"不等构建"，1s 宽松 |
| `apps/web/scripts/loading-budget.test.mjs:360` | `assert.ok(stats.p95 < WARM_OPEN_BUDGET_MS)` (30) | **性能门** | 30ms p95 很紧，假红源 |
| `apps/web/scripts/loading-budget.test.mjs:391` | `assert.ok(stats.p95 < FIRST_FRAME_BUDGET_MS)` (50) | **性能门** | 同上 |
| `apps/web/scripts/first-paint.test.mjs:349` | `assert.ok(stats.p50 < P50_BUDGET_MS)` (18) + `:359 p95 < 300` | **性能门** | T1203：主判据改成**中位数**（= CI 实测基线 4.5ms × 4，受产品上限 50ms 约束），尾部 300ms 只抓"肉眼可见的慢"；抢占只动尾数不动中位数。红证明：`NINI_FIRST_PAINT_BUDGET_MS=1` / `NINI_FIRST_PAINT_INJECT_MS=60` / `NINI_FIRST_PAINT_STALL_MS=70` |

> **A 类没有一处会假绿**：阈值断言在"产品变坏"时只会让耗时变大（→ 红），不会让它变小（→ 绿）。
> 唯一例外是 `test_write_budget_by_path.py:231` 的**比值**形态 —— 但方向仍然是"坏产品 → 比值变化 → 红"，
> 所以它是假红源而不是假绿源。

## 5. B 类：`sleep` 后立刻断言（161 对 + 342 处 `settle()`）

复现：

```bash
# 全部直接 sleep（264 处）
grep -rnE '(time\.sleep\(|asyncio\.sleep\()' --include='*.py' packages/*/tests apps/*/tests scripts | grep -v .venv

# sleep 之后 4 行内有 assert 的块（161 对，去重后）
grep -rnA4 -E '(time\.sleep\(|asyncio\.sleep\()' --include='*.py' packages/*/tests apps/*/tests scripts \
  | grep -v .venv | awk 'BEGIN{RS="--"} /assert/'

# 固定窗口的 sleep 包装：settle()（6 个 TUI 文件 + relay）
grep -rn -A4 -E '^(async )?def (settle|tick|advance|pump|_sleep|spin)\(' --include='*.py' packages/*/tests apps/*/tests | grep -v .venv
grep -rn "await settle(" apps/nini-cli/tests/*.py | wc -l   # → 342
```

**判据规则（本节的机械口径）**：`sleep(...)` 之后 6 行内出现 `assert`，记为一对。全量 161 对见 **附录 A**。

**分级**（按"断言能不能被负载骗"）：

| 子类 | 数量 | 风险 | 理由 |
| --- | --- | --- | --- |
| `sleep(0)` / `sleep(0.01)` 在**轮询循环内** | 66 对 | **合理** | 是"让出一次事件循环"或轮询间隔，退出条件不是它 |
| 正断言 + 期望值必然更晚出现 | ~70 对 | **会假红** | 就是 T1140/T1161 的 `test_media_api.py:517` 形态；慢机器上值还没到 |
| 负断言（`assert not …` / `== []` / `is None`） | **23 对**（其中 13 对不在轮询循环内） | **会假绿** | 见下表 |
| `settle()` 后断言渲染结果 | 342 处 | 多数**合理** | 只是把 Textual 的消息队列刷完；少数等的是**异步产品动作**，属会假红 |

### 5.1 负断言 / 固定窗口（会假绿的高危子集，13 对不在轮询循环内）

> 这 13 对里 **5 对**是"会假绿"（下表前 5 行），其余 8 对方向安全或已有确定性屏障 —— 逐行给了理由，
> 就是为了让下一轮不要把这 8 对也当罪证。

| 文件:行 | 判据原文 | 风险 | 处置 / 理由 |
| --- | --- | --- | --- |
| `apps/nini-service/tests/test_watch_burst.py:233` | `await asyncio.sleep(0.2)` → `assert sent == [], "the 30 s cadence must not fire early"` | **会假绿（已修）** | 固定 0.2s 窗口看不见 0.3s/1s/10s 的早发心跳；**本卡已改为按 `heartbeat_s` 计时断言**，见 §8 |
| `apps/nini-service/tests/test_adapter_approval_author.py:385` | `await asyncio.sleep(0.2)` → `assert not target.exists(), "the agent wrote the file on a guest's signature"` | **会假绿** | **安全问题**：客签若被误采纳、"拒给客户端但仍广播给 agent"，写入只要 > 0.2s 就漏；同一测试里 host 那一侧用的却是 5s 轮询（不对称） |
| `apps/nini-service/tests/test_workspaces_api.py:363` | `await asyncio.sleep(0.05)` → `assert not any(b"rpc.result" in p …)` ×2 | **会假绿（轻）** | 0.05s 窗口；前面 `await b.wait_closed()` 才是真屏障，窗口是余量 |
| `packages/nini-core/tests/test_prompt_queue.py:206` | `await asyncio.sleep(0.2)` → `assert roles.count("user") == 1` | 会假绿(轻) | abort 后若队列被晚 0.3s 排空就漏；正解是等 turn 结束屏障 |
| `apps/nini-cli/tests/test_lazy_startup.py:330` | `time.sleep(0.25)` → `assert waiting.fired is False` | 会假绿(轻) | 若定时器回调被延后到 0.25s 之后执行，取消失效也会绿 |
| `packages/nini-core/tests/test_autocompact.py:412` | `await asyncio.sleep(0.1)` → `assert not events_of(events, "context.compacted")` ×2 | **合理（冗余）** | 同段已有 `runtime.agent.auto_compact_task(...) is None`，那是确定性判据，0.1s 只是余量 |
| `packages/nini-core/tests/test_bus.py:550` | `await asyncio.sleep(0.01)` → `assert not opening.done()` | **合理** | 方向安全：产品坏成"立即完成"就会红 |
| `apps/nini-cli/tests/test_import_cmd.py:419` | `await asyncio.sleep(0.05)` → `assert asyncio.run(_run()) == []` | **合理** | `await task` 是真屏障，计数是确定性的 |
| `apps/nini-cli/scripts/tui_picker_scope_screenshot.py:274` | `time.sleep(0.2)` → 断言 `fake.calls[-1]["project"] is None` | **合理** | 截图脚本，不进门禁 |
| `apps/nini-service/scripts/e2e_relay_service.py:278` | `time.sleep(0.2)` → `assert body['paired_clients'] == 0` | **合理** | e2e 辅助脚本，非断言门 |

## 6. C 类：轮询等待的墙钟上限（11 个 `wait` helper / 262 个调用点）

复现：

```bash
grep -rnE 'def (_wait_until|wait_until|_poll|poll_until|eventually|_until|wait_for_pred)\(' \
  --include='*.py' packages/*/tests apps/*/tests | grep -v .venv
grep -rnE '(_wait_until|wait_until|poll_until|eventually|_until)\(' \
  --include='*.py' packages/*/tests apps/*/tests | grep -v .venv | grep -v 'def ' | wc -l   # → 262
```

| helper | 文件:行 | 上限语义 | 调用点 | 风险 | 处置 |
| --- | --- | --- | --- | --- | --- |
| `wait_until` | `packages/nini-core/tests/core_helpers.py:37` | deadline 5.0s | ~130 | **合理** | 等进程内状态翻 true；超时抛 `AssertionError`，方向安全 |
| `wait_for_event` | 同上 `:48` | deadline 5.0s | 少量 | **合理** | 同上 |
| `_wait_until` | `apps/nini-cli/tests/test_tui_keymap.py:488` | deadline 5.0s，**返回 bool** | 2 | **合理** | T1130 已改：等"逻辑 flag 变 false"，不再等 120ms 过去 |
| `_wait_until` | `apps/nini-cli/tests/test_tui_splash.py:313` | deadline 5.0s | 3 | **合理** | — |
| `wait_until` | `packages/nini-acp-bridge/tests/test_auth_quiet.py:67` | deadline 5.0s | 4 | **合理** | 等子进程落文件 |
| `wait_until` | `packages/nini-adapter/tests/test_auth_pending.py:89` | deadline **2.0s** | 7 | **会假红(低)** | 2s 偏紧；建议提到 5s 与其它 helper 对齐 |
| `wait_until` | `packages/nini-adapter/tests/test_remote.py:238` | deadline 10.0s | 1 | **合理** | — |
| `wait_until` | `apps/nini-relay/tests/relay_helpers.py:26` | deadline **2.0s** | ~10 | **会假红(低)** | 同上，建议 5s |
| `wait_until` | `apps/nini-service/tests/test_relay.py:102` | deadline 5.0s | 40 | **合理** | 带 `label` 便于定位 |
| `_wait_until` | `apps/nini-service/tests/test_watch_burst.py:74` | **attempts=200**（不是墙钟） | 1 | **合理** | 尝试预算，负载不影响判据 —— 这是本清单推荐的形态 |
| `_until` | `apps/nini-service/tests/test_guest_scope.py:108` | deadline **3.0s** | 8 | **会假红(低)** | 3s 中等 |
| `_wait_until` | `apps/nini-service/tests/test_guest_policy.py:100` | deadline 5.0s | 少量 | **合理** | — |
| 内联 deadline 循环 | 例 `apps/nini-service/tests/test_pty_ws.py:315`、`test_search_api.py:851` | 各自常量（`PTY_EXIT_BUDGET` 等） | 若干 | **合理** | 循环退出条件是"状态已变"，注释已说明"真实回归永远不会 set 事件，任何有限预算都抓得到" |

> **C 类没有一处会假绿**：`wait_for_x(超时)` 的语义是"等到发生"，超时即失败。它只可能因为**太短**而假红。
> 真正的坑是把它写成"等一段时间，然后断言**没**发生" —— 那种形态落在 B 类，不在这里。

## 7. D 类：依赖平台模态 / 字体 / DPI / 指针能力（8 处）

复现：

```bash
grep -rnE '(hover:\s*none|pointer:\s*(none|coarse|fine)|emulateMedia|hasTouch|isMobile|deviceScaleFactor|reducedMotion)' \
  --include='*.mjs' apps/web/scripts | grep -v node_modules
grep -rnE '(COLUMNS|LINES|dpi|fontSize|monospace|cell_len)' --include='*.py' packages/*/tests apps/*/tests | grep -v .venv
```

> 约 90 处 `deviceScaleFactor: 2` 只是**设备模拟配置**，不是断言，不计入。
> 约 90 处也不构成风险：它让截图/布局按 2× 渲染，判据仍然是与自身比较。

| 文件:行 | 判据原文 | 风险 | 处置 / 理由 |
| --- | --- | --- | --- |
| `apps/web/scripts/e2e-drawer.mjs:986` | `runner.check('390（鼠标）命中 hover:hover', modality.hover === true && modality.none === false, …)` | **合理（T1150 已修）** | 先**断言模态**，不满足时 `runner.skip` 且**打印并计数**，绝不静默通过 |
| `apps/web/scripts/e2e-responsive.mjs:723` | `sheetAnim === (reduce ? '0s' : '0.24s')` | **合理** | 读真实模态再选期望值，两条分支都覆盖 |
| `apps/web/scripts/e2e-touch-targets.mjs`（`MEASURE.hoverNone`） | 曾只 `log(... hover:none=...)`、从不断言；**T890 已改成断言**：窄屏腿 `hoverNone === true`、宽屏腿 `hoverNone === false`（`hoverNone=undefined` 反证红 5 条） | **已修** | T1181 另加 `EXPECTED_CHECKS`（本脚本 135）自检；`0 assertions skipped` 只说明「没有主动 skip 且声明数对得上」，不等于「所有能力都被断言」 |
| `apps/web/scripts/session-actions.test.mjs:192` | `assert.match(actionsCss, /@media \(hover: none\) \{/)` | **会假绿（轻）** | 只匹配**块头**，把块体清空仍然通过；同文件其它断言也是纯文本匹配 |
| `apps/web/scripts/copy.test.mjs:312` / `:316` | `assert.match(css.slice(at, at+80), /\.msg-copy \{[^}]*opacity: 1;/)` | **合理** | 不止查块头，还查了块内的 `opacity: 1` |
| `apps/web/scripts/reasoning-inline.test.mjs:253` | `assert.match(reduced, /\.reasoning-block-body,…transition:\s*none/)` | **合理** | 查了 reduced-motion 分支的实际声明 |
| `apps/nini-cli/tests/test_i18n.py:183` / `test_kitty_keyboard.py:155-157` / `test_role_layout.py:121` / `test_tui_splash.py:190` | `COLUMNS=80` / `LINES=34` / `cell_len(row) <= width` | **合理** | 终端宽度**显式钉死**，不依赖宿主终端；`cell_len` 按 cell 计（CJK 2 格） |
| `apps/web/scripts/e2e-touch-targets.mjs:80` (`PLUS_GLYPH`) | 注释：只断言 `fontSize/fontWeight/height`，**不钉墨迹宽度** | **合理** | 明确写"钉宽度 = 钉某一平台的字体度量" |

## 8. 反证：`test_watch_burst.py:233` 确实会假绿

被检举的判据（`test_heartbeat_sends_an_extra_beat_when_a_burst_ends` 内）：

```python
await asyncio.sleep(0.2)
assert sent == [], "the 30 s cadence must not fire early"
```

### 8.1 把产品改坏 → 断言仍然通过（假绿）

改 `apps/nini-service/nini_service/ws.py:259`，让心跳按 `interval/100` 首发（30s 节奏 → **0.3s**）：

```diff
-    next_tick = loop.time() + interval
+    next_tick = loop.time() + interval / 100.0  # MUTATION
```

```
$ uv run --quiet pytest -q apps/nini-service/tests/test_watch_burst.py -k "heartbeat"
================= 2 passed, 13 deselected, 1 warning in 0.28s ==================
```

**整条测试全绿** —— 而且是"全绿"不是"只有那一行绿"：0.3s 的那次心跳刚好在 `sleep(0.2)` 之后落地，
它同样带 `file_events_dropped: 3` 和 `ephemeral: True`，后面三条断言也全都满足。
一条声称"30 s 节奏不许提前"的测试，对**提前 100 倍**的产品行为毫无反应。

### 8.2 按清单建议改判据 → 同样的坏行为必须红

改法：不再观察"接下来 0.2s 有没有心跳"，而是**拿第一次心跳和 `heartbeat_s` 比**（把 interval 调小到可测范围，
使上限只朝"更晚"偏，慢机器只会更绿）：

```python
interval = 0.4
task = asyncio.create_task(_heartbeat(_state(stream, heartbeat_s=interval), Sender()))
started = loop.time()
await _wait_until(lambda: len(sent) == 1)
waited = loop.time() - started
assert waited >= interval * 0.9, (
    f"the first beat arrived after {waited:.3f}s, before the {interval}s interval"
)
```

同一个坏产品（`next_tick = now + interval/100`），只换判据：

```
$ uv run --quiet pytest apps/nini-service/tests/test_watch_burst.py -k "heartbeat or first_beat" -v --tb=line
...test_heartbeat_sends_an_extra_beat_when_a_burst_ends PASSED [ 66%]
...test_the_first_beat_waits_for_one_full_interval FAILED  [100%]
E   AssertionError: the first beat arrived after 0.011s, before the 0.4s interval
================= 1 failed, 2 passed, 13 deselected ==================
```

### 8.3 还原产品改动 → 全绿；工作区只剩判据修复

```
$ git checkout apps/nini-service/nini_service/ws.py
$ uv run --quiet pytest -q apps/nini-service/tests/test_watch_burst.py
16 passed, 1 warning in 4.26s
$ git status --porcelain
 M apps/nini-service/tests/test_watch_burst.py
```

新判据在慢机器上只会**更绿**（`waited` 只会变大），所以它不会变成新的假红源 —— 这一点由
`assert waited >= interval * 0.9` 的**单向**不等式保证，与 A 类的 `<` 上限相反。

## 9. 建议建卡（本卡只登记，不建卡）

| 建议 | 优先级 | 理由 |
| --- | --- | --- |
| `e2e-touch-targets.mjs` 加模态断言（照抄 `e2e-drawer.mjs` 的 `NO_MOUSE_REASON` + `runner.skip`） | **P1** | 会假绿：整条触屏腿可以在鼠标模态下全绿 —— 与 T1118 同一个病，只是当年只修了 drawer |
| `test_adapter_approval_author.py:385` 把 `sleep(0.2)` 换成"等 turn 结束"屏障 | **P1** | 会假绿且是**安全**判据（客签不得写盘）；同测试 host 侧已用 5s 轮询，形态不对称 |
| `test_write_budget_by_path.py:231` 的比值断言改成结构性判据 | **P2** | 与 T1165 同病，已证明"比值免疫负载"的假设不成立 |
| `test_console_log_ttft.py:103/193` 的 `80..200ms` 双向区间 | **P2** | 双向区间最脆；建议用产物里的 `first_delay` 常量判据 |
| `test_migrate.py:354` 的 `< 250ms`、`test_tui_sessions.py:351` 的 `< 0.25s` | **P2** | 纯 CPU/内存，2 核 CI 上边界太近 |
| `session-actions.test.mjs:192` 改为匹配块体（`min-height: 44px`） | **P3** | 轻度假绿，静态检查 |
| `test_auth_pending.py:89` / `relay_helpers.py:26` 的 2.0s deadline 提到 5s | **P3** | 低概率假红，与其它 helper 对齐 |

## 附录 A：B 类全量（161 对，`sleep` → 6 行内 `assert`）

列含义：「在轮询循环内」= 这个 `sleep` 属于某个 `for`/`while` 轮询体（退出条件不是它，故通常合理）；
「负断言」= `assert not X` / `== []` / `is None` / `== 0` 形态（会假绿的高危形态）。

| 文件:行 | sleep | → 断言行 | 负断言 | 在轮询循环内 | 判据原文 |
|---|---|---|---|---|---|
| `apps/nini-cli/scripts/tui_lazy_screenshot.py:228` | `0.3` | L231 | 否 | 否 | `app.transcript.shows_earlier_row` |
| `apps/nini-cli/scripts/tui_picker_scope_screenshot.py:274` | `0.2` | L277 | 否 | 否 | `isinstance(screen, SessionsScreen)` |
| `apps/nini-cli/scripts/tui_picker_scope_screenshot.py:274` | `0.2` | L279 | 是 | 否 | `fake.calls[-1]['project'] is None` |
| `apps/nini-cli/scripts/tui_picker_scope_screenshot.py:285` | `0.25` | L287 | 否 | 否 | `app.project_filter_id() == '0b12cd340000'` |
| `apps/nini-cli/scripts/tui_picker_scope_screenshot.py:285` | `0.25` | L288 | 否 | 否 | `app.store.active_session == 'oc_ses_0002'` |
| `apps/nini-cli/tests/test_import_cmd.py:419` | `0.05` | L424 | 是 | 否 | `asyncio.run(_run()) == []` |
| `apps/nini-cli/tests/test_lazy_startup.py:319` | `0.1` | L322 | 否 | 否 | `waiting.fired is True` |
| `apps/nini-cli/tests/test_lazy_startup.py:319` | `0.1` | L323 | 否 | 否 | `stream.getvalue() == t('cli.progress.connecting') + '\n'` |
| `apps/nini-cli/tests/test_lazy_startup.py:330` | `0.25` | L332 | 否 | 否 | `waiting.fired is False` |
| `apps/nini-cli/tests/test_lazy_startup.py:330` | `0.25` | L333 | 是 | 否 | `stream.getvalue() == ''` |
| `apps/nini-cli/tests/test_permissions.py:160` | `0.05` | L165 | 否 | 否 | `(decision.decision, decision.source) == ('deny', 'interrupt')` |
| `apps/nini-cli/tests/test_permissions.py:160` | `0.05` | L166 | 否 | 否 | `decision.refused is True` |
| `apps/nini-cli/tests/test_tui_chrome.py:769` | `0.05` | L771 | 否 | 否 | `app.approval.display is True` |
| `apps/nini-cli/tests/test_tui_chrome.py:769` | `0.05` | L774 | 否 | 否 | `app.pointer.writes == [POINTER_SEQUENCE]` |
| `apps/nini-cli/tests/test_tui_chrome.py:769` | `0.05` | L775 | 否 | 否 | `'聚焦' in app.status_bar._hover_hint` |
| `apps/nini-cli/tests/test_tui_chrome.py:950` | `0.05` | L953 | 否 | 否 | `app.store.active_session == 'ses_a'` |
| `apps/nini-cli/tests/test_tui_chrome.py:950` | `0.05` | L956 | 否 | 否 | `index is not None and list_view._rows[index].active is True` |
| `apps/nini-cli/tests/test_tui_chrome.py:980` | `0.03` | L986 | 否 | 否 | `app.store.active_session == 'ses_b'` |
| `apps/nini-cli/tests/test_tui_chrome.py:982` | `0.1` | L986 | 否 | 否 | `app.store.active_session == 'ses_b'` |
| `apps/nini-cli/tests/test_tui_chrome.py:982` | `0.1` | L987 | 否 | 否 | `'beta text' in app.transcript.visible_text(10)` |
| `apps/nini-cli/tests/test_tui_lazy_load.py:336` | `0.01` | L337 | 否 | 是 | `client.snapshot_calls == [('s1', PAGE)]` |
| `apps/nini-cli/tests/test_tui_lazy_load.py:336` | `0.01` | L338 | 是 | 是 | `client.page_calls == []` |
| `apps/nini-cli/tests/test_tui_lazy_load.py:336` | `0.01` | L340 | 否 | 是 | `app.store.loaded_count('s1') == PAGE` |
| `apps/nini-cli/tests/test_tui_lazy_load.py:336` | `0.01` | L341 | 否 | 是 | `app.store.has_more_older('s1') is True` |
| `apps/nini-cli/tests/test_tui_lazy_load.py:336` | `0.01` | L342 | 否 | 是 | `'s1 line 299' in transcript_text(app)` |
| `apps/nini-cli/tests/test_tui_lazy_load.py:378` | `0.01` | L383 | 否 | 是 | `client.page_calls == [('s1', PAGE, 251)]` |
| `apps/nini-cli/tests/test_tui_lazy_load.py:378` | `0.01` | L384 | 否 | 是 | `app.store.loaded_count('s1') == 2 * PAGE` |
| `apps/nini-cli/tests/test_tui_lazy_load.py:386` | `0.05` | L389 | 否 | 否 | `app.transcript.scroll_offset.y <= 3` |
| `apps/nini-cli/tests/test_tui_lazy_load.py:386` | `0.05` | L390 | 否 | 否 | `'s1 line 201' in transcript_text(app, 40)` |
| `apps/nini-cli/tests/test_tui_lazy_load.py:404` | `0.02` | L405 | 否 | 否 | `len(client.page_calls) == 2` |
| `apps/nini-cli/tests/test_tui_lazy_load.py:404` | `0.02` | L406 | 否 | 否 | `top_text(app, 3) == before` |
| `apps/nini-cli/tests/test_tui_lazy_load.py:419` | `0.02` | L420 | 否 | 否 | `await app.load_earlier_now() is False` |
| `apps/nini-cli/tests/test_tui_lazy_load.py:419` | `0.02` | L421 | 否 | 否 | `app.transcript.earlier_state == 'error'` |
| `apps/nini-cli/tests/test_tui_lazy_load.py:419` | `0.02` | L423 | 否 | 否 | `'加载更早失败' in retry or 'Could not load earlier' in retry` |
| `apps/nini-cli/tests/test_tui_lazy_load.py:419` | `0.02` | L424 | 否 | 否 | `app.store.loaded_count('s1') == PAGE` |
| `apps/nini-cli/tests/test_tui_lazy_load.py:428` | `0.02` | L429 | 否 | 否 | `len(client.page_calls) == 2` |
| `apps/nini-cli/tests/test_tui_lazy_load.py:428` | `0.02` | L430 | 否 | 否 | `client.page_calls[1] == client.page_calls[0] == ('s1', PAGE, 251)` |
| `apps/nini-cli/tests/test_tui_lazy_load.py:428` | `0.02` | L431 | 否 | 否 | `app.store.loaded_count('s1') == 2 * PAGE` |
| `apps/nini-cli/tests/test_tui_lazy_load.py:428` | `0.02` | L432 | 否 | 否 | `app.transcript.earlier_state == 'idle'` |
| `apps/nini-cli/tests/test_tui_lazy_load.py:557` | `0.02` | L559 | 否 | 否 | `'已加载 50 条 / 共 300 条' in text` |
| `apps/nini-cli/tests/test_tui_performance.py:424` | `0.05` | L430 | 否 | 否 | `client.sent == 60` |
| `apps/nini-cli/tests/test_tui_performance.py:426` | `0.25` | L430 | 否 | 否 | `client.sent == 60` |
| `apps/nini-cli/tests/test_tui_performance.py:426` | `0.25` | L432 | 否 | 否 | `1 <= len(recorder.changes) <= 6` |
| `apps/nini-cli/tests/test_turn.py:36` | `0.2` | L40 | 否 | 否 | `result.status == 'interrupted'` |
| `apps/nini-cli/tests/test_turn.py:36` | `0.2` | L41 | 否 | 否 | `abort.called` |
| `apps/nini-cli/tests/test_turn.py:36` | `0.2` | L42 | 否 | 否 | `result.elapsed >= 0` |
| `apps/nini-relay/tests/test_agent_lifecycle.py:147` | `0.05` | L148 | 否 | 是 | `client.get('/health').json()['machines'] == 1` |
| `apps/nini-relay/tests/test_pairing.py:59` | `0.3` | L63 | 否 | 否 | `client.get('/health').status_code == 200` |
| `apps/nini-relay/tests/test_pairing.py:76` | `0.05` | L79 | 否 | 否 | `expect_error(client_ws, 'machine_offline')['code'] == 'machine_offline'` |
| `apps/nini-relay/tests/test_pairing_hash.py:227` | `0.35` | L230 | 否 | 否 | `client.get('/health').json()['machines'] == 1` |
| `apps/nini-relay/tests/test_pairing_hash.py:434` | `0.6` | L438 | 否 | 否 | `recv(ws)['t'] == 'route'` |
| `apps/nini-relay/tests/test_pairing_hash.py:458` | `0.35` | L462 | 否 | 否 | `expect_error(ws, 'invalid_token')['code'] == 'invalid_token'` |
| `apps/nini-relay/tests/test_revoked_code_keeps_reconnect.py:132` | `0.02` | L135 | 否 | 是 | `'FileRegistry' in health['backend']` |
| `apps/nini-service/scripts/e2e_relay_service.py:210` | `0.1` | L211 | 否 | 是 | `code and re.fullmatch('[0-9A-Z]{5}-[0-9A-Z]{5}', code)` |
| `apps/nini-service/scripts/e2e_relay_service.py:210` | `0.1` | L215 | 否 | 是 | `status_body[0] == 200` |
| `apps/nini-service/scripts/e2e_relay_service.py:210` | `0.1` | L216 | 否 | 是 | `status_body[1]['connected'] is True` |
| `apps/nini-service/scripts/e2e_relay_service.py:278` | `0.2` | L280 | 是 | 否 | `status_body[1]['paired_clients'] == 0` |
| `apps/nini-service/tests/test_adapter_approval_author.py:233` | `0.01` | L234 | 否 | 是 | `client.connected` |
| `apps/nini-service/tests/test_adapter_approval_author.py:233` | `0.01` | L235 | 否 | 是 | `app.state.runtime_source == 'adapter'` |
| `apps/nini-service/tests/test_adapter_approval_author.py:385` | `0.2` | L386 | 是 | 否 | `not target.exists()` |
| `apps/nini-service/tests/test_adapter_approval_author.py:396` | `0.02` | L397 | 否 | 是 | `target.exists()` |
| `apps/nini-service/tests/test_adapter_approval_author.py:396` | `0.02` | L398 | 否 | 是 | `target.read_text(encoding='utf-8') == 'written-by-the-agent'` |
| `apps/nini-service/tests/test_adapter_approval_author.py:473` | `0.02` | L474 | 否 | 是 | `target.exists()` |
| `apps/nini-service/tests/test_e2e.py:208` | `0.01` | L209 | 否 | 是 | `client.connected` |
| `apps/nini-service/tests/test_guest_policy.py:148` | `0.01` | L149 | 否 | 是 | `client.connected` |
| `apps/nini-service/tests/test_idempotency.py:180` | `0.05` | L181 | 否 | 是 | `len(users(items)) == 1` |
| `apps/nini-service/tests/test_idempotency.py:180` | `0.05` | L182 | 否 | 是 | `len(assistants(items)) == 1` |
| `apps/nini-service/tests/test_idempotency.py:180` | `0.05` | L185 | 否 | 是 | `events['last_seq'] >= 1` |
| `apps/nini-service/tests/test_insights.py:511` | `0.1` | L513 | 否 | 是 | `body['steps']['total'] >= 1` |
| `apps/nini-service/tests/test_insights.py:511` | `0.1` | L514 | 否 | 是 | `body['steps']['measured'] >= 1` |
| `apps/nini-service/tests/test_insights.py:511` | `0.1` | L516 | 是 | 是 | `body['triggers']['unknown'] == 0` |
| `apps/nini-service/tests/test_insights.py:511` | `0.1` | L517 | 否 | 是 | `sum(body['triggers'].values()) == body['steps']['total']` |
| `apps/nini-service/tests/test_loop_api.py:608` | `0.05` | L613 | 否 | 否 | `'loop.started' in types` |
| `apps/nini-service/tests/test_loop_api.py:608` | `0.05` | L614 | 否 | 否 | `'loop.round' in types` |
| `apps/nini-service/tests/test_loop_api2.py:136` | `0.02` | L139 | 否 | 是 | `paused.status_code == 200` |
| `apps/nini-service/tests/test_loop_api2.py:136` | `0.02` | L140 | 否 | 是 | `paused.json()['loop']['status'] == 'paused'` |
| `apps/nini-service/tests/test_loop_api2.py:145` | `0.2` | L150 | 否 | 否 | `settled['rounds'][-1]['finished_at'] is not None` |
| `apps/nini-service/tests/test_loop_api2.py:145` | `0.2` | L151 | 否 | 否 | `settled['last_reason'] == 'completed'` |
| `apps/nini-service/tests/test_loop_api2.py:154` | `0.8` | L156 | 否 | 否 | `after['status'] == 'paused'` |
| `apps/nini-service/tests/test_loop_api2.py:154` | `0.8` | L157 | 否 | 否 | `after['round'] == floor` |
| `apps/nini-service/tests/test_loop_api2.py:154` | `0.8` | L158 | 否 | 否 | `h.runtime.agent.is_running(sid) is False` |
| `apps/nini-service/tests/test_loop_api2.py:154` | `0.8` | L160 | 否 | 否 | `h.runtime.permissions.in_bypass(sid) is True` |
| `apps/nini-service/tests/test_media_api.py:517` | `0.1` | L519 | 否 | 否 | `statuses.count('running') == 2` |
| `apps/nini-service/tests/test_media_api.py:517` | `0.1` | L520 | 否 | 否 | `statuses.count('queued') == 1` |
| `apps/nini-service/tests/test_media_api.py:517` | `0.1` | L522 | 否 | 否 | `finals == ['done', 'done', 'done']` |
| `apps/nini-service/tests/test_message_authors_api.py:280` | `0.01` | L282 | 否 | 是 | `acks` |
| `apps/nini-service/tests/test_message_authors_api.py:360` | `0.05` | L361 | 否 | 否 | `socket.frames` |
| `apps/nini-service/tests/test_message_authors_http.py:112` | `0.2` | L115 | 否 | 否 | `len(user_rows) == 1` |
| `apps/nini-service/tests/test_message_authors_http.py:112` | `0.2` | L116 | 否 | 否 | `user_rows[0]['author'] == {'kind': 'host'}` |
| `apps/nini-service/tests/test_pairing_admin.py:283` | `0.05` | L287 | 否 | 否 | `response.status_code == 200` |
| `apps/nini-service/tests/test_pairing_admin.py:283` | `0.05` | L289 | 否 | 否 | `body['enabled'] is True` |
| `apps/nini-service/tests/test_permission_author_host_only.py:98` | `0.01` | L99 | 否 | 是 | `client.connected` |
| `apps/nini-service/tests/test_pty_ws.py:161` | `0.1` | L164 | 否 | 否 | `'43 132' in collected` |
| `apps/nini-service/tests/test_pty_ws.py:318` | `0.05` | L321 | 是 | 是 | `live.app.state.pty.get(first) is None` |
| `apps/nini-service/tests/test_pty_ws.py:318` | `0.05` | L322 | 是 | 是 | `live.app.state.pty.get(second) is None` |
| `apps/nini-service/tests/test_pty_ws.py:318` | `0.05` | L323 | 是 | 是 | `live.app.state.pty._sessions == {}` |
| `apps/nini-service/tests/test_pty_ws.py:318` | `0.05` | L320 | 否 | 是 | `handle is not None and handle.exit_event.is_set()` |
| `apps/nini-service/tests/test_pty_ws.py:393` | `0.005` | L394 | 否 | 是 | `entered.is_set()` |
| `apps/nini-service/tests/test_pty_ws.py:409` | `0.02` | L410 | 否 | 是 | `all((_gone(pid) for pid in pids))` |
| `apps/nini-service/tests/test_pty_ws.py:409` | `0.02` | L411 | 是 | 是 | `manager._sessions == {}` |
| `apps/nini-service/tests/test_pty_ws.py:409` | `0.02` | L412 | 是 | 是 | `bridge.sessions == {}` |
| `apps/nini-service/tests/test_pty_ws.py:409` | `0.02` | L415 | 否 | 是 | `sorted(exits) == sorted([first.id, second.id])` |
| `apps/nini-service/tests/test_relay.py:548` | `0.15` | L550 | 否 | 否 | `all((f['data']['session']['id'] != host_session['id'] for f in replayed))` |
| `apps/nini-service/tests/test_relay.py:568` | `0.15` | L570 | 否 | 否 | `[f['type'] for f in frames] == ['server.hello']` |
| `apps/nini-service/tests/test_search_api.py:853` | `0.01` | L854 | 是 | 是 | `await runtime.store.bigram_queue_size() == 0` |
| `apps/nini-service/tests/test_search_api.py:853` | `0.01` | L856 | 否 | 是 | `body['degraded'] is False and _ids(body) == ['msg_1']` |
| `apps/nini-service/tests/test_service_restart_api.py:102` | `0.01` | L103 | 否 | 是 | `stopped == ['stop']` |
| `apps/nini-service/tests/test_sessions.py:128` | `0.02` | L129 | 否 | 是 | `status == 'idle'` |
| `apps/nini-service/tests/test_shelljobs.py:114` | `0.4` | L118 | 否 | 否 | `first['status'] in {'killed', 'exited'}` |
| `apps/nini-service/tests/test_shelljobs.py:114` | `0.4` | L119 | 否 | 否 | `second['status'] == first['status']` |
| `apps/nini-service/tests/test_shelljobs.py:114` | `0.4` | L120 | 否 | 否 | `(await get_job(live, job_id))['status'] != 'running'` |
| `apps/nini-service/tests/test_snapshot.py:86` | `0.02` | L88 | 否 | 是 | `snapshot['last_seq'] >= 1` |
| `apps/nini-service/tests/test_snapshot.py:86` | `0.02` | L89 | 否 | 是 | `len(snapshot['messages']) == 2` |
| `apps/nini-service/tests/test_turn_checkpoint_api.py:210` | `0.02` | L216 | 否 | 是 | `hello['type'] == 'server.hello'` |
| `apps/nini-service/tests/test_watch_burst.py:233` | `0.2` | L234 | 是 | 否 | `sent == []` |
| `apps/nini-service/tests/test_workspaces_api.py:127` | `0.01` | L129 | 否 | 否 | `second['id'] == first['id']` |
| `apps/nini-service/tests/test_workspaces_api.py:127` | `0.01` | L130 | 否 | 否 | `second['created_at'] == first['created_at']` |
| `apps/nini-service/tests/test_workspaces_api.py:127` | `0.01` | L131 | 否 | 否 | `second['last_used'] >= first['last_used']` |
| `apps/nini-service/tests/test_workspaces_api.py:127` | `0.01` | L132 | 否 | 否 | `len(local_client.get('/api/workspaces').json()['roots']) == 1` |
| `apps/nini-service/tests/test_workspaces_api.py:363` | `0.05` | L368 | 是 | 否 | `not any((record.getMessage().startswith('workspace registered path=') for record` |
| `apps/nini-service/tests/test_workspaces_api.py:363` | `0.05` | L364 | 是 | 否 | `not any((b'rpc.result' in payload for payload in b.payloads()))` |
| `packages/nini-acp-bridge/tests/test_acp_auth.py:436` | `0.1` | L440 | 否 | 否 | `len(ok) == 1` |
| `packages/nini-acp-bridge/tests/test_acp_auth.py:436` | `0.1` | L441 | 否 | 否 | `ok[0]['data']['method'] == 'internal'` |
| `packages/nini-acp-bridge/tests/test_transport.py:54` | `0.1` | L57 | 否 | 否 | `transport.exit_reason is not None` |
| `packages/nini-adapter/tests/test_router.py:152` | `0.05` | L157 | 否 | 是 | `owners == {'alpha', 'beta'}` |
| `packages/nini-adapter/tests/test_server.py:377` | `0` | L379 | 否 | 是 | `[event['type'] for event in events] == ['server.hello', 'server.heartbeat']` |
| `packages/nini-adapter/tests/test_server.py:377` | `0` | L380 | 否 | 是 | `[event['seq'] for event in events] == [1, 2]` |
| `packages/nini-core/tests/test_autocompact.py:412` | `0.1` | L414 | 是 | 否 | `not events_of(events, 'context.compacted')` |
| `packages/nini-core/tests/test_autocompact.py:412` | `0.1` | L415 | 是 | 否 | `not events_of(events, 'context.compact_skipped')` |
| `packages/nini-core/tests/test_autocompact.py:412` | `0.1` | L416 | 是 | 否 | `runtime.agent.auto_compact_task(session.id) is None` |
| `packages/nini-core/tests/test_bus.py:192` | `0` | L194 | 否 | 是 | `bus.latest_seq == 1` |
| `packages/nini-core/tests/test_bus.py:192` | `0` | L195 | 否 | 是 | `store.rows == [1]` |
| `packages/nini-core/tests/test_bus.py:192` | `0` | L196 | 否 | 是 | `await bus.publish('next', None, {}) == 2` |
| `packages/nini-core/tests/test_bus.py:192` | `0` | L197 | 否 | 是 | `store.rows == [1, 2]` |
| `packages/nini-core/tests/test_bus.py:379` | `0` | L385 | 否 | 否 | `'error' not in followed` |
| `packages/nini-core/tests/test_bus.py:548` | `0` | L551 | 是 | 是 | `not opening.done()` |
| `packages/nini-core/tests/test_bus.py:550` | `0.01` | L551 | 是 | 否 | `not opening.done()` |
| `packages/nini-core/tests/test_bus.py:550` | `0.01` | L555 | 否 | 否 | `await publishing == 1` |
| `packages/nini-core/tests/test_bus.py:550` | `0.01` | L556 | 否 | 否 | `seqs(replayed) == [1]` |
| `packages/nini-core/tests/test_guest_owner.py:66` | `0.01` | L67 | 否 | 是 | `provider.calls` |
| `packages/nini-core/tests/test_guest_owner.py:66` | `0.01` | L70 | 否 | 是 | `CODE not in serialized` |
| `packages/nini-core/tests/test_guest_owner.py:66` | `0.01` | L71 | 否 | 是 | `'owner_code_id' not in serialized` |
| `packages/nini-core/tests/test_loop.py:353` | `0.1` | L355 | 否 | 否 | `second.agent.is_running(session.id) is False` |
| `packages/nini-core/tests/test_loop.py:353` | `0.1` | L357 | 否 | 否 | `turns_after == turns_before` |
| `packages/nini-core/tests/test_loop.py:573` | `0.01` | L575 | 否 | 是 | `runtime.agent.is_running(session_id) is False` |
| `packages/nini-core/tests/test_loop.py:573` | `0.01` | L577 | 否 | 是 | `len(events_of(events, 'turn.started')) == 2` |
| `packages/nini-core/tests/test_loop.py:573` | `0.01` | L578 | 否 | 是 | `event_data(turns[-1])['reason'] == 'aborted'` |
| `packages/nini-core/tests/test_loop.py:607` | `0.01` | L613 | 是 | 是 | `late == []` |
| `packages/nini-core/tests/test_midturn_break.py:478` | `0.01` | L482 | 否 | 是 | `failed['reason'] == 'turn_stuck'` |
| `packages/nini-core/tests/test_midturn_break.py:478` | `0.01` | L483 | 否 | 是 | `failed['message_id'] == result['message_id']` |
| `packages/nini-core/tests/test_midturn_break.py:478` | `0.01` | L484 | 否 | 是 | `failed['retired_after_s'] == pytest.approx(0.15)` |
| `packages/nini-core/tests/test_prompt_queue.py:206` | `0.2` | L208 | 否 | 否 | `roles.count('user') == 1` |
| `packages/nini-core/tests/test_prompt_queue.py:206` | `0.2` | L209 | 是 | 否 | `runtime.queue_len(session.id) == 0` |
| `packages/nini-core/tests/test_store_transactions.py:115` | `0` | L121 | 否 | 否 | `store.db.in_transaction is False` |
| `packages/nini-core/tests/test_subagent.py:245` | `0.01` | L251 | 否 | 否 | `aborted == ['c1']` |
| `packages/nini-core/tests/test_workstate.py:412` | `0.02` | L415 | 否 | 否 | `blocked['first'] is False` |
| `packages/nini-core/tests/test_workstate.py:412` | `0.02` | L418 | 否 | 否 | `stored` |
| `scripts/e2e_e2e_crypto.py:433` | `0.1` | L434 | 否 | 是 | `code and len(canonical_code(code)) == 10` |
| `scripts/e2e_pty_relay.py:319` | `0.1` | L320 | 否 | 是 | `code` |
| `scripts/e2e_pty_relay.py:350` | `0.1` | L353 | 否 | 否 | `'40 120' in sized` |
| `scripts/e2e_pty_relay.py:386` | `0.3` | L388 | 否 | 否 | `status == 200 and body['paired_clients'] == 0` |

> 汇总：161 对，其中负断言 23 对、负断言且不在轮询循环内 13 对、`sleep` 位于轮询循环内 66 对。
> 生成方式（可复跑）：把 `sleep` 换成 `settle()` 再跑一遍同样的 AST 规则即可覆盖 342 个 TUI 固定窗口。

## 附录 B：C 类调用点分布（全量 68 个文件 / 262 个调用点）

```bash
grep -rnE '(_wait_until|wait_until|poll_until|eventually|_until)\(' --include='*.py' \
  packages/*/tests apps/*/tests | grep -v \.venv | grep -vE 'def ' \
  | cut -d: -f1 | sort | uniq -c | sort -rn
```

```
  40 apps/nini-service/tests/test_relay.py
  14 apps/nini-service/tests/test_pty_ws.py
  13 apps/nini-service/tests/test_rpc.py
  12 packages/nini-core/tests/test_midturn_break.py
   9 packages/nini-core/tests/test_question.py
   8 packages/nini-core/tests/test_question_race.py
   8 apps/nini-service/tests/test_guest_scope.py
   7 packages/nini-core/tests/test_provider_routing.py
   7 packages/nini-core/tests/test_permission.py
   7 packages/nini-core/tests/test_context.py
   7 packages/nini-adapter/tests/test_auth_pending.py
   6 apps/nini-service/tests/test_pairing_service.py
   5 packages/nini-core/tests/test_skills.py
   5 packages/nini-core/tests/test_question_author.py
   5 packages/nini-core/tests/test_mcp.py
   5 packages/nini-core/tests/test_autocompact.py
   5 apps/nini-service/tests/test_pairing_admin.py
   4 packages/nini-core/tests/test_subagent_task_tool.py
   4 packages/nini-core/tests/test_question_per_card.py
   4 packages/nini-core/tests/test_model_ref.py
   4 packages/nini-core/tests/test_identity_prompt.py
   4 packages/nini-acp-bridge/tests/test_auth_quiet.py
   4 apps/nini-relay/tests/test_agent_lifecycle.py
   4 apps/nini-relay/tests/test_admin.py
   3 packages/nini-core/tests/test_write_budget_by_path.py
   3 packages/nini-core/tests/test_turn_provenance.py
   3 packages/nini-core/tests/test_store_busy_write.py
   3 packages/nini-core/tests/test_permission_same_tick.py
   3 packages/nini-core/tests/test_midturn_steer.py
   3 packages/nini-core/tests/test_message_authors.py
   3 packages/nini-core/tests/test_loop.py
   3 packages/nini-core/tests/test_console_log_events.py
   3 apps/nini-relay/tests/test_bridge.py
   3 apps/nini-cli/tests/test_tui_splash.py
   2 packages/nini-core/tests/test_workstate.py
   2 packages/nini-core/tests/test_remote_skills_e2e.py
   2 packages/nini-core/tests/test_permission_write_order.py
   2 packages/nini-core/tests/test_max_iterations.py
   2 packages/nini-core/tests/test_echo_bucket.py
   2 apps/nini-service/tests/test_watch_burst.py
   2 apps/nini-service/tests/test_midturn_delivery_api.py
   1 packages/nini-core/tests/test_turn_subagent_usage.py
   1 packages/nini-core/tests/test_turn_prefix_cache.py
   1 packages/nini-core/tests/test_turn_lifecycle.py
   1 packages/nini-core/tests/test_turn_checkpoint.py
   1 packages/nini-core/tests/test_turn_budget.py
   1 packages/nini-core/tests/test_tail_system_directive.py
   1 packages/nini-core/tests/test_subagent_tool_deps.py
   1 packages/nini-core/tests/test_subagent_detached.py
   1 packages/nini-core/tests/test_stream_retry.py
   1 packages/nini-core/tests/test_prompt_queue.py
   1 packages/nini-core/tests/test_project_workstate.py
   1 packages/nini-core/tests/test_permission_author.py
   1 packages/nini-core/tests/test_permission_always_announced.py
   1 packages/nini-core/tests/test_history_search.py
   1 packages/nini-core/tests/test_delete_session.py
   1 packages/nini-core/tests/test_dedupe.py
   1 packages/nini-core/tests/test_console_log_v10.py
   1 packages/nini-core/tests/test_console_log_ttft.py
   1 packages/nini-core/tests/test_console_log_store.py
   1 packages/nini-core/tests/test_console_log_prefix.py
   1 packages/nini-core/tests/test_console_log.py
   1 packages/nini-core/tests/test_compact.py
   1 packages/nini-core/tests/test_agent_images.py
   1 packages/nini-core/tests/test_agent.py
   1 packages/nini-adapter/tests/test_remote.py
   1 apps/nini-service/tests/test_guest_policy.py
   1 apps/nini-cli/tests/test_tui_keymap.py
```

## 附录 C：本清单不覆盖的东西

- **不覆盖 `scripts/gate.sh`**（T1160/T1163/T1169/T1170 在排队，本卡不碰）。
- **不覆盖以下文件的判据修复**（已归属其它卡，本卡只登记）：
  `test_media_api.py` → T1161，`test_bus.py` → T1171，`test_tui_keymap.py` → T1130，
  `e2e-drawer.mjs` → T1150/T1152。
- **不覆盖性能门的设计**（`test_tui_performance.py`、`loading-budget`、`first-paint`、`test_search_api.py:421`）：
  它们是有意为之的预算，需要的是"固定机器 / 相对基线"，不是删掉。
  （`first-paint` 已由 **T1203** 按这个方向改完：主判据 = 中位数 / 基线 × 系数，尾部只留一条 300ms 的绝对上限。）
