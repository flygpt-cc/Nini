# N63 对话区降噪 — 证据

任务：一次任务里 `permission.resolved{by:"policy"}` 每条都占一行（截图里 12 行相同文案），
点发送还弹 toast。全端（web / mobile / CLI / TUI / desktop）改成「每回合每工具一行，实时 ×N」。

## 截图

| 文件 | 说明 |
| --- | --- |
| `../../apps/web/screenshots/policy-summary-web.png` | web：一回合 `write ×2` + `bash ×5`，两行汇总、7 张工具卡（真实工具名 + 参数摘要），无重复行；占位符已去掉 mock 文案 |
| `mobile-policy-summary.png` | 手机（iPhone 17 Pro 模拟器，真实 App + 脚本化 service）：顶部只有一行 `Auto-allowed bash ×5 (this session)`，聊天区 `write ×2` + `bash ×5` 七张工具卡 |
| `tui-policy-zh.svg` / `tui-policy-zh.svg.png` | TUI：`已按「本会话」授权自动放行 bash ×3` + `write ×1` + `edit ×1` + `… +1 类工具` |

复现命令：

```bash
node apps/web/scripts/capture-policy-summary.mjs                 # web PNG
uv run python apps/nini-cli/scripts/tui_policy_screenshot.py zh docs/evidence/n63/tui-policy-zh.svg
qlmanage -t -s 1800 -o docs/evidence/n63 docs/evidence/n63/tui-policy-zh.svg   # SVG → PNG
node apps/web/scripts/policy-demo-service.mjs 4321               # 手机截图用的脚本化 service
# 模拟器里连 http://127.0.0.1:4321 + token e2e-policy-token，打开会话后 simctl screenshot
```

## 真实 `nini run` 输出（3 次 policy 放行）

`uv run python apps/nini-cli/scripts/policy_smoke.py`（真 CLI 子进程 + 脚本化 HTTP/WS service）：

```
→ bash {"command": "true"}
  · tool done
→ bash {"command": "true"}
  · tool done
→ bash {"command": "true"}
  · tool done
三段都跑完了。
· 已按「本会话」授权自动放行 bash ×3
· 0.1s · tokens in 10 / out 5 · session ses_smoke
PASS: one line, counted 3 → · 已按「本会话」授权自动放行 bash ×3
```

`--json`（NDJSON，无人类文案）：

```
PASS: json mode → {"type": "nini.policy", "data": {"tool": "bash", "scope": "session", "count": 3}}
```

## 门禁输出

```
pnpm -C apps/web build                       exit 0
npx eslint apps/web/src                      exit 0
pnpm -C apps/web test                        exit 0（8 组 node test，policy 15 项）
pnpm -C apps/mobile exec tsc --noEmit        exit 0
pnpm -C apps/mobile test                     exit 0（8 组）
uv run pytest apps/nini-cli -q               353 passed（基线 344 + 新增 9）
uv run ruff check apps/nini-cli              All checks passed
uv run ruff format --check apps/nini-cli     本任务文件全部已格式化（其余 20 个文件为仓库既有漂移）
NINI_E2E_ALLOW_HIGH_SWAP=1 E2E_SKIP_BUILD=1 node apps/web/scripts/e2e-direct-web.mjs       39 passed
… e2e-relay-web.mjs                                                                        43 passed
… e2e-real-service.mjs                                                                     54 passed
… e2e-permission-scope.mjs                                                                 31 passed
… e2e-policy-summary.mjs（新增）                                                            13 passed
cd apps/desktop/src-tauri && cargo check     exit 0
```

## 实现位置

- web 聚合：`apps/web/src/store/events.ts`（`foldPolicyNotice`，`(session, turn=user message id, tool)` 桶，保留最近 3 次时间/scope）、`src/components/PolicySummary.tsx`、`src/components/ChatView.tsx`（放在该回合最后一条 assistant 消息之后）
- 文案：`src/lib/permissionScope.ts` `policySummaryText` / `policyScopeName`（web/mobile/CLI 同一句）
- 发送不弹 toast：`src/lib/feedback.ts` + `src/store/useStore.ts`（只有失败才 notify）
- 工具卡：`src/lib/parse.ts` `toolNameFrom`（字符串 / 对象两种形态）、`src/lib/format.ts` `toolArgSummary`
- mobile：`src/store/reducer.ts`（`turnKey` + `policyCounts`）、`src/store/permission.ts`、`src/components/ToolCard.tsx`
- CLI：`nini_cli/policy.py`（`PolicyTally` / `policy_text`）、`events.py`（`finish()` 打印汇总 / `nini.policy`）、`turn.py` 收集事件
- TUI：`tui/store.py`（`turn_key` / `policy_by_turn`）、`tui/render.py` `render_policy_summary`、`tui/widgets.py`（policy 伪 block，计数变化只重渲染该 block，不新增行）
- desktop：`cargo check` 0；`src-tauri/src/notify.rs` 只对 `permission.requested` / `message.completed` 通知，policy 不触发托盘/通知，无需改 Rust
