# T709 — 窄屏 git 浮球只在会话详情页（截图 + 判据）

任务：**Web 窄屏下 git 浮球只在「会话详情页」出现；列表页不出现；设置 / 洞察 / 搜索页也不出现；宽屏完全不变。**

## 渲染条件（唯一一行）

`apps/web/src/components/AppLayout.tsx:796`

```tsx
{(!isNarrow || (view === 'chat' && activeScreen === 'chat')) && <GitFab />}
```

**`view` 与 `activeScreen` 是两件东西，缺一不可**（上一版只判 `activeScreen` + `activeTab`，
结果 `/settings`、`/insights`、`/search` 也出了球 —— T709 续修的就是这个）：

| 名字 | 来源 | 取值 | 它**不**能单独用的原因 |
| --- | --- | --- | --- |
| `view` | 路由（`App.tsx` 的 `Shell view=…` → `AppLayout` 入参，默认 `'chat'`） | `'chat' / 'insights' / 'settings' / 'search'` | 只看它会在「对话列表那一屏」出球（`view` 仍是 `chat`） |
| `activeScreen` | 窄屏两屏栈（`lib/narrow-shell.ts` 的 `screenForView(view, narrowScreen)`） | `'list' / 'chat'` | **`screenForView()` 把 `/settings`、`/insights`、`/search` 也映射成 `chat`**（它们复用 `.chat-col`），所以只看它会让那三个整页视图漏出球 |
| `activeTab` | 底部三 tab（`effectiveTab(tab, isNarrow)`；宽屏恒为 `chat`） | `'chat' / 'entertainment' / 'creation'` | **不要再用它猜「是不是列表页」**：它只在窄屏有意义，且与「哪一屏」正交；娱乐 / 创作是列表页这一点由 `activeScreen === 'list'` 已经表达（进它们只能从列表屏点底栏） |

渲染矩阵（`isNarrow = matchMedia('(max-width: 900px)')`）：

| 表面 | 宽屏（≥901） | 窄屏（≤900） |
| --- | --- | --- |
| 会话详情（`view === 'chat'` + 对话屏） | ✅ 渲染 | ✅ 渲染 |
| 会话列表（对话 tab 的列表屏，`activeScreen === 'list'`） | ✅（桌面侧栏与详情并排，本来就在） | ❌ 不渲染 |
| 娱乐 / 创作（列表页空态） | — 不存在（`effectiveTab()` 在宽屏恒为 `chat`，空态面板不渲染） | ❌ 不渲染 |
| `/settings` | ✅ 渲染 | ❌ 不渲染 |
| `/insights` | ✅ 渲染 | ❌ 不渲染 |
| `/search` | ✅ 渲染 | ❌ 不渲染（同一条件；本轮未单独出图，settings / insights 已覆盖「非 chat 视图」这一类） |

**没动**的东西：`GitFab.tsx` 的 `if (!probe?.isRoot) return null;`（会话 cwd 必须就是仓库根）、
拖动 / 位置 / 落盘逻辑、`ContextBar` 里的 `GitChip` 胶囊、`BottomTabs`、两屏栈。

## 怎么起服务 / 怎么复现这五张图

```bash
cd /Users/jerry/nini
pnpm -C apps/web build                          # tsc --noEmit + vite build → apps/web/dist
cd apps/web
E2E_SKIP_BUILD=1 node scripts/e2e-git-fab-narrow.mjs
```

脚本自己起**临时端口**（`freePort()` + `startStaticServer({ handleRequest })`），跑完关掉。
**为什么不用 `?mock=1`**：浮球只从 `gitProbe.isRoot` 出，而 `MockTransport` 没有 `/api/git/*`
（探测 404 → 永远没球），用它做的「设置页没球」是假绿。这里起一个**同源假直连服务**
（REST + `/ws` + Bearer），唯一特殊回答是：

```http
GET /api/git/probe?session=ses_gitfab_e2e
→ { "is_git": true, "is_root": true, "root": "/tmp/nini-gitfab",
     "branch": "feat/t709-git-fab-narrow", "sha": "4f9c1ab" }
```

`is_root: true` 等价 `apps/nini-service` 的 `git_api.py` 里 `is_root = repo top == directory`。
所以探针**真的回答了「这是仓库根」**，球是被门控隐藏的，不是没探到 —— 设置 / 洞察那两条断言
同时核对「路径就是 `/settings` / `/insights`」与「probe 次数没变」，排除假绿。
`/api/info` 的 capabilities 里给了 `insights.context`，洞察入口（`session-insights-link`）才会出现，
全程用**应用内导航**（⚙ / 洞察入口 / 返回），不刷新页面，store 里的 `gitProbe` 一直是
`is_root: true`。

## 视口与判据

| 图 | 视口 | 这张图证明什么 |
| --- | --- | --- |
| `01-narrow-390-list-no-fab.png` | 390×844，DPR 2，mobile | 窄屏**列表页**：会话行 + 顶栏（`● nini-gitfab-e2e`、`⋯`、`⚙`）+ 底部三 tab，**没有球**（`[data-testid="git-fab"]` 数量 = 0；同一会话的 `is_root` 是 true，被门控） |
| `02-narrow-390-detail-fab.png` | 390×844，DPR 2，mobile | 窄屏**会话详情页**：球在，`data-branch="feat/t709-git-fab-narrow"`。390 的默认角落（`height - 44 - 140`）正好压在输入卡的动作按钮上 —— **改动前就有**的默认位置，T709 只管「渲不渲染」 |
| `03-narrow-390-settings-no-fab.png` | 390×844，DPR 2，mobile | 窄屏**设置页**（`/settings`，整页详情）：标题「设置」+ 外观 / 连接器 / 导入 / 身份 / 服务，**没有球**。旧条件（只看 `activeScreen`）在这张图上会出一个球（见下面变异自检：`count=1 path=/settings`） |
| `04-desktop-1024-fab.png` | 1024×900，DPR 1 | 宽屏对照：三栏并排、`[data-narrow]` 不存在、**球在**；输入卡上下文行里的 `⑂ feat/t709-git-fab-narrow` 胶囊也在（`GitChip` 未受影响）。球在聊天列中部是因为它沿用了 390 时那次挂载的位置（同一实例在 `/settings` 卸挂后按 390 的默认角落重挂，换到 1024 只是 `clamp`），位置逻辑没改 |
| `05-narrow-390-detail-fab-dragged.png` | 390×844，DPR 2，mobile | 同一详情页把球拖到空白处（CDP 真鼠标事件）：球清晰可读，且**拖动逻辑没坏**（位置变了、没被当成点击打开浮窗） |

## 同一脚本里的断言（33 条全过，退出码 0）

- 390 列表页：`git-fab` 数量 0；顶栏 + 底部 tab 仍在；`service.probes > 0`（探到了 `is_root`，球是被门控的）。
- 390 详情页：球在、`visible`、`data-branch` 正确；`elementFromPoint(球心)` 命中球本身（可点）。
- 返回列表：球再次消失；`/api/git/probe` 次数**不增加**。
- 390 **娱乐页**（列表页空态）：球数量 0。
- 390 **`/settings`**：球数量 0、`location.pathname === '/settings'`、probe 次数不变。
- 390 **`/insights`**：球数量 0、`location.pathname === '/insights'`。
- 1024：球在、branch 不变、`[data-narrow]` 不存在、`.sessions` 与 `.chat-col` 同时 `visible`。
- 全程 `/api/git/probe` **恰好 1 次**（1 个会话 1 次，切屏 / 切视图 / 切视口都不重探）。

## 变异自检（证明断言不是空转）

| 变异 | 命令 | 结果 |
| --- | --- | --- |
| A. 改回裸 `<GitFab />` | `node scripts/narrow-shell.test.mjs` | **exit 1** — `✖ the git ball is a detail-page control on narrow screens (T709)`，`pass 20 / fail 1`；还原后 **exit 0** — `pass 21 / fail 0` |
| B. 改回旧条件 `(!isNarrow \|\| (activeScreen === 'chat' && activeTab === 'chat'))` | `node scripts/e2e-git-fab-narrow.mjs` | **exit 1** — `31 passed, 2 failed`：`FAIL 390 设置页（/settings）：没有球 — count=1 path=/settings`、`FAIL 390 洞察页（/insights）：没有球 — count=1 path=/insights`；还原后 **exit 0** — `33 passed, 0 failed` |

## 命令行结果

| 命令 | 结果 |
| --- | --- |
| `cd apps/web && npm test`（上一轮 T709 收口时） | exit 0 — `tests=972 pass=972 fail=0` |
| `cd apps/web && npm test`（本轮） | exit 0 — `tests=972 pass=972 fail=0`（本轮改的是同一条测试的断言，未新增用例） |
| `cd apps/web && npx tsc --noEmit` | exit 0 |
| `E2E_SKIP_BUILD=1 node scripts/e2e-git-fab-narrow.mjs`（上一轮） | exit 0 — `21 passed, 0 failed` |
| `E2E_SKIP_BUILD=1 node scripts/e2e-git-fab-narrow.mjs`（本轮） | exit 0 — `33 passed, 0 failed` |

## 已知问题（不属本次范围）

- 390 宽浮球的**默认角落**（`defaultPos()`：`height - 44 - 140`）落在输入卡动作按钮上（见 `02-…png`），
  改动前就是这样。建议另开卡：窄屏默认角落让开输入卡。
- 窄屏详情页开着 git 浮窗回列表：球被门控不渲染，浮窗（`GitPanel`，布局层）仍开着，但它自己有
  `[data-testid="git-close"]` 关得掉；再进详情球带 `is-open` 状态回来。要不要「回列表自动关浮窗」是
  产品取舍，本次没做。

## 参考

- 源码级断言：`apps/web/scripts/narrow-shell.test.mjs` → `the git ball is a detail-page control on narrow screens (T709)`。
- 两屏栈与 `screenForView()`：`apps/web/src/lib/narrow-shell.ts`、`apps/web/scripts/narrow-shell.test.mjs`。
- 窄屏外壳 e2e（T661）：`apps/web/scripts/narrow-shell.e2e.mjs`。
- 探测与 `isRoot`：`apps/web/scripts/git-probe.test.mjs`、`apps/web/scripts/git-panel.test.mjs`。
