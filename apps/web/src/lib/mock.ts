/**
 * In-browser fake service used by `?mock=1`.
 *
 * It implements the same `Transport` surface as the real client, so every panel
 * (sessions, streaming chat, tool cards, permissions, files, diff, terminal) can
 * be exercised with zero backend. Everything stays in memory and resets on
 * reload — this is a demo fixture, not a persistence layer.
 */

import { createTwoFilesPatch } from 'diff';
import {
  HttpError,
  type PtyHandle,
  type PtyHandlers,
  type StreamHandlers,
  type Transport,
} from './api';
import type {
  ConnState,
  Decision,
  FileContent,
  FileNode,
  Health,
  Message,
  NiniEvent,
  Part,
  PermissionRequest,
  Session,
  ServerInfo,
  SessionSnapshot,
  TextPart,
  ToolState,
} from './types';

const WORKSPACE = '/Users/example/demo/nini-app';
const MOCK_SERVER_ID = 'srv_mock_01';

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
};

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

interface MockPtyState {
  cwd: string;
  buffer: string;
  handlers: PtyHandlers | null;
  prompt: string;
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
  private permissionWaiters = new Map<string, (decision: Decision) => void>();
  private listeners = new Set<StreamHandlers>();
  private aborted = new Set<string>();
  private runs = new Map<string, { assistantId: string; textPartId: string }>();
  private files = new Map<string, string>(Object.entries(SEED_FILES));
  private originals = new Map<string, string>(Object.entries(SEED_FILES));
  private ptys = new Map<string, MockPtyState>();
  private ptyCounter = 0;
  private startedAt = Date.now();

  constructor() {
    const sessionA: Session = {
      id: 'ses_demo_auth',
      title: '重构 app 路由分发',
      cwd: WORKSPACE,
      model: 'claude-sonnet-4-6',
      status: 'idle',
      created_at: new Date(Date.now() - 3600_000).toISOString(),
      updated_at: new Date(Date.now() - 600_000).toISOString(),
    };
    const sessionB: Session = {
      id: 'ses_demo_replay',
      title: '解释事件重放机制',
      cwd: WORKSPACE,
      model: 'claude-sonnet-4-6',
      status: 'idle',
      created_at: new Date(Date.now() - 86_400_000).toISOString(),
      updated_at: new Date(Date.now() - 86_000_000).toISOString(),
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
  }

  // ---------------------------------------------------------------- fixtures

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

  // ------------------------------------------------------------------ events

  private nextSeq(): number {
    this.seq += 1;
    return this.seq;
  }

  private emit(type: NiniEvent['type'], session: string | null, data: unknown): void {
    const event: NiniEvent = { v: 1, seq: this.nextSeq(), ts: now(), type, session, data };
    for (const listener of this.listeners) listener.onEvent(event);
  }

  private setSessionStatus(sessionId: string, status: Session['status']): void {
    const session = this.sessions.get(sessionId);
    if (!session) return;
    const updated: Session = { ...session, status, updated_at: now() };
    this.sessions.set(sessionId, updated);
    this.emit('session.updated', sessionId, { session: updated });
  }

  // --------------------------------------------------------------- transport

  async health(): Promise<Health> {
    return { ok: true, name: 'nini-mock', version: '0.1.0-mock' };
  }

  async info(): Promise<ServerInfo> {
    return {
      server_id: MOCK_SERVER_ID,
      name: 'nini-mock',
      version: '0.1.0-mock',
      protocol: 1,
      workspace: WORKSPACE,
      capabilities: ['files', 'pty', 'permissions', 'mock'],
    };
  }

  async listSessions(): Promise<Session[]> {
    return [...this.sessions.values()];
  }

  async createSession(input?: { title?: string; cwd?: string; model?: string }): Promise<Session> {
    const session: Session = {
      id: uid('ses'),
      title: input?.title?.trim() || '新会话',
      cwd: input?.cwd ?? WORKSPACE,
      model: input?.model ?? 'claude-sonnet-4-6',
      status: 'idle',
      created_at: now(),
      updated_at: now(),
    };
    this.sessions.set(session.id, session);
    this.emit('session.created', session.id, { session });
    return session;
  }

  async deleteSession(id: string): Promise<void> {
    this.sessions.delete(id);
    this.emit('session.deleted', null, { session_id: id });
  }

  async snapshot(id: string): Promise<SessionSnapshot> {
    const session = this.sessions.get(id);
    if (!session) throw new HttpError(404, '会话不存在');
    const conversation = await this.listMessages(id);
    return {
      session,
      messages: conversation.messages,
      parts: conversation.parts,
      last_seq: this.seq,
    };
  }

  async listMessages(id: string): Promise<{ messages: Message[]; parts: Part[] }> {
    const ids = this.messageOrder.get(id) ?? [];
    const messages = ids
      .map((messageId) => this.messages.get(messageId))
      .filter((message): message is Message => message !== undefined);
    const parts: Part[] = [];
    for (const message of messages) {
      for (const partId of this.partOrder.get(message.id) ?? []) {
        const part = this.parts.get(partId);
        if (part) parts.push(part);
      }
    }
    return { messages, parts };
  }

  async prompt(id: string, text: string): Promise<{ message_id: string }> {
    const session = this.sessions.get(id);
    if (!session) throw new HttpError(404, '会话不存在');
    this.aborted.delete(id);

    const user = this.newMessage(id, 'user');
    const userPart = this.addTextPart(user.id, text);
    this.emit('message.created', id, { message: user });
    this.emit('part.updated', id, { message_id: user.id, part: userPart });

    this.setSessionStatus(id, 'running');
    void this.runTurn(id, text);
    return { message_id: user.id };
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

    if (!isAborted()) {
      const toolPart: Part = {
        id: uid('prt'),
        message_id: assistant.id,
        type: 'tool',
        tool: 'read_file',
        state: { status: 'running', input: { path: 'src/app.ts' } },
      };
      this.parts.set(toolPart.id, toolPart);
      this.appendPartId(assistant.id, toolPart.id);
      this.emit('tool.call', sessionId, {
        message_id: assistant.id,
        part_id: toolPart.id,
        tool: 'read_file',
        input: { path: 'src/app.ts' },
      });
      await sleep(520);
      const output = this.files.get('src/app.ts') ?? '';
      const done: Part = {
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
      payload,
      created_at: now(),
      expires_at: new Date(Date.now() + 300_000).toISOString(),
    };
    this.permissions.set(request.id, request);
    this.emit('permission.requested', session, { request });
    return request;
  }

  private waitPermission(id: string): Promise<Decision> {
    return new Promise((resolve) => {
      this.permissionWaiters.set(id, resolve);
    });
  }

  async abort(id: string): Promise<void> {
    if (!this.runs.has(id)) {
      this.setSessionStatus(id, 'idle');
      return;
    }
    this.aborted.add(id);
    const run = this.runs.get(id);
    if (run) this.finishTurn(id, run.assistantId, true);
  }

  async resolvePermission(id: string, decision: Decision): Promise<void> {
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

  // ------------------------------------------------------------------- files

  async fileTree(path: string, depth: number): Promise<FileNode[]> {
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
            name: segments[i],
            path: acc.replace(/\/$/, ''),
            type: 'dir',
            children: [],
          });
        }
      }
      files.set(filePath, {
        name: segments[segments.length - 1],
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

  async fileContent(path: string): Promise<FileContent> {
    const content = this.files.get(path);
    if (content === undefined) throw new HttpError(404, `文件不存在: ${path}`);
    return { path, content, hash: hashOf(content) };
  }

  async saveFile(path: string, content: string, expectedHash?: string): Promise<{ hash: string }> {
    const current = this.files.get(path);
    if (current === undefined) throw new HttpError(404, `文件不存在: ${path}`);
    if (expectedHash && hashOf(current) !== expectedHash) {
      throw new HttpError(409, '文件已被修改（hash 不匹配）', { current_hash: hashOf(current) });
    }
    this.files.set(path, content);
    this.emit('file.changed', null, { path, kind: 'modified' });
    return { hash: hashOf(content) };
  }

  async fileDiff(path: string): Promise<string> {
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

  // --------------------------------------------------------------------- pty

  async createPty(opts: { cwd?: string; cols: number; rows: number }): Promise<{ pty_id: string }> {
    this.ptyCounter += 1;
    const id = `pty_mock_${this.ptyCounter}`;
    this.ptys.set(id, {
      cwd: opts.cwd ?? WORKSPACE,
      buffer: '',
      handlers: null,
      prompt: '\u001b[32mnini\u001b[0m:\u001b[34m~/demo/nini-app\u001b[0m$ ',
    });
    return { pty_id: id };
  }

  openPty(id: string, handlers: PtyHandlers): PtyHandle {
    const state = this.ptys.get(id);
    if (!state) throw new HttpError(404, 'pty 不存在');
    state.handlers = handlers;
    setTimeout(() => {
      if (state.handlers !== handlers) return;
      handlers.onStatus('connected');
      handlers.onOutput(
        `\u001b[1mnini mock shell\u001b[0m — 输入 help 查看可用命令\r\n${state.prompt}`,
      );
    }, 30);
    return {
      write: (data: string) => this.ptyInput(id, data),
      resize: () => {},
      close: () => {
        if (state.handlers === handlers) state.handlers = null;
      },
    };
  }

  private ptyInput(id: string, data: string): void {
    const state = this.ptys.get(id);
    if (!state || !state.handlers) return;
    const handlers = state.handlers;
    for (const char of data) {
      if (char === '\r' || char === '\n') {
        handlers.onOutput('\r\n');
        this.ptyCommand(state, handlers);
        state.buffer = '';
        handlers.onOutput(state.prompt);
      } else if (char === '\u007f') {
        if (state.buffer.length > 0) {
          state.buffer = state.buffer.slice(0, -1);
          handlers.onOutput('\b \b');
        }
      } else if (char === '\u0003') {
        state.buffer = '';
        handlers.onOutput('^C\r\n');
        handlers.onOutput(state.prompt);
      } else if (char >= ' ') {
        state.buffer += char;
        handlers.onOutput(char);
      }
    }
  }

  private ptyCommand(state: MockPtyState, handlers: PtyHandlers): void {
    const command = state.buffer.trim();
    if (!command) return;
    switch (command) {
      case 'help':
        handlers.onOutput('可用命令: help, ls, pwd, date, whoami, echo <text>, clear\r\n');
        return;
      case 'ls':
        handlers.onOutput('README.md  package.json  src  docs  tmp\r\n');
        return;
      case 'pwd':
        handlers.onOutput(`${state.cwd}\r\n`);
        return;
      case 'date':
        handlers.onOutput(`${new Date().toString()}\r\n`);
        return;
      case 'whoami':
        handlers.onOutput('jerry (mock)\r\n');
        return;
      case 'clear':
        handlers.onOutput('\u001b[2J\u001b[H');
        return;
      default:
        if (command.startsWith('echo ')) {
          handlers.onOutput(`${command.slice(5)}\r\n`);
          return;
        }
        handlers.onOutput(`mock shell: command not found: ${command}\r\n`);
    }
  }

  // ------------------------------------------------------------------ stream

  openStream(_since: number, handlers: StreamHandlers): { close(): void } {
    this.listeners.add(handlers);
    const status = (value: ConnState, detail?: string) => handlers.onStatus(value, detail);
    const heartbeat = setInterval(() => {
      this.emit('server.heartbeat', null, {
        uptime_s: Math.round((Date.now() - this.startedAt) / 1000),
      });
    }, 30_000);
    const hello = setTimeout(() => {
      status('connected');
      handlers.onEvent({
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
    status('connecting');
    return {
      close: () => {
        clearInterval(heartbeat);
        clearTimeout(hello);
        this.listeners.delete(handlers);
      },
    };
  }
}
