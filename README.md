# Nini

**把你的编码 agent 放在一台机器上，从终端、浏览器和手机远程控制它。**
一个 daemon 独占全部状态（会话 / 事件 / 工具 / 权限 / 文件 / PTY），CLI、Web 控制台和
手机 App 都只是同一份协议上的瘦客户端；服务在 NAT 后面时，经无状态 relay 打洞接入。

---

## 架构

```
                          同一份协议（packages/nini-protocol, PROTOCOL_VERSION=1）
                                    事件 seq 单调递增 · 断线 since 重放
        ┌──────────────────────────────┐
        │        nini-service          │   唯一状态源：会话 / 消息 / 事件 /
        │  FastAPI daemon  :4096       │   工具 / 权限 / 文件 / PTY / sqlite
        │  nini_core runtime (agent)   │
        └───┬──────────┬───────────┬───┘
            │          │           │
   REST + WS│          │ outbound  │ REST + WS (loopback)
            │          │ wss /v1/agent
            │          ▼
            │   ┌──────────────┐         经 relay 的客户端只看到一条 WS：
            │   │  nini-relay  │ :4097   事件帧 + {"type":"rpc"} 写通道（§15）
            │   │  无状态转发  │
            │   └───┬──────┬───┘
            │       │      │ wss /v1/client?code=XXXXXX
            │       │      ├─────────────┐
            ▼       ▼      ▼             ▼
        ┌────────┐ ┌──────────┐  ┌──────────────┐
        │nini-cli│ │ apps/web │  │ apps/mobile  │
        │Typer   │ │React+Vite│  │ Expo RN      │
        └────────┘ └──────────┘  └──────────────┘
```

铁律（契约 `docs/nini/protocol/20261202-nini-contract-v1.md`）：

1. 所有状态变更只经 service；CLI / web / mobile / relay 不存业务状态。
2. 每个事件带单调 `seq`；客户端用 `since=seq` 重放，三端看到同一条流。
3. 协议模型只在 `packages/nini-protocol` 定义一次。

## 三种连接方式

| 方式            | 适用                            | 传输                                                  | 怎么连                                                     |
| --------------- | ------------------------------- | ----------------------------------------------------- | ---------------------------------------------------------- |
| **直连**        | 本机 / 同网段 / VPN             | `http(s)` REST + `ws` `/ws`（PTY 走 `/api/pty/{id}`） | 填 service 地址 + `~/.nini/token`                          |
| **中继**        | service 在 NAT 后，只能主动外联 | 一条 relay WS：事件帧 + `rpc` 写通道                  | service 侧 `nini pair` 取 6 位码，客户端填 relay 地址 + 码 |
| **开发 / Mock** | 无后端演示 UI                   | Vite dev + 内存假 service（`?mock=1`）                | `make dev` 或 `pnpm -C apps/web dev` 后打开 `/?mock=1`     |

中继模式下 REST 自动降级为 `{"type":"rpc","id","method","path","body"}`，客户端代码
无感知；`/health` 在 `/api/` 之外，所以中继用 `GET /api/info` 探活。PTY 需要独立 WS，
中继模式不支持（用直连或 CLI）。

## 5 分钟上手

```bash
# 依赖：Python 3.12（uv 管理）+ Node >= 24 + pnpm 10
git clone <repo> && cd nini
uv sync            # Python workspace（service / cli / relay / core / protocol / client）
pnpm install       # web / mobile / SDK

make lint          # ruff + eslint + prettier，一次跑全绿
make test          # pytest 380 项 + web/sdk tsc
make e2e           # 真 service + 真 relay + 3 个中继客户端的三端互通 E2E

make dev           # service :4096 + web :5173，Ctrl-C 一起停
open http://127.0.0.1:5173/      # 连接页：填 http://127.0.0.1:4096 + token
cat ~/.nini/token                # 直连需要的 token
```

经中继（service 仍在本机时也适用，用来验证 NAT 链路）：

```bash
# 终端 A：起 relay
uv run nini-relay --host 127.0.0.1 --port 4097 --text-logs

# 终端 B：让 service 主动连 relay
NINI_RELAY_URL=ws://127.0.0.1:4097 uv run python -m nini_service --port 4096

# 终端 C：取配对码（300s 有效，可被多个客户端同时使用）
uv run nini pair
#   pairing code: 123456
```

浏览器连接页切「中继」，填 `ws://127.0.0.1:4097` 和配对码即可；顶栏会显示
「中继 · <machine_id>」。

## 命令表

| 命令           | 作用                                                                               |
| -------------- | ---------------------------------------------------------------------------------- |
| `make dev`     | service (`:4096`) + web (`:5173`)，一个 Ctrl-C 全停                                |
| `make lint`    | `ruff check` + `ruff format --check` + `eslint` + `prettier --check`               |
| `make test`    | `pytest`（apps + packages）+ `pnpm -r test`（web / sdk tsc）                       |
| `make e2e`     | `scripts/e2e_three_ends.py`：真 relay + 真 service + CLI/Web/APP 三个中继客户端    |
| `make e2e-web` | `apps/web/scripts/e2e-real-service.mjs`：CDP 无头浏览器对真 service（直连 + 中继） |
| `make build`   | Vite/SDK 构建 + Python wheels 到 `dist/`                                           |
| `make format`  | ruff format/fix + prettier --write                                                 |
| `make clean`   | 清 venv / node_modules / 缓存 / dist                                               |

CLI（`uv run nini …`）：

| 命令                          | 作用                                                     |
| ----------------------------- | -------------------------------------------------------- |
| `nini serve [--detach]`       | 启停 service                                             |
| `nini status` / `nini doctor` | 健康与诊断（token / service / 协议 / relay / workspace） |
| `nini ls` / `nini new`        | 列出 / 新建会话                                          |
| `nini run "<prompt>"`         | 发一条 prompt 并流式打印回复                             |
| `nini attach [session]`       | 进入交互式会话                                           |
| `nini token`                  | 查看 / 轮换 token                                        |
| `nini pair`                   | 经 relay 生成 6 位配对码                                 |

## 运行时

- `nini_core` 是真实 runtime（sqlite + agent 循环 + 工具 + 权限）；不走模型时默认
  `NINI_RUNTIME=stub` 提供确定性的回显运行时，只用于测试。
- 模型走 OpenAI 兼容接口：`NINI_BASE_URL` / `NINI_API_KEY` / `NINI_MODEL`；不配置时
  core 用内置 echo provider。
- 工具：`read` / `grep` / `glob` 自动放行；`write` / `edit` / `bash` 需要审批
  （`permission.requested` → 任一端 `allow`/`deny` → `permission.resolved{by}`）。

## 安全边界（V1）

- **token**：单一长期 token `~/.nini/token`（`chmod 600`），HTTP 用 `Authorization: Bearer`，
  WS 用 `?token=` 或同 header；`nini token rotate` 轮换。
- **默认只绑回环**：`--host 0.0.0.0` 时启动会打印警告与带 token 的访问 URL——能访问端口且
  拿到 token 的人就能读你的工作区、跑命令。
- **工作区沙箱**：文件 API 与工具路径都被 `resolve()` 后限制在 workspace 内，越界 403；
  写入用 `expected_hash` 做乐观锁（409 冲突）。
- **中继**：TLS 传输 + 6 位配对码，relay 不看 payload、不落库；**不做端到端加密**，配对码
  **不是一次性**，`machine_key` **不会轮换**，relay 自身是**单进程内存态**。
  这四条已知缺口与后续方案见 `docs/adr/0002-relay-security.md`。
- **帧上限**：relay 单帧 8 MiB（RPC body 8 MiB − 8 KiB 信封余量）；web 读取超过 2 MiB 的
  文件不渲染，提示用 CLI。

## 仓库结构

```
apps/
  nini-service/   FastAPI daemon（唯一状态源；/ws、RPC、PTY、files、relay 客户端）
  nini-cli/       Typer CLI（serve/status/ls/new/run/attach/token/pair/doctor）
  nini-relay/     无状态公网 relay（配对码、通道多路复用、心跳、限流）
  web/            React + Vite 控制台（直连 / 中继 / mock 三种传输）
  mobile/         Expo React Native App（直连 / 中继，含 RPC 写通道）
packages/
  nini-protocol/  pydantic 协议模型 + JSON Schema（唯一真源）
  nini-core/      agent 引擎：事件总线、sqlite store、provider、工具、权限
  nini-client/    Python 客户端 SDK（CLI 使用）
  nini-sdk-ts/    TypeScript 客户端 SDK（web/mobile 后续收敛目标）
scripts/          dev.sh / smoke_service.sh / e2e_relay.py / e2e_three_ends.py
deploy/           relay 的 Dockerfile + compose 示例
docs/
  adr/            架构与安全决策记录
  OPERATIONS.md   部署 relay、守护 service、日志与排障
```

## 验收现状（2026-12-02）

| 层         | 证据                                                                                                             |
| ---------- | ---------------------------------------------------------------------------------------------------------------- |
| Python     | `pytest` 380 passed（protocol 118 / core 59 / service 84 / relay 59 / cli 60）                                   |
| TS         | web / sdk `tsc --noEmit` 通过；mobile `tsc` + 单测 + `expo export` 通过                                          |
| 三端互通   | `make e2e` 8/8 步：三端 hello/seq 一致、同一 delta 流、跨端审批 `by=web`、跨端 abort、`since` 重连 0 缺帧 0 重复 |
| Web 真链路 | `make e2e-web` 49/49：真 service 直连 + 真 relay 中继，建会话 / 流式 / 审批 / 写文件 / 改文件 / PTY              |

## 已知限制（与契约的偏差）

| 偏差                                                     | 现状                                                                                                                                          | 计划                                                                 |
| -------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------- |
| TS 类型是手抄镜像                                        | `nini-sdk-ts/types.ts`、`web/src/lib/types.ts`、`mobile/src/api/types.ts` 与 pydantic 模型对齐，但未从 JSON Schema 生成（契约 §0 期望“导出”） | 把 `packages/nini-protocol/schema/*.json` 接进代码生成，替换手抄类型 |
| relay 无端到端加密                                       | 见 `docs/adr/0002-relay-security.md` 第一条                                                                                                   | X25519 + AEAD，`e2e:1` 帧标志向后兼容                                |
| 配对码非一次性 / machine_key 不轮换 / relay 单进程内存态 | 同上第 2–4 条                                                                                                                                 | 见 ADR 的 follow-up 清单                                             |
| mobile / web 未接 `@nini/sdk-ts`                         | SDK 是可用直连客户端但没有 relay 桥接/RPC；两端保留自带 transport（`TODO(N8)`）                                                               | 把 relay 能力并入 SDK 后统一                                         |
| 中继模式不支持 PTY                                       | 中继只桥一条事件通道，PTY 需要独立 WS（返回 501）                                                                                             | 用直连或 CLI                                                         |

## License

TBD.
