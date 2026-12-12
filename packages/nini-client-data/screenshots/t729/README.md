# T729 / C5 — rebuild 对 agent 行无删除权（门禁证据）

- 日期：2026-12-12
- 卡片：T729（C5，P0）——「带 agent 的行在 rebuild 里绝不被 tombstone」做成门禁
- 唯一设计依据：`/Users/jerry/skill-workstation/docs/nini/local-db/20261212-t694-agent-sessions-local-db-adr.md`
  §v2.1-1（判别式）、§9.3（rebuild 无删除权 + 优先级）、§8.5（物理主键）、§12-6（禁字面量 `'core'`）
- 本目录没有像素截图：这个缺陷的可见证据是**数据库行状态**，所以用真实测试/取证脚本输出代替（不做伪截图）。

## 判据（这轮要证明什么）

| # | 判据 | 证据文件 | 怎么复核 |
| --- | --- | --- | --- |
| 1 | 带非 core agent 的本地行不在服务端列表里时，rebuild **不写** `{deleted:1}`，降级 `local_state: 'replicas'`、`deleted` 保持 0、正文不丢 | `rebuild-before-after.log`（第 3 段 AFTER） | `node scripts/rebuild-gate.evidence.mjs` |
| 2 | **core** 行（`agent` = 目录里 core profile 的 id，不是 transport 名）不在列表里时，仍写 `{deleted:1}`（反向用例） | `rebuild-gate.test.log` 第 2 条 + `rebuild-before-after.log` 的 `ses_core_other` | `node scripts/rebuild-gate.test.mjs` |
| 3 | **目录未知 ⇒ 拒绝重建**：不传 `agentClasses` 时抛错，`enqueue` 一条都没有、`deleted` 全 0、applier 不被暂停（`mode=live`、`rebuild_epoch=0`） | `rebuild-gate.test.log` 第 3 条 | 同上 |
| 4 | `transport === null`（老 daemon）按非 core **保护**：`toAgentClasses` 把它放进 `nonCore` | `agent-classes.test.log` | `node apps/web/scripts/agent-classes.test.mjs` |
| 5 | §9.3 优先级：live 帧 > 显式 `session.deleted` > rebuild 推断；rebuild 之后再来一帧 live，行回到 `deleted=0` | `rebuild-gate.test.log` 第 5 条 | `node scripts/rebuild-gate.test.mjs` |

## 「先红后绿」的证据（反向用例不是摆设）

- `rebuild-gate.on-head.red.log`：同一份测试跑在 **HEAD `2003e192` 未实现**的源码上 → 6 条里 5 条红（含判据 1、3、5），
  只有「core 行照旧删」是绿的 —— 因为 HEAD 对**所有**行都 tombstone，这条用例此时是被顺带满足的。
- `rebuild-gate.naive-overprotect.red.log`：在 HEAD 上打一个**诱人的错误修法**（凡是 `doc.agent` 非空就保护，
  等价于 `doc.agent !== 'core'` 那一类写法）→ **反向用例红**、判据 3 也红。
  这证明「core 行照旧删」这条确实能抓出过度保护（会把用户删掉的 core 会话永久复活）。
- 实现后（`rebuild-gate.test.log`）：6/6 绿。

## 实际输出摘录（`rebuild-before-after.log`）

```
BEFORE — after the explicit session.deleted (seq 8)
  ses_agent           nini         0        -            agent transcript
  ses_core_deleted    nini-core    1        -            core transcript
  ses_core_other      nini-core    0        -            core, other page

AFTER — one rebuild (anchor 12)
  ses_agent           nini         0        replicas     agent transcript
  ses_core_deleted    nini-core    1        -            core transcript
  ses_core_other      -            1        -            -
```

读法：

- `ses_agent`：agent 离线、不在列表 → `deleted` 仍为 0，盖上 `local_state=replicas`，`agent`/`title` 原样保留
  → `purgeDeletedRows` 的级联（`messages`/`parts`）永远看不到它。
- `ses_core_deleted`：用户显式删过（`deleted=1`），rebuild **不改它**（不复活、也不伪装成 replicas）。
- `ses_core_other`：core 行、不在列表 → 照旧 `deleted=1`。tombstone 行只留 `id/deleted`（`#doc` 的既有行为，本次未改），
  所以 agent/title 列显示 `-`。

## 命令与退出码（全部真跑）

```
cd packages/nini-client-data && npm test                         # exit 0；41 entry / 546 tests / 491 pass / 55 skipped / 0 fail
cd packages/nini-client-data && node scripts/rebuild-gate.test.mjs  # exit 0；6/6
cd apps/web && npx tsc --noEmit                                  # exit 0
cd apps/web && npm test                                          # exit 0；109 scripts / 1029 tests / 0 fail
cd apps/web && node scripts/agent-classes.test.mjs                # exit 0；3/3
```

基线（同一条 `npm test` 跑 `git archive HEAD` 的未改动副本）：40 entry / 540 tests / 485 pass / 55 skipped / 0 fail。
本卡新增 6 条测试，故 +1 个 entry、+6 tests、+6 pass。

## 没有做的事（诚实声明）

- **`purgeDeletedRows` 侧没加跳过判定**。ADR §9.3 的实现要点里有一条「级联删除前判定」，
  但它依赖 `local_state` 这个字段由 S2/S3（C3/C4）写入，而本卡之前**没有任何地方写 `local_state`**，
  所以现在加只会是死代码。本卡的改动把 agent 行 tombstone 的**唯一来源**（rebuild 推断）掐掉了；
  C3/C4 落 `local_state` 时应同时补上 purge 侧的跳过，见回报「风险 ②/③」。
- `apps/web/package.json` 只在 `test` 链**末尾追加**了一个 `&& node scripts/agent-classes.test.mjs`
  （T686 提交后该文件已干净，追加 1 行；T717 若再改同一行需 rebase）。
