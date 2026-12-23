/**
 * In-browser fake service used by `?mock=1`.
 *
 * It implements the SDK's `Transport` seam (request / events / openPty), so the
 * console's store only ever talks to `NiniClient` — mock, direct and relay all
 * go through exactly the same business code. Everything stays in memory and
 * resets on reload; this is a demo fixture, not a persistence layer.
 */

import {
  NiniApiError,
  type EventOptions,
  type PtyHandle,
  type PtyOptions,
  type Transport,
} from '@nini/sdk-ts';
import { createTwoFilesPatch } from 'diff';

import { summaryFromChildren, type SubagentChild } from './sessions';
import type {
  FileNode,
  Message,
  NiniEvent,
  Part,
  PermissionRequest,
  QuestionItem,
  QuestionRequest,
  Session,
  TextPart,
  ToolState,
  ToolPart,
} from './types';
import { bytesToBase64, MOCK_MEDIA_PATHS, mockMediaMeta, mockRawRead } from './mockMedia';
import { GROUP_BITS, GUEST_POLICY_CAPABILITY } from './guestPolicy';

const WORKSPACE = '/Users/example/demo/nini-app';

/** T805 `?mock=1&guestPolicy=on|empty` demo matrix — contract §43.3 defaults. */
const MOCK_GUEST_CAPABILITIES: string[] = [
  ...GROUP_BITS.data,
  ...GROUP_BITS.function,
  ...GROUP_BITS.host,
  ...GROUP_BITS.approval,
  GUEST_POLICY_CAPABILITY,
];
const MOCK_GUEST_ALLOW = new Set([
  'sessions.list',
  'sessions.read',
  'sessions.prompt',
  'agents.list',
  'agents.use',
  'projects.list',
  'files.read',
  'git.read',
  'questions.answer',
  'info.read',
]);
const MOCK_SERVER_ID = 'srv_mock_01';
/**
 * R-2：mock 的机器身份（hostId `h_5527eb65`，冻结向量见
 * `scripts/hosts.test.mjs`）。做成常量而不是随机值 —— 演示/截图里 current
 * 的 hostId 才能被断言。
 */
const MOCK_USER_ID = 'u_mock_demo_0001';
const FILE_PREVIEW_LIMIT = 8 * 1024 * 1024;

/**
 * `?mock=1` demos the `@` Skills panel without a daemon. 49 rows (the real
 * registry's size) so paging — 10 at a time, scroll for more — is visible.
 * Order is deliberate: `.nini` first, then opencode, names alphabetical inside
 * each source, which is the same ranking the panel computes.
 */
const MOCK_SKILLS = [
  { name: 'ai-daily-digest', description: 'Daily AI open-source digest', source: 'nini' },
  { name: 'code-review', description: 'Review a diff before merging', source: 'nini' },
  { name: 'decision-pipeline', description: 'Analysis → decision → plan cards', source: 'nini' },
  { name: 'disk-cleanup', description: 'Free disk space, safely', source: 'nini' },
  { name: 'last30days', description: 'Research the last 30 days across the web', source: 'nini' },
  { name: 'logs-analysis', description: 'Read production logs for a request', source: 'nini' },
  { name: 'long-term-memory', description: 'Query and write Mem0 memory', source: 'nini' },
  { name: 'paper-translate', description: 'Translate a paper into Chinese', source: 'nini' },
  { name: 'progress-audit', description: 'Audit what a session is doing', source: 'nini' },
  { name: 'release-notes', description: 'Turn a git log into release notes', source: 'nini' },
  { name: 'report', description: 'File an issue with diagnostics', source: 'nini' },
  { name: 'sandbox-consulting', description: '30-day sandbox consulting workflow', source: 'nini' },
  { name: 'task-management', description: 'Capture, plan and track tasks', source: 'nini' },
  { name: 'app-store-compliance', description: 'Pre-submission store audit', source: 'opencode' },
  { name: 'arkcli-agent', description: 'Manage ARK Managed Agents', source: 'opencode' },
  { name: 'arkcli-auth', description: 'arkcli credential setup', source: 'opencode' },
  { name: 'arkcli-billing', description: 'Query ARK billing detail', source: 'opencode' },
  { name: 'arkcli-chat', description: 'Model API usage and chat', source: 'opencode' },
  { name: 'arkcli-config', description: 'arkcli local config', source: 'opencode' },
  { name: 'arkcli-connect', description: 'Install arkcli skills', source: 'opencode' },
  { name: 'arkcli-custommodel', description: 'Custom model repository', source: 'opencode' },
  { name: 'arkcli-datasets', description: 'Datasets lifecycle', source: 'opencode' },
  { name: 'arkcli-deploy', description: 'Create an inference endpoint', source: 'opencode' },
  { name: 'arkcli-docs', description: 'Read ARK docs', source: 'opencode' },
  { name: 'arkcli-doctor', description: 'Health and error diagnosis', source: 'opencode' },
  { name: 'arkcli-gen', description: 'Image/video/TTS generation', source: 'opencode' },
  { name: 'arkcli-infer-endpoint', description: 'Endpoint CRUD and limits', source: 'opencode' },
  { name: 'arkcli-models', description: 'List and activate models', source: 'opencode' },
  { name: 'arkcli-onboard', description: 'Wire a model into an app', source: 'opencode' },
  { name: 'arkcli-plans', description: 'Plan and seat management', source: 'opencode' },
  { name: 'arkcli-pricing', description: 'Model and plan pricing', source: 'opencode' },
  { name: 'arkcli-profile', description: 'Profile management', source: 'opencode' },
  { name: 'arkcli-resources', description: 'Resolve ep-* to a model', source: 'opencode' },
  { name: 'arkcli-shared', description: 'Shared execution protocol', source: 'opencode' },
  { name: 'arkcli-train-finetune', description: 'Fine-tune and export', source: 'opencode' },
  { name: 'arkcli-understand', description: 'Understand media and documents', source: 'opencode' },
  { name: 'arkcli-usage', description: 'Token and request usage', source: 'opencode' },
  { name: 'arkcli-vmp', description: 'Observability for endpoints', source: 'opencode' },
  { name: 'arkcli-vmp-workflows', description: 'Observability workflows', source: 'opencode' },
  { name: 'aitest', description: 'Mobile automation testing', source: 'opencode' },
  { name: 'aitesting-skill', description: 'Run a cases directory', source: 'opencode' },
  { name: 'arch-design', description: 'Architecture design workflow', source: 'opencode' },
  { name: 'open-code', description: 'Everything about OpenCode', source: 'opencode' },
  { name: 'opencode-usage', description: 'opencode token usage report', source: 'opencode' },
  { name: 'find-skills', description: 'Discover installable skills', source: 'opencode' },
  { name: 'kudos', description: 'Highlight review of a session', source: 'opencode' },
  { name: 'loop', description: 'Goal loop executor', source: 'opencode' },
  { name: 'model-diagnostics', description: 'Diagnose model behaviour', source: 'opencode' },
  { name: 'punish', description: 'Read-only accountability pass', source: 'opencode' },
];

/** A handful of workspace paths for `@` file completion in the demo. */
const MOCK_FILE_HITS = [
  'src/app.ts',
  'src/components',
  'src/lib',
  'docs/README.md',
  'package.json',
];

let counter = 0;
const uid = (prefix: string) => `${prefix}_${(counter += 1).toString(36)}`;
const now = () => new Date().toISOString();
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

function hashOf(text: string): string {
  let hash = 5381;
  for (let i = 0; i < text.length; i += 1) {
    hash = ((hash << 5) + hash + text.charCodeAt(i)) >>> 0;
  }
  return hash.toString(16).padStart(8, '0');
}

function chunk(text: string): string[] {
  const out: string[] = [];
  let i = 0;
  while (i < text.length) {
    const size = 2 + Math.floor(Math.random() * 4);
    out.push(text.slice(i, i + size));
    i += size;
  }
  return out;
}

class MockQueue {
  private readonly buffer: NiniEvent[] = [];
  private readonly waiters: Array<(result: IteratorResult<NiniEvent>) => void> = [];
  private finished = false;

  push(value: NiniEvent): void {
    if (this.finished) return;
    const waiter = this.waiters.shift();
    if (waiter) waiter({ value, done: false });
    else this.buffer.push(value);
  }

  finish(): void {
    if (this.finished) return;
    this.finished = true;
    while (this.waiters.length > 0) {
      const waiter = this.waiters.shift();
      waiter?.({ value: undefined as unknown as NiniEvent, done: true });
    }
  }

  next(): Promise<IteratorResult<NiniEvent>> {
    const queued = this.buffer.shift();
    if (queued !== undefined) return Promise.resolve({ value: queued, done: false });
    if (this.finished) {
      return Promise.resolve({ value: undefined as unknown as NiniEvent, done: true });
    }
    return new Promise<IteratorResult<NiniEvent>>((resolve) => {
      this.waiters.push(resolve);
    });
  }

  [Symbol.asyncIterator](): AsyncIterator<NiniEvent> {
    return this;
  }
}

const SEED_FILES: Record<string, string> = {
  'README.md':
    '# nini-app\n\n演示仓库，用于 Nini 控制台的 mock 数据。\n\n## 脚本\n\n- `pnpm dev` 启动服务\n- `pnpm test` 跑单测\n',
  'package.json':
    '{\n  "name": "nini-app",\n  "private": true,\n  "scripts": { "dev": "tsx src/server.ts" }\n}\n',
  'src/app.ts':
    'export function createApp() {\n  return {\n    handle: (path: string) => (path === "/health" ? { ok: true } : { ok: false }),\n  };\n}\n',
  'src/server.ts':
    'import { createApp } from "./app";\n\nconst app = createApp();\nconsole.log(app.handle("/health"));\n',
  'src/utils/format.ts':
    'export function formatDuration(ms: number): string {\n  return ms < 1000 ? `${ms}ms` : `${(ms / 1000).toFixed(1)}s`;\n}\n',
  'docs/protocol.md':
    '# 事件流\n\n每个事件带单调递增的 `seq`，客户端断线后用 `since` 补发。\n\n```jsonc\n{ "v": 1, "seq": 42, "type": "part.delta", "data": {} }\n```\n',
  'tmp/build.log': 'build started\nbuild finished in 1.2s\n',
  ...demoWorkFiles(),
};

/**
 * T775 demo：三件作品，覆盖首页三段控与详情三段。
 *
 *   `rainy-bookstore`  小说 · 12 章已写 4 章 · 封面 + 4 格分镜（媒体位走 files.raw）
 *   `w_demo-podcast`   播客脚本 · 还没有章节（进行中页演示「先生成大纲」）
 *   `w_demo-templates` 模板包 · 3 章全写完（首页「已发布」段控里那一件）
 *
 * 目录语义与真实作品完全一致（`@nini/creative` 的 work.json / meta.json /
 * CONTRACT.md / chapters/ch-NN.md），所以 mock 里看到的就是真 daemon 上会看到的。
 */
function demoWorkFiles(): Record<string, string> {
  const iso = (minutesAgo: number) =>
    new Date(Date.now() - minutesAgo * 60_000).toISOString();
  const chapter = (index: number, title: string, text = '') => ({
    index,
    file: `chapters/ch-${String(index).padStart(2, '0')}.md`,
    status: index <= 4 ? 'done' : 'planned',
    title,
    text,
  });
  const chapters = [
    chapter(1, '雨夜来客', '雨声把玻璃敲成一片模糊的光。老板把「暂停营业」的牌子翻过来，才发现门边站着一个人。'),
    chapter(2, '旧书秘密', '每本书的最后一页都是空白的。老板一直以为是装订厂的毛病，直到今晚。'),
    chapter(3, '明天的记录', '第二本、第三本、第十本——空白的那一页上，开始出现明天才发生的事。'),
    chapter(4, '他把店门又锁上了', '他没有报警。他把那本书记进了自己的本子里，然后锁上门，坐在柜台后面等天亮。'),
    chapter(5, '白天'),
    chapter(6, '第二场雨'),
    chapter(7, '来客的名字'),
    chapter(8, '第七本书'),
    chapter(9, '一场误会'),
    chapter(10, '旧账'),
    chapter(11, '最后一页'),
    chapter(12, '雨停'),
  ];

  const novel = {
    'work.json': JSON.stringify(
      {
        title: '雨夜书店',
        form: 'novel',
        outline: ['雨夜来客', '书页上的明天', '老板的选择', '雨停之后'],
        chapters: chapters.map(({ index, file, status }) => ({ index, file, status })),
      },
      null,
      2,
    ),
    'meta.json': JSON.stringify(
      {
        slug: 'rainy-bookstore',
        title: '雨夜书店',
        form: 'novel',
        cover: MOCK_MEDIA_PATHS.cover,
        created_at: iso(180),
        updated_at: iso(3),
        tokens: { input: 412_000, output: 12_400, reasoning: 0, total: 424_400 },
        chapters_done: 4,
        budget: { tokens: 400_000 },
        cancelled_at: null,
        media: {
          status: 'done',
          jobs: 5,
          failed: [],
          skipped: [],
          wall_ms: 41_000,
          artifacts: [
            { kind: 'cover', path: MOCK_MEDIA_PATHS.cover, job_id: 'job_cover', bytes: 24_812 },
            ...MOCK_MEDIA_PATHS.panels.map((panel, index) => ({
              kind: 'panel',
              path: panel,
              job_id: `job_panel_${index + 1}`,
              bytes: 18_240,
            })),
          ],
          keys: {},
          sidecars: [],
          reason: null,
        },
      },
      null,
      2,
    ),
    'CONTRACT.md': '# 创作契约\n\n一次只写一章；写完立刻停。\n',
    'chapters/ch-01.md': `# 第 1 章 雨夜来客\n\n${chapters[0].text}\n`,
    'chapters/ch-02.md': `# 第 2 章 旧书秘密\n\n${chapters[1].text}\n`,
    'chapters/ch-03.md': `# 第 3 章 明天的记录\n\n${chapters[2].text}\n`,
    'chapters/ch-04.md': `# 第 4 章 他把店门又锁上了\n\n${chapters[3].text}\n`,
    'storyboard.json': JSON.stringify(
      {
        panels: MOCK_MEDIA_PATHS.panels.map((_panel, index) => ({
          index: index + 1,
          prompt: `雨夜书店第 ${index + 1} 格`,
          caption: ['雨夜来客', '旧书秘密', '最后一页是空白的', '他把店门又锁上了'][index],
        })),
      },
      null,
      2,
    ),
  };

  const podcast = {
    'work.json': JSON.stringify(
      {
        title: '雨声 FM · 第 1 集',
        form: 'podcast-script',
        outline: [],
        chapters: [],
      },
      null,
      2,
    ),
    'meta.json': JSON.stringify(
      {
        slug: 'w_demo-podcast',
        title: '雨声 FM · 第 1 集',
        form: 'podcast-script',
        cover: null,
        created_at: iso(45),
        updated_at: iso(45),
        tokens: { input: 0, output: 0, reasoning: 0, total: 0 },
        chapters_done: 0,
        budget: { tokens: 400_000 },
        cancelled_at: null,
      },
      null,
      2,
    ),
  };

  const templates = {
    'work.json': JSON.stringify(
      {
        title: '周报模板包',
        form: 'template-pack',
        outline: ['用途', '变量', '示例'],
        chapters: [1, 2, 3].map((index) => ({
          index,
          file: `chapters/ch-${String(index).padStart(2, '0')}.md`,
          status: 'done',
        })),
      },
      null,
      2,
    ),
    'meta.json': JSON.stringify(
      {
        slug: 'w_demo-templates',
        title: '周报模板包',
        form: 'template-pack',
        cover: null,
        created_at: iso(1_500),
        updated_at: iso(600),
        tokens: { input: 61_400, output: 3_200, reasoning: 0, total: 64_600 },
        chapters_done: 3,
        budget: { tokens: 400_000 },
        cancelled_at: null,
      },
      null,
      2,
    ),
  };

  const out: Record<string, string> = {};
  for (const [slug, files] of [
    ['rainy-bookstore', novel],
    ['w_demo-podcast', podcast],
    ['w_demo-templates', templates],
  ] as const) {
    for (const [name, content] of Object.entries(files)) {
      out[`nini-works/${slug}/${name}`] = content;
    }
  }
  return out;
}

const AUTH_ANSWER = [
  '我看了一下 `src/app.ts` 与 `src/server.ts`，问题在于路由分发与响应组装耦合在一起。\n\n',
  '建议拆成三层：\n\n',
  '1. **解析层**：只把 path 归一化，不碰业务\n',
  '2. **处理器层**：每个路由一个纯函数，方便单测\n',
  '3. **传输层**：统一错误映射与 JSON 序列化\n\n',
  '这样 `handle("/health")` 的测试不需要起 HTTP server：\n\n',
  '```ts\nconst app = createApp();\nexpect(app.handle("/health")).toEqual({ ok: true });\n```\n\n',
  '另外 `tmp/build.log` 里那次构建耗时 1.2s，可以顺手加进 smoke 用例。',
].join('');

const REPLAY_ANSWER = [
  '重放机制的关键是 **seq 单调递增 + since 游标**：\n\n',
  '1. service 把每个事件落库，`seq` 从 1 开始续号，永不跳号\n',
  '2. 客户端本地记住 `last_seq`，重连时带 `?since=<last_seq>`\n',
  '3. service 先补发 `> since` 的历史事件，再切 live\n',
  '4. 补发超过 5000 条时返回 `resync.required`，客户端拉全量快照\n\n',
  '```jsonc\n{ "v": 1, "seq": 42, "ts": "...", "type": "part.delta", "session": "ses_1", "data": { "delta": "你" } }\n```\n\n',
  '客户端侧必须按 `seq` 去重，否则重连补发会把同一段增量渲染两遍。',
].join('');

interface MockAgentHistorySeed {
  id: string;
  title: string;
  cwd: string;
  updated_at: string;
  messages: number;
}

interface MockPtyState {
  cwd: string;
  buffer: string;
  prompt: string;
  dataListeners: Set<(data: string) => void>;
  statusListeners: Set<(status: 'connected' | 'disconnected', detail?: string) => void>;
  lastStatus: 'connected' | 'disconnected' | null;
}

/** One `GET /api/agents/presets` demo row. */
interface MockAgentPreset {
  id: string;
  name: string;
  preset: true;
  available: boolean;
  detail: string;
  how_to_fix: string | null;
  auth: Record<string, unknown> | null;
}

/** One background shell job (`/api/shell/jobs`) the running panel can end. */
interface MockShellJob {
  job_id: string;
  session: string;
  command: string;
  status: 'running' | 'exited';
  started_at: string;
  exit_code: number | null;
}

export class MockTransport implements Transport {
  readonly kind = 'mock' as const;
  readonly workspace = WORKSPACE;

  private seq = 0;
  private sessions = new Map<string, Session>();
  private messages = new Map<string, Message>();
  private parts = new Map<string, Part>();
  private messageOrder = new Map<string, string[]>();
  private partOrder = new Map<string, string[]>();
  private permissions = new Map<string, PermissionRequest>();
  private permissionWaiters = new Map<string, (decision: 'allow' | 'deny') => void>();
  /** 决策卡（`question`）：待答请求 + 客户端提交的答案通道。 */
  private questions = new Map<string, QuestionRequest>();
  private questionWaiters = new Map<string, (answers: string[][]) => void>();
  /** 已答的卡（幂等：第二次提交拿回第一次那一份，见契约 §3）。 */
  private questionAnswers = new Map<string, { answers: string[][]; by: string }>();
  /** parent session id → its subagents (`/api/sessions/{id}/children`, N140). */
  private childSummaries = new Map<string, SubagentChild[]>();
  /** `?mock=1` demo: background jobs of `ses_demo_fanout` (running panel + tail). */
  private shellJobs: MockShellJob[] = [];
  private listeners = new Set<MockQueue>();
  private aborted = new Set<string>();
  private runs = new Map<string, { assistantId: string; textPartId: string }>();
  private files = new Map<string, string>(Object.entries(SEED_FILES));
  private originals = new Map<string, string>(Object.entries(SEED_FILES));
  private ptys = new Map<string, MockPtyState>();
  private ptyCounter = 0;
  private startedAt = Date.now();
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private closed = false;
  /** ADR-0006 demo: two agents by default; `?mock=1&agents=single` hides them. */
  private readonly multiAgents: boolean;
  /** `agents.manage` demo: agents added through 「添加 Agent」 (id → row). */
  private readonly addedAgents = new Map<string, { id: string; name: string; auth: unknown }>();
  /** Agents removed through the picker; filtered out of `agentsPayload()`. */
  private readonly removedAgents = new Set<string>();
  /** Phase 4 demo: `agents.history` + two pages of agent-owned sessions. */
  private readonly withAgentHistory: boolean;
  /**
   * `?mock=1&projects=1`: advertise `projects.list` + `workspaces` and serve
   * `GET /api/projects` / `POST /api/workspaces`, so the switcher (and
   * 「＋ 新建项目…」) can be exercised without a daemon. Off by default: every
   * other demo screenshot keeps the flat, project-less sidebar it had.
   */
  private readonly withProjects: boolean;
  /**
   * `?mock=1&files.raw=off` / `?media.generate=off`：单独关掉一张能力位，用来
   * 演示两条降级（「此服务不支持预览」/「未配置生成器」）。默认都在。
   */
  private readonly withFilesRaw: boolean;
  private readonly withMediaGenerate: boolean;
  /**
   * T817 — `?mock=1&authors=1`: two extra demo sessions carrying message
   * authors (multi-pairing + host + long label + unknown + legacy, and a
   * single-guest session) for the sender-badge screenshots. Off by default so
   * every existing demo stays byte-for-byte the same.
   */
  private readonly withAuthors: boolean;
  /**
   * T800 — `?mock=1&relay=on|empty|off`: demo the pairing console's three
   * states without a daemon (`on` = rows + generate, `empty` = no codes,
   * `off` = relay disabled). Absent ⇒ no `relay.pairings` bit at all, which is
   * also how an old daemon looks — and the block must not appear.
   */
  private readonly relayMode?: 'on' | 'empty' | 'off';
  /** Mutable demo roster for `relay=on` (revoke / mint write here). */
  private pairingRows: Record<string, unknown>[] = [];
  /**
   * T805 — `?mock=1&guestPolicy=on|empty`: the 访客权限 section demo
   * (`on` = pending approval + timeout mark + denied audit; `empty` = empty
   * states). Absent ⇒ no `guest.policy` bit at all (old daemon).
   */
  private readonly guestPolicyMode?: 'on' | 'empty';
  /**
   * T1301 — `/api/info.actor_role`. The current daemon answers with this field
   * on every connection; the mock defaults to `host` (the owner) and accepts
   * `?mock=1&role=member|admin` to exercise the hidden super-admin settings.
   */
  private readonly actorRole: 'host' | 'admin' | 'member';
  private guestPolicyDefault: Record<string, string> = {};
  private guestPolicyApproval: { mode: 'ask-host' | 'deny'; timeout_s: number } = {
    mode: 'ask-host',
    timeout_s: 120,
  };
  private guestApprovals: Record<string, unknown>[] = [];
  private guestDenied: Record<string, unknown>[] = [];
  /** Demo project rows (`last_used DESC`), grown by `POST /api/workspaces`. */
  private projectRows: Record<string, unknown>[] = [];
  /** agentId → its own session log (60 rows, served in two pages). */
  private readonly agentHistorySeeds = new Map<string, MockAgentHistorySeed[]>();
  /** `agentId:historySessionId` → imported Nini session id. */
  private readonly adoptedHistory = new Map<string, string>();

  constructor(
    options: {
      agents?: boolean;
      agentHistory?: boolean;
      projects?: boolean;
      /** `?files.raw=off` — advertise no `files.raw` (the degradation screenshot). */
      filesRaw?: boolean;
      /** `?media.generate=off` — advertise no `media.generate` (no 「生成」 entry). */
      mediaGenerate?: boolean;
      /** `?authors=1` — T817 sender-badge demo sessions. */
      authors?: boolean;
      /** `?relay=on|empty|off` — the T800 pairing console demo states. */
      relay?: 'on' | 'empty' | 'off';
      /** `?guestPolicy=on|empty` — the T805 访客权限 demo states. */
      guestPolicy?: 'on' | 'empty';
      /** `?role=host|admin|member` — caller role (defaults to host). */
      role?: 'host' | 'admin' | 'member';
    } = {},
  ) {
    this.multiAgents = options.agents !== false;
    this.withAgentHistory = options.agentHistory !== false;
    this.withProjects = options.projects === true;
    this.withFilesRaw = options.filesRaw !== false;
    this.withMediaGenerate = options.mediaGenerate !== false;
    this.withAuthors = options.authors === true;
    this.relayMode = options.relay;
    this.guestPolicyMode = options.guestPolicy;
    this.actorRole = options.role ?? 'host';
    if (this.guestPolicyMode) {
      for (const capability of MOCK_GUEST_CAPABILITIES) {
        this.guestPolicyDefault[capability] = MOCK_GUEST_ALLOW.has(capability) ? 'allow' : 'deny';
      }
      if (this.guestPolicyMode === 'on') {
        const nowMs = Date.now();
        const stamp = (offsetMs: number) => new Date(nowMs + offsetMs).toISOString();
        this.guestApprovals = [
          {
            id: 'apv_demo_pending_pty',
            session: 'ses_demo_echo',
            capability: 'pty.open',
            tool: 'pty.open',
            title: 'Jerry 的 iPhone 请求：pty.open',
            payload: {},
            host_only: true,
            status: 'pending',
            decision: null,
            by: null,
            reason: null,
            requested_by: { id: 'pair_demo_1', label: 'Jerry 的 iPhone', channel: 'ch_000123' },
            created_at: stamp(-30_000),
            expires_at: stamp(90_000),
            resolved_at: null,
          },
          {
            id: 'apv_demo_pending_write',
            session: 'ses_demo_echo',
            capability: 'files.write',
            tool: 'files.write',
            title: '访客-Pad 请求：files.write',
            payload: {},
            host_only: true,
            status: 'pending',
            decision: null,
            by: null,
            reason: null,
            requested_by: { id: 'pair_demo_2', label: '访客-Pad', channel: 'ch_000456' },
            created_at: stamp(-15_000),
            expires_at: stamp(45_000),
            resolved_at: null,
          },
          {
            id: 'apv_demo_timeout',
            session: 'ses_demo_echo',
            capability: 'shell.jobs',
            tool: 'shell.jobs',
            title: '访客-Pad 请求：shell.jobs',
            payload: {},
            host_only: true,
            status: 'resolved',
            decision: 'deny',
            by: 'system',
            reason: 'timeout',
            requested_by: { id: 'pair_demo_2', label: '访客-Pad', channel: 'ch_000456' },
            created_at: stamp(-180_000),
            expires_at: stamp(-120_000),
            resolved_at: stamp(-120_000),
          },
        ];
        this.guestDenied = [
          {
            type: 'guest.denied',
            code_id: 'demo-digest-not-for-display',
            channel: 'ch_000123',
            capability: 'pty.open',
            method: 'WS',
            path: 'pty.open',
            at: stamp(-70_000),
          },
          {
            type: 'guest.denied',
            code_id: 'demo-digest-not-for-display',
            channel: 'ch_000456',
            capability: 'files.write',
            method: 'POST',
            path: '/api/files/content',
            at: stamp(-130_000),
          },
          {
            type: 'guest.denied',
            code_id: 'demo-digest-not-for-display',
            channel: 'ch_000456',
            capability: 'shell.jobs',
            method: 'POST',
            path: '/api/shell/jobs',
            at: stamp(-190_000),
          },
        ];
      }
    }
    if (this.relayMode === 'on') {
      // Fixed rows on purpose: screenshots and assertions are stable. The
      // labels are host-typed names (§49.3.4 — no device names exist).
      this.pairingRows = [
        {
          pairing_id: '0123456789abcdef0123456789abcdef',
          label: 'Jerry 的 iPhone',
          created_at: '2026-12-13T06:00:00Z',
          expires_at: null,
          revoked_at: null,
          user_id: 'u_demo_1',
          user_name: 'Jerry',
        },
        {
          pairing_id: 'fedcba9876543210fedcba9876543210',
          label: '',
          created_at: '2026-12-13T06:30:00Z',
          expires_at: '2026-12-13T07:30:00Z',
          revoked_at: null,
          user_id: 'u_demo_2',
          user_name: '访客',
        },
      ];
    }
    if (this.withProjects) {
      const stamp = new Date().toISOString();
      this.projectRows = [
        {
          id: 'prj_demo_auth',
          path: WORKSPACE,
          name: 'nini-app',
          remote: 'github.com/example/nini-app',
          last_used: stamp,
          sessions: 1,
        },
        {
          id: 'prj_demo_docs',
          path: '/Users/example/demo/nini-docs',
          name: 'nini-docs',
          remote: null,
          last_used: new Date(Date.now() - 86_400_000).toISOString(),
          sessions: 0,
        },
      ];
    }
    const sessionA: Session = {
      id: 'ses_demo_auth',
      title: '重构 app 路由分发',
      cwd: WORKSPACE,
      model: 'claude-sonnet-4-6',
      status: 'idle',
      created_at: new Date(Date.now() - 3600_000).toISOString(),
      updated_at: new Date(Date.now() - 600_000).toISOString(),
      ...(this.multiAgents ? { agent: 'alpha' } : {}),
    };
    const sessionB: Session = {
      id: 'ses_demo_replay',
      title: '解释事件重放机制',
      cwd: WORKSPACE,
      model: 'claude-sonnet-4-6',
      status: 'idle',
      created_at: new Date(Date.now() - 86_400_000).toISOString(),
      updated_at: new Date(Date.now() - 86_000_000).toISOString(),
      ...(this.multiAgents ? { agent: 'beta' } : {}),
    };
    this.sessions.set(sessionA.id, sessionA);
    this.sessions.set(sessionB.id, sessionB);

    this.seedExchange(sessionA.id, '把路由分发改成可单测的写法，顺便看下 build 日志。', [
      { type: 'text', text: '先看一下现有实现。' },
      {
        type: 'tool',
        tool: 'read_file',
        state: {
          status: 'done',
          input: { path: 'src/app.ts' },
          output: 'export function createApp() {\n  return { handle: (path: string) => ... };\n}\n',
          duration_ms: 12,
        },
      },
      { type: 'text', text: AUTH_ANSWER },
    ]);

    this.seedExchange(sessionB.id, '事件重放是怎么保证三端一致的？', [
      { type: 'text', text: REPLAY_ANSWER },
    ]);

    this.seedToolLoop(sessionA.id);
    this.seedFailedTurn();
    this.seedProseAndError();
    this.seedSteerBreak();

    this.seedSubagents();
    this.seedShellJobs();
    this.seedMedia();
    if (this.withAuthors) this.seedAuthorDemo();
  }

  /**
   * T817 — `?mock=1&authors=1`: a multi-pairing session (host + two guests +
   * a long label + unknown + legacy row) and a single-guest session. These are
   * only here for the sender-badge screenshots and don't exist in the default
   * `?mock=1` demo.
   */
  private seedAuthorDemo(): void {
    const stamp = Date.now();
    const at = (base: number, ms: number) => new Date(base + ms).toISOString();

    const multi = 'ses_demo_authors';
    const multiBase = stamp - 120_000;
    this.sessions.set(multi, {
      id: multi,
      title: '多人会话：消息发送人',
      cwd: WORKSPACE,
      model: 'claude-sonnet-4-6',
      status: 'idle',
      created_at: at(multiBase, 0),
      updated_at: at(multiBase, 12_000),
      ...(this.multiAgents ? { agent: 'alpha' } : {}),
    });

    const multiUser = (
      ms: number,
      text: string,
      author?: Message['author'],
    ): void => {
      const message = this.newMessage(multi, 'user', at(multiBase, ms));
      if (author) this.messages.set(message.id, { ...message, author });
      this.addTextPart(message.id, text);
    };
    const multiReply = (ms: number, text: string): void => {
      const message = this.newMessage(multi, 'assistant', at(multiBase, ms), 'completed');
      this.messages.set(message.id, {
        ...message,
        usage: { input_tokens: 184, output_tokens: 52 },
      });
      this.addTextPart(message.id, text);
    };

    multiUser(0, '（主机）这条由主机发出，不该显示发送人徽标。', { kind: 'host' });
    multiReply(800, '收到；下面两位访客的消息会各自带上徽标。');
    multiUser(1_600, '（访客 A）我把手机上的草稿同步到同一个会话。', {
      kind: 'guest',
      id: 'pair_demo_a',
      label: 'Jerry 的 iPhone',
    });
    multiReply(2_400, '访客 A 的消息已收到。');
    multiUser(3_200, '（访客 B）我这边的测试环境也复现了这个报错。', {
      kind: 'guest',
      id: 'pair_demo_b',
      label: '海外合作方东京办公室访客甲',
    });
    multiReply(4_000, '访客 B 的消息已收到；两位访客的徽标色相不同。');
    multiUser(4_800, '（访客 A）同一个 pairing 再发一条，色相保持一致。', {
      kind: 'guest',
      id: 'pair_demo_a',
      label: 'Jerry 的 iPhone',
    });
    multiReply(5_600, '同一位访客的色相一致。');
    multiUser(6_400, '（未知）这条消息的发送人没有归属记录。', { kind: 'unknown' });
    multiReply(7_200, '未知发送人用中性徽标，不冒充主机。');
    multiUser(8_000, '（老 daemon）这条消息没有 author 字段，不渲染任何徽标。');
    multiReply(8_800, '老 daemon 的整段会话都不出现徽标。');

    const single = 'ses_demo_author_single';
    const singleBase = stamp - 200_000;
    this.sessions.set(single, {
      id: single,
      title: '单访客会话：消息发送人',
      cwd: WORKSPACE,
      model: 'claude-sonnet-4-6',
      status: 'idle',
      created_at: at(singleBase, 0),
      updated_at: at(singleBase, 6_000),
      ...(this.multiAgents ? { agent: 'alpha' } : {}),
    });
    const singleUser = (ms: number, text: string, author?: Message['author']): void => {
      const message = this.newMessage(single, 'user', at(singleBase, ms));
      if (author) this.messages.set(message.id, { ...message, author });
      this.addTextPart(message.id, text);
    };
    const singleReply = (ms: number, text: string): void => {
      const message = this.newMessage(single, 'assistant', at(singleBase, ms), 'completed');
      this.messages.set(message.id, { ...message, usage: { input_tokens: 96, output_tokens: 30 } });
      this.addTextPart(message.id, text);
    };
    singleUser(0, '（主机）单个访客的会话里，主机消息同样不显示徽标。', { kind: 'host' });
    singleReply(800, '收到。');
    singleUser(1_600, '（访客）只有一个访客时只显示一位发送人。', {
      kind: 'guest',
      id: 'pair_demo_c',
      label: '访客小林',
    });
    singleReply(2_400, '访客小林的消息已收到。');
  }

  /**
   * T797 demo：一个作品（`nini-works/rainy-bookstore`）的媒体产物。
   *
   * 一条 assistant 消息里同时挂封面（image）、分镜（storyboard + 4 格）、配音
   * （audio）、预告片（video）。四张卡走**同一条**真实渲染路径：`file` part 的
   * `state.media` → `MediaArtifactPart` → `files.raw`（演示层是 `data:` URL，
   * 字节来自 `mockMedia.ts`，Range 语义真实可切）。
   */
  private seedMedia(): void {
    const sessionId = 'ses_demo_media';
    const base = Date.now() - 90_000;
    const at = (ms: number) => new Date(base + ms).toISOString();
    this.sessions.set(sessionId, {
      id: sessionId,
      title: '雨夜书店 · 分镜与配音',
      cwd: WORKSPACE,
      model: 'claude-sonnet-4-6',
      status: 'idle',
      created_at: at(0),
      updated_at: at(80_000),
      ...(this.multiAgents ? { agent: 'alpha' } : {}),
    });

    const user = this.newMessage(sessionId, 'user', at(0));
    this.addTextPart(user.id, '把第一章做成分镜 + 配音，顺手出一张封面和一支预告。');

    const reply = this.newMessage(sessionId, 'assistant', at(60_000), 'completed');
    this.messages.set(reply.id, { ...reply, usage: { input_tokens: 1_240, output_tokens: 520 } });
    this.addTextPart(
      reply.id,
      '第 1 章的 4 格分镜、配音、封面和 2 秒预告都生成好了。点封面看大图，' +
        '拖动进度条需要服务端支持 Range —— 不支持时只会显示进度，不能拖。',
    );

    const meta = (path: string) => mockMediaMeta(path);
    const cover = meta(MOCK_MEDIA_PATHS.cover);
    const episode = meta(MOCK_MEDIA_PATHS.episode);
    const video = meta(MOCK_MEDIA_PATHS.video);

    this.addMediaPart(reply.id, {
      key: 'cover',
      path: MOCK_MEDIA_PATHS.cover,
      mime: cover?.mime ?? 'image/png',
      media: {
        kind: 'image',
        title: '封面 · 雨夜书店',
        path: MOCK_MEDIA_PATHS.cover,
        mime: cover?.mime,
        size: cover?.size ?? 0,
        width: 576,
        height: 324,
      },
    });
    this.addMediaPart(reply.id, {
      key: 'storyboard',
      path: 'nini-works/rainy-bookstore/storyboard.json',
      mime: 'application/json',
      media: {
        kind: 'storyboard',
        title: '第 1 章分镜',
        path: 'nini-works/rainy-bookstore/storyboard.json',
        mime: 'application/json',
        size: 2048,
        panels: [
          { id: 'panel-01', path: MOCK_MEDIA_PATHS.panels[0], caption: '雨夜来客' },
          { id: 'panel-02', path: MOCK_MEDIA_PATHS.panels[1], caption: '旧书秘密' },
          { id: 'panel-03', path: MOCK_MEDIA_PATHS.panels[2], caption: '最后一页是空白的' },
          { id: 'panel-04', path: MOCK_MEDIA_PATHS.panels[3], caption: '他把店门又锁上了' },
        ],
      },
    });
    this.addMediaPart(reply.id, {
      key: 'audio',
      path: MOCK_MEDIA_PATHS.episode,
      mime: episode?.mime ?? 'audio/wav',
      media: {
        kind: 'audio',
        title: '第 1 章配音（2 秒样音）',
        path: MOCK_MEDIA_PATHS.episode,
        mime: episode?.mime,
        size: episode?.size ?? 0,
        duration_ms: 2000,
      },
    });
    this.addMediaPart(reply.id, {
      key: 'video',
      path: MOCK_MEDIA_PATHS.video,
      mime: video?.mime ?? 'video/mp4',
      media: {
        kind: 'video',
        title: '预告片（2 秒）',
        path: MOCK_MEDIA_PATHS.video,
        mime: video?.mime,
        size: video?.size ?? 0,
        duration_ms: 2000,
        poster: MOCK_MEDIA_PATHS.poster,
      },
    });
  }

  /** 一个 `file` part，`state.media` 就是媒体产物描述（T797 的线上形状）。 */
  private addMediaPart(
    messageId: string,
    input: { key: string; path: string; mime: string; media: Record<string, unknown> },
  ): void {
    const part: Part = {
      id: `prt_demo_media_${input.key}`,
      message_id: messageId,
      type: 'file',
      path: input.path,
      state: { mime: input.mime, media: input.media },
    };
    this.parts.set(part.id, part);
    this.appendPartId(messageId, part.id);
  }

  /**
   * Background jobs demo (running panel + the transcript's `background` tail):
   * two still running (so the badge shows `▣ 2`), one already exited (never
   * counted as unfinished, still listed by the jobs API).
   */
  private seedShellJobs(): void {
    const base = Date.now();
    const ago = (ms: number) => new Date(base - ms).toISOString();
    this.shellJobs = [
      {
        job_id: 'job_demo_build',
        session: 'ses_demo_fanout',
        command: 'pnpm -C apps/web build',
        status: 'running',
        started_at: ago(95_000),
        exit_code: null,
      },
      {
        job_id: 'job_demo_watch',
        session: 'ses_demo_fanout',
        command: 'vite build --watch',
        status: 'running',
        started_at: ago(210_000),
        exit_code: null,
      },
      {
        job_id: 'job_demo_lint',
        session: 'ses_demo_fanout',
        command: 'node scripts/e2e-scroll.mjs',
        status: 'exited',
        started_at: ago(600_000),
        exit_code: 0,
      },
      {
        // T1376 opencode demo session: an agent-owned background job.
        job_id: 'job_opencode_lint',
        session: 'ses_demo_opencode',
        command: 'opencode run --check',
        status: 'running',
        started_at: ago(40_000),
        exit_code: null,
      },
    ];
  }

  /* ------------------------------------------------------------ subagents */

  /**
   * N146 demo fixture. Three parents so one reload shows every state:
   *
   *   - `ses_demo_fanout` — 3 subagents, one still running (the badge shows
   *     「↳ 3 个子代理」 + a running count, the sheet shows a live elapsed time);
   *   - `ses_demo_single` — 1 subagent (a one-line fold);
   *   - `ses_demo_solo`   — an honest `total: 0` (no badge at all).
   *
   * The child rows are real `Session`s with `parent_id` + `kind: "subagent"`, so
   * the list's client-side hide is exercised by `?mock=1` too (the mock does not
   * filter `/api/sessions`, exactly like a pre-N140 service).
   */
  private seedSubagents(): void {
    const base = Date.now();
    const ago = (ms: number) => new Date(base - ms).toISOString();

    const seedParent = (
      id: string,
      title: string,
      status: Session['status'],
      updatedMsAgo: number,
      children: SubagentChild[],
      agent?: string,
    ): void => {
      const summary = summaryFromChildren(children);
      this.sessions.set(id, {
        id,
        title,
        cwd: WORKSPACE,
        model: 'claude-sonnet-4-6',
        status,
        created_at: ago(900_000),
        updated_at: ago(updatedMsAgo),
        parent_id: null,
        kind: 'root',
        ...(this.multiAgents && agent ? { agent } : {}),
        // `total: 0` is a summary a service may send; it must render no badge.
        subagent_summary: summary ?? { total: 0, running: 0, descendants: 0, children: [] },
      });
      this.childSummaries.set(id, children);
      for (const child of children) {
        this.sessions.set(child.id, {
          id: child.id,
          title: `${child.label} · 子代理`,
          cwd: WORKSPACE,
          model: 'claude-sonnet-4-6',
          status: child.status === 'running' ? 'running' : 'idle',
          created_at: child.started_at ?? ago(600_000),
          updated_at: child.finished_at ?? ago(60_000),
          parent_id: id,
          kind: 'subagent',
          label: child.label,
        });
      }
    };

    seedParent('ses_demo_fanout', '排查构建缓存失效', 'running', 60_000, [
      {
        id: 'ses_demo_fanout_explore',
        label: 'explore',
        status: 'done',
        started_at: ago(540_000),
        finished_at: ago(420_000),
        tool_calls: 14,
        tokens: 8120,
      },
      {
        id: 'ses_demo_fanout_plan',
        label: 'plan',
        status: 'done',
        started_at: ago(410_000),
        finished_at: ago(300_000),
        tool_calls: 6,
        tokens: 3120,
      },
      {
        id: 'ses_demo_fanout_review',
        label: 'review',
        status: 'running',
        started_at: ago(150_000),
        finished_at: null,
        tool_calls: 9,
        tokens: 5400,
      },
    ]);

    seedParent('ses_demo_single', '补齐接口文档', 'idle', 240_000, [
      {
        id: 'ses_demo_single_explore',
        label: 'explore',
        status: 'done',
        started_at: ago(700_000),
        finished_at: ago(560_000),
        tool_calls: 8,
        tokens: 4300,
      },
    ]);

    seedParent('ses_demo_solo', '整理发布检查单', 'idle', 420_000, []);

    // T1376 demo: an opencode-owned session with one running child and one
    // running job — both halves gated by that agent's capability map.
    seedParent(
      'ses_demo_opencode',
      'opencode 会话（子代理 + 后台任务）',
      'running',
      30_000,
      [
        {
          id: 'ses_demo_opencode_child',
          label: 'explore',
          status: 'running',
          started_at: ago(60_000),
          finished_at: null,
          tool_calls: 3,
          tokens: 1800,
        },
      ],
      'opencode',
    );

    // The parents' own turns, so opening one is not an empty conversation.
    this.seedExchange(
      'ses_demo_fanout',
      '让两个子代理分别看路由和计划，再让 review 检查依赖方向。',
      [
        {
          type: 'text',
          text: '已经拆给 3 个子代理：`explore`、`plan`、`review`；review 还在跑，结果会落回这个会话。',
        },
      ],
    );
    // §4 running：运行中的会话是在**做**事。给这个回合补一条只有工具调用的
    // assistant 消息，转录里就有 `⚙ 1 次工具调用 · 1 进行中` 这段运行标，
    // `e2e-running-motion.mjs` 断言它真的在呼吸（reduce 下停动画但不退色）。
    const inflight = this.newMessage(
      'ses_demo_fanout',
      'assistant',
      new Date(base - 20_000).toISOString(),
      'completed',
    );
    const reviewTool: Part = {
      id: uid('prt'),
      message_id: inflight.id,
      type: 'tool',
      tool: 'grep',
      state: { status: 'running', input: { pattern: 'no-restricted-imports' } },
    };
    this.parts.set(reviewTool.id, reviewTool);
    this.appendPartId(inflight.id, reviewTool.id);

    this.seedExchange('ses_demo_single', '顺手让子代理把 README 的脚本一节摘出来。', [
      { type: 'text', text: '`explore` 已完成，结论在子代理列表里。' },
    ]);
    this.seedExchange('ses_demo_solo', '发布前要检查哪些项？', [
      { type: 'text', text: '这个会话没有子代理：检查单、版本号、回滚脚本三项就够了。' },
    ]);

    // Read-only transcripts: the sheet's child view renders these.
    this.seedExchange('ses_demo_fanout_explore', '找出路由分发的所有入口。', [
      {
        type: 'text',
        text: '入口共 2 处：`src/app.ts` 的 `createApp()`，`src/server.ts` 的启动。',
      },
      {
        type: 'tool',
        tool: 'grep',
        state: {
          status: 'done',
          input: { pattern: 'createApp' },
          output: 'src/app.ts\nsrc/server.ts',
          duration_ms: 9,
        },
      },
    ]);
    this.seedExchange('ses_demo_fanout_plan', '给这次拆分列一个三步计划。', [
      {
        type: 'text',
        text: '1. 抽出 `handle()` 纯函数\n2. 错误映射单独一层\n3. 用现有 snapshot 用例做回归',
      },
    ]);
    this.seedExchange('ses_demo_fanout_review', '检查一下拆分后的依赖方向。', [
      { type: 'text', text: '正在读 `src/app.ts` 的 import 图…（这个子代理还在运行）' },
    ]);
    this.seedExchange('ses_demo_single_explore', '把 README 的脚本一节摘出来。', [
      { type: 'text', text: 'README 里只有 `pnpm dev` / `pnpm test` 两条脚本。' },
    ]);
  }

  /* ------------------------------------------------------------ fixtures */

  /**
   * N-noise demo fixture: the transcript shape a *real* session has.
   *
   * 用户反馈（2026-12-04）：「会话页面里充斥很多无效信息」。真实库里 87% 的
   * assistant 消息只有 `reasoning` + `tool`，旧视图给每条都画了消息头 + 工具卡。
   * `ses_demo_auth` 的第二回合刻意做成同一形状（5 条 tool-only + 1 条只有空
   * text part 的消息 + 1 条 system），这样 `?mock=1` 就能看到折叠效果。
   */
  private seedToolLoop(sessionId: string): void {
    const base = Date.now() - 90_000;
    const at = (ms: number) => new Date(base + ms).toISOString();

    const user = this.newMessage(sessionId, 'user', at(0));
    this.addTextPart(user.id, 'lint 一直卡在 12s，查一下是谁在拖慢，最后给个结论。');

    const noise = (
      ms: number,
      reasoningText: string,
      tools: Array<{
        tool: string;
        status: ToolState['status'];
        input: unknown;
        output?: unknown;
        error?: string;
        duration_ms?: number;
      }>,
    ) => {
      const message = this.newMessage(sessionId, 'assistant', at(ms), 'completed');
      this.messages.set(message.id, { ...message, usage: { reasoning_tokens: 640 } });
      const reasoning: Part = {
        id: uid('prt'),
        message_id: message.id,
        type: 'reasoning',
        text: reasoningText,
      };
      this.parts.set(reasoning.id, reasoning);
      this.appendPartId(message.id, reasoning.id);
      for (const item of tools) {
        const part: Part = {
          id: uid('prt'),
          message_id: message.id,
          type: 'tool',
          tool: item.tool,
          state: {
            status: item.status,
            input: item.input,
            output: item.output,
            error: item.error,
            duration_ms: item.duration_ms,
          },
        };
        this.parts.set(part.id, part);
        this.appendPartId(message.id, part.id);
      }
      return message;
    };

    noise(1_400, '先量一下 lint 的实际耗时分布。', [
      {
        tool: 'shell',
        status: 'done',
        input: { command: 'npx eslint . --format json > /tmp/lint.json' },
        output: '{"ok":true,"files":312}',
        duration_ms: 12_180,
      },
    ]);
    noise(15_000, '312 个文件里大概只有一个规则慢，按规则耗时排序。', [
      {
        tool: 'shell',
        status: 'done',
        input: {
          command:
            'jq -r ".[].messages[].ruleId" /tmp/lint.json | sort | uniq -c | sort -rn | head',
        },
        output: '   286 no-restricted-imports\n    24 import/order',
        duration_ms: 240,
      },
      {
        tool: 'read_file',
        status: 'done',
        input: { path: 'eslint.config.mjs' },
        output: 'export default tseslint.config(...)',
        duration_ms: 9,
      },
    ]);
    noise(23_500, '`no-restricted-imports` 每个文件都要解析一遍 import 图。', [
      {
        tool: 'grep',
        status: 'error',
        input: { pattern: 'no-restricted-imports' },
        output: undefined,
        error: 'ripgrep exited 2: no such file or directory: src/legacy',
        duration_ms: 41,
      },
    ]);
    // 只有空 text part 的消息：旧视图会留下一个空消息头，现在整行都不渲染。
    const blank = this.newMessage(sessionId, 'assistant', at(31_000), 'completed');
    this.addTextPart(blank.id, '   ');
    noise(33_000, '把这条规则的作用域收窄到 src 即可。', [
      {
        tool: 'shell',
        status: 'done',
        input: { command: 'npx eslint . --format json > /tmp/lint2.json' },
        output: '{"ok":true,"files":312}',
        duration_ms: 4_120,
      },
    ]);

    // 注入式 system 事件：真实库里 423 条，默认不渲染。
    const system = this.newMessage(sessionId, 'system', at(40_500));
    this.addTextPart(
      system.id,
      'New skills are available in addition to those previously listed:\n  <skill><id>ai-daily-digest</id>…',
    );

    const answer = this.newMessage(sessionId, 'assistant', at(41_000), 'completed');
    this.messages.set(answer.id, {
      ...answer,
      usage: { input_tokens: 9_120, output_tokens: 412 },
    });
    this.addTextPart(
      answer.id,
      '结论：慢在 `no-restricted-imports`（286 次命中，每次重建 import 图）。' +
        '把它的 `files` 收窄到 `src/**` 后，lint 从 12.2s 降到 4.1s；顺手修掉了 grep 里那条失效的旧路径。',
    );
  }

  /**
   * N-fixture：一整轮跑到一半 provider 挂了。
   *
   * 形状照抄真实库（`~/.nini/workspaces/default/nini.db`，2026-12-07
   * `ses_001a24e3d217f948ae016`）：用户问一句，助手连刷 20 次工具调用、跑了近
   * 6 分钟，最后那条 assistant 消息 **`parts` 为空**，失败只写在
   * `data.error="http_error"` 上（`provider_id` / `model` 同在）。
   *
   * 这一条在旧视图里完全看不见 —— 分组把「没有 part」当空消息丢掉，页面上只剩
   * `⚙ 20 次工具调用 · 5m59s`，用户以为它在偷懒。新视图必须自己说「本轮失败」。
   */
  private seedFailedTurn(): void {
    const sessionId = 'ses_demo_turn_error';
    const base = Date.now() - 420_000;
    const at = (ms: number) => new Date(base + ms).toISOString();

    this.sessions.set(sessionId, {
      id: sessionId,
      title: '升级 auth 依赖（provider 超时）',
      cwd: WORKSPACE,
      model: 'deepseek-flash',
      status: 'idle',
      created_at: at(0),
      updated_at: at(360_000),
      ...(this.multiAgents ? { agent: 'alpha' } : {}),
    });

    const user = this.newMessage(sessionId, 'user', at(0));
    this.addTextPart(user.id, '已经 gh auth login 过了，把 auth 依赖升到最新再跑一遍测试。');

    for (let index = 0; index < 3; index += 1) {
      const message = this.newMessage(
        sessionId,
        'assistant',
        at(index * 60_000 + 2_000),
        'completed',
      );
      this.messages.set(message.id, { ...message, usage: { reasoning_tokens: 180 } });
      const reasoning: Part = {
        id: uid('prt'),
        message_id: message.id,
        type: 'reasoning',
        text: '先确认 token 还在，再改 package.json。',
      };
      this.parts.set(reasoning.id, reasoning);
      this.appendPartId(message.id, reasoning.id);
      const part: Part = {
        id: uid('prt'),
        message_id: message.id,
        type: 'tool',
        tool: index === 2 ? 'grep' : 'shell',
        state: {
          status: 'done',
          input: index === 2 ? { pattern: 'gh auth' } : { command: 'npm test' },
          output: 'ok',
          duration_ms: 1_200,
        },
      };
      this.parts.set(part.id, part);
      this.appendPartId(message.id, part.id);
    }

    // 失败的那一条：一个 part 都没有，错误只写在 `data` 里。
    const failed = this.newMessage(sessionId, 'assistant', at(359_000), 'completed');
    this.messages.set(failed.id, {
      ...failed,
      usage: { input_tokens: 0, output_tokens: 0 },
      data: { error: 'http_error', provider_id: 'deepseek-mainland', model: 'deepseek-flash' },
    });
  }

  /**
   * N-fixture（2026-12-12，T717）：「答到一半失败」——正文已经流出来了，provider
   * 才断。这一轮**保留正文**、失败补在下面一行；把它当 `error` 块处理会把正文顶掉，
   * 用户会以为模型一个字都没答。
   */
  private seedProseAndError(): void {
    const sessionId = 'ses_demo_prose_error';
    const base = Date.now() - 300_000;
    const at = (ms: number) => new Date(base + ms).toISOString();

    this.sessions.set(sessionId, {
      id: sessionId,
      title: '重构上传重试（回答到一半断开）',
      cwd: WORKSPACE,
      model: 'deepseek-flash',
      status: 'idle',
      created_at: at(0),
      updated_at: at(180_000),
      ...(this.multiAgents ? { agent: 'alpha' } : {}),
    });

    const user = this.newMessage(sessionId, 'user', at(0));
    this.addTextPart(user.id, '把 upload.ts 的重试逻辑重构一下，先给结论再看代码。');

    const reply = this.newMessage(sessionId, 'assistant', at(1_000), 'completed');
    this.messages.set(reply.id, {
      ...reply,
      usage: { input_tokens: 812, output_tokens: 214 },
      data: { error: 'http_error', provider_id: 'deepseek-mainland', model: 'deepseek-flash' },
    });
    this.addTextPart(
      reply.id,
      '结论：把 `attempt` 计数从闭包里提出来，退避改成指数 + 抖动，三次都失败就把最后一次错误原样透传。下面是具体改法：',
    );
  }

  /**
   * N-fixture（T717）：steer 不占行，但**断开工具段**。
   *
   * 用户在两条工具之间插了一句（`data.steer_of` 指向开回合的 user 行），芯片挂在
   * 那条 user 行下面；前后两次工具是**两个 run**，不是一个 —— 折成一个会把「插话
   * 前」和「插话后」的调用说成同一段连续工具循环。
   */
  private seedSteerBreak(): void {
    const sessionId = 'ses_demo_steer_break';
    const base = Date.now() - 240_000;
    const at = (ms: number) => new Date(base + ms).toISOString();

    this.sessions.set(sessionId, {
      id: sessionId,
      title: '跑测试 + 插话让它顺手跑 lint',
      cwd: WORKSPACE,
      model: 'deepseek-flash',
      status: 'idle',
      created_at: at(0),
      updated_at: at(120_000),
      ...(this.multiAgents ? { agent: 'alpha' } : {}),
    });

    const user = this.newMessage(sessionId, 'user', at(0));
    this.addTextPart(user.id, '跑一下测试，失败的那条顺手修掉。');

    const tool = (ms: number, command: string, output: string) => {
      const message = this.newMessage(sessionId, 'assistant', at(ms), 'completed');
      const part: Part = {
        id: uid('prt'),
        message_id: message.id,
        type: 'tool',
        tool: 'shell',
        state: { status: 'done', input: { command }, output, duration_ms: 1_200 },
      };
      this.parts.set(part.id, part);
      this.appendPartId(message.id, part.id);
      return message;
    };

    tool(1_000, 'pnpm test', 'Tests  132 passed (132)');

    // The steer: a `user` row that open the *same* turn (ADR-0007).
    const steer = this.newMessage(sessionId, 'user', at(20_000), 'completed');
    this.messages.set(steer.id, {
      ...steer,
      data: { steer_of: user.id, steer_state: 'consumed', step: 1 },
    });
    this.addTextPart(steer.id, '顺便把 lint 也跑了，快一点。');

    tool(21_000, 'pnpm lint', '✓ 0 problems');

    const answer = this.newMessage(sessionId, 'assistant', at(40_000), 'completed');
    this.messages.set(answer.id, { ...answer, usage: { input_tokens: 640, output_tokens: 96 } });
    this.addTextPart(answer.id, '测试与 lint 都跑完了：132 条通过，lint 0 问题。');
  }

  private seedExchange(
    sessionId: string,
    userText: string,
    assistant: Array<
      { type: 'text'; text: string } | { type: 'tool'; tool: string; state: ToolState }
    >,
  ): void {
    const base = Date.now() - 600_000;
    const user = this.newMessage(sessionId, 'user', new Date(base).toISOString());
    this.addTextPart(user.id, userText);
    const reply = this.newMessage(
      sessionId,
      'assistant',
      new Date(base + 1500).toISOString(),
      'completed',
    );
    this.messages.set(reply.id, { ...reply, usage: { input_tokens: 812, output_tokens: 214 } });
    for (const block of assistant) {
      if (block.type === 'text') {
        this.addTextPart(reply.id, block.text);
      } else {
        const part: Part = {
          id: uid('prt'),
          message_id: reply.id,
          type: 'tool',
          tool: block.tool,
          state: block.state,
        };
        this.parts.set(part.id, part);
        this.appendPartId(reply.id, part.id);
      }
    }
  }

  private newMessage(
    session: string,
    role: Message['role'],
    createdAt = now(),
    status?: Message['status'],
  ): Message {
    const message: Message = { id: uid('msg'), session, role, created_at: createdAt, status };
    this.messages.set(message.id, message);
    const order = this.messageOrder.get(session) ?? [];
    this.messageOrder.set(session, [...order, message.id]);
    return message;
  }

  private addTextPart(messageId: string, text: string): TextPart {
    const part: TextPart = { id: uid('prt'), message_id: messageId, type: 'text', text };
    this.parts.set(part.id, part);
    this.appendPartId(messageId, part.id);
    return part;
  }

  private appendPartId(messageId: string, partId: string): void {
    const order = this.partOrder.get(messageId) ?? [];
    this.partOrder.set(messageId, [...order, partId]);
  }

  private messagesWithParts(sessionId: string): Message[] {
    return (this.messageOrder.get(sessionId) ?? [])
      .map((messageId) => this.messages.get(messageId))
      .filter((message): message is Message => message !== undefined)
      .map((message) => ({
        ...message,
        parts: (this.partOrder.get(message.id) ?? [])
          .map((partId) => this.parts.get(partId))
          .filter((part): part is Part => part !== undefined),
      }));
  }

  /**
   * Same window/paging contract as the service (`routes.list_messages`): newest
   * page by default, `before` walks back, `seq` is the 1-based window ordinal.
   */
  private messagePage(
    sessionId: string,
    rawLimit: string | null,
    rawBefore: string | null,
  ): { items: (Message & { seq: number })[]; hasMore: boolean; oldestSeq: number | null } {
    const all = this.messagesWithParts(sessionId);
    const window = all.length > 1000 ? all.slice(-1000) : all;
    let end = window.length;
    if (rawBefore) {
      const token = rawBefore.trim();
      if (/^\d+$/.test(token)) end = Math.max(0, Math.min(Number(token) - 1, window.length));
      else
        end = Math.max(
          0,
          window.findIndex((message) => message.id === token),
        );
    }
    const limit = rawLimit ? Math.max(1, Math.min(Number(rawLimit) || 200, 1000)) : 200;
    const start = Math.max(0, end - limit);
    const items = window
      .slice(start, end)
      .map((message, index) => ({ ...message, seq: start + index + 1 }));
    return { items, hasMore: start > 0, oldestSeq: start + 1 <= end ? start + 1 : null };
  }

  /* -------------------------------------------------------------- events */

  private nextSeq(): number {
    this.seq += 1;
    return this.seq;
  }

  /**
   * Deterministic demo payload for `GET /api/insights/context` (`?mock=1`).
   * Days walk backwards from today and ratios cycle, so the 7/30/90-day
   * switches show different windows instead of one repeated number.
   */
  private insightPayload(days: number, limit: number): Record<string, unknown> {
    const ratios = [0.31, 0.24, 0.18, 0.36, 0.28, 0.22, 0.42, 0.15, 0.47, 0.26];
    const series: Array<Record<string, unknown>> = [];
    const totals = { none: 0, message_count: 0, char_count: 0, both: 0, unknown: 0 };
    let totalSteps = 0;
    let weightedSum = 0;
    for (let index = 0; index < days; index += 1) {
      const day = new Date(Date.now() - (days - 1 - index) * 86_400_000);
      const ratio = ratios[index % ratios.length] ?? 0.3;
      const steps = 140 + ((index * 37) % 110);
      const none = Math.round(steps * 0.52);
      const messageCount = Math.round(steps * 0.24);
      const charCount = Math.round(steps * 0.12);
      const both = Math.round(steps * 0.06);
      const unknown = Math.max(0, steps - none - messageCount - charCount - both);
      const triggers = {
        none,
        message_count: messageCount,
        char_count: charCount,
        both,
        unknown,
      };
      series.push({
        date: day.toISOString().slice(0, 10),
        steps,
        cached_ratio: ratio,
        non_cached: Math.round(steps * 24_000 * (1 - ratio)),
        triggers,
      });
      totalSteps += steps;
      weightedSum += steps * ratio;
      for (const key of Object.keys(totals) as Array<keyof typeof totals>) {
        totals[key] += triggers[key];
      }
    }
    const sessions = [...this.sessions.values()]
      .slice(0, Math.min(limit, 12))
      .map((session, index) => {
        const ratio = ratios[(index + 2) % ratios.length] ?? 0.2;
        const steps = 3 + ((index * 7) % 22);
        let triggers: Record<string, number>;
        if (index % 3 === 0) triggers = { char_count: steps };
        else if (index % 3 === 1) triggers = { message_count: Math.max(1, steps - 2), both: 2 };
        else triggers = { none: steps };
        return {
          id: session.id,
          title: session.title,
          steps,
          cached_ratio: ratio,
          non_cached: Math.round(((index + 1) * 419_316) / (1 + index * 0.2)),
          triggers,
        };
      })
      .sort((left, right) => right.non_cached - left.non_cached);

    return {
      window_days: days,
      generated_at: now(),
      steps: { total: totalSteps, measured: Math.max(0, totalSteps - 90) },
      cached_ratio: {
        weighted: totalSteps > 0 ? weightedSum / totalSteps : 0,
        p50: 0.044,
        p90: 0.985,
      },
      non_cached_tokens: {
        total: series.reduce((sum, point) => sum + Number(point.non_cached), 0),
        per_turn_p50: 60_000,
      },
      triggers: totals,
      series,
      sessions,
      // Deterministic context health: a 7-day window is healthy, while 30/90
      // days reproduce the "floor pushed out of the fetch window" signal so
      // `?mock=1` can show both states. Matches the contract example numbers.
      context_health: {
        window_moved_steps: Math.round(days * 1.7),
        floor_lost_steps: days >= 30 ? Math.round(days * 0.27) : 0,
        refetched_steps: days >= 30 ? Math.round(days * 0.27) : 0,
        avg_rows_fetched: 312.5,
      },
    };
  }

  /**
   * Deterministic demo payload for `GET /api/insights/delivery` (`?mock=1`).
   *
   * 7 days is a healthy window (evictions under the 3 % budget); 30/90 days
   * cross it, so the switch demonstrates both the plain and the warn state of
   * the delivery column.
   */
  private deliveryPayload(days: number): Record<string, unknown> {
    const steered = 42;
    const queuedBusy = 30;
    const dropped = { timeout: 3, no_boundary: 1, aborted: 1, failed: 0, user: 1 };
    const evicted = days >= 30 ? 6 : 1;
    const turns = 397;
    const broken = 4;
    const evict = evicted / steered;
    return {
      generated_at: now(),
      window_days: days,
      counts: {
        steered,
        dropped,
        broken,
        break_failed: 1,
        evicted_total: evicted,
        queued_busy: queuedBusy,
        turns,
      },
      rates: {
        steer_used: {
          value: steered / (steered + queuedBusy),
          insufficient: false,
          sample: steered + queuedBusy,
        },
        steer_timeout: {
          value: dropped.timeout / (steered + Object.values(dropped).reduce((a, b) => a + b, 0)),
          insufficient: false,
          sample: steered + Object.values(dropped).reduce((a, b) => a + b, 0),
        },
        steer_evict: { value: evict, insufficient: false, sample: steered },
        break: { value: broken / turns, insufficient: false, sample: turns },
      },
      step_lag: { p50: 1.5, p95: 4, samples: 40 },
      flags: { steer_evict_over_budget: evict > 0.03, steer_evict_threshold: 0.03 },
    };
  }

  private emit(
    type: NiniEvent['type'],
    session: string | null,
    data: Record<string, unknown>,
  ): void {
    const event: NiniEvent = { v: 1, seq: this.nextSeq(), ts: now(), type, session, data };
    for (const listener of this.listeners) listener.push(event);
  }

  private setSessionStatus(sessionId: string, status: Session['status']): void {
    const session = this.sessions.get(sessionId);
    if (!session) return;
    const updated: Session = { ...session, status, updated_at: now() };
    this.sessions.set(sessionId, updated);
    this.emit('session.updated', sessionId, { session: updated });
  }

  /* ------------------------------------------------------ Transport: REST */

  async request<T>(method: string, path: string, body?: unknown): Promise<T> {
    const url = new URL(path, 'http://mock.local');
    const pathname = url.pathname;
    const query = url.searchParams;
    const payload = (body && typeof body === 'object' ? body : {}) as Record<string, unknown>;
    const ok = (value: unknown): T => value as T;

    if (method === 'GET' && pathname === '/health') {
      return ok({ ok: true, name: 'nini-mock', version: '0.1.0-mock' });
    }
    if (method === 'GET' && pathname === '/api/info') {
      return ok({
        server_id: MOCK_SERVER_ID,
        name: 'nini-mock',
        version: '0.1.0-mock',
        protocol: 1,
        workspace: WORKSPACE,
        // R-2 / 复审 P2-4：mock 必须能表达「当前连接」的身份，否则多主机注册表
        // 在 demo 里永远没有 current（R2-13 无从落测）。
        user_id: MOCK_USER_ID,
        capabilities: [
          'files',
          'files.search',
          // T797 — 媒体：字节路由 + 生成器。两张位可以单独关（降级演示）。
          ...(this.withFilesRaw ? ['files.raw'] : []),
          ...(this.withMediaGenerate ? ['media.generate'] : []),
          'skills',
          'pty',
          'permissions',
          'questions',
          'insights.context',
          'sessions.subagents',
          'shell.background',
          'sessions.jobs',
          'mock',
          ...(this.withProjects ? ['projects.list', 'workspaces'] : []),
          ...(this.multiAgents ? ['agents.multi'] : []),
          ...(this.multiAgents && this.withAgentHistory ? ['agents.history'] : []),
          ...(this.multiAgents ? ['agents.manage'] : []),
          // T800 — `?mock=1&relay=…` advertises §49's capability bit.
          ...(this.relayMode ? ['relay.pairings'] : []),
          // T805 — `?mock=1&guestPolicy=on|empty` advertises the §43 policy bit.
          ...(this.guestPolicyMode ? [GUEST_POLICY_CAPABILITY] : []),
        ],
        // §49.5 / T1301 — every current daemon answers the caller's role.
        actor_role: this.actorRole,
        model: 'echo',
        model_source: 'echo',
        provider_id: null,
        ...(this.multiAgents ? { agents: this.agentsPayload() } : {}),
      });
    }
    /* T800 — 配对管理（别人连我；contract §49）：三个演示态 + 生成/撤销/轮换。 */
    if (this.relayMode && method === 'GET' && pathname === '/api/relay/pairings') {
      const enabled = this.relayMode !== 'off';
      return ok({
        enabled,
        connected: enabled,
        relay_url: 'wss://relay.example/v1/agent',
        machine_id: 'mac-mock-1',
        paired_clients: enabled ? 2 : 0,
        pairings: enabled ? this.pairingRows : [],
        capability: { device_names: false },
      });
    }
    if (this.relayMode && method === 'POST' && pathname === '/api/relay/pair') {
      // T1014: mirror the relay — omitted TTL ⇒ default 300 s, capped at 3600 s
      // (`nini-relay/app.py` `min(payload.ttl or pairing_ttl, max_pairing_ttl)`).
      const requested = typeof payload.ttl === 'number' ? payload.ttl : 300;
      const ttl = Math.min(requested, 3600);
      const expiresAt = new Date(Date.now() + ttl * 1000).toISOString();
      const rowId = String(this.pairingRows.length + 1).padStart(32, '0');
      this.pairingRows = [
        ...this.pairingRows,
        {
          pairing_id: rowId,
          label: '',
          created_at: new Date().toISOString(),
          expires_at: expiresAt,
          revoked_at: null,
          user_id: 'u_demo_new',
          user_name: null,
        },
      ];
      return ok({
        code: 'AB12C-DE34F',
        // §49.1 ships the digest next to the plaintext; the demo keeps one so a
        // screenshot/review can prove the UI drops it.
        id: 'demo-digest-not-for-display',
        created_at: new Date().toISOString(),
        expires_at: expiresAt,
        relay_url: 'wss://relay.example/v1/agent',
        machine_id: 'mac-mock-1',
        single_use: payload.single_use === true,
      });
    }
    if (this.relayMode && method === 'DELETE' && pathname.startsWith('/api/relay/pairings/')) {
      const id = pathname.slice('/api/relay/pairings/'.length);
      this.pairingRows = this.pairingRows.map((row) =>
        row.pairing_id === id ? { ...row, revoked_at: new Date().toISOString() } : row,
      );
      return ok({ revoked: true });
    }
    if (this.relayMode && method === 'POST' && pathname === '/api/relay/rotate-key') {
      return ok({ machine_key: 'demo-key-rotated', rotated_at: new Date().toISOString() });
    }
    /* T805 — 访客权限（§43.6 / §43.5.2 / §43.7）演示路由。 */
    if (this.guestPolicyMode && method === 'GET' && pathname === '/api/policy/guest') {
      return ok(this.guestPolicyPayload());
    }
    if (this.guestPolicyMode && method === 'PUT' && pathname === '/api/policy/guest') {
      const nextDefault =
        payload.default && typeof payload.default === 'object'
          ? (payload.default as Record<string, unknown>)
          : {};
      for (const [capability, value] of Object.entries(nextDefault)) {
        if (
          capability in this.guestPolicyDefault &&
          (value === 'allow' || value === 'ask' || value === 'deny')
        ) {
          this.guestPolicyDefault[capability] = value;
        }
      }
      const approval =
        payload.approval && typeof payload.approval === 'object'
          ? (payload.approval as Record<string, unknown>)
          : null;
      if (approval) {
        if (approval.mode === 'deny' || approval.mode === 'ask-host') {
          this.guestPolicyApproval.mode = approval.mode;
        }
        if (
          typeof approval.timeout_s === 'number' &&
          Number.isFinite(approval.timeout_s) &&
          approval.timeout_s > 0
        ) {
          this.guestPolicyApproval.timeout_s = approval.timeout_s;
        }
      }
      return ok(this.guestPolicyPayload());
    }
    if (this.guestPolicyMode && method === 'GET' && pathname === '/api/policy/guest/denied') {
      const rawLimit = Number(query.get('limit') ?? '50');
      const limit = Number.isFinite(rawLimit) && rawLimit >= 0 ? rawLimit : 50;
      const items = limit === 0 ? [] : this.guestDenied.slice(-limit);
      return ok({ items, total: this.guestDenied.length });
    }
    if (this.guestPolicyMode && method === 'GET' && pathname === '/api/permissions') {
      return ok({ items: this.guestApprovals, total: this.guestApprovals.length });
    }
    const guestPermissionMatch = /^\/api\/permissions\/([^/]+)$/.exec(pathname);
    if (this.guestPolicyMode && guestPermissionMatch && method === 'POST') {
      const requestId = decodeURIComponent(guestPermissionMatch[1] ?? '');
      const row = this.guestApprovals.find((item) => item.id === requestId);
      if (row) {
        if (row.status === 'pending') {
          row.status = 'resolved';
          row.decision = payload.decision === 'deny' ? 'deny' : 'allow';
          row.by = typeof payload.by === 'string' ? payload.by : 'web';
          row.resolved_at = new Date().toISOString();
        }
        const requester =
          row.requested_by && typeof row.requested_by === 'object'
            ? (row.requested_by as Record<string, unknown>)
            : null;
        return ok({
          ok: true,
          request_id: requestId,
          decision: row.decision,
          status: 'resolved',
          by: row.by,
          scope: 'once',
          tool: null,
          host_only: true,
          requested_by: requester,
          channel: requester?.channel ?? null,
        });
      }
    }
    if (method === 'GET' && pathname === '/api/agents') {
      if (!this.multiAgents) {
        throw new NiniApiError(404, 'agents_unsupported', 'this daemon runs a single agent');
      }
      return ok(this.agentsPayload());
    }
    /* 「添加 Agent」: presets, create one, remove one (`agents.manage`). */
    if (method === 'GET' && pathname === '/api/agents/presets') {
      if (!this.multiAgents) {
        throw new NiniApiError(404, 'agents_unsupported', 'this daemon runs a single agent');
      }
      return ok(this.agentPresetsPayload());
    }
    if (method === 'POST' && pathname === '/api/agents') {
      if (!this.multiAgents) {
        throw new NiniApiError(404, 'agents_unsupported', 'this daemon runs a single agent');
      }
      return ok(this.addAgent(payload));
    }
    const agentDeleteMatch = /^\/api\/agents\/([^/]+)$/.exec(pathname);
    if (method === 'DELETE' && agentDeleteMatch) {
      if (!this.multiAgents) {
        throw new NiniApiError(404, 'agents_unsupported', 'this daemon runs a single agent');
      }
      return ok(this.removeAgentRow(decodeURIComponent(agentDeleteMatch[1] ?? '')));
    }
    /* phase 4: one agent's own session log + adopt (`/import` is the alias) */
    const historyMatch = /^\/api\/agents\/([^/]+)\/sessions(?:\/(?:adopt|import))?$/.exec(pathname);
    if (historyMatch) {
      if (!this.multiAgents || !this.withAgentHistory) {
        throw new NiniApiError(
          501,
          'agent_history_unsupported',
          'this agent does not expose its session history',
        );
      }
      const agentId = decodeURIComponent(historyMatch[1] ?? '');
      if (!this.agentsPayload().items.some((agent) => agent.id === agentId)) {
        throw new NiniApiError(404, 'agent_not_found', `unknown agent ${agentId}`);
      }
      const seeds = this.historySeeds(agentId);
      if (method === 'POST' && (pathname.endsWith('/adopt') || pathname.endsWith('/import'))) {
        return ok(this.adoptHistorySession(agentId, seeds, payload));
      }
      if (method === 'GET') {
        const limit = Math.max(1, Math.min(200, Number(query.get('limit') ?? '50') || 50));
        const start = Math.max(0, Number(query.get('before') ?? '0') || 0);
        const slice = seeds.slice(start, start + limit);
        const next = start + slice.length;
        const more = next < seeds.length;
        return ok({
          items: slice,
          has_more: more,
          next_before: more ? String(next) : null,
        });
      }
    }
    if (method === 'GET' && pathname === '/api/providers') {
      // Mock is the zero-backend demo: no real catalogue, so the model panel
      // shows the "echo 演示" guidance instead of pretending to list providers.
      return ok({ default: null, providers: [] });
    }
    if (method === 'GET' && pathname === '/api/models') {
      return ok([]);
    }
    if (method === 'PUT' && pathname === '/api/providers/default') {
      throw new NiniApiError(400, 'mock_readonly', 'mock 模式不能切换真实模型');
    }
    if (method === 'GET' && pathname === '/api/insights/context') {
      // `?mock=1` demos the dashboard without a backend (see InsightsPage).
      const days = Math.max(1, Math.min(365, Number(query.get('days') ?? '7') || 7));
      const limit = Math.max(1, Math.min(200, Number(query.get('limit') ?? '50') || 50));
      return ok(this.insightPayload(days, limit));
    }
    if (method === 'GET' && pathname === '/api/insights/delivery') {
      const days = Math.max(1, Math.min(365, Number(query.get('days') ?? '7') || 7));
      return ok(this.deliveryPayload(days));
    }
    /* `?mock=1&projects=1`: the project switcher + 「＋ 新建项目…」 demo. */
    if (this.withProjects && method === 'GET' && pathname === '/api/projects') {
      return ok({ items: this.projectRows.map((row) => ({ ...row })) });
    }
    if (this.withProjects && method === 'POST' && pathname === '/api/workspaces') {
      return ok({ root: this.addProject(payload) });
    }
    if (pathname === '/api/sessions' && method === 'GET') {
      // T730 — the demo daemon answers the two fields a real service sends and
      // the ADR's `replicas` reconcile needs to judge a scope **complete**:
      // `pinned` (an empty block here) and a truthful `has_more`/`next_before`.
      // Omitting `pinned` would mean 「pin lookup failed」 and, by design, no
      // scope could ever be demoted in the demo.
      //
      // `?agent=` is honoured for the same reason: the scoped round trip is the
      // only one that may mark a copy (ADR §v2.1-2), so the demo has to be able
      // to produce one.
      const agent = query.get('agent');
      const items = [...this.sessions.values()].filter(
        (row) => !agent || row.agent === undefined || row.agent === agent,
      );
      return ok({ items, has_more: false, next_before: null, pinned: [] });
    }
    if (pathname === '/api/sessions' && method === 'POST') {
      return ok(
        this.createSession({
          title: typeof payload.title === 'string' ? payload.title : undefined,
          cwd: typeof payload.cwd === 'string' ? payload.cwd : undefined,
          model: typeof payload.model === 'string' ? payload.model : undefined,
          agent: typeof payload.agent === 'string' ? payload.agent : undefined,
        }),
      );
    }

    const sessionMatch =
      /^\/api\/sessions\/([^/]+)(?:\/(snapshot|messages|prompt|abort|children))?$/.exec(pathname);
    if (sessionMatch) {
      const sessionId = decodeURIComponent(sessionMatch[1] ?? '');
      const action = sessionMatch[2] ?? '';
      if (method === 'DELETE' && !action) {
        this.deleteSession(sessionId);
        return ok(undefined);
      }
      if (method === 'GET' && action === 'snapshot') {
        const session = this.sessions.get(sessionId);
        if (!session) throw new NiniApiError(404, 'not_found', '会话不存在');
        const page = this.messagePage(sessionId, query.get('limit'), query.get('before'));
        return ok({
          session,
          messages: page.items,
          last_seq: this.seq,
          has_more: page.hasMore,
          oldest_seq: page.oldestSeq,
        });
      }
      if (method === 'GET' && action === 'messages') {
        const page = this.messagePage(sessionId, query.get('limit'), query.get('before'));
        return ok({ items: page.items, has_more: page.hasMore, oldest_seq: page.oldestSeq });
      }
      if (method === 'POST' && action === 'prompt') {
        const messageId = this.prompt(sessionId, String(payload.text ?? ''));
        return ok({ message_id: messageId });
      }
      if (method === 'POST' && action === 'abort') {
        this.abort(sessionId);
        return ok(undefined);
      }
      if (method === 'GET' && action === 'children') {
        // N140: every subagent of one parent. Unknown parents answer `[]` so an
        // older row cannot make the drawer spin.
        return ok({ items: this.childSummaries.get(sessionId) ?? [] });
      }
    }

    /* background shell jobs (`shell.background`): list by session + end one */
    if (pathname === '/api/shell/jobs' && method === 'GET') {
      const session = query.get('session') ?? '';
      const items = this.shellJobs
        .filter((job) => !session || job.session === session)
        .map(({ job_id, command, status, started_at, exit_code }) => ({
          job_id,
          command,
          status,
          started_at,
          exit_code,
        }));
      return ok({ items });
    }
    const jobMatch = /^\/api\/shell\/jobs\/([^/]+)$/.exec(pathname);
    if (jobMatch && method === 'DELETE') {
      const jobId = decodeURIComponent(jobMatch[1] ?? '');
      this.shellJobs = this.shellJobs.filter((job) => job.job_id !== jobId);
      return ok(undefined);
    }

    const permissionMatch = /^\/api\/permissions\/([^/]+)$/.exec(pathname);
    if (permissionMatch && method === 'POST') {
      this.resolvePermission(
        decodeURIComponent(permissionMatch[1] ?? ''),
        payload.decision === 'deny' ? 'deny' : 'allow',
      );
      return ok(undefined);
    }

    /* 决策卡（`question`）：契约 §3 的两条路由。 */
    if (method === 'GET' && pathname === '/api/questions') {
      const session = query.get('session') ?? '';
      const items = [...this.questions.values()]
        .filter((request) => !session || request.session === session)
        .filter((request) => !this.questionAnswers.has(request.id))
        .sort((a, b) => a.created_at.localeCompare(b.created_at));
      return ok({ questions: items });
    }
    const questionMatch = /^\/api\/questions\/([^/]+)$/.exec(pathname);
    if (questionMatch && method === 'POST') {
      const id = decodeURIComponent(questionMatch[1] ?? '');
      const answers = payload.answers;
      if (
        !Array.isArray(answers) ||
        answers.some((row) => !Array.isArray(row) || row.some((value) => typeof value !== 'string'))
      ) {
        throw new NiniApiError(400, 'bad_answers', 'answers must be string[][]');
      }
      const request = this.questions.get(id);
      if (!request) throw new NiniApiError(404, 'unknown_question', `unknown question ${id}`);
      const by = payload.by === 'cli' || payload.by === 'mobile' ? payload.by : 'web';
      const stored = this.answerQuestion(id, answers as string[][], by);
      return ok({
        ok: true,
        request_id: id,
        status: stored.by === 'system' ? 'expired' : 'resolved',
        answers: stored.answers,
        by: stored.by,
        tool_call_id: request.tool_call_id,
      });
    }

    /**
     * T797 — `GET /api/files/raw`（媒体字节）。
     *
     * 真服务返回的是字节流 + `Accept-Ranges` + `ETag`；transport 只能传 JSON，
     * 所以这里把字节装成 base64，配合 `status` / `content-range` / `accept-ranges`
     * 一起回 —— `/api/files/raw` 的 200 / 206 / 416 语义在 `mockRawRead` 里是真的
     * （不是写死的布偶）。`?range=off` 让 HEAD / GET 都不广告 Range，用来演示
     * 「该服务不支持拖动」。
     */
    if (pathname === '/api/files/raw' && (method === 'GET' || method === 'HEAD')) {
      if (!this.withFilesRaw) {
        throw new NiniApiError(404, 'not_found', 'files.raw is not advertised');
      }
      const target = query.get('path') ?? '';
      const range = query.get('range');
      const read = mockRawRead(target, range);
      const meta = mockMediaMeta(target);
      const acceptRanges = query.get('range') === 'off' ? null : (meta?.acceptRanges ?? null);
      if (method === 'HEAD') {
        return ok({
          status: read.status,
          mime: meta?.mime ?? null,
          size: meta?.size ?? 0,
          etag: meta?.etag ?? null,
          accept_ranges: acceptRanges,
        });
      }
      return ok({
        status: read.status,
        mime: read.headers['content-type'] ?? null,
        size: read.bytes.length,
        etag: read.headers.etag ?? null,
        accept_ranges: acceptRanges,
        content_range: read.headers['content-range'] ?? null,
        bytes_base64: read.status === 416 ? '' : bytesToBase64(read.bytes),
      });
    }
    if (method === 'GET' && pathname === '/api/files/tree') {
      const path = query.get('path') ?? '.';
      const depth = Number(query.get('depth') ?? '2');
      return ok({ path, depth, children: this.fileTreeNodes(path, depth) });
    }
    if (method === 'GET' && pathname === '/api/files/content') {
      return ok(this.fileContent(query.get('path') ?? ''));
    }
    if (method === 'PUT' && pathname === '/api/files/content') {
      return ok(
        this.saveFile(
          String(payload.path ?? ''),
          String(payload.content ?? ''),
          typeof payload.expected_hash === 'string' ? payload.expected_hash : undefined,
        ),
      );
    }
    if (method === 'GET' && pathname === '/api/files/diff') {
      const path = query.get('path') ?? '';
      return ok({ path, diff: this.fileDiff(path) });
    }
    /* `@` panel: the demo skills registry (49 rows) so paging is visible, and a
     * small file index so the mixed `@` query still shows a Files group. */
    if (method === 'GET' && pathname === '/api/skills') {
      return ok({ items: MOCK_SKILLS, count: MOCK_SKILLS.length });
    }
    if (method === 'GET' && pathname === '/api/files/search') {
      const needle = (query.get('q') ?? '').trim().toLowerCase();
      const limit = Number(query.get('limit') ?? '20');
      const items = MOCK_FILE_HITS.filter((item) => !needle || item.toLowerCase().includes(needle))
        .slice(0, limit)
        .map((item) => ({
          path: item,
          kind: item.includes('.') ? 'file' : 'dir',
          size: 1024,
        }));
      return ok({ items });
    }
    if (method === 'POST' && pathname === '/api/pty') {
      return ok({
        pty_id: this.createPty({
          cwd: typeof payload.cwd === 'string' ? payload.cwd : undefined,
          cols: Number(payload.cols ?? 80),
          rows: Number(payload.rows ?? 24),
        }),
      });
    }

    throw new NiniApiError(404, 'not_found', `mock 没有路由 ${method} ${pathname}`);
  }

  /* ---------------------------------------------------- Transport: events */

  events(_since = 0, options: EventOptions = {}): AsyncIterable<NiniEvent> {
    const queue = new MockQueue();
    this.listeners.add(queue);
    options.onStatus?.('connecting');
    const hello = setTimeout(() => {
      if (this.closed) return;
      options.onStatus?.('connected');
      queue.push({
        v: 1,
        seq: this.nextSeq(),
        ts: now(),
        type: 'server.hello',
        session: null,
        data: {
          server_id: MOCK_SERVER_ID,
          name: 'nini-mock',
          version: '0.1.0-mock',
          protocol: 1,
          workspace: WORKSPACE,
        },
      });
    }, 20);
    if (!this.heartbeatTimer) {
      this.heartbeatTimer = setInterval(() => {
        this.emit('server.heartbeat', null, {
          uptime_s: Math.round((Date.now() - this.startedAt) / 1000),
        });
      }, 30_000);
    }
    const onAbort = (): void => {
      clearTimeout(hello);
      this.listeners.delete(queue);
      queue.finish();
    };
    options.signal?.addEventListener('abort', onAbort, { once: true });
    return queue;
  }

  /* -------------------------------------------------------- Transport: PTY */

  async openPty(options: PtyOptions): Promise<PtyHandle> {
    const id = this.createPty(options);
    const state = this.ptys.get(id);
    if (!state) throw new NiniApiError(404, 'not_found', 'pty 不存在');
    const handle = new MockPtyHandle(id, this, state, () => {
      this.ptys.delete(id);
    });
    return handle;
  }

  close(): void {
    this.closed = true;
    if (this.heartbeatTimer) clearInterval(this.heartbeatTimer);
    this.heartbeatTimer = null;
    for (const listener of this.listeners) listener.finish();
    this.listeners.clear();
    for (const state of this.ptys.values()) {
      for (const listener of state.statusListeners) listener('disconnected', '连接已关闭');
    }
    this.ptys.clear();
  }

  /** Background silence: stop the mock heartbeat, keep the mock connectable. */
  suspend(): void {
    if (this.heartbeatTimer) clearInterval(this.heartbeatTimer);
    this.heartbeatTimer = null;
    for (const listener of this.listeners) listener.finish();
    this.listeners.clear();
  }

  /* -------------------------------------------------------------- sessions */

  /* ---------------------------------------------------------- T805 policy */

  /** `GET/PUT /api/policy/guest` response shape (§43.6). */
  private guestPolicyPayload(): Record<string, unknown> {
    return {
      default: { ...this.guestPolicyDefault },
      codes: {},
      effective: {},
      capabilities: [...MOCK_GUEST_CAPABILITIES],
      approval: { ...this.guestPolicyApproval },
    };
  }

  /**
   * ADR-0006 demo catalogue. `beta` is deliberately stopped with an error so
   * `?mock=1` shows the warning badge and its tooltip without a real daemon.
   */
  private agentsPayload(): {
    items: Array<{
      id: string;
      name: string;
      transport: string;
      default: boolean;
      running: boolean;
      capabilities: Record<string, unknown>;
      error: string | null;
      auth?: unknown;
    }>;
    default: string;
  } {
    const base = [
      {
        id: 'alpha',
        name: 'Claude Code',
        transport: 'stdio',
        default: true,
        running: true,
        capabilities: {},
        error: null,
      },
      {
        id: 'beta',
        name: 'Codex',
        transport: 'ws',
        default: false,
        running: false,
        capabilities: {},
        error: 'handshake failed: ws://127.0.0.1:4100 refused',
      },
      {
        // T1376 demo: an agent that owns subagents + its own background jobs
        // (opencode's `sessions.subagents` / `sessions.jobs` bits).
        id: 'opencode',
        name: 'OpenCode',
        transport: 'stdio',
        default: false,
        running: true,
        capabilities: { 'sessions.subagents': true, 'sessions.jobs': true },
        error: null,
      },
    ];
    const added = [...this.addedAgents.values()].map((row) => ({
      id: row.id,
      name: row.name,
      transport: 'stdio',
      default: false,
      running: true,
      capabilities: {},
      error: null,
      auth: row.auth,
    }));
    const items = [...base, ...added].filter((row) => !this.removedAgents.has(row.id));
    if (items.length === 0) return { default: '', items };
    const stillThere = items.some((row) => row.default);
    return { default: stillThere ? 'alpha' : (items[0]?.id ?? ''), items };
  }

  /**
   * `GET /api/agents/presets` demo rows. `workbuddy` needs a login (so the
   * screenshot shows the 「未登录」 badge), `opencode` is ready to add.
   */
  private agentPresetsPayload(): { items: MockAgentPreset[] } {
    return {
      items: [
        {
          id: 'workbuddy',
          name: 'WorkBuddy',
          preset: true,
          available: true,
          detail: '检测到 WorkBuddy.app',
          how_to_fix: null,
          auth: {
            required: true,
            url: 'https://www.workbuddy.cn/login?mock=1',
            method: 'internal',
          },
        },
        {
          id: 'opencode',
          name: 'OpenCode',
          preset: true,
          available: true,
          detail: '在 PATH 上',
          how_to_fix: null,
          auth: null,
        },
      ],
    };
  }

  /**
   * `POST /api/agents`: a preset name or a full custom row. Mirrors the daemon
   * contract exactly — 409 `agent_exists`, 422 `bad_request` — and always
   * answers `restarting:true` so the UI exercises the reconnect path.
   */
  private addAgent(payload: Record<string, unknown>): {
    agent: { id: string; name: string };
    restarting: boolean;
  } {
    const presetId = typeof payload.preset === 'string' ? payload.preset.trim() : '';
    const presets = this.agentPresetsPayload().items;
    const preset = presetId ? presets.find((row) => row.id === presetId) : undefined;
    if (presetId && !preset) throw new NiniApiError(422, 'bad_request', `未知预设 ${presetId}`);

    const id = (preset ? preset.id : String(payload.id ?? '')).trim();
    const name = preset ? preset.name : String(payload.name ?? '').trim() || id;
    const command = Array.isArray(payload.command)
      ? payload.command.filter((item): item is string => typeof item === 'string' && item !== '')
      : [];
    const cwd = typeof payload.cwd === 'string' ? payload.cwd.trim() : '';
    if (!/^[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(id)) {
      throw new NiniApiError(422, 'bad_request', 'agent id 不合法');
    }
    if (!presetId) {
      if (command.length === 0) throw new NiniApiError(422, 'bad_request', 'command 不能为空');
      if (!cwd.startsWith('/')) {
        throw new NiniApiError(422, 'bad_request', 'cwd 必须是绝对路径');
      }
    }
    if (this.agentsPayload().items.some((row) => row.id === id)) {
      throw new NiniApiError(409, 'agent_exists', `agent ${id} 已存在`);
    }
    this.removedAgents.delete(id);
    this.addedAgents.set(id, { id, name, auth: preset?.auth ?? null });
    return { agent: { id, name }, restarting: true };
  }

  /**
   * `POST /api/workspaces` (demo): the same rules the daemon applies — blank
   * path and a non-directory are refused, a repeat path only refreshes
   * `last_used`, the row lands at the top of `GET /api/projects`.
   */
  private addProject(payload: Record<string, unknown>): Record<string, unknown> {
    const raw = typeof payload.path === 'string' ? payload.path.trim() : '';
    if (!raw) throw new NiniApiError(422, 'unprocessable', 'path: a directory is required');
    if (!raw.startsWith('/')) {
      throw new NiniApiError(422, 'unprocessable', `path ${raw} is not an existing directory`);
    }
    const path = raw.replace(/\/+$/, '') || raw;
    const existing = this.projectRows.find((row) => row.path === path);
    if (existing) {
      existing.last_used = now();
      return { ...existing };
    }
    const base = path.slice(path.lastIndexOf('/') + 1) || path;
    const row: Record<string, unknown> = {
      id: `prj_${hashOf(path)}`,
      path,
      name: base,
      remote: null,
      last_used: now(),
      sessions: 0,
    };
    this.projectRows = [row, ...this.projectRows];
    return { ...row };
  }

  /** `DELETE /api/agents/{id}`: removes a built-in or an added row. */
  private removeAgentRow(id: string): { removed: boolean; restarting: boolean } {
    if (!id || !this.agentsPayload().items.some((row) => row.id === id)) {
      throw new NiniApiError(404, 'agent_not_found', `未知 agent ${id}`);
    }
    this.removedAgents.add(id);
    this.addedAgents.delete(id);
    return { removed: true, restarting: true };
  }

  /**
   * One agent's session log. Stage two: the bridge lists an agent's **own**
   * sessions in `GET /api/sessions`, so the mock's live sessions for that agent
   * come first (they open directly, like the real thing). The 60-row fixture
   * behind them keeps 「加载更多」 and the "deleted while the panel was open" copy
   * exercisable — `limit=50` leaves 10 for the cursor path.
   */
  private historySeeds(agentId: string): MockAgentHistorySeed[] {
    const cached = this.agentHistorySeeds.get(agentId);
    if (cached) return cached;
    const topics = [
      '重构路由分发',
      '解释事件重放',
      '整理发布检查单',
      '梳理快照分页',
      '排查 401 认证',
      '统一终端配色',
      '给插件补回归',
      '清理 CSS 变量',
      '拆分子代理面板',
      '复盘一次超时',
      '补齐 i18n 缺失键',
      '审查上下文裁剪',
      '对齐协议字段',
      '整理 ADR 索引',
      '复现移动端抽屉',
    ];
    const cwds = [
      WORKSPACE,
      `${WORKSPACE}/apps/web`,
      '/Users/example/demo/agent-lab',
      '/Users/example/demo/nini-app/packages/nini-sdk-ts',
    ];
    const base = Date.now() - 30 * 60_000;
    const owned: MockAgentHistorySeed[] = [...this.sessions.values()]
      .filter((session) => session.agent === agentId)
      .map((session) => ({
        id: session.id,
        title: session.title,
        cwd: session.cwd ?? WORKSPACE,
        updated_at: session.updated_at,
        messages: 2,
      }));
    const known = new Set(owned.map((row) => row.id));
    const synthetic = Array.from({ length: 60 }, (_, index) => ({
      id: `ses_hist_${agentId}_${String(index + 1).padStart(2, '0')}`,
      title: `${topics[index % topics.length]} · ${agentId} #${index + 1}`,
      cwd: cwds[index % cwds.length] ?? WORKSPACE,
      updated_at: new Date(base - index * 2_600_000).toISOString(),
      messages: 4 + ((index * 7) % 130),
    })).filter((row) => !known.has(row.id));
    const seeds = [...owned, ...synthetic];
    this.agentHistorySeeds.set(agentId, seeds);
    return seeds;
  }

  /**
   * `POST …/sessions/adopt` — still served by the bridge, no longer called by
   * any client (stage two opens the row directly). Kept as a faithful double:
   * the first call creates a Nini session, a repeat answers `already:true`.
   */
  private adoptHistorySession(
    agentId: string,
    seeds: MockAgentHistorySeed[],
    payload: Record<string, unknown>,
  ): { session: Session; already: boolean } {
    const historyId = typeof payload.id === 'string' ? payload.id : '';
    const seed = seeds.find((row) => row.id === historyId);
    if (!seed) throw new NiniApiError(404, 'not_found', '未知的 agent 历史会话');
    const key = `${agentId}:${historyId}`;
    const existingId = this.adoptedHistory.get(key);
    const existing = existingId ? this.sessions.get(existingId) : undefined;
    if (existing) return { session: existing, already: true };

    const title =
      typeof payload.title === 'string' && payload.title.trim() ? payload.title.trim() : seed.title;
    const session: Session = {
      id: uid('ses'),
      title,
      cwd: seed.cwd,
      model: 'claude-sonnet-4-6',
      status: 'idle',
      created_at: now(),
      updated_at: now(),
      ...(this.multiAgents ? { agent: agentId } : {}),
    };
    this.sessions.set(session.id, session);
    this.adoptedHistory.set(key, session.id);
    this.seedExchange(session.id, seed.title, [
      { type: 'text', text: `这是从 ${agentId} 接入的历史会话（mock 数据）。` },
    ]);
    this.emit('session.created', session.id, { session });
    return { session, already: false };
  }

  private createSession(input: {
    title?: string;
    cwd?: string;
    model?: string;
    agent?: string;
  }): Session {
    const session: Session = {
      id: uid('ses'),
      title: input.title?.trim() || '新会话',
      cwd: input.cwd ?? WORKSPACE,
      model: input.model ?? 'claude-sonnet-4-6',
      status: 'idle',
      created_at: now(),
      updated_at: now(),
      ...(this.multiAgents ? { agent: input.agent ?? this.agentsPayload().default } : {}),
    };
    this.sessions.set(session.id, session);
    this.emit('session.created', session.id, { session });
    return session;
  }

  private deleteSession(id: string): void {
    this.sessions.delete(id);
    this.emit('session.deleted', null, { session_id: id });
  }

  private prompt(id: string, text: string): string {
    const session = this.sessions.get(id);
    if (!session) throw new NiniApiError(404, 'not_found', '会话不存在');
    this.aborted.delete(id);

    const user = this.newMessage(id, 'user');
    const userPart = this.addTextPart(user.id, text);
    this.emit('message.created', id, { message: user });
    this.emit('part.updated', id, { message_id: user.id, part: userPart });

    this.setSessionStatus(id, 'running');
    // T1381 / §29: mock emits the turn bracket exactly like the real daemon
    // (`turn.finished` is what settles `pendingTurn`; `message.completed`
    // alone only closes that one model step).
    this.emit('turn.started', id, { message_id: user.id });
    void this.runTurn(id, text);
    return user.id;
  }

  private async runTurn(sessionId: string, input: string): Promise<void> {
    const assistant = this.newMessage(sessionId, 'assistant', now(), 'streaming');
    this.emit('message.created', sessionId, { message: assistant });
    const textPart: TextPart = { id: uid('prt'), message_id: assistant.id, type: 'text', text: '' };
    this.parts.set(textPart.id, textPart);
    this.appendPartId(assistant.id, textPart.id);
    this.emit('part.updated', sessionId, { message_id: assistant.id, part: textPart });
    this.runs.set(sessionId, { assistantId: assistant.id, textPartId: textPart.id });

    const isAborted = () => this.aborted.has(sessionId);

    const stream = async (text: string): Promise<boolean> => {
      for (const piece of chunk(text)) {
        if (isAborted()) return false;
        const current = this.parts.get(textPart.id);
        if (current && current.type === 'text') {
          this.parts.set(current.id, { ...current, text: current.text + piece });
        }
        this.emit('part.delta', sessionId, {
          message_id: assistant.id,
          part_id: textPart.id,
          delta: piece,
        });
        await sleep(16);
      }
      return true;
    };

    if (!(await stream('收到，我先看一下 `src/app.ts` 与 `tmp/build.log`。\n\n'))) {
      this.finishTurn(sessionId, assistant.id, true);
      return;
    }

    if (/(删除|权限|permission|delete|approve)/i.test(input) && !isAborted()) {
      const request = this.requestPermission(
        sessionId,
        assistant.id,
        'fs.delete',
        '删除文件 tmp/build.log',
        {
          path: 'tmp/build.log',
          reason: '清理构建产物',
        },
      );
      const decision = await this.waitPermission(request.id);
      if (isAborted()) {
        this.finishTurn(sessionId, assistant.id, true);
        return;
      }
      await stream(
        decision === 'allow'
          ? '已按授权删除 `tmp/build.log`。\n\n'
          : '未获得授权，没有改动任何文件。\n\n',
      );
      if (decision === 'allow') {
        this.files.delete('tmp/build.log');
        this.emit('file.changed', sessionId, { path: 'tmp/build.log', kind: 'deleted' });
      }
    }

    /* 决策卡：prompt 里提到「选 / 方案 / question」时，模型先问一句再继续。
       这一段让 `?mock=1` 的演示与截图走的是**真实**路径（事件 → store →
       内联卡片 → POST → question.resolved），不是摆一个假卡片。 */
    if (!isAborted() && /(选|方案|question|choose|pick|哪个)/i.test(input)) {
      const partId = uid('prt');
      const questions: QuestionItem[] = [
        {
          question: '路由分发改成下面哪种写法？',
          header: '实现方式',
          options: [
            {
              label: '表驱动分发表 (Recommended)',
              description: '一张 path → handler 的表，加路由就是加一行，最好单测。',
            },
            {
              label: '每个模块注册自己的 handler',
              description: '没有中央表，但要看遍所有模块才知道有哪些路由。',
            },
            {
              label: '保持现状，只补测试',
              description: '零风险，但 dispatch 还是会越长越乱。',
            },
          ],
          multiple: false,
        },
      ];
      const input_ = { questions };
      const toolPart: ToolPart = {
        id: partId,
        message_id: assistant.id,
        type: 'tool',
        tool: 'question',
        state: { status: 'running', input: input_ },
      };
      this.parts.set(toolPart.id, toolPart);
      this.appendPartId(assistant.id, toolPart.id);
      this.emit('tool.call', sessionId, {
        message_id: assistant.id,
        part_id: toolPart.id,
        tool: 'question',
        input: input_,
      });
      const request = this.requestQuestion(sessionId, toolPart.id, questions);
      const answers = await this.waitQuestion(request.id);
      if (isAborted()) {
        this.finishTurn(sessionId, assistant.id, true);
        return;
      }
      const flat = answers.flat();
      const output = flat.length
        ? `User has answered your questions: "${questions[0]!.question}"="${flat.join(', ')}". You can now continue with the user's answers in mind.`
        : `User has answered your questions: "${questions[0]!.question}"="Unanswered". You can now continue with the user's answers in mind.`;
      const answered: ToolPart = { ...toolPart, state: { ...toolPart.state, status: 'done', output } };
      this.parts.set(partId, answered);
      this.emit('tool.result', sessionId, {
        message_id: assistant.id,
        part_id: partId,
        status: 'done',
        output,
        duration_ms: 3,
      });
      if (!(await stream(flat.length ? `按「${flat.join(' / ')}」来改。\n\n` : '没收到选择，我按现状继续。\n\n'))) {
        this.finishTurn(sessionId, assistant.id, true);
        return;
      }
    }

    if (!isAborted()) {
      const toolPart: ToolPart = {
        id: uid('prt'),
        message_id: assistant.id,
        type: 'tool',
        tool: 'read_file',
        state: { status: 'running', input: { path: 'src/app.ts' } },
      };
      this.appendPartId(assistant.id, toolPart.id);
      this.emit('tool.call', sessionId, {
        message_id: assistant.id,
        part_id: toolPart.id,
        tool: 'read_file',
        input: { path: 'src/app.ts' },
      });
      await sleep(520);
      const output = this.files.get('src/app.ts') ?? '';
      const done: ToolPart = {
        ...toolPart,
        state: { status: 'done', input: { path: 'src/app.ts' }, output, duration_ms: 14 },
      };
      this.parts.set(toolPart.id, done);
      this.emit('tool.result', sessionId, {
        message_id: assistant.id,
        part_id: toolPart.id,
        status: 'done',
        output,
        duration_ms: 14,
      });
    }

    if (!(await stream(AUTH_ANSWER))) {
      this.finishTurn(sessionId, assistant.id, true);
      return;
    }
    this.finishTurn(sessionId, assistant.id, false);
  }

  private finishTurn(sessionId: string, messageId: string, aborted: boolean): void {
    const message = this.messages.get(messageId);
    const usage = { input_tokens: 640 + Math.floor(Math.random() * 200), output_tokens: 180 };
    if (message) this.messages.set(messageId, { ...message, status: 'completed', usage });
    this.emit('message.completed', sessionId, { message_id: messageId, usage });
    this.runs.delete(sessionId);
    if (aborted) {
      this.aborted.delete(sessionId);
      this.emit('error', sessionId, { code: 'aborted', message: '本轮已被用户中断' });
    }
    this.setSessionStatus(sessionId, 'idle');
    this.emit('turn.finished', sessionId, {
      message_id: messageId,
      reason: aborted ? 'aborted' : 'completed',
    });
  }

  private requestPermission(
    session: string,
    messageId: string,
    tool: string,
    title: string,
    payload: unknown,
  ): PermissionRequest {
    const request: PermissionRequest = {
      id: uid('perm'),
      session,
      message_id: messageId,
      tool,
      title,
      payload: payload as Record<string, unknown>,
      created_at: now(),
      expires_at: new Date(Date.now() + 300_000).toISOString(),
    };
    this.permissions.set(request.id, request);
    this.emit('permission.requested', session, { request });
    return request;
  }

  /**
   * Mark a running child as finished in its parent's `subagent_summary`, so the
   * running panel (and the timeline badge) reflect the abort right away.
   */
  private finishChild(id: string): void {
    for (const [parentId, children] of this.childSummaries) {
      const index = children.findIndex((child) => child.id === id);
      if (index < 0) continue;
      const current = children[index];
      if (!current) return;
      if (current.status !== 'running' && current.status !== 'streaming') return;
      const updated = [...children];
      updated[index] = { ...current, status: 'done', finished_at: now() };
      this.childSummaries.set(parentId, updated);
      const parent = this.sessions.get(parentId);
      if (parent) {
        this.sessions.set(parentId, {
          ...parent,
          subagent_summary: summaryFromChildren(updated) ?? {
            total: 0,
            running: 0,
            descendants: 0,
            children: [],
          },
        });
      }
      return;
    }
  }

  private waitPermission(id: string): Promise<'allow' | 'deny'> {
    return new Promise((resolve) => {
      this.permissionWaiters.set(id, resolve);
    });
  }

  private abort(id: string): void {
    // A subagent's abort ends its row in the running panel immediately.
    this.finishChild(id);
    if (!this.runs.has(id)) {
      this.setSessionStatus(id, 'idle');
      return;
    }
    this.aborted.add(id);
    const run = this.runs.get(id);
    if (run) this.finishTurn(id, run.assistantId, true);
  }

  private resolvePermission(id: string, decision: 'allow' | 'deny'): void {
    const waiter = this.permissionWaiters.get(id);
    if (!waiter) return; // idempotent
    this.permissionWaiters.delete(id);
    const request = this.permissions.get(id);
    this.emit('permission.resolved', request?.session ?? null, {
      request_id: id,
      decision,
      by: 'web',
    });
    waiter(decision);
  }

  /* --------------------------------------------------------------- 决策卡 */

  private requestQuestion(
    session: string,
    toolCallId: string,
    questions: QuestionItem[],
  ): QuestionRequest {
    const request: QuestionRequest = {
      id: uid('qst'),
      session,
      tool_call_id: toolCallId,
      created_at: now(),
      expires_at: new Date(Date.now() + 1_800_000).toISOString(),
      questions,
    };
    this.questions.set(request.id, request);
    this.emit('question.requested', session, { request });
    return request;
  }

  private waitQuestion(id: string): Promise<string[][]> {
    return new Promise((resolve) => {
      this.questionWaiters.set(id, resolve);
    });
  }

  /**
   * 先到先得（契约 §3）：第二次提交不改写、不 409，拿回第一次存的那一份。
   * 返回值就是路由要回给客户端的那份 `answers`。
   */
  private answerQuestion(
    id: string,
    answers: string[][],
    by: 'cli' | 'web' | 'mobile',
  ): { answers: string[][]; by: string } {
    const stored = this.questionAnswers.get(id);
    if (stored) return stored;
    const request = this.questions.get(id);
    const next: { answers: string[][]; by: string } = {
      answers: answers.map((row) => [...row]),
      by,
    };
    this.questionAnswers.set(id, next);
    const waiter = this.questionWaiters.get(id);
    this.questionWaiters.delete(id);
    this.emit('question.resolved', request?.session ?? null, {
      request_id: id,
      answers: next.answers,
      by,
      tool_call_id: request?.tool_call_id ?? null,
      reason: null,
    });
    waiter?.(next.answers);
    return next;
  }

  /* ----------------------------------------------------------------- files */

  private fileTreeNodes(path: string, depth: number): FileNode[] {
    const root = path === '.' || path === '' ? '' : path.replace(/^\.\/?/, '').replace(/\/+$/, '');
    const prefix = root ? `${root}/` : '';
    const relativeDepth = (candidate: string) => candidate.slice(prefix.length).split('/').length;

    const dirs = new Map<string, FileNode>();
    const files = new Map<string, FileNode>();

    for (const [filePath, content] of this.files) {
      if (prefix && !filePath.startsWith(prefix)) continue;
      const segments = filePath.slice(prefix.length).split('/');
      let acc = prefix;
      for (let i = 0; i < segments.length - 1; i += 1) {
        acc += `${segments[i]}/`;
        if (!dirs.has(acc)) {
          dirs.set(acc, {
            name: segments[i] ?? '',
            path: acc.replace(/\/$/, ''),
            type: 'dir',
            children: [],
          });
        }
      }
      files.set(filePath, {
        name: segments[segments.length - 1] ?? '',
        path: filePath,
        type: 'file',
        size: content.length,
      });
    }

    const all = [...dirs.values(), ...files.values()];
    const byName = (a: FileNode, b: FileNode) =>
      a.type === b.type ? a.name.localeCompare(b.name) : a.type === 'dir' ? -1 : 1;

    for (const dir of dirs.values()) {
      dir.children = all
        .filter((candidate) => candidate.path.startsWith(`${dir.path}/`))
        .filter((candidate) => !candidate.path.slice(dir.path.length + 1).includes('/'))
        .filter((candidate) => depth <= 0 || relativeDepth(candidate.path) <= depth)
        .sort(byName);
    }

    return all.filter((node) => relativeDepth(node.path) === 1).sort(byName);
  }

  private fileContent(path: string): { path: string; content: string; hash: string } {
    const content = this.files.get(path);
    if (content === undefined) throw new NiniApiError(404, 'not_found', `文件不存在: ${path}`);
    if (content.length > FILE_PREVIEW_LIMIT) {
      throw new NiniApiError(
        413,
        'file_too_large',
        `文件过大（${content.length} 字节），请用 CLI 查看`,
      );
    }
    return { path, content, hash: hashOf(content) };
  }

  private saveFile(path: string, content: string, expectedHash?: string): { hash: string } {
    const current = this.files.get(path);
    // 真服务 `PUT /api/files/content` 会 `mkdir -p`（新建作品就是靠它落三份契约
    // 文件，设计文档 §6.3 的握手第 1 步）。带 `expected_hash` 却读不到文件 → 仍是
    // 冲突（409），因为调用方声称它见过的那个版本不存在。
    if (current === undefined && expectedHash) {
      throw new NiniApiError(409, 'conflict', '文件不存在（不能对不存在的文件做条件写）');
    }
    if (current === undefined) {
      this.files.set(path, content);
      this.emit('file.changed', null, { path, kind: 'created' });
      return { hash: hashOf(content) };
    }
    if (expectedHash && hashOf(current) !== expectedHash) {
      throw new NiniApiError(409, 'conflict', '文件已被修改（hash 不匹配）', {
        current_hash: hashOf(current),
      });
    }
    this.files.set(path, content);
    this.emit('file.changed', null, { path, kind: 'modified' });
    return { hash: hashOf(content) };
  }

  private fileDiff(path: string): string {
    const original = this.originals.get(path);
    if (original === undefined) return '';
    const current = this.files.get(path) ?? '';
    if (original === current) return '';
    return createTwoFilesPatch(
      `a/${path}`,
      `b/${path}`,
      original,
      current,
      'committed',
      'working tree',
    );
  }

  /* ------------------------------------------------------------------- PTY */

  private createPty(options: PtyOptions): string {
    this.ptyCounter += 1;
    const id = `pty_mock_${this.ptyCounter}`;
    this.ptys.set(id, {
      cwd: options.cwd ?? WORKSPACE,
      buffer: '',
      prompt: '\u001b[32mnini\u001b[0m:\u001b[34m~/demo/nini-app\u001b[0m$ ',
      dataListeners: new Set(),
      statusListeners: new Set(),
      lastStatus: null,
    });
    return id;
  }

  private ptyInput(state: MockPtyState, data: string): void {
    for (const char of data) {
      if (char === '\r' || char === '\n') {
        this.ptyEmitData(state, '\r\n');
        this.ptyCommand(state);
        state.buffer = '';
        this.ptyEmitData(state, state.prompt);
      } else if (char === '\u007f') {
        if (state.buffer.length > 0) {
          state.buffer = state.buffer.slice(0, -1);
          this.ptyEmitData(state, '\b \b');
        }
      } else if (char === '\u0003') {
        state.buffer = '';
        this.ptyEmitData(state, '^C\r\n');
        this.ptyEmitData(state, state.prompt);
      } else if (char >= ' ') {
        state.buffer += char;
        this.ptyEmitData(state, char);
      }
    }
  }

  private ptyCommand(state: MockPtyState): void {
    const command = state.buffer.trim();
    if (!command) return;
    switch (command) {
      case 'help':
        this.ptyEmitData(state, '可用命令: help, ls, pwd, date, whoami, echo <text>, clear\r\n');
        return;
      case 'ls':
        this.ptyEmitData(state, 'README.md  package.json  src  docs  tmp\r\n');
        return;
      case 'pwd':
        this.ptyEmitData(state, `${state.cwd}\r\n`);
        return;
      case 'date':
        this.ptyEmitData(state, `${new Date().toString()}\r\n`);
        return;
      case 'whoami':
        this.ptyEmitData(state, 'jerry (mock)\r\n');
        return;
      case 'clear':
        this.ptyEmitData(state, '\u001b[2J\u001b[H');
        return;
      default:
        if (command.startsWith('echo ')) {
          this.ptyEmitData(state, `${command.slice(5)}\r\n`);
          return;
        }
        this.ptyEmitData(state, `mock shell: command not found: ${command}\r\n`);
    }
  }

  private ptyEmitData(state: MockPtyState, data: string): void {
    for (const listener of state.dataListeners) listener(data);
  }

  ptyConnect(state: MockPtyState): void {
    if (state.lastStatus === 'connected') return;
    state.lastStatus = 'connected';
    for (const listener of state.statusListeners) listener('connected');
    this.ptyEmitData(
      state,
      `\u001b[1mnini mock shell\u001b[0m — 输入 help 查看可用命令\r\n${state.prompt}`,
    );
  }

  ptyWrite(state: MockPtyState, data: string): void {
    this.ptyInput(state, data);
  }
}

class MockPtyHandle implements PtyHandle {
  readonly id: string;
  private closed = false;

  constructor(
    id: string,
    private readonly transport: MockTransport,
    private readonly state: MockPtyState,
    private readonly onClose: () => void,
  ) {
    this.id = id;
    setTimeout(() => {
      if (!this.closed) this.transport.ptyConnect(this.state);
    }, 30);
  }

  write(data: string): void {
    if (!this.closed) this.transport.ptyWrite(this.state, data);
  }

  resize(): void {
    /* mock PTY ignores resize */
  }

  onData(listener: (data: string) => void): () => void {
    this.state.dataListeners.add(listener);
    return () => this.state.dataListeners.delete(listener);
  }

  onExit(_listener: (code: number) => void): () => void {
    return () => {};
  }

  onStatus(listener: (status: 'connected' | 'disconnected', detail?: string) => void): () => void {
    this.state.statusListeners.add(listener);
    if (this.state.lastStatus) listener(this.state.lastStatus);
    return () => this.state.statusListeners.delete(listener);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    for (const listener of this.state.statusListeners) listener('disconnected', 'pty 已关闭');
    this.state.dataListeners.clear();
    this.state.statusListeners.clear();
    this.onClose();
  }
}
