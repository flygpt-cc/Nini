# T708 — 窄屏隐藏会话列表底部状态条（截图 + 判据）

任务：**Web 窄屏下把会话列表底部那条状态条整条隐藏；宽屏完全不变。**

- 状态条 DOM：`apps/web/src/components/SessionList.tsx` 的 `<footer className="session-footer">`
  （内容 `[同步小圆点] 项目 · ● 已连接 · 模型`）—— **没删**，只是窄屏 `display: none`。
- 规则：`apps/web/src/index.css` 的 `@media (max-width: 900px)` 里
  `.shell[data-narrow] .session-footer { display: none; }`（宽屏那条 base 规则仍是 `display: flex`）。

## 怎么起服务 / 怎么复现这三张图

这套图由 `apps/web/scripts/narrow-session-footer.e2e.mjs` 产出；它自己起**临时端口**
（`net.listen(0)` 选一个空闲端口，`http.Server` 静态托管 `apps/web/dist`），跑完就关，
不占用任何已在跑的服务：

```bash
cd /Users/jerry/nini
pnpm -C apps/web build                       # tsc --noEmit + vite build → apps/web/dist
cd apps/web
E2E_SKIP_BUILD=1 node scripts/narrow-session-footer.e2e.mjs
```

脚本做的事（等价的手工复现）：headless Chrome + CDP，打开 `http://127.0.0.1:<临时端口>/?mock=1`
（`?mock=1` 是前端自带的 mock transport，不需要任何后端），用
`Emulation.setDeviceMetricsOverride` 切视口，`Date` 固定到 `2026-12-12T09:30Z`
（否则行尾的「17:29」这类相对时间每次都变）。

窄屏落地是**对话屏**（T661 两屏栈），脚本先点一次 `‹ 会话`（`data-testid="chat-back"`）
进列表屏再截图；桌面直接落地三栏。

## 视口与判据

| 图 | 视口 | 这张图证明什么 |
| --- | --- | --- |
| `narrow-390-sessions.png` | 390×844，DPR 2，mobile | ≤900 窄屏：列表底边**直接贴住底部三 tab**，中间**没有**那条 `项目 · ● 已连接 · 模型` 状态条；顶栏仍有 `StatusPill`（● + 连接名 `nini-mock`），状态信息没丢 |
| `narrow-768-sessions.png` | 768×1024，DPR 2，mobile | 同一个断点的宽一点的窄屏（平板竖屏）：状态条同样整条消失，列表底边贴住底部 tab；证明不是只在 390 一个宽度上生效 |
| `desktop-1024-sessions.png` | 1024×768，DPR 1 | 宽屏对照：左栏底部那条状态条**还在**（`nini-app ● 已连接 echo`，34px、贴列表底边），三栏布局一格未动 —— 新规则没有误伤 ≥901 |

配套断言（同一脚本，18 条全过，退出码 0）里与上图一一对应的关键项：

- 窄屏 390 / 768：`.session-footer` 的**计算样式** `display === 'none'`，`getBoundingClientRect()`
  为 0×0（不是 `visibility` / `opacity` 的障眼法）；文案仍在 DOM 里（只隐藏不删）；
  `.sessions` 底边 = `.bottom-tabs` 上沿（±1px）；
- 窄屏 390 / 768：`.session-narrow-sync`（T656 那个 6px 脉冲点的窄屏副本）`position: absolute`，
  定位盒高度 = `.session-scroll` 的 `clientHeight`（overlay 不参与布局、不改 `scrollHeight`）；
  滚到底时最后一行完整落在滚动区内（状态条让出的 34px 真的还给了列表）；
- 桌面 1024：`.session-footer` 仍 `display: flex`、可见、约 34px、贴列表底边、文案含「已连接」；
  `.session-narrow-sync` 在桌面是 `display: none`；`.bottom-tabs` 仍是 `display: none`。

> 图里看不到「加载更多」的小圆点是对的：它只在 `loadingMore` 为真时脉冲（idle 时 `opacity: 0`），
> 截图是静止的 idle 帧。

## 参考

- 单测（源码 / CSS 契约）：`apps/web/scripts/narrow-shell.test.mjs` → `CSS T708: …` 两条。
- 窄屏「加载更多」反馈的原始设计（footer 固定槽位小圆点）：`scripts/session-list-loading.test.mjs`（T656）。
- 断言里用到的窄屏外壳与 `data-narrow`：`apps/web/scripts/narrow-shell.e2e.mjs`（T661）。
