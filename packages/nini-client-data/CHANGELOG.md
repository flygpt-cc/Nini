# Changelog

`@nini/client-data` 的可观察变化。只记录真实提交，每条一句人话。

版本号与仓库根锁步（当前 `0.4.23`）。本包还没有单独发版，因此下面的改动全部挂在 `Unreleased` 下；发版时把这一节整段移到对应版本号下即可。

## Unreleased

### 2026-12-10

- `b29f3d9` 连接 pragma 从 schema 里拿出来交给执行器（`opfs-sahpool` 不支持 WAL），事务改成显式的 `begin`/`commit`/`rollback`，`wipeScope` 明确保留 `keys`。
- `e6ba750` 修 `parts` 的现网错序：按 id 的数字后缀排序，`oc_msg:10` 不再排到 `oc_msg:2` 前面；那个从来没被写过的 ordinal 字段不再参与排序。
- `e0ec444` 把 `StoragePort` 拆成「数据库生命周期」+ `storage.for(host)` 的每 host 视图，读写必须显式指定是哪台机器的分区。
- `c137b88` IndexedDB 升到 v3：`storage_key = '<host>:<raw>'` 成为物理键，游标按 host 各存一条。
- `0b5697e` 每个 host 一个 `EventApplier`、一个 `WriteBehind`，一台机器的事件不可能再写到另一台的投影里。
- `52d5a4f` `parts.identity_key` 材料化 + 唯一约束 + 合并（先到 id 保留、更长文本胜、落选 id 进 `alias_ids`），查询层排序与写路径统一。
- `1d50646` 包可安装了：ESM/CJS 双构建、四个子路径入口、core 入口不含任何 DOM/Node 全局。
- `0ef3e34` 加 SQLite 适配器：一份 `schema.sql` 跑通语义层，平台只实现 `SqlExecutor`（`exec`/`get`/`all`/`run` + 显式 `begin`/`commit`/`rollback`）。
