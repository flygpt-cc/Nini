# Nini 发布日素材

> 摘要：发布日可直接取用的一整套文案——产品长文、Product Hunt/HN 英文稿、X 线程 8 条、国内三平台版本与 5 条 FAQ。

使用说明：

- 中文长文约 1000 字，可直接作为公众号/博客首发；英文稿用于 Product Hunt 与 Show HN。
- 所有数字来自仓库实测（见文末「口径」），没有对外承诺 SLA、合规认证或价格。
- 文中不写托管 relay 的价格、免费额度或 SLA；托管 relay 尚未开放。

---

## 一、产品介绍长文（中文，约 1000 字）

### 我把编码 agent 关在了家里那台 Mac mini 上

先说一个很具体的场景。

晚上十点，你在回家的地铁上。白天让 agent 改的那批测试还没跑完，它可能正在等你批准一次 `write`，也可能已经卡在某个报错上。你的代码在那台常开的 Mac mini 里，agent 也在里面，而你手上只有一部手机。于是你打开远程桌面，等它转圈，拖动一个不属于手机的界面，找到那个终端窗口，再小心翼翼地按一个 `y`。

这个动作本身就说明问题：agent 已经能写代码、跑命令、改文件了，但控制它的方式还停留在「坐在那台机器前」。

Nini 要做的事很简单：**把 agent 留在你的机器上，把控制权交给你手上的任何一块屏幕。**

### 它不是又一个云端 IDE

Nini 的架构里只有一个地方存状态：跑在你机器上的 `nini-service`。会话、消息、事件、工具调用、权限请求、文件、PTY，全在这一个进程里，落本地 sqlite。CLI、Web 控制台、手机 App、macOS 桌面端都是瘦客户端，读同一份协议、同一条事件流。

这带来三个很实际的结果。

**其一，断线不等于丢状态。** 每个事件带一个单调递增的 `seq`。手机切后台、笔记本合盖、Wi-Fi 换网，客户端回来时带 `since=seq` 重连，服务端把中间的事件补给你；冷启动时先取一次 `snapshot`，再订阅，避免快照和订阅之间漏事件。我们的三端 E2E 里专门有一步：客户端断开再重连，断言 0 缺帧、0 重复。

**第二，审批不再绑在一个终端上。** 工具调用分两类：`read`/`grep`/`glob` 自动放行，`write`/`edit`/`bash` 需要审批。权限请求会广播到所有在线端，你在手机上点「允许」，其他端的事件流里同时出现结果，事件里记着是谁批的（`by`）。对个人开发者，这是「人不在也能放行」；对小团队，这是「谁批的能查到」。

**第三，代码不用搬到别人的云上。** 工作站通常在 NAT 后面，没有公网 IP。Nini 的做法是让 service 主动外联一个 relay，客户端用 10 位配对码接进来，默认 300 秒有效，一个码可以同时接 CLI、网页和手机。通道不是「TLS 到 relay 就完事」：客户端和服务端先做 X25519 握手，HKDF 派生密钥，之后每个业务帧都用 AES-256-GCM 加密。relay 只按配对码的哈希路由，不看 payload、不持久化内容。我们写了一个专门的验证脚本：让一个检查代理站在 relay 的位置，记录它看到的每一个字节，结果是 22 个 payload 里 0 个包含 prompt、事件名或配对码。

### 它现在能做到什么程度

诚实地说：这是一个刚把地基打完的版本，不是「什么都有」的成品。

已经跑通的：

- 5 个平台：CLI、Web、iOS、Android、macOS 桌面（手机端同一份 Expo 代码）。
- Python 测试 1115 项，单次全量 1115 通过（2026-12-03，97.19s）；其中协议、核心、服务、relay、CLI 都有独立测试。
- 三端互通 E2E：真 service + 真 relay + 三个中继客户端，8/8 步、75 项检查，覆盖同一 `seq` 流、同一段 delta、跨端审批、跨端中止、断线重连。
- Web 真链路 49/49：真 service 直连 + 真 relay 中继，建会话、流式回复、权限弹窗、工具真实写文件、文件读取/编辑/保存、PTY 回显。
- 中继端到端加密 13/13：包括「篡改密文必须失败，不允许退回明文」。
- 中继 PTY 11 项检查：`pty.open/input/resize/close` 走同一条桥接 WS（契约 §18）。

还不够好的：

- CLI 与 TUI 没有独立 shell 面板；TUI 的 diff / 终端面板仍是 stub。
- Web 端读取超过 2 MiB 的文件不渲染，会提示改用 CLI。
- 手机端目前是 Expo 工程，还没有应用商店安装包。
- relay 默认是单进程内存态，多实例部署需要接 Redis（代码已支持，未做压测）。

### 怎么开始

前提：Python 3.12（用 uv 管理）、Node 24+、pnpm 10。

```bash
git clone https://github.com/xusai2014/Nini.git && cd nini
uv sync && pnpm install

uv run nini serve --detach   # 起 service，默认只绑 127.0.0.1
uv run nini status           # 看健康、协议版本、token 位置
uv run nini run "读一下 README，告诉我这个项目是做什么的"
```

Web 控制台：

```bash
make dev                     # service :4096 + web :5173
open http://localhost:5173/
cat ~/.nini/token            # 连接页要填的 token
```

想验证 NAT 链路，本机就能演：

```bash
uv run nini-relay --host 127.0.0.1 --port 4097 --text-logs
NINI_RELAY_URL=ws://127.0.0.1:4097 uv run nini serve --detach
uv run nini pair             # 得到一个 5 分钟内有效的配对码
```

### 最后

Nini 不试图替你做决定，也不把你锁进某个云端工作区。它只做一件事：让你的 agent 继续待在那台最适合跑它的机器上，而你可以在任何地方看到它、批准它、打断它、接着跟它说话。

如果你也有一台常开的机器，和一个总在等你按 `y` 的 agent，欢迎试试。

---

## 二、Product Hunt / Show HN 英文稿

### 标题 3 选 1

1. **Nini – Control your coding agent from your phone, not a remote desktop**
2. **Show HN: Nini – a daemon that lets any client drive your coding agent**
3. **Nini: keep the agent on your machine, approve its tools from anywhere**

推荐：Product Hunt 用 1（利益点最直白）；Show HN 用 2（符合 HN 的「我做了什么」语气）。

### 正文（PH / HN 通用，约 220 words）

Hi all,

I run coding agents on a Mac mini that stays on at home. The annoying part was never the agent — it was getting to it. SSH from a phone, tmux, a remote desktop session, or a tunnel I had to keep alive. Every option either dumped me into a desktop UI on a 6-inch screen or gave up when the network changed.

Nini is my attempt at a cleaner split: one daemon (`nini-service`) owns all state — sessions, events, tool calls, permissions, files, PTY — and everything else is a thin client speaking the same protocol. There are clients for CLI, web, iOS/Android (Expo), and a macOS shell.

Three things that mattered to me:

- **Reconnect, don't restart.** Every event has a monotonic `seq`; clients reconnect with `since=seq` and replay the gap. Our three-client E2E asserts zero missing and zero duplicate frames after a reconnect.
- **Approve from anywhere.** `read`/`grep`/`glob` auto-run; `write`/`edit`/`bash` ask. The request fans out to every connected client, and the resolution event records who approved it.
- **NAT without exposing a port.** The service dials out to a relay; clients join with a 10-char pairing code (5 min; one code can attach several clients). The channel does X25519 + HKDF + AES-256-GCM per frame, so the relay only sees ciphertext. A verification script records every relay-side payload and asserts none contains the prompt.

Status: early. 1115 Python tests, 8/8 three-client E2E steps, 49/49 web real-chain checks, 13/13 relay-crypto checks, 11 PTY-over-relay checks. Known gaps: no app-store build or push for mobile yet, relay needs Redis for multi-instance, Windows is unsupported.

Repo: https://github.com/xusai2014/Nini. I'd love feedback on the protocol design and on what would make this usable for your setup.

---

## 三、X / Twitter 线程（8 条）

1/ I run coding agents on a machine at home. Controlling them from my phone still meant SSH, tmux, or a remote desktop on a 6-inch screen. So I built Nini: the agent stays put, the clients are thin.

2/ Architecture: one daemon owns everything — sessions, events, tool calls, permissions, files, PTY. CLI, web, iOS/Android, macOS are clients on the same protocol. No second source of truth.

3/ The detail I care most about: every event has a monotonic `seq`. Reconnect with `since=seq` and the server replays the gap. Our 3-client E2E asserts 0 missing / 0 duplicate frames after a reconnect.

4/ Permissions fan out. read/grep/glob auto-run; write/edit/bash ask. Any GUI client (web, mobile, desktop) can approve, and the resolution event records `by`. Approve from your phone, watch the terminal event stream update.

5/ NAT: the service dials out to a relay, so no inbound port. Clients join with a 10-char code (5 min; it can attach several clients at once). X25519 + HKDF + AES-256-GCM per frame — the relay routes on a code hash and sees ciphertext only.

6/ We verified that claim instead of asserting it: a proxy sits where the relay sits and records every payload. 22 payloads, 0 containing the prompt, event names, or the code. Tampered ciphertext fails closed.

7/ Current state: 1115 Python tests, 8/8 three-client E2E, 49/49 web real-chain, 13/13 crypto checks, 11 PTY-over-relay checks. Five client shapes. Early, and honest about gaps: no mobile store build or push, relay needs Redis to scale out, Windows is unsupported.

8/ If you have an always-on workstation and an agent that keeps waiting for a `y`, I'd love for you to try it and tell me where the protocol breaks. Repo + docs: https://github.com/xusai2014/Nini

---

## 四、国内平台版本

### 即刻（短，带一点个人语气）

把 coding agent 放在家里那台常开的 Mac mini 上，然后用手机接管它——这件事我做了两个月。

不是远程桌面，也不是云端 IDE。跑在你机器上的 service 是唯一状态源，CLI / 网页 / 手机 / macOS 都是瘦客户端。断线带 `seq` 重连，0 缺帧；工具要写文件时，手机点允许，终端里同时生效；没有公网 IP 就主动连 relay，配对码 5 分钟有效，通道端到端加密，relay 只看得到密文。

现在的状态很早期但很实：1115 项 Python 测试、三端互通 E2E 8/8、Web 真链路 49/49、中继加密 13/13、中继 PTY 11 项检查。

适合谁：有一台常开开发机的人；共用 dev box 的小团队；机器不能出网、但需要审批留痕的环境。

缺点也写在海报上：手机还没有商店包与推送，桌面端未签名，Windows 未支持。欢迎来挑毛病。

### 掘金（技术向，标题 + 正文摘要）

**标题：把编码 agent 留在本机，用 5 个瘦客户端接管：Nini 的协议设计**

正文：

做远程控制 agent 的工具不少，难的是「状态放哪」。我们的选择是：只在 `nini-service` 里存状态，其余全是客户端。

三个设计点值得展开：

1. **事件即状态。** 每个事件带单调 `seq` 并落 sqlite，客户端用 `since=seq` 重放，冷启动先 `snapshot` 再订阅。这样「断线」只是「少订阅了一段」，不需要补一套业务层的对账逻辑。
2. **权限是广播，不是回调。** `permission.requested` 发给所有在线端，Web / 手机 / 桌面任一端 `allow`/`deny`（CLI 可继续对话），结果事件带 `by`。多端并发审批时，先到先得，其余端收到 `permission.resolved` 自动收起弹窗。
3. **relay 只做路由，不做内容。** service 主动外联，客户端用 10 位 Crockford 码接入；X25519 握手 + HKDF + AES-256-GCM 逐帧加密，relay 只保存路由所需的状态（`code_hash`、机器标识）。我们用一个检查代理验证：22 个 relay 侧 payload，0 个包含明文标记。

踩过的坑：PTY 原先只有直连的独立 WebSocket，后来用 `pty.open/input/resize/close` 控制帧复用了同一条桥接 WS（契约 §18）；Web 读大文件会卡，超过 2 MiB 直接提示用 CLI；relay 单进程内存态，扩多实例要接 Redis。

仓库里能跑的验证：`pytest` 1115 项、`make e2e` 8/8、`make e2e-web` 49/49、`scripts/e2e_e2e_crypto.py` 13/13、`scripts/e2e_pty_relay.py` 11 项。欢迎从协议层拍砖。

### 少数派（体验向，标题 + 正文）

**标题：让 agent 留在 Mac mini 上，把「批准」放到手机上**

正文：

我理想的编码 agent 使用方式是这样的：重活在那台一直开着的机器上跑，我不需要带着它；我只需要在任何一个屏幕上看到它在做什么，并且在它要写文件时点一下「允许」。

Nini 基本做到了。macOS 桌面端是个原生壳，托盘能看到服务在不在跑，权限请求会弹系统通知；手机上用 Expo 版，连的是同一场会话；网页端能做文件 diff 和 PTY。三端看到的是同一条事件流，不是三份各自滚动的日志。

有几个体验细节是我特意保留的：默认只绑回环地址，要远程就连 relay；配对码 5 分钟过期，一个码可以同时接多个端；写入用 `expected_hash` 做乐观锁，文件在别处被改过会返回 409 而不是静默覆盖。

不完美的地方也说清楚：手机端还没有商店包与推送，需要自己用 Expo 跑；桌面端未签名；relay 的多实例要 Redis。它现在适合愿意折腾的早期用户，不适合「装完就不管」的场景。

如果你也有一台常开的机器，这套东西值得试一个晚上。

---

## 五、5 条 FAQ

### 1. 和 opencode 有什么区别？

opencode 是一个跑在终端里的编码 agent，也自带 web 控制台；Nini 不以 agent 能力为卖点，而是「控制 agent 的那一层」。你可以继续用 opencode 写代码，把它跑在 Nini 的 PTY 里，然后用 Nini 的手机端/桌面端看输出、批权限。差异在于 Nini 把「跨网络连接、多端同一状态、跨端审批、断线重放」做成了协议能力，而不是某个客户端的附加功能。

### 2. 安全吗？relay 能看到我的代码吗？

默认配置下看不到。service 和客户端先做 X25519 握手，HKDF 派生密钥，之后每个业务帧用 AES-256-GCM 加密；relay 只拿到路由所需的状态（配对码哈希、机器标识），不解析 payload、不持久化内容。仓库里有验证脚本（`scripts/e2e_e2e_crypto.py`）：检查代理记录 relay 侧全部 22 个 payload，0 个包含 prompt、事件名或配对码；篡改密文会直接断链，没有明文回退。

另外几条边界：service 默认只绑 `127.0.0.1`；token 文件权限 600；文件 API 和工具路径都被限制在工作区内，越界返回 403；写入用 `expected_hash` 防覆盖。要更强的隔离，就自建 relay，或只用直连/VPN。

### 3. 要不要公网 IP？要不要做端口转发？

不需要。service 主动外联 relay（出站连接），客户端用配对码接入，所以家里/公司内网的机器也能连。只有一种情况需要自己处理网络：你想完全自建 relay，那就把它部署到一台有公网入口的机器上，前面用 Caddy/nginx 终止 TLS（`deploy/` 里有示例）。

### 4. 网络断了，消息会丢吗？

不会丢状态，但可能延迟。每个事件带单调 `seq` 并落 sqlite；客户端重连时带 `since=seq`，服务端重放缺口；冷启动先取 `snapshot` 再订阅。三端 E2E 里有一项专门断言：断线重连后 0 缺帧、0 重复。中继模式也支持 PTY（契约 §18），终端不必退回直连。

### 5. 支持哪些模型？

任何 OpenAI 兼容接口都可以：设置 `NINI_BASE_URL`、`NINI_API_KEY`、`NINI_MODEL` 即可；不配置时用内置的 echo provider（只回显，用于测试）。每个会话在创建时确定模型，`nini new --model` 可以指定；Web / 移动端切换默认模型对**新会话**生效。Nini 不代理模型调用，请求从你的机器直接发往你配置的端点。

---

## 六、口径

| 数字 | 来源 |
| --- | --- |
| 1115 项 Python 测试 | `uv run pytest -q`（2026-12-03 实测，97.19s） |
| 8/8 步、75 项检查 | `uv run python scripts/e2e_three_ends.py` |
| 49/49 | `E2E_SKIP_BUILD=1 node apps/web/scripts/e2e-real-service.mjs` |
| 13/13、22 个 payload | `uv run python scripts/e2e_e2e_crypto.py` |
| 5 个平台（4 个代码目录） | `apps/nini-cli`、`apps/web`、`apps/mobile`（iOS + Android）、`apps/desktop` |

未写进文案的内容：价格数字、SLA、合规认证、团队协作功能、应用商店可下载状态。许可证为 MIT，已写进 README 与仓库 `LICENSE`。
