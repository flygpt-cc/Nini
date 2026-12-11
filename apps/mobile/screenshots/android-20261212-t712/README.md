# T712 — App 端收藏（入口 + 面板 + `/api/favorites` + `favorites.changed` 实时同步）

- 日期：2026-12-12
- 设备：AVD `sdk_gphone64_arm64`（emulator-5554，Android 16 / API 36，720×1600）
- 包：`cc.flygpt.nini` **Release**，`apps/mobile/android/app/build/outputs/apk/release/app-release.apk`
  - sha256 `ce017a58160e072818e8fc4efff06b26b05194bb1950302d53799b29cd3172dc`（= 最终代码编译）
  - Hermes bundle 内可 grep 到 `mobile.favorites.*` 与 `favorites.changed`（`logs/bundle-favorites-strings.log`）
- 临时服务：`uv run python -m nini_service --host 127.0.0.1 --port 4296 --home /tmp/t712/home --workspace /tmp/t712/ws`
  - 设备侧只做 `adb reverse tcp:4096 tcp:4296`，正式 `:4096` daemon **未触碰**
  - `/api/info.capabilities` 实测含 `favorites`；App 首连后立刻 `GET /api/favorites`
- 会话内容：临时 home 里的 `周报整理` 会话，真实 `deepseek-flash` 回合（用户问「用一句话说明收藏功能的价值」，助手回 4 行中文）。消息与收藏都不是伪造的。

## 场景与证据

| # | 动作 | 截图 | 同屏可见 |
| - | - | - | - |
| 00 | 列表页（面板关闭） | `00-list-entry-badge.png` | `All projects` 与 `+ New` 之间的 **★ 2** 徽标；两个按钮都还在原位 |
| 01 | 打开会话 | `01-chat-entry-badge.png` | 头部右侧 **★ 2**；两条消息的 meta 行都是 **★**（收藏来自另一端 curl，星标读的就是 store 里的共享列表） |
| 02 | 点头部 ★ 打开面板 | `02-panel-content.png` | `Saved turns 2 / 200`；每行 = 会话标题 / `deepseek-flash · 03:00` / 正文摘要 / `Copy Markdown` `Delete`；顶部 `Clear all` |
| 03 | 先清空（面板内 `Clear all` → CLEAR） | `03-realtime-before-empty.png` | `0 / 200` + 空态文案；daemon `DELETE /api/favorites` 200 |
| 04 | 面板**保持打开**，另一端两条 `curl POST /api/favorites` | `04-realtime-after-two.png` | 徽标 0→**2**，面板 0→**2** 行，**没有手动刷新**；daemon 日志每条 `POST` 之后 App 各有**一次** `GET`（未知 id 的增量补内容），没有任何轮询 |
| 05 | 面板内点第一条 `Delete` | `05-deleted-count.png` | `1 / 200`、徽标 2→**1**、该消息 ★→☆；daemon `DELETE /api/favorites/<msg id>` 200 |
| 06 | 点 `Clear all` | `06-clear-confirm.png` | 原生二次确认：`Clear saved turns?` / `This deletes this saved turn and cannot be undone.` / CANCEL · CLEAR |
| 07 | 确认 CLEAR | `07-clear-empty.png` | `0 / 200` + 空态；daemon `DELETE /api/favorites` 200 |

> 说明：`02` 与 `04` 的像素完全相同是**正常**的 —— 拍 `02` 时列表已经是 2 条，`04` 是「清空后再由另一端加回 2 条」的同一画面。实时增量的证据是 `03`（0 / 200）→ `04`（2 / 200）这一对；sha256 也分别相同（`568cfac0…`）。

## 实时同步的触发命令（步骤 03 → 04）

```bash
TOKEN=$(cat /tmp/t712/home/token)
for body in \
  '{"id":"msg_001a26672fc6dbf3a9614","sessionId":"ses_001a26672f55c9e6517ff","sessionTitle":"周报整理","role":"user","text":"用一句话说明收藏功能的价值","model":"deepseek-flash","at":"2026-12-11T18:52:21.485Z"}' \
  '{"id":"msg_001a266740069ab6ba58f","sessionId":"ses_001a26672f55c9e6517ff","sessionTitle":"周报整理","role":"assistant","text":"收藏功能的价值在于：让用户无需记住或重新搜索，就能把有价值的内容一键留存、随时找回，从而降低重复查找成本、提升内容的长期可用性与用户留存。","model":"deepseek-flash","at":"2026-12-11T18:53:28.041Z"}'
do
  curl -s -X POST -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
    -d "$body" http://127.0.0.1:4296/api/favorites >/dev/null
done
# 每条 → {"ok":true,...,"created":true,"total":1} / {"...,"total":2}
```

对应 daemon 请求日志（`logs/daemon-favorites.log`，最终 APK 那一段）：

```
INFO: 127.0.0.1:63232 - "DELETE /api/favorites HTTP/1.1" 200 OK        # 步骤 03 清空
INFO: 127.0.0.1:63237 - "GET /api/favorites HTTP/1.1" 200 OK           # 面板随后重读（用户已在面板里）
INFO: 127.0.0.1:63309 - "POST /api/favorites HTTP/1.1" 200 OK          # curl #1（另一端）
INFO: 127.0.0.1:63232 - "GET /api/favorites HTTP/1.1" 200 OK           # added、id 未知 → 恰好一次增量补内容
INFO: 127.0.0.1:63315 - "POST /api/favorites HTTP/1.1" 200 OK          # curl #2（另一端）
INFO: 127.0.0.1:63232 - "GET /api/favorites HTTP/1.1" 200 OK           # 同上
```

**没有轮询**：整段日志里 `GET /api/favorites` 只出现在「首连 / 打开面板 / 收到未知 id 的 `added`」三个时机。`removed`（步骤 05 的 `DELETE .../<msg id>`）之后紧跟着就是下一次清空请求，中间**没有任何 GET**；`cleared` 的代码路径也没有 fetch（单测 `cleared empties the list without a fetch` 锁定）。复测（面板关闭、停在聊天页时用 curl 做 POST → DELETE 清空）：POST 之后 2 s 内出现 1 次 GET，DELETE 之后 2 s 内 **0 次** GET —— 与实现一致。

## 设备侧未单独截图的两条（由单测覆盖）

1. **能力位缺失 / 404 降级**：`favoritesAvailable=false`，入口隐藏（只有 `favoritesAvailable || favorites.length > 0` 才渲染）；面板里给「当前服务不支持收藏（需要更新 daemon）」。停掉新 daemon 会同时打断会话，所以没有单独截图 —— 由 `scripts/favorites.test.mjs` 的 capability / `isUnsupportedFavoritesError` 用例覆盖。
2. **离线读写**：读缓存成功（断网时面板仍显示上次快照）、写失败给可读错误（新增 / 删除 / 清空各有一句：`未连接，收藏没有保存` / `未连接，改动没有保存`）。设备上未做断网切换（会让同一批截图里的实时事件无法复现），由 node 测试覆盖：`a written snapshot reads back on a dead network`、`a failed cache write is reported, never thrown`、`each failure earns one readable key`。

## 其它

- 截图里的 UI 文案是设备语言（English）下的 `mobile.favorites.*` 英文串；消息正文是真实模型输出。
- 面板行的「打开会话」点击区只覆盖标题与摘要，`Copy Markdown` / `Delete` 在下方单独一行（第一次取证误触过 jump 区，改用 `uiautomator dump` 取精确 bounds 后重拍）。
- 截图来自最终 UI 代码的构建（`7fb4f737…`）；之后只加了**非界面**的事件硬化（`count` 与本地条数不一致时补一次 GET，兜住 200 条上限的静默淘汰；resync 时补拉），并重编译为 `ce017a58…`（已安装启动验证）。两版 UI 完全一致。
- `logs/bundle-favorites-strings.log` 是 `grep -a` 出来的 Hermes 字符串表证据。
