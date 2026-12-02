# Nini 生产部署（flygpt）

> 实际部署于 2026-12-02。主机 `203.0.113.10`（Ubuntu 22.04，2C/3.6G），
> 与既有业务 `api.flygpt.cc` 共用 443。

## 拓扑

```
公网 443 (Caddy, host 网络)
 ├── api.flygpt.cc   → https://127.0.0.1:8443   other-service（原业务，自带 TLS）
 ├── nini.flygpt.cc  → /srv/nini                静态控制台（apps/web/dist）
 ├── relay.flygpt.cc → 127.0.0.1:4097           nini-relay（容器）
 └── demo.flygpt.cc  → 301 → nini.flygpt.cc/?mock=1
```

- `nini-relay` 只发布到 `127.0.0.1:4097`，公网只能经 Caddy 访问。
- `other-service-2` 等既有容器不受影响。
- 旧容器保留为 `other-service-old`（已停止），作为回滚点。

## 目录

| 路径 | 内容 |
|---|---|
| `/opt/nini/docker-compose.yml` | caddy + relay 编排（relay 从 `./repo` 构建） |
| `/opt/nini/Caddyfile` | 域名路由与证书 |
| `/opt/nini/web/` | 控制台静态文件 |
| `/opt/nini/certs/` | `api.flygpt.cc` 的既有证书（从 `/opt/other/certs` 复制） |
| `/opt/nini/repo/` | `git clone` 的源码，用于构建 relay |
| `/opt/nini/secrets.env` | 迁移后旧容器的环境变量（0600，含密钥，勿外传） |

## 常用命令

```bash
cd /opt/nini
docker compose ps
docker compose logs -f caddy
docker compose up -d --build          # 更新 relay（先 git -C repo pull）
docker restart nini-caddy             # 改 Caddyfile 后（会自动重试证书）
```

更新静态控制台：

```bash
# 本机
pnpm -C apps/web build
tar czf - -C apps/web/dist . | ssh root@203.0.113.10 \
  'rm -rf /opt/nini/web/* && tar xzf - -C /opt/nini/web && find /opt/nini/web -name "._*" -delete'
```

## DNS

| 记录 | 值 | 说明 |
|---|---|---|
| `*` | `203.0.113.10` | 泛解析，覆盖 nini / relay / demo |
| `api` | `203.0.113.11`（历史） | 若要让 `api.flygpt.cc` 走本机，改为 `203.0.113.10` |

> `nini` 若曾有一条独立记录挡住泛解析，需删除或改为 A 记录指向本机。

## 证书

- `nini / relay / demo`：Caddy 自动 ACME（Let's Encrypt，失败回落 ZeroSSL）。
  首次签发前 DNS 必须已生效，否则会进入退避；改完 DNS 后 `docker restart nini-caddy` 立即重试。
- `api.flygpt.cc`：沿用 `/opt/other/certs` 的 acme.sh 证书，不参与 Caddy 的 ACME。

## 回滚

```bash
cd /opt/nini && docker compose down
docker stop other-service && docker rm other-service
docker rename other-service-old other-service
docker start other-service          # 重新占用 443
```

## 已知坑

1. **Docker Hub 不可直连**：`/etc/docker/daemon.json` 已配 `docker.m.daocloud.io` /
   `docker.1panel.live` / `hub.rat.dev` 镜像；`busybox` 拉取验证通过。
2. **镜像架构**：本机是 Apple Silicon，直接 `docker save` 过去是 arm64，容器会
   `exec format error`。Caddy 必须 `--platform linux/amd64` 拉取；relay 在服务器上构建。
3. **`docker compose` 插件**：Ubuntu 22.04 需 `apt install docker-compose-v2`。
4. **旧业务迁移**：`other-service` 端口从 `443:443` 改为 `127.0.0.1:8443:443`；
   环境变量经 `docker inspect` 导出到 `secrets.env`，重启约 5 秒后才返回 200。
