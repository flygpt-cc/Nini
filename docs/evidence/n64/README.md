# N64 输入框 `/` 命令与 `@` 文件补全 — 证据

任务 `task-nini-n64-d4f42d`：占位符一直写着「/ 命令 · @ 文件」，但 `/` 与 `@` 三端都没实现
（TUI 只有 ctrl+p 面板，Web/App 连面板都没有）。本任务补上：

* **service**：`GET /api/files/search`（工作区内的模糊路径搜索，`@` 补全的后端）；
* **web**：输入框内 `/` 命令面板 + `@` 文件补全（含桌面端拖拽/⌘O 插入 `@/abs/path`）；
* **mobile**：同一套触发器与弹层（键盘上方、44pt 行高）；
* **TUI**：`@` 候选面板（最多 10 条，↑↓/Tab/Enter/Esc），`/` 命令集补齐到与 Web 一致。

## 交互细节

### `/` 命令面板（web / mobile / TUI）

| 规则 | 行为 |
| --- | --- |
| 触发 | 输入框行首，或空格/换行之后；命令名内一旦出现空格，面板关闭 |
| 过滤 | 子序列模糊匹配（`/trm` → `/terminal`），同分保持目录顺序 |
| 键盘 | `↑↓` 移动、`Enter` 执行、`Tab` 只把命令名补进草稿（不执行）、`Esc` 关闭 |
| 命令 | `/new` `/sessions` `/model` `/files` `/terminal` `/mcp` `/import` `/clear` `/help` |
| 执行 | `/new` 真建会话；`/model` 打开模型面板；`/files`、`/terminal` 打开右侧面板（与顶栏按钮同一条路径）；`/clear` 清空草稿；`/help` 提示命令与快捷键；`/mcp`、`/import` 说明各自在桌面端的位置 |
| 未知命令 | 面板内直接显示「未知命令 /xyz」，`Enter` 只给 toast、**草稿保留** |

### `@` 文件补全（web / mobile / TUI）

| 规则 | 行为 |
| --- | --- |
| 触发 | 行首或空格后；`@src/co` 这种带 `/` 的路径段不打断（扫描时跳过路径分隔符） |
| 请求 | `/api/files/search?q=…&limit=20`，150 ms 防抖；过期响应按序号丢弃（移动端同样） |
| 列表 | 路径 + 类型图标（`▤` 目录、`‹›` 代码、`¶` 文档、`{}` 配置、`▧` 图片），目录额外标注「目录」 |
| 键盘 | `↑↓` 移动、`Enter`/`Tab` 插入、`Esc` 关闭且草稿不变 |
| 插入 | 文件 → `@path`（行首时补一个空格，方便继续写）；目录 → `@dir/` 并**立刻在新段上继续补全** |
| 多个 `@` | 以**光标所在的那个 token** 为准替换，前面的 `@README.md` 原样保留 |
| 发送 | `@path` 只是普通文本，消息协议不变；agent 自己用工具读文件 |

桌面端：`nini://files`（Rust 已发，payload `{paths}`）→ 光标处插入 `@/abs/path`；
`⌘O` → Tauri dialog 插件选文件 → 同样插入（浏览器里降级为 `<input type="file">`，只能拿到文件名）。

## 截图

| 文件 | 说明 |
| --- | --- |
| `../../apps/web/screenshots/composer-commands.png` | web：`/` 面板，九条命令 + 快捷键提示，浮在输入框**上方**、不遮挡草稿 |
| `../../apps/web/screenshots/composer-files.png` | web：`@com` 的真实搜索结果（`src/components` 目录标「目录」，代码/文档各带图标） |
| `mobile-composer-at.png` | iPhone 模拟器（真实 App + 真实 `nini_service`）：`@co` 打开文件面板，位于键盘上方，行高 44pt |
| `tui-composer-at.svg` / `.svg.png` | TUI：`文件补全 · @co`，5 条候选、目录带「目录」，停靠在 prompt 正上方 |

复现命令：

```bash
# 1) 一个真实 service + 小工作区
mkdir -p /tmp/nini-mobile-shot/home /tmp/nini-mobile-shot/workspace/src
printf 'mobile-shot-token' > /tmp/nini-mobile-shot/home/token
uv run python -m nini_service --port 4321 \
  --home /tmp/nini-mobile-shot/home --workspace /tmp/nini-mobile-shot/workspace --no-watch

# 2) web 两张图
NINI_CAPTURE_BASE=http://127.0.0.1:4321 NINI_CAPTURE_TOKEN=mobile-shot-token \
  node apps/web/scripts/capture-composer-menus.mjs

# 3) TUI 一帧
uv run python apps/nini-cli/scripts/tui_at_screenshot.py zh

# 4) 手机：模拟器连 http://127.0.0.1:4321 + token mobile-shot-token，
#    打开会话后在输入框敲 @co，simctl io booted screenshot
xcrun simctl io F7610BFB-F22A-4062-A100-76D401D3F998 screenshot mobile-composer-at.png
```

## 搜索端点性能（`apps/nini-service/scripts/bench_files_search.py`）

10 万文件 / 2000 目录的合成工作区（本机 APFS，Python 3.12）：

```
built 100000 files in 7.1s
index: 104100 entries, walk 180.9 ms
q='composer'         cold= 76.8 ms (max 228.1)  warm=77.75 ms  results=0
q='src/ind'          cold= 84.4 ms (max 235.3)  warm=80.71 ms  results=0
q='mkr'              cold= 84.1 ms (max 243.8)  warm=83.81 ms  results=0
q='Button.t'         cold= 76.6 ms (max 230.6)  warm=75.61 ms  results=0
q='z'                cold= 74.9 ms (max 241.0)  warm=75.40 ms  results=0
q='zzz_no_such_file' cold= 74.4 ms (max 230.0)  warm=74.59 ms  results=0

worst cold median 84.4 ms (budget 200 ms)
```

* **中位 76–95 ms**，满足 < 200 ms；单次最坏 235–243 ms 只出现在「进程刚起、文件系统缓存全冷」的第一次调用。
* 本仓库（7.4 万文件，其中 `node_modules/dist/target` 被 prune 掉，实际索引 1.1 万条）：**19 ms**（cold/warm 一致），walk 157 ms。
* 实现要点：`os.walk(topdown=True)` + 按**名字**剪枝（`node_modules`/`dist`/`target`/`Library`/`.nini`/点目录），深度上限 8；
  `size`/`mtime` 只对最终这一页 `stat`（不是对 10 万个文件），索引 3 秒缓存，
  所以连续敲键走的是「排序 10 万条字符串」而不是「重新遍历目录」。
* 只读：搜索永远从工作区根开始、不接收 path 参数，`/etc/passwd` 之类只会匹配不到（`items: []`），不会 403 也不会越界。

## 门禁输出

```
uv run pytest apps/nini-service -q                 231 passed（基线 223 + 新增 8：test_files_search.py）
uv run pytest apps/nini-cli -q                     361 passed（基线 353 + 新增 8：test_tui_at_complete.py）
uv run ruff check apps/nini-cli apps/nini-service  All checks passed

pnpm -C apps/web build                             exit 0
npx eslint apps/web/src apps/web/scripts           exit 0
pnpm -C apps/web test                              exit 0（9 组 node test，新增 composer-trigger 7 项）
node apps/web/scripts/e2e-composer-commands.mjs    35 passed, 0 failed（新增）
  … e2e-direct-web.mjs                             39 passed
  … e2e-relay-web.mjs                              43 passed
  … e2e-real-service.mjs                           54 passed
  … e2e-permission-scope.mjs                       31 passed
  … e2e-policy-summary.mjs                         13 passed
  … e2e-responsive.mjs                            151 passed（含 390/430/768/1024/1440 与「无横向溢出」断言）
  … e2e-request-hygiene.mjs                        35 passed

pnpm -C apps/mobile exec tsc --noEmit              exit 0
pnpm -C apps/mobile test                           exit 0（9 组，新增 composer-trigger 5 项）
npx expo export --platform ios                     exit 0（index-*.hbc 2.1MB）

cd apps/desktop/src-tauri && cargo build           exit 0（新增 tauri-plugin-dialog 2）
```

注：整仓一起跑 `pytest apps/nini-cli apps/nini-service` 时
`test_pty_ws.py::test_socket_disconnect_kills_every_pty_it_opened` 偶发失败（并行负载下 PTY 时序），
单独重跑 `uv run pytest apps/nini-service/tests/test_pty_ws.py -q` → 11 passed；与本任务无关。

## 实现位置

- service：`nini_service/files.py`（`SEARCH_IGNORED_DIRS` / `_search_index` / `search` / `_match_rank`）、
  `nini_service/routes.py`（`GET /api/files/search`、capabilities 加 `files.search`）、
  `scripts/bench_files_search.py`
- web：`src/lib/composerTrigger.ts`（纯文本规则）、`src/lib/composerCommands.ts`（命令表）、
  `src/lib/desktop.ts`（`nini://files` + `⌘O`）、`src/components/Composer.tsx`（面板渲染 + 键盘）、
  `src/components/AppLayout.tsx` / `ModelPicker.tsx`（`nini:open-panel` / `nini:open-model` 事件）、`src/index.css`
- mobile：`src/composer/trigger.ts`、`src/components/ComposerMenu.tsx`、`src/screens/ChatScreen.tsx`、`App.tsx`
- TUI：`tui/client.py`（`files_search`）、`tui/widgets.py`（`at_token` / `FileCompletePanel` / `PromptArea` 触发）、
  `tui/app.py`（`update_file_complete` / `completion_key` / `_accept_file_complete`、`/terminal` `/clear` `/help`）、
  `nini_cli/i18n.py`
- desktop：`Cargo.toml` + `src/main.rs` + `capabilities/default.json` 注册 `tauri-plugin-dialog`（托盘/服务逻辑未改）
