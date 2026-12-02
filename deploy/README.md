# deploy/ — relay 部署示例

这里只放 `nini-relay` 的容器化示例。`nini-service` 需要访问你的工作区、sqlite 和
PTY，不适合默认塞进容器；它的守护方式见 `docs/OPERATIONS.md`。

```bash
# 从仓库根构建
docker build -f deploy/relay.Dockerfile -t nini-relay:0.1.0 .

# 或者用 compose（在 deploy/ 下）
docker compose up -d --build
curl -s http://127.0.0.1:4097/health
# {"ok":true,"name":"nini-relay","version":"0.1.0","machines":0,"clients":0}
```

镜像以非 root 用户运行，预期 `read_only: true`；relay 不需要任何 volume。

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
