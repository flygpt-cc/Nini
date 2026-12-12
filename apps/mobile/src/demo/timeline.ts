/**
 * Scripted App Review demo (Guideline 2.1) — pure data, no runtime imports.
 *
 * Everything here is fake: one session, a streamed reply, one `write` tool call
 * stopped for approval, and a permission the "service" denies on its own after a
 * timeout (contract §21). The user message, file tree and file bodies are canned
 * so the demo runs with no service, no network and no model provider.
 *
 * Deliberately dependency-free (type-only imports) so `scripts/demo-mode.test.mjs`
 * can import it with node's type stripping.
 */

import type { FileContent, FileNode, Session } from '@nini/sdk-ts';

/** Demo session id, stable so snapshot / files routes can be matched. */
export const DEMO_SESSION_ID = 'ses_demo_retry';
export const DEMO_USER_MESSAGE_ID = 'msg_demo_user';
export const DEMO_ASSISTANT_MESSAGE_ID = 'msg_demo_assistant';
export const DEMO_TEXT_PART_ID = 'part_demo_text';
export const DEMO_TOOL_PART_ID = 'part_demo_write';
export const DEMO_FILE_PART_ID = 'part_demo_file';
export const DEMO_WRITE_PERMISSION_ID = 'perm_demo_write';
export const DEMO_TIMEOUT_PERMISSION_ID = 'perm_demo_timeout';
/** Contract §40: a decision card the reviewer can answer in the demo. */
export const DEMO_QUESTION_ID = 'qst_demo_upload_style';
export const DEMO_QUESTION_PART_ID = 'part_demo_question';

/** Example model name — never a third-party model name (App Review / trademark). */
export const DEMO_MODEL = 'nini-echo';
export const DEMO_WORKSPACE = '~/demo-project';
export const DEMO_ASSISTANT_INTRO =
  'Adding a retry with exponential backoff to `upload()` in `src/upload.ts`.\n\n' +
  'The current helper gives up on the first failure. I will wrap the request in a loop with ' +
  'three attempts, a 250 ms base delay plus jitter, and honour `Retry-After` when the server ' +
  'sends one. Then I will write the file.';

export const DEMO_ASSISTANT_ALLOWED =
  '\n\nDone — `upload()` now retries three times with 250 ms exponential backoff, ' +
  'adds jitter, and respects `Retry-After`. The tool call was approved by this device.';

export const DEMO_ASSISTANT_DENIED =
  '\n\nNo changes were written — `src/upload.ts` is unchanged. Nothing was sent to a server.';

export function demoSession(): Session {
  return {
    id: DEMO_SESSION_ID,
    title: 'demo: add retry to upload',
    cwd: DEMO_WORKSPACE,
    model: DEMO_MODEL,
    status: 'idle',
    created_at: '2026-12-02T04:30:00.000Z',
    updated_at: '2026-12-02T04:31:00.000Z',
  };
}

/**
 * One step on the playback timeline.
 *
 * `at` is milliseconds after playback starts. The transport turns these into
 * `EventEnvelope`s (allocating `seq` / `ts` itself) and pushes them on the same
 * stream a real service would use.
 */
export interface DemoTimelineStep {
  at: number;
  type: string;
  data: Record<string, unknown>;
  /** Defaults to DEMO_SESSION_ID; `null` for server-level events. */
  session?: string | null;
}

/** Split a sentence into small pieces so the reply visibly types itself in. */
export function chunkText(text: string, size = 11): string[] {
  const chunks: string[] = [];
  for (let i = 0; i < text.length; i += size) chunks.push(text.slice(i, i + size));
  return chunks;
}

const USER_TEXT = 'Add a retry to the upload function';

/** Playback from `snapshot` up to (and including) the blocking approval. */
export function demoPreambleSteps(): DemoTimelineStep[] {
  const steps: DemoTimelineStep[] = [
    {
      at: 250,
      type: 'session.updated',
      data: { session: { ...demoSession(), status: 'running' } },
    },
    {
      at: 650,
      type: 'message.created',
      data: {
        message: {
          id: DEMO_USER_MESSAGE_ID,
          session: DEMO_SESSION_ID,
          role: 'user',
          created_at: '2026-12-02T04:30:10.000Z',
          parts: [
            {
              id: 'part_demo_user_text',
              message_id: DEMO_USER_MESSAGE_ID,
              type: 'text',
              text: USER_TEXT,
            },
          ],
        },
      },
    },
    {
      at: 1000,
      type: 'message.created',
      data: {
        message: {
          id: DEMO_ASSISTANT_MESSAGE_ID,
          session: DEMO_SESSION_ID,
          role: 'assistant',
          created_at: '2026-12-02T04:30:11.000Z',
          parts: [],
        },
      },
    },
  ];

  chunkText(DEMO_ASSISTANT_INTRO).forEach((delta, index) => {
    steps.push({
      at: 1400 + index * 55,
      type: 'part.delta',
      data: {
        message_id: DEMO_ASSISTANT_MESSAGE_ID,
        part_id: DEMO_TEXT_PART_ID,
        delta,
      },
    });
  });

  const afterIntro = 1400 + chunkText(DEMO_ASSISTANT_INTRO).length * 55;

  steps.push(
    {
      at: afterIntro + 250,
      type: 'part.updated',
      data: {
        message_id: DEMO_ASSISTANT_MESSAGE_ID,
        part: {
          id: DEMO_TOOL_PART_ID,
          message_id: DEMO_ASSISTANT_MESSAGE_ID,
          type: 'tool',
          tool: 'write',
          state: { status: 'pending', input: { path: 'src/upload.ts', bytes: 812 } },
        },
      },
    },
    {
      at: afterIntro + 600,
      type: 'permission.requested',
      data: {
        request: {
          id: DEMO_WRITE_PERMISSION_ID,
          session: DEMO_SESSION_ID,
          message_id: DEMO_ASSISTANT_MESSAGE_ID,
          tool: 'write',
          title: 'Write src/upload.ts (retry helper, 12 lines changed)',
          payload: { path: 'src/upload.ts', bytes: 812 },
          created_at: '2026-12-02T04:30:20.000Z',
        },
      },
    },
  );

  return steps;
}

/** Continuation after the reviewer taps Allow / Deny on the `write` request. */
export function demoDecisionSteps(decision: 'allow' | 'deny'): DemoTimelineStep[] {
  const allowed = decision === 'allow';
  const steps: DemoTimelineStep[] = [
    {
      at: 0,
      type: 'permission.resolved',
      data: {
        request_id: DEMO_WRITE_PERMISSION_ID,
        decision,
        by: 'mobile',
      },
    },
    {
      at: 300,
      type: 'tool.call',
      data: {
        message_id: DEMO_ASSISTANT_MESSAGE_ID,
        part_id: DEMO_TOOL_PART_ID,
        tool: 'write',
        input: { path: 'src/upload.ts', bytes: 812 },
      },
    },
    {
      at: 1200,
      type: 'tool.result',
      data: {
        message_id: DEMO_ASSISTANT_MESSAGE_ID,
        part_id: DEMO_TOOL_PART_ID,
        status: allowed ? 'completed' : 'denied',
        output: allowed
          ? 'wrote src/upload.ts (812 bytes)\n\n+ 3 attempts\n+ 250 ms backoff with jitter\n+ Retry-After honoured'
          : 'denied by reviewer — src/upload.ts was not written',
        duration_ms: allowed ? 860 : 4,
      },
    },
  ];

  chunkText(allowed ? DEMO_ASSISTANT_ALLOWED : DEMO_ASSISTANT_DENIED).forEach((delta, index) => {
    steps.push({
      at: 1500 + index * 45,
      type: 'part.delta',
      data: {
        message_id: DEMO_ASSISTANT_MESSAGE_ID,
        part_id: DEMO_TEXT_PART_ID,
        delta,
      },
    });
  });

  const tail =
    1500 + chunkText(allowed ? DEMO_ASSISTANT_ALLOWED : DEMO_ASSISTANT_DENIED).length * 45;

  steps.push(
    {
      at: tail + 400,
      type: 'part.updated',
      data: {
        message_id: DEMO_ASSISTANT_MESSAGE_ID,
        part: {
          id: DEMO_FILE_PART_ID,
          message_id: DEMO_ASSISTANT_MESSAGE_ID,
          type: 'file',
          text: 'src/upload.ts',
        },
      },
    },
    {
      at: tail + 600,
      type: 'message.completed',
      data: {
        message_id: DEMO_ASSISTANT_MESSAGE_ID,
        usage: { input_tokens: 412, output_tokens: 178 },
      },
    },
    {
      at: tail + 700,
      type: 'session.updated',
      data: { session: { ...demoSession(), status: 'idle' } },
    },
  );

  return steps;
}

/**
 * Contract §21 example: a second permission arrives and the service denies it on
 * its own after its approval window — the app must show "system timed out",
 * never "approved/denied by a client".
 */
export function demoTimeoutSteps(startAt: number): DemoTimelineStep[] {
  return [
    {
      at: startAt,
      type: 'permission.requested',
      data: {
        request: {
          id: DEMO_TIMEOUT_PERMISSION_ID,
          session: DEMO_SESSION_ID,
          message_id: null,
          tool: 'bash',
          title: 'Run `pnpm test` in ~/demo-project',
          payload: { command: 'pnpm test' },
          created_at: '2026-12-02T04:31:00.000Z',
          expires_at: '2026-12-02T04:31:06.000Z',
        },
      },
    },
    {
      // No client answers this one on purpose: the service times it out.
      at: startAt + 6000,
      type: 'permission.resolved',
      data: {
        request_id: DEMO_TIMEOUT_PERMISSION_ID,
        decision: 'deny',
        by: 'system',
        reason: 'timeout',
      },
    },
  ];
}

/**
 * Contract §40: one decision card — the agent asks which upload strategy to use
 * before it writes the file. It is a `question` tool part **and** a
 * `question.requested` frame with the same `tool_call_id`, so the phone renders
 * the inline card at the tool call's position.
 *
 * The reviewer's answer travels through `POST /api/questions/{id}` (the demo
 * transport implements it locally), which is the same path a real daemon serves.
 */
export function demoQuestionRequest(): Record<string, unknown> {
  return {
    id: DEMO_QUESTION_ID,
    session: DEMO_SESSION_ID,
    tool_call_id: DEMO_QUESTION_PART_ID,
    created_at: '2026-12-02T04:31:10.000Z',
    expires_at: null,
    questions: [
      {
        question: 'How should the retry helper treat a 429 response?',
        header: 'Retry policy',
        multiple: false,
        options: [
          { label: 'Retry-After (Recommended)', description: 'Honour the header when present' },
          { label: 'Fixed 250 ms', description: 'Always wait the same delay' },
          { label: 'Fail fast', description: 'Do not retry 429 at all' },
        ],
      },
    ],
  };
}

export function demoQuestionSteps(startAt: number): DemoTimelineStep[] {
  return [
    {
      at: startAt,
      type: 'part.updated',
      data: {
        message_id: DEMO_ASSISTANT_MESSAGE_ID,
        part: {
          id: DEMO_QUESTION_PART_ID,
          message_id: DEMO_ASSISTANT_MESSAGE_ID,
          type: 'tool',
          tool: 'question',
          state: { status: 'pending', input: { questions: 1 } },
        },
      },
    },
    {
      at: startAt + 60,
      type: 'question.requested',
      data: { request: demoQuestionRequest() },
    },
  ];
}

/* --------------------------------------------------------------- fake files */
const README = `# demo-project

A tiny project used by the Nini demo. Everything in this tree is canned data
kept inside the app — no daemon and no network are involved.

- \`src/index.ts\` — entry point
- \`src/upload.ts\` — upload helper with retry

Run the tests with \`pnpm test\`.
`;

const UPLOAD_TS = `import { request } from './request';

export interface UploadOptions {
  attempts?: number;
  baseDelayMs?: number;
}

/**
 * Upload a file, retrying transient failures with exponential backoff.
 * Added by the Nini demo session "add retry to upload".
 */
export async function upload(
  file: Blob,
  url: string,
  options: UploadOptions = {},
): Promise<Response> {
  const attempts = options.attempts ?? 3;
  const baseDelayMs = options.baseDelayMs ?? 250;
  let lastError: unknown;

  for (let attempt = 0; attempt < attempts; attempt += 1) {
    try {
      const response = await request(url, { method: 'PUT', body: file });
      if (response.ok) return response;
      lastError = new Error(\`upload failed: \${response.status}\`);
    } catch (error) {
      lastError = error;
    }
    const delay = baseDelayMs * 2 ** attempt + Math.random() * 50;
    await new Promise((resolve) => setTimeout(resolve, delay));
  }

  throw lastError;
}
`;

const INDEX_TS = `import { upload } from './upload';

/** Demo entry point: uploads a fixture file once the app starts. */
export async function main(file: Blob): Promise<void> {
  const response = await upload(file, 'https://example.test/upload');
  console.log('uploaded with status', response.status);
}
`;

const PACKAGE_JSON = `{
  "name": "demo-project",
  "private": true,
  "type": "module",
  "scripts": {
    "test": "node --test"
  }
}
`;

const FILE_BYTES: Record<string, string> = {
  'README.md': README,
  'src/index.ts': INDEX_TS,
  'src/upload.ts': UPLOAD_TS,
  'package.json': PACKAGE_JSON,
};

function size(path: string): number {
  const body = FILE_BYTES[path] ?? '';
  let bytes = 0;
  for (let i = 0; i < body.length; i += 1) {
    const code = body.charCodeAt(i);
    if (code < 0x80) bytes += 1;
    else if (code < 0x800) bytes += 2;
    else bytes += 3;
  }
  return bytes;
}

/** One-level listing for `GET /api/files/tree`. */
export function demoFileTree(path: string): FileNode[] {
  const normalized = path === '' || path === '.' || path === './' ? '.' : path.replace(/^\.\//, '');
  if (normalized === '.') {
    return [
      { name: 'src', path: 'src', type: 'dir' },
      { name: 'package.json', path: 'package.json', type: 'file', size: size('package.json') },
      { name: 'README.md', path: 'README.md', type: 'file', size: size('README.md') },
    ];
  }
  if (normalized === 'src') {
    return [
      { name: 'index.ts', path: 'src/index.ts', type: 'file', size: size('src/index.ts') },
      { name: 'upload.ts', path: 'src/upload.ts', type: 'file', size: size('src/upload.ts') },
    ];
  }
  return [];
}

/** `GET /api/files/content` payload. Unknown paths throw, like the real service. */
export function demoFileContent(path: string): FileContent {
  const normalized = path.replace(/^\.\//, '');
  const body = FILE_BYTES[normalized];
  if (body === undefined) {
    throw new Error(`demo: no such file ${path}`);
  }
  return {
    path: normalized,
    content: body,
    hash: `demo-${normalized.replace(/[^a-z0-9]+/gi, '-')}`,
  };
}
