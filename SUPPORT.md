# 获取支持

先查文档，再开 Issue。多数问题在下面四份文档里已有答案：

| 你想做的事 | 先看 |
| --- | --- |
| 安装、5 分钟上手、命令表 | [`README.md`](README.md) |
| 「为什么连不上 / 安全吗 / 能不能多人 / 数据在哪」 | [`docs/FAQ.md`](docs/FAQ.md) |
| CLI 子命令、TUI 键位、各端能力矩阵 | [`docs/CLI.md`](docs/CLI.md)、[`docs/TUI.md`](docs/TUI.md) |
| 部署 relay、守护 service、日志与排障 | [`docs/OPERATIONS.md`](docs/OPERATIONS.md)、[`docs/DEPLOYMENT.md`](docs/DEPLOYMENT.md) |
| 模型 / provider / cc-switch 导入 | [`docs/PROVIDERS.md`](docs/PROVIDERS.md) |
| 从 opencode 导入会话与配置 | [`docs/IMPORT_OPENCODE.md`](docs/IMPORT_OPENCODE.md) |
| 架构与设计取舍 | [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md)、[`docs/adr/`](docs/adr/) |
| 参与开发 | [`CONTRIBUTING.md`](CONTRIBUTING.md) |

---

## 提问前先跑诊断

绝大多数连接问题可以先由 `nini doctor` 定位（token / service / 协议 / relay / workspace
一屏给出）：

```bash
nini doctor
nini status
cat ~/.nini/token          # 直连 token
docker compose logs relay  # 自建 relay 时
```

把 `nini doctor` 的**完整输出**贴进 Issue（先检查有没有 token；有就脱敏）。移动端问题附
`adb logcat` / Xcode Console 的相关片段；中继问题附 relay 日志里的 `event`、`ch`、`reason`
字段。

---

## 在哪里问

- **缺陷**：用 `.github/ISSUE_TEMPLATE/bug_report.yml` 开 Issue，按模板填版本、端、复现步骤、
  期望/实际、日志、是否中继模式。
- **功能建议**：用 `.github/ISSUE_TEMPLATE/feature_request.yml`，写清问题、方案、影响端、
  是否涉及协议变更。
- **使用问题 / 讨论**：开 Issue 时选「Question」类标签，或在仓库 Discussions（若已开启）。
- **安全漏洞**：**不要公开**，按 [`SECURITY.md`](SECURITY.md) 发 `security@flygpt.cc`。
- **行为准则问题**：发 `conduct@flygpt.cc`。

---

## 我们不承诺的事

- 不提供商业 SLA、电话支持或私有部署代维。
- 不复现「只在一台机器上、没有任何日志」的问题：至少需要版本、端、复现步骤与 `nini doctor`。
- 不协助绕过你所在组织的安全策略、模型厂商条款或应用商店审核。
- 不代管你的 token、配对码、`~/.nini` 数据；请不要把它们贴进公开 Issue。

维护者会尽力在 Issue 里给出方向，但修复优先级由影响面与安全风险决定；安全报告按
`SECURITY.md` 的时限单独处理。
