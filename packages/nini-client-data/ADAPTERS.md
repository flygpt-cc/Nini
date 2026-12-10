# 写一个适配器：`SqlExecutor` 与 `StoragePort`

这个包把"本地数据库该有什么语义"和"数据实际放在哪"分成了两层：

```
application / domain        语义层：键映射、host 分区、游标、合并、排序、分块
        │  只认接口
        ▼
SqliteStorage               SQLite 的 StoragePort 实现（platform-neutral）
        │  只认七个方法
        ▼
SqlExecutor                 平台接缝：Node / rusqlite / WASM+OPFS / expo-sqlite
```

接一个新平台，只需要写第二层里的**一个执行器**。语义层一行都不用抄——这正是这套分层存在的理由。

---

## 1. `SqlExecutor` 契约

七个方法，分成两组。

### 1.1 执行：`exec` / `get` / `all` / `run`

| 方法 | 用途 | 返回值语义 |
| --- | --- | --- |
| `exec(sql)` | 跑没有结果的语句；DDL 与迁移脚本 | 无返回值；**多条以 `;` 分隔的语句必须按顺序执行**（`schema.sql` 就是这样跑的） |
| `get(sql, params?)` | 取第一行 | 一行普通对象，或 `undefined`（不是 `null`，不是空对象） |
| `all(sql, params?)` | 取全部行 | 普通对象数组，**顺序就是 SQL 要求的顺序**——调用方依赖 `ORDER BY`，执行器不许自己重排 |
| `run(sql, params?)` | 写 | 受影响行数（`number`，不是 `bigint`，不要返回 `lastInsertRowid`） |

为什么 `exec` 允许一次多条：`schema.sql` 是 22 张表 18 个索引的纯 DDL，如果要求调用方自己切语句，那"同一份 schema 跑在四个平台"这件事就立刻出现四种切法。切分是 SQLite 的能力，交给驱动。

为什么 `get` 返回 `undefined` 而不是 `null`：这个包的读取语义里"没有这一行"和"这一行的某个字段是 null"是完全不同的两件事（`getMany` 要在结果里留洞），用 `undefined` 表达前者，`null` 留给后者。

### 1.2 事务：`begin` / `commit` / `rollback`

```ts
await exec.begin();
try {
  // …若干语句…
  await exec.commit();
} catch (error) {
  await exec.rollback();
  throw error;
}
```

- `begin()`：开启事务。**嵌套调用可以复用外层事务**（Node 那份实现用 `SAVEPOINT`）。`SqliteStorage` 会把整块事务串行化在自己的闸门后面，所以正常路径上不会有第二个调用方插进来；嵌套是给调用方自己组合语句用的。
- `commit()`：提交 `begin()` 打开的那一层。
- `rollback()`：撤销同一层。**在没有任何打开的事务时调用必须是安全的空操作**——`SqliteStorage` 会在 `finally` 里无条件调一次作为兜底，驱动自己已经回滚过（约束报错、连接断开）时也不许抛。

顺手写一次三件套的辅助函数在 `src/infrastructure/sqlite/executor.ts` 里叫 `atomically(exec, fn)`。注意它**不是**接口上的 `transaction(fn)`：事务仍然是调用方持有的显式状态，`fn` 永远不会被交给驱动，见下面的坑 ①。

### 1.3 为什么每个方法都是 `T | Promise<T>`

不是为了省事：

- Node 的 `node:sqlite` 是同步的，`rusqlite` 是同步的；
- 浏览器 WASM/OPFS 和 `expo-sqlite` 是异步的。

如果接口写成同步，异步平台只能骗人（返回一个还没结算的对象）；写成异步，同步平台就白搭一层微任务，而且事务边界会在不知情的情况下被拉长。`T | Promise<T>` 让两边都说真话，`SqliteStorage` 对每个调用都 `await`——值已经在手上时，这个 `await` 的代价可以忽略。

### 1.4 接口故意**没有**的东西

- 没有 `prepare()` 缓存契约：实现可以内部缓存语句，但调用方不许依赖它。
- 没有带列元信息的行对象：一行就是一个普通对象。
- 没有 pragma 处理：见坑 ②。

---

## 2. 三个一定会踩的坑

### 坑 ①：在异步驱动上用回调式事务，`await` 会把语句漏到事务外面

这是唯一一个会静默丢数据的坑。

```ts
// 错误：接口长成 transaction(fn)
class WasmExecutor {
  async transaction<T>(fn: () => Promise<T>): Promise<T> {
    await this.db.exec('BEGIN');
    const result = await fn();      // ← fn 里的 await 让出事件循环
    await this.db.exec('COMMIT');   //   期间别的调用可能在这个事务里插了一条
    return result;                  //   或者驱动在你没写完时就提交了
  }
}

await exec.transaction(async () => {
  await exec.run('INSERT INTO sessions VALUES (?)', [a]);
  await anotherAwait();             // 队列里的其他语句此刻可以进来
  await exec.run('INSERT INTO messages VALUES (?)', [b]);
});
```

同步驱动上这段完全正常——所以它一定在本地测试里全绿，然后在 WASM/RN 上变成"一半数据进了、一半没进"，而且难以复现。这不是某一家驱动的怪癖，是"回调 + `await`"这个组合本身的形状。

正确做法：事务是调用方持有的显式状态。

```ts
await exec.begin();
try {
  await exec.run('INSERT INTO sessions VALUES (?)', [a]);
  await anotherAwait();
  await exec.run('INSERT INTO messages VALUES (?)', [b]);
  await exec.commit();
} catch (error) {
  await exec.rollback();
  throw error;
}
```

驱动不会在你手里有未完成语句时提交——因为它压根不知道有 `fn` 这回事。

### 坑 ②：把 `PRAGMA journal_mode = WAL` 写进 `schema.sql`

pragma 不是 DDL。`journal_mode` 是**打开数据库的那个 VFS 的属性**，不是数据库文件的属性。

```sql
-- 错误：schema.sql 里出现的 pragma
CREATE TABLE sessions (…);
PRAGMA journal_mode = WAL;   -- ← 浏览器上没有这一步
```

浏览器 WASM 构建能用的 VFS 是 `opfs-sahpool`，它**不支持 WAL**：这一行要么被拒绝，要么被静默降级，而一条 `exec()` 里混着 DDL 和 pragma 时，不同驱动的行为还不一样（有的在开事务前执行，有的在事务里失败）。同一份 `schema.sql` 要在四个平台跑，所以它只能是纯 DDL。

正确做法：pragma 归执行器，在打开连接之后由它自己决定。

```ts
// src/infrastructure/sqlite/pragmas.ts —— 一张表，谁开库谁读
export const PRAGMAS = {
  file: ['PRAGMA journal_mode = WAL', 'PRAGMA synchronous = NORMAL', 'PRAGMA busy_timeout = 5000'],
  memory: ['PRAGMA busy_timeout = 5000'],
};
```

`schema.sql` 里一条 pragma 都没有；`migrate-v2-v3.sql` 里唯一的 pragma 是 `PRAGMA user_version`——那是个**存下来的值**，不是连接设置，换来的是"文件被重新打开时知道自己是 v2 还是 v3"。

### 坑 ③：批量写逐行调用，参数与 IPC 双重惩罚

一次重建会灌几千个 `parts`。逐行写是两层成本叠加：N 次语句解析/绑定，加上 N 次驱动跨界（WASM↔JS、JS↔RN 的 IPC）。同样的数据一次灌 3000 行，在异步驱动上是秒级的差距，而且整段还在一个事务里握着写锁。

```ts
// 错误：3000 次 round trip
for (const part of parts) await exec.run('INSERT INTO parts VALUES (?)', [part]);
```

正确做法：一条语句绑多行，`500` 行一批，**整批一个事务**。

```ts
// 行数上限不是拍脑袋的：SQLite 默认 SQLITE_MAX_VARIABLE_NUMBER = 32766
// 500 行 × 14 列 = 7000 个绑定参数，留足了余量
const CHUNK = Math.min(500, Math.floor(30000 / columnCount));
await exec.begin();
try {
  for (const chunk of chunks(rows, CHUNK)) {
    await exec.run(
      `INSERT INTO parts (${cols}) VALUES ${chunk.map(() => '(?)').join(',')}`,
      chunk.flatMap(toValues),
    );
  }
  await exec.commit();
} catch (error) {
  await exec.rollback();
  throw error;
}
```

两条约束要一起守：**≤500 行/批**（别撞参数上限），**整批一个事务**（否则 500 行只是 500 个更小的坑）。`scripts/storage-sqlite.test.mjs` 用一个"记录执行器"断言 5000 个 parts 大约产生 10 条语句，而不是 5000 条。

---

## 3. 实现一个执行器的最小清单

以 `src/infrastructure/sqlite/executor-node.ts` 里的 `NodeSqlExecutor` 为样板：整个类不到 70 行，去掉注释约 50 行。它比想象中短，因为难的语义都不在这里。需要处理的只有：

1. **值绑定**：`null` / `string` / `number` / `bigint` / `Uint8Array`（BLOB）。SQLite 只有这五种存储类，布尔值请调用方自己转 `0/1`，执行器不要猜。
2. **`undefined` 不绑定**：`undefined` 不是 SQL 值。要么由调用方换成 `null`，要么就是调用方的 bug——不要在适配器里悄悄转成 `null` 或 `''`，那会把"忘了赋值"变成"存了个空字符串"，之后再没人能查出来。参数数组缺省值是 `[]`。
3. **超过 2^53 的整数必须报错，不能截断**：`number` 能安全表示的整数上限是 `Number.MAX_SAFE_INTEGER`。`rev`、`server_seq`、`created_at`（毫秒）都在这条线附近；桥接层一旦把 `bigint` 用 `Number()` 强转，第 16 位以后就静默变了，之后所有排序和去重都错。要么保留 `bigint`（`node:sqlite` 支持），要么在越界时抛出明确错误。
4. **行 → 普通对象**：一行的键就是列名，值是 SQLite 存储类对应的 JS 值（`INTEGER` → `number`/`bigint`、`REAL` → `number`、`TEXT` → `string`、`BLOB` → `Uint8Array`、`NULL` → `null`）。不要返回驱动自己的行对象（`StatementSync`、`SQLResultSetRowList`），那会把驱动泄漏到语义层。
5. **`run` 返回受影响行数**，转成 `number`：`node:sqlite` 的 `changes` 是 `number | bigint`。
6. **事务三件套**：`begin` 用 `BEGIN IMMEDIATE`（先拿写锁，避免两个连接在 read-then-write 之间插队），嵌套用 `SAVEPOINT sp_<depth>`；`commit` 递减深度并在最外层 `COMMIT`；`rollback` 在没有打开事务时是空操作，且不能掩盖调用方的原始错误。
7. **连接生命周期**：`close()` 释放句柄；`usageBytes()`（如果有）用 `PRAGMA page_count * page_size`，不要假装知道配额。

**不要做**的事情：不要在适配器里做键映射（`<host>:<raw>` 是 `SqliteStorage` 的事）、不要自己写 `ORDER BY`、不要缓存"上次查询结果"、不要替调用方决定批大小。

---

## 4. `StoragePort` 语义清单

换一个 `StoragePort` 实现（不是 `SqlExecutor`，是整层换掉，比如新增一个非 SQL 的后端），必须逐条满足下面这些语义。它们**已经写成可执行断言**：`scripts/contract.mjs` 的 `runStorageContract(label, createStorage)` 一共 13 条 `test()`，覆盖 `HostStorage` 的 10 个数据方法、它绑定的 host 与数据库生命周期；内存、IndexedDB、SQLite 三个实现跑的是同一份文件，任何一条只有一家过，就说明这个实现不是 `StoragePort`。

```sh
node scripts/storage.test.mjs           # memory
node scripts/storage-indexeddb.test.mjs # IndexedDB (fake-indexeddb)
node scripts/storage-sqlite.test.mjs    # SQLite, :memory: 与真实文件各一遍
```

| # | 语义 | 一句话解释 | 对应断言 |
| --- | --- | --- | --- |
| 1 | `storage_key` 映射 | 14 个 host 分区 store 的物理键是 `<host>:<raw>`，行上带 `host_id`；`id` 等协议字段保持原样 | `host partitions are isolated and rows carry storage_key + host_id` |
| 2 | `stream_cursors` 豁免 | 游标行的 `storage_key` 就是 host 本身（没有冒号），因为一个 host 只有一条游标 | 同上 |
| 3 | 账号级 store 穿透 | `keys` / `meta` / `user_prefs` / `projects` 不加 `host_id`、不加 `storage_key`；`hosts` 不加 `storage_key`，它的键本来就是 `host_id` | 同上 + `wipeScope` 断言 |
| 4 | `commitEvents` 原子 | 一批 mutation 与 `persisted_seq = upToSeq` 在**同一个事务**里落盘：崩溃只会两种结果，不可能"游标跑在数据前面" | `commitEvents writes the batch and the cursor together` |
| 5 | 水位单调 | `persisted_seq` 永不后退；`persisted_seq <= applied_seq` 由 `setCursor` 强制 | `the persisted watermark never moves backwards` / `setCursor keeps persisted_seq <= applied_seq` |
| 6 | `loadSession` 过滤墓碑 | session + 有序 transcript + runtime + history 一次取全，`deleted = 1` 的行不出现，缺 session 返回 `undefined` | `loadSession returns one ordered transcript without tombstones` |
| 7 | `scan` 语义 | 支持等值过滤、键前缀、limit；`count` 与 `scan` 同口径且**按 host 计算** | `scan filters by field, key prefix and limit; count agrees` |
| 8 | `getMany` 保序留洞 | 返回顺序与请求一致，缺失的位置是 `undefined`，不压缩数组 | `getMany keeps the requested order and leaves holes` |
| 9 | 缺键拒绝 | 文档没有 key path 时 `put` 直接 reject（错误信息含 `key path`），不许写出一条无主键的行 | `put rejects a document without its key path` |
| 10 | `remove` / `op: 'delete'` | 两条路径都必须真的删掉行 | `remove and delete mutations drop the row` |
| 11 | `wipeScope` 保留四个 store | 清数据、清游标、清 host 注册表，**保留** `keys` / `meta` / `user_prefs` / `projects`；`meta.schema_version` 仍是数字 `3` | `wipeScope clears data but keeps keys, meta, prefs and projects` |
| 12 | `deleteHost` 隔离 | 只删一个 host 的 17 个分区行 + 注册表行，另一个 host 与账号级 store 原样保留，返回删除行数 | `hosts() lists the registry and deleteHost sweeps one partition` |
| 13 | 关闭后全部拒绝 | `close()` 之后任何数据操作都 reject（信息含 `closed` 或 `open(scope)`） | `a closed storage rejects every operation` |

其中第 11 条最容易被新实现搞错：三份实现历史上在这里**不一致**过——IndexedDB 和内存清了全部 store（包括 `keys`），SQLite 保留了四个。清掉 `keys` 意味着现有密文永久解不开，而 `keys` 是调用方 wipe 流程的第 2 步、不属于存储层。所以这条被单独写成一个共享断言，而不是每家自己测自己的。

### 关于 `parts` 的身份合并

schema v3 给 `parts` 加了 `identity_key`（材料化列 + 唯一约束）。它由 `partIdentityKey()` 从协议字段算出，公式是 `host` + `message_id` + 类型，**永不使用 `id`**：

| `type` | identity 的后半段 |
| --- | --- |
| `text` / `reasoning` | 类型本身（一个 message 最多一条 text、一条 reasoning） |
| `tool` | `tool.call_id`（没有 `call_id` 就返回 `null`，不参与合并，只计数） |
| `file` | 文件引用（`fileRef`），没有就 `null` |

同一个 identity 两条不同 `id` 的写入会合并成一行：

- 先到的 `id` 保留（`existing.id` 赢，`storage_key` 也不重选）；
- `text` 取更长的那个（流式更新里更长的就是更完整的）；
- 落选的 `id` 进 `alias_ids`，于是 `oc_*` 和 `prt_*` 两个 id 指向同一行；
- `host_id` 永远是先到的那台机器，合并不会把行挪到别的分区。

换实现时这四条都要复现，否则两条流会变成两行重复消息。对应断言在 `scripts/part-identity.test.mjs`。
