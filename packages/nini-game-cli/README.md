# `@nini/game-cli`

Mac 上运行的 NGE 发布/打包/签名/校验工具（`nini-game`）。

## 命令

```bash
# 生成本地离线测试/演示密钥（0600 JSON，不要把生产私钥提交到仓库）
nini-game keygen --out key.json

# 校验 .ngepack 目录（manifest/限制/路径/哈希/配置/可选签名）
nini-game validate <pack-dir> [--key key.json] [--platform pico] [--require-signature] [--json]

# 本地离线签名（pack 目录 → manifest.sig；任意 JSON → <file>.sig）
nini-game sign <pack-dir|file.json> --key key.json

# 校验 → 上传 TOS `games/` 前缀 → 更新签名 catalog（或 --dry-run 只写本地 catalog）
nini-game publish <pack-dir> --key key.json --dry-run --catalog-out catalog.json
NINI_SHARE_TOS_CONFIG=/path/to/tos.json nini-game publish <pack-dir> --key key.json

# 校验已签名 catalog（TTL/签名/条目）并按平台过滤
nini-game catalog catalog.json --key key.json [--platform pico] [--json]
```

## TOS 配置（复用 `share_api.py` 环境变量命名）

- `NINI_SHARE_TOS_CONFIG`：JSON 文件，字段 `{ "bucket", "region", "endpoint", "ak", "sk" }`（与 `apps/nini-service/nini_service/share_api.py` 相同）。**不读默认 `kb.json`**，未设置时 `publish` 直接报错退出。
- `NINI_SHARE_PUBLIC_BASE`：公开访问基址，默认 `https://nini.flygpt.cc`。
- 上传用 S3/TOS 兼容 path-style `PUT <endpoint>/<bucket>/<key>` + AWS SigV4（`x-amz-acl: public-read` 逐对象公开读），不内嵌任何真实凭证；测试用本地 Moto 风格 mock HTTP server 与假值。
- 对象布局：`games/<id>/<version>/<packHash>/manifest.json`、`manifest.sig` 与全部声明文件；catalog 固定 `games/catalog.json`。
- `--dry-run` 不发任何网络请求、不需要 TOS 配置，只校验并写出签名后的本地 catalog。

## 签名格式

- `manifest.sig`：`{ "payload": { "dsl": "nge.pack-sig/1", "id", "version", "packHash" }, "signature": { "dsl": "nge.sig/1", "alg": "ed25519", "keyId", "sig" } }`；`packHash = sha256(canonicalJson(manifest))`，签名输入为 `canonicalJson(payload)`。
- catalog：`{ "payload": <nge.catalog/1>, "signature": <nge.sig/1> }`，`verifyCatalogDocument` 校验签名 + TTL + 条目。

## 测试

```bash
node scripts/test-all.mjs --filter packages/nini-game-cli
```
