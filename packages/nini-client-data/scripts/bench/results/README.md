# bench 产物

`node scripts/bench/run.mjs` 每次运行写一组文件（`<ISO 时间戳>` 是运行**结束**时刻，可当 run id 用）：

| 文件 | 内容 |
| --- | --- |
| `<ts>-<impl>.json` | 单个实现：语料指纹、每指标的 n/p50/p95/p99/max/mean/阈值/是否达标、种子写入明细、hydrate、索引探针 |
| `<ts>-all.json` | 全部实现的合集 + `envelope`（node / sqlite 版本、`ENABLE_FTS5`、cpu/内存、swap 与 Pageouts 增量、`src/` 指纹、是否有效） |
| `<ts>-report.md` | 那次运行的完整 markdown 报告（与 stdout 一致） |

`impl` ∈ `memory` / `sqlite` / `idb`。`idb`（fake IndexedDB）默认不跑，要跑得显式
`BENCH_IMPLS=memory,sqlite,idb`：它的唯一索引校验每次 `put` 复制整张表，120k 行种子约 80 分钟，
而且它的数字本来就不是浏览器证据。

## 哪几次是主结果

`envelope.environment.valid` 为 `true` 才算数。它只有在**运行期间没发生换页**（Pageouts 增量 < 64 MB）
且**被测 `src/` 指纹没变**时才为 true —— 后者抓到过一次：另一个会话在 2026-12-10T14:00 那次运行中途
提交了 `fa8956d`（改了 `schema.sql`），该次运行自动判为无效（`exit 2`）。

| run | 语料 | HEAD / src 指纹 | valid |
| --- | --- | --- | --- |
| `2026-12-10T13-46-01-217Z` | 50k msgs / 120k parts | `2202aa5` / `3dbe296ff3f6de93` | ✅（无 report.md，md 输出是后加的） |
| `2026-12-10T13-52-58-162Z` | 50k msgs / 120k parts | `2202aa5` / `3dbe296ff3f6de93` | ✅ |
| `2026-12-10T14-00-30-632Z` | 50k msgs / 120k parts | 中途变为 `fa8956d` | ❌ 记录用 |
| `2026-12-10T14-06-53-155Z` | 50k msgs / 120k parts | `fa8956d` / `12a25a2943a152ee` | ✅ |
| `2026-12-10T14-13-16-004Z` | 50k msgs / 120k parts | `fa8956d` / `12a25a2943a152ee` | ✅ |
| `2026-12-10T14-13-36-678Z` | 5k msgs / 12k parts（O(n) 对照） | `fa8956d` / `12a25a2943a152ee` | ✅ |

同配置重复运行的 p95 抖动为 **13–17%**（同一格 673 / 788 / 888 ms），引用单个数字时要带上这个量级。

## 复现

```bash
cd packages/nini-client-data
BENCH_SWAP_GATE=override node scripts/bench/run.mjs        # 50k, memory + sqlite
BENCH_MESSAGES=5000 BENCH_SAMPLES=50 node scripts/bench/run.mjs   # 12k 对照点
```

默认会读 `sysctl vm.swapusage`，超过 80% 直接 `exit 3` 不跑（写一份 `kind: blocked` 的 JSON）。
`vm.swapusage` 是高水位计数，回收后不回退，所以 override 是允许的 —— 但那时要看
`envelope.environment.pageouts`，它才是「有没有被换页污染」的判据。
