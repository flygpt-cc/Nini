# RootSet R2/R4 — 文件 API 按根 / 会话改目录 / 根管理 / 403 提示：证据

分支 `feat/rootset-r2`（基线 `ab2fb89`，R1 已在 main），本目录记录每条验收命令的**实际输出**。
工作在本 worktree 完成，未触碰 `/Users/jerry/nini`（daemon 正在服务用户），未 push、未打 tag、未升 schema。

## 0. 改了什么（一句话版）

| 需求 | 落点 |
| --- | --- |
| R2.1 `/api/files/*?root=` | `nini_service/files.py`（`FileService.scoped`）+ `routes.py`；能力位 `files.roots` |
| R2.2 `PATCH /api/sessions/{id} {"cwd"}` | `routes.py`（`PatchSessionIn`）+ `nini_core.runtime.update_session`（sqlite/stub 双实现） |
| R4.1 `DELETE /api/workspaces` + `nini workspace list/add/remove` | `workspaces_api.py`（`WorkspaceRegistry.remove`）+ `commands/workspace.py` |
| R4.2 403 带 hint，客户端只提示不回落 | `RootNotAllowed(path/hint)` + 服务端错误映射 + `tui/client.py` `ShellCwdRefused` |

## 1. 环境

```bash
# 一次性临时 daemon（真实 sqlite + 真实 HTTP，不是 TestClient）
NINI_IDENTITY_FILE=/tmp/rs2/home/identity.json \
  uv run python -m nini_service --port 4789 --home /tmp/rs2/home \
  --workspace /tmp/rs2/ws --no-watch
# → nini-service 0.3.1 listening on http://127.0.0.1:4789
# workspace = /private/tmp/rs2/ws（/tmp → /private/tmp 的 realpath）
```

```bash
curl -s .../api/info | jq -c '.workspace, [.capabilities[]|select(test("files|workspaces"))]'
# → "/private/tmp/rs2/ws"
# → ["files.tree","files.content","files.diff","files.search","workspaces","files.roots"]
```

能力位：`workspaces`（R1）+ **`files.roots`（R2.1）**。

## 2. R2.2 `PATCH` 改 cwd（真实 curl）

### 2.1 未登记时拒绝（403 + hint + path）

```bash
curl -X PATCH -d '{"cwd":"/tmp/rs2/other-repo"}' .../api/sessions/$SID
# HTTP 403
{"code":"root_not_allowed",
 "message":"/private/tmp/rs2/other-repo is not inside the daemon workspace or a registered project root; …",
 "hint":"nini workspace add /private/tmp/rs2/other-repo",
 "path":"/private/tmp/rs2/other-repo"}
```

### 2.2 只改 title：`updated_at` 不变

```bash
BE=$(curl .../api/sessions/$SID | jq -r .updated_at)
curl -X PATCH -d '{"title":"只改名"}' .../api/sessions/$SID \
  | jq --arg be "$BE" -c '{title:.session.title, cwd:.session.cwd, same_updated_at:(.session.updated_at==$be)}'
# → {"title":"只改名","cwd":"/private/tmp/rs2/ws","same_updated_at":true}
```

### 2.3 只改 cwd：`updated_at` 不变，`project_id`/`path` 跟着变

登记根之后（`POST /api/workspaces {"path":"/tmp/rs2/other-repo"}` → `id=435ce1b56d50`）：

```bash
# 改之前
sqlite3 nini.db "SELECT cwd, project_id, path, updated_at FROM sessions WHERE id='$SID';"
# → /private/tmp/rs2/ws | (null) | (null) | 2026-12-04T11:57:50.555905+00:00

curl -X PATCH -d '{"cwd":"/tmp/rs2/other-repo/pkg"}' .../api/sessions/$SID \
  | jq --arg be "$BE" -c '{title:.session.title, cwd:.session.cwd, same_updated_at:(.session.updated_at==$be)}'
# → {"title":"只改名","cwd":"/private/tmp/rs2/other-repo/pkg","same_updated_at":true}

# 改之后：project_id = sha256(/private/tmp/rs2/other-repo)[:12]，path = cwd 相对根的路径
sqlite3 nini.db "SELECT cwd, project_id, path, updated_at FROM sessions WHERE id='$SID';"
# → /private/tmp/rs2/other-repo/pkg | 435ce1b56d50 | pkg | 2026-12-04T11:57:50.555905+00:00
python3 -c "import hashlib;print(hashlib.sha256(b'/private/tmp/rs2/other-repo').hexdigest()[:12])"
# → 435ce1b56d50
```

`updated_at` 在改前/改后逐字节相同（`2026-12-04T11:57:50.555905+00:00`），历史列表不会重排。

### 2.4 两个字段同时改 / 回 workspace（`path` 变空串）

```bash
curl -X PATCH -d '{"title":"改名又改目录","cwd":"/tmp/rs2/ws"}' .../api/sessions/$SID \
  | jq -c '{title:.session.title, cwd:.session.cwd, same_updated_at:(.session.updated_at==$be)}'
# → {"title":"改名又改目录","cwd":"/private/tmp/rs2/ws","same_updated_at":true}
sqlite3 nini.db "SELECT project_id, path FROM sessions WHERE id='$SID';"
# → 635cf547ae06 | (空串)          # 正好在根上时 path = ""，与 v5 迁移口径一致
```

### 2.5 边界

```bash
curl -X PATCH -d '{}'            .../api/sessions/$SID → 422 {"code":"invalid_patch","message":"PATCH /api/sessions/{id} needs \"title\" and/or \"cwd\""}
curl -X PATCH -d '{"cwd":"/tmp/rs2/ws/hello.txt"}' .../api/sessions/$SID → 422 {"code":"unprocessable","message":"cwd '...hello.txt' is not a directory"}
curl -X PATCH -d '{"cwd":"/tmp/rs2/ws"}' .../api/sessions/ses_nope → 404 {"code":"not_found","message":"unknown session ses_nope"}
```

## 3. R2.1 文件 API `?root=`

```bash
# 1) 省略 root：与 R2 之前逐字节一致（老客户端）
curl ".../api/files/content?path=hello.txt"   → {"path":"hello.txt","content":"hi\n","size":3}
curl ".../api/files/tree?path=.&depth=1"      → {"path":".","children":["hello.txt"]}

# 2) 合法 root：相对路径按该根解析，返回的 path 也相对该根
curl ".../api/files/content?path=pkg/main.py&root=/tmp/rs2/other-repo" → {"path":"pkg/main.py","content":"print(1)\n"}
curl ".../api/files/tree?path=.&depth=1&root=/tmp/rs2/other-repo"      → ["pkg","README.md"]

# 3) 写也落在该根（workspace 不受影响）
curl -X PUT -d '{"path":"notes.md","content":"from root"}' ".../api/files/content?root=/tmp/rs2/other-repo"
# → 200 {"path":"notes.md","hash":"eae1…","size":9,"created":true}
ls /tmp/rs2/other-repo → README.md notes.md pkg ;  ls /tmp/rs2/ws → hello.txt

# 4) 越界 root → 403 root_not_allowed（带 hint/path）
curl ".../api/files/content?path=x&root=/tmp/rs2"
# → 403 {"code":"root_not_allowed","message":"/private/tmp/rs2 is not inside …","hint":"nini workspace add /private/tmp/rs2","path":"/private/tmp/rs2"}

# 5) root 内绝对路径 ok；从 root 里往外爬仍 403 forbidden
curl ".../api/files/content?path=/tmp/rs2/other-repo/README.md&root=/tmp/rs2/other-repo" → 200 {"path":"README.md","content":"# other\n"}
curl ".../api/files/content?path=../../ws/hello.txt&root=/tmp/rs2/other-repo"
# → 403 {"code":"forbidden","message":"'../../ws/hello.txt' escapes the workspace"}
```

## 4. R4.2 PTY 403 带 hint

```bash
curl -X POST -d '{"cwd":"/tmp/rs2"}' .../api/pty
# HTTP 403
{"code":"root_not_allowed","message":"/private/tmp/rs2 is not inside …",
 "hint":"nini workspace add /private/tmp/rs2","path":"/private/tmp/rs2"}
```

WS `pty.open` 帧的 error 也带同样两个字段（`test_pty_ws` 断言 `hint.startswith("nini workspace add ")`）。

## 5. R4.1 `DELETE /api/workspaces`

```bash
# 3 个会话仍在该根下 → 409，列出前 5 条
curl -X DELETE ".../api/workspaces?path=/tmp/rs2/other-repo"
# → 409 {"code":"root_in_use","message":"3 session(s) still work in /private/tmp/rs2/other-repo; …",
#        "details":{"total":3,"sessions":[{id,title,cwd,updated_at} ×3]},
#        "hint":"nini workspace remove /private/tmp/rs2/other-repo --force"}

# daemon workspace 不可移除
curl -X DELETE ".../api/workspaces?path=/tmp/rs2/ws"
# → 409 {"code":"workspace_not_removable","message":"… is the daemon workspace (serve --workspace); it is always a root"}

# --force：只取消登记；会话与 cwd 原样
curl -X DELETE ".../api/workspaces?path=/tmp/rs2/other-repo&force=true"
# → 200 {"ok":true,"removed":true,"path":"/private/tmp/rs2/other-repo"}
curl .../api/workspaces → {"roots":[],"workspace":"/private/tmp/rs2/ws"}
sqlite3 nini.db "SELECT count(*) FROM sessions WHERE cwd LIKE '/private/tmp/rs2/other-repo%';" → 3

# 幂等
curl -X DELETE ".../api/workspaces?path=/tmp/rs2/other-repo"
# → 200 {"ok":true,"removed":false,"path":"/private/tmp/rs2/other-repo","root":null}
```

## 6. CLI 真实输出（`NINI_LANG=zh`，连上面的 daemon）

```console
$ nini workspace list                      # 空集合
还没有登记任何项目根（只允许 daemon workspace）。用 nini workspace add <path> 登记
  workspace: /private/tmp/rs2/ws

$ nini workspace add /tmp/rs2/other-repo
✓ 已登记项目根：/private/tmp/rs2/other-repo
  id: 435ce1b56d50  name: other-repo-435ce1b5
  last used: 12-04 19:58

$ cd /tmp/rs2/other-repo/pkg && nini workspace list
   ROOT                         LAST USED    ID
›  /private/tmp/rs2/other-repo  12-04 19:58  435ce1b56d50
`*` = daemon workspace（serve --workspace），`›` = 当前目录所在的根
workspace: /private/tmp/rs2/ws

$ nini workspace remove /tmp/rs2/other-repo          # 还有会话 → 拒绝（exit 1）
✗ 3 个会话的 cwd 仍在 /private/tmp/rs2/other-repo 下：
  ses_001a240eb3db0fed  /private/tmp/rs2/other-repo      in-root-2
  ses_001a240eb3da37b1  /private/tmp/rs2/other-repo      in-root-1
  ses_001a240eaf85beb9  /private/tmp/rs2/other-repo/pkg  改名又改目录
hint: 先移动这些会话（PATCH /api/sessions/{id} {"cwd"}），或加 --force（只取消登记，不删会话）

$ nini workspace remove /tmp/rs2/other-repo --force  # exit 0
✓ 已从根集合移除：/private/tmp/rs2/other-repo
会话没有被删除，cwd 也没有改：重新 add 该路径即可恢复可写

$ nini workspace remove /tmp/rs2/other-repo          # 幂等
该路径本来就不在根集合内：/private/tmp/rs2/other-repo

$ nini workspace remove /tmp/rs2/ws                  # workspace 不可移除
✗ /private/tmp/rs2/ws 是 daemon 自己的 workspace，永远是可写根，不能移除

$ NINI_SERVICE_URL=http://127.0.0.1:4790 nini workspace list   # 假服务端：所有端点 404
✗ 服务端版本不支持该功能（没有 /api/workspaces）：升级 nini-service 后重试
# add / remove 同样提示（exit 1）
```

## 7. 测试与静态检查

```console
$ uv run pytest packages/nini-core apps/nini-service packages/nini-adapter packages/nini-client apps/nini-cli -q
1687 passed, 1 warning in 279.91s (0:04:39)          # exit 0

$ uv run ruff check .
All checks passed!
$ uv run ruff format --check .
436 files already formatted
```

新增/改写的测试：

| 文件 | 覆盖 |
| --- | --- |
| `packages/nini-core/tests/test_session_cwd.py` | `update_session` 双实现（sqlite/memory）：只改 cwd / 两个都改 / 一条事件 / `updated_at` 不变 / `project_id`+`path` / 越界 403 / 文件 422 / 未登记根 |
| `packages/nini-core/tests/test_roots.py` | `RootNotAllowed.path/hint`、`root_for` 取最深根 |
| `apps/nini-service/tests/test_file_roots.py` | `?root=` 合法/越界/省略/绝对路径/逃逸/非目录/能力位 |
| `apps/nini-service/tests/test_session_cwd_patch.py` | PATCH 三种组合、`updated_at`、`project_id/path`（真实 `SqliteRuntime`）、403/422/`invalid_patch`、`cwd_unsupported` |
| `apps/nini-service/tests/test_workspaces_api.py` | DELETE：幂等、`root_in_use` 前 5 条、`--force` 会话不动、workspace 不可移除、loopback |
| `apps/nini-service/tests/test_pty_ws.py` | `pty.open` 拒绝时 error 帧带 `hint`/`path` |
| `apps/nini-cli/tests/test_workspace_roots.py` | list/add/remove/`--force`/workspace 不可移除/旧服务端提示 |
| `apps/nini-cli/tests/test_tui_completion.py` | `!cmd` 被拒 → 提示行显示 hint，cwd 不变 |
| `apps/nini-cli/tests/test_tui_sessions.py` | adapter 把 `403 root_not_allowed` 映射成 `ShellCwdRefused(hint,path)` |
| `packages/nini-client/tests/test_client.py` | `delete_workspace`、`update_session(cwd=)`、`root=` 透传、`NiniHTTPError.hint/path` |

已知既有用例的**语义修订**（R2.2 明确要求的改动，不是放宽断言）：

- `PATCH` 空 body / 两个字段都空：`422 invalid_title` → **`422 invalid_patch`**（`{"title":""}` 仍是 `invalid_title`）。
- `POST /api/pty` 越界 cwd：`403 forbidden` → **`403 root_not_allowed`**（body 多 `hint`/`path`；WS 帧同步）。

## 8. 已知遗留

见回报正文「R4 之后仍然没做的」。
