# WorkBuddy ACP Adapter 架构评分（arch-scorer）

- 日期：2026-12-05
- 评分对象：`docs/arch-design/architecture/20261205-workbuddy-acp-adapter.md` + manifest + ADR-0005
- 评分方式：只读（本轮环境无 subagent，本报告由主控代落盘）

## 评分

```json
{
  "rating": 4,
  "note": "分层合规、端口倒置、九方法映射闭环；最大风险是 ACP 未公开 payload 与 headless 登录态/额度未验证，已由 spike 前置承接",
  "summary": "把 WorkBuddy 当完整 agent、以 ACP 为接入面的 Runtime Adapter 桥接方案方向正确；4 项 P2 均为协议面验证前置项，不阻断"
}
```

## 依据

| 维度 | 结论 |
| --- | --- |
| 分层合规 | 0 向上依赖；`app.*` 不依赖 `infra.*`；端口多实现合法闭合 |
| 契约闭环 | §25 九方法 + ACP 七方法映射齐备；双 transport 端口倒置；序号分离 |
| 决策有据 | ACP 接入面、协议翻译、双 transport、删除语义全部入 ADR-0005 |
| 可落地性 | manifest 15 模块、文件落点表、三条数据流、六步落地顺序齐备 |
| 残留风险 | ACP payload 未冻结、headless 登录态/额度未验证（spike 前置，不阻断） |

## 门禁判定

评分 4 ≥ 3，且评审无 P0/P1 → **通过（pass）**，可交给 `lead` 拆模块下发。

## 星级轨迹

| 轮次 | 星级 | 门禁 | 说明 |
| --- | --- | --- | --- |
| R1 | 4 / 5 | 通过 | 无 P0/P1；4 项 P2 为协议面验证前置项，落地顺序已把 spike 置于首位 |
