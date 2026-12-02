# Nini 定位 v2

> 状态：现行（2026-12-03）。本文是 Nini 对外叙事与文案的**唯一口径**；`docs/marketing/POSITIONING.md`
> 是市场版摘要，冲突时以本文为准。
>
> 一句话（EN）：**Your agent stays on your machine. The session goes with you.**
> 一句话（中文）：**Agent 留在你的机器上，会话跟着你走。**

---

## 0. 先划清边界

Nini 不以 agent 能力为卖点，也不是专家市场。它自带一个最小 runtime（agent 循环 + 工具 +
权限，`packages/nini-core/nini_core/agent.py`），但定位是**你已经在跑的那个 agent 的远程
控制面**；runtime 只是让整套栈可以独立跑。

- 它不提供模型，不承诺免费模型；模型 key 由你自带，走 OpenAI 兼容接口。
- 它不托管执行，不把代码搬到云上；`nini-service` 跑在你自己的机器。
- 它不做团队账号、角色与云同步；拿到同一个 token / 配对码的人权限相同。
- 它不替代 opencode；它可以导入 opencode 的会话与配置，也可以在你的 PTY 里运行 opencode。

这四条同时是产品边界和文案边界。任何一条被写成相反的意思，都属于口径错误。

---

## 1. 三家拆解：借什么、不借什么、为什么

只基于三家的公开官网与文档事实，不评价产品好坏。

### 1.1 opencode（anomalyco/opencode，MIT）

公开事实：一句话「The open source coding agent」；结构是一句话 → 数据背书 → 产品矩阵
（Desktop / Terminal / Mobile / SDK）→ 9 个能力点（any model / any device / multi-session /
plugins / MCP / custom agents / skills / commands / permissions）→ Get started（免费模型、
自带订阅）→ 开源数据。强项是主张极简、矩阵清晰、能力点一条一动词、安装命令并列；弱点是中心是
「agent 本身」，没有解释状态与会话归属。

| 借 | 具体借什么 | 为什么 |
| --- | --- | --- |
| ✅ 一句话主张 | 首屏只留一句，不堆形容词 | 读者在 10 秒内要能判断「这是什么」 |
| ✅ 产品矩阵 | 用一张表说清有几个端、各自是什么 | 五端是 Nini 的形态事实，必须一眼看到 |
| ✅ 一动词一条能力 | 每条能力用动词开头，后面只跟一句解释 | 避免「功能罗列 + 形容词」的空话 |
| ✅ 安装命令并列 | 安装、启动、验证三条命令放一起 | 降低从「看懂」到「跑起来」的摩擦 |
| ❌ 以 agent 为中心 | 不把「模型多强 / 工具有多少」当主线 | Nini 的差异在控制面，不在 agent 能力 |
| ❌ 平铺能力清单 | 不把已实现、部分实现、规划中混在一张清单 | 读者会把「规划中」误读成「已交付」 |
| ❌ 免费模型入口 | 不承诺免费模型或免费额度 | Nini 没有自己的模型网关，不能照抄这个卖点 |

### 1.2 pi（earendil-works/pi，MIT）

公开事实：一句话「There are many agent harnesses but this one is yours」；强项是**所有权叙事**
（adapt the harness, not your workflow）、多种模式（interactive / print / JSON / RPC / SDK）、
自我修改（让 agent 改自己）、诚实安全说明（不 sandbox 工具调用）；弱点是偏极客，缺少
「人不在机器前」的场景。

| 借 | 具体借什么 | 为什么 |
| --- | --- | --- |
| ✅ 所有权叙事 | 「这是你的，不是租来的」 | Nini 的所有权更具体：状态、事件、审批权都在你的机器 |
| ✅ 分层接口 | 交互 / 脚本 / JSON / RPC / SDK 各有入口 | Nini 同样要服务人、脚本和其他客户端 |
| ✅ 自我修改 | 把「agent 能改自己」当能力点讲，而不是当魔法 | Nini 的对应物是「agent 能改你的工作区，但每次写操作可审批」 |
| ✅ 诚实安全声明 | 明说「不 sandbox 工具调用」 | 安全边界不写清楚，等于把风险藏起来 |
| ❌ 极客中心语气 | 不把「hack 自己的 harness」当默认读者 | Nini 的读者要的是「人走开，活不断」，不是改源码 |
| ❌ 缺少离机场景 | 不假设人永远坐在终端前 | Nini 的核心场景是通勤、会议、睡前 |
| ❌ 以改 harness 为中心 | Nini 不把「改 agent 本体」当产品，也不承诺改运行时 | 改的是会话控制面；runtime 是最小自带能力，不是卖点 |

### 1.3 WorkBuddy（腾讯）

公开事实：一句话「一人指挥，全行业专家执行」；强项是**场景叙事**（OPC 一人公司、调研、
数据洞察）、云端 / 本机双模式（「人走了电脑还能干活」）、权限两档（默认 / 完全访问）、
Plan / Ask / Agent 三模式、安全治理（数据不出域、沙箱、AgentID 审计）、100+ 专家 + 7 万
Skills；弱点是中心是「专家团」与云端，不是「你已有的 agent 与已有会话」。

| 借 | 具体借什么 | 为什么 |
| --- | --- | --- |
| ✅ 场景叙事 | 先说「晚上十点在地铁上」这种具体场景 | 场景比架构图更快建立共鸣 |
| ✅ 离机表达 | 「人走了，电脑还能干活」 | 这正是 Nini 的首要价值：状态留在机器上 |
| ✅ 权限分层 | 默认与完全访问要有清楚的区别 | Nini 对应的是 once / turn / session 三档 + 策略放行 |
| ✅ 安全治理语言 | 数据不出域、沙箱、审计 | Nini 用「本地状态 + 工作区边界 + 事件留痕」回应 |
| ❌ 专家市场 | 不写「100+ 专家」「全行业执行」 | Nini 不提供专家，只接管你已有的 agent |
| ❌ 云端为中心 | 不把「云端执行」当默认形态 | Nini 默认在本机执行，relay 只转发密文 |
| ❌ 两档权限 | 两档不够表达「本轮 / 本会话」 | 审批疲劳需要作用域，而不是只有开 / 关 |
| ❌ 夸张口号 | 不写「一人指挥全行业」这类无法验证的句子 | 每条主张都要能指到代码或文档 |

### 1.4 三家都缺的那一格

| 问题 | opencode | pi | WorkBuddy | Nini 的回答 |
| --- | --- | --- | --- | --- |
| 会话状态归谁 | 中心是 agent 本身，未把状态归属作为一级叙事 | 强调 harness 属于你，未以离机续传为场景 | 云端 / 本机双模式，中心是专家团 | 会话、事件、文件、PTY 都在你的 daemon；五端只是瘦客户端 |
| 人不在机器前怎么办 | 有 Mobile 端，但叙事仍围绕 agent | 偏终端与 SDK | 「人走了电脑还能干活」，但执行在云端或本机专家团 | 断线按 `seq` 续传；审批可跨端；NAT 后走 relay |
| 审批如何不打断 | permissions 是能力点之一 | 诚实说明不 sandbox | 权限两档 | once / turn / session 三档 + `by=policy` 留痕 |
| 已有会话怎么办 | 自有生态 | 自有 harness | 自有专家与工作流 | 导入 opencode 会话与配置，不要求迁移 |

---

## 2. 新定位

**品类**：coding agent 的远程控制面（remote control plane）。自带一个最小 runtime，但不以
agent 能力为卖点；不是云端 IDE，不是专家市场。

**定位句**：

> Your agent stays on your machine. The session goes with you.
> Agent 留在你的机器上，会话跟着你走。

**展开句（官网副标题）**：

> One local daemon owns the session — events, tool calls, approvals, files and PTYs. CLI,
> web, iOS/Android and a macOS shell are thin clients over the same protocol. Reconnect from
> the exact `seq`; delegate an approval for one call, one turn or one session; reach a NATed
> machine through a relay that only sees ciphertext.

**中文展开**：

> 一个本地 daemon 独占会话：事件、工具调用、审批、文件与 PTY 都在你自己的机器。CLI、网页、
> iOS / Android 与 macOS 桌面是同一份协议上的瘦客户端。断线按 `seq` 续传；审批可按一次、
> 一轮或整个会话授权；机器在 NAT 后面时，经只看得到密文的中继接入。

### 2.1 三个价值支柱

#### 支柱一：状态归属（State ownership）

- **痛**：agent 跑在终端里，合盖、切网、SSH 超时，输出断在半路；回来只看到最后一屏。
  远程桌面能救急，但手机上的桌面不是为手机设计的。
- **做法**：`nini-service` 是唯一状态源，会话 / 消息 / 事件 / 工具 / 权限 / 文件 / PTY 全部
  持久化在本地 sqlite；事件带全局单调 `seq`；客户端冷启动先取 `snapshot`，再用
  `?since=<last_seq>` 接 WS；消息按 `limit` 取尾部、按 `before` 往前翻页。
- **证据**：
  - `packages/nini-core/nini_core/bus.py`：`seq` 单锁分配、先落库再推送、重启续号；
  - `apps/nini-service/nini_service/ws.py`：`server.hello` → 重放 → live；
  - `apps/nini-service/nini_service/routes.py`：`/messages?limit=&before=` 的尾页与翻页；
  - `scripts/e2e_three_ends.py` 第 8 步：断线重连后 0 缺帧、0 重复（2026-12-03 实测 8/8 步、
    75 项检查、4.8s）；
  - `scripts/e2e_dedupe.py`：20 次重连、231 帧、`seq` 连续 1..231（2026-12-03 实测）。

#### 支柱二：审批可授权（Scoped approval）

- **痛**：agent 每写一个文件、跑一条命令都要问一次；人不在电脑前，任务就卡住。把所有工具
  一次性放行，又等于把风险开关焊死。
- **做法**：审批不是二选一，而是三档作用域：
  - `once`：只批这一次；
  - `turn`：本回合内同一工具自动放行，回合结束失效；
  - `session`：本会话内同一工具自动放行，服务重启或会话删除失效；
  - 另有 `turn + tool="*"`：本回合所有工具放行（UI 的「本轮全部允许」）。
  命中作用域时服务端直接放行并补发 `permission.resolved{by:"policy"}`，不再打扰人；超时拒绝
  记为 `by:"system", reason:"timeout"`。工具轮次上限默认 32（`NINI_MAX_ITERATIONS` 可覆盖）。
- **证据**：
  - `docs/protocol/contract-v1.md` §21 / §23 / §24；
  - `apps/web/src/lib/permissionScope.ts` + `apps/web/src/components/PermissionModal.tsx`；
  - `apps/mobile/src/components/PermissionBar.tsx`（同样的三档）；
  - `scripts/e2e_dedupe.py` 第 4 步：重复审批 4 次 POST，只产生 1 个 `permission.resolved`
    事件、1 次工具调用（2026-12-03 实测）。

#### 支柱三：连接可证明（Provable connection）

- **痛**：工作站没有公网 IP；端口转发 + 动态 DNS + 自签证书暴露面大；第三方隧道端点能看到
  prompt、文件内容和 token。
- **做法**：service 主动外联 relay，不需要入站端口；客户端用 10 位 Crockford 配对码接入
  （默认 300s，可多端同时使用）；通道先做 X25519，HKDF-SHA256 派生密钥，之后每帧
  `nonce(12) || AES-256-GCM`；relay 只拿 `code_hash` 路由，不解析 payload、不落库、不存 IP；
  首次路由签发 7 天 `client_token` 供重连。
- **证据**：
  - `docs/adr/0002-relay-security.md`；
  - `apps/nini-service/nini_service/e2e.py`、`apps/nini-relay/nini_relay/protocol.py`；
  - `scripts/e2e_e2e_crypto.py`：13/13 检查、relay 侧 22 个 payload 0 个包含 prompt / 事件名 /
    配对码、握手 7.2ms、单帧 seal 0.002ms / open 0.001ms（2026-12-03 实测）；
  - `scripts/e2e_pty_relay.py`：中继下 PTY 11 项检查（2026-12-03 实测）。

#### 入场条件：不换工具（Not a migration）

- **痛**：换一个 agent 意味着重配 provider、重接 MCP、丢掉历史会话。
- **做法**：`nini import opencode` 导入 opencode 会话与消息（幂等）、本地 MCP 连接器与默认模型
  建议；`nini provider import opencode|ccswitch` 导入 provider；密钥默认不落盘；模型 key 自带。
- **证据**：
  - `docs/IMPORT_OPENCODE.md`、`docs/PROVIDERS.md`；
  - `scripts/e2e_import_opencode.py`：本地 685 会话 / 108,994 消息（映射 100,797 条）导入 14.9s，
    重跑 0 新增（2026-12-03 实测；源库 997 MB）。

### 2.2 三个支柱的自洽检查

| 支柱 | 对应人群 | 对应竞品差异行 | 对应 README 能力 | 是否自洽 |
| --- | --- | --- | --- | --- |
| 状态归属 | 有常开工作站的个人开发者、受控环境 | 状态归谁 / 断线恢复 | Keep state in one daemon / Reconnect from the exact seq | 是：主张讲状态与续传，能力段同一件事 |
| 审批可授权 | 小团队 lead、受控环境 | 审批粒度 | Approve once / turn / session | 是：主张讲三档，UI 与契约都有落点 |
| 连接可证明 | 全部三类人 | 跨 NAT / 中继可见性 | Reach a NATed machine without a port | 是：主张讲密文，证据脚本可复跑 |

---

## 3. 正面对比表（只写事实）

> 竞品列只取公开官网事实（见 §1）；Nini 列取本仓库代码与文档。未实测的单元格写「未实测」，
> 不推测。

| 维度 | Nini | opencode | pi | WorkBuddy |
| --- | --- | --- | --- | --- |
| 一句话 | Your agent stays on your machine. The session goes with you. | The open source coding agent | There are many agent harnesses but this one is yours | 一人指挥，全行业专家执行 |
| 中心对象 | 你已有的 agent 与会话的控制面 | agent 本身 | 属于你的 harness | 专家团 + 云端 / 本机双模式 |
| 状态归属叙事 | 一级叙事：daemon 独占状态，五端瘦客户端 | 官网未把状态归属作为一级叙事 | 强调 harness 归你，未以离机续传为场景 | 以云端 / 本机模式与专家团为中心 |
| 客户端形态 | CLI / Web / iOS / Android / macOS | Desktop / Terminal / Mobile / SDK | interactive / print / JSON / RPC / SDK | 云端 + 本机，专家团 |
| 断线恢复 | `seq` + `snapshot` + `since` 重放；E2E 实测 0 缺帧 0 重复 | 有 Mobile 端；恢复机制按其文档，未实测 | 多种模式；未以断线续传为叙事 | 云端 / 本机模式；恢复机制按官方文档，未实测 |
| 审批粒度 | once / turn / session + `tool="*"`；`by=policy` 留痕 | permissions 是能力点之一 | 诚实说明不 sandbox 工具调用 | 权限两档（默认 / 完全访问） |
| 跨 NAT | service 主动外联 relay，配对码接入，无需公网 IP | 官网未把跨 NAT 中继作为一级能力 | 官网未把跨 NAT 中继作为一级能力 | 云端天然可达；本机模式按其文档 |
| 中继可见性 | relay 只见密文与 `code_hash`；不落库、不存 IP | 取决于部署与隧道，未实测 | 取决于部署与隧道，未实测 | 官方称数据不出域、沙箱、AgentID 审计 |
| 模型 | 自带 key，OpenAI 兼容；可导入 opencode / cc-switch provider | any model；含官方托管免费模型入口 | 按其 harness 配置 | 专家团内置能力，具体模型按其文档 |
| 迁移 | 导入 opencode 会话 / MCP / 默认模型，幂等；密钥不导入 | 自有生态 | 自有 harness | 自有专家与工作流 |
| 许可 | MIT | MIT | MIT | 闭源商业产品 |
| 明确不做 | 不做模型网关、云托管执行、团队账号、云同步 | 不做控制面叙事 | 不做离机场景叙事 | 不做「接管你已有的 agent」 |

补充说明（避免误读）：

- opencode 的免费模型是它自己的托管网关配额，不是 Nini 能复制的能力；Nini 只做「目录式选择 +
  自带 key」。
- pi 的「不 sandbox 工具调用」是诚实的安全声明，不是缺点；Nini 同样不把 `bash` 说成沙箱
  （见 §4 安全口径）。
- WorkBuddy 的云端可达是形态优势，不是缺点；Nini 的差异是执行与状态留在你的机器。
- 三家都能做的事（读代码、改文件、跑命令），Nini 不重复宣称；Nini 只讲「怎么接管」。

---

## 4. 语气规范

### 4.1 句式

- **一句一个主张**。主语明确：`Nini` / `you` / `the daemon`；不用无主语的形容词句。
- **先事实，后解释**。先写「是什么 / 怎么做」，再写「所以怎样」；不先下结论。
- **动词开头**（英文标题）：Keep / Reconnect / Approve / Reach / Review / Open / Bring /
  Import / Work / Let / Get。中文标题用「动词 + 对象」，不超过 14 字。
- **第二人称**：对读者用「你 / you」；产品用「Nini / it」，不用「我们」代替产品行为。
  「我们」只出现在证据与方法（「我们用一个代理记录 relay 帧」）。
- **允许的形容词只有可验证的**：`local` / `encrypted` / `idempotent` / `bounded`；
  不用无法验证的程度词。

### 4.2 禁词与禁用语气

不写以下三类词或句式。评审用 grep 做硬校验，本文不逐字重复这些词，避免自身命中：

1. **排名类**：对产品高低、名次的断言。要比较就写具体维度与事实，不写名次。
2. **革命类**：把工具说成时代转折的叙事。只写「它替你省掉哪一步」。
3. **能力夸大与行业黑话**：无法验证的程度词、把普通能力说成体系化能力的词。

英文对应：不写 `best` / `#1` / 排名语义的 `first` / `revolutionary` / `disrupt` /
`empower` / `seamless` / `game-changer` / `military-grade`。`first` 仅允许在
「首次配对 / first run」这类时间序语义中使用，不用于排名。

### 4.3 数字用法

- **只写有出处的数字**，并在同一段或表格里给来源与日期。示例：
  - `1115 passed`（2026-12-03，`uv run pytest -q`，97.19s）；
  - 三端 E2E `8/8` 步、`75` 项检查、`4.8s`（2026-12-03，`scripts/e2e_three_ends.py`）；
  - 中继加密 `13/13`、`22` 个 payload、0 泄露（2026-12-03，`scripts/e2e_e2e_crypto.py`）；
  - opencode 导入 `685` 会话 / `108,994` 消息 / 映射 `100,797` 条 / `14.9s`（2026-12-03，
    `scripts/e2e_import_opencode.py`）。
- **不把毫秒写成「瞬间」**：`seal 0.002ms` 就写 0.002ms，不写「零延迟」。
- **不写百分比增长、市场规模、用户量**；没有数据就不写。
- **不写「100%」「永远」「绝不」**；改用具体条件（「默认」「在 X 条件下」）。
- 单位与数字之间留半角空格：`300 s`、`8 MiB`、`32 轮`；中文正文里的中文数字与阿拉伯数字
  不混用（同句只用一种）。

### 4.4 状态词

只用三个状态词，且必须能指到代码或文档：

| 状态 | 含义 | 写法 |
| --- | --- | --- |
| 可用 | 有代码路径、有测试或 E2E 证据 | `Available` / `可用` |
| 部分 | 主体可用，但有明确缺口 | `Partial` / `部分`，并在括号里写缺口 |
| 规划中 | 只有设计或 TODO，没有交付 | `Planned` / `规划中`，不写「即将支持」 |

### 4.5 安全口径

- 写「relay 只见密文」，不写「零信任」「绝对安全」。
- 必须同时写边界：持有配对码的人可解密；连接内无 PFS 轮换；无帧内重放保护；relay 可拒绝
  服务；E2E 不防端点失陷。
- 写「工作区边界」时，必须说明它约束的是文件 API 与工具路径，**不是** OS 级沙箱；
  `bash` 以你的用户权限运行。

---

## 5. 信息层级（供官网 / README / 商店复用）

1. **H1**：一句话（EN / 中文各一版）。
2. **副标题**：一个 daemon 独占状态，五端瘦客户端；断线续传；审批三档；NAT 后走密文中继。
3. **三条「不是」**：不以 agent 能力为卖点；不是专家市场；不是云端 IDE。
4. **三个支柱**：状态归属 / 审批可授权 / 连接可证明。
5. **五端矩阵**：CLI、Web、iOS、Android、macOS；relay 不是端。
6. **证据行**：测试数、E2E 步数、加密 payload 数、导入耗时；每条带日期与命令。
7. **边界行**：Windows 未支持、移动端无商店包、桌面未签名、无团队账号、relay 无 PFS。
8. **行动**：一条安装命令 + `nini serve --detach` + `nini pair`。

---

## 6. 主张台账（对外前逐条核对）

| # | 主张 | 状态 | 证据 | 对外可用 |
| --- | --- | --- | --- | --- |
| 1 | 会话、事件、文件、PTY 都在本地 daemon | 可用 | `ARCHITECTURE.md` §2；`apps/nini-service` | 是 |
| 2 | 断线按 `seq` 续传，E2E 0 缺帧 0 重复 | 可用 | `scripts/e2e_three_ends.py` 第 8 步 | 是，需带「E2E 实测」 |
| 3 | 审批分 once / turn / session 三档 | 可用 | 契约 §23；Web / 移动端组件 | 是 |
| 4 | 作用域命中后服务端自动放行并留 `by=policy` | 可用 | 契约 §23；`nini_core` 权限实现 | 是 |
| 5 | 工具轮次上限默认 32 | 可用 | 契约 §24；`nini_core/agent.py` | 是 |
| 6 | relay 只见密文与 `code_hash`，不落库、不存 IP | 可用 | `adr/0002`；`e2e_e2e_crypto.py` | 是，需带边界 |
| 7 | 中继下 PTY 可用 | 可用 | 契约 §18；`e2e_pty_relay.py` | 是 |
| 8 | 可导入 opencode 会话，幂等 | 可用 | `IMPORT_OPENCODE.md`；`e2e_import_opencode.py` | 是 |
| 9 | 可导入 opencode / cc-switch provider，密钥默认不落盘 | 可用 | `PROVIDERS.md`；`providers.py` | 是 |
| 10 | 模型切换对新会话热生效 | 可用 | `PUT /api/providers/default`；`providers_api.py` | 是，需写「新会话」 |
| 11 | computer-use 有 9 个工具，仅 macOS | 可用（部分） | `COMPUTER_USE.md`；`apps/nini-computer-use` | 是，需写「需系统权限」 |
| 12 | 桌面端原生通知 | 可用 | `apps/desktop/src-tauri/src/notify.rs` | 是 |
| 13 | 移动端推送 | 规划中 | `apps/mobile/src/notify/local.ts`（本地通知需可选依赖，无 APNs） | 否，写「无推送」 |
| 14 | 团队账号 / 角色 / 云同步 | 规划中 | 无代码路径 | 否，写「未实现」 |
| 15 | Windows 客户端 | 规划中 | `FAQ.md` #14；CI 无 Windows job | 否，写「未支持」 |

---

## 7. 与 README / FEATURES / COPY 的关系

- `README.md` / `README.zh-CN.md`：首屏与能力段按本文 §5 的信息层级写。
- `docs/product/FEATURES.md`：每个功能按「一句话 + 三行细节 + 场景 + 证据 + 状态」展开。
- `docs/brand/COPY.md`：产品内文案，key 唯一、zh / en 成对，位置指向真实文件。
- `docs/marketing/POSITIONING.md`：市场版摘要，保留人群与对比，数字与边界引用本文。

改任何对外文案前，先查本文件 §6；台账里没有的主张，不许写进 README、官网或商店。
