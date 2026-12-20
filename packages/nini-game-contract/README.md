# `@nini/game-contract`

NGE v3 的**纯契约层**：`.ngepack` 格式与限制、Ed25519 签名/验签、catalog、remote-config（TTL/灰度/kill switch/分层合并/last-known-good）、存档与回放哈希链、房间协议消息校验、原子安装/回滚/GC 状态机、`nini.game/1` 兼容适配、HostBridge 协议。

设计来源：`docs/arch-design/architecture/20261220-nini-game-engine.md`（workstation）。

## 模块

| 文件 | 职责 |
| --- | --- |
| `src/limits.ts` | `DSL` 标识、平台/画质/刷新率常量、全部硬限制（pack/room/config/save） |
| `src/crypto.ts` | Ed25519 签名/验签（`node:crypto`）、`keyId` 派生、SHA-256 内容寻址 |
| `src/pack.ts` | `nge.pack/1` manifest 校验（白名单扩展/禁用脚本与 shader/路径穿越/zip bomb/纹理/面数/平台变体）+ 实际文件比对 |
| `src/catalog.ts` | `nge.catalog/1` 校验、签名验签与条目查询 |
| `src/config.ts` | `nge.config/1` 签名/TTL/percent+cohort+deviceHash 灰度/kill switch/分层合并/LKG 回退 |
| `src/save.ts` | `nge.save/1`、`nge.replay/1` 版本与哈希链、存档链校验 |
| `src/room.ts` | 房间协议消息模型与校验（2–8 人、6 位房号、token、房主权威转发规则） |
| `src/install.ts` | 原子安装/回滚/last-known-good/崩溃自动回滚/LRU GC（`InstallStoragePort` 端口） |
| `src/compat.ts` | `engine.compat-v1`：现有 `nini.game/1` 包 → 统一娱乐目录卡片与会话适配 |
| `src/bridge.ts` | `nini.hostbridge/1` HostBridge 协议版本/能力位/消息校验与协商 |

## 使用

```ts
import {
  validatePack,
  validatePackFiles,
  generateSigningKeypair,
  signDocument,
  verifyConfigDocument,
  resolveConfig,
  resolveActiveConfig,
  applyLiveConfig,
  createSave,
  verifySave,
  createReplay,
  appendReplayEntry,
  verifyReplay,
  validateRoomClientMessage,
  InstallManager,
  createMemoryInstallStorage,
  negotiateBridge,
} from '@nini/game-contract';
```

签名输入固定为 `utf8Bytes(canonicalJson(payload))`，所以与 JSON key 顺序/空白无关。`keyId` 是公钥 SPKI DER 的 SHA-256 前 16 位，签名块里的 `keyId` 与实际验签公钥不一致会被拒绝。

## 测试

```bash
node scripts/test-all.mjs --filter packages/nini-game-contract
# 或包内：pnpm -C packages/nini-game-contract test
```

测试用 `scripts/_build.mjs` 把真实 `src/*.ts` 编译到临时目录后通过 `node:test` 驱动，覆盖正向与负向用例（篡改签名、过期、路径穿越、zip bomb、哈希链断裂、降级配置、GC 保护等）。
