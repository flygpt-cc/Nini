# Nini on Windows

Nini 的桌面端（Tauri 2）支持 Windows 10/11 x64。安装包由 GitHub Actions 的
`windows-latest` 构建，产物是 NSIS `.exe` 与 MSI `.msi`。

## 安装

1. 从 GitHub Releases 下载 `desktop-windows` 产物（`.exe` 或 `.msi`）。
2. 运行安装程序。默认按当前用户安装（`nsis.installMode = currentUser`），不需要管理员权限。
3. **首次运行会出现 SmartScreen 警告**：安装包未签名，点「更多信息 → 仍要运行」。

> 消除警告需要 Windows 代码签名证书（EV 或 OV），与 macOS 公证属于同一类发行准备。

## 它需要什么

- 已安装 Nini CLI：`nini.exe` 在 `PATH`，或位于 `%USERPROFILE%\.local\bin\nini.exe`，
  或仓库内 `.venv\Scripts\nini.exe`。
- 桌面端会尝试自动启动 `nini serve --detach`；也可以在终端里手动启动。

## 数据与日志

| 内容 | 位置 |
|---|---|
| 工作区 / token / 数据库 | `%USERPROFILE%\.nini\` |
| 服务日志 | `%USERPROFILE%\.nini\logs\service.log` |
| 桌面设置 | `%USERPROFILE%\.nini\desktop-settings.json` |
| pid 文件 | `%USERPROFILE%\.nini\service.pid` |

## 托盘与自启

- 托盘菜单与 macOS 一致：打开窗口 / 服务状态 / 启动 / 停止 / 重启 / 打开日志 / 连接器 / 工作区 / 新建窗口 / 退出。
- 开机自启写入注册表 `HKCU\Software\Microsoft\Windows\CurrentVersion\Run`（由
  `tauri-plugin-autostart` 管理），可在托盘菜单里开关。
- 深链 `nini://` 在安装时写入注册表，安装后 `nini://pair?...` 可唤起应用。

## 卸载

控制面板卸载应用即可。用户数据（`%USERPROFILE%\.nini`）会保留，需要彻底清理时手动删除该目录。

## 从源码构建

```powershell
pnpm install
pnpm -C apps/web build
pnpm -C apps/desktop tauri build --bundles nsis,msi
```

需要 Rust stable 与 MSVC Build Tools（Tauri 的 Windows 前置条件）。

## 已知限制

- **未签名**：SmartScreen 警告；企业环境可能被策略拦截。
- **仅 x64**：ARM64 未验证。
- 服务停止使用 `taskkill /PID <pid> /T /F`；不会杀不属于本应用的进程。
- 文件权限（0600/0700）在 Windows 上不生效，依赖用户目录 ACL。
- Windows 上暂无电脑操控（computer-use MCP 仅为 macOS 实现）。
