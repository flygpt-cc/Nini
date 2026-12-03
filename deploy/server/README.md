# Nini 生产部署（flygpt）

> 真实主机与迁移记录在内部运维文档，不在本仓库。

示例中主机一律写作 `203.0.113.10`（TEST-NET-3，不可路由的文档地址），
实际登录方式为 `ssh deploy@nini-host`。

与同机已有服务共存：本栈只占用 80/443 与 relay 的 `127.0.0.1:4097`，
其它服务保持 `127.0.0.1` 监听，不对外暴露端口。

## 拓扑

```
公网 443 (Caddy, host 网络)
 ├── api.flygpt.cc   → https://127.0.0.1:8443   另一服务（自有 TLS，非本栈托管）
 ├── nini.flygpt.cc  → /srv/nini                静态控制台（apps/web/dist）
 ├── relay.flygpt.cc → 127.0.0.1:4097           nini-relay（容器）
 └── demo.flygpt.cc  → 301 → nini.flygpt.cc/?mock=1
```

- `nini-relay` 只发布到 `127.0.0.1:4097`，公网只能经 Caddy 访问。
- Caddy 用 host 网络独占 80/443，按域名分流；其它服务一律只监听 `127.0.0.1`。

## 目录

| 路径 | 内容 |
|---|---|
| `/opt/nini/docker-compose.yml` | caddy + relay 编排（relay 从 `./repo` 构建） |
| `/opt/nini/Caddyfile` | 域名路由与证书 |
| `/opt/nini/web/` | 控制台静态文件 |
| `/opt/nini/certs/` | 另一服务域名的证书（acme.sh 签发，只读挂载） |
| `/opt/nini/repo/` | `git clone` 的源码，用于构建 relay |
| `<secrets-env>` | 仅服务器上，权限 0600，含密钥，勿外传、勿入库 |

## 常用命令

```bash
cd /opt/nini
docker compose ps
docker compose logs -f caddy
docker compose up -d --build          # 更新 relay（先 git -C repo pull）
docker restart nini-caddy             # 改 Caddyfile 后（会自动重试证书）
```

健康检查：

```bash
curl -fsS http://127.0.0.1:4097/health        # relay：{"ok": true, ...}
curl -fsSI https://nini.flygpt.cc/ | head -1  # 控制台：HTTP/2 200
```

更新静态控制台：

```bash
# 本机
pnpm -C apps/web build
tar czf - -C apps/web/dist . | ssh deploy@nini-host \
  'rm -rf /opt/nini/web/* && tar xzf - -C /opt/nini/web && find /opt/nini/web -name "._*" -delete'
```

## DNS

| 记录 | 值 | 说明 |
|---|---|---|
| `*` | `203.0.113.10` | 泛解析，覆盖 nini / relay / demo |

> `nini` 若存在一条独立记录挡住泛解析（泛解析不覆盖同名记录），需删除或改为
> A 记录指向本机。`api` 子域不属于本栈，由对应服务自行维护。

## 证书

- `nini / relay / demo`：Caddy 自动 ACME（Let's Encrypt，失败回落 ZeroSSL）。
  首次签发前 DNS 必须已生效，否则会进入退避；改完 DNS 后
  `docker restart nini-caddy` 立即重试。签发状态见 `docker compose logs caddy`。
- `api.flygpt.cc`：沿用服务器上已有的 acme.sh 证书（见 `/opt/nini/certs/`），
  不参与 Caddy 的 ACME，避免依赖该域名 DNS 是否指向本机。
- 证书续期：Caddy 自动处理 `nini / relay / demo`；acme.sh 证书由 cron 续期后
  `docker restart nini-caddy` 让 Caddy 重新读取挂载的证书文件。

## 回滚

本栈回滚只影响自己：

```bash
cd /opt/nini && docker compose down    # 释放 80/443 与 4097
```

如需恢复部署前的端口占用形态，按内部运维文档的步骤处理（不在此仓库记录）。

## 已知坑

1. **Docker Hub 不可直连**：`/etc/docker/daemon.json` 可配
   `docker.m.daocloud.io` / `docker.1panel.live` / `hub.rat.dev` 镜像；
   用 `docker run --rm busybox echo ok` 验证。
2. **镜像架构**：在 Apple Silicon 上直接 `docker save` 得到的是 arm64，容器会
   `exec format error`。Caddy 用 `--platform linux/amd64` 拉取；relay 在服务器上构建。
3. **`docker compose` 插件**：Ubuntu 22.04 需 `apt install docker-compose-v2`。
4. **改 Caddyfile 后**：`docker restart nini-caddy` 触发重载与证书重试；端口未释放时
   Caddy 会启动失败，先 `docker compose down` 再起。
