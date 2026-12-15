# Nini 运维手册

面向「已经把 Nini 跑起来、现在要长期稳定运行」的人。安装与 5 分钟上手见根
`README.md`；协议语义见 `docs/nini/protocol/20261202-nini-contract-v1.md`；安全取舍
见 `docs/adr/0002-relay-security.md`。

架构一句话：`nini-service`（唯一状态源）主动外联 `nini-relay`（无状态转发），
CLI / Web / App 通过直连或中继读同一条事件流。

---

## 1. 部署 relay

relay 是唯一建议公网暴露的组件。

### 1.1 容器（推荐）

```bash
cd deploy
docker compose up -d --build
docker compose logs -f relay
curl -s http://127.0.0.1:4097/health
```

镜像以非 root 运行，`read_only: true`，不需要 volume。完整环境变量表见
`deploy/README.md`。

### 1.2 裸机 / systemd

```ini
# /etc/systemd/system/nini-relay.service
[Unit]
Description=Nini relay
After=network-online.target

[Service]
User=nini
WorkingDirectory=/opt/nini
Environment=NINI_RELAY_HOST=127.0.0.1
Environment=NINI_RELAY_PORT=4097
Environment=NINI_RELAY_LOG_LEVEL=INFO
ExecStart=/opt/nini/.venv/bin/python -m nini_relay --host 127.0.0.1 --port 4097
Restart=always
RestartSec=2
NoNewPrivileges=true
PrivateTmp=true

[Install]
WantedBy=multi-user.target
```

```bash
systemctl daemon-reload && systemctl enable --now nini-relay
journalctl -u nini-relay -f
```

### 1.3 TLS 与反代

relay 只说 `ws://`，公网必须由 Caddy / nginx / 云 LB 终止 TLS 成 `wss://`：

- 必须转发 WebSocket upgrade（`Upgrade` / `Connection` 头）。
- 空闲超时要大于 relay 的 `pong_timeout`（默认 60s），否则机器会被反复踢下线。
- 想按真实 IP 限流时设置 `NINI_RELAY_TRUST_PROXY=1`，并确保只有可信反代能设
  `X-Forwarded-For`。

### 1.4 配对码

- service 侧 `nini pair` 调的是 service 的 `POST /api/relay/pair`，再由 service 用
  `machine_key` 向 relay 的 `POST /v1/pairing` 换码；relay 没连上时返回 **503
  `relay_offline`**。
- 默认 TTL 300s，同一台机器重新取码会吊销旧码；一个码可被多个客户端同时使用
  （V1 不是一次性，见 ADR-0002 第二条）。

---

## 2. 运行 service

service 需要读写工作区、sqlite（`~/.nini/nini.db`）和 PTY，建议跑在用户态。

### 2.1 前台 / 后台

```bash
nini serve --workspace ~/code/project            # 前台
nini serve --workspace ~/code/project --detach   # pid + 日志在 ~/.nini/
nini status
nini doctor
```

### 2.2 systemd user unit（推荐）

```ini
# ~/.config/systemd/user/nini-service.service
[Unit]
Description=Nini service
After=network-online.target

[Service]
WorkingDirectory=%h
Environment=NINI_HOME=%h/.nini
# 默认连官方中继，无需配置；自托管才需要这一行，关闭用 NINI_RELAY_URL=off。
Environment=NINI_RELAY_URL=wss://relay.example.com
ExecStart=%h/nini/.venv/bin/python -m nini_service --port 4096 --workspace %h/code/project
Restart=always
RestartSec=2
KillSignal=SIGTERM

[Install]
WantedBy=default.target
```

```bash
systemctl --user daemon-reload
systemctl --user enable --now nini-service
loginctl enable-linger "$USER"        # 退出登录也保持运行
journalctl --user -u nini-service -f
```

### 2.3 pm2

```bash
pm2 start .venv/bin/python --name nini-service -- \
  -m nini_service --port 4096 --workspace ~/code/project
pm2 save && pm2 startup
pm2 logs nini-service
```

`NINI_RELAY_URL` / `NINI_MACHINE_KEY` 等通过 `pm2 start ... --env` 或 `ecosystem.config.js`
注入。pm2 默认给 SIGINT；service 的 lifespan 会优雅关闭（关闭 relay 通道、PTY、
runtime），不需要额外处理。

### 2.4 relay 配置

优先级：环境变量 > `~/.nini/machine.json` > **官方内置默认**。默认值就是
`wss://relay.flygpt.cc`（实际连 `/v1/agent`），也就是「不配置也能用」。

文件首次启动自动生成（0600），默认**不写** `relay_url`：

```jsonc
{
  "machine_id": "mac-1",
  "machine_key": "<32B urlsafe>",
  "enabled": true,
}
```

- 自托管：`NINI_RELAY_URL=wss://your-relay`（或文件里写 `"relay_url": "wss://your-relay"`）。
  根地址 / `/v1/agent` / 带尾斜杠都可以。
- 关闭中继：`NINI_RELAY_URL=off`（也接受 `none` / `disabled` / 空字符串）、
  `NINI_RELAY_ENABLED=0`，或文件里 `"enabled": false` / `"relay_url": null`。
  关闭后 `/api/relay/pair` 返回 503 `relay_offline`。
- 默认 URL 只存在于代码里：改成自托管后不会在 `machine.json` 里留下官方地址，
  官方域名变更也不需要迁移。`GET /api/relay/status` 的 `source` 字段区分
  `default` / `env` / `file` / `off`。
- 改完 `machine.json` 需要重启 service（配置在启动时读取）；`nini config set
  relay.url <url|off|default>` 是它的最小命令行入口。

### 2.5 绑定地址

默认只绑 `127.0.0.1`。`--host 0.0.0.0` 时启动会打印警告与带 token 的 URL：能访问
端口且拿到 token 的人就能读工作区、跑命令。远程访问优先「回环 + `nini pair`」。

---

## 3. 日志

| 组件    | 在哪                                                | 看什么                                                                                                                                                                                       |
| ------- | --------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| relay   | stdout / `docker logs` / `journalctl -u nini-relay` | 默认 JSON 行日志：`machine.connected` / `pairing.issued`（只记 `code_hash`）/ `channel.opened` / `channel.closed` / `frame.oversize` / `machine.heartbeat_timeout`。`--text-logs` 转人类可读 |
| service | stdout / journalctl / `~/.nini/*.log`               | uvicorn 访问与错误；`relay connected as …`、`relay reconnect in Ns`、`relay channel … opened/closed`                                                                                         |
| CLI     | 终端                                                | `nini doctor` 一屏给出 token / service / 协议 / relay / workspace 的状态                                                                                                                     |
| web     | 浏览器控制台 + 顶栏                                 | 顶栏状态条显示 `已连接 / 重连中 / 连接失败` 与 `lastSeq`；中继断开有红色提示条                                                                                                               |

relay 的 JSON 日志可以直接喂给 Loki/ELK；关键字段：`event`、`machine`、`ch`、
`client`、`reason`、`frames_c2m`、`frames_m2c`、`lifetime_s`。

写锁（SQLite `busy`/`locked`）的可观测行来自 `nini_core.store`：
`store.busy_write{phase=locked|retry|recovered|exhausted, attempt=…, busy_write_retries=…, budget=…, session=…}`，
pytest 全仓运行结尾另有一行 `store.busy_write_summary{locked=…, retry=…, recovered=…, exhausted=…}`。
CI 验收口径见 `docs/protocol/contract-v1.md` §52.6（连续 ≥5 次 CI 中 `database is locked` = 0
且 `retry` > 0 才算验证过）。

---

## 4. 排障

### 4.1 端口被占（4096 / 4097）

```bash
lsof -nP -iTCP:4096 -sTCP:LISTEN
lsof -nP -iTCP:4097 -sTCP:LISTEN
```

- `nini serve` 启动前会自己探测端口，被占会直接报错退出（退出码 1）。
- 同一台机器不要跑两个自动化 E2E；它们用 47xxx 随机端口，正常不会撞 4096，
  但手动起的 relay 可能占着 4097。
- 换端口时记得同步客户端（web 连接页的 Service 地址、CLI 的 `NINI_SERVICE_URL`、
  `NINI_RELAY_URL`）。

### 4.2 HTTP 401 / WS 401

`{"code":"unauthorized"}` 基本只有三种原因：

1. **token 不对**：`cat ~/.nini/token`，直连要 `Authorization: Bearer <token>`，WS 用
   `?token=<token>`（或同 header）。web 里 token 填错后刷新会一直 401。
2. **token 刚轮换**：`nini token rotate` 之后旧 token 立即失效；所有客户端要换成新值。
3. **不是同一个 `NINI_HOME`**：`NINI_HOME=/tmp/x` 起的 service，token 在
   `/tmp/x/token`，客户端却读了 `~/.nini/token`。

`/health` 免认证，可以用来区分「端口通了」和「token 不对」。

### 4.3 `relay_offline`（503）

`POST /api/relay/pair` 返回 503 `relay_offline` 表示 service 没连上 relay：

```bash
curl -s -H "Authorization: Bearer $(cat ~/.nini/token)" \
  http://127.0.0.1:4096/api/relay/status
# {"enabled":true,"connected":false,"relay_url":"wss://relay.flygpt.cc/v1/agent",
#  "machine_id":"…","paired_clients":0,"source":"default","default_url":true}
```

- `enabled: false` → 中继被关掉了（`NINI_RELAY_URL=off` / `NINI_RELAY_ENABLED=0` /
  `machine.json` 里 `enabled: false` 或 `relay_url: null`）。`source` 说明来源。
- `enabled: true, connected: false` → 看 service 日志的 `relay connection failed`：
  DNS、TLS、反代 WS upgrade、`machine_key` 不匹配（relay 回 401 `invalid_key`）。
- service 使用 1/2/4/8/16/30s 退避**永不放弃**重连，relay 恢复后会自动连上。
- 反过来：客户端报 `machine_offline` 说明 relay 在线但机器没注册/刚断开，检查 service
  是否还活着。

### 4.4 重连与 `resync`

- 客户端带 `?since=<last_seq>` 重连；service 先补发 `> since` 的事件再切 live。
- 补发超过 5000 条时 service 发一条 `resync.required{since, latest}`；客户端应调
  `GET /api/sessions/{id}/snapshot` 拿全量（含 `last_seq`），再用该 `last_seq` 重连。
  web 的 store 与 mobile 的 reducer 都实现了这条路径。
- **不要**手工把 `last_seq` 改大来“跳过”历史，会真的丢事件。
- 中继模式下客户端在 `route` 后 100ms 内发 `{"type":"resume","since":N}`，service
  据此只发增量；首次连接没有本地 seq，不发 resume，走全量补发。
- 事件是 at-least-once：客户端必须按 `seq` 去重（web/mobile/CLI 都已去重）。

### 4.5 中继下断线/心跳

- relay 每 25s ping 机器，60s 没 pong 就断（`machine.heartbeat_timeout`）。
- service→客户端有 30s `server.heartbeat`（ephemeral，不占 seq）。
- web 中继通道 65s 没有任何入站帧会主动重连；业务层每 25s ping 一次保活。
- relay 重启后：机器重连、客户端重连、按 `since` 补发；**不会丢状态**，因为状态在
  service 的 sqlite 里。

### 4.6 帧过大 / 413

| 现象                                              | 含义                                     | 处理                                                               |
| ------------------------------------------------- | ---------------------------------------- | ------------------------------------------------------------------ |
| relay 关闭码 `1009`，客户端收到 `machine_offline` | 单帧超过 relay 上限（默认 16 MiB 解码后） | 别在 RPC body 里塞大文件；用 `PUT /api/files/content` 分块或走直连 |
| `rpc.result` 413 `payload_too_large`              | body 超过 8 MiB − 8 KiB（给信封留余量）  | 同上                                                               |
| web 提示「文件过大，请用 CLI 查看」               | 文件 > 2 MiB，控制台主动拒绝渲染         | 用 `nini`/编辑器直接看                                             |

### 4.7 终端（PTY）

直连用 `POST /api/pty` + `WS /api/pty/{id}`；中继用同一条桥接 WS 上的
`pty.open` / `pty.input` / `pty.resize` / `pty.close`（契约 §18），输出与退出仍是
`pty.data` / `pty.exit` 事件。单条连接最多 4 个终端，`pty.input` 单帧 ≤32 KiB
（超限回 `error.code=pty_frame_too_large`，连接不断）；连接断开时该连接的终端全部回收。

### 4.8 数据与备份

`~/.nini/` 里重要的东西：

| 文件           | 作用                                               | 丢了会怎样                                            |
| -------------- | -------------------------------------------------- | ----------------------------------------------------- |
| `nini.db`      | sessions / messages / parts / events（seq 的来源） | 会话与事件历史丢失，seq 从 0 重来，客户端需要重新同步 |
| `token`        | 认证                                               | 重新生成后所有客户端要换 token                        |
| `machine.json` | relay 地址 + machine_id/key                        | 重新生成会被 relay 当成新机器                         |
| `server_id`    | `server.hello.server_id`                           | 变了客户端会认为是另一台机器                          |
| `agents.json`  | 多 agent 路由表（`session id → agent id`）         | 会话仍列出，但绑定需手工恢复（缓存行里的 `agent` 可兜底） |
| `agent_sessions.json` | 多 agent 会话的本地 UI 元数据（置顶 / 改名 / model / 访客归属） | 只丢本地 UI 元数据，会话本身仍在 agent 里            |
| `agent_sessions.json.lock` | 写者 claim（`pid` / `host` / `claimed_at`，POSIX `flock`） | **无害：可删可重建**（0600，不是状态文件、不进备份；停服后下次构造 cache / 重启 daemon 时重建）；进程运行时删除会削弱对第二个写者的告警且不会马上重建，建议停服后清 |

备份：停掉 service 后复制 `nini.db`（或在线 `sqlite3 ~/.nini/nini.db ".backup ..."`）。
relay 不需要备份。

### 4.9 升级与回滚

1. 升级 relay 不影响数据；rolling 重启会短暂断开所有机器，客户端自动重连。
2. 升级 service 前先 `systemctl --user stop nini-service`（或停 pm2），保证 sqlite 干净。
3. 协议版本在 `/api/info` 与 `server.hello.protocol` 里；客户端收到更高的
   `protocol` 会提示升级而不是继续写。改了字段语义才需要升 `PROTOCOL_VERSION`。
4. 回滚：旧代码 + 同一个 `nini.db` 可以启动（表结构是加列式的）；跨版本回滚前先备份。

---

## 5. 健康检查清单

```bash
curl -s http://127.0.0.1:4096/health                      # service 活着
curl -s http://127.0.0.1:4097/health                      # relay 活着
curl -s -H "Authorization: Bearer $(cat ~/.nini/token)" \
  http://127.0.0.1:4096/api/info                          # protocol / runtime / workspace
curl -s -H "Authorization: Bearer $(cat ~/.nini/token)" \
  http://127.0.0.1:4096/api/relay/status                  # connected / paired_clients
nini doctor                                               # 一屏诊断
make e2e                                                  # 端到端（本机，随机端口）
```

`make e2e` 会临时起 relay + service（47xxx 随机端口、临时 `NINI_HOME`/workspace），
跑完自动清理，不会碰你正在跑的实例。
