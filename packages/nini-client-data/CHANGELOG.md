# Changelog

`@nini/client-data` 的可观察变化。只记录真实提交，每条一句人话。

版本号与仓库根锁步（当前 `0.4.23`）。本包还没有单独发版，因此下面的改动全部挂在 `Unreleased` 下；发版时把这一节整段移到对应版本号下即可。

## Unreleased

### 2026-12-11

- `@nini/client-data/sqlite` 正式进 `exports`（`types`/`import`/`require` 三条映射到 `dist/*/entries/sqlite-node`）：`createNodeSqliteStorage()` 一行拿到带 `node:sqlite` 驱动的 `SqliteStorage`，Node ≥ 22.5 直接 `open` 即建库；桌面（Tauri）用同一 `SqlExecutor` 接口接自己的执行器。`pack-smoke` 现在从 tgz 解包后真跑 `open → put → get → close` 并回读 `PRAGMA user_version === SCHEMA_VERSION`。
- `db53ba21` 语义检索补齐后台回填队列与四个指标；part 文本被合并后旧向量立即作废并按新文本重算。存储的会话向量是**未归一化均值 + norm**（余弦下等价，归一化后无法增量回退），披露文案 `SEMANTIC_PRIVACY_DISCLOSURE` 随包导出，设置页须原样展示。
- `f81a10de` `search({ mode: 'hybrid' })`：会话向量两级召回 + RRF 融合；hybrid 不分页（`cursorUnsupported: true`），降级五态（disabled / no-vectors / dim-mismatch / budget / offline）都返回与关键词逐条一致的页并带 `degraded.reason`。
- `d7eb730` 删除真的会少数据：服务端 `session.deleted` / `message.deleted` 级联、双水位（7 天 + `applied_seq` 落后 4096）墓碑回收、D13 一次清扫一条语句。
- `ef28b35` 同步输入容错：单条坏文档（非法时间戳 / BigInt / 循环引用）停放并计数，批次其余提交、`applied_seq` 照常前进，不再出现毒帧永久卡住同步。
- `6b7989a` **行为变化**：默认时钟里的后台定时器（purge 15min / reconcile 10min / debounce / 心跳 / flush / retry / quiet）改为 `unref`，**只靠这些定时器保活的 Node 进程会在空闲时退出**；`write-gateway` 的 ack 超时保持 ref（它是调用方 `await` 的那一步）。需要常驻的进程请自持 keepalive 或注入 ref 的 clock。
- `95c26725` schema v5：新增 `part_vectors` / `session_vector` 两张空表；**v4 文件升级是加表、不丢数据**（此前 `ensureSchema` 会把 v4 当旧库 wipe 重建）。

### 2026-12-10

- `b29f3d9` 连接 pragma 从 schema 里拿出来交给执行器（`opfs-sahpool` 不支持 WAL），事务改成显式的 `begin`/`commit`/`rollback`，`wipeScope` 明确保留 `keys`。
- `e6ba750` 修 `parts` 的现网错序：按 id 的数字后缀排序，`oc_msg:10` 不再排到 `oc_msg:2` 前面；那个从来没被写过的 ordinal 字段不再参与排序。
- `e0ec444` 把 `StoragePort` 拆成「数据库生命周期」+ `storage.for(host)` 的每 host 视图，读写必须显式指定是哪台机器的分区。
- `c137b88` IndexedDB 升到 v3：`storage_key = '<host>:<raw>'` 成为物理键，游标按 host 各存一条。
- `0b5697e` 每个 host 一个 `EventApplier`、一个 `WriteBehind`，一台机器的事件不可能再写到另一台的投影里。
- `52d5a4f` `parts.identity_key` 材料化 + 唯一约束 + 合并（先到 id 保留、更长文本胜、落选 id 进 `alias_ids`），查询层排序与写路径统一。
- `1d50646` 包可安装了：ESM/CJS 双构建、四个子路径入口、core 入口不含任何 DOM/Node 全局。
- `0ef3e34` 加 SQLite 适配器：一份 `schema.sql` 跑通语义层，平台只实现 `SqlExecutor`（`exec`/`get`/`all`/`run` + 显式 `begin`/`commit`/`rollback`）。
