# 工作状态账本与项目级继承

> 状态：现行（T807 会话账本 + T809 项目归档与继承）。实现见
> `packages/nini-core/nini_core/workstate.py` 与
> `packages/nini-core/nini_core/project_workstate.py`。

模型看到的对话记录是一个会滑动的窗口：超出预算后最老的请求单元会被丢掉，手动或自动
压缩再用模型写的摘要替换它们，路径、行数、试过的死路经常在摘要里丢失。工作状态分两层
解决这个问题：

| 层 | 作用域 | 存哪 | 谁写 |
| --- | --- | --- | --- |
| 会话账本 | 一个会话 | `session_workstate` 表（`nini.db`），一 session 一行 | 运行时观察工具结果 + 模型调 `note` |
| 项目归档 | 一个项目根（会话 cwd / workspace） | `$NINI_HOME/project-state/<key>/workstate.json` | 会话账本的 `facts` / `dead_ends` 变更时回写 |

## 1. 会话账本（T807）

事实来源是**工具结果**，不是模型自述：

- `files`：路径 + 读/写/改的操作、行数/字节、内容 `sha256` 前 16 位（只做索引，不存内容）；
- `commands`：命令、退出码、输出首行；连续相同的 `(命令, 退出码)` 合并成计数；
- `facts` / `dead_ends` / `next`：模型通过 `note` 工具写的结论（去重 + 命中计数）。

注入位置：system prompt 中压缩摘要之后、`## 工作台状态` 标题下；账本为空时整块不出现。
渲染受 `NINI_WORKSTATE_MAX_CHARS`（默认 4000 字符）约束，超预算时按固定顺序淘汰：
最老命令的错误行 → 最老文件条目 → 最老死路，最后才压缩 facts/next 的正文（不整条丢）。

注入时机是按轮的**快照**：工具观察立刻落库，但 system prompt 在一轮内保持不变（保住
provider 前缀缓存、满足 ADR-0010 的「一轮内 system prompt 逐字节一致」）。因此本轮写的
结论**下一轮**才可见——这是设计，不是缺陷。

## 2. 项目归档（T809）

### 2.1 位置与权限

```
$NINI_HOME/project-state/<sha256(realpath(项目根))[:16]>/workstate.json
```

- `$NINI_HOME` 未设置时是 `~/.nini`；目录 `0700`，文件 `0600`；
- 目录名是**哈希**而不是路径：项目目录名不是合法文件名也能归档，两个项目根永远不会
  共用一份文件；`realpath` 先做，所以 `a/../a`、软链、结尾斜杠都落到同一份归档；
- 写入是原子的：同目录临时文件 + `os.replace`，崩溃不会留下半截归档；
- **T877**：新目录叫 `project-state`，与退休的 N96 per-project 状态目录
  （`~/.nini/projects/<id>/`，那里放 db / uploads / token）**从名字上分开**。
  旧路径 `~/.nini/projects/<hash>/workstate.json` 若存在仍会被只读回退读取
  （合并进下一次写入），但**永不改写、不删除、不再写入**——保留作回滚/人工检查；
  实际内容在新的 `project-state` 下。旧目录里那份文件是否删除由用户决定。

### 2.2 项目根

会话 `cwd` 是存在的目录 → 用它；否则用 daemon 的 `workspace`；两者都解析不出来 →
**不归档、不报错**（错的归档是静默数据错误，缺的归档下一次会自愈）。

### 2.3 只继承两样东西

```json
{
  "version": 1,
  "project_root": "/Users/jerry/nini",
  "updated_at": "2026-12-13T09:00:00+00:00",
  "facts": [{"text": "core pytest 基线 971", "at": "2026-12-13T08:00:00+00:00", "hits": 2}],
  "dead_ends": [{"what": "uv sync 在 /tmp 下跑", "why": "缺 workspace 链接", "at": "..."}]
}
```

`files` / `commands` / `next` **不归档**：它们是「这个会话读过什么、跑过什么命令」的
会话内观察，跨会话继承等于把别人读过的文件清单和命令历史伪装成当前上下文。用户拍板
的口径就一句：**只继承 facts + dead_ends，绝不继承「已完成」流水与命令历史。**

### 2.4 回写

账本每次变更后同步（`Agent._persist_workstate`），但：

- 只有当 `facts` / `dead_ends` 真的变了才写（一次 `read`/`bash` 观察不会碰文件）；
- 会话里一条结论都没有时**不建**空归档（空归档只会盖住下一份真的）；
- 写入是**合并**而不是覆盖：按文本去重，与磁盘上已有条目取并集，`at` 取较新、`hits`
  取较大。两个会话在同一项目里各自积累，不会互相清掉；
- 每段上限 **200 条**，超限按 `(hits, at)` 淘汰（反复被确认的结论、较新的结论优先留下）；
- 写失败只记 `warning`，不影响会话（账本本身已经落库）。

### 2.5 继承

新会话**第一次**构建 system prompt 时（首轮开始时读一次，之后整个会话沿用），若同项目
归档存在且 `NINI_AUTOCONTEXT != 0`：

```
## 项目已有结论

来自之前的会话，可能已过时，与当前事实冲突时以当前为准。

已确认事实：
- [2026-12-10] auth 用 HS256
死路（已试过，别再重试）：
- [2026-12-11] pip install -e . 失败（缺 build backend）
```

- 位置：在压缩摘要之后、`## 工作台状态` **之前**；
- 各取最近 **facts 20 / dead_ends 10** 条，每条带来源日期 `[YYYY-MM-DD]`；
- 免责句固定存在，不允许省略；
- 是**只读副本**：继承内容不会写进新会话的账本；只有本会话自己新产生的 facts /
  dead_ends 在变更时才回写归档；
- 去重：本会话已经写过的相同文本不会从归档再注入一次（本会话的结论优先）；
- 损坏 / 版本号不认识 / 读失败 → 忽略并记 `warning`，会话照常进行，下一次回写会覆盖它。

### 2.6 开关

T879 把两个开关拆开（都默认开，各自独立）：

| 变量 | 控制 | 默认 |
| --- | --- | --- |
| `NINI_AUTOCONTEXT` | 本节的跨会话项目归档**继承** | `1` |
| `NINI_AUTOCOMPACT` | 请求前同步自动压缩（§42） | `1` |

- 只想关继承、保留自动压缩：`NINI_AUTOCONTEXT=0 NINI_AUTOCOMPACT=1`
- 只想关自动压缩、保留继承：`NINI_AUTOCOMPACT=0`（`NINI_AUTOCONTEXT` 留空即默认开）
- **兼容别名**：未设置 `NINI_AUTOCOMPACT` 时，旧的 `NINI_AUTOCONTEXT=0` 仍然「两个都关」；
  `NINI_AUTOCONTEXT=1` 仍是两个都开。
- 无论两个开关怎么设，账本注入、归档回写、手动 `/compact` 都照旧。

## 3. 隔离

归档按项目根哈希分开：同一 daemon 下 `~/a` 与 `~/b` 两个 cwd 的会话互相看不到对方的
归档（`tests/test_project_workstate.py::test_sibling_session_in_different_cwd_does_not_inherit`
断言）。同一个 cwd 的新会话才会继承。
