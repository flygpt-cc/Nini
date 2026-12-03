# iPad 适配截图与断言（2026-12-03）

本目录是 **iPad 两栏布局**（`width >= 700pt`）的验收证据。全部截图来自 **真实 iOS 27.2 模拟器上运行的 Nini dev build**
（`apps/mobile/ios/build_sim/.../Nini.app` + Metro :8081），不是网页 mockup，也不是模板拼图。

- 布局断点：`apps/mobile/src/layout/breakpoints.ts`（`SPLIT_MIN_WIDTH = 700`）
- 侧栏：700pt 时 300pt，最宽 320pt，收起为 56pt 图标栏
- 演示内容：App 内置 demo 模式（`Try the demo`，无网络、脚本化时间线），因此截图有真实消息 / 工具卡 / 审批卡

## 文件清单

| 文件                                     | 设备 / 窗口                                    | 期望           | 实测                                                                    |
| ---------------------------------------- | ---------------------------------------------- | -------------- | ----------------------------------------------------------------------- |
| `01-ipad13-portrait-1024pt.png`          | iPad Pro 13" (M5) 竖屏，1024pt                 | 两栏           | 侧栏 300pt + 会话；状态栏 `Online · demo`                               |
| `02-ipad13-landscape-1366pt.png`         | 同机横屏，1366pt                               | 两栏           | 侧栏 320pt + 会话；旋转后仍是同一条会话、同一滚动位置                   |
| `03-ipad11-portrait-834pt.png`           | iPad Pro 11" (M5) 竖屏，834pt                  | 两栏           | 侧栏 300pt + 会话，无横向溢出                                           |
| `04-ipad13-window-375pt-single.png`      | iPad Pro 13" 窗口化，宽 **375pt**（≈屏幕 1/3） | 单列           | 无侧栏，`‹ Sessions` 返回、消息、输入框全在 375pt 内                    |
| `05-ipad13-window-850pt-two-columns.png` | 同机窗口化，把窗口拖宽到 **850pt**             | 两栏           | 侧栏回来自动出现，会话内容与滚动位置不变、`Online` 不变（**没有重连**） |
| `06-iphone18pro-440pt-single.png`        | iPhone 18 Pro 竖屏，440pt                      | 单列           | 原手机布局不变（回归）                                                  |
| `07-ipad13-landscape-keyboard.png`       | 13" 横屏 + 软件键盘                            | 输入框不被遮挡 | 键盘高约 514pt，composer 紧贴键盘上沿，列表同步收缩                     |
| `08-ipad13-sidebar-collapsed.png`        | 13" 竖屏，侧栏收起                             | 56pt 图标栏    | `⟩ / + / ▤ / ⌘ / ⏻` 五个图标，内容区自动变宽                            |
| `09-ipad13-command-palette.png`          | 13" 竖屏，`⌘K` 面板                            | 命令面板       | 搜索框自动聚焦、5 个动作（含 `⌘N` / `Esc` 提示）+ 会话跳转              |

截图分辨率：13" = 2064×2752 / 2752×2064，11" = 1668×2420，iPhone = 1320×2868。
（App Store 接受 13" 的 2064×2752 或 2048×2732；11" M5 机型的原生分辨率是 1668×2420，
`docs/store/README.md` 里写的 1668×2388 是上一代 11" 的数值，以真机为准。）

## 断点断言（AX 实测，非目测）

用 `idb ui describe-all` 读 App 的无障碍树，窗口根节点 `frame.width` 就是当前逻辑宽度：

```bash
# 375pt 窗口（1/3）
idb ui describe-all --udid <ipad13> | python3 -c "..."
#   window 375
#   '+ New'    -> False      # 侧栏不存在
#   'Files'    -> False
#   'Disconnect' -> False
#   '‹ Sessions' -> True     # 单列聊天页
#   'Message the agent…' -> True
#   max right edge 375 <= width 375   # 无横向溢出
```

```bash
# 850pt 窗口（拖宽后）
#   window 850
#   '+ New'      -> True     # 侧栏出现
#   'Disconnect' -> True
#   '‹ Sessions' -> True     # 会话仍在，未重连
#   max right edge 850 <= width 850
```

横竖屏切换（1024 ↔ 1366）后的 `Online · demo · Nini demo` 状态、会话 id、消息列表与滚动位置均未变化，
`StoreProvider` 在 Shell 之上，宽度变化只触发重渲染，不重建 socket。

## 单测

```bash
node apps/mobile/scripts/layout.test.mjs        # 10 条：断点 / 侧栏宽度 / 快捷键映射
node apps/mobile/scripts/keyboard-inset.test.mjs # 含 iPad 横屏、分屏窄窗的键盘 inset
```

- `layoutMode(699) === 'single'`、`layoutMode(700) === 'split'`
- 700…2048pt 每个宽度的 `sidebarWidth + contentWidth === width`（因此不可能横向溢出）
- iPad 横屏 docked 键盘 → inset 等于键盘全高（478pt）；浮起键盘 → 0

## 复现命令

```bash
# 1) 设备
xcrun simctl boot BAFEF7B5-D791-488D-91F6-B1D0C5A0AEE7      # iPad Pro 13" (M5)
xcrun simctl boot 0AFFB78F-7443-4746-81A3-E749EBF65BBC      # iPad Pro 11" (M5)
xcrun simctl install <udid> apps/mobile/ios/build_sim/Build/Products/Debug-iphonesimulator/Nini.app
pnpm -C apps/mobile start                                    # Metro :8081

# 2) 进 demo（无网络，出内容）
idb connect <udid>
idb ui tap "Try the demo →" --api ax --udid <udid>
idb ui tap "demo: add retry to upload" --api ax --udid <udid>

# 3) 截图
xcrun simctl io <udid> screenshot out.png
idb ui rotate LANDSCAPE_RIGHT --udid <udid>

# 4) iPadOS 26 的“分屏”= 窗口宽度：双击窗口顶部把窗口缩成浮窗，
#    再用右下角拖拽改变宽度（1/3 ≈ 375pt，两栏阈值 850pt）
idb ui multi-tap 1000 24 --count 2 --pause 0.08 --udid <udid>
idb ui swipe 936 1318 620 1310 --duration 1.5 --udid <udid>
```

> 注意：`idb ui tap/swipe` 的坐标单位是 **points**（不是像素）。13" 屏幕上 1032×1376pt。
> iPadOS 26 起没有 Split View/1/3 分屏，多任务就是“窗口化 App”，所以“分屏”证据用 375pt 窗口表达。

## 未完成 / 限制

1. **硬件 `⌘` 快捷键在 iPad 上未生效**：RN 0.88 的 iOS Fabric 不派发 `View.onKeyDown`，
   `TextInput.onKeyPress` 不带修饰键（见 `RCTTextInputComponentView.mm`），需要原生 `UIKeyCommand` 桥。
   本次交付了纯函数映射（`src/shortcuts/keys.ts`，含单测）、web/DOM 绑定与 `globalThis.NiniKeyCommands` 桥接口，
   UI 里所有动作都有可点的入口（`⌘K` chip、`+ New`、Send/Stop），实测 HID 发 `⌘K` 无反应（截图已记录）。
2. **拖拽文件插入 `@path`**：RN 0.88 iOS 没有 `onDrop` / `UIDropInteraction` 封装，本次未做；
   现有 `@` 补全（输入 `@` 触发文件搜索）仍可用。
