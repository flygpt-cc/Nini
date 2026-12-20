# nini-game-room

NGE 私有房间网关（`nge.room/1`）：与 `apps/nini-relay` 同机部署的轻量 FastAPI + WebSocket 服务，只转发房间控制与房主权威帧，不解析游戏规则（设计 §6.4）。

- 默认监听 `127.0.0.1:4098`，WebSocket 端点 `/v1/game/ws`，健康检查 `GET /health`。
- 房间：2–8 人、6 位数字房号（不与活动房间碰撞）、房主座位 token + 每座 seat token。
- 房主权威：客户端 `room.relay{kind:"input"}` 只转发给房主；房主 `snapshot`/`state`/`hash`/`event` 转发给其他所有在线座位；非房主发权威帧返回 `room.error{code:"not_host"}`。
- 断线重连：10 秒宽限（`NINI_GAME_ROOM_RECONNECT_GRACE`）；座位保留，重连凭 `seatToken`。
- 房主退出：显式 `room.leave` 立即关闭房间（`host_left`）；房主断线进入 `paused` 并广播 `room.paused`，宽限内重连恢复（`room.resumed`），超时关闭（`host_timeout`）。
- 房间空闲 TTL（默认 1800s，`NINI_GAME_ROOM_TTL`）到期自动关闭。
- 限流：每连接滑动窗口消息数（默认 120 条 / 10s）与帧上限（默认 64 KiB 文本帧 / 16 KiB relay payload）。
- 离线/热座：`nini_game_room.loopback.LoopbackHub` 复用同一状态机，不依赖网络，可用于单机热座/测试。

## 运行

```bash
uv run python -m nini_game_room --port 4098
# 或
uv run nini-game-room
```

## 环境变量

| 变量 | 默认 | 说明 |
| --- | --- | --- |
| `NINI_GAME_ROOM_HOST` | `127.0.0.1` | 监听地址 |
| `NINI_GAME_ROOM_PORT` | `4098` | 监听端口 |
| `NINI_GAME_ROOM_RECONNECT_GRACE` | `10` | 断线重连宽限秒数 |
| `NINI_GAME_ROOM_TTL` | `1800` | 房间空闲 TTL 秒数 |
| `NINI_GAME_ROOM_MAX_ROOMS` | `10000` | 活动房间上限 |
| `NINI_GAME_ROOM_MAX_MESSAGE_BYTES` | `65536` | 单帧文本上限 |
| `NINI_GAME_ROOM_MAX_RELAY_PAYLOAD_BYTES` | `16384` | relay payload 上限 |
| `NINI_GAME_ROOM_RATE_LIMIT` | `120` | 每连接窗口内消息数 |
| `NINI_GAME_ROOM_RATE_WINDOW` | `10` | 限流窗口秒数 |

协议模型与 TypeScript 侧 `packages/nini-game-contract/src/room.ts` 保持一致；本服务只依赖 fastapi/uvicorn/websockets，不依赖 relay 核心。

## 测试

```bash
uv run pytest -q apps/nini-game-room
```
