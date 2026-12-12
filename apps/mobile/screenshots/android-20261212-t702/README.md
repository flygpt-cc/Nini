# T702 — Android `Alert` 3 键上限吞掉「删除会话」（结构性修复 + 设备证据）

- 日期：2026-12-12
- 设备：AVD `sdk_gphone64_arm64`（emulator-5554，Android 16 / API 36，720×1600，portrait）
- 包：`cc.flygpt.nini` **Release**，`apps/mobile/android/app/build/outputs/apk/release/app-release.apk`
  - **94,859,589 B** · sha256 `0eae38419a372e4a70872d77ca39a6be7fe75b3a29f23535521d72b22390cc6c`（本任务重编译）
  - `assets/index.android.bundle` 内 grep 到 `SessionActionSheet`(1) / `session-actions-sheet`(1) / `session-action-`(1) → 截图里的界面确实是本次代码
- 临时服务：`uv run python -m nini_service --home /tmp/t702/home --workspace /tmp/t702/ws --port 4296`
  - home 从 `/tmp/t713/home` 复制（`server_id = ec6cfa71bd7f46a092ffe6ea92270a4d`），`GET /api/info` 广告 **`sessions.pin` + `sessions.rename`** → 这正是「4 个按钮」的触发条件
  - 设备侧 `127.0.0.1:4096` 只是 `adb reverse tcp:4096 tcp:4296`；**正式 `:4096` daemon（pid 84473）全程未触碰**

## 结论：3 键时被挤掉的是第 4 个 —— 删除

React Native Android 的 `Alert` 在 JS 层就截断（`node_modules/react-native/Libraries/Alert/Alert.js:127`）：

```js
// At most three buttons (neutral, negative, positive). Ignore rest.
const validButtons = buttons ? buttons.slice(0, 3) : [{text: defaultPositiveText}];
```

旧实现（本任务修改前 `src/sessions/useSessionActions.ts`）：

| 行 | 代码 | 后果 |
| - | - | - |
| 170 | `const buttons: AlertButton[] = [{ text: t('action.cancel'), style: 'cancel' }];` | 第 1 个：取消 |
| 171–176 | `if (pinAction) buttons.push({ … t('session.pin') / t('session.unpin') … })` | 第 2 个：置顶 |
| 177–179 | `if (renameAction) buttons.push({ text: t('session.rename') … })` | 第 3 个：重命名 |
| 180 | `buttons.push({ text: t('session.delete'), style: 'destructive' … })` | **第 4 个：删除 → 被 `slice(0,3)` 丢掉** |
| 181 | `Alert.alert(title, undefined, buttons);` | 系统只画 CANCEL/PIN/RENAME |

触发条件比想象中宽：`canPin`/`canRename` 来自 `/api/info.capabilities`，而**每行 agent 的能力位读不到时按兼容规则算“有”**
（`agentCaps.hasAgentCap`：`null` ⇒ `true`），所以只要 daemon 广告了这两个能力（当前 daemon 默认就是），
菜单一定是 4 个按钮 ⇒ **删除 100% 静默消失**。只有能力位缺失（老 daemon）或只读子会话时才退化成 2–3 个按钮、删除侥幸留下。
T701 为了在真机上删掉一行，只能临时起一个 `capabilities: []` 的 stub —— 那个 workaround 就是本 bug 的现场证据。

`00-BEFORE-old-alert-no-delete.png` / `.xml` 是同一台设备、同一个 daemon、**旧包**的实测：

```
dialog texts: ['T713 skills menu', 'CANCEL', 'PIN', 'RENAME']
'DELETE' in dump: False
```

## 修法（结构性，不是调顺序）

1. **动作表抽成纯函数** `src/sessions/actions.ts`
   - `sessionActionsFor({ session, canPin, canRename, agents })` → `[置顶|取消置顶] · [重命名] · 删除`
   - 不变量 1：**删除 无条件加入**，不受 `/api/info`、不受 per-agent 位、不受任何可能加载失败的数据影响；
     能力位只决定它**前面**的入口是否存在（所以“读不到能力位”只可能变多，不可能把删除吞掉）。
   - 不变量 2：`sessionMenuRows(actions)` 只做 `map` + 末尾追加「取消」，**没有任何 slice / 上限**，
     `rows.length === actions.length + 1` 永远成立。
2. **菜单换成可滚动 `Modal` 底部菜单** `src/components/SessionActionSheet.tsx`
   - `ScrollView` 放大动作行（不再受原生按钮数约束），「取消」钉在底部（动作再多也够得到），
     删除行用 `colors.error` 上色（保留原来 `destructive` 的语义，后面仍然接同一个「永久删除」确认框）。
   - 每行 `testID`（`session-action-pin|unpin|rename|delete|cancel`）+ `accessibilityRole="button"`，
     所以 `uiautomator dump` 里每行都是 `clickable="true"` 的真节点（见下）。
3. **两个平台的菜单都吃同一份列表**（`useSessionActions.ts`）：iOS 仍是系统 `ActionSheetIOS`（原生会滚动，没有 3 键限制），
   Android 走自家 sheet。再也不是「手搓 buttons 数组」。

**为什么不会复发**：将来加第 4、第 5 个动作，`sessionActionsFor` 多 push 一条、sheet 多渲染一行，
没有任何一处把「动作数量」映射成「原生按钮数量」。单测用 5 条合成动作断言 `sessionMenuRows` 返回 6 行（全部渲染 + 取消）。

## 场景与证据

| 步骤 | 动作 | 截图 | 同屏断言（`uiautomator dump`） |
| - | - | - | - |
| 0 复现（旧包） | ⋯ → 旧 `Alert` | `00-BEFORE-old-alert-no-delete.png` | 只有 `CANCEL / PIN / RENAME`，**`DELETE` 不在 dump 里** |
| 1 新菜单（⋯） | ⋯（`session-actions-<id>`） | `01-AFTER-sheet-all-actions.png` | 4 行全在：`Pin` / `Rename` / `Delete session`（红）/ `Cancel` |
| 2 删除可见可点 | 点 `Delete session` | `02-AFTER-delete-confirm-reachable.png` | 弹出确认框：「Delete the session “…”?」+ `DELETE FOREVER` |
| 3 长按也进同一个菜单 | 在行上长按 800ms | `03-AFTER-longpress-sheet.png` | 行集合与步骤 1 完全一致（同一份动作表） |
| 4 真删一条 | 新建靶子会话 `T702 temp delete target` → 菜单 → 删除 → `DELETE FOREVER` | `04-AFTER-delete-confirm-temp-session.png`、`05-AFTER-deleted-row-gone.png` | 行消失；`GET /api/sessions/<id>` → **404**；列表只剩原会话 |
| 5 重命名仍可用 | ⋯ → `Rename` → 追加 `T702-renamed` → 回车提交 | `06-AFTER-rename-sheet-opens.png`、`07-AFTER-rename-applied.png` | 行标题变 `…T702-renamed`；daemon `PATCH … 200`；`updated_at` 未变 |
| 6 置顶仍可用 | ⋯ → `Pin` | `08-AFTER-pin-still-works.png` | 行进 `Pinned ★` 组、行内 `★ Pinned`；daemon `POST …/pin 200` |

### `uiautomator dump` 片段（步骤 1，`01-AFTER-sheet-all-actions.xml`）

```
session-actions-sheet    clickable=false  bounds=[0,1029][720,1600]
session-actions-title    text='T713 skills menu'          bounds=[32,1078][688,1111]
session-action-pin       desc='Pin'            clickable=true bounds=[16,1127][704,1223]
session-action-rename    desc='Rename'         clickable=true bounds=[16,1223][704,1319]
session-action-delete    desc='Delete session' clickable=true bounds=[16,1319][704,1415]
session-action-cancel    desc='Cancel'         clickable=true bounds=[16,1432][704,1528]
```

删除行 `clickable="true"`、bounds 高 96px（中心 y≈1367），点击后落到确认框（步骤 2/4 实测删成功）。

### daemon 侧（`/tmp/t702-daemon.log`，临时 4296）

```
POST   /api/sessions                                  201 Created   （建靶子）
DELETE /api/sessions/ses_001a268272f9f77a15113        200 OK        （步骤 4）
PATCH  /api/sessions/ses_001a26669c8c77915828c        200 OK        （步骤 5）
POST   /api/sessions/ses_001a26669c8c77915828c/pin    200 OK        （步骤 6）
```

## 判据（给回归/复验直接用）

1. 连上广告 `sessions.pin`+`sessions.rename` 的 daemon，长按或点 `⋯` → dump 里必须同时有
   `session-action-delete`（`clickable="true"`）与 `session-action-cancel`；旧包在这里 `DELETE` 是 0 次出现。
2. 点 `session-action-delete` → 必须出现 `DELETE FOREVER` 确认框（不是直接删）。
3. `Pin`/`Rename` 行仍在，点了分别得到 `POST /pin`、`PATCH /api/sessions/<id>` 的 200。
4. 能力位缺失（`capabilities: []` 的 stub、或 per-agent map 缺失）时，菜单退化为 `Delete session` + `Cancel` 两行，
   **删除仍在**（`scripts/session-actions.test.mjs` 的矩阵覆盖，设备侧见 T701 的 stub 场景）。

## 取证限制

- 本机 AVD 是竖屏 720×1600 且 App 竖屏锁定，`SessionsSidebar`（iPad / width ≥ 700）分支**没能在设备上点到**；
  该分支渲染的是同一个组件（`components/SessionsSidebar.tsx` 里同样的 `<SessionActionSheet>`），
  由 `scripts/session-actions.test.mjs` 的 wiring 断言守住（两个布局都挂载、都吃 `actionSheet.actions`）。
- 改名那一步在模拟器上必须用软键盘回车提交：`Save` 在键盘弹起时首次点击会被 RN 的 Modal 吃掉（旧行为，与本任务无关，T701 同样用回车/收键盘完成）。

## 收尾

`pm clear cc.flygpt.nini`、`adb reverse --remove-all`、停掉 4296 临时 daemon、恢复 `user_rotation`；
正式 `:4096` daemon 未动（`git` 也未提交，按任务要求不 commit / 不建分支）。
