# 贡献指南

感谢你愿意改进 Nini。Nini 是一个「一个 daemon 独占状态、五个端共用一份协议」的项目，
所以最重要的两条规则是：**状态只经 service**、**协议只在一处定义**。下面的流程都是为了
让这两条规则在协作中不被绕过。

- 行为准则：[`CODE_OF_CONDUCT.md`](CODE_OF_CONDUCT.md)
- 安全漏洞：不要开公开 Issue，按 [`SECURITY.md`](SECURITY.md) 私信报告
- 使用问题：先看 [`docs/FAQ.md`](docs/FAQ.md) 与 [`SUPPORT.md`](SUPPORT.md)

---

## 1. 开发环境

| 依赖 | 版本 | 说明 |
| --- | --- | --- |
| Python | **3.12** | 由 `uv` 管理；根 `pyproject.toml` 的 `requires-python = ">=3.12"` |
| uv | 最新稳定版 | 安装：`curl -LsSf https://astral.sh/uv/install.sh \| sh` |
| Node.js | **≥ 24** | 本地开发要求（README「5 分钟上手」）；CI 的 `web` / `desktop-windows` job 也用 **Node 24**（`.github/workflows/ci.yml`），本地与 CI 主版本保持一致 |
| pnpm | **10** | 仓库 `package.json` 固定 `packageManager: pnpm@10.34.5`，建议 `corepack enable` |
| Rust | stable | 只有改 `apps/desktop`（Tauri 2）时需要 |

一次性准备：

```bash
git clone https://github.com/flygpt-cc/Nini.git && cd Nini
uv sync          # Python workspace：service / cli / relay / core / protocol / client / computer-use
pnpm install     # web / mobile / desktop / TS SDK
scripts/gate.sh --install   # pre-push 门禁：git config core.hooksPath=.githooks
```

**`--install` 不是可选项。** `core.hooksPath` 是**本地配置**，`git clone` 不会把它带下来：
新克隆里 `.githooks/pre-push` 这个文件在（它是被跟踪的），但 **git 不会执行它**，
`git push` 因此没有任何门禁，也不会有任何提示。装了之后 `git push` 才会跑
`scripts/gate.sh --fast`（3 s – 4:30，看动了哪个成员）。一个 clone 装一次即可，
该 clone 的所有 `git worktree` 共用这个设置（`core.hooksPath` 存在 `.git/config` 里）。
没装时 `scripts/gate.sh --status` / `--fast` / `--full` 都会明确打印
`NOT INSTALLED`（T1160）。细节见 [`docs/DEV-GATE.md`](docs/DEV-GATE.md#install)。

日常校验：

```bash
make lint        # ruff check + ruff format --check + eslint + prettier --check
make test        # pytest（apps + packages）+ pnpm -r test（web/sdk tsc 等）
make e2e         # 真 relay + 真 service + CLI/Web/App 三个中继客户端
make e2e-web     # 无头浏览器对真 service（直连 + 中继）
```

`make lint` / `make test` / `make e2e` 三个都通过，才具备开 PR 的条件。

**本地命令与 CI job 的对应关系**（`.github/workflows/ci.yml`，按 CI 里的名字）：

| 本地命令 | CI job / step | 说明 |
| --- | --- | --- |
| `make lint`（= `lint-py` + `lint-ts`） | `style` job（`Ruff lint` + `Ruff format check` + `Shellcheck` + `Gate selftest`）+ `web` job 的 `ESLint` + `prettier --check apps/web/scripts` | 代码风格检查单独成 job，**不会**挡住测试。**prettier 全仓尚未进 CI**（见下），只有本地 `make lint` 会跑全仓 |
| `make test` 的第一行 `uv run pytest -q` | `python` job 的 `Pytest` | 该 job 里 pytest 之前只有 checkout / 版本一致性 / uv sync，**没有任何 lint 或 format 步骤** |
| `make test` 的第二行 `pnpm -r --if-present run test` | `web` job 的 `Test (web + mobile + TS SDK)` | 就是 `package.json` 的根 `test` script；web / mobile 的 `tsc --noEmit` 与 `scripts/*.test.mjs` 断言、SDK 的 tsc + node 测试都在这里 |
| `make e2e` | `e2e` job（`Three-end E2E`） | 只在 main、PR、tag、手动触发时跑 |
| — | `web` job 的 `Build SDK` / `Build web console` | 本地无对应命令，`pnpm -r run build` 可近似 |
| — | `desktop` / `desktop-windows` job 的 `cargo check` | macOS / Windows 各一次（`cargo check --locked` 可本地复现） |

CI 的分工是刻意的：**风格检查（ruff format）与测试分开报**。格式化问题只让 `style` 变红，
`python` 的 pytest 结果照样产出 —— 之前把 `ruff format --check` 放在 `Pytest` 前面，连续多次
main 红在 format 上而测试被 skip，等于丢掉了测试信号。

**prettier 目前只在本地跑全仓，CI 只检查 `apps/web/scripts`**（T1119 把 CI 的 `web` job
限定到 `pnpm exec prettier --check apps/web/scripts`；T898 实测全仓
`pnpm exec prettier --check .` 仍有 **471 个文件**不满足，2026-12-15）。所以本地 `make lint`
现在会在 prettier 这一步报一堆格式问题——那是存量债务，不是你这次改动引入的。想确认自己没添新问题：

```bash
pnpm exec prettier --check <你改过的文件>   # 只查自己动过的文件
pnpm exec prettier --write <你改过的文件>   # 顺便格式化（不要 --write .，那是全局重排）
```

一次性的全仓格式化单独开 PR；合入后 CI 的 `web` job 再把 `prettier --check .` 加回来（放在
build 之后、测试步骤之后）。

---

## 2. 分支模型

- `main` 受保护，**不直接推送**，所有改动走 PR。
- 功能分支：`feat/<scope>`，例如 `feat/tui-keymap`、`feat/providers-import`。
- 缺陷分支：`fix/<scope>`，例如 `fix/cli-workspace-token`。
- 文档 / 构建 / CI：`docs/<scope>`、`chore/<scope>`、`ci/<scope>`。
- 一个 PR 只做一件事。跨端的大改先开 Issue 对齐，再拆成可独立评审的小 PR。

PR 合并前必须满足：

1. `make lint`、`make test`、`make e2e` 全绿（或说明为何某一步不适用，并给出替代证据）。
   CI 侧对应 `style` / `python` / `web` / `desktop` / `desktop-windows` / `e2e` 六个 job：风格检查（`style`）与
   测试（`python`、`web` 的 Test）分开报红，所以「`style` 红了但 pytest 绿」不是通过，是要修的
   格式问题；反过来「pytest 红」也不会被风格问题掩盖。（prettier 暂未进 CI，见 §1。）
2. 改动落在自己声明的范围内，不顺手重构无关模块。
3. 涉及协议、迁移或用户可见行为时，PR 描述里写清兼容性与回滚方式。

---

## 3. 目录结构导览

```text
apps/
  nini-service/       FastAPI daemon（唯一状态源：REST + WS + PTY + files + sqlite + relay 客户端）
  nini-cli/           Typer CLI（serve/status/ls/new/run/attach/token/pair/doctor/workspace/mcp/provider/import）
  nini/               单一 `nini` 发行版：把 CLI 与本地 daemon 打成一个包
  nini-relay/         公网 relay（配对码哈希、通道多路复用、心跳、限流；只见密文）
  nini-computer-use/  computer-use MCP server（屏幕捕获 + 输入注入，macOS）
  web/                React + Vite 控制台（直连 / 中继 / mock）
  mobile/             Expo React Native（iOS + Android，直连 / 中继，含 RPC 写通道）
  desktop/            Tauri 2 macOS 壳（内嵌 web，加托盘/通知/深链/多窗口）
packages/
  nini-protocol/      pydantic 协议模型 + JSON Schema（唯一真源）
  nini-core/          agent 引擎：事件总线、sqlite store、provider、工具、权限
  nini-client/        Python 客户端 SDK（CLI 使用）
  nini-sdk-ts/        TypeScript 客户端 SDK（HTTP / relay / E2E）
scripts/              dev.sh、smoke_service.sh、e2e_*.py、install-cli.sh、ios-device.sh、release.sh
docs/                 ADR、CLI 能力矩阵、API 去重语义、部署/运维、Provider、导入、TUI、FAQ
deploy/               relay 的 Dockerfile、compose、Caddy/nginx/systemd 示例
```

改代码前先确认它属于哪一层：**协议在 `packages/nini-protocol`，状态在 `apps/nini-service` +
`packages/nini-core`，客户端只做展示与传输**。桌面壳不实现协议，移动端与 Web 不存权威状态。

---

## 4. 提交信息规范

使用 [Conventional Commits](https://www.conventionalcommits.org/)，格式：

```text
<type>(<scope>): <subject>
```

常用 `type`：`feat`、`fix`、`refactor`、`docs`、`test`、`chore`、`build`、`ci`、`perf`。
常用 `scope`：`protocol`、`core`、`service`、`cli`、`tui`、`web`、`mobile`、`desktop`、
`relay`、`crypto`、`mcp`、`providers`、`pty`、`deploy`、`docs`、`ci`、`test`、`pkg`。

示例（均来自本仓库历史）：

```text
feat(protocol): contract v1.1 models, snapshot/items envelope, TS SDK client
fix(cli): status reads workspace db, token and pid instead of root paths
feat(service): idempotent prompt/event writes and opencode session import engine
docs(providers): model/provider config, opencode free-tier facts and cc-switch import
refactor(sdk): move http/relay transports into @nini/sdk-ts; web/mobile consume SDK
```

要求：

- subject 用祈使句、小写开头、不加句号；一条提交只表达一个意图。
- 行为变化写进正文：为什么改、影响哪些端、怎么验证。
- 不把格式化、重命名和逻辑改动混在同一条提交里。

---

## 5. 新增协议字段 / 事件类型的流程

协议是五端唯一的共同语言。**禁止只改一端**：只改 Python 模型、只改 TS 类型、或只改某个
客户端，都会让另外几端在运行时才炸。完整流程：

1. **改模型**：在 `packages/nini-protocol/nini_protocol/models.py` 增加字段或
   `EventType` 成员；字段默认值要保证旧客户端能忽略未知字段（契约 §7 的向前兼容约定）。
2. **导出 Schema**：
   ```bash
   uv run python packages/nini-protocol/scripts/export_schema.py
   uv run python packages/nini-protocol/scripts/export_schema.py --check   # CI 模式
   ```
   生成物在 `packages/nini-protocol/schema/*.json` 与 `index.json`，必须一起提交。
3. **判断版本**：字段只增不改、旧端可忽略时不升 `PROTOCOL_VERSION`；改变已有字段语义、
   删除字段或改变事件顺序保证时，才升版本并在 PR 里写迁移说明。
4. **同步契约文档**：更新本仓库引用的契约文档（README/ADR 中指向的
   `docs/protocol/contract-v1.md`；
   请在 PR 里贴可访问链接与变更段落）。同时更新相关 ADR（`docs/adr/`）与
   `docs/ARCHITECTURE.md`。
5. **同步 SDK 与各端类型**：`packages/nini-sdk-ts/src/types.ts`、`apps/web/src/lib/types.ts`、
   `apps/mobile/src/api/types.ts` 目前是手抄镜像（README「已知限制」已登记）；改字段时三处
   必须一起改，并在 PR 里列出对照。长期方向是从 JSON Schema 生成类型。
6. **补测试**：`packages/nini-protocol/tests` 的模型/序列化测试、`packages/nini-core` 的
   事件测试、以及受影响的 service / web / mobile 测试。跨端行为变化必须补 `make e2e` 覆盖。
7. **写兼容性**：旧客户端遇到新事件类型应忽略；新客户端遇到旧 service 应降级或提示升级。
   PR 描述里明确「旧 service + 新客户端」「新 service + 旧客户端」两种组合的行为。

只改一端的 PR 会被要求补齐后再评审。参考 ADR 0001 的决策 2：协议变更应当是**一个 PR**，
同时包含模型、Schema、TS 类型与兼容性说明。

---

## 6. 测试要求

| 改动类型 | 最低测试要求 |
| --- | --- |
| `packages/nini-protocol` | 模型/序列化单测 + `export_schema.py --check` |
| `packages/nini-core` | `uv run pytest packages/nini-core`（事件 seq/重放、store、工具、权限） |
| `apps/nini-service` | `uv run pytest apps/nini-service`（REST/WS、幂等、relay、PTY） |
| `apps/nini-cli` | `uv run pytest apps/nini-cli`；**附 `nini` 行为说明**（见下） |
| `apps/web` | `pnpm -C apps/web test`（`tsc --noEmit` + `scripts/*.test.mjs` 断言）+ 受影响时 `make e2e-web` |
| `apps/mobile` | `pnpm -C apps/mobile test`（`tsc --noEmit` + `node scripts/*.test.mjs`，与 `make test` / CI 同一条命令） |
| `apps/desktop` | `cargo check --manifest-path apps/desktop/src-tauri/Cargo.toml` + 手测清单 |
| 跨端 / relay / 协议 | `make e2e`，并在 PR 里贴运行输出与 run id（如有） |

**改 CLI / TUI 必须附「`nini` 行为说明」**，至少包含：

- 触发的命令与参数（例如 `nini run "hi" --json`）；
- 期望的 stdout / stderr 关键行（可用代码块粘贴真实输出）；
- 退出码（0 成功、2 参数错误、非 0 失败）与超时/中断行为；
- TUI 改动附截图或录屏（说明终端主题、尺寸）；
- 若改了 `docs/CLI.md` 的能力矩阵，同步勾选对应端的可达路径（ADR-0003 要求 CLI 与桌面
  能力对等，不允许只存在于 GUI 的能力）。

单测不要依赖真实时钟、外部网络或本机 zsh 启动文件；E2E 才允许起真实子进程。

**测试里的临时目录（T944/T955）：**

- **不需要** Node 从该目录解析 workspace 依赖（纯函数、`tsc --outDir` 输出等）→ 用
  `os.tmpdir()` + `mkdtempSync(path.join(tmpdir(), 'nini-…-'))`，并在 `test.after` 删除
  这个自己的子目录；
- **需要** Node 沿着目录向上找到根 `node_modules` 解析 workspace 包时 → 放在
  `<repo>/node_modules/.cache/<唯一前缀>`，并且**必须自己 `mkdirSync(dir, { recursive: true })`
  或 `mkdtempSync(prefix)`**。**不许依赖「某人跑过某条命令（`expo export` 等）才存在的目录」** ——
  T944 的教训是：干净安装下该目录不存在，测试链在 77/104 个文件处 exit=1，后面 27 个文件
  从未执行却没有任何一行提示；
- 清理：`test.after` 只删**自己的**子目录；**不要删共享的 `node_modules/.cache` 根目录**——
  Expo/Metro 等工具把缓存放在同一处，删根目录会误伤并行测试与本地缓存；测试自己
  `mkdir` 出来的空 `.cache` 根目录没有任何副作用，留着即可。

---

## 7. 本地起服务与三端联调的最短路径

### 7.1 service + Web（一条命令）

```bash
make dev                         # service :4096 + web :5173，Ctrl-C 一起停
cat ~/.nini/token                # 直连 token
open http://127.0.0.1:5173/      # 连接页填 http://127.0.0.1:4096 + token
```

`make dev` 等价于 `uv run python -m nini_service --port 4096` 加
`pnpm -C apps/web exec vite --host 127.0.0.1 --port 5173 --strictPort`（见 `scripts/dev.sh`）。

### 7.2 CLI

```bash
uv run nini status
uv run nini doctor
uv run nini new
uv run nini run "hello"
uv run nini attach
```

### 7.3 本机验证 relay（NAT 链路的替身）

```bash
# 终端 A：relay
uv run nini-relay --host 127.0.0.1 --port 4097 --text-logs

# 终端 B：让 service 主动外联
NINI_RELAY_URL=ws://127.0.0.1:4097 uv run python -m nini_service --port 4096

# 终端 C：取 10 位 Crockford 配对码（默认 300s，可多端复用）
uv run nini pair
```

Web 连接页切「中继」，填 `ws://127.0.0.1:4097` 与配对码；移动端同理。中继链路的完整
三端回归用 `make e2e`，浏览器真链路用 `make e2e-web`。

### 7.4 移动端 / 桌面端

```bash
pnpm -C apps/mobile start          # Metro :8081；详见 apps/mobile/README.md
make desktop-dev                   # Tauri dev，自动起 Vite :5173
```

移动端真机直连需要 service `--host 0.0.0.0`；Android 的明文策略只允许本机、模拟器别名与
`.local`（见 `apps/mobile/plugins/withNetworkSecurityConfig.js`），局域网字面 IP 请走
`.local`、HTTPS 或 VPN。

---

## 8. PR 之前自检

- [ ] 分支名符合 `feat/*` / `fix/*` / `docs/*`，没有直接改 `main`。
- [ ] `make lint`、`make test`、`make e2e` 通过（或写明不适用的原因与替代证据）。
- [ ] 改动文件都在本 PR 声明的范围内。
- [ ] 协议改动已同时更新模型、Schema、SDK/各端类型、契约文档与测试。
- [ ] CLI/TUI 改动附行为说明；UI 改动附截图。
- [ ] 没有提交密钥、token、`~/.nini` 数据或本机路径。
- [ ] 改 `*.sh` 时，变量后紧跟中文全角字符（`（` `：` `，` `。` `「`）必须写成 `${VAR}`：bash 3.2 会把紧跟的全角字符吞进变量名，`set -u` 下报 `unbound variable`、否则静默变空串，且 `bash -n` 查不出来。
- [ ] 更新了 `CHANGELOG.md` 的 `Unreleased`（用户可见变化时）。

提交 PR 时使用 `.github/pull_request_template.md`，把「测试证据（命令 + 输出）」填成可复现的
真实结果，而不是「本地跑过了」。
