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
 ├── nini.flygpt.cc  → /srv/nini
 │    ├── /               → home.html            官网落地页（静态，200 text/html，no-cache）
 │    ├── /console、/console/* → index.html      控制台 SPA（回退到 index.html，URL 不跳转）
 │    └── /s/<22位id>     → TOS 对象 shares/<id>.html（反向代理，不落 index.html）
 ├── relay.flygpt.cc → 127.0.0.1:4097           nini-relay（容器）
 └── demo.flygpt.cc  → 301 → nini.flygpt.cc/console/?mock=1
```

- `nini-relay` 只发布到 `127.0.0.1:4097`，公网只能经 Caddy 访问。
- Caddy 用 host 网络独占 80/443，按域名分流；其它服务一律只监听 `127.0.0.1`。

### 根路径（官网）与控制台 `/console`（T1345）

- `/` 与 `/home.html` → `home.html`（`apps/web/public/home.html` 的构建产物）：静态官网落地页，
  200 `text/html`，`Cache-Control: no-cache, must-revalidate`，**不再返回控制台 index.html**。
  落地页离线可开（CSS 内联、无外部字体/CDN；唯一外部脚本是 Cloudflare Web Analytics
  beacon，见下「Cloudflare 数据统计」），主导航与首屏 CTA 的「进入控制台」指向
  `/console`，安装按钮指向 `/install.sh`，另有 `/console/?mock=1` 无后端体验入口。
- `/console` 与 `/console/*` → 控制台 `index.html`（`try_files {path} /index.html`，SPA fallback，
  URL 不跳转）：`/console`、`/console/connect`、`/console/insights`、`/console/settings`、
  `/console/search` 刷新直达都 200，同样 `no-cache, must-revalidate`。前端 `BrowserRouter`
  按 pathname 自动选择 `basename="/console"`（桌面 Tauri `index.html?mode=host` 与本地 Vite/E2E
  仍在 `/`，`basename=""`）。
- 旧控制台根路径 `/connect` `/insights` `/settings` `/search` → 301 到 `/console/...`（保留 query）。
- 其余未知路径（例如 `/projects/1`）→ 回退到 `home.html`（200），**不会**返回控制台 shell；
  真实静态文件（`/install.sh`、`/latest.json`、`/SHA256SUMS`、`/brand/*`、`/assets/*`、
  `/dl/*`、`/games/nge/web/*`、`/index.html` 等）照常按原规则服务。
- `demo.flygpt.cc` 301 → `https://nini.flygpt.cc/console/?mock=1{uri}`。

### Cloudflare 数据统计（nini.flygpt.cc 全站）

同一份 Cloudflare Web Analytics beacon（站点令牌 `a90a214e0bc64ffe84a59f7c7497dccf`，
公开值）覆盖 `nini.flygpt.cc` 的每个 HTML 页面：

| 页面 | 来源 | 写在哪里 |
| --- | --- | --- |
| `/`、`/home.html`（及未知路径回退） | `apps/web/public/home.html` | `<head>` 里的 `defer` beacon |
| `/console`、`/console/*`、`/index.html` | `apps/web/index.html` | ES5 内联加载器：浏览器里动态插入；Tauri 桌面壳跳过（不是网站页面），资源加载失败不计入启动诊断 |
| `/s/<id>` | `apps/nini-service/nini_service/share_api.py` | `render_html` 在 `<head>` 插入；`NINI_SHARE_CF_BEACON_TOKEN` 可覆盖或清空，Caddy CSP 已放行 |
| `/ios.html`、`/dl/ios/<slug>/index.html` | `scripts/ios-ota.sh` | 两个安装页各带一条 `defer` beacon |
| `/games/nge/web/index.html` | `apps/nini-game-runtime/export_presets.cfg` | Web preset 的 `html/head_include`，导出时注入 `<head>` |

不是 HTML 的路径（`/install.sh`、`*.json`、`/brand/*`、ipa/wasm 等）不加。已经生成的
TOS 分享对象与旧的 `/dl/ios/<slug>/` 快照是历史产物，不会回溯改写（新分享/新构建自带）。

### 公开分享页 `/s/<id>`

- 链接形态：`https://nini.flygpt.cc/s/<22 位 id>`（id 字符集 `[A-Za-z0-9_-]`，固定 22 位）。
  **不走 relay**，由 Caddy 直接反向代理到 TOS 公网 HTTPS：
  `https://ark-auto-2106839359-cn-beijing-default-3203fef0ae0f0865.tos-cn-beijing.volces.com`，
  Host 头固定为该桶域名，对象键 `shares/<id>.html`（路径 rewrite，查询串剥离）。
- 对象存放在现有 skill-workstation 的 TOS **私有桶**里，仅分享对象本身设
  `public-read`；桶本身保持私有（桶内 `kb/` 等文档不可匿名读）。
  即：**能匿名读的前提是每个 `shares/<id>.html` 对象单独 public-read**，
  Caddy 配置里不放任何 AK/SK。
- 路由在 `nini.flygpt.cc` 的 `route` 里显式写在 `/dl/*` 与 SPA fallback 之前：
  - `^/s/([A-Za-z0-9_-]{22})$` → `handle @share`：rewrite + reverse_proxy TOS，
    缺失对象**透传 TOS 404**，绝不回落到 `/index.html`；
  - `/s` 或其它不成形的 `/s/*` → `handle @share_bad` 返回 404（不当前端路由）。
- `/s/<id>` 响应额外带只读安全头：`X-Robots-Tag: noindex, nofollow`、
  `X-Content-Type-Options: nosniff`、`X-Frame-Options: DENY`、
  `Referrer-Policy: no-referrer`、
  `Content-Security-Policy: default-src 'none'; style-src 'unsafe-inline'; img-src https: data:; script-src 'unsafe-inline' https://res.wx.qq.com https://static.cloudflareinsights.com; connect-src 'self' https://cloudflareinsights.com`。
  其它路径的头与缓存策略不变。`script-src` / `connect-src` 只为两个脚本放行：
  内联的微信卡片助手只在微信内置浏览器（UA 含 `MicroMessenger`）里加载
  `res.wx.qq.com` 的 jweixin 并 fetch 同源 `/wx/jsconfig`；`<head>` 里的
  `static.cloudflareinsights.com/beacon.min.js` 是 Cloudflare Web Analytics
  （上报到 `cloudflareinsights.com/cdn-cgi/rum`）。其余来源一律 `'none'`。
- `/wx/jsconfig` 走 `handle @wx` → `reverse_proxy 127.0.0.1:4097`（relay），
  放在 SPA fallback 之前，否则会拿到 `/index.html`。必须放行，否则没法
  给分享页签名：`?url=` 是分享页的完整地址（去掉 `#fragment`，WeChat 按原串哈希签名）。
  relay 未配公众号凭据时回 404、URL 不在白名单回 400、超频回 429、微信侧失败回 502；
  成功响应带 `Cache-Control: no-store`。需要 `NINI_RELAY_WX_APPID` +
  `NINI_RELAY_WX_SECRET`（可选 `NINI_RELAY_WX_ALLOWED_HOSTS`，默认 `nini.flygpt.cc`；
  `NINI_RELAY_WX_RATE_LIMIT_PER_MIN`，默认 120），两者都空时该路由回 404（分享页照常）。
  除 `handle @wx` 之外，`nini.flygpt.cc` 的任何路由都不得指向 relay 端口（校验脚本会拦）。
  `relay.flygpt.cc/wx/jsconfig` 在 Caddy 里直接 `respond 404`，不转发给 relay：
  签名入口只有分享页同源的 `nini.flygpt.cc` 一个。
- 改 Caddyfile 前先跑仓库内校验（静态 + `caddy validate` + `adapt` + 真实容器的路由回归）：

  ```bash
  node deploy/server/check-caddyfile.mjs            # 需要本机 docker（caddy:2.8-alpine 镜像）
  node deploy/server/check-caddyfile.mjs --static-only  # 无 docker 时至少跑静态断言
  ```

## 目录

| 路径 | 内容 |
|---|---|
| `/opt/nini/docker-compose.yml` | caddy + relay 编排（relay 从 `./repo` 构建） |
| `/opt/nini/Caddyfile` | 域名路由与证书（含 `/s/<id>` 分享页 → TOS 反代） |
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
curl -fsSI https://nini.flygpt.cc/ | head -1              # 官网落地页：HTTP/2 200
curl -fsSI https://nini.flygpt.cc/console | head -1       # 控制台 shell：HTTP/2 200
curl -fsSI https://nini.flygpt.cc/console/settings | head -1  # 直达刷新：HTTP/2 200
curl -sSI https://nini.flygpt.cc/connect | head -2        # 301 → /console/connect
```

更新 Caddyfile（含 `/s/<id>` 分享路由时按此执行，先备份再校验后重启）：

```bash
# 本机：先跑校验脚本（静态 + caddy validate + 容器内路由回归）
node deploy/server/check-caddyfile.mjs

# 远端：备份 → 替换 → 校验 → 重启
ssh deploy@nini-host 'cp /opt/nini/Caddyfile /opt/nini/Caddyfile.bak.$(date +%Y%m%d%H%M%S)'
scp deploy/server/Caddyfile deploy@nini-host:/opt/nini/Caddyfile
ssh deploy@nini-host 'docker exec nini-caddy caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile'
ssh deploy@nini-host 'docker restart nini-caddy'
# （或热加载：docker exec nini-caddy caddy reload --config /etc/caddy/Caddyfile --adapter caddyfile）

# 验证（官网 / 控制台 / 分享 200 / 缺失 404 / /dl 不受影响 / relay 仍正常）
curl -fsSI https://nini.flygpt.cc/s/<22位id> | head -20   # 200 + noindex + CSP
curl -sSI https://nini.flygpt.cc/s/<不存在的22位id> | head -1  # 404（不是 200 index.html）
curl -sSI https://nini.flygpt.cc/s/test | head -1         # 404
curl -fsS https://nini.flygpt.cc/ | grep -q '进入控制台'    # 根路径是官网落地页
curl -fsSI https://nini.flygpt.cc/console | head -1       # 控制台：200（no-cache）
curl -fsSI https://nini.flygpt.cc/console/settings | head -1  # SPA 直达：200
curl -SfsSI https://nini.flygpt.cc/connect | head -1      # 301 → /console/connect
curl -sSI https://nini.flygpt.cc/dl/__missing__ | head -1 # 404
curl -fsS http://127.0.0.1:4097/health                    # relay 不变
```

> 分享页依赖每个 `shares/<id>.html` 对象单独 `public-read`（桶保持私有）。
> 若 TOS 返回 403/404，先在 Caddy 之外确认该对象 ACL；Caddy 只是透传状态码，
> 不会回落到 `/index.html`。回滚：把备份的 `Caddyfile.bak.*` 放回并
> `docker restart nini-caddy`。

更新静态控制台（构建产物同时含官网 `home.html` 与控制台 `index.html`）：

```bash
# 本机
pnpm -C apps/web build
tar czf - -C apps/web/dist . | ssh deploy@nini-host \
  'rm -rf /opt/nini/web/* && tar xzf - -C /opt/nini/web && find /opt/nini/web -name "._*" -delete'
```

> 部署前请确认线上 `/opt/nini/Caddyfile` 已按本仓库 `deploy/server/Caddyfile` 更新。
> 本文件已是 `/opt/nini/Caddyfile` 的完整副本（含 `jojo.flygpt.cc` 站点块）；若主机上
> 还有别的、未回写本文件的手工站点块，**不要整文件覆盖**，先 diff 合并再校验/重载。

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
