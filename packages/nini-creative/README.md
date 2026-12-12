# @nini/creative

「创作」的 v1 运行时：**作品契约 + 一章一 turn 的产线状态机**。纯 TypeScript，无 UI、无网络、无全局时钟。

## 作品 = 一个目录

```
<workspace>/nini-works/<slug>/
├── work.json       agent 写：{ title, form, outline: [...], chapters: [{ index, file, status }] }
├── meta.json       客户端写：{ slug, title, form, cover, created_at, updated_at, tokens, chapters_done, budget, cancelled_at }
└── CONTRACT.md     一页契约：产出规格 / 字数 / 验收标准（模板生成，用户可改）
```

- 正文默认落 `chapters/ch-NN.md`，也允许 `work.json` 里写自定义相对路径。
- `form` 只接受 v1 四类：`novel` / `storyboard` / `podcast-script` / `template-pack`。
- `cover` 字段必须存在，v1 只允许 `null`（图片/音频等多模态留到后续版本）。

## 用法

```ts
import { createWork, CreativePipeline, type CreativeTransport } from '@nini/creative';

const created = await createWork({
  transport,
  workspace: '/ws',
  slug: '雨夜书店',
  title: '雨夜书店',
  form: 'novel',
  outline: ['雨夜来客', '旧书秘密', '明日之书'], // 一个节拍 = 一个 planned 章节
  budget: { tokens: 400_000 },
  now: () => new Date(),
});

const pipeline = new CreativePipeline({
  transport, // 注入：daemon / 浏览器 shim / 测试 fake 都能用
  workspace: '/ws',
  slug: '雨夜书店',
  now: () => new Date(),
});

const result = await pipeline.run(); // { status, stage, stopReason, chapters, tokens, errors, ... }
```

`CreativeTransport` 只是 7 个方法：`createSession / prompt / abort / readText / writeText /
listDir / tokens`。本包**不 import `fetch`，不读 `Date.now()`**，时间与用量全部由调用方注入。

## 产线语义

```
draft ──(work.json 还没有章节)──▶ outline ──▶ chapter(1) ──▶ … ──▶ done
```

- **一章一 turn**：每个 `prompt` 只带一个 `[[nini:chapter:N]]` 标记，发出去之前由
  `assertSingleChapterPrompt` 校验「有且只有当前章」，两章合并的 prompt 到不了 transport。
- **预算**：每章开跑前用 `estimatePromptTokens`（调用次数 × 字符量）做本地估算；
  `max(真实已花费, 已估算) + 本章估算 > budget` 时**不 prompt**，当前章标 `failed`，`stopReason: 'budget'`。
  跑完发现真实用量超预算同样停止，不静默继续。
- **取消**：`abort()` 后已落盘章节保留，当前章 `failed`，`meta.cancelled_at` 有值；
  重复取消幂等。
- **容错**：`work.json` 非法/缺字段/读取失败都是带 `code` 的结构化错误；
  能从 `chapters/` 重建时继续跑；单章缺产出只判该章 `failed`，后续章节照跑。
- **用量**：`meta.tokens` 逐项来自 `transport.tokens()` 的真实回报（不吃估算值）。

## 错误码

`invalid_json`、`missing_field`、`invalid_field`、`invalid_form`、`invalid_cover`、
`invalid_slug`、`invalid_path`、`invalid_chapter_status`、`duplicate_chapter`、
`no_chapters`、`work_unavailable`、`work_recovered`、`meta_recovered`、
`chapter_file_missing`、`chapter_file_empty`、`budget_exhausted`、`cancelled`、
`transport_error`、`prompt_multi_chapter`、`prompt_already_sent`、`already_running`、
`unknown_error`。

## 明确不做

UI、store、请求、定价/订单/支付、图片/音频生成、跨设备同步。作品目录是唯一真相，
客户端只负责把目录、`meta.json` 与 `CONTRACT.md` 呈现出来。

## 开发

```bash
npm test     # tsc --noEmit + node:test（fake transport，不联网）
npm run build
```

测试先红后绿的基线：`scripts/layout.test.mjs`、`scripts/pipeline.test.mjs`、
`scripts/validation.test.mjs`。
