# Nini 发布与部署手册

面向三类人：**第一次把 Nini 部署到公网的人**、**每次发版的人**、**出事要回滚的人**。
架构与安全取舍见 `docs/adr/0001-architecture.md` / `docs/adr/0002-relay-security.md`；
日常运维排障见 `docs/OPERATIONS.md`；relay 容器细节见 `deploy/README.md`。

所有示例里的 `example.com`、证书/密钥都是占位符，**必须替换**。
本手册不含任何真实域名或密钥。

---

## 0. 发布物一览

| 产物 | 从哪来 | 部署到哪 | 谁消费 |
| --- | --- | --- | --- |
| Python wheels/sdists | `uv build --all-packages`（release CI 的 `python-wheels`） | 任意 Python 3.12 环境 / 私有索引 | `nini-service`、`nini-cli`、`nini-relay` |
| Web 静态包 | `pnpm -C apps/web build` → `apps/web/dist` | nginx / 任意静态托管 + CDN | 浏览器 |
| Relay 镜像 | `deploy/relay.Dockerfile` → GHCR | 公网 VPS（唯一必须公网暴露的组件） | service 与所有客户端 |
| macOS 桌面 `Nini.app` / `.dmg` | `pnpm -C apps/desktop tauri build` | 用户 Mac（Developer ID 签名 + 公证） | 本机用户 |
| iOS 包 | Expo / Xcode archive | TestFlight → App Store | iPhone/iPad |
| Android AAB | Expo / Gradle | Play Console 内测轨道 → 正式轨道 | Android |

发布版本号只有一个来源：仓库根 `pyproject.toml` 的 `version`。`scripts/release.sh`
把它同步到所有 workspace 包、`package.json`、`tauri.conf.json`、`Cargo.toml` 和锁文件。

---

## 1. 环境变量

### 1.1 relay（`deploy/relay.Dockerfile` / `nini-relay`）

| 变量 | 默认 | 生产建议 | 说明 |
| --- | --- | --- | --- |
| `NINI_RELAY_HOST` | `127.0.0.1` | `0.0.0.0`（容器内） | 监听地址 |
| `NINI_RELAY_PORT` | `4097` | `4097` | 监听端口 |
| `NINI_RELAY_LOG_LEVEL` | `INFO` | `INFO` | `DEBUG` 会打印每帧元数据，别长期开 |
| `NINI_RELAY_ACCESS_LOG` | `0` | `0` | uvicorn 访问日志（健康检查会刷屏） |
| `NINI_RELAY_PING_INTERVAL` | `25` | `25` | 对机器 ping 间隔（秒） |
| `NINI_RELAY_PONG_TIMEOUT` | `60` | `60` | 超时踢机器；**反代空闲超时必须大于它** |
| `NINI_RELAY_PAIRING_TTL` | `300` | `300` | 配对码默认有效期 |
| `NINI_RELAY_MAX_PAIRING_TTL` | `3600` | `3600` | 配对码有效期上限 |
| `NINI_RELAY_CLIENT_TOKEN_TTL` | `604800` | `604800` | 重连令牌有效期（秒，7 天）；`0` = 永不过期（opt-out） |
| `NINI_RELAY_MAX_PAYLOAD` | `16777216` | 默认 | 单个桥接帧解码后上限（16 MiB；装下 10 MiB `files.raw` 的 rpc 结果） |
| `NINI_RELAY_RATE_LIMIT_PER_MIN` | `60` | `120` | 每 IP 每分钟连接/配对次数 |
| `NINI_RELAY_TRUST_PROXY` | `0` | `1`（仅当 Caddy/nginx 是唯一入口） | 信任 `X-Forwarded-For`；直接暴露时**必须为 0** |
| `NINI_RELAY_BACKEND` | `memory` | `file`（单容器；重启不掉配对） | `memory` 重启即丢；`file`（0.4.24+）落一个 SQLite 文件；`redis` 仅在多实例共享注册表时需要 |
| `NINI_RELAY_REGISTRY_PATH` | `~/.nini/relay/registry.db` | `/data/registry.db`（配合卷） | `backend=file` 时的落盘路径 |
| `NINI_RELAY_REDIS_URL` | `redis://127.0.0.1:6379/0` | — | `backend=redis` 时生效 |
| `NINI_RELAY_ENV` | `dev` | `prod` | Redis key 前缀 `nini:{env}:` |

### 1.2 nini-service（守护进程）

| 变量 | 默认 | 说明 |
| --- | --- | --- |
| `NINI_HOME` | `~/.nini` | token、`machine.json`、sqlite 所在目录（0700） |
| `NINI_WORKSPACE` | 当前目录 | 默认工作区；命令行 `--workspace` 优先 |
| `NINI_RELAY_URL` | `wss://relay.flygpt.cc` | 官方中继默认启用；写 `off`/`none`/`disabled`/空 = 不连中继，写 `wss://…` = 自托管 |
| `NINI_MACHINE_ID` | 自动生成 | 机器可读名（`mac-1`），用于后台定位 |
| `NINI_MACHINE_KEY` | 自动生成 | 32B urlsafe，写入 `~/.nini/machine.json`（0600） |
| `NINI_RELAY_ENABLED` | `1` | `0` 关闭外联（`/api/relay/pair` 返回 503），即使已配置 URL |
| `NINI_E2E` | `required` | `off` 仅用于受信任的本机/测试链路 |
| `NINI_RUNTIME` | `core` | `stub` 只用于测试 |
| `NINI_NO_WATCH` | 空 | `1` 关闭文件监听 |
| `NINI_BASE_URL` / `NINI_API_KEY` / `NINI_MODEL` | OpenAI 官方 | 模型供应商（OpenAI 兼容） |
| `NINI_TOKEN` | — | **CLI/脚本**读它覆盖 `~/.nini/token`；service 自己写 token 文件 |

### 1.3 Web 控制台

控制台**没有构建期环境变量**：连接页里填 service 地址（`http://127.0.0.1:4096` 或
`https://service.example.com`）和 token，relay 地址由 service 下发。可选 `VITE_*`
变量见 `.env.example`，但当前代码不依赖它们。

---

## 2. Web 静态站点

```bash
pnpm install --frozen-lockfile
pnpm -C apps/web build               # 输出 apps/web/dist
tar -czf nini-web-$(cat package.json | jq -r .version).tar.gz -C apps/web/dist .
```

服务器上（本仓库生产用 Caddy，静态根是 `/opt/nini/web`，由
`/opt/nini/docker-compose.yml` 挂进 caddy 容器的 `/srv/nini`；若用 nginx，把下面的
root 换成你的目录并配上 `deploy/nginx-web.conf`）：

```bash
sudo mkdir -p /opt/nini/web
sudo tar -xzf nini-web-0.2.0.tar.gz -C /opt/nini/web
# nginx 部署才需要：
# sudo cp deploy/nginx-web.conf /etc/nginx/conf.d/nini-web.conf
# sudo $EDITOR /etc/nginx/conf.d/nini-web.conf   # 域名、证书、root
# sudo nginx -t && sudo systemctl reload nginx
```

要点（`deploy/nginx-web.conf` 已实现）：

- `try_files $uri $uri/ /index.html`：SPA 深链接不 404。
- `index.html` `no-store`；`/assets/*` 一年 immutable（Vite 文件名带 hash）。
- 安全头：HSTS、`X-Content-Type-Options`、`X-Frame-Options: DENY`、
  `Referrer-Policy`、`Permissions-Policy`；CSP 默认注释掉，先用 report-only 观察
  `connect-src`（需放行 `wss://relay.example.com` 与 service 地址）。

**回滚**：解压上一个版本的 tarball 覆盖 `/opt/nini/web` 即可（`index.html` 不缓存，
用户刷新即生效；旧 `/assets` 可保留一两个版本便于回滚）。

### 2.1 自动部署（GitHub Actions）

`.github/workflows/deploy-web.yml` 把上面的手工步骤搬进 CI。**它只部署 Web
静态站**，不会碰 relay / 桌面 / 移动端（那些在 `release.yml`）。

**触发方式**

| 触发 | 用途 |
| --- | --- |
| push tag `v*` | 发版时随 tag 自动构建并部署（`scripts/release.sh` 推 tag 即生效） |
| push `main`（改了 web bundle 的路径） | 合入 `main` 即自动部署：`paths` 命中 `apps/web/**`、`packages/nini-{sdk-ts,client-data,game-runtime,creative,classic-games}/**`、`pnpm-lock.yaml`、`pnpm-workspace.yaml`、`tsconfig.base.json`、`scripts/deploy-web.sh`、`.github/workflows/deploy-web.yml` 之一时触发。那 5 个包是因为 vite alias / tsconfig `paths` 把它们的源码直接编进 `apps/web/dist`；在 `apps/web/vite.config.ts` 新增 alias 时要把对应包加进 `paths` |
| `workflow_dispatch` + `ref` | 手动部署任意分支 / tag / SHA，默认 `main` |
| `workflow_dispatch` + `rollback: true` | 不构建，直接把服务器上最新的备份还原回去 |

> push 触发的部署与 `ci.yml` 并行（`build` 只跑 `pnpm -C apps/web build`，不跑测试）；
> 部署脚本在解包前会把旧根目录快照成 `<root>.bak-<ts>`，冒烟测试失败则 job 变红、
> 线上保持上一版或可用 `rollback: true` 还原。

**需要的 Secrets**（仓库 Settings → Secrets and variables → Actions → *Secrets*）

| 名称 | 必填 | 说明 |
| --- | --- | --- |
| `WEB_DEPLOY_HOST` | 是 | 跑静态站的服务器主机名 / IP（生产是 Caddy） |
| `WEB_DEPLOY_USER` | 是 | SSH 用户；建议专用 `deploy` 用户，不要用 root（见下方安全提示） |
| `WEB_DEPLOY_SSH_KEY` | 是 | 该用户私钥（PEM 全文，可多行） |
| `WEB_DEPLOY_PATH` | 否 | 静态根目录，默认 `/opt/nini/web`（Caddy 的 `/srv/nini` 来源）。早期 nginx 时代的 `/var/www/nini` 已不再对外服务 |
| `WEB_DEPLOY_PORT` | 否 | SSH 端口，默认 `22` |

还有一个**变量**（Variables，不是 Secret）：`WEB_DEPLOY_URL`，冒烟测试访问的公网
地址，默认 `https://nini.flygpt.cc`。

配置示例：

```bash
# 私钥：从文件读入，不要粘贴到命令历史里
gh secret set WEB_DEPLOY_SSH_KEY < ~/.ssh/nini_deploy_ed25519

gh secret set WEB_DEPLOY_HOST --body deploy.example.com
gh secret set WEB_DEPLOY_USER --body deploy
gh secret set WEB_DEPLOY_PATH --body /opt/nini/web
gh secret set WEB_DEPLOY_PORT --body 2222            # 可选，默认 22
gh variable set WEB_DEPLOY_URL --body https://web.example.com   # 可选

gh secret list                                       # 确认名字（值不会显示）
```

**缺 secret 时不会变红**：workflow 先跑 `preflight` job，缺 `WEB_DEPLOY_HOST` /
`WEB_DEPLOY_USER` / `WEB_DEPLOY_SSH_KEY` 任一项就以 `enabled=false` 结束并输出一条
notice，`deploy` 被跳过，整个 run 仍是绿的（本地 fork 通常没有这些 secret）。
`WEB_DEPLOY_PATH` / `WEB_DEPLOY_PORT` 有默认值，可以不设。

**手动触发**

```bash
# 部署 main
gh workflow run deploy-web.yml --ref main

# 部署某个 tag / 分支 / SHA
gh workflow run deploy-web.yml --ref main -f ref=v0.4.11

# 回滚（不构建，还原服务器上最新备份）
gh workflow run deploy-web.yml --ref main -f rollback=true
```

也可以直接在 GitHub 的 **Actions → deploy-web → Run workflow** 里选 `ref` 和
`rollback`。

**同一个脚本，不是两套流程**

CI 不重新实现安装逻辑：它把 `scripts/deploy-web.sh` 和 tarball scp 到服务器临时
目录（`/tmp/nini-web-<run_id>/`），然后调用

```bash
bash deploy-web.sh <tarball> /opt/nini/web
# 或
bash deploy-web.sh --rollback /opt/nini/web
```

所以「备份 → 解包 → 权限归位 → 校验 `index.html` 引用 `/assets/`」在 CI 和手工
部署里是同一份代码。手工部署也建议直接用它，别再手敲 `tar -xzf`：

```bash
bash scripts/deploy-web.sh nini-web-0.4.11.tar.gz /opt/nini/web
```

脚本会先把现有目录复制成 `/opt/nini/web.bak-YYYYmmdd-HHMMSS`，保留最近 5 份，
并在 `/opt/nini/web.deploy-last` 记录最近一次部署的 tarball 与备份路径。

**部署流程与失败行为**

`preflight`（查 secret）→ `build`（`pnpm install --frozen-lockfile`、`pnpm -C
apps/web build`、打包 `nini-web-<sha>.tar.gz` 上传 artifact）→ `deploy`（scp 脚本
+ 包 → 远端执行脚本 → 从 runner 冒烟测试）：

```bash
curl -fsS https://…/ -o /tmp/index.html && grep -q '/assets/' /tmp/index.html
# 再取 index.html 里第一个 /assets/*.js 并断言 HTTP 200
```

任一步失败 → job 变红（不会在坏站点上留一个绿 run），并在 step summary 里写明
「已备份、备份命名规则、以及回滚命令（UI 的 `rollback: true` 或服务器上的
`deploy-web.sh --rollback`）」。并发用 `concurrency: deploy-web` +
`cancel-in-progress: false`：两次部署排队而不是互相覆盖。

**前提**

- GitHub 托管的 runner 必须能 SSH 到服务器（默认 22，或你自己设的
  `WEB_DEPLOY_PORT`）。服务器在私网 / 只允许跳板时，改用自托管 runner 并让它与
  目标机同网。
- `WEB_DEPLOY_USER` 要么是静态根目录（`WEB_DEPLOY_PATH`）的属主，要么有该脚本的
  `NOPASSWD` sudo 权限；workflow 先尝试以该用户直接写入，写不了才回退
  `sudo -n`，两者都不行会给出明确报错。

---

## 3. Relay（Docker + Caddy）

### 3.1 镜像

relay 没有发布到镜像仓库：发布时在 VPS 上按 tag 原生构建（`release.yml` 的
`deploy-relay`），自建部署也用同一个 Dockerfile 本地构建。

```bash
docker build -f deploy/relay.Dockerfile -t nini-relay:0.4.24 .
# 国内网络可加：--build-arg PIP_INDEX_URL=https://pypi.tuna.tsinghua.edu.cn/simple
# 或者用生产 compose（build context 已经是仓库根）：
docker compose -f deploy/docker-compose.prod.yml --env-file deploy/prod.env up -d --build
```

镜像特征：`python:3.12-slim`、只装 relay 包、非 root（uid 10001）、
`HEALTHCHECK` 打 `/health`、预期 `read_only: true`。`NINI_RELAY_BACKEND=file`
（0.4.24 起）只需要一个 `/data` 卷；`memory` 后端不需要卷，但重启会丢配对。

### 3.2 生产编排（单机）

```bash
cp deploy/prod.env.example deploy/prod.env
chmod 600 deploy/prod.env
$EDITOR deploy/prod.env          # RELAY_DOMAIN / ACME_EMAIL
docker compose -f deploy/docker-compose.prod.yml --env-file deploy/prod.env config   # 先校验
docker compose -f deploy/docker-compose.prod.yml --env-file deploy/prod.env up -d
docker compose -f deploy/docker-compose.prod.yml ps          # relay healthy, caddy healthy
curl -sS https://relay.example.com/health
# {"ok":true,"name":"nini-relay","version":"0.2.0","machines":0,"clients":0,...}
```

这个文件里做了什么：

- **relay**：只读根文件系统、`cap_drop: ALL`、`no-new-privileges`、`tmpfs /tmp`、
  无 volume、CPU 0.5 / 内存 256M 上限、json-file 日志轮转（10m×3）、`init: true`、
  `stop_grace_period: 30s`。**不发布端口**，只在内部 `edge` 网络给 Caddy 用。
- **Caddy**：只发布 80/443（含 HTTP/3 UDP），`Caddyfile` 只读挂载，可写状态只有
  `caddy_data`（证书）和 `caddy_config`，`NET_BIND_SERVICE` + `CHOWN` 之外全部丢弃。
- `NINI_RELAY_TRUST_PROXY=1` 只因为 Caddy 是唯一入口；如果绕过 Caddy 直连 relay，
  必须改回 `0`，否则限流可被伪造的 `X-Forwarded-For` 绕过。

### 3.3 Caddy 与 WebSocket

`deploy/Caddyfile` 用 `{$RELAY_DOMAIN:relay.example.com}` 取域名，
`reverse_proxy relay:4097 { flush_interval -1 }`。Caddy **自动**转发
`Upgrade`/`Connection` 并进入全双工；不需要（也不应该）手写 60s 空闲超时——
relay 每 25s ping，60s 没 pong 就踢机器，反代超时更短会导致重连风暴。

> **TLS 证书**：首次启动 Caddy 会向 Let's Encrypt 申请证书，要求 DNS 已指向本机、
> 80/443 从公网可达。证书保存在 `nini-caddy-data` 卷里，**不要** `docker compose down -v`。

### 3.4 云主机最小配置与容量

**结论（保守值）**：1 vCPU / 1 GiB 内存的机器，单 relay 实例建议**不超过 200 个
并发 WebSocket 连接**（机器 + 客户端合计），其中**同时活跃推送的不超过 50 个**。
纯待机（连接多、几乎无帧）可到 ~500，但不要按这个数字做容量规划。

依据：

1. relay 无状态、不解析 payload、不落盘，每个连接的成本是「一个 uvicorn/asyncio
   WebSocket 对象 + 每个通道几十 KB 缓冲」，与消息大小无关（大帧直接转发）。
2. 镜像基线 RSS 实测 **约 38 MiB**（`python:3.12-slim` + fastapi/uvicorn，
   空载健康检查后 `docker stats`，命令见下），Caddy 约 30–40 MiB，系统与 docker
   约 150–250 MiB。
3. 1 GiB 扣掉上述固定开销后约剩 600–700 MiB 给连接缓冲，按每连接 64–128 KiB
   估算，内存上限在数千级；**真正的瓶颈是 1 个 vCPU 的帧转发与 JSON 校验**——
   双向各 200 个活跃流式连接就会把单核打满并抬高 ping 延迟。
4. 因此把内存上限当成安全边界、把 CPU 当成容量边界，取「200 总连接 / 50 活跃」
   作为保守规划值。

实测基线（可复现）：

```bash
docker run -d --name relay-probe --read-only --tmpfs /tmp:size=16m \
  --cap-drop ALL --security-opt no-new-privileges \
  -p 4097:4097 nini-relay:ci
sleep 6 && docker stats --no-stream --format '{{.MemUsage}}' relay-probe   # ≈38 MiB
curl -s http://127.0.0.1:4097/health
docker rm -f relay-probe
```

扩容顺序：先升 CPU（2C 再评估一次连接数上限），再考虑多实例——但 **V1 不支持多副本
跨实例路由**（ADR-0002），需要粘性路由或 Redis 注册表后才能横向扩。

### 3.5 升级 / 回滚

```bash
# 升级：checkout 新 tag，重新构建镜像
git fetch --tags && git checkout v0.4.24
docker compose -f deploy/docker-compose.prod.yml --env-file deploy/prod.env build relay
docker compose -f deploy/docker-compose.prod.yml --env-file deploy/prod.env up -d relay
curl -sS https://relay.example.com/health

# 回滚：checkout 上一个 tag，重复上面两条
# relay 无状态、无迁移；客户端按 seq 自动补发，滚动窗口内事件不丢
```

重启代价：所有机器进入 1/2/4/8/16/30s 退避重连，客户端 `resume{since}` 补发；
期间新配对会返回 503 `relay_offline`（service 侧的 `/api/relay/pair`）。

---

## 4. nini-service

推荐用户级 systemd（`deploy/systemd/nini-service.service`）：

```bash
mkdir -p ~/.config/nini
install -m 600 /dev/null ~/.config/nini/service.env
$EDITOR ~/.config/nini/service.env      # NINI_RELAY_URL / NINI_MACHINE_KEY ...
mkdir -p ~/.config/systemd/user
cp deploy/systemd/nini-service.service ~/.config/systemd/user/
$EDITOR ~/.config/systemd/user/nini-service.service   # 改 --workspace 路径
systemctl --user daemon-reload
systemctl --user enable --now nini-service
loginctl enable-linger "$USER"
journalctl --user -u nini-service -f
```

服务必须跑在**用户态**：它能执行 shell、读写你的工作区，root 化等于把整台机器交出去。

**升级**：

```bash
cd ~/nini && git fetch --tags && git checkout v0.2.0
uv sync --frozen
systemctl --user restart nini-service
nini doctor          # token / service / 协议 / relay / workspace 五项
```

**回滚**：

```bash
cd ~/nini && git checkout v0.1.0 && uv sync --frozen
systemctl --user restart nini-service
```

注意：sqlite 在 `~/.nini/nini.db`，升级不会删除；跨大版本若 schema 变更，回滚前
先备份 `~/.nini`（`cp -a ~/.nini ~/.nini.bak-$(date +%F)`）。

---

## 5. macOS 桌面（Developer ID + 公证）

构建：

```bash
pnpm install --frozen-lockfile
pnpm -C apps/web build
pnpm -C apps/desktop tauri build --bundles dmg
# 产物：apps/desktop/src-tauri/target/release/bundle/dmg/Nini_<version>_aarch64.dmg
```

签名 + 公证（需要 Apple Developer Program 的 **Developer ID Application** 证书）：

```bash
APP="apps/desktop/src-tauri/target/release/bundle/macos/Nini.app"
DMG="apps/desktop/src-tauri/target/release/bundle/dmg/Nini_0.2.0_aarch64.dmg"

# 1) 深度签名（--options runtime 是公证的前提）
codesign --force --deep --options runtime --timestamp \
  --sign "Developer ID Application: Example Inc (TEAMID1234)" "$APP"
codesign --verify --deep --strict --verbose=2 "$APP"

# 2) 公证（用 App Store Connect API Key，避免把密码写进脚本）
xcrun notarytool submit "$DMG" \
  --key ~/.appstoreconnect/AuthKey_XXXXXXXXXX.p8 \
  --key-id XXXXXXXXXX --issuer 00000000-0000-0000-0000-000000000000 \
  --wait

# 3) 装订票据并验收
xcrun stapler staple "$DMG"
spctl -a -vv --type install "$DMG"
```

CI：`.github/workflows/release.yml` 的 `desktop-dmg` 目前**不签名**（
`APPLE_SIGNING_IDENTITY: "-"` + TODO）。上线前在仓库 Secrets 里加
`APPLE_CERTIFICATE`（base64 p12）、`APPLE_CERTIFICATE_PASSWORD`、
`APPLE_SIGNING_IDENTITY`、`APPLE_ID`、`APPLE_PASSWORD`（app-specific password）
或 `APPLE_API_KEY` 三类凭据，然后去掉 ad-hoc 身份。

未公证的包在用户机器上会被 Gatekeeper 拦（右键打开可绕过，但不能作为正式发布）。

**回滚**：dmg 是独立产物，让用户装回旧 dmg；服务端无需配合。降级后若
`~/Library/Application Support/app.nini.desktop` 里的设置格式不兼容，删除该目录即可。

---

## 6. iOS（TestFlight）

工程当前是 Expo（`apps/mobile/app.json`，`ios.bundleIdentifier = cc.flygpt.nini`）。

方式 A（EAS）：

```bash
cd apps/mobile
npx eas-cli login
npx eas-cli build -p ios --profile production      # 需要 eas.json 与 Apple 凭据
npx eas-cli submit -p ios --latest
```

> **T1208 现状：方式 A 不会打号。** EAS 在远端构建，不执行本地的
> `scripts/ios-build-stamp.sh`，产物 `Info.plist` 只有 `app.json` 的水位值
> `202612121512`，JS 里是哨兵 `dev / unknown`，「关于」显示
> `1.0.0 (未标注) · 未知`。在给 EAS 配 build hook 之前，要走「关于里有真实
> commit」的 TestFlight 包必须走下面的方式 B（或 `scripts/ios-device.sh` /
> `scripts/ios-ota.sh` 这两条已自动打号的通道）。

方式 B（本地 Xcode）——**漏打号的就是这一段**：原步骤 `prebuild` 后直接
`xcodebuild archive`，没有调用 `ios-build-stamp.sh`，产物里的
`CFBundleVersion` 会继承 `app.json` 的 `202612121512`，而 JS 是未打号哨兵
（「关于」显示未标注/未知）。正确顺序：

```bash
# 1) prebuild 生成 ios/（生成物不入库）
( cd apps/mobile && npx expo prebuild -p ios --clean )

# 2) 打号：可独立运行，不要求 git 干净（脏树 commit 带 -dirty 后缀）。
#    它把同一个 12 位单调号与短 commit 写进 app.json ios.buildNumber、
#    ios/Nini/Info.plist（已 prebuild 时）和 src/build-info.ts；expo.version 不动。
eval "$(./scripts/ios-build-stamp.sh --backup-dir /tmp/nini-stamp-backup)"
#    BUILD_NUMBER / BUILD_COMMIT_SHORT 现在是本次构建的号与 commit。

# 3) archive，把同一个号传给 Xcode
xcodebuild -workspace apps/mobile/ios/Nini.xcworkspace -scheme Nini \
  -configuration Release -archivePath apps/mobile/build/Nini.xcarchive \
  CURRENT_PROJECT_VERSION="$BUILD_NUMBER" archive

# 4) 上传前必须过的检查（exit 0 才允许下面的 export/upload）：
#    读归档产物 Info.plist:CFBundleVersion 和打进 JS 的 nini-build:<build>:<commit>
#    标记，不一致 / JS 仍是哨兵（打号排在了 Bundle 之后）/ 找不到标记都 exit 1。
./scripts/ios-build-stamp.sh --verify \
  apps/mobile/build/Nini.xcarchive/Products/Applications/Nini.app

# 5) 导出并上传
xcodebuild -exportArchive -archivePath apps/mobile/build/Nini.xcarchive \
  -exportOptionsPlist apps/mobile/ExportOptions.plist -exportPath apps/mobile/build/ipa
xcrun altool --upload-app -f apps/mobile/build/ipa/Nini.ipa -t ios \
  --apiKey "$ASC_KEY_ID" --apiIssuer "$ASC_ISSUER_ID"

# 6) 恢复源码（app.json 与 src/build-info.ts；Info.plist 是 prebuild 生成物）
./scripts/ios-build-stamp.sh --restore --backup-dir /tmp/nini-stamp-backup
```

注意顺序：`xcodebuild` 的 `CURRENT_PROJECT_VERSION` 必须与 `BUILD_NUMBER` 一致；
`--verify` 检查的是**产物里的 JS 标记**，不是源码——如果打号脚本排在 Metro
「Bundle React Native code and images」之后，plist 会是新号而 JS 还是
`nini-build:dev:unknown`，`--verify` 会明确报「unstamped sentinel」并失败。
`scripts/ios-device.sh` 与 `scripts/ios-ota.sh` 也已在编译后调用同一个
`--verify`。结论：**按上述方式 B 走，TestFlight 包可以在「关于」看到真实
commit；没有过 `--verify` 的包不能上传。**

TestFlight 流程：上传 → App Store Connect 处理（几分钟到半小时）→ 内部测试组
（无需审核）→ 外部测试组（需 Beta App Review）→ 正式提审。

版本号：`app.json` 的 `expo.version` 由 `release.sh` 同步；`ios.buildNumber` 需要
单调递增（EAS 可 `autoIncrement`），否则上传被拒。

**本地 Xcode / TestFlight 也必须先打号**（T1199/T1200）。选型（T776 option b）：
**仓库源文件不回写**——打号脚本在编译窗口内临时写 `app.json` / `src/build-info.ts`，
退出（含失败路径）一律 `--restore` 还原，构建号只永久留在产物 `Info.plist` 与
`<build-dir>/nini-build.json`；因此打包后 `git status` 保持干净、不再出现把构建号提交回
仓库的 chore commit。`app.json` 里提交的 `ios.buildNumber` 只是上一次构建的水位，不是新包的号：两条装机通道
（`scripts/ios-ota.sh`、`scripts/ios-device.sh`）都会在编译前调用
`scripts/ios-build-stamp.sh`，把同一个单调递增的号与当前 commit 同时写进
`app.json`、产物 `Info.plist:CFBundleVersion` 和 `apps/mobile/src/build-info.ts`
（「关于」页读它），构建结束后再还原源码——所以仓库里永远不会留下一个包声称
「我就是某次构建」。手工走方式 B 时按上面的步骤走：先 prebuild，再 `eval "$(./scripts/ios-build-stamp.sh --backup-dir <dir>)"`，给 xcodebuild 加 `CURRENT_PROJECT_VERSION="$BUILD_NUMBER"`，产物出来后跑
`./scripts/ios-build-stamp.sh --verify <Nini.app>`（exit 0 才能 export/upload），
最后 `--restore --backup-dir <dir>`。

没有经过这个脚本的包，「关于」页显示 `1.0.0 (未标注) · 未知`，而不是继承上一个
包的号；`--verify` 会挡住「plist 新号 / JS 旧哨兵」这类顺序错误的假值。

**回滚**：TestFlight 不能删除已上传构建，只能「停止测试」并让测试者装回上一个
构建；正式版回滚只能提交新版本（Apple 不允许降级上架）。

---

## 7. Android（Play 内测）

```bash
cd apps/mobile
npx eas-cli build -p android --profile production     # 输出 .aab
# 或本地：cd android && ./gradlew bundleRelease
```

Play Console：

1. 创建应用（包名 `com.nini.app`，已配置）。
2. **内部测试**轨道上传 `.aab` → 添加测试邮箱 → 审核通常几小时内。
3. 内测稳定后晋升到封闭测试 / 开放测试 / 正式轨道。

签名：首次上传即锁定 Play App Signing；本地 keystore（`*.jks`）已被 `.gitignore`，
**不要提交**。`versionCode` 必须单调递增（EAS `autoIncrement` 或
`android/app/build.gradle` 手动改）。

**T784**：`app.json` 现在带 `expo.android.versionCode`（首版 = 1），并新增
`scripts/android-build-stamp.sh` 做独立 +1 计数（与 iOS 12 位时间戳 buildNumber
解耦，互不消耗）：打包前运行 `./scripts/android-build-stamp.sh`（或先 `--print`
看下一个号），它会同步改写 `app.json` 与已 prebuild 的 `android/app/build.gradle`
（`versionCode` 与 `app.json` 一致，`versionName` 仍是钉死的 `1.0.0`），
`--restore --backup-dir <dir>` 还原源文件，`--verify` 校验两者一致；
`./scripts/android-build-stamp.test.sh` 覆盖连续两次递增与还原。当前没有
Android OTA 发布通道，这条是为 `expo prebuild -p android` / 后续打包铺路，
不影响现有 iOS 发布与 `bump-version.py --check`。

**回滚**：Play 支持「暂停发布」和「回滚到上一版本」（正式轨道、未全量发布时）；
已全量发布的版本只能发新版本修复。

---

## 8. 发布流程（`scripts/release.sh`）

```bash
scripts/release.sh patch --dry-run     # 先看会改什么、CHANGELOG 长什么样
scripts/release.sh patch               # 改版本 + CHANGELOG + commit + tag + push
```

脚本做的事：

1. 从根 `pyproject.toml` 读版本，`patch|minor|major` 递增。
2. 同步 16 个文件（所有 workspace `pyproject.toml`、5 个 `package.json`、
   `tauri.conf.json`、`Cargo.toml`、`Cargo.lock`、`uv.lock`）。
3. 用 `git log` 按 conventional commit 生成 CHANGELOG 段落（Added/Changed/
   Fixed/Docs/Internal），插入 `CHANGELOG.md` 顶部。
4. `git commit -m "chore(release): vX.Y.Z"` → `git tag -a` → `git push origin <branch>` +
   `git push origin vX.Y.Z`。

`--dry-run` 是纯只读：不写文件、不建 tag、不 push（跑完 `git status` 不变）。
`--no-push` 只本地提交打 tag；`--allow-dirty` 跳过工作区干净检查（不推荐）。

推送 tag 后 `.github/workflows/release.yml` 自动产出：Python wheels、web 静态包、
relay 镜像（GHCR）、macOS dmg，并创建 GitHub Release。

---

## 9. 回滚矩阵

| 组件 | 回滚动作 | 影响面 | 数据风险 |
| --- | --- | --- | --- |
| Web | 覆盖回上一版 `dist`；CI 用 `deploy-web --rollback`（§2.1） | 仅浏览器，刷新即生效 | 无 |
| Relay | `git checkout` 旧 tag + `docker compose build relay` + `up -d`；**早于 0.4.24 的代码不认识 `file` 后端**，需同时把 `NINI_RELAY_BACKEND` 改回 `memory`（会掉配对） | 全部远程连接重连一次 | 文件注册表不删；`file` 后端下重启不掉配对 |
| Service | `git checkout <tag>` + `uv sync` + restart | 本机会话短暂中断 | 低；先备份 `~/.nini` |
| macOS | 用户装回旧 dmg | 单机 | 低 |
| iOS | 停 TestFlight 测试 / 发新版本 | 测试者或用户 | 无 |
| Android | 暂停发布 / 回滚轨道 / 发新版本 | 测试者或用户 | 无 |

---

## 10. 故障速查

| 现象 | 先查什么 |
| --- | --- |
| `curl https://relay/health` 超时 | 安全组 80/443、DNS、Caddy 日志 `docker logs nini-caddy`；证书签发失败通常是 80 端口不通 |
| Caddy 502 | `docker compose ps` 看 relay 是否 healthy；`docker logs nini-relay`；relay `read_only` 下不需要写盘，502 一般是容器没起来 |
| WebSocket 连上就断 | 反代空闲超时 < `NINI_RELAY_PONG_TIMEOUT`；确认 `Upgrade`/`Connection` 被转发（Caddy 默认支持） |
| 配对返回 503 `relay_offline` | service 没连上 relay：`nini doctor`、`journalctl --user -u nini-service` 里的 `relay reconnect in Ns` |
| 所有客户端 401 | token 不一致：`~/.nini/token` 与客户端填的是否同一 `NINI_HOME` |
| 限流误伤 | 反代后是否设置 `NINI_RELAY_TRUST_PROXY=1`，且只有可信反代能设 `X-Forwarded-For` |
| 磁盘被日志写满 | relay/Caddy 都是 json-file 10m×3；service 走 journald，检查 `SystemMaxUse=` |
