# WALLCLOCK.md — 墙钟判据登记清单

> **用法（T1178 升级，唯一要求）：查表：你的用途落在哪一行；表里没有的，先补一行再写断言。**
>
> 具体：新增带 `sleep` / 时间比 / `settle()` 的断言前，先查 §4.1（A 类 20 轮实测 min/median/max 对上限）与
> `附录 A2`（343 处 `settle()` 逐行分级）；新增的时间阈值必须附「命令 + 20 轮实测 + 余量倍数」，`< 2×` 必须改；
> 固定窗口后的负断言（等一会儿再断言没发生）禁止新增，改为等待确定性屏障。

一句话：**没有任何一条断言可以"因为机器慢"而变红或变绿**。要么断言的是结构（顺序、所有权、事件序列、
计数），要么断言的时间项必须有 `≥ 5×` 的实测余量（T1178 口径：20 轮 min/median/max 对阈值）、
并且在慢机器上只会**变绿**不会变红。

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

### 4.1 T1178 实测：25 处「会假红」20 轮真实值（替代估算）

口径：每个点跑 20 轮、在断言前记录实际变量（未改判据本身；样本 JSONL：
`/Users/jerry/aitest/reports/assets/20261218-t1251/t1178-20runs.jsonl`，汇总同目录 `t1178-summary.json`）。
原表 4 处条目在当前 main 上已不命中（`test_tui_markdown.py`、`test_tui_app.py`、`test_tui_splash.py`、
`test_service_restart_api.py`；已被 T1130/T1177 等改掉或行号漂移），补入当前 4 处新条目（`test_usage_stats_api.py:575`、
`test_t1157_turn_closing.py:74/87`、`test_skill_system.py:494`），合计仍为 25 处。

| 文件:行 | 判据（阈值） | 20 轮 min / median / max | 实测余量 | T1178 重判 |
| --- | --- | --- | --- | --- |
| `packages/nini-core/tests/test_migrate.py:354` | `elapsed_ms < 250` | 0.81 / 0.83 / 0.91 ms | **275×** | 降级：极宽，非风险（原估「5k 行易超 250ms」不成立） |
| `apps/nini-cli/tests/test_lazy_startup.py:267` | `elapsed < 3*_DELAY` (0.9s) | 0.658 / 0.681 / 0.688 s | **1.31×**（23.5% 余量） | **仍贴线**：实测最紧的绝对值阈值；line-trace 加 ~30% 开销即 0.99s 红 |
| `packages/nini-core/tests/test_console_log_ttft.py:103` | `80 <= first_token_ms <= 200` | 100 / 100 / 100 ms | 下界 1.25× / 上界 2× | **仍贴线**：双向区间，事件循环一次 >100ms 抖动即越上界 |
| `packages/nini-core/tests/test_console_log_ttft.py:193` | `80 <= first_token_ms <= 200` | 100 / 100 / 101 ms | 下界 1.25× / 上界 1.98× | **仍贴线**（同上） |
| `packages/nini-core/tests/test_write_budget_by_path.py:233` | `refused_ms*2 < released_after_ms` (比值 >2) | 比值 3.88 / 4.36 / 4.82 | **1.94×** | **仍贴线（比值形态）**：T1165 同病，负载下两个实测时长之比 |
| `packages/nini-acp-bridge/tests/test_acp_auth.py:502` | `elapsed < 5.0` | 0.806 / 0.809 / 1.68 s | 2.98×（max 口径） | 会假红(低)：单轮 1.68s 离群已接近 3×，建议记单轮极值 |
| `packages/nini-acp-bridge/tests/test_prompt_timeout.py:144` | `elapsed < 2.0` | 0.325 / 0.327 / 0.330 s | 6.06× | 降级：余量 >5× |
| `packages/nini-acp-bridge/tests/test_auth_quiet.py:247` | `elapsed < 3.0` | 0.303 / 0.305 / 0.306 s | 9.80× | 降级：余量 >5× |
| `packages/nini-acp-bridge/tests/test_acp_auth.py:416` | `elapsed < 5.0` | 0.405 / 0.409 / 0.416 s | 12.0× | 降级 |
| `packages/nini-acp-bridge/tests/test_acp_auth.py:141` | `elapsed < 2.0` | 0.0245 / 0.0251 / 0.0395 s | 50.6× | 降级 |
| `packages/nini-acp-bridge/tests/test_acp_auth.py:315` | `elapsed < 2.0` | 0.0236 / 0.0242 / 0.0360 s | 55.6× | 降级 |
| `packages/nini-acp-bridge/tests/test_acp_auth.py:469` | `elapsed < 2.0` | 0.00108 / 0.00121 / 0.00176 s | 1136× | 降级 |
| `packages/nini-core/tests/test_agent.py:717` | `elapsed < 5.0` | 0.0216 / 0.0226 / 0.0227 s | 220× | 降级 |
| `packages/nini-core/tests/test_migrate.py:837` | `elapsed < 5.0` | 0.0334 / 0.0343 / 0.0367 s | **136×** | 降级：原估「1000 sessions 5s 边缘」被实测推翻 |
| `packages/nini-core/tests/test_autocompact.py:267` | `elapsed < 1.0` | 0.0129 / 0.0146 / 0.0303 s | 33× | 降级 |
| `apps/nini-cli/tests/test_lazy_startup.py:292` | `elapsed < 5.0` | 1.50 / 1.50 / 1.51 s | 3.31× | 会假红(低) |
| `apps/nini-cli/tests/test_tui_sessions.py:357` | `elapsed < 0.25` | 0.00245 / 0.00301 / 0.00318 s | **78.6×** | 降级：原估最易误报不成立（纯内存） |
| `apps/nini-cli/tests/test_tui_store.py:411` | `elapsed < 1.0` | 0.00286 / 0.00296 / 0.00789 s | 127× | 降级 |
| `apps/nini-service/tests/test_agents_api.py:383` | `elapsed < 1.0` | 0.0194 / 0.0322 / 0.0367 s | 27.3× | 降级（原行号 325 已漂移） |
| `apps/nini-service/tests/test_usage_stats_api.py:575` | `elapsed < 1.0` | 0.0151 / 0.0175 / 0.0225 s | 44.5× | 降级 |
| `apps/nini-service/tests/test_t1157_turn_closing.py:74` | `0.02 <= elapsed < 0.5` | 0.0442 / 0.0453 / 0.0455 s | 上界 11.0× / 下界 2.2× | 下界方向安全（产品坏成立即返回才红） |
| `apps/nini-service/tests/test_t1157_turn_closing.py:87` | `elapsed < 0.2` | 0.0000218 / 0.0000254 / 0.0000317 s | 6300× | 降级 |
| `packages/nini-core/tests/test_skill_system.py:494` | `elapsed < 2.0` | 0.0215 / 0.0221 / 0.0228 s | 87.7× | 降级 |
| `apps/web/scripts/sqlite-wasm.test.mjs:439` | `Date.now()-started < 2000` | 31 / 31 / 32 ms | 62.5× | 降级 |
| `apps/web/scripts/local-search.test.mjs:455` | `elapsed < 1000` | 0 / 0 / 1 ms | 1000× | 降级 |

**修正后的 A 类风险数**：25 处「会假红」估算里，**按 25 个登记点计 4 个点仍贴线**（`lazy_startup.py:267`、
`ttft:103`、`ttft:193`、`write_budget_by_path.py:233`）；其余 21 个点实测余量 ≥ 2.98×，其中 19 个 ≥ 5×。无一处设置 `skip` / 删断言 / `noqa`。另：用行级 trace 插件量这 25 点时，`lazy_startup.py:267`
（0.99s > 0.9s）与 `migrate.py:837`（5.44s > 5s，trace 使这个函数慢 ~160×）会直接红，证明 trace/负载能放大固定阈值，
进一步支持「固定绝对值阈值只保留结构断言或 ≥5× 实测余量」的用法句。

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
grep -rn "await settle(" apps/nini-cli/tests/*.py | wc -l   # → 343 (T1178 实测)
```

**判据规则（本节的机械口径）**：`sleep(...)` 之后 6 行内出现 `assert`，记为一对。全量 161 对见 **附录 A**。

**分级**（按"断言能不能被负载骗"）：

| 子类 | 数量 | 风险 | 理由 |
| --- | --- | --- | --- |
| `sleep(0)` / `sleep(0.01)` 在**轮询循环内** | 66 对 | **合理** | 是"让出一次事件循环"或轮询间隔，退出条件不是它 |
| 正断言 + 期望值必然更晚出现 | ~70 对 | **会假红** | 就是 T1140/T1161 的 `test_media_api.py:517` 形态；慢机器上值还没到 |
| 负断言（`assert not …` / `== []` / `is None`） | **23 对**（其中 13 对不在轮询循环内） | **会假绿** | 见下表 |
| `settle()` 后断言渲染结果 | **343 处**（T1178 逐行分级见 §5.2 / 附录 A2） | **逐行实分**（不再写「多数合理」） | 机械判据：46 处无紧随断言（仅刷队列，合理）、0 处有后续等待屏障、**35 处负断言（假绿风险）**、**262 处正断言（固定窗口，假红风险）**；多数正断言测的是同步 UI 状态，但按「不依赖时间」口径全部登记，新增同类必须改确定性屏障 |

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

### 5.2 T1178：`settle()` 343 处逐行分级（生成脚本 + 结果）

机械口径（复跑脚本：`/Users/jerry/aitest/reports/assets/20261218-t1251/wallclock_settle_table.py`，读 `apps/nini-cli/tests/*.py` 的 AST）：

1. 每个 `await settle(...)` 调用点按「同一语句块的下一条语句」分类：到下一个 `settle` 或函数结束为止；
2. 若先遇到 `wait_until / wait_for / _until / poll_until / while` 等等待屏障 → `合理-有等待屏障`；
3. 若遇到 `assert`：负断言（`assert not`、`not in`、`!=`、`is None`、`== None/False/0/''/[]`、`len(x)==0`）→
   `假绿风险`；其余 → `假红风险`（固定窗口正断言）；
4. 若到下个 `settle` / 函数结束还没有 `assert` → `合理-无紧随断言/仅刷队列`。

| 分级 | 行数 | 处置 |
| --- | --- | --- |
| `合理-仅刷队列`（无紧随断言） | 46 | 保留；只是把 Textual 消息队列刷完 |
| `合理-有等待屏障` | 0 | （当前无 `settle` 后接等待 helper 的写法） |
| **`假绿风险`（负断言 + 固定窗口）** | **35** | 逐行列在附录 A2 的「假绿风险」行；不要求本卡全改（会有大量 diff），但**新增禁止**；下一轮按 T1207 方式改 sentinel / 等待屏障 |
| **`假红风险`（正断言 + 固定窗口）** | **262** | 逐行列在附录 A2；多数为同步 UI 状态，实测 20 轮无红；按「不依赖时间」口径登记，新增同类要么改 `wait_until`，要么附 20 轮余量证据 |

**结论修正**：原 WALLCLOCK §5 写「342 处多数合理」是**按规则推断**；T1178 逐行给出分级后，
高风险集中在 **35 处负断言**（固定窗口内断言「没发生」）与 **262 处正断言**（固定窗口内断言「已发生」），
零处 `settle()` 后面接了确定性等待屏障。逐行明细见 **附录 A2（343 行，一行一调用点）**。

### 5.3 其他包 30% 抽样（T1178 要求）

**抽样方式**：`grep -rnE "await (_)?settle\(|def _?settle\(" --include='*.py' apps packages | grep -v apps/nini-cli/`
命中 4 个文件：1 个 relay 固定窗口 helper（`apps/nini-relay/tests/relay_helpers.py:21`，`time.sleep(0.05)`，
14 个调用点）+ 2 个 service 的「等条件」helper（`test_echo_area_router.py:213`、`test_message_authors_api.py:107`，
都是 `while is_running: await asyncio.sleep(...)` + deadline）+ 2 个产品代码同名方法（不算测试）。
非 cli 的 `settle` 形态总共只有 3 个 helper 文件，**本次 3/3 全量核对（100%，≥ 要求的 30%）**：
sample 单位 = helper 文件，若按调用点算同样覆盖（service 两个 helper 的调用不逐条展开，因为它们的实现是
「等 `is_running == False`」的确定性循环，不是固定窗口）。

| 文件:调用行 | 它等什么 | 分级 | 处置 |
| --- | --- | --- | --- |
| `apps/nini-relay/tests/test_admin.py:392` | 关连接后的统计落账（紧随 `total_connects == 1`） | 假红风险（固定 50ms） | 保留登记；新增改 `wait_until` |
| `apps/nini-relay/tests/test_agent_lifecycle.py:51` | 断开后 registry 清理（紧随 `machines == 0`） | 假红风险（固定 50ms） | 同上 |
| `apps/nini-relay/tests/test_agent_lifecycle.py:78` | 断开后 key 记忆保留（下个动作前无 assert） | 合理-仅刷队列 | 保留 |
| `apps/nini-relay/tests/test_bridge.py:134` | 关闭通道后清理（循环结束，无紧随 assert） | 合理-仅刷队列 | 保留 |
| `apps/nini-relay/tests/test_logging.py:42` | 连接关闭事件落日志（随后断言事件集合） | 假红风险（固定 50ms） | 保留登记；新增改 `wait_until` |
| `apps/nini-relay/tests/test_logging.py:65` | `pairing.issued` 日志落盘（随后断言记录） | 假红风险（固定 50ms） | 同上 |
| `apps/nini-relay/tests/test_pairing_hash.py:237` | offline machine 清理（随后 ws 连接，无立即 assert） | 合理-仅刷队列 | 保留 |
| `apps/nini-relay/tests/test_pairing_hash.py:389` | 断开后 rotate 前的清理（下个语句是 POST） | 合理-仅刷队列 | 保留 |
| `apps/nini-relay/tests/test_pairing_hash.py:409` | 配对通道收尾（helper 返回，无立即 assert） | 合理-仅刷队列 | 保留 |
| `apps/nini-relay/tests/test_privacy.py:109` | 连接对象清理（前面已有断言，后面无 assert） | 合理-仅刷队列 | 保留 |
| `apps/nini-relay/tests/test_privacy.py:143` | 每个连接关闭后的清理（循环内，下一次连接） | 合理-仅刷队列 | 保留 |
| `apps/nini-relay/tests/test_privacy.py:152` | 限流拒绝后的日志/清理（随后断言事件集合） | 假红风险（固定 50ms） | 保留登记；新增改 `wait_until` |
| `apps/nini-relay/tests/test_relay_health.py:27` | 客户端断开后 `/health` `clients==0` | 假红风险（固定 50ms） | 同上 |
| `apps/nini-relay/tests/test_relay_health.py:30` | 机器断开后 `/health` `machines==0` | 假红风险（固定 50ms） | 同上 |
| `apps/nini-service/tests/test_echo_area_router.py:213` | `while agent.is_running(session_id)` + 10s deadline | 合理-有等待屏障 | 保留 |
| `apps/nini-service/tests/test_message_authors_api.py:107` | `while runtime.agent.is_running(...)` 400×0.01 deadline | 合理-有等待屏障 | 保留 |

> 非 cli 结论：14 个 relay 调用点里 **7 个正断言依赖固定 50ms**（潜在假红）、7 个仅刷队列；
> **0 个固定窗口负断言**；service 两个 `settle` 是带 deadline 的条件等待（不是固定窗口）。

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

### 附录 A2：`settle()` 343 处逐行分级（T1178）
> 输出格式：文件:调用行 / settle 的 delay / 它在等什么 / 分级 / 处置
| 文件:调用行 | delay | 它在等什么 | 分级 | 处置 |
| --- | --- | --- | --- | --- |
| `apps/nini-cli/tests/test_agent_caps.py:189` | `default` | L190：assert not isinstance(app.screen, ModelsScreen) | **假绿风险** | 会假绿：下一轮按 T1207 改确定性屏障/sentinel；**新增禁止** |
| `apps/nini-cli/tests/test_agent_caps.py:204` | `default` | L205：assert fake.pin_calls == [] | **假绿风险** | 会假绿：下一轮按 T1207 改确定性屏障/sentinel；**新增禁止** |
| `apps/nini-cli/tests/test_agent_caps.py:237` | `0.2` | L238：assert app.subagents_supported(app.store.active) is True | **假红风险** | 会假红：保留登记；新增同类改 wait_until 或附 20 轮实测余量 |
| `apps/nini-cli/tests/test_i18n.py:262` | `default` | L264：assert t('onboard.tui.title') in text | **假红风险** | 会假红：保留登记；新增同类改 wait_until 或附 20 轮实测余量 |
| `apps/nini-cli/tests/test_i18n.py:290` | `default` | L291：assert t('status.connection.connected') in app_.status_bar.plain_text | **假红风险** | 会假红：保留登记；新增同类改 wait_until 或附 20 轮实测余量 |
| `apps/nini-cli/tests/test_i18n.py:302` | `default` | L304：assert t('tui.approval.title').strip() in text | **假红风险** | 会假红：保留登记；新增同类改 wait_until 或附 20 轮实测余量 |
| `apps/nini-cli/tests/test_i18n.py:313` | `default` | L314：assert fake.resolved == [('perm_1', 'allow')] | **假红风险** | 会假红：保留登记；新增同类改 wait_until 或附 20 轮实测余量 |
| `apps/nini-cli/tests/test_i18n_runtime.py:62` | `0.2` | 下个 settle/函数结束前无 assert（仅刷队列） | **合理-无紧随断言** | 保留（仅刷 Textual 消息队列，无紧随断言） |
| `apps/nini-cli/tests/test_i18n_runtime.py:192` | `0.2` | L194：assert '快捷键帮助' in rows | **假红风险** | 会假红：保留登记；新增同类改 wait_until 或附 20 轮实测余量 |
| `apps/nini-cli/tests/test_loop_ui.py:83` | `delay` | 下个 settle/函数结束前无 assert（仅刷队列） | **合理-无紧随断言** | 保留（仅刷 Textual 消息队列，无紧随断言） |
| `apps/nini-cli/tests/test_loop_ui.py:133` | `0.2` | L135：assert fake.loop_actions == [('ses_1', 'pause')] | **假红风险** | 会假红：保留登记；新增同类改 wait_until 或附 20 轮实测余量 |
| `apps/nini-cli/tests/test_pointer_targets.py:196` | `0.12` | 下个 settle/函数结束前无 assert（仅刷队列） | **合理-无紧随断言** | 保留（仅刷 Textual 消息队列，无紧随断言） |
| `apps/nini-cli/tests/test_pointer_targets.py:198` | `0.18` | L209：assert 0 <= y < transcript.size.height | **假红风险** | 会假红：保留登记；新增同类改 wait_until 或附 20 轮实测余量 |
| `apps/nini-cli/tests/test_pointer_targets.py:223` | `0.12` | 下个 settle/函数结束前无 assert（仅刷队列） | **合理-无紧随断言** | 保留（仅刷 Textual 消息队列，无紧随断言） |
| `apps/nini-cli/tests/test_pointer_targets.py:225` | `0.15` | L228：assert panel.visible | **假红风险** | 会假红：保留登记；新增同类改 wait_until 或附 20 轮实测余量 |
| `apps/nini-cli/tests/test_pointer_targets.py:236` | `0.15` | L237：assert app.file_complete.visible | **假红风险** | 会假红：保留登记；新增同类改 wait_until 或附 20 轮实测余量 |
| `apps/nini-cli/tests/test_project_add.py:100` | `0.2` | L101：assert isinstance(app.screen, ProjectsScreen) | **假红风险** | 会假红：保留登记；新增同类改 wait_until 或附 20 轮实测余量 |
| `apps/nini-cli/tests/test_project_add.py:105` | `0.2` | L106：assert isinstance(app.screen, ProjectAddScreen) | **假红风险** | 会假红：保留登记；新增同类改 wait_until 或附 20 轮实测余量 |
| `apps/nini-cli/tests/test_project_add.py:117` | `0.2` | L120：assert ids[-1] == ProjectsScreen.NEW_ID | **假红风险** | 会假红：保留登记；新增同类改 wait_until 或附 20 轮实测余量 |
| `apps/nini-cli/tests/test_project_add.py:128` | `0.2` | L132：assert ProjectsScreen.NEW_ID not in ids | **假绿风险** | 会假绿：下一轮按 T1207 改确定性屏障/sentinel；**新增禁止** |
| `apps/nini-cli/tests/test_project_add.py:143` | `0.3` | L146：assert client.register_calls == ['/Users/me/newrepo'] | **假红风险** | 会假红：保留登记；新增同类改 wait_until 或附 20 轮实测余量 |
| `apps/nini-cli/tests/test_project_add.py:164` | `0.3` | L167：assert isinstance(app.screen, ProjectAddScreen) | **假红风险** | 会假红：保留登记；新增同类改 wait_until 或附 20 轮实测余量 |
| `apps/nini-cli/tests/test_project_add.py:177` | `0.2` | L178：assert isinstance(app.screen, ProjectAddScreen) | **假红风险** | 会假红：保留登记；新增同类改 wait_until 或附 20 轮实测余量 |
| `apps/nini-cli/tests/test_question_reason.py:509` | `0.12` | 下个 settle/函数结束前无 assert（仅刷队列） | **合理-无紧随断言** | 保留（仅刷 Textual 消息队列，无紧随断言） |
| `apps/nini-cli/tests/test_reasoning_inline.py:273` | `default` | 下个 settle/函数结束前无 assert（仅刷队列） | **合理-无紧随断言** | 保留（仅刷 Textual 消息队列，无紧随断言） |
| `apps/nini-cli/tests/test_reasoning_inline.py:276` | `0.05` | L280：assert '▾ thinking' in transcript.visible_text(20) | **假红风险** | 会假红：保留登记；新增同类改 wait_until 或附 20 轮实测余量 |
| `apps/nini-cli/tests/test_reasoning_inline.py:289` | `0.03` | L290：assert transcript.virtual_size.height == height, f'grew at step {index}' | **假红风险** | 会假红：保留登记；新增同类改 wait_until 或附 20 轮实测余量 |
| `apps/nini-cli/tests/test_session_path.py:227` | `0.2` | 下个 settle/函数结束前无 assert（仅刷队列） | **合理-无紧随断言** | 保留（仅刷 Textual 消息队列，无紧随断言） |
| `apps/nini-cli/tests/test_session_path.py:300` | `0.4` | L302：assert fake.searches, 'completion asked the daemon for files' | **假红风险** | 会假红：保留登记；新增同类改 wait_until 或附 20 轮实测余量 |
| `apps/nini-cli/tests/test_session_path.py:308` | `0.3` | L310：assert fake.trees[-1][0] == 'src' | **假红风险** | 会假红：保留登记；新增同类改 wait_until 或附 20 轮实测余量 |
| `apps/nini-cli/tests/test_stable_view.py:122` | `default` | L124：assert calls == [] | **假绿风险** | 会假绿：下一轮按 T1207 改确定性屏障/sentinel；**新增禁止** |
| `apps/nini-cli/tests/test_stable_view.py:300` | `default` | L301：assert app.store.turn_is_running() is True | **假红风险** | 会假红：保留登记；新增同类改 wait_until 或附 20 轮实测余量 |
| `apps/nini-cli/tests/test_stable_view.py:314` | `0.05` | L316：assert '▸ thinking' in text | **假红风险** | 会假红：保留登记；新增同类改 wait_until 或附 20 轮实测余量 |
| `apps/nini-cli/tests/test_stable_view.py:322` | `default` | L323：assert app.store.turn_is_running() is False | **假红风险** | 会假红：保留登记；新增同类改 wait_until 或附 20 轮实测余量 |
| `apps/nini-cli/tests/test_tui_app.py:55` | `0.25` | L57：assert fake.prompts == [('ses_1', 'hi')] | **假红风险** | 会假红：保留登记；新增同类改 wait_until 或附 20 轮实测余量 |
| `apps/nini-cli/tests/test_tui_app.py:83` | `0.12` | L84：assert 'Hel' in transcript_text(app) | **假红风险** | 会假红：保留登记；新增同类改 wait_until 或附 20 轮实测余量 |
| `apps/nini-cli/tests/test_tui_app.py:88` | `0.12` | L89：assert 'Hello' in transcript_text(app) | **假红风险** | 会假红：保留登记；新增同类改 wait_until 或附 20 轮实测余量 |
| `apps/nini-cli/tests/test_tui_app.py:110` | `default` | L115：assert 'bash' in text | **假红风险** | 会假红：保留登记；新增同类改 wait_until 或附 20 轮实测余量 |
| `apps/nini-cli/tests/test_tui_app.py:131` | `default` | L133：assert 'done' in collapsed | **假红风险** | 会假红：保留登记；新增同类改 wait_until 或附 20 轮实测余量 |
| `apps/nini-cli/tests/test_tui_app.py:141` | `0.08` | L143：assert 'line four' in expanded | **假红风险** | 会假红：保留登记；新增同类改 wait_until 或附 20 轮实测余量 |
| `apps/nini-cli/tests/test_tui_app.py:159` | `default` | L160：assert app.approval.display is True | **假红风险** | 会假红：保留登记；新增同类改 wait_until 或附 20 轮实测余量 |
| `apps/nini-cli/tests/test_tui_app.py:165` | `default` | L166：assert fake.resolved == [('perm_1', 'allow')] | **假红风险** | 会假红：保留登记；新增同类改 wait_until 或附 20 轮实测余量 |
| `apps/nini-cli/tests/test_tui_app.py:193` | `default` | L194：assert app.approval.display is True | **假红风险** | 会假红：保留登记；新增同类改 wait_until 或附 20 轮实测余量 |
| `apps/nini-cli/tests/test_tui_app.py:200` | `default` | L201：assert fake.resolved == [] | **假绿风险** | 会假绿：下一轮按 T1207 改确定性屏障/sentinel；**新增禁止** |
| `apps/nini-cli/tests/test_tui_app.py:215` | `default` | 下个 settle/函数结束前无 assert（仅刷队列） | **合理-无紧随断言** | 保留（仅刷 Textual 消息队列，无紧随断言） |
| `apps/nini-cli/tests/test_tui_app.py:217` | `default` | L218：assert fake.resolved == [('perm_2', 'deny')] | **假红风险** | 会假红：保留登记；新增同类改 wait_until 或附 20 轮实测余量 |
| `apps/nini-cli/tests/test_tui_app.py:238` | `default` | 下个 settle/函数结束前无 assert（仅刷队列） | **合理-无紧随断言** | 保留（仅刷 Textual 消息队列，无紧随断言） |
| `apps/nini-cli/tests/test_tui_app.py:240` | `default` | L241：assert ('perm_3', 'allow') in fake.resolved | **假红风险** | 会假红：保留登记；新增同类改 wait_until 或附 20 轮实测余量 |
| `apps/nini-cli/tests/test_tui_app.py:244` | `default` | L245：assert ('perm_4', 'allow') in fake.resolved | **假红风险** | 会假红：保留登记；新增同类改 wait_until 或附 20 轮实测余量 |
| `apps/nini-cli/tests/test_tui_app.py:254` | `0.25` | L255：assert fake.created == ['New session'] | **假红风险** | 会假红：保留登记；新增同类改 wait_until 或附 20 轮实测余量 |
| `apps/nini-cli/tests/test_tui_app.py:266` | `0.25` | 下个 settle/函数结束前无 assert（仅刷队列） | **合理-无紧随断言** | 保留（仅刷 Textual 消息队列，无紧随断言） |
| `apps/nini-cli/tests/test_tui_app.py:283` | `0.25` | L284：assert toasts and '不在已登记的项目根内' in toasts[0] | **假红风险** | 会假红：保留登记；新增同类改 wait_until 或附 20 轮实测余量 |
| `apps/nini-cli/tests/test_tui_app.py:294` | `0.25` | L295：assert fake.created == ['New session'] | **假红风险** | 会假红：保留登记；新增同类改 wait_until 或附 20 轮实测余量 |
| `apps/nini-cli/tests/test_tui_app.py:308` | `0.2` | L309：assert isinstance(app.screen, SessionsScreen) | **假红风险** | 会假红：保留登记；新增同类改 wait_until 或附 20 轮实测余量 |
| `apps/nini-cli/tests/test_tui_app.py:339` | `0.2` | L340：assert not isinstance(app.screen, CommandPaletteScreen) | **假绿风险** | 会假绿：下一轮按 T1207 改确定性屏障/sentinel；**新增禁止** |
| `apps/nini-cli/tests/test_tui_app.py:368` | `0.2` | L369：assert isinstance(app.screen, FilesScreen) | **假红风险** | 会假红：保留登记；新增同类改 wait_until 或附 20 轮实测余量 |
| `apps/nini-cli/tests/test_tui_app.py:375` | `0.2` | L376：assert 'MCP 管理尚未在 TUI 内实现' in transcript_text(app) | **假红风险** | 会假红：保留登记；新增同类改 wait_until 或附 20 轮实测余量 |
| `apps/nini-cli/tests/test_tui_app.py:385` | `0.2` | L388：assert app.prompt.text == '/wild' | **假红风险** | 会假红：保留登记；新增同类改 wait_until 或附 20 轮实测余量 |
| `apps/nini-cli/tests/test_tui_app.py:399` | `0.15` | L400：assert 'abc' in transcript_text(app) | **假红风险** | 会假红：保留登记；新增同类改 wait_until 或附 20 轮实测余量 |
| `apps/nini-cli/tests/test_tui_app.py:409` | `0.2` | L410：assert app.connection == 'reconnecting' | **假红风险** | 会假红：保留登记；新增同类改 wait_until 或附 20 轮实测余量 |
| `apps/nini-cli/tests/test_tui_app.py:415` | `0.4` | L417：assert 'abcdef' in text | **假红风险** | 会假红：保留登记；新增同类改 wait_until 或附 20 轮实测余量 |
| `apps/nini-cli/tests/test_tui_app.py:426` | `0.15` | L427：assert 'temporary' in transcript_text(app) | **假红风险** | 会假红：保留登记；新增同类改 wait_until 或附 20 轮实测余量 |
| `apps/nini-cli/tests/test_tui_app.py:448` | `0.3` | L450：assert 'rebuilt from snapshot' in text | **假红风险** | 会假红：保留登记；新增同类改 wait_until 或附 20 轮实测余量 |
| `apps/nini-cli/tests/test_tui_app.py:460` | `0.2` | L462：assert text.count('zzdup') == 1 | **假红风险** | 会假红：保留登记；新增同类改 wait_until 或附 20 轮实测余量 |
| `apps/nini-cli/tests/test_tui_app.py:483` | `0.15` | L484：assert app.store.turn_running is True | **假红风险** | 会假红：保留登记；新增同类改 wait_until 或附 20 轮实测余量 |
| `apps/nini-cli/tests/test_tui_app.py:487` | `0.2` | L488：assert fake.aborts == ['ses_1'] | **假红风险** | 会假红：保留登记；新增同类改 wait_until 或附 20 轮实测余量 |
| `apps/nini-cli/tests/test_tui_at_complete.py:175` | `0.4` | L176：assert isinstance(app.file_complete, FileCompletePanel) | **假红风险** | 会假红：保留登记；新增同类改 wait_until 或附 20 轮实测余量 |
| `apps/nini-cli/tests/test_tui_at_complete.py:193` | `0.4` | L194：assert app.file_complete.visible | **假红风险** | 会假红：保留登记；新增同类改 wait_until 或附 20 轮实测余量 |
| `apps/nini-cli/tests/test_tui_at_complete.py:196` | `0.1` | L197：assert not app.file_complete.visible | **假绿风险** | 会假绿：下一轮按 T1207 改确定性屏障/sentinel；**新增禁止** |
| `apps/nini-cli/tests/test_tui_at_complete.py:204` | `0.5` | L205：assert app.file_complete.visible | **假红风险** | 会假红：保留登记；新增同类改 wait_until 或附 20 轮实测余量 |
| `apps/nini-cli/tests/test_tui_at_complete.py:215` | `0.4` | L216：assert app.file_complete.visible | **假红风险** | 会假红：保留登记；新增同类改 wait_until 或附 20 轮实测余量 |
| `apps/nini-cli/tests/test_tui_at_complete.py:224` | `0.3` | L225：assert not app.file_complete.visible | **假绿风险** | 会假绿：下一轮按 T1207 改确定性屏障/sentinel；**新增禁止** |
| `apps/nini-cli/tests/test_tui_at_complete.py:231` | `0.2` | L232：assert fake.prompts and fake.prompts[0][1].startswith('@') | **假红风险** | 会假红：保留登记；新增同类改 wait_until 或附 20 轮实测余量 |
| `apps/nini-cli/tests/test_tui_at_complete.py:240` | `0.4` | L241：assert app.file_complete.visible | **假红风险** | 会假红：保留登记；新增同类改 wait_until 或附 20 轮实测余量 |
| `apps/nini-cli/tests/test_tui_at_complete.py:249` | `0.4` | L250：assert app.prompt.text.startswith('@src') | **假红风险** | 会假红：保留登记；新增同类改 wait_until 或附 20 轮实测余量 |
| `apps/nini-cli/tests/test_tui_at_complete.py:255` | `0.1` | L256：assert app.prompt.text.endswith('/') | **假红风险** | 会假红：保留登记；新增同类改 wait_until 或附 20 轮实测余量 |
| `apps/nini-cli/tests/test_tui_at_complete.py:265` | `0.5` | L266：assert not app.file_complete.visible | **假绿风险** | 会假绿：下一轮按 T1207 改确定性屏障/sentinel；**新增禁止** |
| `apps/nini-cli/tests/test_tui_at_complete.py:297` | `default` | L298：assert app.prompt.text == '' | **假绿风险** | 会假绿：下一轮按 T1207 改确定性屏障/sentinel；**新增禁止** |
| `apps/nini-cli/tests/test_tui_at_complete.py:302` | `default` | L303：assert '内嵌终端尚未实现' in app.transcript.visible_text(20) | **假红风险** | 会假红：保留登记；新增同类改 wait_until 或附 20 轮实测余量 |
| `apps/nini-cli/tests/test_tui_at_complete.py:307` | `0.2` | L310：assert isinstance(app.screen, HelpScreen) | **假红风险** | 会假红：保留登记；新增同类改 wait_until 或附 20 轮实测余量 |
| `apps/nini-cli/tests/test_tui_at_complete.py:312` | `0.1` | 下个 settle/函数结束前无 assert（仅刷队列） | **合理-无紧随断言** | 保留（仅刷 Textual 消息队列，无紧随断言） |
| `apps/nini-cli/tests/test_tui_block_render.py:90` | `default` | L93：assert len(fold) == 1, text | **假红风险** | 会假红：保留登记；新增同类改 wait_until 或附 20 轮实测余量 |
| `apps/nini-cli/tests/test_tui_block_render.py:105` | `default` | 下个 settle/函数结束前无 assert（仅刷队列） | **合理-无紧随断言** | 保留（仅刷 Textual 消息队列，无紧随断言） |
| `apps/nini-cli/tests/test_tui_block_render.py:107` | `0.1` | L109：assert 'pnpm test' in text and 'pnpm build' in text | **假红风险** | 会假红：保留登记；新增同类改 wait_until 或附 20 轮实测余量 |
| `apps/nini-cli/tests/test_tui_block_render.py:130` | `default` | L132：assert '✕ 失败 · http_error' in text | **假红风险** | 会假红：保留登记；新增同类改 wait_until 或附 20 轮实测余量 |
| `apps/nini-cli/tests/test_tui_block_render.py:158` | `default` | L160：assert '∅ 空响应' in text | **假红风险** | 会假红：保留登记；新增同类改 wait_until 或附 20 轮实测余量 |
| `apps/nini-cli/tests/test_tui_block_render.py:181` | `default` | 下个 settle/函数结束前无 assert（仅刷队列） | **合理-无紧随断言** | 保留（仅刷 Textual 消息队列，无紧随断言） |
| `apps/nini-cli/tests/test_tui_block_render.py:186` | `0.1` | L189：assert blocks[-2:] == ['subagent', 'background'], blocks | **假红风险** | 会假红：保留登记；新增同类改 wait_until 或附 20 轮实测余量 |
| `apps/nini-cli/tests/test_tui_block_render.py:199` | `0.1` | L201：assert 'explore' in expanded and '14 次工具' in expanded | **假红风险** | 会假红：保留登记；新增同类改 wait_until 或附 20 轮实测余量 |
| `apps/nini-cli/tests/test_tui_block_render.py:209` | `default` | 下个 settle/函数结束前无 assert（仅刷队列） | **合理-无紧随断言** | 保留（仅刷 Textual 消息队列，无紧随断言） |
| `apps/nini-cli/tests/test_tui_block_render.py:212` | `0.1` | L214：assert text.count('↳ 已自动继续 ×2') == 1, text | **假红风险** | 会假红：保留登记；新增同类改 wait_until 或附 20 轮实测余量 |
| `apps/nini-cli/tests/test_tui_block_render.py:222` | `default` | 下个 settle/函数结束前无 assert（仅刷队列） | **合理-无紧随断言** | 保留（仅刷 Textual 消息队列，无紧随断言） |
| `apps/nini-cli/tests/test_tui_block_render.py:237` | `0.1` | 下个 settle/函数结束前无 assert（仅刷队列） | **合理-无紧随断言** | 保留（仅刷 Textual 消息队列，无紧随断言） |
| `apps/nini-cli/tests/test_tui_block_render.py:239` | `0.15` | L242：assert '1 次批准' in folded | **假红风险** | 会假红：保留登记；新增同类改 wait_until 或附 20 轮实测余量 |
| `apps/nini-cli/tests/test_tui_block_render.py:245` | `0.1` | L247：assert '✓ ▸ shell' in expanded | **假红风险** | 会假红：保留登记；新增同类改 wait_until 或附 20 轮实测余量 |
| `apps/nini-cli/tests/test_tui_checkpoint.py:136` | `0.15` | L139：assert '↳ 已自动继续 ×1' in text | **假红风险** | 会假红：保留登记；新增同类改 wait_until 或附 20 轮实测余量 |
| `apps/nini-cli/tests/test_tui_checkpoint.py:144` | `0.15` | L145：assert '↳ 已自动继续 ×2' in transcript_text(app) | **假红风险** | 会假红：保留登记；新增同类改 wait_until 或附 20 轮实测余量 |
| `apps/nini-cli/tests/test_tui_checkpoint.py:154` | `0.15` | L155：assert '↳' not in transcript_text(app) | **假绿风险** | 会假绿：下一轮按 T1207 改确定性屏障/sentinel；**新增禁止** |
| `apps/nini-cli/tests/test_tui_checkpoint.py:170` | `0.2` | L172：assert app.store.turn_state == 'checkpoint_exhausted' | **假红风险** | 会假红：保留登记；新增同类改 wait_until 或附 20 轮实测余量 |
| `apps/nini-cli/tests/test_tui_checkpoint.py:183` | `0.3` | L185：assert fake.prompts[-1] == (SESSION, '继续') | **假红风险** | 会假红：保留登记；新增同类改 wait_until 或附 20 轮实测余量 |
| `apps/nini-cli/tests/test_tui_checkpoint.py:197` | `0.2` | L198：assert app.store.is_checkpoint_exhausted() is True | **假红风险** | 会假红：保留登记；新增同类改 wait_until 或附 20 轮实测余量 |
| `apps/nini-cli/tests/test_tui_checkpoint.py:212` | `0.2` | L213：assert app.store.is_checkpoint_exhausted() is False | **假红风险** | 会假红：保留登记；新增同类改 wait_until 或附 20 轮实测余量 |
| `apps/nini-cli/tests/test_tui_checkpoint.py:237` | `0.2` | L240：assert app.store.turn_budget_hit == 'tokens' | **假红风险** | 会假红：保留登记；新增同类改 wait_until 或附 20 轮实测余量 |
| `apps/nini-cli/tests/test_tui_checkpoint.py:263` | `0.2` | L266：assert app.store.turn_budget_hit == 'seconds' | **假红风险** | 会假红：保留登记；新增同类改 wait_until 或附 20 轮实测余量 |
| `apps/nini-cli/tests/test_tui_checkpoint.py:278` | `0.2` | L281：assert '已连续自动继续' not in status | **假绿风险** | 会假绿：下一轮按 T1207 改确定性屏障/sentinel；**新增禁止** |
| `apps/nini-cli/tests/test_tui_checkpoint.py:293` | `0.2` | L294：assert app.store.turn_budget_hit == '' | **假绿风险** | 会假绿：下一轮按 T1207 改确定性屏障/sentinel；**新增禁止** |
| `apps/nini-cli/tests/test_tui_chrome.py:288` | `0.12` | 下个 settle/函数结束前无 assert（仅刷队列） | **合理-无紧随断言** | 保留（仅刷 Textual 消息队列，无紧随断言） |
| `apps/nini-cli/tests/test_tui_chrome.py:290` | `0.15` | L292：assert queue.visible | **假红风险** | 会假红：保留登记；新增同类改 wait_until 或附 20 轮实测余量 |
| `apps/nini-cli/tests/test_tui_compact.py:100` | `0.25` | L102：assert fake.compact_calls == [('ses_1', 6)] | **假红风险** | 会假红：保留登记；新增同类改 wait_until 或附 20 轮实测余量 |
| `apps/nini-cli/tests/test_tui_compact.py:111` | `0.2` | L112：assert fake.compact_calls == [('ses_1', 12)] | **假红风险** | 会假红：保留登记；新增同类改 wait_until 或附 20 轮实测余量 |
| `apps/nini-cli/tests/test_tui_compact.py:116` | `0.2` | L117：assert fake.compact_calls == [], '非法参数不发请求' | **假绿风险** | 会假绿：下一轮按 T1207 改确定性屏障/sentinel；**新增禁止** |
| `apps/nini-cli/tests/test_tui_compact.py:130` | `0.15` | L132：assert fake.compact_calls == [('ses_1', 8)] | **假红风险** | 会假红：保留登记；新增同类改 wait_until 或附 20 轮实测余量 |
| `apps/nini-cli/tests/test_tui_compact.py:139` | `0.25` | L140：assert not app.prompt_notice.visible, '结果出来后那行就收掉' | **假绿风险** | 会假绿：下一轮按 T1207 改确定性屏障/sentinel；**新增禁止** |
| `apps/nini-cli/tests/test_tui_compact.py:168` | `0.2` | L169：assert fake.prompts == [] | **假绿风险** | 会假绿：下一轮按 T1207 改确定性屏障/sentinel；**新增禁止** |
| `apps/nini-cli/tests/test_tui_compact.py:179` | `0.2` | L181：assert fake.compact_calls == [], '回合进行中不上线路' | **假绿风险** | 会假绿：下一轮按 T1207 改确定性屏障/sentinel；**新增禁止** |
| `apps/nini-cli/tests/test_tui_compact.py:189` | `0.2` | L190：assert bare.compact_calls == [] | **假绿风险** | 会假绿：下一轮按 T1207 改确定性屏障/sentinel；**新增禁止** |
| `apps/nini-cli/tests/test_tui_compact.py:197` | `0.2` | L198：assert no_seam.compact_calls == [] | **假绿风险** | 会假绿：下一轮按 T1207 改确定性屏障/sentinel；**新增禁止** |
| `apps/nini-cli/tests/test_tui_compact.py:214` | `0.2` | L215：assert app.file_complete.visible | **假红风险** | 会假红：保留登记；新增同类改 wait_until 或附 20 轮实测余量 |
| `apps/nini-cli/tests/test_tui_completion.py:190` | `0.15` | L191：assert app.file_complete.visible | **假红风险** | 会假红：保留登记；新增同类改 wait_until 或附 20 轮实测余量 |
| `apps/nini-cli/tests/test_tui_completion.py:204` | `0.15` | L205：assert app.file_complete.visible | **假红风险** | 会假红：保留登记；新增同类改 wait_until 或附 20 轮实测余量 |
| `apps/nini-cli/tests/test_tui_completion.py:209` | `0.1` | L210：assert app.prompt.text == '/model ' | **假红风险** | 会假红：保留登记；新增同类改 wait_until 或附 20 轮实测余量 |
| `apps/nini-cli/tests/test_tui_completion.py:214` | `0.3` | L217：assert isinstance(app.screen, ModelsScreen) | **假红风险** | 会假红：保留登记；新增同类改 wait_until 或附 20 轮实测余量 |
| `apps/nini-cli/tests/test_tui_completion.py:219` | `0.1` | 下个 settle/函数结束前无 assert（仅刷队列） | **合理-无紧随断言** | 保留（仅刷 Textual 消息队列，无紧随断言） |
| `apps/nini-cli/tests/test_tui_completion.py:226` | `0.15` | L230：assert first is not None and second is not None | **假红风险** | 会假红：保留登记；新增同类改 wait_until 或附 20 轮实测余量 |
| `apps/nini-cli/tests/test_tui_completion.py:240` | `0.15` | L241：assert app.file_complete.visible | **假红风险** | 会假红：保留登记；新增同类改 wait_until 或附 20 轮实测余量 |
| `apps/nini-cli/tests/test_tui_completion.py:243` | `0.1` | L244：assert not app.file_complete.visible | **假绿风险** | 会假绿：下一轮按 T1207 改确定性屏障/sentinel；**新增禁止** |
| `apps/nini-cli/tests/test_tui_completion.py:253` | `0.15` | 下个 settle/函数结束前无 assert（仅刷队列） | **合理-无紧随断言** | 保留（仅刷 Textual 消息队列，无紧随断言） |
| `apps/nini-cli/tests/test_tui_completion.py:255` | `0.2` | L256：assert app.prompt.text == '/wild' | **假红风险** | 会假红：保留登记；新增同类改 wait_until 或附 20 轮实测余量 |
| `apps/nini-cli/tests/test_tui_completion.py:270` | `0.4` | L271：assert app.file_complete.visible | **假红风险** | 会假红：保留登记；新增同类改 wait_until 或附 20 轮实测余量 |
| `apps/nini-cli/tests/test_tui_completion.py:279` | `0.2` | L280：assert app.prompt.text == '@skill:skill-runner ' | **假红风险** | 会假红：保留登记；新增同类改 wait_until 或附 20 轮实测余量 |
| `apps/nini-cli/tests/test_tui_completion.py:288` | `0.4` | L289：assert app.file_complete.visible | **假红风险** | 会假红：保留登记；新增同类改 wait_until 或附 20 轮实测余量 |
| `apps/nini-cli/tests/test_tui_completion.py:293` | `0.2` | L294：assert app.prompt.text.startswith('@src') | **假红风险** | 会假红：保留登记；新增同类改 wait_until 或附 20 轮实测余量 |
| `apps/nini-cli/tests/test_tui_completion.py:302` | `0.4` | L303：assert app.file_complete.visible | **假红风险** | 会假红：保留登记；新增同类改 wait_until 或附 20 轮实测余量 |
| `apps/nini-cli/tests/test_tui_completion.py:333` | `0.4` | L334：assert fake.skill_calls == 1 | **假红风险** | 会假红：保留登记；新增同类改 wait_until 或附 20 轮实测余量 |
| `apps/nini-cli/tests/test_tui_completion.py:341` | `0.4` | L342：assert app.file_complete.visible | **假红风险** | 会假红：保留登记；新增同类改 wait_until 或附 20 轮实测余量 |
| `apps/nini-cli/tests/test_tui_completion.py:344` | `0.3` | L345：assert not app.file_complete.visible | **假绿风险** | 会假绿：下一轮按 T1207 改确定性屏障/sentinel；**新增禁止** |
| `apps/nini-cli/tests/test_tui_completion.py:355` | `0.3` | L356：assert not app.file_complete.visible | **假绿风险** | 会假绿：下一轮按 T1207 改确定性屏障/sentinel；**新增禁止** |
| `apps/nini-cli/tests/test_tui_completion.py:358` | `0.3` | L359：assert app.file_complete.visible | **假红风险** | 会假红：保留登记；新增同类改 wait_until 或附 20 轮实测余量 |
| `apps/nini-cli/tests/test_tui_completion.py:368` | `0.1` | 下个 settle/函数结束前无 assert（仅刷队列） | **合理-无紧随断言** | 保留（仅刷 Textual 消息队列，无紧随断言） |
| `apps/nini-cli/tests/test_tui_completion.py:370` | `0.4` | L371：assert fake.shells == [('echo hi', '/tmp/nini-ws')] | **假红风险** | 会假红：保留登记；新增同类改 wait_until 或附 20 轮实测余量 |
| `apps/nini-cli/tests/test_tui_completion.py:390` | `0.1` | 下个 settle/函数结束前无 assert（仅刷队列） | **合理-无紧随断言** | 保留（仅刷 Textual 消息队列，无紧随断言） |
| `apps/nini-cli/tests/test_tui_completion.py:392` | `0.4` | L400：assert system, app.store.messages | **假红风险** | 会假红：保留登记；新增同类改 wait_until 或附 20 轮实测余量 |
| `apps/nini-cli/tests/test_tui_completion.py:418` | `0.3` | L420：assert memory.read_text(encoding='utf-8').splitlines() == ['测试结论'] | **假红风险** | 会假红：保留登记；新增同类改 wait_until 或附 20 轮实测余量 |
| `apps/nini-cli/tests/test_tui_completion.py:431` | `0.2` | 下个 settle/函数结束前无 assert（仅刷队列） | **合理-无紧随断言** | 保留（仅刷 Textual 消息队列，无紧随断言） |
| `apps/nini-cli/tests/test_tui_completion.py:433` | `0.2` | L436：assert isinstance(app.screen, HistorySearchScreen) | **假红风险** | 会假红：保留登记；新增同类改 wait_until 或附 20 轮实测余量 |
| `apps/nini-cli/tests/test_tui_completion.py:438` | `0.2` | L439：assert app.prompt.text == 'remember me' | **假红风险** | 会假红：保留登记；新增同类改 wait_until 或附 20 轮实测余量 |
| `apps/nini-cli/tests/test_tui_completion.py:447` | `0.3` | L450：assert isinstance(app.screen, FilesScreen) | **假红风险** | 会假红：保留登记；新增同类改 wait_until 或附 20 轮实测余量 |
| `apps/nini-cli/tests/test_tui_completion.py:452` | `0.1` | 下个 settle/函数结束前无 assert（仅刷队列） | **合理-无紧随断言** | 保留（仅刷 Textual 消息队列，无紧随断言） |
| `apps/nini-cli/tests/test_tui_completion.py:459` | `0.3` | L460：assert '导入' in transcript_text(app) | **假红风险** | 会假红：保留登记；新增同类改 wait_until 或附 20 轮实测余量 |
| `apps/nini-cli/tests/test_tui_completion.py:498` | `0.4` | L499：assert app.file_complete.visible | **假红风险** | 会假红：保留登记；新增同类改 wait_until 或附 20 轮实测余量 |
| `apps/nini-cli/tests/test_tui_keymap.py:482` | `0.25` | L483：assert fake.created == ['New session'] | **假红风险** | 会假红：保留登记；新增同类改 wait_until 或附 20 轮实测余量 |
| `apps/nini-cli/tests/test_tui_keymap.py:569` | `0.25` | L570：assert fake.created == ['New session'] | **假红风险** | 会假红：保留登记；新增同类改 wait_until 或附 20 轮实测余量 |
| `apps/nini-cli/tests/test_tui_keymap.py:591` | `0.2` | L592：assert fake.created == [] | **假绿风险** | 会假绿：下一轮按 T1207 改确定性屏障/sentinel；**新增禁止** |
| `apps/nini-cli/tests/test_tui_keymap.py:607` | `0.3` | L608：assert app.store.active_session == 'ses_2' | **假红风险** | 会假红：保留登记；新增同类改 wait_until 或附 20 轮实测余量 |
| `apps/nini-cli/tests/test_tui_keymap.py:616` | `0.3` | L617：assert app.store.active_session == 'ses_2' | **假红风险** | 会假红：保留登记；新增同类改 wait_until 或附 20 轮实测余量 |
| `apps/nini-cli/tests/test_tui_keymap.py:624` | `0.3` | L625：assert app.store.active_session == 'ses_2' | **假红风险** | 会假红：保留登记；新增同类改 wait_until 或附 20 轮实测余量 |
| `apps/nini-cli/tests/test_tui_keymap.py:627` | `0.3` | L628：assert app.store.active_session == 'ses_1' | **假红风险** | 会假红：保留登记；新增同类改 wait_until 或附 20 轮实测余量 |
| `apps/nini-cli/tests/test_tui_keymap.py:652` | `0.3` | L653：assert fake.deleted == ['ses_1'] | **假红风险** | 会假红：保留登记；新增同类改 wait_until 或附 20 轮实测余量 |
| `apps/nini-cli/tests/test_tui_keymap.py:680` | `0.2` | L681：assert app.store.active is not None | **假红风险** | 会假红：保留登记；新增同类改 wait_until 或附 20 轮实测余量 |
| `apps/nini-cli/tests/test_tui_keymap.py:697` | `0.2` | L698：assert app.store.default_model == 'gpt-mini' | **假红风险** | 会假红：保留登记；新增同类改 wait_until 或附 20 轮实测余量 |
| `apps/nini-cli/tests/test_tui_keymap.py:701` | `0.25` | L702：assert fake.created_models == ['gpt-mini'] | **假红风险** | 会假红：保留登记；新增同类改 wait_until 或附 20 轮实测余量 |
| `apps/nini-cli/tests/test_tui_keymap.py:735` | `0.2` | 下个 settle/函数结束前无 assert（仅刷队列） | **合理-无紧随断言** | 保留（仅刷 Textual 消息队列，无紧随断言） |
| `apps/nini-cli/tests/test_tui_keymap.py:766` | `0.15` | L767：assert fake.prompts == [('ses_1', 'a\nb\nc')] | **假红风险** | 会假红：保留登记；新增同类改 wait_until 或附 20 轮实测余量 |
| `apps/nini-cli/tests/test_tui_keymap.py:782` | `0.4` | L783：assert app.prompt.text == 'edited via editor' | **假红风险** | 会假红：保留登记；新增同类改 wait_until 或附 20 轮实测余量 |
| `apps/nini-cli/tests/test_tui_keymap.py:794` | `0.15` | L795：assert len(app._notifications) == before + 1 | **假红风险** | 会假红：保留登记；新增同类改 wait_until 或附 20 轮实测余量 |
| `apps/nini-cli/tests/test_tui_keymap.py:824` | `0.15` | L825：assert app.store.turn_running | **假红风险** | 会假红：保留登记；新增同类改 wait_until 或附 20 轮实测余量 |
| `apps/nini-cli/tests/test_tui_keymap.py:827` | `0.2` | L828：assert fake.aborts == ['ses_1'] | **假红风险** | 会假红：保留登记；新增同类改 wait_until 或附 20 轮实测余量 |
| `apps/nini-cli/tests/test_tui_keymap.py:839` | `0.1` | L840：assert copied and 'ready when you are' in copied[0] | **假红风险** | 会假红：保留登记；新增同类改 wait_until 或附 20 轮实测余量 |
| `apps/nini-cli/tests/test_tui_keymap.py:849` | `0.1` | L850：assert len(app._notifications) == before + 1 | **假红风险** | 会假红：保留登记；新增同类改 wait_until 或附 20 轮实测余量 |
| `apps/nini-cli/tests/test_tui_keymap.py:873` | `0.1` | 下个 settle/函数结束前无 assert（仅刷队列） | **合理-无紧随断言** | 保留（仅刷 Textual 消息队列，无紧随断言） |
| `apps/nini-cli/tests/test_tui_keymap.py:876` | `0.1` | L877：assert len(app._notifications) == before + 2 | **假红风险** | 会假红：保留登记；新增同类改 wait_until 或附 20 轮实测余量 |
| `apps/nini-cli/tests/test_tui_lazy_load.py:133` | `default` | L134：assert app.store.active_session == 's1' | **假红风险** | 会假红：保留登记；新增同类改 wait_until 或附 20 轮实测余量 |
| `apps/nini-cli/tests/test_tui_lazy_load.py:458` | `0.3` | L459：assert app.store.active_session == 's1' | **假红风险** | 会假红：保留登记；新增同类改 wait_until 或附 20 轮实测余量 |
| `apps/nini-cli/tests/test_tui_markdown.py:247` | `0.08` | L249：assert '▾ thinking' in expanded | **假红风险** | 会假红：保留登记；新增同类改 wait_until 或附 20 轮实测余量 |
| `apps/nini-cli/tests/test_tui_markdown.py:312` | `default` | L318：assert '│ ▸ bash · running' not in text | **假绿风险** | 会假绿：下一轮按 T1207 改确定性屏障/sentinel；**新增禁止** |
| `apps/nini-cli/tests/test_tui_markdown.py:443` | `0.25` | L444：assert app.store.active_session == 'ses_2' | **假红风险** | 会假红：保留登记；新增同类改 wait_until 或附 20 轮实测余量 |
| `apps/nini-cli/tests/test_tui_motion.py:131` | `0.12` | L142：assert motion.frame(0) in first and '1 进行中' in first | **假红风险** | 会假红：保留登记；新增同类改 wait_until 或附 20 轮实测余量 |
| `apps/nini-cli/tests/test_tui_motion.py:153` | `0.12` | L159：assert motion.STATIC in text | **假红风险** | 会假红：保留登记；新增同类改 wait_until 或附 20 轮实测余量 |
| `apps/nini-cli/tests/test_tui_motion.py:169` | `0.12` | L170：assert app.transcript.has_live_markers() is True | **假红风险** | 会假红：保留登记；新增同类改 wait_until 或附 20 轮实测余量 |
| `apps/nini-cli/tests/test_tui_motion.py:189` | `0.12` | L190：assert app.transcript.has_live_markers() is False | **假红风险** | 会假红：保留登记；新增同类改 wait_until 或附 20 轮实测余量 |
| `apps/nini-cli/tests/test_tui_project_picker.py:90` | `0.25` | 下个 settle/函数结束前无 assert（仅刷队列） | **合理-无紧随断言** | 保留（仅刷 Textual 消息队列，无紧随断言） |
| `apps/nini-cli/tests/test_tui_project_picker.py:97` | `0.25` | 下个 settle/函数结束前无 assert（仅刷队列） | **合理-无紧随断言** | 保留（仅刷 Textual 消息队列，无紧随断言） |
| `apps/nini-cli/tests/test_tui_project_picker.py:141` | `0.25` | L143：assert client.pinned[-1] == ('ses_6a44f17c0000_0', True) | **假红风险** | 会假红：保留登记；新增同类改 wait_until 或附 20 轮实测余量 |
| `apps/nini-cli/tests/test_tui_project_picker.py:183` | `0.3` | L185：assert app.project_filter_id() == '6a44f17c0000' | **假红风险** | 会假红：保留登记；新增同类改 wait_until 或附 20 轮实测余量 |
| `apps/nini-cli/tests/test_tui_projects.py:68` | `0.2` | 下个 settle/函数结束前无 assert（仅刷队列） | **合理-无紧随断言** | 保留（仅刷 Textual 消息队列，无紧随断言） |
| `apps/nini-cli/tests/test_tui_projects.py:235` | `0.25` | L236：assert client.created_cwds[-1] == '/Users/me/web' | **假红风险** | 会假红：保留登记；新增同类改 wait_until 或附 20 轮实测余量 |
| `apps/nini-cli/tests/test_tui_projects.py:276` | `0.25` | L278：assert isinstance(screen, SessionsScreen) | **假红风险** | 会假红：保留登记；新增同类改 wait_until 或附 20 轮实测余量 |
| `apps/nini-cli/tests/test_tui_projects.py:330` | `0.2` | L332：assert isinstance(screen, SessionsScreen) | **假红风险** | 会假红：保留登记；新增同类改 wait_until 或附 20 轮实测余量 |
| `apps/nini-cli/tests/test_tui_projects.py:355` | `0.25` | L357：assert isinstance(screen, SessionsScreen) | **假红风险** | 会假红：保留登记；新增同类改 wait_until 或附 20 轮实测余量 |
| `apps/nini-cli/tests/test_tui_projects.py:360` | `0.35` | L363：assert app.project_filter_id() == '0b12cd340000' | **假红风险** | 会假红：保留登记；新增同类改 wait_until 或附 20 轮实测余量 |
| `apps/nini-cli/tests/test_tui_projects.py:381` | `0.25` | L383：assert isinstance(screen, SessionsScreen) | **假红风险** | 会假红：保留登记；新增同类改 wait_until 或附 20 轮实测余量 |
| `apps/nini-cli/tests/test_tui_projects.py:388` | `0.3` | L390：assert app.project_filter_id() == '6a44f17c0000' | **假红风险** | 会假红：保留登记；新增同类改 wait_until 或附 20 轮实测余量 |
| `apps/nini-cli/tests/test_tui_projects.py:415` | `0.25` | L417：assert isinstance(screen, SessionsScreen) | **假红风险** | 会假红：保留登记；新增同类改 wait_until 或附 20 轮实测余量 |
| `apps/nini-cli/tests/test_tui_projects.py:420` | `0.35` | L422：assert app.project_filter_id() is None | **假绿风险** | 会假绿：下一轮按 T1207 改确定性屏障/sentinel；**新增禁止** |
| `apps/nini-cli/tests/test_tui_questions.py:106` | `0.12` | 下个 settle/函数结束前无 assert（仅刷队列） | **合理-无紧随断言** | 保留（仅刷 Textual 消息队列，无紧随断言） |
| `apps/nini-cli/tests/test_tui_questions.py:135` | `0.15` | L137：assert fake.answered == [('qst_1', [['Staging (Recommended)']])] | **假红风险** | 会假红：保留登记；新增同类改 wait_until 或附 20 轮实测余量 |
| `apps/nini-cli/tests/test_tui_questions.py:149` | `0.1` | L150：assert fake.answered == [] | **假绿风险** | 会假绿：下一轮按 T1207 改确定性屏障/sentinel；**新增禁止** |
| `apps/nini-cli/tests/test_tui_questions.py:155` | `0.15` | L157：assert fake.answered == [('qst_m', [['Tests', 'Lint']])] | **假红风险** | 会假红：保留登记；新增同类改 wait_until 或附 20 轮实测余量 |
| `apps/nini-cli/tests/test_tui_questions.py:166` | `0.1` | L168：assert editor.display is True and editor.has_focus | **假红风险** | 会假红：保留登记；新增同类改 wait_until 或附 20 轮实测余量 |
| `apps/nini-cli/tests/test_tui_questions.py:172` | `0.15` | L174：assert fake.answered == [('qst_1', [['nightly']])] | **假红风险** | 会假红：保留登记；新增同类改 wait_until 或附 20 轮实测余量 |
| `apps/nini-cli/tests/test_tui_questions.py:184` | `0.1` | L186：assert fake.answered == [] | **假绿风险** | 会假绿：下一轮按 T1207 改确定性屏障/sentinel；**新增禁止** |
| `apps/nini-cli/tests/test_tui_questions.py:192` | `0.1` | L193：assert bar.collapsed is False | **假红风险** | 会假红：保留登记；新增同类改 wait_until 或附 20 轮实测余量 |
| `apps/nini-cli/tests/test_tui_questions.py:197` | `0.15` | L198：assert fake.answered == [('qst_1', [['Production']])] | **假红风险** | 会假红：保留登记；新增同类改 wait_until 或附 20 轮实测余量 |
| `apps/nini-cli/tests/test_tui_questions.py:238` | `0.15` | L240：assert '(2/2)' in bar.plain_text | **假红风险** | 会假红：保留登记；新增同类改 wait_until 或附 20 轮实测余量 |
| `apps/nini-cli/tests/test_tui_questions.py:244` | `0.15` | L245：assert fake.answered == [('qst_a', [['A']]), ('qst_b', [['B']])] | **假红风险** | 会假红：保留登记；新增同类改 wait_until 或附 20 轮实测余量 |
| `apps/nini-cli/tests/test_tui_questions.py:256` | `0.1` | L257：assert 'second?' in bar.plain_text | **假红风险** | 会假红：保留登记；新增同类改 wait_until 或附 20 轮实测余量 |
| `apps/nini-cli/tests/test_tui_questions.py:260` | `0.1` | L261：assert fake.answered == [] | **假绿风险** | 会假绿：下一轮按 T1207 改确定性屏障/sentinel；**新增禁止** |
| `apps/nini-cli/tests/test_tui_questions.py:264` | `0.1` | L265：assert '确认答案' in bar.plain_text | **假红风险** | 会假红：保留登记；新增同类改 wait_until 或附 20 轮实测余量 |
| `apps/nini-cli/tests/test_tui_questions.py:269` | `0.15` | L270：assert fake.answered == [('qst_two', [['A'], ['C']])] | **假红风险** | 会假红：保留登记；新增同类改 wait_until 或附 20 轮实测余量 |
| `apps/nini-cli/tests/test_tui_questions.py:305` | `0.1` | L306：assert bar.editor.display is True | **假红风险** | 会假红：保留登记；新增同类改 wait_until 或附 20 轮实测余量 |
| `apps/nini-cli/tests/test_tui_questions.py:309` | `0.1` | L311：assert bar.card is not None and bar.card.stage == 'pick' | **假红风险** | 会假红：保留登记；新增同类改 wait_until 或附 20 轮实测余量 |
| `apps/nini-cli/tests/test_tui_questions.py:323` | `0.1` | L324：assert app.store.turn_running is True | **假红风险** | 会假红：保留登记；新增同类改 wait_until 或附 20 轮实测余量 |
| `apps/nini-cli/tests/test_tui_questions.py:329` | `0.1` | L330：assert fake.aborts == [] | **假绿风险** | 会假绿：下一轮按 T1207 改确定性屏障/sentinel；**新增禁止** |
| `apps/nini-cli/tests/test_tui_questions.py:334` | `0.15` | L335：assert fake.aborts == ['ses_1'] | **假红风险** | 会假红：保留登记；新增同类改 wait_until 或附 20 轮实测余量 |
| `apps/nini-cli/tests/test_tui_questions.py:383` | `0.2` | L385：assert app.question_bar.visible_state is True | **假红风险** | 会假红：保留登记；新增同类改 wait_until 或附 20 轮实测余量 |
| `apps/nini-cli/tests/test_tui_queue.py:53` | `0.1` | L54：assert app.store.turn_running is True | **假红风险** | 会假红：保留登记；新增同类改 wait_until 或附 20 轮实测余量 |
| `apps/nini-cli/tests/test_tui_queue.py:66` | `0.12` | L69：assert fake.prompts == [('ses_1', 'the first question')] | **假红风险** | 会假红：保留登记；新增同类改 wait_until 或附 20 轮实测余量 |
| `apps/nini-cli/tests/test_tui_queue.py:90` | `0.1` | 下个 settle/函数结束前无 assert（仅刷队列） | **合理-无紧随断言** | 保留（仅刷 Textual 消息队列，无紧随断言） |
| `apps/nini-cli/tests/test_tui_queue.py:92` | `0.12` | L94：assert '#1' in panel and '#2' in panel | **假红风险** | 会假红：保留登记；新增同类改 wait_until 或附 20 轮实测余量 |
| `apps/nini-cli/tests/test_tui_queue.py:106` | `0.12` | L108：assert app.prompt.text == 'please keep me' | **假红风险** | 会假红：保留登记；新增同类改 wait_until 或附 20 轮实测余量 |
| `apps/nini-cli/tests/test_tui_queue.py:120` | `0.12` | L121：assert '#1' in app.queue_panel.plain_text | **假红风险** | 会假红：保留登记；新增同类改 wait_until 或附 20 轮实测余量 |
| `apps/nini-cli/tests/test_tui_queue.py:124` | `0.12` | L125：assert app.queue_panel.visible is False | **假红风险** | 会假红：保留登记；新增同类改 wait_until 或附 20 轮实测余量 |
| `apps/nini-cli/tests/test_tui_queue.py:129` | `0.12` | L130：assert 'queued two' in app.queue_panel.plain_text | **假红风险** | 会假红：保留登记；新增同类改 wait_until 或附 20 轮实测余量 |
| `apps/nini-cli/tests/test_tui_queue.py:137` | `0.12` | L138：assert app.queue_panel.visible is False | **假红风险** | 会假红：保留登记；新增同类改 wait_until 或附 20 轮实测余量 |
| `apps/nini-cli/tests/test_tui_queue.py:146` | `0.12` | L147：assert app.queue_panel.visible is True | **假红风险** | 会假红：保留登记；新增同类改 wait_until 或附 20 轮实测余量 |
| `apps/nini-cli/tests/test_tui_queue.py:151` | `0.2` | L153：assert fake.aborts == ['ses_1'] | **假红风险** | 会假红：保留登记；新增同类改 wait_until 或附 20 轮实测余量 |
| `apps/nini-cli/tests/test_tui_queue.py:174` | `0.15` | L175：assert 'ses_1' in fake.queue_get_calls | **假红风险** | 会假红：保留登记；新增同类改 wait_until 或附 20 轮实测余量 |
| `apps/nini-cli/tests/test_tui_queue.py:191` | `0.15` | L192：assert 'after reconnect' in app.queue_panel.plain_text | **假红风险** | 会假红：保留登记；新增同类改 wait_until 或附 20 轮实测余量 |
| `apps/nini-cli/tests/test_tui_queue.py:202` | `0.15` | L204：assert app.prompt.text == 'retry me' | **假红风险** | 会假红：保留登记；新增同类改 wait_until 或附 20 轮实测余量 |
| `apps/nini-cli/tests/test_tui_queue.py:221` | `0.12` | 下个 settle/函数结束前无 assert（仅刷队列） | **合理-无紧随断言** | 保留（仅刷 Textual 消息队列，无紧随断言） |
| `apps/nini-cli/tests/test_tui_queue.py:223` | `0.12` | L225：assert fake.priority_calls == [('ses_1', 'urgent')] | **假红风险** | 会假红：保留登记；新增同类改 wait_until 或附 20 轮实测余量 |
| `apps/nini-cli/tests/test_tui_queue.py:264` | `0.12` | L265：assert fake.priority_calls == [('ses_1', 'hello')] | **假红风险** | 会假红：保留登记；新增同类改 wait_until 或附 20 轮实测余量 |
| `apps/nini-cli/tests/test_tui_queue.py:284` | `0.1` | L285：assert isinstance(app.screen, QueueScreen) | **假红风险** | 会假红：保留登记；新增同类改 wait_until 或附 20 轮实测余量 |
| `apps/nini-cli/tests/test_tui_queue.py:303` | `0.12` | L304：assert fake.queue_promote_calls == [('ses_1', 'q3')] | **假红风险** | 会假红：保留登记；新增同类改 wait_until 或附 20 轮实测余量 |
| `apps/nini-cli/tests/test_tui_queue.py:311` | `0.12` | L312：assert fake.queue_remove_calls == [('ses_1', 'q3')] | **假红风险** | 会假红：保留登记；新增同类改 wait_until 或附 20 轮实测余量 |
| `apps/nini-cli/tests/test_tui_queue.py:325` | `0.1` | L327：assert isinstance(screen, QueueScreen) | **假红风险** | 会假红：保留登记；新增同类改 wait_until 或附 20 轮实测余量 |
| `apps/nini-cli/tests/test_tui_queue.py:341` | `0.12` | L342：assert [item.queue_id for item in app.store.queue_items('ses_1')] == ['q2', 'q1'] | **假红风险** | 会假红：保留登记；新增同类改 wait_until 或附 20 轮实测余量 |
| `apps/nini-cli/tests/test_tui_queue.py:347` | `0.12` | L348：assert [item.queue_id for item in app.store.queue_items('ses_1')] == ['q1', 'q2'] | **假红风险** | 会假红：保留登记；新增同类改 wait_until 或附 20 轮实测余量 |
| `apps/nini-cli/tests/test_tui_queue.py:357` | `0.1` | L358：assert isinstance(app.screen, QueueScreen) | **假红风险** | 会假红：保留登记；新增同类改 wait_until 或附 20 轮实测余量 |
| `apps/nini-cli/tests/test_tui_queue.py:366` | `0.15` | L367：assert isinstance(app.screen, QueueScreen) | **假红风险** | 会假红：保留登记；新增同类改 wait_until 或附 20 轮实测余量 |
| `apps/nini-cli/tests/test_tui_queue.py:381` | `0.1` | L383：assert isinstance(screen, QueueScreen) | **假红风险** | 会假红：保留登记；新增同类改 wait_until 或附 20 轮实测余量 |
| `apps/nini-cli/tests/test_tui_queue.py:394` | `0.12` | L395：assert 'gone' not in [item.queue_id for item in app.store.queue_items('ses_1')] | **假绿风险** | 会假绿：下一轮按 T1207 改确定性屏障/sentinel；**新增禁止** |
| `apps/nini-cli/tests/test_tui_row_actions.py:108` | `0.3` | 下个 settle/函数结束前无 assert（仅刷队列） | **合理-无紧随断言** | 保留（仅刷 Textual 消息队列，无紧随断言） |
| `apps/nini-cli/tests/test_tui_row_actions.py:297` | `0.1` | L299：assert app.prompt.text == 'dpebug' | **假红风险** | 会假红：保留登记；新增同类改 wait_until 或附 20 轮实测余量 |
| `apps/nini-cli/tests/test_tui_row_actions.py:327` | `0.1` | L329：assert fake.deleted == [] | **假绿风险** | 会假绿：下一轮按 T1207 改确定性屏障/sentinel；**新增禁止** |
| `apps/nini-cli/tests/test_tui_row_actions.py:358` | `0.2` | L360：assert fake.pinned == [('b', True)] | **假红风险** | 会假红：保留登记；新增同类改 wait_until 或附 20 轮实测余量 |
| `apps/nini-cli/tests/test_tui_row_actions.py:372` | `0.2` | L374：assert fake.pinned == [('b', True), ('b', False)] | **假红风险** | 会假红：保留登记；新增同类改 wait_until 或附 20 轮实测余量 |
| `apps/nini-cli/tests/test_tui_row_actions.py:392` | `0.2` | L394：assert fake.pinned == [('a', True)] | **假红风险** | 会假红：保留登记；新增同类改 wait_until 或附 20 轮实测余量 |
| `apps/nini-cli/tests/test_tui_sessions.py:447` | `0.3` | L449：assert client.deleted == [target_id] | **假红风险** | 会假红：保留登记；新增同类改 wait_until 或附 20 轮实测余量 |
| `apps/nini-cli/tests/test_tui_sessions.py:467` | `0.2` | L468：assert len(screen.timeline.rows) == 60 | **假红风险** | 会假红：保留登记；新增同类改 wait_until 或附 20 轮实测余量 |
| `apps/nini-cli/tests/test_tui_sessions.py:483` | `0.2` | L484：assert len(screen.timeline.rows) == 60 | **假红风险** | 会假红：保留登记；新增同类改 wait_until 或附 20 轮实测余量 |
| `apps/nini-cli/tests/test_tui_sessions.py:683` | `0.15` | L685：assert calls == [None] | **假红风险** | 会假红：保留登记；新增同类改 wait_until 或附 20 轮实测余量 |
| `apps/nini-cli/tests/test_tui_shell_background.py:73` | `0.2` | 下个 settle/函数结束前无 assert（仅刷队列） | **合理-无紧随断言** | 保留（仅刷 Textual 消息队列，无紧随断言） |
| `apps/nini-cli/tests/test_tui_shell_background.py:102` | `0.2` | L105：assert 'ready in 300ms' in text | **假红风险** | 会假红：保留登记；新增同类改 wait_until 或附 20 轮实测余量 |
| `apps/nini-cli/tests/test_tui_shell_background.py:156` | `0.3` | L158：assert len(app.store.shell_jobs) == SHELL_JOB_HISTORY | **假红风险** | 会假红：保留登记；新增同类改 wait_until 或附 20 轮实测余量 |
| `apps/nini-cli/tests/test_tui_shell_background.py:176` | `0.3` | L178：assert fake.killed == ['job_1'] | **假红风险** | 会假红：保留登记；新增同类改 wait_until 或附 20 轮实测余量 |
| `apps/nini-cli/tests/test_tui_shell_background.py:200` | `0.3` | L202：assert fake.killed == ['job_1'] | **假红风险** | 会假红：保留登记；新增同类改 wait_until 或附 20 轮实测余量 |
| `apps/nini-cli/tests/test_tui_shell_background.py:218` | `0.3` | L220：assert fake.killed == ['job_2'] | **假红风险** | 会假红：保留登记；新增同类改 wait_until 或附 20 轮实测余量 |
| `apps/nini-cli/tests/test_tui_shell_background.py:234` | `0.3` | 下个 settle/函数结束前无 assert（仅刷队列） | **合理-无紧随断言** | 保留（仅刷 Textual 消息队列，无紧随断言） |
| `apps/nini-cli/tests/test_tui_shell_background.py:237` | `0.3` | L239：assert fake.killed == [] | **假绿风险** | 会假绿：下一轮按 T1207 改确定性屏障/sentinel；**新增禁止** |
| `apps/nini-cli/tests/test_tui_shell_background.py:256` | `0.3` | L259：assert 'socket closed' in text | **假红风险** | 会假红：保留登记；新增同类改 wait_until 或附 20 轮实测余量 |
| `apps/nini-cli/tests/test_tui_sidebar.py:228` | `0.05` | L229：assert len(row_ids(widget, SIDEBAR_CURRENT)) == 5 | **假红风险** | 会假红：保留登记；新增同类改 wait_until 或附 20 轮实测余量 |
| `apps/nini-cli/tests/test_tui_sidebar.py:234` | `0.05` | L235：assert len(row_ids(widget, SIDEBAR_CURRENT)) == 3 | **假红风险** | 会假红：保留登记；新增同类改 wait_until 或附 20 轮实测余量 |
| `apps/nini-cli/tests/test_tui_sidebar.py:248` | `0.25` | L249：assert fake.created == ['New session'] | **假红风险** | 会假红：保留登记；新增同类改 wait_until 或附 20 轮实测余量 |
| `apps/nini-cli/tests/test_tui_sidebar.py:290` | `0.1` | L291：assert app.store.active_session == 'a' | **假红风险** | 会假红：保留登记；新增同类改 wait_until 或附 20 轮实测余量 |
| `apps/nini-cli/tests/test_tui_sidebar.py:330` | `0.2` | L331：assert app.store.active_session == 'c' | **假红风险** | 会假红：保留登记；新增同类改 wait_until 或附 20 轮实测余量 |
| `apps/nini-cli/tests/test_tui_sidebar.py:345` | `0.25` | L346：assert app.store.active_session == 'b' | **假红风险** | 会假红：保留登记；新增同类改 wait_until 或附 20 轮实测余量 |
| `apps/nini-cli/tests/test_tui_sidebar.py:369` | `0.2` | L370：assert fake.pinned == [('a', True)] | **假红风险** | 会假红：保留登记；新增同类改 wait_until 或附 20 轮实测余量 |
| `apps/nini-cli/tests/test_tui_sidebar.py:386` | `0.2` | L387：assert app.store.sessions['a'].pinned is False | **假红风险** | 会假红：保留登记；新增同类改 wait_until 或附 20 轮实测余量 |
| `apps/nini-cli/tests/test_tui_sidebar.py:398` | `0.2` | L399：assert fake.pinned == [('a', True)] | **假红风险** | 会假红：保留登记；新增同类改 wait_until 或附 20 轮实测余量 |
| `apps/nini-cli/tests/test_tui_sidebar.py:402` | `0.2` | L403：assert fake.pinned == [('a', True), ('a', False)] | **假红风险** | 会假红：保留登记；新增同类改 wait_until 或附 20 轮实测余量 |
| `apps/nini-cli/tests/test_tui_sidebar.py:424` | `0.05` | L425：assert row_titles(app.query_one(SessionList)) == ['beta 会话'] | **假红风险** | 会假红：保留登记；新增同类改 wait_until 或附 20 轮实测余量 |
| `apps/nini-cli/tests/test_tui_sidebar.py:429` | `0.05` | L430：assert len(row_titles(app.query_one(SessionList))) == 3 | **假红风险** | 会假红：保留登记；新增同类改 wait_until 或附 20 轮实测余量 |
| `apps/nini-cli/tests/test_tui_sidebar.py:446` | `0.05` | L449：assert older and older[0].title == t('tui.sidebar.searchOlder') | **假红风险** | 会假红：保留登记；新增同类改 wait_until 或附 20 轮实测余量 |
| `apps/nini-cli/tests/test_tui_sidebar.py:458` | `0.05` | L460：assert row_titles(widget) == [] | **假绿风险** | 会假绿：下一轮按 T1207 改确定性屏障/sentinel；**新增禁止** |
| `apps/nini-cli/tests/test_tui_sidebar.py:502` | `0.25` | L503：assert fake.renamed == [('a', '新标题')] | **假红风险** | 会假红：保留登记；新增同类改 wait_until 或附 20 轮实测余量 |
| `apps/nini-cli/tests/test_tui_sidebar.py:518` | `0.2` | L519：assert app.store.sessions['a'].title == '旧标题' | **假红风险** | 会假红：保留登记；新增同类改 wait_until 或附 20 轮实测余量 |
| `apps/nini-cli/tests/test_tui_steer.py:45` | `0.12` | L46：assert app.store.turn_running is True | **假红风险** | 会假红：保留登记；新增同类改 wait_until 或附 20 轮实测余量 |
| `apps/nini-cli/tests/test_tui_steer.py:64` | `0.12` | L67：assert fake.prompt_queue_calls == [('ses_1', 'second question')] | **假红风险** | 会假红：保留登记；新增同类改 wait_until 或附 20 轮实测余量 |
| `apps/nini-cli/tests/test_tui_steer.py:84` | `0.15` | L86：assert fake.prompt_delivery_calls == [('ses_1', 'change of plan', 'steer')] | **假红风险** | 会假红：保留登记；新增同类改 wait_until 或附 20 轮实测余量 |
| `apps/nini-cli/tests/test_tui_steer.py:98` | `0.15` | 下个 settle/函数结束前无 assert（仅刷队列） | **合理-无紧随断言** | 保留（仅刷 Textual 消息队列，无紧随断言） |
| `apps/nini-cli/tests/test_tui_steer.py:112` | `0.15` | L114：assert app.store.steer_chips()[0].state == 'consumed' | **假红风险** | 会假红：保留登记；新增同类改 wait_until 或附 20 轮实测余量 |
| `apps/nini-cli/tests/test_tui_steer.py:125` | `0.15` | 下个 settle/函数结束前无 assert（仅刷队列） | **合理-无紧随断言** | 保留（仅刷 Textual 消息队列，无紧随断言） |
| `apps/nini-cli/tests/test_tui_steer.py:141` | `0.15` | L143：assert app.store.steer_chips()[0].state == 'queued' | **假红风险** | 会假红：保留登记；新增同类改 wait_until 或附 20 轮实测余量 |
| `apps/nini-cli/tests/test_tui_steer.py:152` | `0.15` | 下个 settle/函数结束前无 assert（仅刷队列） | **合理-无紧随断言** | 保留（仅刷 Textual 消息队列，无紧随断言） |
| `apps/nini-cli/tests/test_tui_steer.py:166` | `0.15` | L168：assert app.store.steer_chips()[0].state == 'discarded' | **假红风险** | 会假红：保留登记；新增同类改 wait_until 或附 20 轮实测余量 |
| `apps/nini-cli/tests/test_tui_steer.py:183` | `0.18` | L185：assert fake.prompt_delivery_calls == [('ses_1', 'queue me behind the turn', 'queue')] | **假红风险** | 会假红：保留登记；新增同类改 wait_until 或附 20 轮实测余量 |
| `apps/nini-cli/tests/test_tui_steer.py:207` | `0.2` | L209：assert fake.prompt_delivery_calls[-1] == ('ses_1', 'stop and do this instead', 'break') | **假红风险** | 会假红：保留登记；新增同类改 wait_until 或附 20 轮实测余量 |
| `apps/nini-cli/tests/test_tui_steer.py:227` | `0.2` | L229：assert '已打断 · 回合退场后立即发送（第 1 位）' in transcript(app) | **假红风险** | 会假红：保留登记；新增同类改 wait_until 或附 20 轮实测余量 |
| `apps/nini-cli/tests/test_tui_steer.py:247` | `0.15` | L249：assert '5 条插话已滑出上下文' in transcript(app) | **假红风险** | 会假红：保留登记；新增同类改 wait_until 或附 20 轮实测余量 |
| `apps/nini-cli/tests/test_tui_steer.py:258` | `0.15` | L259：assert len(app.store.steer_chips()) == 1 | **假红风险** | 会假红：保留登记；新增同类改 wait_until 或附 20 轮实测余量 |
| `apps/nini-cli/tests/test_tui_steer.py:264` | `0.12` | L266：assert app.prompt.text == 'edit me again' | **假红风险** | 会假红：保留登记；新增同类改 wait_until 或附 20 轮实测余量 |
| `apps/nini-cli/tests/test_tui_subagents.py:379` | `0.3` | L381：assert app.readonly is True | **假红风险** | 会假红：保留登记；新增同类改 wait_until 或附 20 轮实测余量 |
| `apps/nini-cli/tests/test_tui_subagents.py:395` | `0.3` | L396：assert app.readonly is False | **假红风险** | 会假红：保留登记；新增同类改 wait_until 或附 20 轮实测余量 |
| `apps/nini-cli/tests/test_tui_subagents.py:418` | `0.3` | L419：assert app.readonly is True | **假红风险** | 会假红：保留登记；新增同类改 wait_until 或附 20 轮实测余量 |
| `apps/nini-cli/tests/test_tui_subagents.py:430` | `0.3` | L431：assert app.readonly is True | **假红风险** | 会假红：保留登记；新增同类改 wait_until 或附 20 轮实测余量 |
| `apps/nini-cli/tests/test_tui_subagents.py:446` | `0.3` | L447：assert fake.child_calls == ['ses_root'] | **假红风险** | 会假红：保留登记；新增同类改 wait_until 或附 20 轮实测余量 |
| `apps/nini-cli/tests/test_tui_subagents.py:485` | `0.3` | L486：assert screen._child_error['ses_root'] == 'children failed' | **假红风险** | 会假红：保留登记；新增同类改 wait_until 或附 20 轮实测余量 |
| `apps/nini-cli/tests/test_tui_subagents.py:493` | `0.3` | L494：assert 'ses_root' not in screen._child_error | **假绿风险** | 会假绿：下一轮按 T1207 改确定性屏障/sentinel；**新增禁止** |
| `apps/nini-cli/tests/test_tui_theme_runtime.py:45` | `0.2` | 下个 settle/函数结束前无 assert（仅刷队列） | **合理-无紧随断言** | 保留（仅刷 Textual 消息队列，无紧随断言） |
| `apps/nini-cli/tests/test_tui_theme_runtime.py:220` | `0.2` | L221：assert app.file_complete.visible | **假红风险** | 会假红：保留登记；新增同类改 wait_until 或附 20 轮实测余量 |
| `apps/nini-cli/tests/test_tui_turn_animate.py:266` | `0.15` | L267：assert app.turn_timer_active is True | **假红风险** | 会假红：保留登记；新增同类改 wait_until 或附 20 轮实测余量 |
| `apps/nini-cli/tests/test_tui_turn_animate.py:277` | `0.15` | L278：assert app.turn_timer_active is False | **假红风险** | 会假红：保留登记；新增同类改 wait_until 或附 20 轮实测余量 |
| `apps/nini-cli/tests/test_tui_turn_animate.py:286` | `0.25` | L287：assert app.turn_status.plain_text == '' | **假绿风险** | 会假绿：下一轮按 T1207 改确定性屏障/sentinel；**新增禁止** |
| `apps/nini-cli/tests/test_tui_turn_animate.py:300` | `0.15` | L312：assert first in SPINNER_FRAMES and second in SPINNER_FRAMES | **假红风险** | 会假红：保留登记；新增同类改 wait_until 或附 20 轮实测余量 |
| `apps/nini-cli/tests/test_tui_turn_animate.py:322` | `0.15` | L325：assert BAR_FILLED * 2 + BAR_EMPTY * 4 in text | **假红风险** | 会假红：保留登记；新增同类改 wait_until 或附 20 轮实测余量 |
| `apps/nini-cli/tests/test_tui_turn_animate.py:343` | `0.15` | L344：assert 'esc 中断' in app.turn_status.plain_text | **假红风险** | 会假红：保留登记；新增同类改 wait_until 或附 20 轮实测余量 |
| `apps/nini-cli/tests/test_tui_turn_animate.py:359` | `0.15` | L360：assert 'alt+enter 插队' in app.turn_status.plain_text | **假红风险** | 会假红：保留登记；新增同类改 wait_until 或附 20 轮实测余量 |
| `apps/nini-cli/tests/test_tui_turn_animate.py:369` | `0.12` | 下个 settle/函数结束前无 assert（仅刷队列） | **合理-无紧随断言** | 保留（仅刷 Textual 消息队列，无紧随断言） |
| `apps/nini-cli/tests/test_tui_turn_animate.py:376` | `0.15` | L378：assert '完成' in app.turn_status.plain_text | **假红风险** | 会假红：保留登记；新增同类改 wait_until 或附 20 轮实测余量 |
| `apps/nini-cli/tests/test_tui_turn_animate.py:396` | `0.15` | L409：assert 'bash · 12s' in app.transcript.visible_text(40) | **假红风险** | 会假红：保留登记；新增同类改 wait_until 或附 20 轮实测余量 |
| `apps/nini-cli/tests/test_tui_turn_animate.py:427` | `0.12` | L437：assert 'bash · 12s' in text | **假红风险** | 会假红：保留登记；新增同类改 wait_until 或附 20 轮实测余量 |
| `apps/nini-cli/tests/test_tui_turn_animate.py:462` | `0.12` | 下个 settle/函数结束前无 assert（仅刷队列） | **合理-无紧随断言** | 保留（仅刷 Textual 消息队列，无紧随断言） |
| `apps/nini-cli/tests/test_tui_turn_animate.py:483` | `0.2` | L486：assert 'progress 100%' in text | **假红风险** | 会假红：保留登记；新增同类改 wait_until 或附 20 轮实测余量 |
| `apps/nini-cli/tests/test_tui_turn_animate.py:517` | `0.15` | L522：assert "cat <<'EOF' > notes.md" in text | **假红风险** | 会假红：保留登记；新增同类改 wait_until 或附 20 轮实测余量 |
| `apps/nini-cli/tests/test_tui_turn_animate.py:535` | `0.2` | L538：assert cell_len(app.turn_status.plain_text) <= width | **假红风险** | 会假红：保留登记；新增同类改 wait_until 或附 20 轮实测余量 |
| `apps/nini-cli/tests/test_tui_turn_animate.py:547` | `0.12` | 下个 settle/函数结束前无 assert（仅刷队列） | **合理-无紧随断言** | 保留（仅刷 Textual 消息队列，无紧随断言） |
| `apps/nini-cli/tests/test_tui_turn_animate.py:560` | `0.15` | L561：assert app.turn_status.plain_text.startswith('!') | **假红风险** | 会假红：保留登记；新增同类改 wait_until 或附 20 轮实测余量 |
| `apps/nini-cli/tests/test_tui_turn_status.py:67` | `0.12` | L69：assert '回合进行中' in app.turn_status.plain_text | **假红风险** | 会假红：保留登记；新增同类改 wait_until 或附 20 轮实测余量 |
| `apps/nini-cli/tests/test_tui_turn_status.py:89` | `0.15` | L96：assert '回合进行中' in app.turn_status.plain_text | **假红风险** | 会假红：保留登记；新增同类改 wait_until 或附 20 轮实测余量 |
| `apps/nini-cli/tests/test_tui_turn_status.py:119` | `0.1` | 下个 settle/函数结束前无 assert（仅刷队列） | **合理-无紧随断言** | 保留（仅刷 Textual 消息队列，无紧随断言） |
| `apps/nini-cli/tests/test_tui_turn_status.py:121` | `0.12` | L124：assert '完成' in text | **假红风险** | 会假红：保留登记；新增同类改 wait_until 或附 20 轮实测余量 |
| `apps/nini-cli/tests/test_tui_turn_status.py:146` | `0.1` | 下个 settle/函数结束前无 assert（仅刷队列） | **合理-无紧随断言** | 保留（仅刷 Textual 消息队列，无紧随断言） |
| `apps/nini-cli/tests/test_tui_turn_status.py:148` | `0.12` | L149：assert needle in app.turn_status.plain_text | **假红风险** | 会假红：保留登记；新增同类改 wait_until 或附 20 轮实测余量 |
| `apps/nini-cli/tests/test_tui_turn_status.py:157` | `0.15` | 下个 settle/函数结束前无 assert（仅刷队列） | **合理-无紧随断言** | 保留（仅刷 Textual 消息队列，无紧随断言） |
| `apps/nini-cli/tests/test_tui_turn_status.py:161` | `0.12` | L162：assert app.transcript.total_lines == lines | **假红风险** | 会假红：保留登记；新增同类改 wait_until 或附 20 轮实测余量 |
| `apps/nini-cli/tests/test_tui_turn_status.py:170` | `0.12` | L171：assert app.fade_timer_pending is True | **假红风险** | 会假红：保留登记；新增同类改 wait_until 或附 20 轮实测余量 |
| `apps/nini-cli/tests/test_tui_turn_status.py:186` | `0.05` | L187：assert app.store.turn_state == 'idle' | **假红风险** | 会假红：保留登记；新增同类改 wait_until 或附 20 轮实测余量 |
| `apps/nini-cli/tests/test_tui_turn_status.py:198` | `0.35` | L199：assert app.store.turn_state == 'completed' | **假红风险** | 会假红：保留登记；新增同类改 wait_until 或附 20 轮实测余量 |
| `apps/nini-cli/tests/test_tui_turn_status.py:214` | `0.12` | 下个 settle/函数结束前无 assert（仅刷队列） | **合理-无紧随断言** | 保留（仅刷 Textual 消息队列，无紧随断言） |
| `apps/nini-cli/tests/test_tui_turn_status.py:228` | `0.12` | L232：assert 'bash · done · 1.2s' in transcript | **假红风险** | 会假红：保留登记；新增同类改 wait_until 或附 20 轮实测余量 |
| `apps/nini-cli/tests/test_tui_turn_status.py:239` | `0.1` | 下个 settle/函数结束前无 assert（仅刷队列） | **合理-无紧随断言** | 保留（仅刷 Textual 消息队列，无紧随断言） |
| `apps/nini-cli/tests/test_tui_turn_status.py:242` | `0.2` | L243：assert '已停止' in app.turn_status.plain_text | **假红风险** | 会假红：保留登记；新增同类改 wait_until 或附 20 轮实测余量 |
| `apps/nini-cli/tests/test_turn_status.py:122` | `0.15` | L125：assert '回合进行中' in row | **假红风险** | 会假红：保留登记；新增同类改 wait_until 或附 20 轮实测余量 |
| `apps/nini-cli/tests/test_turn_status.py:152` | `0.12` | L155：assert '回合进行中' in row | **假红风险** | 会假红：保留登记；新增同类改 wait_until 或附 20 轮实测余量 |
| `apps/nini-cli/tests/test_turn_status.py:178` | `0.12` | L179：assert '回合进行中' in app.turn_status.plain_text | **假红风险** | 会假红：保留登记；新增同类改 wait_until 或附 20 轮实测余量 |
| `apps/nini-cli/tests/test_turn_status.py:182` | `0.12` | L184：assert '模型输出中' in row | **假红风险** | 会假红：保留登记；新增同类改 wait_until 或附 20 轮实测余量 |
| `apps/nini-cli/tests/test_turn_status.py:214` | `0.15` | L215：assert '模型输出中' in app.turn_status.plain_text | **假红风险** | 会假红：保留登记；新增同类改 wait_until 或附 20 轮实测余量 |
| `apps/nini-cli/tests/test_turn_status.py:218` | `0.15` | L221：assert row.startswith('✓') | **假红风险** | 会假红：保留登记；新增同类改 wait_until 或附 20 轮实测余量 |
| `apps/nini-cli/tests/test_turn_status.py:235` | `0.15` | L236：assert app.store.turn_phase() == 'streaming' | **假红风险** | 会假红：保留登记；新增同类改 wait_until 或附 20 轮实测余量 |
| `apps/nini-cli/tests/test_turn_status.py:248` | `0.15` | L249：assert app.store.turn_is_running() is True | **假红风险** | 会假红：保留登记；新增同类改 wait_until 或附 20 轮实测余量 |
| `apps/nini-cli/tests/test_turn_status.py:267` | `0.15` | L270：assert '模型输出中' in row | **假红风险** | 会假红：保留登记；新增同类改 wait_until 或附 20 轮实测余量 |
| `apps/nini-cli/tests/test_turn_status.py:315` | `0.15` | L323：assert 'bash · 12s' in card | **假红风险** | 会假红：保留登记；新增同类改 wait_until 或附 20 轮实测余量 |

## 附录 C：本清单不覆盖的东西

- **不覆盖 `scripts/gate.sh`**（T1160/T1163/T1169/T1170 在排队，本卡不碰）。
- **不覆盖以下文件的判据修复**（已归属其它卡，本卡只登记）：
  `test_media_api.py` → T1161，`test_bus.py` → T1171，`test_tui_keymap.py` → T1130，
  `e2e-drawer.mjs` → T1150/T1152。
- **不覆盖性能门的设计**（`test_tui_performance.py`、`loading-budget`、`first-paint`、`test_search_api.py:421`）：
  它们是有意为之的预算，需要的是"固定机器 / 相对基线"，不是删掉。
  （`first-paint` 已由 **T1203** 按这个方向改完：主判据 = 中位数 / 基线 × 系数，尾部只留一条 300ms 的绝对上限。）
