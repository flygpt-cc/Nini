# @nini/creative

「创作」的运行时：**作品契约 + 一章一 turn 的文本产线 + 五种媒体形态的编排**。
纯 TypeScript，无 UI、无网络、无全局时钟——所有 I/O 都从外面注入。

## 作品 = 一个目录

```
<workspace>/nini-works/<slug>/
├── work.json       agent 写：{ title, form, outline, chapters, panels? }
├── meta.json       客户端写：{ slug, title, form, cover, created_at, updated_at, tokens, chapters_done, budget, cancelled_at, media? }
├── storyboard.json  agent 写：{ panels: [{ index, prompt, caption?, duration_ms? }] }（媒体形态输入）
├── script.json      agent 写：{ segments: [{ index, speaker, tone, text, duration_ms? }] }（播客输入）
├── CONTRACT.md     一页契约：产出规格 / 字数 / 验收标准（模板生成，用户可改）
└── assets/         媒体产物：cover.png / panel-NN.png / seg-NN.m4a / episode.m4a / episode.mp4 / episode.srt / bgm.m4a
```

- 正文默认落 `chapters/ch-NN.md`，也允许 `work.json` 里写自定义相对路径。
- `form` 只接受 v1 四类：`novel` / `storyboard` / `podcast-script` / `template-pack`。
- `cover` 字段必须存在：图片形态跑之前是 `null`，跑完是 `assets/cover.png` 这样的作品内相对路径。
- `meta.tokens` 只记文本 turn 的真实用量；媒体不动它，媒体账记在 `meta.media`。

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
- **取消**：`abort()` 后已落盘章节保留，`meta.cancelled_at` 有值，重复取消幂等。
  **章节终态由内容决定，不由 `abort()` 的布尔值决定**（T820）：被停的那一章如果文件里
  已有正文（取消晚到手 / 回合刚好写完），它就是 `done`（事件带 `recovered: true` +
  `reason`），下次 `run()` 不会再为它花一个回合；只有文件为空/缺失才是 `failed`。
  取消若发生在 prompt 发出之前（会话刚建好），那一章保持 `planned`，不算失败也不算进度。
- **容错**：`work.json` 非法/缺字段/读取失败都是带 `code` 的结构化错误；
  能从 `chapters/` 重建时继续跑；单章缺产出只判该章 `failed`，后续章节照跑。
- **用量**：`meta.tokens` 逐项来自 `transport.tokens()` 的真实回报（不吃估算值）。
- **`prompt()` 的等待**（`waitForTurnEnd` / `planTurnWait`，T820）：transport 的
  `prompt` 在回合结束后才 resolve。判据与超时按 prompt 响应分层——有 `message_id` 用
  1800 s 长超时（「该 message 之后出现 assistant 文本」）；没有 `message_id`（老 daemon）
  用 **120 s 短兜底**（「assistant 文本条数 > 发 prompt 前的 baseline」），超时错误带
  `no_message_id` 诊断。极快回合不会因为「没见到 running」白等到 15 分钟。

## 错误码

`invalid_json`、`missing_field`、`invalid_field`、`invalid_form`、`invalid_cover`、
`invalid_slug`、`invalid_path`、`invalid_chapter_status`、`duplicate_chapter`、
`no_chapters`、`work_unavailable`、`work_recovered`、`meta_recovered`、
`chapter_file_missing`、`chapter_file_empty`、`chapter_recovered`、`budget_exhausted`、`cancelled`、
`transport_error`、`prompt_multi_chapter`、`prompt_already_sent`、`already_running`、
`media_unavailable`、`media_meta_unavailable`、`media_plan_invalid`、`media_no_source`、
`media_no_generator`、`media_ext_mismatch`、`media_job_failed`、`media_artifact_missing`、
`media_artifact_empty`、`media_dependency_failed`、`media_cancelled`、`unknown_error`。

## 媒体编排（`MediaOrchestrator`）

文本产线不变；媒体是并排的第二条线，走自己的注入边界 `MediaTransport`
（`generators / submit / wait / cancel / stat`，`stat` 只探作品目录，不是服务端调用）。

```ts
import { MediaOrchestrator } from '@nini/creative';

const media = new MediaOrchestrator({
  transport, // 同一个作品目录的文本 I/O
  media: mediaTransport,
  workspace: '/ws',
  slug: '雨夜书店',
  now: () => new Date(),
  capabilities: { 'media.generate': true },
  seed: 7,
});
const result = await media.run(); // 默认五种形态全跑，各自按输入文件自我 gate
```

| 形态         | 输入                                     | job 序列                   | 产物                                                  |
| ------------ | ---------------------------------------- | -------------------------- | ----------------------------------------------------- |
| `cover`      | 任意作品                                 | 1 × `image`                | `assets/cover.png` + `meta.cover`                     |
| `storyboard` | `storyboard.json`                        | N × `image`（每格 1 个）   | `assets/panel-NN.png` + 写回 `work.json.panels`       |
| `podcast`    | `script.json`                            | M × `audio` + 1 × `concat` | `assets/seg-NN.m4a` → `assets/episode.m4a`            |
| `video`      | 已生成的 panel + `duration_ms` + caption | 1 × `video`                | `assets/episode.mp4` + `assets/episode.srt`（无 job） |
| `music`      | 任意作品                                 | 1 × `music`                | `assets/bgm.<生成器扩展名>`                           |

每个形态统一四步：**plan → 逐个 submit → 校验产物（文件存在 + bytes > 0 + 扩展名匹配）→ 写回 `meta.media`**。

- **幂等 / 断点**：`meta.media.keys[out] = hash(prompt + seed)`；同 key 且产物有效就**不发 job**。
  单格 / 单段失败只重试那一格（默认 1 次重试），不重跑整本。
- **成本口径**：媒体 job **不消耗 token**，`meta.tokens` 一个字都不动；`wall_ms` 是墙上时间，不是 token。
- **降级**：`media.generate` 能力位缺失 → 整体 `unavailable` 并写原因，文本产物照常交付；
  没有 `kind=music` 生成器 → 该槽位 `skipped` + 原因，绝不静默成功。
- **判失败**：`bytes = 0`、job 报 done 但文件没落地、生成器扩展名与槽位要求不符，三者都算失败。

## 明确不做

UI、store、请求、定价/订单/支付、跨设备同步。真跑模型/ffmpeg 是服务端与 `MediaTransport`
实现方的事；本包只负责编排、校验与记账。作品目录是唯一真相，客户端只负责把目录、
`meta.json` 与 `CONTRACT.md` 呈现出来。

## 开发

```bash
npm test     # tsc --noEmit + node:test（fake transport，不联网）
npm run build
```

测试先红后绿的基线：`scripts/layout.test.mjs`、`scripts/pipeline.test.mjs`、
`scripts/cancel.test.mjs`（取消 / 恢复的终态语义）、`scripts/turn-wait.test.mjs`
（prompt 等待的分层超时）、`scripts/validation.test.mjs`、`scripts/media.test.mjs`
（媒体 fake：`scripts/_fake-media.mjs`，不联网、不起子进程）。
