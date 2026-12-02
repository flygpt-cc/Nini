/**
 * `DemoTransport` — the App Review demo behind the exact `Transport` seam the
 * real client uses (`@nini/sdk-ts/src/transport.ts`).
 *
 * `StoreProvider` builds a `NiniClient` around this transport when the user taps
 * "Try the demo", so screens, the reducer and the SDK's business methods stay
 * untouched: no `if (demo)` in the UI, and a real connection swaps the transport
 * back in the same slot.
 *
 * Properties that matter for App Review (Guideline 2.1):
 *  - no network: `request()` answers locally, `events()` replays a canned
 *    timeline — there is no `fetch` / `WebSocket` anywhere in this file;
 *  - deterministic playback: all timing goes through an injectable timer so
 *    `scripts/demo-mode.test.mjs` can drive it without waiting in real time;
 *  - the wire shapes are the contract's (v1 / v1.1 §11 / v1.2 §15 / §21), so
 *    the demo exercises the same reducer paths as production.
 */

import type {
  EventEnvelope,
  EventOptions,
  FileTree,
  Message,
  Part,
  PermissionDecision,
  PtyHandle,
  PtyOptions,
  ServerHelloData,
  Session,
  SessionSnapshot,
  Transport,
  TransportKind,
} from '@nini/sdk-ts';

import { t } from '../i18n';
import {
  DEMO_SESSION_ID,
  DEMO_WORKSPACE,
  DEMO_WRITE_PERMISSION_ID,
  chunkText,
  demoDecisionSteps,
  demoFileContent,
  demoFileTree,
  demoPreambleSteps,
  demoSession,
  demoTimeoutSteps,
  type DemoTimelineStep,
} from './timeline';

/** Protocol version this script speaks; mirrors `PROTOCOL_VERSION` in the SDK. */
const DEMO_PROTOCOL_VERSION = 1;

/** Just enough of `setTimeout` to inject a fake clock in tests. */
export interface DemoTimer {
  setTimeout(callback: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

const realTimer: DemoTimer = {
  setTimeout: (callback, ms) => globalThis.setTimeout(callback, ms),
  clearTimeout: (handle) => globalThis.clearTimeout(handle as ReturnType<typeof setTimeout>),
};

/** Canned reply to anything the reviewer types in the demo composer. */
const SCRIPTED_PROMPT_PREFIX = 'This is the Nini demo, so replies are scripted. You sent: “';
const SCRIPTED_PROMPT_SUFFIX =
  '”. Turn the demo off and connect a Nini service to run a real agent turn.';

export interface DemoTransportOptions {
  /** Fake clock for tests. Defaults to the platform `setTimeout`. */
  timer?: DemoTimer;
}

export class DemoTransport implements Transport {
  readonly kind: TransportKind = 'mock';

  private readonly timer: DemoTimer;
  private readonly queue: EventEnvelope[] = [];
  private readonly timers = new Set<unknown>();

  private waiter: ((event: EventEnvelope | null) => void) | null = null;
  private seq = 0;
  private closed = false;
  private started = false;
  private helloEmitted = false;
  private timeoutScheduled = false;
  private promptCount = 0;

  private session: Session = demoSession();
  private messages: Message[] = [];

  constructor(options: DemoTransportOptions = {}) {
    this.timer = options.timer ?? realTimer;
  }

  /* ----------------------------------------------------------------- transport */

  request<T>(method: string, path: string, body?: unknown): Promise<T> {
    return this.route(method, path, body) as Promise<T>;
  }

  events(since = 0, options: EventOptions = {}): AsyncIterable<EventEnvelope> {
    if (!this.helloEmitted) {
      this.helloEmitted = true;
      this.emit(
        'server.hello',
        {
          server_id: 'demo',
          name: 'Nini demo',
          version: 'demo',
          protocol: DEMO_PROTOCOL_VERSION,
          workspace: DEMO_WORKSPACE,
        },
        null,
      );
    }
    // Same phase the real transports report once the stream is usable.
    options.onStatus?.('connected', 'Demo · no service');
    return this.stream(since, options);
  }

  openPty(_options: PtyOptions): Promise<PtyHandle> {
    return Promise.reject(new Error('The demo has no terminal — connect a real service.'));
  }

  close(): void {
    this.closed = true;
    for (const handle of this.timers) this.timer.clearTimeout(handle);
    this.timers.clear();
    this.queue.length = 0;
    const waiter = this.waiter;
    this.waiter = null;
    waiter?.(null);
  }

  /**
   * Background silence for the scripted demo: stop scheduled turns, keep the
   * transport usable so the walkthrough can resume where the user left it.
   */
  suspend(): void {
    for (const handle of this.timers) this.timer.clearTimeout(handle);
    this.timers.clear();
    const waiter = this.waiter;
    this.waiter = null;
    waiter?.(null);
  }

  /* ------------------------------------------------------------- local routing */

  private async route(method: string, rawPath: string, body: unknown): Promise<unknown> {
    const [pathname, query = ''] = rawPath.split('?');
    const param = (name: string): string => {
      const value = new URLSearchParams(query).get(name);
      return value === null ? '' : decodeURIComponent(value);
    };

    if (method === 'GET' && pathname === '/health') {
      return { ok: true, name: 'Nini demo', version: 'demo' };
    }
    if (method === 'GET' && pathname === '/api/info') {
      return {
        server_id: 'demo',
        version: 'demo',
        protocol: DEMO_PROTOCOL_VERSION,
        workspace: DEMO_WORKSPACE,
        capabilities: [],
        model: 'echo',
        model_source: 'echo',
        provider_id: null,
      };
    }
    if (method === 'GET' && pathname === '/api/providers') {
      return { default: null, providers: [] };
    }
    if (method === 'GET' && pathname === '/api/models') {
      return [];
    }
    if (method === 'PUT' && pathname === '/api/providers/default') {
      throw new Error(t('mobile.error.demoModelSwitch'));
    }
    if (method === 'GET' && pathname === '/api/sessions') {
      return { items: [this.session] };
    }
    if (method === 'POST' && pathname === '/api/sessions') {
      return { session: this.session };
    }
    if (method === 'GET' && pathname === `/api/sessions/${DEMO_SESSION_ID}/snapshot`) {
      this.startPlayback();
      const page = this.page(Number(param('limit') || 0), param('before'));
      return {
        ...this.snapshot(),
        messages: page.items,
        has_more: page.hasMore,
        oldest_seq: page.oldestSeq,
      };
    }
    if (method === 'GET' && pathname === `/api/sessions/${DEMO_SESSION_ID}/messages`) {
      const page = this.page(Number(param('limit') || 0), param('before'));
      return { items: page.items, has_more: page.hasMore, oldest_seq: page.oldestSeq };
    }
    if (method === 'POST' && pathname === `/api/sessions/${DEMO_SESSION_ID}/prompt`) {
      return this.prompt(body);
    }
    if (method === 'POST' && pathname === `/api/sessions/${DEMO_SESSION_ID}/abort`) {
      this.emit('session.updated', { session: { ...this.session, status: 'idle' } });
      return {};
    }
    if (method === 'POST' && pathname.startsWith('/api/permissions/')) {
      const requestId = decodeURIComponent(pathname.slice('/api/permissions/'.length));
      this.resolve(requestId, body);
      return {};
    }
    if (method === 'GET' && pathname === '/api/files/tree') {
      const path = param('path') || '.';
      const tree: FileTree = {
        path,
        depth: Number(param('depth') || '1'),
        children: demoFileTree(path),
      };
      return tree;
    }
    if (method === 'GET' && pathname === '/api/files/content') {
      return demoFileContent(param('path'));
    }
    if (method === 'GET' && pathname === '/api/files/diff') {
      return { path: param('path'), diff: '' };
    }
    throw new Error(`DemoTransport does not support ${method} ${pathname}`);
  }

  /** Demo history paging (same contract as the service; the demo is short). */
  private page(
    rawLimit: number,
    rawBefore: string,
  ): { items: SessionSnapshot['messages']; hasMore: boolean; oldestSeq: number | null } {
    const all = this.snapshot().messages;
    let end = all.length;
    if (rawBefore) {
      if (/^\d+$/.test(rawBefore)) end = Math.max(0, Math.min(Number(rawBefore) - 1, all.length));
      else
        end = Math.max(
          0,
          all.findIndex((message) => message.id === rawBefore),
        );
    }
    const limit = rawLimit > 0 ? Math.min(rawLimit, 1000) : all.length;
    const start = Math.max(0, end - limit);
    const items = all
      .slice(start, end)
      .map((message, index) => ({ ...message, seq: start + index + 1 }));
    return { items, hasMore: start > 0, oldestSeq: items.length ? start + 1 : null };
  }

  private snapshot(): SessionSnapshot {
    return {
      session: this.session,
      messages: this.messages.map((message) => ({
        ...message,
        parts: (message.parts ?? []).map((part) => ({
          ...part,
          ...(part.state ? { state: { ...part.state } } : {}),
        })),
      })),
      last_seq: this.seq,
    };
  }

  /* --------------------------------------------------------------- playback */

  private startPlayback(): void {
    if (this.started) return;
    this.started = true;
    this.play(demoPreambleSteps());
  }

  /** Schedule timeline steps on the (possibly fake) clock. */
  private play(steps: DemoTimelineStep[]): void {
    for (const step of steps) {
      if (this.closed) return;
      const handle = this.timer.setTimeout(() => {
        this.timers.delete(handle);
        if (this.closed) return;
        this.emit(step.type, step.data, step.session);
      }, step.at);
      this.timers.add(handle);
    }
  }

  private resolve(requestId: string, body: unknown): void {
    if (requestId !== DEMO_WRITE_PERMISSION_ID) {
      // Nothing else is actionable in the demo; ignore unknown ids like the
      // real service's idempotent endpoint would.
      return;
    }
    const raw = body && typeof body === 'object' ? (body as { decision?: unknown }) : {};
    const decision: PermissionDecision = raw.decision === 'deny' ? 'deny' : 'allow';

    this.play(demoDecisionSteps(decision));

    if (!this.timeoutScheduled) {
      this.timeoutScheduled = true;
      // Give the reviewer time to read the tool result, then show the §21 case.
      this.play(demoTimeoutSteps(4500));
    }
  }

  private prompt(body: unknown): { message_id: string } {
    this.promptCount += 1;
    const raw = body && typeof body === 'object' ? (body as { text?: unknown }) : {};
    const text = typeof raw.text === 'string' ? raw.text : '';
    const userId = `msg_demo_user_${this.promptCount}`;
    const assistantId = `msg_demo_assistant_${this.promptCount}`;
    const textPartId = `part_demo_text_${this.promptCount}`;

    this.emit('session.updated', { session: { ...this.session, status: 'running' } });
    this.emit('message.created', {
      message: {
        id: userId,
        session: DEMO_SESSION_ID,
        role: 'user',
        created_at: new Date().toISOString(),
        parts: [{ id: `${userId}_text`, message_id: userId, type: 'text', text }],
      },
    });
    this.emit('message.created', {
      message: {
        id: assistantId,
        session: DEMO_SESSION_ID,
        role: 'assistant',
        created_at: new Date().toISOString(),
        parts: [],
      },
    });

    const reply = `${SCRIPTED_PROMPT_PREFIX}${text}${SCRIPTED_PROMPT_SUFFIX}`;
    chunkText(reply, 10).forEach((delta, index) => {
      const handle = this.timer.setTimeout(
        () => {
          this.timers.delete(handle);
          if (this.closed) return;
          this.emit('part.delta', {
            message_id: assistantId,
            part_id: textPartId,
            delta,
          });
        },
        350 + index * 35,
      );
      this.timers.add(handle);
    });

    const tail = 350 + chunkText(reply, 10).length * 35;
    this.play([
      { at: tail + 300, type: 'message.completed', data: { message_id: assistantId } },
      {
        at: tail + 400,
        type: 'session.updated',
        data: { session: { ...this.session, status: 'idle' } },
      },
    ]);

    return { message_id: assistantId };
  }

  /* ------------------------------------------------------------------- events */

  private emit(type: string, data: Record<string, unknown>, session?: string | null): void {
    if (this.closed) return;
    this.seq += 1;
    const event: EventEnvelope = {
      v: DEMO_PROTOCOL_VERSION,
      seq: this.seq,
      ts: new Date().toISOString(),
      type,
      session: session === undefined ? DEMO_SESSION_ID : session,
      data,
    };
    this.record(event);
    const waiter = this.waiter;
    if (waiter) {
      this.waiter = null;
      waiter(event);
    } else {
      this.queue.push(event);
    }
  }

  private nextEvent(): Promise<EventEnvelope | null> {
    const queued = this.queue.shift();
    if (queued) return Promise.resolve(queued);
    if (this.closed) return Promise.resolve(null);
    return new Promise((resolve) => {
      this.waiter = resolve;
    });
  }

  private async *stream(since: number, options: EventOptions): AsyncGenerator<EventEnvelope> {
    const onAbort = () => this.close();
    if (options.signal) {
      if (options.signal.aborted) return;
      options.signal.addEventListener('abort', onAbort);
    }
    try {
      while (!this.closed) {
        const event = await this.nextEvent();
        if (!event) return;
        if (event.seq <= since) continue;
        if (event.type === 'server.hello') {
          options.onHello?.(event.data as ServerHelloData);
        }
        yield event;
      }
    } finally {
      options.signal?.removeEventListener('abort', onAbort);
    }
  }

  /* --------------------------------------------------------- local history */

  /** Mirror the reducer's state transitions so a re-opened snapshot is complete. */
  private record(event: EventEnvelope): void {
    switch (event.type) {
      case 'session.created':
      case 'session.updated': {
        const incoming = event.data.session as Session | undefined;
        if (incoming && incoming.id === DEMO_SESSION_ID) {
          this.session = { ...this.session, ...incoming };
        }
        return;
      }
      case 'message.created':
      case 'message.updated': {
        const incoming = event.data.message as Message | undefined;
        if (!incoming || typeof incoming.id !== 'string') return;
        const parts = Array.isArray(incoming.parts)
          ? incoming.parts.map((part) => ({ ...part }))
          : [];
        const index = this.messages.findIndex((item) => item.id === incoming.id);
        const next: Message = { ...incoming, parts };
        if (index < 0) this.messages.push(next);
        else this.messages[index] = next;
        return;
      }
      case 'part.updated': {
        const part = event.data.part as Part | undefined;
        if (!part || typeof part.id !== 'string') return;
        const messageId = part.message_id;
        this.upsertPart(messageId, { ...part });
        return;
      }
      case 'part.delta':
      case 'message.part.delta': {
        const messageId = event.data.message_id;
        const partId = event.data.part_id;
        const delta = event.data.delta;
        if (typeof messageId !== 'string' || typeof partId !== 'string') return;
        if (typeof delta !== 'string') return;
        const part = this.findPart(messageId, partId);
        this.upsertPart(messageId, {
          id: partId,
          message_id: messageId,
          type: 'text',
          text: `${part?.text ?? ''}${delta}`,
        });
        return;
      }
      case 'tool.call': {
        const messageId = event.data.message_id;
        const partId = event.data.part_id;
        if (typeof messageId !== 'string' || typeof partId !== 'string') return;
        const part = this.findPart(messageId, partId);
        this.upsertPart(messageId, {
          ...(part ?? { id: partId, message_id: messageId, type: 'tool' }),
          tool: typeof event.data.tool === 'string' ? event.data.tool : (part?.tool ?? 'tool'),
          state: {
            ...(part?.state ?? {}),
            status: 'running',
            input: event.data.input,
          },
        });
        return;
      }
      case 'tool.result': {
        const messageId = event.data.message_id;
        const partId = event.data.part_id;
        if (typeof messageId !== 'string' || typeof partId !== 'string') return;
        const part = this.findPart(messageId, partId);
        this.upsertPart(messageId, {
          ...(part ?? { id: partId, message_id: messageId, type: 'tool' }),
          state: {
            ...(part?.state ?? {}),
            status: typeof event.data.status === 'string' ? event.data.status : 'completed',
            output: event.data.output,
            ...(typeof event.data.duration_ms === 'number'
              ? { duration_ms: event.data.duration_ms }
              : {}),
          },
        });
        return;
      }
      default:
        return;
    }
  }

  private findPart(messageId: string, partId: string): Part | undefined {
    const message = this.messages.find((item) => item.id === messageId);
    return message?.parts?.find((part) => part.id === partId);
  }

  private upsertPart(messageId: string, part: Part): void {
    const index = this.messages.findIndex((item) => item.id === messageId);
    if (index < 0) return;
    const message = this.messages[index];
    const parts = (message.parts ?? []).slice();
    const partIndex = parts.findIndex((item) => item.id === part.id);
    if (partIndex < 0) parts.push(part);
    else parts[partIndex] = { ...parts[partIndex], ...part };
    this.messages[index] = { ...message, parts };
  }
}
