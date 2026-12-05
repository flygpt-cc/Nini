# 给审核员的说明模板（Review Notes）

> 用途：填入 App Store Connect → App Review Information → Notes，以及 Google Play「App access」说明。
> 提交前把所有 `{{...}}` 替换为真实值。建议同时准备**英文**与**中文**两版。

---

# A. English (copy-paste)

## A.0 Primary path — built-in demo, no service (use this)

```
Nini needs no account and no external server for review: a scripted demo ships inside the app.

1. Open Nini. On the "Connect" screen, tap "Try the demo" (bottom card, labelled NO SERVICE).
2. Tap the session "demo: add retry to upload".
3. When the approval bar appears, tap "允许" (Allow) — or "拒绝" (Deny).

You will see a streamed reply, a `write` tool card going from pending to completed with output, your approval recorded in the conversation, and a second permission that the system denies by itself after a timeout ("系统超时，已自动拒绝该操作" = timed out, auto-denied). Back → "文件" (Files) → README.md / src/upload.ts to preview files.

The demo is labelled "DEMO · Demo · no service" at the top and exits back to the connect screen. It makes no network requests (covered by the test suite).

Optional, only if you want to exercise the real daemon path:
- Direct: https://demo.nini.example.com — token {{DEMO_TOKEN}}
- Relay: wss://relay.nini.example.com — pairing code {{DEMO_PAIRING_CODE}}
```

## A.1 Short version (≤ 2,000 characters)

```
Nini has NO account or sign-in. It is a remote control for a daemon that runs on the user's own computer.

HOW TO TEST (please use our demo server; no install needed):

1) Open the app → Connect → choose "Direct".
2) Service URL: https://demo.nini.example.com
   Token: {{DEMO_TOKEN}}
3) Tap Connect. You will see 3 demo sessions.
4) Open "demo: review this repo". A response streams in and a tool card appears.
5) Trigger the "write" tool → an approval bar appears at the bottom → tap Approve.
6) Go back → Files → open README.md to preview a file.
7) Optional relay path: Connect → "Relay" → wss://relay.nini.example.com
   Pairing code: {{DEMO_PAIRING_CODE}}

The demo server is an isolated instance with a read-only workspace. No sign-in is required; the token only authorizes the demo daemon.

Privacy: no analytics SDK, no account, no developer backend in the default setup. Sessions and files stay on the user's machine (~/.nini). In relay mode, frames are end-to-end encrypted (X25519 + HKDF-SHA256 + AES-256-GCM); the relay sees ciphertext only.

Video walkthrough: https://nini.example.com/demo

If the demo is unreachable, the same flow is shown in the video. Contact: support@nini.example.com
```

## A.2 Full version (for the Notes field)

```
WHAT NINI IS
Nini is a thin client for a coding agent that runs on the user's own computer. The daemon (nini-service) owns all state: sessions, messages, tool calls, permissions, files and the event log. The app connects to that daemon either directly on the local network or through a relay.

NO ACCOUNT
There is no sign-up, no login and no Nini-hosted account. The token in Direct mode is a local credential printed by the user's own daemon. The pairing code in Relay mode is a short-lived code issued by the daemon. Neither is a Nini account.

DEMO ACCESS
- Direct: https://demo.nini.example.com
  Token: {{DEMO_TOKEN}}
- Relay: wss://relay.nini.example.com
  Pairing code: {{DEMO_PAIRING_CODE}} (valid for {{N}} hours)
- Workspace: read-only demo repo. Approving a write will not modify real data.

STEP-BY-STEP
1. Connect → Direct → enter URL and token → Connect.
2. Sessions: three demo sessions are listed (running / needs approval / done).
3. Open "demo: review this repo". The reply streams; tool cards show read/grep/edit.
4. When a write/edit/bash request appears, an approval bar shows Approve / Deny. Tap Approve.
5. Back → Files → open README.md. Files are browsed relative to the demo workspace.
6. Optional: Connect → Relay → enter relay URL and pairing code → repeat step 4.

WHAT TO CHECK
- The UI is native React Native (no WebView).
- Approvals are explicit; read/grep/glob/task are automatic by design (`task` only delegates — its sub-agent's writes still ask).
- A dropped connection resumes by sequence number; you can kill the app and reopen it.

LOCAL NETWORK PROMPT
On first direct connection iOS/macOS may ask for Local Network access. This is required to reach the daemon on the user's LAN. Denying it only disables Direct mode; Relay still works.

ENCRYPTION / EXPORT
The app uses standard cryptography (X25519, HKDF-SHA256, AES-256-GCM) to protect relay traffic. It does not implement proprietary ciphers and is not sold as an encryption product. Export compliance answer: {{ITSAppUsesNonExemptEncryption}}.

PRIVACY
No analytics, advertising or crash SDK. No developer-operated backend by default. Sessions and files stay in ~/.nini on the user's machine. Relay payloads are end-to-end encrypted; the relay cannot read them. Full policy: https://nini.example.com/privacy

KNOWN LIMITATIONS
- Direct mode requires a reachable daemon; the demo server is provided for review.
- No account, subscription or in-app purchase.
- Team workspaces and cloud sync are not available yet.

CONTACT
support@nini.example.com (monitored during review, {{TIMEZONE}}).
```

---

# B. 中文版（可直接粘贴）

## B.1 简版（≤ 2,000 字）

```
Nini 没有账号，也没有登录。它是用户自己电脑上 daemon 的远程控制端。

测试步骤（请使用我们的演示服务器，无需安装）：

1）打开 App → Connect → 选择 “Direct”。
2）Service 地址：https://demo.nini.example.com
   Token：{{DEMO_TOKEN}}
3）点 Connect，会看到 3 个演示会话。
4）打开 “demo: review this repo”，回复会流式出现，并显示工具卡片。
5）触发 “write” 工具 → 底部出现审批条 → 点 Approve。
6）返回 → Files → 打开 README.md 预览文件。
7）可选中继路径：Connect → “Relay” → wss://relay.nini.example.com
   配对码：{{DEMO_PAIRING_CODE}}

演示服务器是隔离实例，工作区只读。不需要登录；token 只是演示 daemon 的本地凭据。

隐私：无分析 SDK、无账号、默认无开发者后端。会话与文件保存在用户机器 `~/.nini`。中继模式下帧经端到端加密（X25519 + HKDF-SHA256 + AES-256-GCM），中继只见密文。

录屏：https://nini.example.com/demo

若演示不可达，录屏展示了同样流程。联系：support@nini.example.com
```

## B.2 完整版

```
产品是什么
Nini 是用户自己电脑上编码 agent 的瘦客户端。daemon（nini-service）独占全部状态：会话、消息、工具调用、权限、文件与事件日志。App 通过局域网直连或中继连接该 daemon。

没有账号
无注册、无登录、无 Nini 托管账号。直连模式的 token 是用户自己 daemon 打印的本地凭据；中继模式的配对码是 daemon 签发的短期码。二者都不是 Nini 账号。

演示访问
- 直连：https://demo.nini.example.com，Token：{{DEMO_TOKEN}}
- 中继：wss://relay.nini.example.com，配对码：{{DEMO_PAIRING_CODE}}（{{N}} 小时内有效）
- 工作区：只读演示仓库，批准写入不会改动真实数据。

分步操作
1. Connect → Direct → 填地址与 token → Connect。
2. Sessions 显示 3 个演示会话（running / needs approval / done）。
3. 打开 “demo: review this repo”，回复流式输出，工具卡片显示 read/grep/edit。
4. 出现 write/edit/bash 请求时，底部显示 Approve / Deny，点 Approve。
5. 返回 → Files → 打开 README.md。
6. 可选：Connect → Relay → 填中继地址与配对码 → 重复第 4 步。

请重点确认
- UI 是原生 React Native，不内嵌 WebView。
- 审批是显式的；read/grep/glob 按设计自动放行。
- 断线后按 seq 重放，杀掉 App 重开可恢复。

本地网络权限
首次直连时 iOS/macOS 可能询问「本地网络」，用于访问用户局域网内的 daemon；拒绝只影响直连，中继仍可用。

加密与出口
使用标准密码学（X25519、HKDF-SHA256、AES-256-GCM）保护中继流量；无自有算法，不作为加密产品售卖。出口合规答案：{{ITSAppUsesNonExemptEncryption}}。

隐私
无分析/广告/崩溃 SDK；默认无开发者后端。会话与文件留在用户机器 `~/.nini`。中继 payload 端到端加密，中继读不到。完整政策：https://nini.example.com/privacy

已知限制
- 直连需要可达的 daemon；审核期提供演示服务器。
- 无账号、无订阅、无内购。
- 团队空间与云同步尚未上线。

联系
support@nini.example.com（审核期 {{TIMEZONE}} 值守）。
```

---

# C. Google Play「App access」字段

Play 的表单只允许很短说明，用下面这段：

```
No account is required. The app connects to a demo daemon we provide.

Direct: https://demo.nini.example.com
Token: {{DEMO_TOKEN}}

Relay: wss://relay.nini.example.com
Pairing code: {{DEMO_PAIRING_CODE}}

Steps: Connect → Direct → enter URL + token → Connect → open "demo: review this repo" → approve the write request → Files → open README.md.
The token is a local credential for the demo daemon, not a user account.
```

---

# D. 提交前自检

- [ ] `{{DEMO_TOKEN}}`、`{{DEMO_PAIRING_CODE}}`、`{{N}}` 全部替换。
- [ ] demo 在提交前 24 小时与审核期间保持可用。
- [ ] 配对码有效期覆盖审核周期（必要时用长有效期专用码）。
- [ ] 录屏链接无需登录即可播放。
- [ ] 时区与值守邮箱写清。
- [ ] 英文版与中文版内容一致。
- [ ] 不要把内部 TODO、真实 token、内网地址留在 Notes 里。
