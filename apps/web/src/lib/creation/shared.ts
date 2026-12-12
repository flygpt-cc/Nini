/**
 * 创作 v1 的**平台中立层**：只读地引用 `@nini/creative`（T773）写好的那一份实现。
 *
 * 这里没有一行业务逻辑，也不复制「作品目录 / work.json / meta.json / CONTRACT.md」
 * 的任何一份语义。T773 的包里本来就只依赖类型与纯函数（没有 react、没有 window、
 * 没有 fetch），所以 Web 直接 import 同一份源码，而不是再写一遍产线：
 *
 *   layout.ts    目录与文件名（`nini-works/<slug>/`、`chapters/ch-NN.md`）、
 *                `createWork()`（三份契约文件由客户端写）
 *   prompt.ts    大纲 / 章节两种 prompt + `assertSingleChapterPrompt`（一章一 turn 的硬闸）
 *   validate.ts  work.json / meta.json 的解析与校验（**唯一的字段真相**）
 *   estimate.ts  跑前估算（本地算，不调模型）
 *   contract.ts  `CONTRACT.md` 的内容骨架（产品内容，与代码同版本）
 *   pipeline.ts  一次跑完全部章节的产线（给 daemon / CLI 用；窄屏是「点一次写一章」，
 *                所以这里只 import 它的 prompt 与守卫，不驱动它）
 *   media*.ts    媒体作业编排（给 daemon 用；Web v1 只**渲染**已落盘的素材）
 *
 * 两端真正的差异只有三处，都不在这一层：渲染（RN vs DOM）、存储寻址
 * （AsyncStorage vs daemon 文件接口）、传输实现（`./web.ts` 把 `CreativeTransport`
 * 接到 `/api/files/*` + `/api/sessions/*`）。
 *
 * 这是跨 package 的只读引用：包在 `packages/nini-creative`，Web 只 import，不改。
 */

export * from '@nini/creative';
