# 发布到公共社区（PyPI / GitHub Releases / Homebrew）

- 状态：现行
- 日期：2026-12-03
- 依据：本地 `./scripts/publish-pypi.sh --build-only` 全流程实测（10 个包、20 个分发件，
  `twine check` 20/20 PASSED，临时 venv 里 `nini --version` 输出 `0.4.6`）
- 相关：[`RELEASE.md`](RELEASE.md)（自建静态下载站主渠道）、[`DEPLOYMENT.md`](DEPLOYMENT.md)

## 1. 渠道分工

| 渠道 | 角色 | 谁在用 | 维护方式 |
| --- | --- | --- | --- |
| `nini.flygpt.cc`（自建静态站） | **国内主渠道**，安装器默认解析 | `install.sh` / `install-cli.sh` | `scripts/release-cli.sh` + rsync |
| PyPI | **公共发现渠道**，`pipx/uv/pip install nini` | 海外用户、CI、想用虚拟环境的开发者 | `scripts/publish-pypi.sh` + CI（opt-in） |
| GitHub Releases | **镜像 + 可审计**（同一批 wheel、`SHA256SUMS`、`latest.json`） | 想下载单个文件/核对校验和的人 | `.github/workflows/release.yml` |
| Homebrew tap | 便利渠道（可选） | macOS 用户 | `packaging/homebrew/nini.rb.tmpl` |

三个渠道发的是**同一批 wheel**：`publish-pypi.sh` 产出的 `dist/pypi/<version>/` 既是 PyPI 的上传源，
也是 GitHub Release 的资产（含 `latest.json` / `SHA256SUMS` / `install.sh`）。自建站那份由
`release-cli.sh` 产出，内容是同一组包的 `uv build` 结果——两边版本号必须一致，靠
`bump-version.py --check` 兜底。

**上 PyPI 的 10 个名字**（前 9 个已由本项目占用，`nini-acp-bridge` 随本次发布占用）：

```
nini            nini-cli        nini-service    nini-core
nini-client     nini-protocol   nini-adapter    nini-relay
nini-computer-use               nini-acp-bridge
```

`examples/echo-agent` **不发布**：它是示例。`nini-computer-use` 是 macOS 专用 MCP server，
作为 `nini` 的 macOS 条件依赖发布（wheel 内嵌 `native/main.swift`），因此必须在
PyPI / 自建站上可解析；其版本号仍由 `bump-version.py` 一起 bump，保持 workspace 一致。

`nini-acp-bridge` 是 §25 Runtime Adapter ↔ ACP 的翻译层（`docs/ACP-BRIDGE.md`）。
它现在是 `nini-cli` 的依赖，只为把 `nini-acp-bridge` 这个 console script 装进
`~/.nini/cli`——否则配了 `[[runtime.agents]]` 的机器启动就报 `command not found`。
它依赖 `nini-adapter` + `nini-protocol`，上传顺序必须排在两者之后、`nini-cli` 之前。

## 1b. 发布矩阵：什么是对外产品，什么只是依赖

对外只有 **4 个产品入口**；其余 Python 包之所以上 PyPI，只是因为 `pip` 必须能解析到它们，
用户不会直接安装，也不需要单独宣传。

| 产物 | 用户拿到的方式 | 渠道 | 独立版本线 |
| --- | --- | --- | --- |
| **CLI / TUI** | `pipx install nini`、`install.sh`、`brew install` | PyPI + 自建站 + Homebrew | 跟随 `nini` 版本 |
| **桌面 macOS** | `.dmg` | GitHub Releases + 自建站 | 跟随 `nini` 版本 |
| **桌面 Windows** | `.msi` / `.exe` | GitHub Releases + 自建站 | 跟随 `nini` 版本 |
| **iOS + iPadOS** | App Store（同一 binary，`supportsTablet`） | App Store | 商店版本号，可独立 |
| **Android** | Google Play（AAB）+ 可选 APK 旁载 | Play / 直接下载 | 商店版本号，可独立 |

不出独立产物的：**TUI 就在 CLI 包里**，**iPad 就是 iOS 那个包**，**Web 控制台是托管的**
（`nini.flygpt.cc`，自建用户取 CI 的 `nini-web-*.tar.gz`）。

| 包 | 上 PyPI 的理由 | 要不要宣传 |
| --- | --- | --- |
| `nini` | 元包，`pipx install nini` 的唯一入口 | 要（这是安装命令） |
| `nini-cli` | 提供 `nini` 命令与 TUI | 间接（被 `nini` 依赖） |
| `nini-service` | daemon，`nini` 依赖它 | 不要 |
| `nini-core` / `nini-client` / `nini-protocol` / `nini-adapter` | 内部库，依赖解析需要 | 不要，PyPI 页只需不空白 |
| `nini-computer-use` | macOS 上 `nini` 的条件依赖；提供 MCP server + Swift helper | 间接（macOS 用户随 `nini` 自动获得） |
| `nini-relay` | 自建中继的人才装 | **主推 Docker 镜像**，pip 包是附带 |
| `nini-acp-bridge` | `nini-cli` 的依赖；提供 `nini-acp-bridge` console script，`[[runtime.agents]]` 指向它 | 间接（随 `nini` 自动安装） |

### 对外发布的前置条件

| 平台 | 阻塞项 | 影响 |
| --- | --- | --- |
| macOS 桌面 | Apple Developer Program（$99/年）+ 公证 | 未签名 dmg 会被 Gatekeeper 拦 |
| iOS / iPadOS | 同上 | 当前是 7 天个人签名，无法上架 |
| Windows 桌面 | 代码签名证书（可选） | 未签名会有 SmartScreen 警告，可先发 |
| Android | Google Play 开发者账号（$25 一次性） | 没有账号只能旁载 APK |

推荐顺序：CLI（自建站已可用 → PyPI 补完 → 贴 GitHub Release 链接）→ 桌面（等 Apple 账号做
签名与公证）→ iOS/iPadOS 与 Android（等商店账号）。

## 2. 一次性人工动作（只做一次）

以下都需要人在网页上操作，脚本不代劳，也需要凭证：

1. **注册 PyPI 账号**（<https://pypi.org/account/register/>）并**开启 2FA**——PyPI 强制要求，
   没开 2FA 无法创建 API token。
2. **创建 API token**：Account settings → API tokens → Add API token。
   - 一个 token 要覆盖上 PyPI 的全部 10 个项目：`nini, nini-acp-bridge, nini-adapter,
     nini-cli, nini-client, nini-computer-use, nini-core, nini-protocol, nini-relay,
     nini-service`。新项目在 PyPI 上还不存在时，先用 Account-scoped token 完成首次上传，
     之后换成覆盖这 10 个项目的 token。
   - 本地只放进环境变量，**不要提交**：`export UV_PUBLISH_TOKEN=pypi-...`
     （`~/.pypirc` 亦可，脚本两者都认）。
   - 同一个 token 存成仓库 secret：Settings → Secrets and variables → Actions →
     New repository secret → 名字 `PYPI_API_TOKEN`（CI 兜底 job 用它）。
3. **GitHub 仓库 Settings → Environments** 新建 `pypi`。
   建议加 Required reviewers（发布前二次确认），并限制 deployment branches 为 tag
   （`v*` 走 tag 触发）。`environment: pypi` 只用于审批与审计，**不是上传的前提**：
   CI 用 secret `PYPI_API_TOKEN` 上传，不做 trusted publishing。
4. **仓库变量** Settings → Variables → Actions：`PUBLISH_TO_PYPI = true`。
   **默认留空**：留空时工作流只出 GitHub Release，不碰 PyPI，避免误发。
5. （可选）`NPM_REGISTRY` / `CARGO_MIRROR`：桌面端/web 构建走镜像用，与 PyPI 无关。

### 两条发布路径与为什么不用 OIDC

- **主路径（真实发布靠它）**：本地 `./scripts/release-all.sh X.Y.Z`，用上面那个 API token
  一次覆盖 10 个包。
- **兜底路径**：CI 的 `publish-pypi` job，opt-in（`vars.PUBLISH_TO_PYPI == 'true'` 才跑），
  用仓库 secret `PYPI_API_TOKEN` 重传同一批已经构建好的 dists。

**不用 OIDC trusted publishing**：`pypa/gh-action-pypi-publish` 用 OIDC 换到的 token
只对一个 PyPI 项目有效，而这个 job 一次要传 10 个项目、20 个分发件。v0.4.21 到 v0.6.1
每一版都因此失败，报错是：

```
403 Invalid API Token: OIDC scoped token is not valid for project 'nini-acp-bridge'
```

job 里的 `skip-existing: true` 只跳过 **PyPI 返回「同名文件已存在」** 的那些文件；
鉴权错误、网络错误、元数据被拒仍然报红。它的稳态就是「已存在」——主路径
`release-all.sh` 已经把这 10 个包传过了，兜底 job 再跑一次时同名文件必然已存在，
应当跳过而不是报红。

## 3. 每次发版的流程

```bash
# 0) 先本地验一遍（不联网上传）
./scripts/publish-pypi.sh --dry-run
#    -> 打包 10 个包、twine check、装进全新 venv 跑 `nini --version` / `nini --help`

# 1) 改版本号（11 个 pyproject + 5 个 package.json + tauri.conf.json + Cargo + uv.lock）
python3 scripts/bump-version.py 0.1.1
python3 scripts/bump-version.py --check          # 必须 ok: 30 files agree on version 0.4.6

# 1b) 手工同步包内 __version__（bump-version 只报告不改，见 §4 的说明）
#     apps/nini-cli/nini_cli/__init__.py
#     apps/nini-service/nini_service/__init__.py
#     apps/nini-computer-use/nini_computer_use/__init__.py

# 2) 提交并打 tag
git add -A && git commit -m "chore(release): v0.1.1"
git tag v0.1.1 && git push origin main --tags

# 3) CI（.github/workflows/release.yml）自动做：
#    version-check  -> tag 与全部 manifest 不一致就停
#    python-dist    -> publish-pypi.sh --build-only --smoke（含 twine check 与安装冒烟）
#    publish-pypi   -> 仅当 vars.PUBLISH_TO_PYPI == 'true'，用 secret PYPI_API_TOKEN
#                      上传 10 个包（兜底；主路径是本地 release-all.sh）
#    github-release -> 上传 wheel/sdist + install.sh + SHA256SUMS + latest.json
```

没开 CI 上传（或 CI 上传失败）时，本地补发：

```bash
UV_PUBLISH_TOKEN=pypi-... ./scripts/publish-pypi.sh --upload
```

新包（PyPI 上还不存在的项目名）首次发布交给 `./scripts/release-all.sh X.Y.Z`：它会先
`publish-pypi.sh --build-only` 生成 staged 产物，用**同一份**文件先 `uv publish` 新项目，再跑
`publish-pypi.sh --upload`。这样不会重演 0.4.7 那次「先单传了 release-cli 的 wheel，随后
publish-pypi 传 staged 版本时 sha 不一致」。只补发某个已有包时仍用上面的命令。

上传顺序固定为依赖顺序，失败立刻停并打印「已上传哪些 / 还剩哪些」：

```
nini-protocol -> nini-core -> nini-client -> nini-adapter
-> nini-service -> nini-relay -> nini-acp-bridge -> nini-cli -> nini
```

`nini` 最后：它依赖 `nini-cli` + `nini-service`，先传它会让 `pip install nini`
短暂解析失败。`nini-relay` 不属于依赖链（没有包依赖它），但顺序里也先于 CLI。
`nini-acp-bridge` 依赖 `nini-adapter` + `nini-protocol`，被 `nini-cli` 依赖，
所以必须在 `nini-cli` 之前上传——顺序错了 `pip install nini-cli` 会解析失败。

### 重发历史 tag

Actions → release → Run workflow，填已存在的 tag（如 `v0.1.0`）。所有 job 都
`checkout: ref=${{ env.RELEASE_TAG }}`，不会构建默认分支。

## 4. 为什么需要 staging（内部依赖必须钉死）

workspace 里 `nini-cli` 依赖的是裸名字 `nini-core`，靠 `[tool.uv.sources]` 的
`workspace = true` 解析。直接 `uv build --all-packages` 出来的 wheel 里写的是：

```
Requires-Dist: nini-core          # PyPI 上装不下来（裸名字 + 浮动版本）
```

`publish-pypi.sh` 因此先把每个包拷进临时目录，在**副本**上做两件事，再 `uv build`：

1. `[tool.uv.sources]` 整段删除；
2. `[project]` / `[project.optional-dependencies]` 的依赖数组里，内部包名改成
   `nini-core==0.1.1` 这种精确钉版本。

产物核对（发版前跑一遍）：

```bash
unzip -p dist/pypi/0.1.1/nini_cli-*.whl '*/METADATA' | grep Requires-Dist
# 期望：Requires-Dist: nini-client==0.1.1 / nini-core==0.1.1 / nini-protocol==0.1.1
```

工作区文件一个字节都不动（`git status` 在 dry-run 后应仍是原来的改动）。

`bump-version.py` 覆盖：11 个 `pyproject.toml`（含 workspace 根）、5 个
`package.json`、`apps/desktop/src-tauri/tauri.conf.json`（决定
`CFBundleShortVersionString`）、`Cargo.toml` + `Cargo.lock`（`cargo --locked`）、
以及 `uv.lock` 里每个 workspace member 块（`uv sync --frozen`）。

`__version__` 字面量（`nini_cli/__init__.py`、`nini_service/__init__.py`、
`nini_computer_use/__init__.py`、`nini_acp_bridge/__init__.py`）也纳入清单：
`--check` 会对漂移报错并返回非 0，`bump-version.py <ver>` 会同步改写。
`nini_cli` 决定 `nini --version`、`nini_service` 决定 `/health`、
`nini_computer_use` 决定 `nini-computer-use --version` 的显示值。

`apps/mobile/app.json` 的 `expo.version` 是 **商店展示版本**，固定为软著 V1.0
filing 的 `1.0.0`，不跟 monorepo 发版号走；脚本把它当 `PINNED` 跑一致性校验
（被误改会报错），但不会 bump 它。CI 的 python job 跑 `--check` 硬门禁。

## 5. 回滚

| 渠道 | 能做什么 | 不能做什么 |
| --- | --- | --- |
| PyPI | `yank`（隐藏但可被 `==` 精确安装）、发新补丁版本 | **不能删除**，也**不能覆盖**已发布的版本号 |
| GitHub Release | 改成 draft、删除 release 与 tag | 已下载的资产无法收回 |
| 自建站 | 换 `latest.json` 指回旧版本目录 | 旧目录仍需保留 |

PyPI yank：

```bash
# 网页：https://pypi.org/manage/project/nini/releases/
# 或 API：twine 无 yank 子命令，用 pypi 网页操作最省事
```

一次坏发布的标准动作：`bump-version.py 0.1.2` → 重新走 §3 → 在 PyPI 上 yank
`0.1.1`。**不要**试图重传 `0.1.1`（PyPI 直接 400）。

## 6. Homebrew（可选）

`packaging/homebrew/nini.rb.tmpl` 是模板，`brew install` 前必须填：

1. 从 PyPI 取 wheel 的 URL 与 sha256：

   ```bash
   curl -fsSL https://pypi.org/pypi/nini/json \
     | jq -r '.urls[] | select(.packagetype=="bdist_wheel") | "\(.url)\n\(.digests.sha256)"'
   ```

2. 替换模板里的 `{{WHEEL_URL}}` / `{{SHA256_WHEEL}}` / `{{VERSION}}`；
3. `brew update-python-resources --print-only nini` 生成依赖 `resource` 块，粘进模板；
4. 推到 tap 仓库（`<user>/homebrew-nini`），用户侧：

   ```bash
   brew tap <user>/nini && brew install nini
   ```

每次发版都要刷新一次（依赖是 hash 钉死的），**不要求自动化**。

## 7. 常见失败

| 现象 | 原因 | 处理 |
| --- | --- | --- |
| `File already exists` / 400 `This filename has already been used` | PyPI 不允许覆盖版本 | bump 版本重发；旧版本 yank |
| `pip install nini` 报找不到 `nini-core` | 内部依赖没钉版本（直接用 `uv build --all-packages` 的结果） | 用 `publish-pypi.sh` 重新构建，检查 METADATA |
| `403 Invalid or non-existent authentication information` | token 过期 / scope 不覆盖该包 / 用了 `__token__` 之外的用户名 | 重发 token，并更新仓库 secret `PYPI_API_TOKEN` |
| `403 ... isn't allowed to upload to project 'nini-adapter'` | `PYPI_API_TOKEN` 的 scope 没覆盖这个项目 | 在 PyPI 重发 token 并勾上全部 10 个项目；改完重跑 job，已传的文件由 `skip-existing` 跳过 |
| `Ignoring version: requires-python` | `requires-python = ">=3.12"`，用户 Python 太低 | 提示升级；不要为本机降级元数据 |
| `包名被占` | `nini` 等 10 个名字被别人抢注 | 只能改名字（会破坏依赖链），或发到私有 index |
| twine `Too many top-level members in sdist archive` | 把 GitHub bundle `.tar.gz` 当 sdist 检查了 | 只 check wheel + 各包 sdist（脚本已按构建清单精确传入） |
| CI `version-check` 红 | tag 与 `pyproject.toml` 不一致 | `bump-version.py <tag 版本>` 后重新打 tag |
| `uv tool install nini` 报 `error: Executable already exists: nini (use \`--force\` to overwrite)`（exit 2，软链不动） | 本机已有 `install-cli.sh` 装的 `~/.local/bin/nini` 软链，uv 不覆盖非自己管理的可执行文件（不是包坏了） | 两条渠道互斥：`uv tool install --force nini`（或先 `rm ~/.local/bin/nini`）；要留在安装器渠道则继续重跑 `install-cli.sh`，不要混用。`uv tool uninstall nini` 会删掉它自己的 `~/.local/bin/nini`，切回安装器需重跑 `scripts/install-cli.sh` |
| `pipx install nini` 退出码 0，但 `nini` 还是旧渠道；警告 `File exists at ~/.local/bin/nini and points to ... pipx leaves it in place instead of linking it to ...`，`pipx list` 显示 `nini (symlink missing or pointing to unexpected location)` | 本机 `~/.local/bin/nini` 已被 `install-cli.sh` 或 `uv tool` 占用；pipx 装进自己的 venv 但不覆盖外来的软链/文件（也不回滚，退出码仍是 0） | 切到 pipx 渠道：`pipx install --force nini`（实测会替换 `$PIPX_BIN_DIR/nini`），或 `rm ~/.local/bin/nini && pipx reinstall nini`。切回安装器：`pipx uninstall nini` 后重跑 `scripts/install-cli.sh`（pipx 只删自己拥有的软链，外来的不动） |

## 8. 发版后自检（贴到 release notes 或群里）

```bash
# 公共渠道 —— 在干净环境（新容器 / 临时 HOME）里跑。
# 本机若已有 install-cli.sh 装的 ~/.local/bin/nini，uv 会报
# `Executable already exists: nini (use --force to overwrite)`——那是渠道冲突，不是包坏了。
# 确认要覆盖本机安装时用 `uv tool install --force nini`，或先删 `~/.local/bin/nini`。
# pipx 则不同：它会警告 `File exists at ~/.local/bin/nini ... pipx leaves it in place`、
# 仍以 0 退出，但 PATH 上的 nini 还是旧渠道；要真正切换用 `pipx install --force nini`。
uv tool install nini && nini --version
pipx install nini && nini --version
pip download --no-deps -d /tmp/x nini==0.1.1 && ls /tmp/x

# GitHub 镜像完整性
curl -fsSL https://github.com/flygpt-cc/Nini/releases/download/v0.1.1/SHA256SUMS

# 自建站（国内主渠道）
curl -fsSL https://nini.flygpt.cc/latest.json | head -5
```

`--dry-run` 本身也会打印等价的三步提示，本地即可确认「从 PyPI 包结构能装能跑」。

## 9. 与自建下载站的关系

- 自建站（`nini.flygpt.cc`）是**国内主渠道**：`install.sh` 默认从它解析 `latest.json`，
  `--from-url` / `--version` 都走它。PyPI 不能替代它（国内直连 PyPI 经常超时）。
- PyPI 是**公共发现渠道**：解决「我知道 nini，想 `pip install`」这一批人，以及 CI 里
  需要一个稳定公共 index 的场景。
- 两边是同一批 wheel：版本号由 `apps/nini-cli/pyproject.toml` 单一来源，`release-cli.sh`
  与 `publish-pypi.sh` 都从它取版本；`bump-version.py --check --expect v<tag>` 保证
  11 个 pyproject 与 tag 三者一致。
- 固定顺序：先本地 dry-run → 打 tag → CI 出 GitHub Release → 再允许 PyPI 上传。
  PyPI 一旦发出去不能覆盖，所以它排在最后一道闸。
