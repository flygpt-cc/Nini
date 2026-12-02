# Google Play — 商店条目、Data safety、分级与权限

> 包名：`cc.flygpt.nini`（`nini.flygpt.cc` 的反写，自有域名；2026-12-02 定稿，见 `apps/mobile/app.json`）。
> 账号：Play Console **待注册**。
> 发布日期约束：个人新账号需 12 名测试者 × 连续 14 天封闭测试才能申请生产访问（详见 README §2）。

---

## 1. 商店条目文案

### 1.1 应用名称（≤30）

```
Nini: Remote Coding Agent
```
（25 字符）

### 1.2 简短说明（≤80）

```
Remote control for the coding agent on your own machine.
```
（56 字符）

### 1.3 完整说明（≤4000）

```
Nini is a remote control for the coding agent that runs on your own computer.

Run the Nini daemon on your laptop or workstation. It owns every piece of state: sessions, messages, tool calls, permissions, files and the event log. The CLI, web console, phone, tablet and Mac apps are thin clients on one protocol. They show the same event stream, and a client that drops off resumes from the last event it saw.

WHY NINI

• Your work stays on your machine.
Sessions, messages and file contents are stored in ~/.nini on your own computer. There is no Nini account, no sign-up and no analytics SDK.

• Approve tools from wherever you are.
Reading, grep and glob run automatically. Writing files, editing files and running shell commands wait for an explicit approval on whichever client you are holding.

• One session, every screen.
Start on the CLI, continue on your phone, review on your Mac. Every event carries a sequence number, so a reconnecting client replays what it missed.

• Works behind NAT.
Your daemon dials out to a relay; clients join with a pairing code. Relay frames are end-to-end encrypted with X25519, HKDF-SHA256 and AES-256-GCM, so the relay forwards ciphertext it cannot read. You can also connect directly on your LAN or VPN.

• Bring your own model.
Point the daemon at any OpenAI-compatible endpoint with NINI_BASE_URL, NINI_API_KEY and NINI_MODEL. Without a configured provider it uses a built-in offline echo runtime.

WHAT YOU CAN DO

• List, create and resume sessions
• Send a prompt and watch the response stream in
• See every tool call and its output
• Approve or deny write, edit and bash requests
• Abort a running turn
• Browse and preview files in your workspace
• Connect directly on your LAN/VPN, or through an end-to-end encrypted relay

WHAT NINI IS NOT

• No sign-up, no subscription, no in-app purchases
• Single-user and local-only in this version
• Not a hosted coding service: the model runs where you point it

REQUIREMENTS

• A computer running the Nini daemon (Python 3.12, macOS or Linux)
• A model endpoint, or the built-in echo runtime for a quick look
• Direct mode: a reachable host and the local token
• Relay mode: a relay URL and a pairing code

PRIVACY
No analytics, no advertising SDKs, no tracking. Policy: https://nini.example.com/privacy

Self-host the relay, or keep everything on your own network.
```
字符数：约 **2,361**。

### 1.4 其它条目字段

| 字段 | 值 |
| --- | --- |
| 应用类别 | Tools（备选：Productivity） |
| 标签 | Developer tools, Remote access, Productivity |
| 图标 | 512×512 PNG，32-bit，无透明 |
| 特色图 | 1024×500 PNG/JPG |
| 手机截图 | 2–8 张，16:9 或 9:16，最短边 ≥320 |
| 7" / 10" 平板截图 | 若声明平板支持则必填 |
| 隐私政策 | `https://nini.example.com/privacy` |
| 支持邮箱 | `support@nini.example.com` |
| 网站 | `https://nini.example.com/` |
| 价格 | 未定价（TODO；**不对外写金额或「免费」**） |
| 广告 | 无 |
| 内购 | 无 |

---

## 2. Data safety 表

### 2.1 顶层问题（先答这三个）

| 问题 | 作答 | 说明 |
| --- | --- | --- |
| Does your app collect or share any of the required user data types? | **No**（默认/自托管） | 无账号、无分析 SDK、无开发者后端；payload 只到用户自己的机器或自托管 relay |
| Is all of the user data collected by your app encrypted in transit? | **Yes**（中继模式） | 中继为 TLS + E2E（AES-256-GCM）；直连为局域网内 HTTP/WS，由用户自行决定是否加 TLS |
| Do you provide a way for users to request that their data be deleted? | **Yes（本地删除）** | 卸载 App + 删除宿主机 `~/.nini`；无账号可注销 |

> 若发行方**自运营官方 relay**，第一问必须改答 **Yes**，并至少勾选「Device or other IDs」，同时在隐私政策披露 IP / machine_id / 连接时间的保留期。默认按自托管填写。

### 2.2 逐项表（与隐私政策 §4 一一对应）

| # | Play 数据类别 | 具体项 | 收集 | 共享 | 传输加密 | 可删除 | 依据 / 隐私政策对应 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| DS1 | Personal info | Name | 否 | 否 | — | — | 无账号，不采集（隐私 §5.1） |
| DS2 | Personal info | Email address | 否 | 否 | — | — | 无注册/登录（§5.1） |
| DS3 | Personal info | User IDs | 否 | 否 | — | — | 无账号；`machine_id` 是随机机器标识，不是用户 ID（§5.4） |
| DS4 | Personal info | Address / Phone | 否 | 否 | — | — | 不采集（§5.1） |
| DS5 | Financial info | 全部 | 否 | 否 | — | — | 无支付、无内购（§5.1） |
| DS6 | Health & fitness | 全部 | 否 | 否 | — | — | 不采集（§5.1） |
| DS7 | Messages | Other in-app messages | 否 | 否 | 是（中继） | 是（本地） | 会话内容只写本机 `~/.nini/nini.db`；中继只见密文（§5.2） |
| DS8 | Photos & videos | 全部 | 否 | 否 | — | — | 无相册权限（§5.1） |
| DS9 | Audio | 全部 | 否 | 否 | — | — | 无麦克风权限（§5.1） |
| DS10 | Files & docs | 全部 | 否 | 否 | 是（中继） | 是（本地） | 文件只在本机 workspace 读写；越界 403（§5.3） |
| DS11 | Calendar | 全部 | 否 | 否 | — | — | 不采集（§5.1） |
| DS12 | Contacts | 全部 | 否 | 否 | — | — | 不采集（§5.1） |
| DS13 | App activity | App interactions | 否 | 否 | — | 是（本地） | 事件日志在本机 sqlite（§5.5） |
| DS14 | App activity | Other user-generated content | 否 | 否 | 是（中继） | 是（本地） | 同 DS7（§5.2） |
| DS15 | App activity | In-app search history | 否 | 否 | — | — | 无搜索历史（§5.1） |
| DS16 | Web browsing | 全部 | 否 | 否 | — | — | 无内置浏览器（§5.1） |
| DS17 | App info & performance | Crash logs | 否 | 否 | — | — | 无崩溃上报 SDK（§5.6） |
| DS18 | App info & performance | Diagnostics | 否 | 否 | — | — | 日志只在本机 `~/.nini/logs`（§5.6） |
| DS19 | Device or other IDs | Device or other IDs | **否（默认）** / 是（官方 relay） | 否 | 是 | 是 | `machine_id` 随机生成，仅用于中继路由；官方 relay 上线需改答（§5.4） |
| DS20 | Location | Approximate / Precise | 否 | 否 | — | — | 不请求定位；relay 日志中的 IP 不用于定位（§5.4） |

### 2.3 与隐私政策的对照规则

- 表内「收集」列 = 隐私政策 §5「我们不收集」的否定清单。
- 表内「共享」列 = 隐私政策 §6「第三方」中没有开发者侧共享；用户自选模型端点与自托管 relay 属于**用户自己的处理者**，不是开发者共享。
- 表内「可删除」列 = 隐私政策 §8「删除方式」。
- 任何一项改动（例如加分析 SDK、加官方 relay、加推送）都必须**同时**改本表、隐私政策、iOS 隐私标签，否则视为不一致，禁止提交。

---

## 3. 内容分级问卷（IARC）

| 问题 | 作答 |
| --- | --- |
| Violence（卡通/写实/血腥） | No |
| Sexuality / Nudity | No |
| Language（脏话） | No（App 本身不含；用户 agent 输出不受开发者控制） |
| Controlled substances（烟酒毒） | No |
| Gambling（真实/模拟） | No |
| Horror / Fear | No |
| User interaction / communication between users | **No**（无社区、无跨用户消息） |
| Users can share personal info | No |
| Users can share location | No |
| Digital purchases | No |
| Ads | No |
| Unrestricted web access | No |
| AI-generated content | **Yes（声明）** — 见 §5 |

预期结果：**Everyone / PEGI 3 / ESRB Everyone**。

---

## 4. 目标 API level 与权限

### 4.1 目标 API level

- Play 每年上调最低 `targetSdk`。2025-08-31 起新应用与更新要求 **API 35（Android 15）**；2026 年对应 **API 36（Android 16）**。
- **以 Play Console 的 “Target API level” 提示为准**（当前应至少 36），不要照抄本文。
- 构建后核对：
  ```bash
  cd apps/mobile
  npx expo config --type public        # 看 android.targetSdkVersion（如显式配置）
  # 或解包 AAB 后检查 AndroidManifest 的 targetSdkVersion
  ```
- Expo SDK 58 的默认值可能低于要求，必要时在 `app.json` 的 `expo.android` 下显式设置 `targetSdkVersion` 并重新 prebuild。

### 4.2 权限声明

| 权限 | 是否需要 | 说明 |
| --- | --- | --- |
| `android.permission.INTERNET` | **是** | 连接 daemon / relay |
| `android.permission.ACCESS_NETWORK_STATE` | 可选 | 仅用于网络状态提示；不加也能工作 |
| `POST_NOTIFICATIONS` | **否** | 当前移动端无本地/推送通知；加了就必须声明并解释 |
| `CAMERA` / `RECORD_AUDIO` | 否 | 未使用 |
| `ACCESS_FINE_LOCATION` / `COARSE` | 否 | 未使用 |
| `READ/WRITE_EXTERNAL_STORAGE` | 否 | 文件访问走 App 私有目录与 service API |
| `FOREGROUND_SERVICE` | 否 | 无常驻后台服务 |

### 4.3 明文流量（必须处理）

- 直连模式默认是 `http://192.168.x.x:4096`。Android 9+ 默认禁止明文流量，**不改就会连不上**。
- 不要图省事开全局 `android:usesCleartextTraffic="true"`（Play 与安全评审都会盯）。
- 推荐在 `app.json` 配置 network security config，仅放行 RFC1918 / 链路本地：
  ```xml
  <network-security-config>
    <base-config cleartextTrafficPermitted="false" />
    <domain-config cleartextTrafficPermitted="true">
      <domain includeSubdomains="false">192.168.0.0</domain>
      <!-- 实际应按网段配置；Android 的 domain-config 不支持 CIDR，需改用运行时校验或要求 https -->
    </domain-config>
  </network-security-config>
  ```
  > 注意：Android 的 `<domain>` 不支持 CIDR。可行方案：要求直连使用 `https://`（自签证书需用户信任），或在 App 内做「仅允许私有 IP」的运行时校验并保留全局明文关闭。**这是一个待定的工程决策，发布前必须定稿。**

---

## 5. Google Play「AI 生成内容」政策

Play 要求：使用 AI 生成内容的应用需防止违规内容并提供举报途径。

本产品的实际情况：

- 生成发生在**用户自己的机器**上，由**用户自己配置的模型**完成；发行方不托管生成、不提供模型。
- App 只是显示用户自己 agent 的输出。
- 因此不适用「开发者生成内容」的托管责任，但仍需：
  1. 在商店说明与隐私政策中写清「BYO model，生成在用户机器上」。
  2. 提供反馈/举报邮箱 `support@nini.example.com`，并在支持页说明如何举报不当输出。
  3. 保留本说明作为审核应答材料。

> 若未来上线托管模型或官方云服务，必须重新评估该政策并更新本文件。

---

## 6. 提交前核对（摘要）

- [ ] 包名归属确认。
- [ ] 签名密钥 + Play App Signing。
- [ ] `targetSdk` 达标。
- [ ] 明文流量方案定稿。
- [ ] 512 图标、1024×500 特色图、手机/平板截图（英文）。
- [ ] Data safety 表与隐私政策逐条一致（§2.3）。
- [ ] 内容分级问卷。
- [ ] 隐私政策 URL 公网可达。
- [ ] 封闭测试（个人号 12×14 天）。
- [ ] AI 内容说明与举报邮箱。

完整勾选见 `submission-checklist.md`。
