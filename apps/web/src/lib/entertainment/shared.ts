/**
 * 娱乐 v1 的**平台中立层**：只读地引用 T771 在手机端写好的那一份实现。
 *
 * 这里没有一行业务逻辑，也不复制包数据或规则。`apps/mobile/src/entertainment/*`
 * 里的六个模块本来就只依赖 `@nini/game-runtime`（没有 react / react-native /
 * window），所以 Web 直接 import 同一份文件，而不是再写一遍控制器：
 *
 *   catalog.ts   8 个内置包 → 卡片投影
 *   cost.ts      调用次数 / token 粗估（**没有任何金额**），用量求和
 *   save.ts      state + 包身份 + 版本/hash，`restoreState` 是引擎做的
 *   agent.ts     AgentPort（nini / local 两个实现）
 *   session.ts   对局控制器，**全仓唯一 `step()` 调用点**
 *   archive.ts   存档与「我玩过的」，存储由调用方注入
 *
 * 两端真正的差异只有两处，都不在这一层：渲染（RN vs DOM）和存储寻址
 * （AsyncStorage vs localStorage，见 `./store.ts`）。
 *
 * 注意：这是跨 app 目录的只读引用，是 v1 的权宜之计。要彻底去掉它，应把这一层
 * 收进 `packages/`（留给 v1.5），那是一次独立的移动，不是 Web 端私改。
 */

export * from '../../../../mobile/src/entertainment/catalog';
export * from '../../../../mobile/src/entertainment/cost';
export * from '../../../../mobile/src/entertainment/save';
export * from '../../../../mobile/src/entertainment/agent';
export * from '../../../../mobile/src/entertainment/session';
export * from '../../../../mobile/src/entertainment/archive';
export * from '../../../../mobile/src/entertainment/replay';
export * from '../../../../mobile/src/entertainment/share';
export * from '../../../../mobile/src/entertainment/daily';
export * from '../../../../mobile/src/entertainment/visual';
