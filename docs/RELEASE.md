# CLI 发布与安装

- 状态：现行
- 日期：2026-12-03
- 依据：`scripts/release-cli.sh` 与 `scripts/install-cli.sh` 在 0.1.0 上的实测（本地静态服务模拟
  CDN，见本文件第 8 节）

发布路线：**主站自建静态下载（`https://nini.flygpt.cc`）为主渠道，GitHub Releases 做镜像备份，
PyPI 以后可选**。三个渠道里，只有主站是安装器自动解析的渠道；另外两个分别解决「有个备份下载处」
和「想 `pip install nini` 的人」。本文件只描述主站这条链路，不涉及任何密钥或签名密钥的用法。

---

## 0. 一条命令发布（`release-all.sh`）

先把 CHANGELOG 写好人再跑；脚本不会替你生成条目。然后确认当前在 `main`、工作区干净：

```bash
./scripts/release-all.sh 0.5.0            # 真发：commit/tag/push/上传/重启都会做
./scripts/release-all.sh 0.5.0 --dry-run  # 只打印命令 + 只读预检，不写任何东西
```

默认流程（每一步都打印 `[n/7]` 和命令原文，任一步失败立即停）：

| 步 | 做什么 |
| --- | --- |
| 1 | `bump-version.py X.Y.Z` + `uv sync`（不 sync 的话 `.venv` 里的包元数据还是旧版本，`test_version_matches_packaging_metadata` 会红） |
| 2 | `python3 -m pytest -q` |
| 3 | `git add -A` → `git commit -m "chore(release): X.Y.Z"` → `git tag -a vX.Y.Z` → `git push origin main` + `git push origin vX.Y.Z` |
| 4 | `release-cli.sh` 构建 → `rsync` 版本目录 / `latest.json` / `install.sh` 到 `NINI_DEPLOY_ROOT` → `release-cli.sh --verify` |
| 5 | `publish-pypi.sh --build-only` → 检查 10 个包在 PyPI 上是否存在 → 新项目先从同一份 staged 产物 `uv publish` → `publish-pypi.sh --upload` |
| 6 | `install-cli.sh` → 若 `NINI_SERVICE_PORT` 有监听进程则优雅 `kill`（等 30s，再 `-9`）→ `nini serve --detach` |
| 7 | `/api/info` 版本 == `X.Y.Z`；干净 venv `pip install nini==X.Y.Z`，核对 `nini --version` 与 `nini-acp-bridge --help` |

常用参数：

| 参数 / 环境变量 | 作用 |
| --- | --- |
| `--dry-run` | 只打印将执行的命令；仍做只读预检（git 状态、远端 tag、PyPI 版本、ssh 可达），不写文件 / 不推送 / 不上传 / 不重启 |
| `--skip-tests` | 跳过第 2 步测试 |
| `--skip-push` | 第 3 步仍本地 commit + tag，但不 push |
| `--skip-publish` | 跳过第 5 步 PyPI（第 7 步的干净 venv 校验也一并跳过） |
| `--skip-install` | 跳过第 6 步安装与重启（第 7 步的 `/api/info` 校验也一并跳过） |
| `--yes` / `-y` | 跳过真发前的交互确认（非交互 shell 必须带） |
| `NINI_DEPLOY_HOST` | 静态站 ssh 目标，默认 `root@120.27.195.16` |
| `NINI_DEPLOY_ROOT` | 静态站根目录，默认 `/opt/nini/web` |
| `NINI_SERVICE_PORT` | 本机 daemon 端口，默认 `4096` |

真发前的预检会拦住这些情况：工作区不干净、不在 `main`、目标版本不大于当前版本、远端已有同名 tag、
CHANGELOG 顶部没有 `## [X.Y.Z]`、PyPI 上已有 `nini==X.Y.Z`、ssh 不可达、没有 PyPI token。
`--dry-run` 仍执行这些只读检查（`main` 与 CHANGELOG 两项只警告，因为 dry-run 不发布）。

失败时脚本打印「停在哪一步、已完成哪些步骤、回滚提示」后以非 0 退出。**脚本不做**
这些事：写 CHANGELOG（必须人写，预检只检查）、yank 旧版本、签名 / 公证。

### 推送 tag 之后 GitHub Actions 会做什么

`release-all.sh` 推 `vX.Y.Z` 后，`.github/workflows/release.yml` 自动跑：

| job | 产物 |
| --- | --- |
| `python-dist` / `publish-pypi` | 10 个包发到 PyPI |
| `cli-install-channel` | `latest.json` / `install.sh` / `dl/<version>/` 推到静态站并 `--verify` |
| `deploy-relay` | 把该 tag 的源码同步到 VPS，`docker compose build relay` + 重启，并断言 `/health` 的 `backend` 是 `FileRegistry` |

`deploy-relay` 用与 `deploy-web` 相同的三个 secret；没有 secret 的 fork 跳过并打 notice。
单独重发某个版本用 `gh workflow run deploy-relay -f ref=vX.Y.Z`（`release: published`
不会触发它：由 `GITHUB_TOKEN` 发布的 release 不启动其他 workflow）。

---

## 1. 版本号只有一个来源

`apps/nini-cli/pyproject.toml` 的 `[project].version` 是唯一来源：

- `scripts/release.sh patch|minor|major` 负责把它和 root / 其余 workspace 成员 / node / tauri /
  `uv.lock` 同步 bump 到同一个号（发版流程沿用该脚本）。
- `scripts/release-cli.sh` 默认读这个号打标签；传 `--version` 时**只允许等于它**，否则直接失败，
  避免产出一个「文件名/清单写着 0.1.1、wheel 里是 0.1.0」的包。确实要改标签（例如重打一份历史版本）
  才用 `--allow-version-mismatch`。
- wheel 文件名里的版本也会逐个核对，历史上残留的 `dist/` 不会混进来。

---

## 2. 出包

```bash
./scripts/release-cli.sh                       # → dist/release/0.1.0/
./scripts/release-cli.sh --version 0.1.0       # 显式写号（必须与 pyproject 一致）
./scripts/release-cli.sh --out /tmp/nini-rel   # 换个输出目录
./scripts/release-cli.sh --base-url https://nini.flygpt.cc   # 只影响打印的上传/校验模板
```

脚本做七件事，全部本地完成，**不上传任何东西**：

1. `uv build --all-packages --out-dir <tmp>`。
2. 只保留发布需要的包（wheel + sdist）：`nini`、`nini-cli`、`nini-service`、`nini-core`、
   `nini-client`、`nini-protocol`、`nini-adapter`、`nini-relay`、`nini-acp-bridge`、
   `nini-computer-use`。
   `echo-agent` 不随 CLI 发布；`nini-computer-use` 是 macOS 专用 MCP server，作为 `nini`
   的 macOS 条件依赖随包发布；`nini-acp-bridge` 是 `nini-cli` 的依赖，提供
   `nini-acp-bridge` console script（`[[runtime.agents]]` 指向它）。
3. 打离线包 `dl/nini-<version>-bundle.tar.gz`（**平铺**放全部 wheel，解包即得到 wheel 文件）。
4. 生成 `latest.json`（见第 3 节）。
5. 生成 `SHA256SUMS`（`sha256sum` 兼容格式；macOS 自动退回 `shasum -a 256`）。
6. 把 `scripts/install-cli.sh` 原样拷成发布目录的 `install.sh`，chmod +x。
   `https://nini.flygpt.cc/install.sh` 就是这份文件，别手改线上副本。
7. 打印 rsync 上传模板并本地自校验一遍 `SHA256SUMS`（失败即非 0 退出）。

依赖：`uv`（缺了会明确提示安装命令）、`python3`（3.9+，仅用于解析/写 JSON，不依赖 jq）、
`sha256sum` 或 `shasum`。

产物（`dist/release/0.1.0/`）：

```
dist/release/0.1.0/
├── latest.json                     # schema 1 清单（第 3 节）
├── SHA256SUMS                      # 相对路径，可在该目录里 `shasum -a 256 -c SHA256SUMS`
├── install.sh                      # = scripts/install-cli.sh
└── dl/
    ├── nini-0.1.0-bundle.tar.gz            # 离线包（全部 wheel，平铺）
    ├── nini-0.1.0-py3-none-any.whl
    ├── nini-0.1.0.tar.gz
    ├── nini_cli-0.1.0-py3-none-any.whl
    ├── nini_cli-0.1.0.tar.gz
    ├── nini_service-0.1.0-py3-none-any.whl
    ├── nini_core-0.1.0-py3-none-any.whl
    ├── nini_client-0.1.0-py3-none-any.whl
    ├── nini_protocol-0.1.0-py3-none-any.whl
    ├── nini_adapter-0.1.0-py3-none-any.whl
    ├── nini_relay-0.1.0-py3-none-any.whl
    ├── nini_computer_use-0.1.0-py3-none-any.whl
    └── …（各包 sdist 同名 .tar.gz）
```

---

## 3. `latest.json`（schema 1）

```json
{
  "schema": 1,
  "name": "nini",
  "version": "0.1.0",
  "requires_python": ">=3.12",
  "released_at": "2026-12-03T11:30:42Z",
  "bundles": {
    "universal": {
      "url": "dl/nini-0.1.0-bundle.tar.gz",
      "sha256": "f65cb2b1…",
      "bytes": 559742
    }
  },
  "packages": [
    {
      "name": "nini",
      "version": "0.1.0",
      "kind": "wheel",
      "file": "dl/nini-0.1.0-py3-none-any.whl",
      "sha256": "54d7fcad…",
      "bytes": 1179
    }
  ]
}
```

| 字段 | 说明 |
| --- | --- |
| `schema` | 固定 `1`，改结构要提号 |
| `version` | 与 `apps/nini-cli/pyproject.toml` 一致 |
| `requires_python` | 抄自 pyproject，安装器用来提示（实际解释器版本由 `uv` 提供） |
| `released_at` | UTC，ISO-8601，秒级 |
| `bundles.universal` | 离线包：`url` / `sha256` / `bytes` |
| `packages[]` | 每个 wheel / sdist 一条：`name` `version` `kind`（`wheel`\|`sdist`）`file` `sha256` `bytes` |

**路径约定（重要）**：`bundles.universal.url` 和 `packages[].file` 都**相对该版本的发布目录**
（线上即 `<base>/dl/<version>/`，也就是 `dist/release/<version>/` 原样镜像）而言。所以
`dl/nini-0.1.0-bundle.tar.gz` 在线上是
`https://nini.flygpt.cc/dl/0.1.0/dl/nini-0.1.0-bundle.tar.gz`（版本目录里同时有清单和 `dl/`，
两层 `dl` 是这套布局的正常结果，不是笔误）。

根 `latest.json` 是版本目录里那份的**同内容副本**，安装器按清单里的 `version` 拼出
`<base>/dl/<version>/` 再做解析，因此同一份文件在两个位置都成立。为了让自建站也能用别的目录习惯
（例如直接把版本目录当站根服务），安装器按顺序尝试
`<base>/dl/<version>/<url>`、`<清单所在目录>/<url>`、`<base>/<url>` 三个候选，取第一个能下载的；
是否可信只由 sha256 决定，候选顺序只决定去哪找。

---

## 4. 静态站布局与上传

站根（`nini.flygpt.cc` 的 `/`）与发布目录是「指针 + 版本目录」的关系：

```
/opt/nini/web/                    # ← nini.flygpt.cc 的 root
├── latest.json                   # 频道指针：最新版（= 最新版本目录里那份的副本）
├── install.sh                    # curl | bash 入口
└── dl/
    ├── 0.1.0/                    # = dist/release/0.1.0/ 原样镜像
    │   ├── latest.json
    │   ├── SHA256SUMS
    │   ├── install.sh
    │   └── dl/…（wheel / sdist / bundle）
    └── 0.1.1/…                   # 旧版本目录保留，方便 --version 固定版本安装
```

上传（`release-cli.sh` 打印的就是这段，脚本本身不执行）：

```bash
# 1) 版本载荷（原样镜像整个发布目录）
rsync -av --delete dist/release/0.1.0/ deploy@nini-host:/opt/nini/web/dl/0.1.0/

# 2) 频道指针（站点根）
rsync -av dist/release/0.1.0/latest.json deploy@nini-host:/opt/nini/web/latest.json
rsync -av dist/release/0.1.0/install.sh  deploy@nini-host:/opt/nini/web/install.sh

# 3) 校验线上真拿到了什么
curl -fsSL https://nini.flygpt.cc/latest.json | head -20
curl -fsSL https://nini.flygpt.cc/dl/0.1.0/SHA256SUMS | head -3

# 4) 但上面两条 curl 只能证明「有东西」，不能证明「东西是对的」。
#    用脚本自带的断言，任何一条不满足就非 0 退出：
./scripts/release-cli.sh --verify
```

### `--verify` 查什么

`--verify` 只读线上，不构建、不需要 `uv`，可以放进 CI 或发布后手动跑：

| 检查 | 失败的典型原因 |
| --- | --- |
| `<base>/latest.json` 可解析且是 schema-1 | 上传漏了，或静态服务把 404 写成了 HTML |
| 线上 `version` == 期望版本（默认取 `apps/nini-cli/pyproject.toml`） | **版本目录传了、根指针没传** —— 2026-12 就是这样让 0.3.1 在线上挂了两个版本 |
| 清单里的 bundle 能下载，且 sha256 与清单一致 | 产物没上传，SPA fallback 把 `/dl/*` 答成 200 + `index.html` |
| `/dl/` 下一个不存在的路径返回 **404** | vhost 缺 `try_files $uri =404`，所有链接检查器与 `curl -f` 都不会告警 |
| `/install.sh`、`/SHA256SUMS` 返回 200 且不是 `text/html` | 同上；用户拿到的是网页而不是脚本 |

核对某个历史版本（工作区已在 0.4.1 时问「线上 0.3.1 到底对不对」）：

```bash
./scripts/release-cli.sh --verify --version 0.3.1
```

`release-cli.sh` 在构建结束时也会顺手跑一遍同样的检查（**仅供参考，不影响构建退出码**），
因为「构建好了」和「用户能装上」是两件事，而只有后者算数。

服务端就是普通静态文件服务。Caddy 例子：

```caddyfile
nini.flygpt.cc {
    root * /opt/nini/web
    file_server

    # 指针与安装脚本必须能被立刻替换掉，别长缓存
    @pointer path /latest.json /install.sh
    header @pointer Cache-Control "no-cache"

    # 版本目录内容不可变，可以长缓存
    header /dl/* Cache-Control "public, max-age=31536000, immutable"
}
```

nginx 对应的是 `add_header Cache-Control` 两条规则，语义同上。要点只有两条：

1. **`latest.json` 与 `install.sh` 不能长缓存**，否则发了新版用户装到的还是旧的。
2. **`/dl/` 下不存在的文件必须返回 404**。如果站点根是 SPA 且配了
   `try_files $uri $uri/ /index.html`，那么 `/dl/anything` 会返回 **200 + 首页 HTML**：
   安装器拿到 2611 字节的网页去算 sha256，失败后报的是「checksum 不匹配」，
   指向网络问题而不是「服务器上没有这个文件」；同时链接检查器、`curl -f`、
   uptime 监控**全都不会告警**。

```nginx
location /dl/ {
    try_files $uri =404;
    add_header Cache-Control "public, max-age=31536000, immutable" always;
}
```

生产 vhost 的完整写法见 `deploy/nginx/nini-flygpt.conf`（`location /` 的 SPA fallback
必须排在所有精确/前缀匹配之后）。改完用 `./scripts/release-cli.sh --verify` 确认
「不存在的路径返回 404」这条变绿。

镜像备份：把 `dist/release/<version>/` 整个目录作为 GitHub Release 的 assets 上传即可，用于
离线/灾备下载。安装器目前只认主站这套「根指针 + `dl/<version>/`」布局，GitHub 这边是人工下载
（下载后按第 5.2 节离线装），没有做自动解析。

---

## 5. 安装

### 5.1 在线安装（推荐）

```bash
curl -fsSL https://nini.flygpt.cc/install.sh | bash -s -- --from-url https://nini.flygpt.cc
```

或者已经 clone 了仓库，直接用仓库里的脚本：

```bash
./scripts/install-cli.sh --from-url https://nini.flygpt.cc              # 最新版
./scripts/install-cli.sh --from-url https://nini.flygpt.cc --version 0.1.0
```

环境变量（与旧用法兼容）：

| 变量 / 参数 | 默认 | 说明 |
| --- | --- | --- |
| `--from-url <base>` | 无 | 从静态站安装；`base` 是站点根（`latest.json` 所在目录） |
| `--version <v>` | 最新 | 固定版本；等价于把 `<base>/dl/<v>/latest.json` 拉下来核对 |
| `--prefix <dir>` / `PREFIX` | `~/.local/bin` | `nini` 软链放这里 |
| `--venv <dir>` / `NINI_CLI_VENV` | `~/.nini/cli` | 独立 venv，和系统/仓库 `.venv` 无关 |
| `NINI_PYTHON` | `3.12` | 交给 `uv` 准备解释器 |
| `NINI_BASE_URL` | 空 | `--from-url` 不带值时取它 |

首次安装需要能访问 PyPI（或自建镜像，`UV_DEFAULT_INDEX`）拉 `typer` / `rich` / `httpx` /
`websockets` / `textual` 这些第三方依赖；`nini` 自家的 wheel 全在 bundle 里。

### 5.2 离线安装（没有网络时）

在有网的机器上取 bundle 与校验和，拷到目标机：

```bash
BASE=https://nini.flygpt.cc/dl/0.1.0
curl -fLO $BASE/dl/nini-0.1.0-bundle.tar.gz
curl -fLO $BASE/SHA256SUMS
shasum -a 256 -c SHA256SUMS --ignore-missing      # Linux: sha256sum -c
```

在目标机安装（依赖也需要离线时，另外准备一个 wheelhouse，例如
`uv pip download` 或者内网镜像）：

```bash
mkdir -p /tmp/nini-offline && tar -xzf nini-0.1.0-bundle.tar.gz -C /tmp/nini-offline
uv venv --python 3.12 ~/.nini/cli
uv pip install --python ~/.nini/cli/bin/python \
  --find-links /tmp/nini-offline --no-index nini==0.1.0
~/.nini/cli/bin/nini --version
ln -sf ~/.nini/cli/bin/nini ~/.local/bin/nini
```

`--no-index` 要求 wheelhouse 里也有第三方依赖；只装 bundle 而不加 `--no-index` 时，第三方依赖
仍会走默认索引。

### 5.3 源码安装（开发者）

```bash
./scripts/install-cli.sh                  # 在仓库根：build 当前 checkout 并装
./scripts/install-cli.sh --from-git       # clone 到 ~/.nini/src/Nini（NINI_SRC 可改）后 build
```

行为和改造前一致：`uv build --all-packages` → 装进 `~/.nini/cli` → 软链 `~/.local/bin/nini`。
升级 = 重跑 `scripts/install-cli.sh`；`$PREFIX/nini` 若已存在且不归本安装器管（例如
`uv tool install nini` / `pipx install nini` 的 shim），脚本会拒绝覆盖并以退出码 1 报错，
给出两条渠道的切换命令（见 9. 排障）。

### 5.4 安装器到底做了什么（`--from-url`）

1. 拉清单：先试 `<base>/dl/<version>/latest.json`（指定版本时）、再试 `<base>/<version>/latest.json`、
   最后回落 `<base>/latest.json`；解析 `version` 与 `bundles.universal`。
2. 下载 bundle（`curl -fsSL --retry 3`），先比 `bytes`，再比 `sha256`。**不一致直接失败退出 1，
   不存在「降级安装」分支**。
3. 解包，逐个 wheel 对照 `packages[]` 的 sha256 再验一遍（防「bundle 内文件被换、bundle 外层
   hash 却对得上」这类情况）。没在清单里的 wheel 只告警。
4. 装进 `$NINI_CLI_VENV`：`uv venv` + `uv pip install --find-links <解包目录> nini==<version>`。
   升级时旧 venv 先 rename 成 `<venv>.old.<pid>`，新 venv 直接建在原路径；pip 失败或
   `nini --version` 自检失败 → 删新目录、把旧目录改名回去并报错退出。**装完一定有一个能跑的 `nini`。**
5. 软链 `$PREFIX/nini`。
6. 写元数据：`$NINI_CLI_VENV/version`（纯版本号）与 `$NINI_CLI_VENV/source.json`：

```json
{
  "schema": 1,
  "source": "url",
  "base_url": "https://nini.flygpt.cc",
  "manifest_url": "https://nini.flygpt.cc/dl/0.1.0/latest.json",
  "bundle_url": "https://nini.flygpt.cc/dl/0.1.0/dl/nini-0.1.0-bundle.tar.gz",
  "bundle_sha256": "f65cb2b1…",
  "version": "0.1.0",
  "installed_at": "2026-12-03T11:32:03Z",
  "venv": "/Users/me/.nini/cli"
}
```

`source.json` 是排障的主要证据：装了哪个版本、从哪个 base 装的、bundle 的 sha256 是多少。
源码/`--from-git` 安装时 `source` 分别是 `local` / `git`，记 `path`。

---

## 6. 回滚

```bash
# 回到某个已发布的旧版本
./scripts/install-cli.sh --from-url https://nini.flygpt.cc --version 0.0.9
# 或者彻底重来
rm -rf ~/.nini/cli ~/.local/bin/nini && ./scripts/install-cli.sh --from-url https://nini.flygpt.cc
```

所以**旧版本目录（`dl/<old>/`）不要删**，`--delete` 只作用于单个版本目录内部。站点上出问题时的
最快处置是把根 `latest.json` / `install.sh` 换回上一版的同时，把坏版本的 `dl/<version>/` 改名下线
（不要原地改 bundle，否则 sha256 与 `SHA256SUMS` 就对不上了）。

---

## 7. PyPI（可选补充，不阻塞主站发布）

主渠道不依赖 PyPI。要让 `pip install nini` / `uv tool install nini` 也能用，需要先处理 workspace
依赖：

1. **把 workspace 依赖改成 `==` 锁定**：目前 `nini`、`nini-cli` 等用的是 `[tool.uv.sources]` +
   `{ workspace = true }`，构建出的 wheel 元数据里是裸依赖名（`nini-cli`、`nini-core` …）。
   上传到 PyPI 后这些名字在索引里不存在，用户装不上。发布前必须改成
   `nini-cli == <version>` 这类精确版本，且所有成员包一起上传（先依赖方，后 `nini`）。
2. 逐个上传：`nini-protocol` → `nini-core` → `nini-client` → `nini-adapter` → `nini-service` →
   `nini-cli` → `nini`（`nini-relay` 可选）。每个包的 sha256 要与发布目录里一致。
3. 不要用 PyPI 当主渠道：放不下 bundle 与 `install.sh`，也替代不了「一个 URL 装一个 app」的体验。

`--from-url` 的清单格式刻意与 PyPI 解耦：将来加 PyPI 只是多一条安装路径，`latest.json` 不用改。

---

## 8. 验证记录（0.1.0，本地模拟 CDN）

```bash
./scripts/release-cli.sh
ls -R dist/release/0.1.0
(cd dist/release/0.1.0 && shasum -a 256 -c SHA256SUMS)     # → 全部 OK，退出 0

# 模拟 CDN
(cd dist/release/0.1.0 && python3 -m http.server 8899) &
NINI_CLI_VENV=/tmp/nini-cli-venv ./scripts/install-cli.sh \
  --from-url http://127.0.0.1:8899 --prefix /tmp/nini-bin --version 0.1.0
/tmp/nini-bin/nini --version                                 # → 0.1.0

# 篡改 bundle 一个字节后重装 → 退出 1，旧安装不受影响
```

三条真实结论：清单 + bundle 的 hash 校验拦住了被改动的字节；wheel 级校验拦住了「外层 hash 对、
内层被换」的情况；升级失败会回滚到旧 venv。

---

## 9. 排障

| 现象 | 原因 / 处置 |
| --- | --- |
| `could not fetch a release manifest` | 站点根没指对，或根 `latest.json` 没同步；先 `curl -fsSL <base>/latest.json` |
| `sha256 mismatch … refusing` | 文件被改、上传了一半、或中间缓存；重新上传并对照 `SHA256SUMS`，**不要**绕过校验 |
| `asked for X but … advertises Y` | `dl/X/latest.json` 不存在，回落到了根指针；先上传该版本目录 |
| `uv: command not found` | `curl -LsSf https://astral.sh/uv/install.sh \| sh` |
| 装完 `nini` 找不到 | `$PREFIX` 不在 PATH，按安装末尾提示加一行 `export PATH` |
| 升级后 `nini` 起不来 | 自检失败会自动回滚；看 `<venv>.old.*` 是否残留、重跑安装 |
| 依赖装不上 | 第三方依赖要走网络或 `UV_DEFAULT_INDEX` 镜像；离线场景按 5.2 准备 wheelhouse |
| `uv tool install nini` 报 `Executable already exists: nini (use --force to overwrite)` | 本机已有 `install-cli.sh` 装的 `~/.local/bin/nini` 软链；uv 不覆盖非自己管理的可执行文件。两条渠道互斥：改走 uv 渠道用 `uv tool install --force nini`（或 `rm ~/.local/bin/nini` 再装）；留在安装器渠道则重跑 `scripts/install-cli.sh`（切回前先 `uv tool uninstall nini`） |
