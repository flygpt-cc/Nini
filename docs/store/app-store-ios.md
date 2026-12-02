# iOS / iPadOS — App Store 上架材料

> 主语言：English (U.S.)；副语言：简体中文（zh-Hans）。
> 所有字符数上限以 App Store Connect 当前校验为准；下方标注了实测字符数。

---

## 1. 元数据（English 主语言）

### 1.1 App 名称（≤30）

```
Nini: Remote Coding Agent
```
字符数：**25**。

### 1.2 副标题（≤30）

```
Your coding agent, anywhere
```
字符数：**27**。

### 1.3 促销文本（≤170，可随时改，不需审核）

```
Control the coding agent on your own machine from phone, tablet or Mac. Approve tools, watch replies stream, and resume any session. Your code stays on your device.
```
字符数：**164**（含空格与句点，低于 170）。

### 1.4 描述（≤4000）

```
Nini is a remote control for the coding agent that runs on your own computer.

Run the Nini daemon on your laptop or workstation. It owns every piece of state: sessions, messages, tool calls, permissions, files and the event log. The CLI, web console, iPhone, iPad and Mac apps are thin clients on one protocol. They show the same event stream, and a client that drops off can resume from the last event it saw.

WHY NINI

• Your work stays on your machine.
Sessions, messages and file contents are stored in ~/.nini on your own computer. There is no Nini account, no sign-up and no analytics SDK. The default setup has no developer-operated backend.

• Approve tools from wherever you are.
Reading, grep and glob run automatically. Writing files, editing files and running shell commands wait for an explicit approval on whichever client you are holding. One tap approves or denies that request, and the approver is recorded in the event log.

• One session, every screen.
Start on the CLI, continue on your phone, review on your Mac. Every event carries a sequence number, so a reconnecting client replays what it missed instead of losing it.

• Works behind NAT.
Your daemon dials out to a relay; clients join with a pairing code. Relay frames are end-to-end encrypted with X25519, HKDF-SHA256 and AES-256-GCM, so the relay forwards ciphertext it cannot read. You can also skip the relay and connect directly on your LAN or VPN.

• Bring your own model.
Point the daemon at any OpenAI-compatible endpoint with NINI_BASE_URL, NINI_API_KEY and NINI_MODEL. If no provider is configured, it uses a built-in offline echo runtime so you can explore the interface without sending anything anywhere.

WHAT YOU CAN DO

• List, create and resume sessions
• Send a prompt and watch the response stream in
• See every tool call and its output
• Approve or deny write, edit and bash requests
• Abort a running turn
• Browse and preview files in your workspace
• Connect directly on your LAN/VPN, or through an end-to-end encrypted relay
• On Mac, add menu bar status, notifications, a global shortcut, nini:// links and multiple windows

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

No analytics, no advertising SDKs, no tracking. Read the policy: https://nini.example.com/privacy

Self-host the relay, or keep everything on your own network.
```
字符数：约 **2,721**（含换行，低于 4,000）。

### 1.5 关键词（≤100，逗号分隔，不含 App 名称、不堆竞品商标）

```
coding agent,remote control,developer tools,terminal,self-hosted,approvals,relay,cli,diff
```
字符数：**89**（实测；提交前用 App Store Connect 再校一次）。

> 说明：未使用 VS Code、Cursor、GitHub、OpenAI、Claude、SSH 等第三方商标作为关键词；`ssh` 也未使用，避免暗示协议兼容。

### 1.6 分类与其它字段

| 字段 | 值 |
| --- | --- |
| 主分类 | Developer Tools |
| 次分类 | Productivity |
| 内容版权 | 不含第三方内容（`TODO(主体)` 确认） |
| 价格 | 未定价（TODO；**不对外写金额或「免费」**） |
| 内购 | 无 |
| 广告 | 无 |
| 登录 | 不需要账号；连接自建 service 需 token/配对码 |
| 支持 URL | `https://nini.example.com/support` |
| 营销 URL | `https://nini.example.com/` |
| 隐私政策 URL | `https://nini.example.com/privacy` |

---

## 2. 年龄分级问卷（Apple）

按下表作答；如问卷措辞更新，以 App Store Connect 实时界面为准。

| 问题类别 | 作答 |
| --- | --- |
| Cartoon or Fantasy Violence | None |
| Realistic Violence | None |
| Prolonged Graphic or Sadistic Realistic Violence | None |
| Profanity or Crude Humor | None |
| Mature/Suggestive Themes | None |
| Horror/Fear Themes | None |
| Medical/Treatment Information | None |
| Alcohol, Tobacco, or Drug Use or References | None |
| Simulated Gambling | None |
| Sexual Content or Nudity | None |
| Graphic Sexual Content and Nudity | None |
| Unrestricted Web Access | **No**（无内置浏览器） |
| Gambling and Contests | No |
| User-Generated Content | **No**（无社区、无跨用户分享；内容只属于本机用户） |
| Messaging and Chat | **No**（无用户间通信；只有用户与本机 agent） |
| Advertising | No |
| In-App Purchases | No |
| Loot Boxes | No |
| Age Assurance / Parental Controls | 不适用 |

**结论**：4+。

> 注意：App 会显示用户自己 agent 生成/读取的任意文本（可能含代码或脏话），但这不是面向公众分发的内容，也不存在跨用户传播路径。若审核质疑，引用「User-Generated Content = No（no sharing between users）」并说明数据只在本机。

---

## 3. 截图规格与逐图文案

### 3.1 规格（App Store Connect 当前要求）

| 槽位 | 像素 | 数量 | 备注 |
| --- | --- | --- | --- |
| iPhone 6.9" | 1320×2868（或 1290×2796） | 3–10 | 必需 |
| iPhone 6.5" | 1284×2778（或 1242×2688） | 3–10 | 兼容旧机型 |
| iPad 13" | 2064×2752（或 2048×2732） | 3–10 | 声明支持 iPad 则必需 |

现有资产：`docs/brand/store/out/phone-1290x2796.png`（中文）、`tablet-2048x2732.png`（中文，**且画面是 Web 控制台，不是 iPad App**）、`desktop-2880x1800.png`（中文，macOS 用）。

**必须重做**：
1. 英文版手机截图，画面必须来自**真实 RN App**（Sessions / Chat / Permission / Files）。
2. iPad 截图必须是 **iPad 上的 RN App**，不能用 Web 控制台的平板 mockup 冒充。
3. 去掉画面里的第三方模型名（`claude-sonnet`），改为 `your model` 或留空。

### 3.2 逐图文案（English，6.9" 与 6.5" 共用）

| # | 画面（真实 App） | 主文案 | 副文案 |
| --- | --- | --- | --- |
| 1 | SessionsScreen：3 个会话，状态 running / needs approval / done | Your agent, in your pocket. | Sessions, tools and approvals from your phone. |
| 2 | ChatScreen：工具卡片 + PermissionBar（Approve / Deny） | Approve tools from anywhere. | Nothing writes or runs without your say-so. |
| 3 | ChatScreen：流式回复 + 多个 tool call 结果 | Watch every step stream in. | Tool calls, output and replies on one timeline. |
| 4 | SessionsScreen + ConnectionBar 显示 `relay · live` | Same session, every device. | Reconnect and pick up at the last event. |
| 5 | FilesScreen：目录 + 文件预览 | Browse your workspace. | Open the files your agent is working on. |
| 6 | ConnectScreen：Direct / Relay 两种模式 | Private by design. | End-to-end encrypted relay. No account. |

### 3.3 iPad 13" 文案（4–5 张）

| # | 画面 | 主文案 | 副文案 |
| --- | --- | --- | --- |
| 1 | iPad Sessions 全屏 | A bigger view of the same session. | Same event stream as CLI, web and Mac. |
| 2 | iPad Chat + PermissionBar | Review and approve on iPad. | Each request needs an explicit decision. |
| 3 | iPad Files 预览 | Read the code where it lives. | Files stay in your workspace. |
| 4 | iPad Connect（Relay） | Join with a pairing code. | Relay sees ciphertext only. |

> 截图内不要出现真实 token、内网 IP、用户名、仓库私有路径。用 `~/project`、`192.168.1.10` 这类示例值。

---

## 4. App Review 备注（关键：如何在没有账号的情况下跑通）

> 本产品**没有账号体系**，但需要一台运行 daemon 的机器。审核员不可能自建，所以必须提供一个**公网可达的演示服务**。完整模板见 `review-notes.md`，这里是提交时填进 App Review Information 的要点。

必填内容：

1. **Demo service**：`https://demo.nini.example.com`（直连）或 `wss://relay.nini.example.com` + 一次性配对码（提交时现生成，300s 有效；建议申请延长或提供可重复使用的专用码）。
2. **Demo token**：`DEMO_TOKEN_PLACEHOLDER`（只读演示工作区，避免审核员改到真实内容）。
3. **分步操作**：
   - 打开 App → Connect → 选 Direct → 填 URL + token → Connect
   - Sessions 里点 `demo: review this repo` → 看到 mock 工具调用与流式回复
   - 在 Chat 里触发一次 `write` → 底部出现 Approve/Deny → 点 Approve
   - Files → 打开 `README.md` → 预览
   - 切到 Relay → 填 relay URL + pairing code → 重复上面一步
4. **录屏**：`https://nini.example.com/demo`（3–5 分钟，含直连与中继两条路径）。
5. **说明**：App 不需要登录；demo 服务是隔离实例，24 小时后销毁。

**已解决（N26，2026-12-02）**：App 内已内置**离线 demo 模式**（`Try the demo`，无网络、无 service、无账号），审核员 3 步内可走完会话 / 流式回复 / 工具调用 / 审批 / system 超时拒绝 / 文件浏览。操作说明与技术说明见 `demo-mode.md`，截图见 `assets/demo-mode/`，实现位于 `apps/mobile/src/demo/`（`DemoTransport` 实现与直连/relay 相同的 `Transport` 接口）。

剩余可选事项：若仍希望提供公网 demo service（用于展示真实 relay 路径），按上面第 1–5 条准备；但**不再是提审的硬阻塞**。

---

## 5. 隐私标签（App Privacy / Nutrition Label）

与 `google-play.md` 的 Data safety 表逐项一致。核心结论：

| 类别 | 声明 |
| --- | --- |
| Data Used to Track You | **None** |
| Data Linked to You | **None** |
| Data Not Linked to You | **None**（默认/自托管配置） |

理由：
- 无账号、无分析 SDK、无广告 SDK。
- 会话与文件只写本机 `~/.nini`。
- 中继只转发 E2E 密文，运营方读不到 payload。
- 唯一例外：若发行方**自运营**官方 relay，IP、machine_id、连接时间为运营方可观测的元数据；此时需在「Data Not Linked to You → Device ID / Diagnostics」中如实勾选，并在隐私政策披露。**默认按自托管写，官方 relay 上线前必须回来改。**

---

## 6. 出口合规（加密）声明

### 6.1 结论（建议）

**建议填 `ITSAppUsesNonExemptEncryption = NO`，但以法务书面确认为准。**

### 6.2 依据

- App 使用的密码学仅为**标准算法**：X25519（密钥协商）、HKDF-SHA256（派生）、AES-256-GCM（认证加密）、HMAC-SHA256（握手证明）。
- 用途限定为**认证与传输机密性**：中继通道的端到端加密、token 校验、配对码哈希。
- 不含自有/私有算法，不做加密产品的销售，不提供密码学定制能力。
- 属于大众市场软件中「为保护通信内容而使用标准加密」的常见情形。
- 实现来源：`apps/nini-service/nini_service/e2e.py`、`packages/nini-sdk-ts/src/e2e.ts`；底层库 `cryptography`（Python）与 `@noble/*`（JS）。

### 6.3 例外与必须改判的情形

出现以下任一情况，应改答 **YES**（使用非豁免加密），并按 EAR 走自分类/年度报告：

1. 法务认定自定义 E2E 协议不属于豁免范围（不同司法辖区口径不同）。
2. 未来加入**自有算法**、密钥托管、企业密钥管理或加密硬件。
3. 面向受制裁国家/地区分发，或用于政府/国防场景。
4. App 内置 VPN、加密存储产品等被单独监管的功能。

### 6.4 操作步骤

1. `apps/mobile/app.json` 的 `ios.infoPlist` 增加：
   ```json
   "ITSAppUsesNonExemptEncryption": false
   ```
   （若改判 YES，则设为 `true`，并在 App Store Connect 上传后按提示提交文档。）
2. App Store Connect → App Information → **App Encryption Documentation**：选择「No」对应豁免声明。
3. 法国分发：App Store Connect 会单独询问是否使用加密；按同一结论作答，保留法务邮件作为证据。
4. 归档证据（提交截图 + 法务确认邮件）到发布记录。

> 不要写「military-grade」「bank-grade」「unbreakable」。对外只说标准算法与用途。

---

## 7. 审核被拒高发点（iOS 专项）

| 风险 | 条款 | 本产品对策 |
| --- | --- | --- |
| 无法使用（需要外部服务） | 2.1 | 提供公网 demo service + 录屏 + 分步说明；保留 7 天缓冲 |
| 只是 Web 套壳 | 4.2 | 说明是原生 RN 客户端 + 原生连接管理；截图展示原生组件；不内嵌 WebView |
| 隐私政策缺失/不符 | 5.1.1 | 三个 URL 上线；隐私标签与 Data safety 同源 |
| 本地网络无用途说明 | 5.1.1 / iOS 14 | 加 `NSLocalNetworkUsageDescription`，写明「连接你局域网内的 Nini daemon」 |
| 加密出口未答 | — | 按 §6 作答并留证 |
| AI 生成内容无举报机制 | 1.2 / 4.7（如适用） | 说明生成发生在用户自有机器、使用用户自选模型，App 不托管生成；提供支持邮箱 |

完整 5 条通用高发原因见 `submission-checklist.md` §4。
