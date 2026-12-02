# Nini 官网单页文案（v2）

> 摘要：从 hero 到 CTA 的逐段成品文案，可直接交给前端排版，无占位符。
>
> 口径真源：[`docs/brand/POSITIONING-v2.md`](../brand/POSITIONING-v2.md)。页面里的数字与边界
> 必须与该文件 §6 台账一致。

页面结构：Hero → 为什么不是又一个 agent → 三个能力 → 五端矩阵 → 安全 → 与 opencode 的关系 →
状态与许可 → 底部 CTA。括号内是排版说明，不进入页面。

---

## 1. Hero（首屏）

（左侧文案，右侧产品截图：手机审批弹窗 + 桌面端同一会话，底部标同一 session id）

**H1**

Agent 留在你的机器上，会话跟着你走。

**副标题**

Nini 是你已经在跑的那个 coding agent 的远程控制面。一个本地 daemon 独占会话、事件、工具
调用、审批、文件与 PTY；CLI、网页、手机、macOS 都只是客户端。断线按 `seq` 续传，审批可按
一次、一轮或整个会话授权，NAT 后经只看得到密文的中继接入。

**主按钮**

一条命令安装

**次按钮**

看五端矩阵

**按钮下方小字**

MIT 许可 · 默认只绑 127.0.0.1 · 中继端到端加密 · 模型 key 自带

**首屏代码块**

```bash
curl -fsSL https://raw.githubusercontent.com/xusai2014/Nini/main/scripts/install-cli.sh | bash -s -- --from-git
nini serve --detach --workspace ~/code/your-project
nini status
```

（右侧截图标注：左「macOS 桌面端」右「iPhone 审批弹窗」，同一 session id；截图里的空状态用
真实文案，不用 lorem ipsum。）

---

## 2. 为什么不是又一个 agent

**H2**

它不替你决定，也不要求你搬家

**三栏**

**栏一：它不占有你的工作**
Nini 不要求你换 agent。它自带一个最小 runtime（agent 循环、工具、权限），让整套栈可以独立
跑；但产品是控制面：它把你已有的会话暴露出来，一个 daemon 持有状态，所有客户端读同一条事件
流。agent 可以是 opencode、你自己的脚本，或内置 runtime。

**栏二：它不要求每一步都确认**
工具审批不是「全部允许 / 全部拒绝」的二选一。一次授权可以只覆盖当前调用、当前回合，或整个
会话；服务端按作用域自动放行，并记为 `by=policy`，不再重复打扰你。

**栏三：它不要求你搬家**
文件、shell、模型 key 和历史都留在原处。`nini import opencode` 把已有会话与配置搬过来，
重复导入不会产生重复数据；provider 可以从 opencode 或 cc-switch 导入。

**收束句**

它不是云端 IDE，不是专家市场，也不是模型网关。它是你已有 agent 的控制面。

---

## 3. 三个能力

### 能力一：状态归属

**H3**

会话、事件、文件、PTY 都在你的 daemon 里

**正文**

`nini-service` 是唯一状态源：会话、消息、part、事件、工具调用、权限决议、文件树 / 内容 /
diff、PTY、provider 与 MCP 进程都在这里，落本地 sqlite。客户端冷启动先取一次快照，再用
`?since=<last_seq>` 接 WS；消息先取尾部，再往上翻页。杀掉任何客户端再重启，业务状态都不会
丢，因为客户端本来就不持有它。

**证据行**

三端 E2E 第 8 步：断线重连后 0 缺帧、0 重复（2026-12-03，8/8 步、75 项检查）。

**配图说明**

（时间轴：三个客户端在断点后收到同一段事件，序号连续；右侧标注 `seq 1..N`）

### 能力二：审批可授权

**H3**

批一次、批一轮，或批整个会话

**正文**

`read` / `grep` / `glob` 不问；`write` / `edit` / `bash` 要审批。请求广播到所有在线端，答案带
作用域：`once` 只批当前调用，`turn` 本回合内同一工具自动放行，`session` 本会话内同一工具自动
放行；另有「本轮全部允许」覆盖本回合所有工具。命中作用域时 daemon 直接放行并发出
`permission.resolved{by:"policy"}`；超时拒绝是 `by:"system", reason:"timeout"`，不会伪装成
人类批准。

**证据行**

重复审批 4 次 POST，只产生 1 个决议、1 次工具调用（2026-12-03，`e2e_dedupe` 第 4 步）。

**配图说明**

（手机底部弹窗：允许 / 本轮都允许 / 更多授权；背景是同一个会话的消息流）

### 能力三：连接可证明

**H3**

没有公网 IP，也能连；relay 只看得到密文

**正文**

service 主动外联 relay，不需要入站端口。客户端用 10 位 Crockford 配对码接入（默认 300s，
可同时接多个客户端），或用 7 天 `client_token` 重连。通道先做 X25519 握手，HKDF-SHA256 派生
密钥，之后每帧用 AES-256-GCM 封装。relay 只按 `base64url(sha256(code))` 路由，不解析
payload、不持久化内容、不存 IP。PTY 也走同一条加密通道。

**证据行**

relay 侧 22 个 payload，0 个包含 prompt、事件名或配对码；篡改密文直接失败，没有明文回退
（2026-12-03，13/13 检查）。

**配图说明**

（链路图：手机 → relay（锁形图标，标注「只见密文」）→ 你的机器；旁边一行 `X25519 +
HKDF-SHA256 + AES-256-GCM`）

---

## 4. 五端矩阵

**H2**

一个 daemon，一份协议，五个端

**正文**

`nini-service` 是唯一状态源，默认只监听回环地址。五个用户可见端读同一条事件流；relay 不是
端，只是无状态转发器。

| 端 | 能做什么 | 传输 | 现状 |
| --- | --- | --- | --- |
| CLI / TUI | 会话、流式、审批、脚本化 `--json`；全屏 TUI 与 opencode 键位对齐 | 直连或中继 | 可用 |
| Web | 会话、流式、审批、文件 / diff、终端 | 直连或中继（REST 降级为 WS RPC） | 从源码可用 |
| iOS | 会话、流式、审批、文件只读 | 直连或中继 | 开发构建；无商店包 |
| Android | 同一份 Expo 代码 | 直连或中继 | 开发构建；无商店包 |
| macOS | 内嵌 Web 控制台；托盘、通知、快捷键、深链 | 复用 Web | 调试构建；未签名 |

**图注（给设计）**

从左到右：五个端 → 直连 / 中继两条路径 → `nini-service` 方块（标注「唯一状态源：会话 / 事件 /
工具 / 审批 / 文件 / PTY / sqlite」）→ 模型端点（OpenAI 兼容）。

---

## 5. 安全

**H2**

默认关得比较紧，边界写在明面上

**四条能力**

**只绑回环**
`nini serve` 默认 `127.0.0.1`。要远程就连 relay，不需要把端口暴露到公网。绑 `0.0.0.0` 时
启动会打印警告和带 token 的访问地址。

**工作区边界**
文件 API 与工具路径会 `resolve()` 后限制在工作区内，越界 403；写入带 `expected_hash` 乐观锁，
文件在别处被改过返回 409，不静默覆盖。注意：这不是 OS 沙箱，`bash` 以你的用户权限运行。

**中继只见密文**
X25519 + HKDF-SHA256 + AES-256-GCM 逐帧加密；relay 只保存路由所需的 `code_hash` 与机器标识，
不解析、不持久化内容、不存 IP。配对码默认 300s 有效，可同时接入多个客户端。

**本地可审计**
事件、消息、权限决定都落本地 sqlite；审批事件带 `by` 与时间戳，可从客户端事件流回看，也可
直接查 sqlite。

**边界（同样重要）**

- 持有配对码或 `client_token` 的人就是合法客户端，能接入并解密；把配对码当密码。
- 连接内没有 PFS 轮换；密码层没有帧计数器 / 重放拒绝；relay 可以丢帧、延迟、断连。
- E2E 不防端点失陷（恶意进程、被攻陷的手机、被篡改的构建）。
- Web 端读取超过 2 MiB 的文件不渲染，会提示改用 CLI 或桌面端。
- V1 没有团队账号、角色或按用户隔离；拿到同一 token / 配对码的人权限相同。

**小字**

安全是取舍，不是口号。完整威胁模型见仓库 `docs/adr/0002-relay-security.md`。

---

## 6. 与 opencode 的关系

**H2**

不换工具，只加一层控制面

**正文**

Nini 不是 opencode 的 fork，也不内嵌 opencode。它可以把 opencode 的会话、消息与本地 MCP
配置导入进来；provider 可以从 opencode 或 cc-switch 导入；密钥默认不落盘。TUI 的 action ID
与默认键位对齐 opencode 的 keymap（MIT），实现独立。如果你想用 opencode 的终端界面，可以在
Nini 的 PTY 里运行它，同时由 Nini 持有会话状态与审批。

Nini 不复制 opencode 的托管免费模型，也不声称自己是更好的 agent。如果你只在一个终端前工作、
从不离开，opencode 本身就够用。Nini 面向的是「agent 要继续跑，而人已经在别处」的场景。

**一行对比**

| | opencode | Nini |
| --- | --- | --- |
| 中心 | agent 本身 | 你已有 agent 与会话的控制面 |
| 状态叙事 | 未把状态归属作为一级叙事 | daemon 独占状态，五端瘦客户端 |
| 审批 | permissions 是能力点之一 | once / turn / session 三档 + `by=policy` |
| 迁移 | 自有生态 | 导入 opencode 会话与配置，幂等 |

---

## 7. 状态与许可

**H2**

早期版本，数字和边界都写在明面上

**正文**

版本 `0.1.0`。2026-12-03 实测：Python 测试 1115 passed（97.19s）；三端中继 E2E 8/8 步、75 项
检查（4.8s）；中继加密 13/13、22 个 payload 0 泄露；中继 PTY 11 项检查；opencode 导入
685 会话 / 108,994 消息（映射 100,797 条）14.9s。Web 真链路 49/49 记录于 2026-12-02。

已知限制：Windows 未支持；移动端只有 Expo 工程、无商店包、无推送；macOS 应用未签名、未公证；
没有团队账号与云同步；relay 无 PFS 轮换与帧内重放保护；TUI 的 diff / 终端面板是 stub。

**许可**

MIT。全部客户端与 relay 可自建；托管 relay 尚未开放，不写价格、免费额度或 SLA。

**小字**

没有用户量、增长率、市场规模数字；没有可披露数据就不写。

---

## 8. 底部 CTA

**H2**

今晚就能试，不用先迁移

**正文**

装好 uv，跑一条安装命令，起一个 daemon，用现有仓库开一场会话。想验证中继，就在本机起一个
relay，拿配对码从手机连回来；想保留 opencode 历史，就先跑一次 `nini import opencode --dry-run`。

**代码块**

```bash
curl -fsSL https://raw.githubusercontent.com/xusai2014/Nini/main/scripts/install-cli.sh | bash -s -- --from-git
nini serve --detach --workspace ~/code/your-project
nini run "读一下 README，告诉我这个项目是做什么的"
nini pair
```

**主按钮**

开始使用

**次按钮**

阅读协议文档

**页脚小字**

Nini 是早期项目：1115 项 Python 测试、三端 E2E 8/8、中继加密 13/13。已知限制写在文档里，
不藏在 FAQ 末尾。

---

## 9. 页面文案自查

- 八个段落全部给了成品句子，没有占位内容。
- 没写价格数字、SLA、合规认证、团队协作功能、应用商店可下载状态、免费模型。
- 「五端」与 `docs/brand/POSITIONING-v2.md` 的客户端清单一致；测试数、E2E 步数、payload 数、
  导入规模与 `docs/product/FEATURES.md` §15 一致。
- 三个能力分别对应三个价值支柱，顺序一致；安全段同时写了能力与边界。
- 首屏在 10 秒内能读到：它解决什么（控制面）、怎么装（一条命令）、和 opencode 差在哪
  （不换工具，只加控制面）。
