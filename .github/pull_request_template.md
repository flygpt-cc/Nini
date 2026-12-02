<!--
Thanks for the PR. Fill every section; "ran locally" without a command/output is not evidence.
Protocol changes must update packages/nini-protocol + schema + SDK/types + contract docs in the same PR.
-->

## 变更摘要

<!-- What changed, why, and what a reviewer should focus on. Link the issue if any. -->

-

## 影响端

<!-- Tick every end whose code, types, behavior, or docs changed. -->

- [ ] CLI（`apps/nini-cli` / `nini`）
- [ ] TUI（`apps/nini-cli` 全屏界面）
- [ ] Web 控制台（`apps/web`）
- [ ] iOS（`apps/mobile`）
- [ ] Android（`apps/mobile`）
- [ ] macOS 桌面（`apps/desktop`）
- [ ] nini-service（`apps/nini-service`）
- [ ] nini-relay（`apps/nini-relay`）
- [ ] nini-core / protocol / SDK（`packages/*`）
- [ ] 仅文档 / CI / 构建（无运行时行为）

## 测试证据

<!-- Paste the exact commands and their real output/exit codes. Do not write "tested locally". -->

```text
$ make lint
...

$ make test
...

$ make e2e        # or explain why it does not apply and give the substitute evidence
...
```

- [ ] `make lint` 通过
- [ ] `make test` 通过
- [ ] `make e2e` 通过（跨端 / relay / 协议改动必须；其他改动说明为何不适用）
- [ ] 如改动 CLI/TUI：已在下方附 `nini` 行为说明（命令、关键输出、退出码）

### CLI / TUI 行为说明（改 CLI/TUI 必填）

```text
$ nini <command> <args>
<key stdout/stderr>
exit code: <0/2/...>
```

## 协议 / 迁移影响

<!-- Tick one and describe. Additive changes still need the schema + all type mirrors updated. -->

- [ ] 无协议变更
- [ ] 仅新增字段/事件（旧端可忽略；未升 `PROTOCOL_VERSION`）
- [ ] 破坏性变更（已升 `PROTOCOL_VERSION`，并写明旧 service + 新客户端 / 新 service + 旧客户端的表现）
- [ ] 本地数据迁移（sqlite / workspace / 配置文件），已写回滚方式

说明：

-

## 截图 / 录屏

<!-- Required for any UI change (web / mobile / desktop / TUI). Drag images into the PR body. -->

- 变更前：
- 变更后：

## 自查

- [ ] 改动文件都在本 PR 声明的范围内，没有混入无关格式化/重命名。
- [ ] 新增/修改的协议字段已同步 `packages/nini-protocol`、JSON Schema、TS SDK 与 web/mobile 类型镜像。
- [ ] 没有提交 token、配对码、密钥、`~/.nini` 数据或本机绝对路径。
- [ ] 更新了 `CHANGELOG.md` 的 `Unreleased`（用户可见变化时）。
- [ ] 相关文档（`docs/`、ADR、能力矩阵）已同步。
