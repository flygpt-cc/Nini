# macOS — 直发 DMG vs Mac App Store

> 结论先行：**走 Developer ID + 公证的 DMG 直发，不上 Mac App Store。**
> 原因不是「麻烦」，而是 **App Sandbox 会直接掐死本产品的核心行为**（见 §2）。

---

## 1. 两条路线对比

| 维度 | 直发 DMG（Developer ID + 公证） | Mac App Store |
| --- | --- | --- |
| 分发 | 官网下载 / 任意渠道 | 仅 App Store |
| 沙盒 | 不强制 | **强制 App Sandbox** |
| 拉起本地守护进程 | 允许（`Process`/`Command`） | **禁止**（无法 exec 外部可执行文件） |
| 读写 `~/.nini` | 允许 | 禁止（只能写容器内） |
| 开机自启 LaunchAgent | 允许 | 受限（SMAppService，且不能拉起外部 daemon） |
| 审核 | Apple 公证（自动化，分钟级） | 人工审核 + 沙盒规则 |
| 更新 | 自行分发（当前无自动更新） | App Store 更新 |
| 收费/内购 | 自行处理 | 可接 IAP（本产品无内购） |
| 适用性 | **适合** | **不适合 V1** |

---

## 2. 为什么 Mac App Store 沙盒会阻止本地守护进程

`apps/desktop` 的定位是**外壳**，它不内嵌 daemon，而是：

1. 探测 `127.0.0.1:4096` 上是否已有 `nini-service`；
2. token 不匹配或未运行时，执行 `nini serve --detach`（缺失时 `uv run nini serve --detach`）；
3. 读取 `~/.nini/token`、写 `~/.nini/service.pid`、读 `~/.nini/logs/service.log`；
4. 通过 `autostart` 写 LaunchAgent 实现开机自启。

代码位置：`apps/desktop/src-tauri/src/service.rs`、`src/tray.rs`、`src/state.rs`。

在 App Sandbox 下，这四步全部不成立：

| 行为 | 沙盒限制 | 后果 |
| --- | --- | --- |
| `Command::new("nini")` / `uv` | 不能执行沙盒外的可执行文件，也不能 fork 任意子进程 | 「启动本地服务」按钮失效 |
| 访问 `~/.nini` | 只能访问容器 `~/Library/Containers/app.nini.desktop/Data` | 读不到用户已有 token / 会话 / 工作区 |
| 绑定 `127.0.0.1:4096` | 需 `com.apple.security.network.server`，且 daemon 仍是被 exec 的外部进程 | 即使给 entitlement，也起不来 daemon |
| LaunchAgent 自启 | 沙盒 App 不能用任意 LaunchAgent 拉起外部程序 | 开机自启失效 |
| 任意 workspace 路径 | 需用户逐个授予 security-scoped bookmark | 首次使用门槛极高 |

要满足 MAS，必须把 Python runtime + daemon 整个嵌进 App、把状态迁进容器、重做文件授权与自启——这是一次**架构级改造**，不是打包问题。V1 明确不做。

> 因此：**不要提交 Mac App Store**；如果未来要做，先由 `arch-designer` 出方案，再评估。

---

## 3. 直发 DMG 的构建

### 3.1 前置

- Apple Developer Program 的 **Developer ID Application** 证书（不是 “Apple Distribution”）。
- App Store Connect API Key（推荐）或 App 专用密码，用于 `notarytool`。
- Xcode Command Line Tools。
- Rust 双目标：
  ```bash
  rustup target add aarch64-apple-darwin x86_64-apple-darwin
  ```

### 3.2 构建 universal

```bash
cd ~/nini
pnpm install --frozen-lockfile
pnpm -C apps/web build

cd apps/desktop
pnpm tauri build --target universal-apple-darwin --bundles app,dmg
```

产物：
- `apps/desktop/src-tauri/target/universal-apple-darwin/release/bundle/macos/Nini.app`
- `apps/desktop/src-tauri/target/universal-apple-darwin/release/bundle/dmg/Nini_<version>_universal.dmg`

校验架构：
```bash
lipo -info ".../Nini.app/Contents/MacOS/nini"
# 期望：x86_64 arm64
```

> 当前 `DEPLOYMENT.md` 只写了 `--bundles dmg`（默认本机架构，通常只有 arm64）。上架前必须改成 universal，否则 Intel Mac 用户无法运行。

### 3.3 Info.plist 必补项

`apps/desktop/src-tauri/Info.plist` 目前只有 URL scheme 与版权。发布前补：

```xml
<key>NSLocalNetworkUsageDescription</key>
<string>Nini connects to the Nini daemon on your local network.</string>
<key>NSHumanReadableCopyright</key>
<string>Copyright © 2026 TODO(主体). All rights reserved.</string>
<key>LSMinimumSystemVersion</key>
<string>11.0</string>
```

- macOS 15 (Sequoia) 起，访问局域网会弹「本地网络」权限；缺 `NSLocalNetworkUsageDescription` 会被静默拒绝或直接崩溃。
- 本地通知会弹系统授权，属于正常行为，无需额外 entitlement。

---

## 4. 签名、公证、装订（可直接照抄）

> 关键原则：**从内到外逐层签名**，不要依赖 `--deep`（Apple 已不推荐，且会漏签嵌套组件）。

```bash
APP="apps/desktop/src-tauri/target/universal-apple-darwin/release/bundle/macos/Nini.app"
DMG="apps/desktop/src-tauri/target/universal-apple-darwin/release/bundle/dmg/Nini_0.2.0_universal.dmg"
IDENTITY="Developer ID Application: TODO(主体) (TEAMID1234)"

# 1) 逐层签名（对 .app 内所有 Mach-O 与 bundle）
#    先签嵌套的 frameworks/helpers，再签 .app 本体
find "$APP/Contents" -type f \( -perm -111 -o -name "*.dylib" \) -print0 \
  | xargs -0 -I{} codesign --force --options runtime --timestamp --sign "$IDENTITY" "{}"

codesign --force --options runtime --timestamp --sign "$IDENTITY" "$APP"

# 2) 校验签名
codesign --verify --strict --verbose=2 "$APP"
codesign -dvvv "$APP" 2>&1 | grep -E "Authority|TeamIdentifier|Runtime"

# 3) 打 DMG（若 tauri 已产出可跳过），并对 DMG 签名
codesign --force --timestamp --sign "$IDENTITY" "$DMG"

# 4) 公证（等待结果）
xcrun notarytool submit "$DMG" \
  --key ~/.appstoreconnect/AuthKey_XXXXXXXXXX.p8 \
  --key-id XXXXXXXXXX \
  --issuer 00000000-0000-0000-0000-000000000000 \
  --wait

# 5) 若失败，拉日志定位
xcrun notarytool log <submission-id> \
  --key ~/.appstoreconnect/AuthKey_XXXXXXXXXX.p8 \
  --key-id XXXXXXXXXX --issuer 00000000-0000-0000-0000-000000000000

# 6) 装订票据（先 app 后 dmg）
xcrun stapler staple "$APP"
xcrun stapler staple "$DMG"
xcrun stapler validate "$DMG"
```

> 顺序建议：先签 `.app` → 公证 `.app`（可选）→ 装订 `.app` → 制作/签名 DMG → 公证 DMG → 装订 DMG。
> 只公证 DMG 也可以，但装订到 `.app` 能让用户拖出来后仍保留票据。

---

## 5. Gatekeeper 验证（发版前必做）

在**一台没装过开发证书的干净 Mac**上：

```bash
# 1) 安装包评估
spctl -a -vvv --type install Nini_0.2.0_universal.dmg
# 期望：accepted / source=Notarized Developer ID

# 2) 可执行评估
spctl -a -vvv --type exec /Applications/Nini.app
# 期望：accepted

# 3) 票据
xcrun stapler validate /Applications/Nini.app

# 4) 隔离属性模拟（从浏览器下载后）
xattr -l /Applications/Nini.app | grep quarantine
# 正常应从 DMG 安装后仍可双击启动，不出现“无法验证开发者”
```

补充检查：
- 首次启动是否弹「本地网络」权限，拒绝后是否有可读的错误提示。
- 托盘菜单、通知、`Cmd+Shift+N`、`nini://pair?...`、多窗口是否正常。
- 退出 App 后 daemon 是否仍在运行（预期：在，daemon 独立）；托盘「停止」是否生效。

---

## 6. 分发页与更新

官网 `https://nini.example.com/download/macos` 至少给出：

| 项 | 内容 |
| --- | --- |
| 版本 | `0.2.0 (build N)` |
| 架构 | Universal (Apple Silicon + Intel) |
| 系统要求 | macOS 11.0+ |
| 下载 | `Nini_0.2.0_universal.dmg` |
| 校验 | `SHA-256: <填写>` |
| 安装 | 打开 DMG → 拖入 Applications → 首次启动允许「本地网络」 |
| 卸载 | 退出 App，删除 `/Applications/Nini.app`；如需彻底清理，删除 `~/.nini` 与 `~/Library/Application Support/app.nini.desktop` |
| 更新 | 当前**无自动更新**：下载新 DMG 覆盖安装；数据在 `~/.nini`，不会丢 |

生成校验和：
```bash
shasum -a 256 Nini_0.2.0_universal.dmg
```

> 不要在下载页宣称「已通过 Apple 审核」；公证 ≠ 审核。可写「Notarized by Apple」，并说明这是恶意软件扫描，不是功能背书。

---

## 7. 已知限制（如实写进 release notes）

- 未开启自动更新；升级靠手动下载。
- 通知点击只能激活 App，无法精确回调到某条通知（`tauri-plugin-notification` 限制）。
- `nini://` scheme 仅在从 `.app` 启动时注册；`tauri dev` 下需手动 `open`。
- 打包内嵌的是编译期前端资源，改 Web 必须重新 `tauri build`。
- 停止服务优先 `nini stop`；CLI 暂无该子命令时回退 `service.pid` + SIGTERM/SIGKILL；无 pid 文件但占用端口的外部进程一律不动。
- 若用户把 service 绑到 `0.0.0.0`，同网段且拿到 token 的人可读写工作区——App 不应默认这样做。

---

## 8. macOS 发布检查清单（摘要）

- [ ] Developer ID Application 证书就绪。
- [ ] universal 构建，`lipo -info` 含 x86_64 + arm64。
- [ ] `Info.plist` 补 `NSLocalNetworkUsageDescription` 与版权。
- [ ] 逐层 `codesign --options runtime --timestamp`。
- [ ] `notarytool submit --wait` 成功。
- [ ] `stapler staple` + `stapler validate` 成功。
- [ ] 干净机器 `spctl -a -vvv -t install` accepted。
- [ ] 下载页 + SHA-256 + 卸载说明。
- [ ] release notes 写明无自动更新与已知限制。
