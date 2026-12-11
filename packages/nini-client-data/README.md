# @nini/client-data

离线优先的客户端本地数据库。一份 schema、一个 `StoragePort` 接口，所有语义（键映射、按机器分区、游标、身份合并、分块写）都写在 JavaScript 里，平台只提供"怎么执行 SQL、怎么存取"。

本仓库里已经有三个可跑的 `StoragePort` 实现：内存、IndexedDB、SQLite。业务代码只认接口，换平台不改调用方。

## 安装

```sh
npm i @nini/client-data
# 或
pnpm add @nini/client-data
```

- Node ≥ 20 可用：core、`/memory`、以及全部应用层（查询、写入流水、同步引擎）。
- `./sqlite` 子路径要用 Node ≥ 22.5（内置 `node:sqlite`）；Node 20 上这个入口能 import，但建不了连接，用 `/memory` 或桌面/浏览器入口。

## 快速上手（Node）

```js
import { MemoryStorage } from '@nini/client-data/memory';
import { HOST0 } from '@nini/client-data';

const storage = new MemoryStorage();
await storage.open({ server_id: 'local', user_id: 'u1', account_key: 'acct1' });

const me = storage.for(HOST0);                  // 这台机器的分区
await me.put('sessions', [{ id: 'ses_1', rev: 1, title: 'hello' }]);
console.log(await me.scan('sessions'));         // [ { id: 'ses_1', …, storage_key: 'host0:ses_1' } ]
await storage.close();
```

先 `open(scope)`，再 `for(host)` 拿一个"已经绑定到某台机器"的视图，之后所有读写都在这个视图上，不需要再传 host。`put` 收的是业务键（`id`），落到存储里的物理键是 `<host>:<id>`，由视图负责映射。

这个代码块由 `scripts/readme-smoke.mjs` 在 CI 里真跑：`npm pack` → 装进空项目 → `node` 执行。README 里的示例不能只看起来对。

## 浏览器

```js
import { createWebDataLayer } from '@nini/client-data/web';
```

- `@nini/client-data/indexeddb`：持久化实现，只依赖 `globalThis.indexedDB`（和 `navigator.storage` 用于配额），不碰 `BroadcastChannel`。
- `@nini/client-data/web`：组合根。它把 IndexedDB 存储 + `BroadcastChannel` 频道 + `navigator.locks` 选主 + 多标签页协调装在一起。

`/web` 需要 `BroadcastChannel` 与 Web Locks 才能做多标签页写入；环境里没有这两者时它会退化成单标签页（一个写入者），不会抛错。所以 SSR / 老 WebView 里可以安全地 import 这个模块，但建议只在浏览器入口用它。

## 平台矩阵

| 平台 | 入口 | 状态 |
| --- | --- | --- |
| 浏览器 / WebView | `@nini/client-data` + `/indexeddb` + `/web` | 可用：本包内实现，包测试覆盖 |
| Node（测试、SSR、CLI） | `@nini/client-data` + `/memory` | 可用：参考实现，纯 JS，零依赖 |
| Node / 嵌入式 SQLite | `@nini/client-data/sqlite` | 可用：`createNodeSqliteStorage()` 自带 `node:sqlite` 驱动（Node ≥ 22.5），Node 与桌面共用同一个 `SqlExecutor`；包测试与 pack 门禁覆盖 |
| 桌面（Tauri / Rust） | 复用同一份 `schema.sql`，执行器在 `packages/nini-client-db-rs` | 仓库内已落地（Rust crate + Tauri 命令）；不随这个 npm 包发布，桌面用 Tauri 命令实现 `SqlExecutor`，JS 侧走 `/sqlite` |
| React Native | 需要一个新的 `SqlExecutor` | 规划中：还没有实现 |

SQLite 适配器的意义不在"多一个后端"，而在证明这个接口够用：`SqlExecutor` 只有七个方法，Node 那份实现（`src/infrastructure/sqlite/executor-node.ts`）就是照着 `node:sqlite` 写的样板。要接一个新平台，写一个执行器即可，语义层不用复制。做法见 [ADAPTERS.md](https://github.com/flygpt-cc/Nini/blob/main/packages/nini-client-data/ADAPTERS.md)。

## 能力边界

这个包是**存储层**，有明确的止步线：

- **不含 UI**，不含组件、不含渲染。
- **不含 HTTP 客户端**：没有请求/响应封装，不含鉴权、不含账号体系。传输只有 `TransportPort` 接缝，`/web` 里带一个 WebSocket 实现（含重连退避、最大帧长），但"发什么、什么时候发"由调用方决定。
- **不含服务端**。它只管本地这份数据怎么存、怎么按序合并、怎么在多台机器之间分区。
- **运行时零依赖**，`sideEffects: false`，core 入口不引用任何平台全局（`window` / `indexedDB` / `process` 都不出现）。

包内确实包含同步引擎、写入流水（`WriteBehind`）、发件箱（`Outbox`）、查询引擎——它们都是"本地数据怎么被正确写入与读出"的一部分，但不负责把数据发出去。

## 多机器模型

一个账号一份数据库，数据库里按 **host** 分区：

- 每台机器有自己的 `host` 标识（`HOST0` 是"当前这台"的约定值），`storage.for(host)` 拿到该机器的视图。
- 同一个业务键在两台机器上是**两行**物理记录（`storage_key = '<host>:<key>'`），读的时候不会串。
- 每台 host 有自己的一条事件流与游标（`stream_cursors` 按 host 存），所以一台机器追到 seq 100、另一台停在 40 不会互相拉扯。
- `deleteHost(host)` 只删那台机器的 17 个分区 store 加注册表行；`keys` / `meta` / `user_prefs` / `projects` 是账号级的，必须留下——删掉 `keys` 会让现有密文永久解不开。
- `wipeScope()` 同理：清数据、清游标、清 host 注册表，保留上面那四个账号级 store。

## 加一个新平台

先读 [ADAPTERS.md](https://github.com/flygpt-cc/Nini/blob/main/packages/nini-client-data/ADAPTERS.md)：`SqlExecutor` 的七个方法、三个一定会踩的坑、以及换 `StoragePort` 实现时必须逐条满足的语义清单（`scripts/contract.mjs` 里 13 条断言，三个实现跑同一份）。

## 验证这个包

```sh
pnpm -C packages/nini-client-data test     # tsc --noEmit + 全部 node 断言
pnpm -C packages/nini-client-data build    # dist/esm + dist/cjs，双格式
pnpm -C packages/nini-client-data test:pack  # 真 npm pack → 空项目安装 → ESM/CJS/类型/隔离
```

## License

MIT，见 [LICENSE](./LICENSE)。
