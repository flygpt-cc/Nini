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
  DEMO_QUESTION_ID,
  DEMO_SESSION_ID,
  DEMO_WORKSPACE,
  DEMO_WRITE_PERMISSION_ID,
  chunkText,
  demoDecisionSteps,
  demoFileContent,
  demoFileTree,
  demoPreambleSteps,
  demoQuestionRequest,
  demoQuestionSteps,
  demoSession,
  demoTimeoutSteps,
  type DemoTimelineStep,
} from './timeline';

/** Protocol version this script speaks; mirrors `PROTOCOL_VERSION` in the SDK. */
const DEMO_PROTOCOL_VERSION = 1;

/** One waiting prompt in the demo FIFO (contract §28). */
interface DemoQueueItem {
  queue_id: string;
  text: string;
  created_at: string;
}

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
  /** Events waiting for the consumer (NOT the prompt queue — see `waiting`). */
  private readonly pending: EventEnvelope[] = [];
  private readonly timers = new Set<unknown>();

  private waiter: ((event: EventEnvelope | null) => void) | null = null;
  private seq = 0;
  private closed = false;
  private started = false;
  private helloEmitted = false;
  private timeoutScheduled = false;
  private promptCount = 0;
  /** Contract §40: the demo card exists once its frame has been played. */
  private questionLive = false;
  private questionAnswered = false;

  private session: Session = demoSession();
  private messages: Message[] = [];
  /**
   * Contract §28: prompts waiting behind the running turn. The demo seeds two
   * so a reviewer can try `↑` / `×` without racing the scripted reply; they
   * deliberately never auto-drain (the walkthrough is 60 s long, and a strip
   * that empties itself mid-tap reads as a bug).
   */
  private waiting: DemoQueueItem[] = [];
  private queueIds = 0;
  /**
   * The walkthrough session can be deleted like a real one (the list then shows
   * the empty state); `+ New` brings a fresh empty copy back so the demo stays
   * usable without a restart. In-memory only — nothing is persisted.
   */
  private deleted = false;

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
    this.pending.length = 0;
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
        capabilities: ['questions'],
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
      return { items: this.deleted ? [] : [this.session] };
    }
    if (method === 'POST' && pathname === '/api/sessions') {
      if (this.deleted) {
        // A deleted walkthrough is replaced by a fresh, empty one.
        this.deleted = false;
        this.messages = [];
        this.started = false;
        this.session = demoSession();
      }
      return { session: this.session };
    }
    if (method === 'DELETE' && pathname === `/api/sessions/${DEMO_SESSION_ID}`) {
      const wasDeleted = this.deleted;
      this.deleted = true;
      this.takeQueue();
      this.messages = [];
      if (!wasDeleted) {
        // The same event the real service publishes (v1 contract §2).
        this.emit('session.deleted', { session_id: DEMO_SESSION_ID });
      }
      return { ok: true, session_id: DEMO_SESSION_ID };
    }
    if (this.deleted && pathname.startsWith(`/api/sessions/${DEMO_SESSION_ID}`)) {
      throw new Error(`session ${DEMO_SESSION_ID} was deleted`);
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
    if (method === 'GET' && pathname === `/api/sessions/${DEMO_SESSION_ID}/queue`) {
      return { items: this.queueItems() };
    }
    if (method === 'DELETE' && pathname === `/api/sessions/${DEMO_SESSION_ID}/queue`) {
      const removed = this.waiting.length;
      const cleared = this.takeQueue();
      if (cleared.length) this.emit('queue.cleared', { reason: 'user', items: cleared });
      return { removed, items: cleared };
    }
    if (method === 'DELETE' && pathname.startsWith(`/api/sessions/${DEMO_SESSION_ID}/queue/`)) {
      const queueId = decodeURIComponent(
        pathname.slice(`/api/sessions/${DEMO_SESSION_ID}/queue/`.length),
      );
      const item = this.waiting.find((entry) => entry.queue_id === queueId);
      if (!item) throw new Error(`unknown queue item ${queueId}`);
      this.waiting = this.waiting.filter((entry) => entry.queue_id !== queueId);
      this.emit('queue.cleared', {
        reason: 'user',
        items: [{ queue_id: item.queue_id, text: item.text }],
      });
      return { removed: true };
    }
    if (
      method === 'POST' &&
      pathname.startsWith(`/api/sessions/${DEMO_SESSION_ID}/queue/`) &&
      pathname.endsWith('/promote')
    ) {
      const queueId = decodeURIComponent(
        pathname.slice(`/api/sessions/${DEMO_SESSION_ID}/queue/`.length, -'/promote'.length),
      );
      const index = this.waiting.findIndex((entry) => entry.queue_id === queueId);
      if (index < 0) throw new Error(`unknown queue item ${queueId}`);
      if (index > 0) this.waiting.unshift(this.waiting.splice(index, 1)[0]);
      const items = this.waiting.map((entry) => entry.queue_id);
      this.emit('queue.reordered', { items, reason: 'promote' });
      return { ok: true, queue_id: queueId, position: 1, items };
    }
    if (method === 'POST' && pathname === `/api/sessions/${DEMO_SESSION_ID}/prompt`) {
      return this.prompt(body);
    }
    if (method === 'POST' && pathname === `/api/sessions/${DEMO_SESSION_ID}/abort`) {
      const cleared = this.takeQueue();
      if (cleared.length) this.emit('queue.cleared', { reason: 'abort', items: cleared });
      this.emit('session.updated', { session: { ...this.session, status: 'idle' } });
      return { ok: true, session_id: DEMO_SESSION_ID, aborted: true, cleared };
    }
    if (method === 'POST' && pathname.startsWith('/api/permissions/')) {
      const requestId = decodeURIComponent(pathname.slice('/api/permissions/'.length));
      this.resolve(requestId, body);
      return {};
    }
    // Contract §40: the demo answers its one decision card locally. `by` is the
    // phone's own declaration; the response echoes the stored answers.
    if (method === 'GET' && pathname === '/api/questions') {
      const session = param('session');
      const live = this.questionLive && !this.questionAnswered && !this.deleted;
      if (session && session !== DEMO_SESSION_ID) return { questions: [] };
      return { questions: live ? [demoQuestionRequest()] : [] };
    }
    if (method === 'POST' && pathname.startsWith('/api/questions/')) {
      const requestId = decodeURIComponent(pathname.slice('/api/questions/'.length));
      const raw = body && typeof body === 'object' ? (body as { answers?: unknown }) : {};
      const answers =
        Array.isArray(raw.answers) &&
        raw.answers.every(
          (row) => Array.isArray(row) && row.every((cell) => typeof cell === 'string'),
        )
          ? (raw.answers as string[][])
          : null;
      if (!answers) throw new Error('bad_answers');
      if (requestId !== DEMO_QUESTION_ID || !this.questionLive || this.deleted) {
        throw new Error('unknown_question');
      }
      if (!this.questionAnswered) {
        this.questionAnswered = true;
        this.emit('question.resolved', {
          request_id: DEMO_QUESTION_ID,
          answers,
          by: 'mobile',
          tool_call_id: 'part_demo_question',
          reason: null,
        });
      }
      return {
        ok: true,
        request_id: DEMO_QUESTION_ID,
        status: 'resolved',
        answers,
        by: 'mobile',
        tool_call_id: 'part_demo_question',
      };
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

  /* -------------------------------------------------------------- §28 queue */

  private queueItems(): Record<string, unknown>[] {
    return this.waiting.map((item, index) => ({
      queue_id: item.queue_id,
      position: index + 1,
      text: item.text,
      attachments: [],
      created_at: item.created_at,
    }));
  }

  /** Drop every waiting prompt and return the `cleared` rows abort/429 report. */
  private takeQueue(): { queue_id: string; text: string }[] {
    const cleared = this.waiting.map((item) => ({ queue_id: item.queue_id, text: item.text }));
    this.waiting = [];
    return cleared;
  }

  /** Accept a prompt into the FIFO: `202 {queued, queue_id, position}`. */
  private enqueue(text: string, priority: boolean): Record<string, unknown> {
    this.queueIds += 1;
    const item: DemoQueueItem = {
      queue_id: `q_demo_${this.queueIds}`,
      text,
      created_at: new Date().toISOString(),
    };
    if (priority) this.waiting.unshift(item);
    else this.waiting.push(item);
    const position = this.waiting.indexOf(item) + 1;
    this.emit('prompt.queued', {
      queue_id: item.queue_id,
      position,
      text: item.text,
      attachments: [],
      created_at: item.created_at,
    });
    return { queued: true, queue_id: item.queue_id, position, message_id: null };
  }

  /* --------------------------------------------------------------- playback */

  private startPlayback(): void {
    if (this.started) return;
    this.started = true;
    // §28 fixture: the reviewer opens a session that already has two prompts
    // waiting behind the scripted turn — the strip is visible from frame one,
    // and `↑` / `×` mutate this same state through the real endpoints.
    this.seedQueue();
    this.play(demoPreambleSteps());
  }

  private seedQueue(): void {
    const texts = [
      'Also cover the retry path in the upload test',
      'Then add the changelog entry for the retry work',
    ];
    for (const text of texts) {
      this.queueIds += 1;
      const item: DemoQueueItem = {
        queue_id: `q_demo_${this.queueIds}`,
        text,
        created_at: new Date().toISOString(),
      };
      this.waiting.push(item);
      this.emit('prompt.queued', {
        queue_id: item.queue_id,
        position: this.waiting.length,
        text: item.text,
        attachments: [],
        created_at: item.created_at,
      });
    }
  }

  /** Schedule timeline steps on the (possibly fake) clock. */
  private play(steps: DemoTimelineStep[]): void {
    for (const step of steps) {
      if (this.closed) return;
      const handle = this.timer.setTimeout(() => {
        this.timers.delete(handle);
        if (this.closed) return;
        // §40: a card is answerable only after its frame has been played (the
        // REST backstop must not announce it earlier).
        if (step.type === 'question.requested') this.questionLive = true;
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
      // §40: then one decision card (inline at its tool call + the bottom bar).
      this.play(demoQuestionSteps(8500));
    }
  }

  private prompt(body: unknown): Record<string, unknown> {
    const raw =
      body && typeof body === 'object'
        ? (body as { text?: unknown; queue?: unknown; priority?: unknown })
        : {};
    const text = typeof raw.text === 'string' ? raw.text : '';
    // §28: busy + queue ⇒ 202 receipt; idle keeps the scripted turn.
    if (raw.queue === true && this.session.status === 'running') {
      return this.enqueue(text, raw.priority === true);
    }
    this.promptCount += 1;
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
      this.pending.push(event);
    }
  }

  private nextEvent(): Promise<EventEnvelope | null> {
    const queued = this.pending.shift();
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
