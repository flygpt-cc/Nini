# FAQ

17 个真实问题。每条答案都能在仓库代码或文档里找到依据；括号里给的是路径，不是猜测。

---

## 1. Nini 和 opencode 有什么区别？

opencode 是跑在一个终端里的编码 agent；Nini 是**把这台机器上的 agent 暴露给多个端远程控制**
的那一层。`nini-service` 独占会话、事件、工具、权限、文件和 PTY，CLI / Web / iOS / Android /
macOS 桌面都是同一份协议上的客户端；服务在 NAT 后面时经 relay 出站接入，链路 E2E 加密。
Nini 不重写 opencode 的模型生态：它可以导入 opencode 的 provider 配置、MCP 连接器和历史会话
（幂等，重复导入不产生重复数据）。

依据：`README.md`「架构」「三种连接方式」；`docs/adr/0001-architecture.md`；
`docs/IMPORT_OPENCODE.md`。

---

## 2. 需要公网 IP 吗？

不需要。三种方式：

- **直连**：本机 / 同网段 / VPN，填 service 地址 + `~/.nini/token`；
- **中继**：service 主动向外连 relay（`/v1/agent`），客户端连 relay 的
  `/v1/client?h=<code_hash>`，NAT 后面也能用；
- **开发 / Mock**：`?mock=1` 的内存假 service，无后端。

只有「自建 relay」才需要一台有公网入口的机器；普通用户不装 relay。

依据：`README.md`「三种连接方式」；`docs/adr/0001-architecture.md` 决策 4；
`apps/nini-service/nini_service/relay.py`（`AGENT_PATH = "/v1/agent"`）。

---

## 3. 安全吗？relay 能看到我的代码和对话吗？

设计目标是 relay **只见密文**：daemon 与客户端做端到端加密，relay 只转发不透明密文与
channel id，不解析业务帧；配对码只以单向指纹形式存在 relay；relay 不落库、不存 IP
（IP 只用于限流）。具体的密钥构造与威胁模型见 ADR-0002，产品介绍不展开。

但必须知道边界（ADR-0002 明确列出，不是「以后再说」）：

- 持有配对码或 `client_token` 的人就是合法客户端，能接入并解密；默认码可多端复用；
- 连接内**没有 PFS 轮换**（会话密钥握手时派生一次）；
- 通道内**没有帧计数器/重放保护**（AAD 只有 `channel_id`）；
- relay 仍可丢帧、延迟、断连（能拒绝服务，但不能读内容）；
- E2E 不防端点失陷（service/手机内存被读、恶意插件、被攻陷的系统）。

依据：`docs/adr/0002-relay-security.md`；`apps/nini-service/nini_service/e2e.py`；
`apps/nini-relay/nini_relay/protocol.py`。

---

## 4. 能否多人一起用？

可以**多客户端同时接**，但它不是多用户系统：

- 配对码默认 `single_use=false`，一个码可以同时让 CLI + Web + 手机接入；同一台机器也可以开
  多个桌面窗口；
- 所有客户端共享同一份会话、事件和审批队列，任何一个端都能批准/拒绝工具调用
  （`permission.resolved.by ∈ cli | web | mobile | system`）；
- 没有独立账号，也**不隔离数据**：`~/.nini/token` 仍是唯一的管理员凭据（host），拿到同一张
  配对码的人看到的是一样的工作区与会话。
- 有**访客名册与能力位**（v15 起，契约 §43.9）：host 可以在名册里给访客起名、加备注、标记
  角色，并按「按码覆盖 > 按人模板 > 默认」三档分配能力位；但这是**授权**而不是分账号——
  访客之间**没有**数据隔离，`token_quota_in/out` 目前只存不执行。

所以「两个人临时看同一个会话」可以；「给每个同事一套独立数据」仍然不支持，要做到数据隔离请用
不同的 `NINI_HOME` / workspace profile 起不同 service。

依据：`docs/adr/0002-relay-security.md` §3；`README.md`「安全边界」；
`apps/nini-service/nini_service/config.py`（单一 token）；`docs/CLI.md`「审批」；
`docs/protocol/contract-v1.md` §43.9（访客名册与三档策略）。

---

## 5. 模型怎么配？不配能用吗？

优先级是 **环境变量 > `~/.nini/providers.json` > 内置 echo**：

- 环境变量：`NINI_BASE_URL` / `NINI_API_KEY` / `NINI_MODEL`；
- 文件：`~/.nini/providers.json`（0600），支持多个 provider、`provider/model` 引用、
  `api_key_env` 间接引用；
- 都不配时 core 用内置 echo provider，只用于演示/测试，UI 必须标注「演示，无真实模型」。

CLI：

```bash
nini provider ls
nini provider import opencode
nini provider import ccswitch
nini provider add <name> --base-url ... --api-key-env ... --model ...
nini model ls
nini model use deepseek-mainland/deepseek-flash
```

注意 workspace 模式下，如果当前 workspace 没有 `providers.json`，会回退到根
`~/.nini/providers.json`（provider 凭据是机器级的）。

依据：`packages/nini-core/nini_core/providers.py`（文件头与 `provider_from_env`）；
`docs/PROVIDERS.md` §3/§4；`packages/nini-core/nini_core/runtime.py`。

---

## 6. 怎么从 cc-switch 导入已有 provider？

```bash
nini provider import ccswitch
```

它只读 `~/.cc-switch/cc-switch.db` 的 `providers` 表（`app_type='opencode'`），把
`settings_config` 里的 baseURL、模型清单映射成 Nini 的 provider；以 provider id 为键 upsert，
重复导入 0 新增。**默认不导入明文 key**：导入时写 `api_key_env` 引用，值留在你的环境变量里；
只有显式 `--store-key` 才会把明文写进 0600 的 `providers.json`，并给出警告。导入报告对 key
只显示前缀 4 位。

依据：`docs/PROVIDERS.md` §2/§3/§4；`packages/nini-core/nini_core/providers.py`
（`import_ccswitch` / `api_key_env` / `--store-key`）。

---

## 7. 数据存在哪？

默认 `~/.nini`（`NINI_HOME` 可改）。关键内容：

```text
~/.nini/
├── token                 # 直连 token（0600）
├── nini.db               # sessions / messages / parts / events + 访客名册/策略
├── pairing.json.migrated.<ts>  # 旧配对码文件：启动时已迁入 nini.db（只读留证，可删）
├── machine.json          # relay 地址、machine_id、machine_key
├── providers.json        # 模型 provider（0600）
├── mcp.json              # MCP 连接器（0600）
├── server_id
├── service.pid
├── logs/service.log
└── workspaces/<name>/    # 工作区 profile：token、nini.db、workspace.json、身份四件套
```

工作区模式下 daemon 的 home 是 `~/.nini/workspaces/<name>`，所以 token / db 也在那里。
relay 没有数据库，不存 payload。

依据：`apps/nini-service/nini_service/config.py`（`default_home` / `db_path` /
`token_path`）；`apps/nini-cli/nini_cli/workspace.py` 文件头；
`docs/OPERATIONS.md` §4.8；`docs/ARCHITECTURE.md` §6/§7。

---

## 8. 如何备份 / 迁移？

备份的核心是 `nini.db`（会话、消息、事件、seq）。工作区模式下路径是
`~/.nini/workspaces/<name>/nini.db`：

```bash
# 方式一：停服务后复制
# 方式二：在线一致性备份
sqlite3 ~/.nini/nini.db ".backup '/path/to/nini-$(date +%F).db'"
```

迁移整台机器时复制整个 `~/.nini`（含 `token`、`machine.json`、`providers.json`、
`mcp.json`、`workspaces/`）。注意：

- 复制 `token` 会让新机器沿用旧凭据；不想这样就在新机器上 `nini token rotate`；
- `machine.json` 复制过去后，relay 仍视其为同一台机器；
- relay 不需要备份（无库、无 volume）；
- 跨版本回滚前先备份，表结构是加列式的。

依据：`docs/OPERATIONS.md` §4.8「数据与备份」；`docs/DEPLOYMENT.md`（回滚前
`cp -a ~/.nini ~/.nini.bak-...`）；`packages/nini-core/nini_core/store.py`。

---

## 9. 如何卸载？

没有专门的 `nini uninstall` 命令，按安装方式手工清理：

1. **停服务**：桌面端托盘选「停止」；或读 `~/.nini/service.pid` 后 `kill`（CLI 当前没有
   `nini stop` 子命令，见 README「已知限制」）。
2. **删 CLI**：`rm ~/.local/bin/nini`（`scripts/install-cli.sh` 的默认 `PREFIX`）。
3. **删独立 venv 与源码**：`rm -rf ~/.nini/cli ~/.nini/src/Nini`（脚本默认
   `NINI_CLI_VENV=~/.nini/cli`、`NINI_SRC=~/.nini/src/Nini`）。
4. **删数据**：确认不再需要会话后 `rm -rf ~/.nini`（这会删 token、db、workspaces、provider
   配置；先按第 8 条备份）。
5. **桌面 / 手机**：把 `Nini.app` 拖进废纸篓；手机正常卸载 App。它们不在本机留业务状态。

依据：`scripts/install-cli.sh`（`SRC_DIR` / `VENV_DIR` / `PREFIX`）；
`README.md`「已知限制」；`docs/adr/0001-architecture.md`（客户端不存权威状态）。

---

## 10. iOS 装到自己手机上，为什么 7 天后打不开？

因为用的是 **免费个人 Apple Developer Team** 签名。`scripts/ios-device.sh` 的文件头写明：
免费个人团队产出的是 7 天有效期的构建，过期后重新跑脚本即可：

```bash
./scripts/ios-device.sh            # 自动找已连接的 iPhone
./scripts/ios-device.sh --team <TEAM_ID>
```

要长期使用，需要付费开发者账号（或用 TestFlight / App Store 分发）。模拟器不受此限制。

依据：`scripts/ios-device.sh` 第 7–10 行（"Free personal teams produce 7-day builds:
re-run this script when it expires."）；`docs/store/app-store-ios.md`（分发/审核章节）。

---

## 11. Android 连局域网 IP 为什么被拒？明文 HTTP 怎么配？

Android 的网络安全配置只允许对这些主机走明文 `http://`：

- `localhost`、`127.0.0.1`、`::1`、模拟器宿主别名 `10.0.2.2`；
- `.local`（mDNS 名，如 `macbook.local`）。

`<domain>` 条目匹配的是主机名，**不支持 CIDR**，所以 `http://192.168.1.10:4096` 这种字面
局域网 IP 会被平台拒绝。可选做法：用 `.local` 主机名、给 service 上 HTTPS、走 VPN，或自己
在 `network_security_config.xml` 里加 `<domain>` 条目。注意 UI 的 `serviceUrlProblem()` 只拦截
公网明文，私有 IPv4 在表单层会被放行，但 Android 平台仍会按上面的 XML 拒绝字面 IP——看到
「连接超时 / cleartext not permitted」时先按这条处理。

依据：`apps/mobile/plugins/withNetworkSecurityConfig.js`（生成的 XML 与注释）；
`apps/mobile/src/api/network-policy.ts`；`apps/mobile/app.json`（`NSAllowsLocalNetworking`）。

---

## 12. 能自建 relay 吗？怎么建？

可以，而且可用性重要时推荐自建。relay 是唯一建议公网暴露的组件。生产形态用
`deploy/docker-compose.prod.yml`（relay + Caddy 自动 TLS）：

```bash
cd deploy
cp prod.env.example prod.env && chmod 600 prod.env
$EDITOR prod.env                 # RELAY_DOMAIN / ACME_EMAIL
docker compose -f docker-compose.prod.yml up -d --build
curl -s "https://$RELAY_DOMAIN/health"
```

只想先在本机试，用 `deploy/docker-compose.yml`（只有 relay，TLS 自己用 Caddy/nginx 终止）：

```bash
cd deploy && docker compose up -d --build
curl -s http://127.0.0.1:4097/health
```

要点：

- 容器以非 root 运行、`read_only: true`、无 volume；relay 崩溃重启后客户端按 `seq` 重连重放；
- relay 只说 `ws://`，公网必须由 Caddy / nginx / 云 LB 终止 TLS 成 `wss://`，并转发
  WebSocket upgrade；
- 反代空闲超时要大于 `NINI_RELAY_PONG_TIMEOUT`（默认 60s）；
- 按真实 IP 限流时设 `NINI_RELAY_TRUST_PROXY=1`，且只允许可信反代设 `X-Forwarded-For`；
- service 侧默认连官方中继（`wss://relay.flygpt.cc`），`nini pair` 直接取码；自托管设
  `NINI_RELAY_URL=wss://relay.example.com`，关闭设 `NINI_RELAY_URL=off`。

依据：`docs/OPERATIONS.md` §1；`deploy/docker-compose.yml`；`deploy/README.md`；
`docs/DEPLOYMENT.md` §1。

---

## 13. 断线会丢消息吗？

已提交到 service 的数据不会丢：事件先落 sqlite 再推订阅者，`seq` 在 service 内全局单调递增
（`events.seq` 主键）；客户端重连带 `?since=<last_seq>`，service 先补 `seq > since` 的历史再切
live。积压超过重放上限（5000）时 service 发 `resync.required`，客户端用 session snapshot 重建，
仍不会丢。

会「失败」的是**断线期间尚未提交的请求**：中继模式下连接断开时未完成的 RPC 会立刻以
`rpc_disconnected` reject，而不是挂到超时；重试时带上同一个 `client_request_id`，
服务端 24h 内会返回同一个 `message_id`，不会重复写消息。长回合在服务端继续跑，重连后能看到
后续事件。

依据：`packages/nini-core/nini_core/bus.py` 文件头；`apps/nini-service/nini_service/ws.py`；
`docs/API.md` §1/§2；`apps/mobile/README.md`（`rpc_disconnected` / `rpc_offline`）。

---

## 14. 支持 Windows 吗？

**未支持。** 当前发布物与测试矩阵里没有 Windows：

- 桌面端是 Tauri 2 的 **macOS** 壳（`apps/desktop`，README 与 ADR-0001 的端表）；
- computer-use 明确「仅 macOS，Linux 与 Windows 未实现」（`docs/COMPUTER_USE.md`）；
- 安装脚本是 bash（`scripts/install-cli.sh`），CI 只跑 Ubuntu 与 macOS job
  （`.github/workflows/ci.yml`），没有 Windows 构建或测试。

Python 的 CLI / service 理论上能在 Windows 上跑，但仓库没有支持承诺、没有测试证据，
所以按「未支持」处理。需要 Windows 端的话，先开 feature request 讨论范围。

依据：`docs/adr/0001-architecture.md` 决策 5 的端表；`docs/COMPUTER_USE.md`（平台表）；
`scripts/install-cli.sh`；`.github/workflows/ci.yml`。

---

## 15. Intel Mac（x86_64）还能装吗？

能，但依赖里有一条与机型相关的上限：`cryptography` 到 **48.x** 为止。

`cryptography` 从 49.0 起只为 macOS 出 **arm64** wheel，Intel 能用的
`macosx_10_9_universal2` wheel 停在 48.0.1。所以 `apps/nini-service/pyproject.toml` 写的是
`cryptography>=48,<49`：如果写 `>=49`，uv 在这类机器上找不到预编译包，只能退到源码编译，
而编译需要 Rust 工具链 —— 装一个 CLI 不该要求用户先装 rustup。

先确认自己的机器：

```bash
uname -m                             # x86_64 = Intel；arm64 = Apple Silicon
sysctl -n machdep.cpu.brand_string   # 例：Intel(R) Core(TM) i7-9750H CPU @ 2.60GHz
```

真的遇到「这个平台没有 wheel」时，安装脚本会在动现有安装之前停下，报的是根因：

```
install-cli: this platform has no prebuilt wheel for cryptography <49,>=48
             Intel macOS (x86_64) is supported only up to 48.x; see docs/FAQ.md
```

（在没有这道预检的版本里，同样的场景用户看到的是
`PermissionError: [Errno 13] ... /puccinialin/rustup-init/rustup-init.lock` ——
uv 在后台自己抓 Rust 工具链时撞上缓存锁，完全看不出是「你的平台没有预编译包」。）

Apple Silicon 与 Linux 不受这条限制（49+ 有 arm64 wheel）。等产品明确放弃 Intel Mac 之后，
再把上限抬到 49。

依据：`apps/nini-service/pyproject.toml`（依赖与注释）；`scripts/install-cli.sh`
（`native_preflight` / `native_dep_specs`）；PyPI 上 `cryptography` 48.0.1 与 51.0.1 的
wheel 列表（48.0.1 含 `macosx_10_9_universal2`，51.0.1 只有 `macosx_11_0_arm64`）。

---

## 16. 如何贡献？

先读 [`CONTRIBUTING.md`](../CONTRIBUTING.md)。最短版本：

1. `uv sync` + `pnpm install`；`make lint` / `make test` / `make e2e` 三绿；
2. 从 `main` 开 `feat/<scope>` 或 `fix/<scope>`，不直接推 `main`；
3. 提交信息用 Conventional Commits（`feat(service): ...`、`fix(cli): ...`）；
4. 改协议必须**同时**改 `packages/nini-protocol` 模型、导出的 JSON Schema、TS SDK 与
   web/mobile 类型镜像、契约文档与测试——禁止只改一端；
5. 改 CLI/TUI 附 `nini` 行为说明（命令、关键输出、退出码、截图）；
6. 用 PR 模板填测试证据；UI 改动必须附截图。

安全问题不要开公开 Issue，按 [`SECURITY.md`](../SECURITY.md) 发 `security@flygpt.cc`。

依据：`CONTRIBUTING.md`；`docs/adr/0001-architecture.md` 决策 2；`README.md`「已知限制」。

---

## 17. 用 install-cli.sh 装过之后，再跑 `uv tool install nini` 报 `Executable already exists: nini` 怎么办？

报错原文：

```text
error: Executable already exists: nini (use `--force` to overwrite)
```

**原因**：两条安装渠道互斥，`~/.local/bin/nini` 只能归一个安装器所有。本机已有
`scripts/install-cli.sh` 建的软链（指向 `~/.nini/cli/bin/nini`），而 uv 不会覆盖不是自己
管理的可执行文件——不是包坏了，也不是安装损坏。

两条渠道混用的表现不同：

- `uv tool install nini` 拒绝并退出 2，报上面的错误，软链不动（`Executable already exists: nini`
  是 uv 的报错，pipx 不会报这句）；
- `pipx install nini` 退出码 0，只打印警告 `⚠️ File exists at ~/.local/bin/nini and points to ... pipx leaves it in place instead of linking it to ...` 并保留现有软链，PATH 上的 `nini`
  仍是旧渠道（`pipx list` 显示 `nini (symlink missing or pointing to unexpected location)`）。

反过来，`install-cli.sh` 也拒绝覆盖 `uv tool` / `pipx` 的 shim 并以退出码 1 报错。

选一条渠道并留在上面：

- **继续用安装器渠道**：升级就是重跑 `scripts/install-cli.sh`（这条渠道没有
  `uv tool upgrade nini`，不要混用 uv）。
- **改走 uv / PyPI 渠道**：`uv tool install --force nini`，或先删软链再装：
  `rm ~/.local/bin/nini && uv tool install nini`。
- **从 uv 渠道切回安装器**：先 `uv tool uninstall nini`（它会删掉 `~/.local/bin/nini`），
  再重跑 `scripts/install-cli.sh`。
- **改走 pipx 渠道**：`pipx install --force nini`（会替换 `~/.local/bin/nini` 为 pipx 的
  软链），或先删软链再 `pipx reinstall nini`。已有别的渠道占用软链时，光跑
  `pipx install nini` 不够。
- **从 pipx 渠道切回安装器**：先 `pipx uninstall nini`（它只删 pipx 自己拥有的软链，外来的
  不动），再重跑 `scripts/install-cli.sh`。
- **想两边都留**：用 `--prefix <other-dir>` 把安装器装到别的目录。

依据：`README.md`「Install channels are mutually exclusive」；`README.zh-CN.md`
「两条安装渠道互斥」；`docs/PUBLISH.md` §7/§8；`docs/RELEASE.md`「排障」；
`scripts/install-cli.sh`（`ensure_prefix_linkable` / `prefix_link_is_ours`）。
