# 从 opencode 导入配置与会话

> 目标：`nini import opencode` 与桌面端「导入 opencode」一键把 opencode 的模型配置、MCP
> 连接器和历史会话搬进 Nini。**必须幂等**：重复导入不产生任何重复会话/消息。

## 1. 数据来源（只读）

| 内容 | 路径 | 说明 |
|---|---|---|
| 主数据库 | `~/.local/share/opencode/opencode.db` | SQLite（WAL），表 `session_v2` / `session_message` / `project` |
| 配置 | `~/.config/opencode/opencode.json` | 模型、provider、mcp、permission |
| 认证 | `~/.local/share/opencode/auth.json` 或 DB `credential` 表 | **不导入**，只提示用户自行配置 key |

读取方式：`sqlite3` 以 `mode=ro` 打开，不写、不加锁、不复制整库；大库按 `session_id` 分页。

## 2. 映射

### 2.1 会话

| opencode `session_v2` | Nini `sessions` |
|---|---|
| `id`（如 `ses_...`） | `source_id`，Nini 侧 `id` 用 `oc_<id>` 避免与本地会话撞 |
| `title` | `title`（空则用 `directory` 末段） |
| `directory` | `cwd` |
| `time_created/updated` | `created_at/updated_at`（毫秒转 RFC3339） |
| `model`（JSON） | `model` 显示为 `provider/model` |
| `tokens_*`、`cost` | 汇总到会话 metadata（可选展示） |

### 2.2 消息与 part

`session_message.data` 是 JSON：`{role/type, content:[...]}`。

| opencode | Nini |
|---|---|
| `type=user` | `Message.role=user`，`content[].type=text` → `Part(type=text)` |
| `type=assistant` | `role=assistant`；`reasoning` → `Part(type=reasoning)`；`text` → `Part(type=text)`；`tool` → `Part(type=tool, tool={name,input})`，`state` → `Part.state` |
| `type=system` | `role=system` |
| `type=compaction/idle/model-switched/location-switched` | **跳过**（不是对话内容） |
| `type=synthetic` | 跳过或标注 `hidden`，默认跳过 |
| `type=shell` | `role=system` + `Part(type=tool, tool={name:"shell"})` |

part 顺序用数组下标；`Part.id` 用 `<message_id>:<ordinal>`，保证稳定。

### 2.3 配置

| opencode | Nini |
|---|---|
| `model`（默认模型） | `~/.config/nini/config.toml` 的 `default_model` |
| `provider.*.options.baseURL/apiKey` | 不自动写 key；只写 `NINI_BASE_URL`/`NINI_MODEL` 建议值到导入报告 |
| `mcp.<name>`（`type:"local"`） | `~/.nini/mcp.json` 的 `mcpServers.<name>`：`command` 数组首项 → `command`，其余 → `args`，`environment` → `env` |
| `mcp.<name>`（`type:"remote"`） | 跳过并在报告里列出（Nini V1 只支持 stdio） |
| `permission` | 不自动改，只报告差异 |

## 3. 幂等与去重（硬要求）

- Nini `sessions` / `messages` / `parts` 增加 `source TEXT`（`'opencode'`）与 `source_id TEXT`，
  建立 `UNIQUE(source, source_id)`；`source` 为 NULL 的本地数据不受影响。
- 导入写入一律 `INSERT ... ON CONFLICT(source, source_id) DO UPDATE`，消息与 part 同理。
- 会话级游标：`import_state(source='opencode', session_id, last_message_seq, updated_at)`，
  增量导入只看 `seq > last_message_seq`。
- 重跑导入：**不新增行、不重复文本**；只更新标题/时间等可变字段。
- 导入过程中断：已提交的批次保留，下次从游标继续。

## 4. 性能

- 104k 消息按 500 条/批、单事务写入；`PRAGMA journal_mode=WAL` 已是默认。
- 目标：全量 655 会话 / 10 万消息 < 60 秒（本机 SSD）。
- 导入时 service 仍在跑：写入走正常 store 路径，不发 `message.created` 事件（避免客户端被历史刷屏）；
  完成后发一条 `session.created` 汇总事件或返回报告。

## 5. 交互

### CLI

```bash
nini import opencode --dry-run          # 只统计：多少会话/消息/连接器，跳过哪些
nini import opencode                    # 全量
nini import opencode --since 2026-11-01 # 只导入最近
nini import opencode --session ses_xxx  # 单个会话
nini import opencode --no-config        # 只导会话，不动 mcp/model
```

输出报告：导入/跳过/更新条数、耗时、跳过的 remote MCP、需要手动处理的模型 key。

### 桌面端

托盘「导入 opencode…」打开导入窗口：扫描结果、勾选会话、导入进度、完成报告；与 CLI 走同一 service API。

### Service API

```
POST /api/import/opencode { dry_run?, since?, session_ids?, include_config? } → 报告
GET  /api/import/opencode/status → 上次导入时间、游标、计数
```

## 6. 隐私

- 全程本地读写，不上传。
- 不导入 `auth.json` / `credential` 表里的 token。
- 导入报告里对路径/token 做截断与脱敏。

## 说明：技能（skills）不随导入迁移（T1287）

`nini import opencode` 只迁移会话/模型/MCP 等配置，**不导入技能**；运行时也不再扫描
`~/.config/opencode/skills`。需要旧机器上的技能时，把对应目录复制到
`~/.nini/skills/<name>/SKILL.md`（全局）或 `<project>/.nini/skills/<name>/SKILL.md`（项目级，git 可跟踪）。
