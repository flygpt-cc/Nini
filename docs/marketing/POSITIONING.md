# Nini 市场定位（对外版）

> 摘要：Nini 是你已经在跑的那个 coding agent 的远程控制面。状态留在你的机器，会话跟着你走；
> 审批可按一次 / 一轮 / 整个会话授权；NAT 后经只看得到密文的中继接入。
>
> 口径真源：[`docs/brand/POSITIONING-v2.md`](../brand/POSITIONING-v2.md)。本文是市场版摘要，
> 冲突时以 v2 为准。功能细节见 [`docs/product/FEATURES.md`](../product/FEATURES.md)。

## 1. 一句话

**中文**：Agent 留在你的机器上，会话跟着你走。

**English**：Your agent stays on your machine. The session goes with you.

拆解：

- **留在你的机器上**：会话、事件、工具调用、权限、文件、PTY 都在本地 daemon 与 sqlite；
  代码与模型 key 不经过 Nini 的托管环境。
- **会话跟着你走**：CLI / Web / iOS / Android / macOS 是同一份协议上的瘦客户端；断线按
  `seq` 续传，不是另开一场。
- **不承诺的部分**：不做模型网关、不做云托管执行、不做团队账号、不做云同步、不承诺免费模型。

## 2. 三个价值主张

每条都按「痛 → 做法 → 可查证据」写。证据命令与日期见 §6。

### 主张一：状态归属 —— 人走开，会话不断

- **痛**：agent 跑在终端里。合盖、切网、SSH 超时，输出断在半路；回来只看到最后一屏。
  远程桌面能救急，但手机上的桌面不是为手机设计的。
- **做法**：`nini-service` 独占会话、消息、事件、工具、权限、文件与 PTY；事件带全局单调
  `seq` 并落 sqlite；客户端冷启动先取 `snapshot`，再用 `?since=<last_seq>` 接 WS；消息先取
  尾部（`limit`），再往上翻页（`before`）。
- **证据**：三端 E2E 第 8 步断线重连 0 缺帧、0 重复；`e2e_dedupe` 20 次重连、231 帧、
  `seq` 连续 1..231（2026-12-03）。

### 主张二：审批可授权 —— 不是每一步都问

- **痛**：每写一个文件、跑一条命令都要确认；人不在电脑前，任务就卡住。全部放行又等于把风险
  开关焊死。
- **做法**：审批分 `once` / `turn` / `session` 三档，另有 `turn + tool="*"` 表示本轮所有工具；
  命中作用域时服务端直接放行并补发 `permission.resolved{by:"policy"}`；超时拒绝记为
  `by:"system", reason:"timeout"`；工具轮次默认 32。
- **证据**：契约 §21 / §23 / §24；Web 与移动端同一套三档；`e2e_dedupe` 第 4 步重复审批 4 次
  只生效 1 次（2026-12-03）。

### 主张三：连接可证明 —— NAT 后也能连，relay 只见密文

- **痛**：工作站没有公网 IP；端口转发、动态 DNS、自签证书暴露面大；第三方隧道端点能看到
  prompt、文件内容和 token。
- **做法**：service 主动外联 relay，不需要入站端口；10 位 Crockford 配对码（默认 300s，可
  多端复用）；X25519 + HKDF-SHA256 + AES-256-GCM 逐帧加密；relay 只按 `code_hash` 路由，
  不解析 payload、不落库、不存 IP；PTY 也走同一条加密通道。
- **证据**：`e2e_e2e_crypto` 13/13、relay 侧 22 个 payload 0 泄露、握手 7.2ms、单帧 seal
  0.002ms / open 0.001ms；`e2e_pty_relay` 11 项检查（2026-12-03）。

### 入场条件：不换工具

- **痛**：换 agent 意味着重配 provider、重接 MCP、丢掉历史会话。
- **做法**：`nini import opencode` 导入会话 / 消息 / 本地 MCP / 默认模型建议，幂等；provider
  可从 opencode 或 cc-switch 导入；密钥默认不落盘，模型 key 自带。
- **证据**：本地 685 会话 / 108,994 消息（映射 100,797 条）导入 14.9s，重跑 0 新增
  （2026-12-03，`e2e_import_opencode`）。

## 3. 目标人群

### 人群 A：有常开工作站的个人开发者

- 画像：独立开发者 / 远程办公工程师，家里或工位有一台常开的 Mac mini、工作站或家用服务器；
  白天在编辑器里，晚上在手机上。
- 现在的替代：SSH + tmux；VS Code Remote-SSH；opencode 自带 web 再配隧道。
- 真实场景：通勤路上看 agent 跑到哪；在咖啡馆批一个写文件请求；睡前用手机补一句「把测试也
  跑了」。
- 他真正要的：手机能看能批、断线不丢、不把 4096 端口开到公网。

### 人群 B：3–10 人小团队的 tech lead

- 画像：团队共用一台开发机或几台 dev box，agent 用来改代码、跑测试、查日志；lead 需要知道
  「谁让 agent 干了什么」。
- 现在的替代：共享 dev box + tmux；云 IDE 的多人协作；各自本地跑 agent，靠群里同步。
- 真实场景：同事让 agent 批量改文件，lead 想在 Web 上直接看 diff 并决定批不批；出问题时要
  回放事件，而不是问「你当时跑了什么」。
- 他真正要的：同一会话多端可见、审批留痕（`by`）、事件可回放、relay 放在自己可控的机器上。
  注意：V1 没有账号 / 角色 / 按用户隔离；拿到同一 token / 配对码的人权限相同。

### 人群 C：需要审批与审计的受控环境

- 画像：内网 / 金融 / 外包交付场景，机器不能随意出网，agent 具备写文件和执行命令的能力，
  默认放行不可接受。
- 现在的替代：跳板机 + 终端录屏 + 自建 CI；禁止在开发机跑 agent；或只用只读工具。
- 真实场景：外包同学让 agent 改一个文件，必须有人批；事后要能说清「谁批的、批了什么、什么
  时候」。
- 他真正要的：默认绑回环、工作区边界、逐次 / 分作用域审批、事件日志落本地 sqlite、relay
  可自建且看不到明文。注意：工作区边界不是 OS 沙箱，`bash` 以用户权限运行。

## 4. 竞品对比（只写事实）

竞品列只取公开官网事实；Nini 列取本仓库代码与文档。未实测的单元格写「未实测」。

| 维度 | Nini | opencode | pi | WorkBuddy |
| --- | --- | --- | --- | --- |
| 一句话 | Your agent stays on your machine. The session goes with you. | The open source coding agent | There are many agent harnesses but this one is yours | 一人指挥，全行业专家执行 |
| 中心对象 | 你已有的 agent 与会话的控制面 | agent 本身 | 属于你的 harness | 专家团 + 云端 / 本机双模式 |
| 客户端 | CLI / Web / iOS / Android / macOS | Desktop / Terminal / Mobile / SDK | interactive / print / JSON / RPC / SDK | 云端 + 本机 |
| 断线恢复 | `seq` + `snapshot` + `since`；E2E 实测 0 缺帧 0 重复 | 有 Mobile 端，恢复机制按其文档，未实测 | 未以断线续传为叙事 | 恢复机制按官方文档，未实测 |
| 审批 | once / turn / session + `tool="*"`；`by=policy` | permissions 是能力点之一 | 诚实说明不 sandbox 工具调用 | 权限两档（默认 / 完全访问） |
| 跨 NAT | service 主动外联 relay，无需公网 IP | 官网未把跨 NAT 中继作为一级能力 | 官网未把跨 NAT 中继作为一级能力 | 云端天然可达 |
| 中继可见性 | relay 只见密文与 `code_hash` | 取决于部署与隧道，未实测 | 取决于部署与隧道，未实测 | 官方称数据不出域、沙箱、审计 |
| 模型 | 自带 key，OpenAI 兼容；可导入 provider | any model；含托管免费模型入口 | 按其 harness 配置 | 专家团内置，具体按其文档 |
| 许可 | MIT | MIT | MIT | 闭源商业产品 |
| 明确不做 | 模型网关、云托管执行、团队账号、云同步 | 不做控制面叙事 | 不做离机场景叙事 | 不做「接管已有 agent」 |

补充说明：

- opencode 的免费模型是它自己的托管网关配额，Nini 不能复制，也不承诺免费模型。
- pi 的「不 sandbox 工具调用」是诚实声明；Nini 同样不把 `bash` 说成沙箱。
- WorkBuddy 的云端可达是形态优势；Nini 的差异是执行与状态留在你的机器。
- 三家都能做的读代码 / 改文件 / 跑命令，Nini 不重复宣称；Nini 只讲「怎么接管」。

## 5. 口径与证据（2026-12-03）

| 指标 | 数值 | 证据 |
| --- | --- | --- |
| Python 测试 | 1115 passed，97.19s | `uv run pytest -q` |
| 三端互通 | 8/8 步、75 项检查、4.8s | `uv run python scripts/e2e_three_ends.py` |
| 中继加密 | 13/13；22 个 payload 0 泄露；握手 7.2ms | `uv run python scripts/e2e_e2e_crypto.py` |
| 中继 PTY | 11 项检查 | `uv run python scripts/e2e_pty_relay.py` |
| 幂等 / 重连 | 20 次重连、231 帧、1..231 | `uv run python scripts/e2e_dedupe.py` |
| opencode 导入 | 685 会话 / 108,994 消息 / 100,797 映射 / 14.9s | `uv run python scripts/e2e_import_opencode.py` |
| Web 真链路 | 49/49（2026-12-02 记录） | `node apps/web/scripts/e2e-real-service.mjs` |

## 6. 不写进对外文案的内容

- 托管 relay 尚未开放，不写价格、免费额度、SLA。
- 移动端没有商店包、没有推送；桌面端未签名、未公证。
- Windows 未支持。
- 没有团队账号、角色、云同步；没有按用户隔离。
- 不写用户量、增长率、市场规模；没有可披露数据。
- 不写「零信任」「绝对安全」；安全边界按 `docs/adr/0002-relay-security.md` 写。
