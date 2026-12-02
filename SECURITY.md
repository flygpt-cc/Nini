# 安全策略

Nini 的威胁模型与「已实现 / 仍缺什么」的权威说明在
[`docs/adr/0002-relay-security.md`](docs/adr/0002-relay-security.md)。本文件只回答
「怎么报、多久回、哪些算、哪些不算」。

---

## 支持的版本

当前处于 `0.1.x` 预发布阶段，只为最新的 `0.1.x` 提供安全修复。

| 版本 | 支持 |
| --- | --- |
| `0.1.x`（当前 `0.1.0`） | ✅ 接收报告并修复 |
| `< 0.1.0` / 未打 tag 的本地构建 | ❌ 不提供安全支持，请先升级到当前 `main` 或项目发布的构建 |

升级方式见 README「安装 Nini」与 `scripts/install-cli.sh`；relay 升级见
`docs/DEPLOYMENT.md`。

---

## 如何报告

**不要为安全漏洞开公开 Issue、PR 或 Discussion。**

- 邮箱：**security@flygpt.cc**
- 加密：可选。需要 PGP 时在邮件里说明，我们回复当前公钥与指纹后再发密文；不要在首次邮件里
  粘贴私钥或完整 token。
- 建议标题：`[security] <组件>: <一句话影响>`，例如 `[security] relay: pairing code replay`。

请尽量包含：

1. 受影响组件与版本/提交（`nini-service` / `nini-relay` / `nini-cli` / web / mobile / desktop）。
2. 部署形态：直连、经 relay（自建或公共）、是否 `NINI_E2E=off`。
3. 复现步骤或最小 PoC；如果是协议问题，给出帧/请求样例（**脱敏** token、配对码、密钥）。
4. 影响判断：能读到什么、能改什么、是否需要本地访问或已配对客户端。
5. 你希望的披露方式与时间（默认协调披露）。

不要附带真实用户数据、生产 token、`~/.nini` 整目录或未脱敏日志。

---

## 响应时限

| 阶段 | 目标 |
| --- | --- |
| 确认收到 | **72 小时内** |
| 初步定级与影响范围 | 确认后 5 个工作日内 |
| 修复与验证 | 按严重度排期；高危优先，具体时间在私信中同步 |
| 公开披露 | 修复发布后协调进行；默认在 `CHANGELOG.md` 的 `Security` 段落致谢（可匿名） |

这是开源项目的尽力而为承诺，不是商业 SLA。若 72 小时内没有收到确认，请在**同一邮件线程**
再提醒一次，不要换渠道公开。

---

## 范围

接收报告的范围：

- **`apps/nini-service`**：认证与 token、REST/WS、文件沙箱与路径穿越、PTY、RPC 派发、
  事件 seq/重放、relay 客户端、`/api/mcp/**`。
- **`apps/nini-relay`**：配对码校验与哈希、通道多路复用、client token、限流、帧上限、
  机器密钥校验、Redis 注册表。
- **`packages/nini-core`**：工具执行与权限决策、provider 解析、sqlite store、导入器。
- **客户端**：`nini-cli`、`apps/web`、`apps/mobile`、`apps/desktop` 的凭据处理、深链、
  WebView/原生桥、E2E 握手与随机数使用。
- **协议与 SDK**：`packages/nini-protocol`、`packages/nini-sdk-ts` 的序列化、
  重放/去重、E2E 实现。

特别欢迎：认证绕过、越权读写工作区外文件、relay 读取明文、配对码/令牌泄露路径、
E2E 降级为明文、移动端随机数回退、命令注入、SSRF、路径穿越、XSS（Web 控制台渲染
模型输出/文件名处）。

---

## 已知边界（不是漏洞）

以下行为是**当前设计**，已在 ADR 0002 与 README「安全边界」中公开；按已知风险处理，
不重复计入安全报告，但欢迎提交改进方案：

1. **relay 无连接内 PFS 轮换**：会话密钥在握手时派生一次，长连接不 rekey。X25519 临时
   密钥对配对码泄露提供一定前向保护，但内存密钥泄露会暴露整条连接。
2. **同一通道内无帧计数器/重放保护**：AAD 只有 `channel_id`；捕获的密文帧可被重放到同一
   活通道。业务事件按 `(session_id, seq)` 幂等，降低了影响，但密码层不拒绝重复。
3. **配对码可被持有者共享**：默认 `single_use=false`，TTL 内拿到码的人都能接入并解密；
   50 bit 空间 + 每 IP 限流使在线爆破不可行，但泄露的码在有效期内就是有效凭据。
4. **relay 可以拒绝服务**：E2E 只保护机密性，不保护可用性；恶意 relay 可以丢帧、延迟、
   断连或拒绝配对。可用性重要时请自建 relay。
5. **relay 的活连接是进程内的**：`RedisRegistry` 只共享配对/路由状态，跨实例转发需要
   presence/pubsub；relay 重启会断开所有通道（客户端按 `seq` 重连重放）。
6. **持有 token 或配对码 = 完整权限**：`~/.nini/token` 是单一长期 Bearer token；
   `--host 0.0.0.0` 且 token 泄露时，能访问端口的人可读工作区、执行命令。这不是提权漏洞，
   是部署与凭据管理问题。
7. **E2E 不防端点失陷**：service 或客户端内存被读、恶意插件、被攻陷的操作系统，都不在
   E2E 的保护范围内。
8. **Expo Go 下 E2E 不可用是预期行为**：Hermes 缺 WebCrypto，App 依赖
   `react-native-get-random-values`；缺该原生模块时入口禁用 `Math.random` 回退并明确报
   E2E 不可用，而不是静默降级。请使用 dev build。
9. **Android 明文 HTTP 限制是策略**：只允许 loopback、模拟器别名与 `.local`；局域网字面
   IP 被拒需要改用 `.local`/HTTPS/VPN，这不是绕过漏洞。
10. **relay 看不到客户端 IP 是默认**：IP 只用于限流，不落库；`NINI_RELAY_SHARE_PEER=1`
    才会向对端暴露 peer 信息，属于运维显式选择。

如果你发现上述边界可以被**放大**成新的影响（例如无 PFS 导致跨连接解密、限流可被绕过、
配对码哈希可被离线还原），那仍然是有效报告，请在邮件里说明放大路径。

---

## 不属于本策略范围

- 你自己部署环境的错误配置（未上 TLS、把 relay 直接暴露在公网、`NINI_E2E=off`、
  `--host 0.0.0.0` 且 token 泄露）。
- 已经拿到合法 token/配对码后的「越权」——这是授权模型，不是漏洞。
- 依赖项的已知 CVE：请同时给上游报告；我们会跟进升级。
- 社会工程、物理访问、对自有实例的 DoS/压测。
- 纯建议/加固意见：可以开普通 Issue 或 Discussion，不必走私密渠道。

---

## 致谢

修复发布后，我们会在 `CHANGELOG.md` 的 `Security` 段落记录修复内容，并按报告人意愿致谢。
如果你希望匿名，请在邮件中注明。
