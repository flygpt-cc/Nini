# deploy/ — relay 部署示例

这里只放 `nini-relay` 的容器化示例。`nini-service` 需要访问你的工作区、sqlite 和
PTY，不适合默认塞进容器；它的守护方式见 `docs/OPERATIONS.md`。

```bash
# A) 直接拉预构建镜像（每个 release tag 都会推一个）
RELAY_IMAGE=ghcr.io/flygpt-cc/nini/relay:v0.4.24 \
  docker compose -f deploy/docker-compose.prod.yml --env-file deploy/prod.env up -d relay

# B) 从仓库根自己构建
docker build -f deploy/relay.Dockerfile -t nini-relay:0.1.0 .

# 或者用最小 compose（在 deploy/ 下）
docker compose up -d --build
curl -s http://127.0.0.1:4097/health
# {"ok":true,"name":"nini-relay","version":"0.4.24","machines":0,"clients":0,"backend":"FileRegistry(/data/registry.db)"}
```

镜像以非 root 用户运行，预期 `read_only: true`。注册表用
`NINI_RELAY_BACKEND=file` 时只需要一个 `/data` 卷（`nini-relay-data`）；
`memory` 后端不需要卷，但重启会丢掉配对。

## TLS

relay 本身只说 `ws://`。**必须**在最前面放一个 TLS 终止（Caddy / nginx / 云 LB），
对外暴露 `wss://`。反向代理要支持 WebSocket upgrade，并且**不要**设置空闲超时小于
60s（relay 每 25s ping 一次，60s 收不到 pong 会踢掉机器）：

```caddyfile
relay.example.com {
    reverse_proxy 127.0.0.1:4097
}
```

```nginx
location / {
    proxy_pass http://127.0.0.1:4097;
    proxy_http_version 1.1;
    proxy_set_header Upgrade $http_upgrade;
    proxy_set_header Connection "upgrade";
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    proxy_read_timeout 3600s;
}
```

用了反向代理后，若想按真实客户端 IP 限流，设置 `NINI_RELAY_TRUST_PROXY=1`。

## 环境变量

| 变量                            | 默认         | 说明                                         |
| ------------------------------- | ------------ | -------------------------------------------- |
| `NINI_RELAY_HOST`               | `127.0.0.1`  | 容器里用 `0.0.0.0`                           |
| `NINI_RELAY_PORT`               | `4097`       | 监听端口                                     |
| `NINI_RELAY_LOG_LEVEL`          | `INFO`       | `DEBUG` / `INFO` / `WARNING` / `ERROR`       |
| `NINI_RELAY_ACCESS_LOG`         | `0`          | `1` 打开 uvicorn 访问日志                    |
| `NINI_RELAY_PING_INTERVAL`      | `25`         | 对机器 ping 间隔（秒）                       |
| `NINI_RELAY_PONG_TIMEOUT`       | `60`         | 无 pong 多久踢掉机器（秒）                   |
| `NINI_RELAY_PAIRING_TTL`        | `300`        | 配对码默认有效期（秒）                       |
| `NINI_RELAY_MAX_PAIRING_TTL`    | `3600`       | 配对码有效期上限（秒）                       |
| `NINI_RELAY_CLIENT_TOKEN_TTL`   | `0`          | 重连令牌有效期；`0` = 永不过期（配对一次长期有效） |
| `NINI_RELAY_MAX_PAYLOAD`        | `8388608`    | 单个桥接帧**解码后**上限（8 MiB）            |
| `NINI_RELAY_MAX_MESSAGE_BYTES`  | 由上一项推导 | 原始 JSON 文本帧上限（base64 + 信封）        |
| `NINI_RELAY_RATE_LIMIT_PER_MIN` | `60`         | 每 IP 每分钟连接/配对次数                    |
| `NINI_RELAY_RATE_LIMIT_WINDOW`  | `60`         | 限流窗口（秒）                               |
| `NINI_RELAY_TRUST_PROXY`        | `0`          | 信任 `X-Forwarded-For`（仅在可信反代后开启） |

## 机器侧怎么连

在 `nini-service` 所在机器上：

```bash
# 方式 A：环境变量（推荐，不落盘）
NINI_RELAY_URL=wss://relay.example.com \
NINI_MACHINE_ID=mac-1 \
NINI_MACHINE_KEY='<32B urlsafe>' \
uv run python -m nini_service --port 4096

# 方式 B：~/.nini/machine.json（0600）
{
  "relay_url": "wss://relay.example.com",
  "machine_id": "mac-1",
  "machine_key": "<32B urlsafe>",
  "enabled": true
}
```

`relay_url` 可以写根地址、`/v1/agent` 或带尾斜杠，service 会规范化。machine key
第一次启动会自动生成并写入 `machine.json`（见 ADR-0002：V1 不支持轮换）。

## 资源与容量

- 单实例内存与「在线机器数 × 通道数」线性相关；一个通道约几十 KB 缓冲。
- relay 不做存储，无状态；崩溃重启后机器 1/2/4/8/16/30s 退避重连，客户端用 `since`
  补发，不丢事件。
- 多副本目前**不**支持跨实例路由（ADR-0002 第四条），需要粘性路由或等 Redis registry。

---

## 生产编排（relay + Caddy，单机）

`docker-compose.yml` 只是最小示例。生产用 `docker-compose.prod.yml`：relay 不发布
端口，只挂在内部网络；Caddy 在前端自动申请/续期 TLS 并把 `wss://` 反代到
`relay:4097`。

```bash
cp deploy/prod.env.example deploy/prod.env
chmod 600 deploy/prod.env
$EDITOR deploy/prod.env        # RELAY_DOMAIN / ACME_EMAIL / RELAY_IMAGE

docker compose -f deploy/docker-compose.prod.yml --env-file deploy/prod.env config
docker compose -f deploy/docker-compose.prod.yml --env-file deploy/prod.env up -d
docker compose -f deploy/docker-compose.prod.yml --env-file deploy/prod.env ps
curl -sS "https://${RELAY_DOMAIN}/health"
```

- relay：`read_only`、`cap_drop: ALL`、`no-new-privileges`、一个 `nini-relay-data`
  卷挂 `/data`（文件注册表）、`tmpfs /tmp`、CPU 0.5 / 内存 256M、日志 10m×3、
  `stop_grace_period: 30s`。
- caddy：只发布 80/443，`Caddyfile` 只读挂载，可写状态只有 `nini-caddy-data`
  （证书，**不要** `down -v`）与 `nini-caddy-config`。
- `NINI_RELAY_TRUST_PROXY=1` 只因为 Caddy 是唯一入口；绕过 Caddy 直连时必须改回 `0`。

Caddy 会自动转发 `Upgrade`/`Connection`；**不要**给 WebSocket 加小于 60s 的空闲
超时（relay 25s ping、60s 无 pong 踢机器）。完整说明见 `docs/DEPLOYMENT.md`。

## 云主机最小配置与容量

保守规划：**1C1G 跑一个 relay，≤ 200 个并发 WebSocket（机器+客户端合计），
其中活跃推送 ≤ 50**。纯待机可到 ~500，但不要按它做容量规划。

依据：镜像基线 RSS 实测约 38 MiB（slim + fastapi/uvicorn），Caddy 30–40 MiB，
系统 150–250 MiB；剩余内存按每连接 64–128 KiB 估算有数千连接余量，**但 1 个 vCPU
的帧转发与 JSON 校验先到瓶颈**。扩容量先升 CPU；多副本 V1 不支持（ADR-0002）。

## 升级 / 回滚

```bash
# 升级：固定 tag，不用 latest
$EDITOR deploy/prod.env        # RELAY_IMAGE=ghcr.io/flygpt-cc/nini/relay:0.4.24
docker compose -f deploy/docker-compose.prod.yml --env-file deploy/prod.env pull relay
docker compose -f deploy/docker-compose.prod.yml --env-file deploy/prod.env up -d relay
curl -sS https://relay.example.com/health

# 回滚：RELAY_IMAGE 改回旧 tag，重复上面两步
```

relay 的连接/channel 是进程内状态，不做迁移；文件注册表（机器键、配对码哈希、
客户端令牌）在 `nini-relay-data` 卷里，**容器重启不掉配对**。重启后机器按
1/2/4/8/16/30s 退避重连，客户端用 `resume{since}` 补发。

## 相关文件

| 文件 | 用途 |
| --- | --- |
| `deploy/docker-compose.prod.yml` | 生产编排（relay + Caddy） |
| `deploy/Caddyfile` | 自动 TLS + WS 反代（`RELAY_DOMAIN` 环境变量） |
| `deploy/prod.env.example` | 生产环境变量模板（复制为 `prod.env`，勿提交） |
| `deploy/relay.Dockerfile` | relay 镜像（支持 `PIP_INDEX_URL` 构建参数） |
| `deploy/systemd/nini-service.service` | service 用户级 systemd 单元 |
| `deploy/nginx-web.conf` | web 静态站点 + SPA fallback + 安全头 |
| `docs/DEPLOYMENT.md` | 三端完整发布/回滚手册 |
