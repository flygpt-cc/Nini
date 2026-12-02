/**
 * Single zustand store for the console.
 *
 * Everything on screen is derived from `DataState` (see ./events.ts), which is
 * fed exclusively by protocol events + REST snapshots. All wire logic lives in
 * `@nini/sdk-ts`; the store only knows `NiniClient`.
 */

import { create } from 'zustand';

import {
  NiniApiError,
  NiniClient,
  clearClientToken,
  createClient,
  saveConnection,
  type ConnectionConfig,
  type ConnectionMode,
  type EventOptions,
  type RelayHooks,
} from '../lib/api';
import { MockTransport } from '../lib/mock';
import { parseMessagesResponse, parseSnapshot } from '../lib/parse';
import type { ConnState, Decision, NiniEvent, Session } from '../lib/types';
import { applyEvents, mergeHistory, toast, type DataState, type ToastKind } from './events';

export type Mode = 'live' | 'mock';

interface StreamHandle {
  close(): void;
}

/** Relay-only callbacks; `onStatus`/`onHello` are wired in `startEvents`. */
type StreamHooks = Pick<EventOptions, 'onFatal' | 'onMachine' | 'onHello' | 'onError'>;

export interface WebStore extends DataState {
  /** The SDK client (direct, relay or mock transport under the hood). */
  transport: NiniClient | null;
  stream: StreamHandle | null;
  mode: Mode | null;
  /** How the live console reached the service — `direct` (HTTP/WS) or `relay`. */
  connectionMode: ConnectionMode | null;
  /** Machine id the relay routed us to (relay mode only). */
  relayMachine?: string;
  status: ConnState;
  statusDetail?: string;
  error?: string;
  /**
   * True once the first bootstrap finished. `connecting` before that is a cold
   * start (spinner); a later one is a reconnect/rebuild and must not tear the
   * console down (that would remount the terminal, refetch the tree, …).
   */
  booted: boolean;

  connectLive(config: ConnectionConfig): Promise<void>;
  connectMock(): Promise<void>;
  disconnect(): void;

  selectSession(id: string): Promise<void>;
  refreshSessions(): Promise<void>;
  newSession(title?: string): Promise<void>;
  deleteSession(id: string): Promise<void>;
  sendPrompt(text: string): Promise<void>;
  abort(): Promise<void>;
  resolvePermission(id: string, decision: Decision): Promise<void>;

  handleEvent(event: NiniEvent): void;
  resync(): Promise<void>;

  notify(text: string, kind?: ToastKind): void;
  dismissToast(id: number): void;
}

function errorMessage(error: unknown): string {
  if (error instanceof NiniApiError) {
    return error.status > 0 ? `${error.message}（HTTP ${error.status}）` : error.message;
  }
  if (error instanceof Error) return error.message;
  return String(error);
}

function indexSessions(sessions: Session[]): {
  sessions: Record<string, Session>;
  sessionOrder: string[];
} {
  const map: Record<string, Session> = {};
  const order: string[] = [];
  for (const session of sessions) {
    map[session.id] = session;
    order.push(session.id);
  }
  return { sessions: map, sessionOrder: order };
}

const emptyData: Omit<DataState, 'lastSeq'> = {
  sessions: {},
  sessionOrder: [],
  activeSessionId: undefined,
  messages: {},
  messageById: {},
  parts: {},
  partById: {},
  permissions: [],
  historyLoaded: {},
  sending: {},
  fileVersion: 0,
  toasts: [],
};

/**
 * Every event is applied as one `set`, so a burst of protocol events is one
 * store write per `EVENT_FLUSH_MS` window instead of one per event.
 *
 * Why this is not cosmetic: `useSyncExternalStore` re-renders on a *sync* lane.
 * When a write lands between React's commit and its passive-effect flush, the
 * snapshot check forces that sync re-render from the passive phase, and React's
 * `nestedUpdateCount` ratchets up. A token-level `part.delta` stream plus the
 * fs watcher's `file.changed` firehose (dozens per second) keeps that ratchet
 * climbing until React throws #185 ("Maximum update depth exceeded") from
 * inside `set` — which kills the event pump and freezes the console. Coalescing
 * caps the write rate and lets the ratchet reset between frames.
 */
const EVENT_FLUSH_MS = 16;
/** Flush immediately above this backlog so memory cannot grow while rendering. */
const EVENT_FLUSH_MAX = 512;

/** Read `DataState` view of the store; patched copies are folded per flush. */
function dataStateOf(state: WebStore): DataState {
  return {
    lastSeq: state.lastSeq,
    server: state.server,
    sessions: state.sessions,
    sessionOrder: state.sessionOrder,
    activeSessionId: state.activeSessionId,
    messages: state.messages,
    messageById: state.messageById,
    parts: state.parts,
    partById: state.partById,
    permissions: state.permissions,
    historyLoaded: state.historyLoaded,
    sending: state.sending,
    fileVersion: state.fileVersion,
    toasts: state.toasts,
  };
}

export const useStore = create<WebStore>()((set, get) => {
  /** Events waiting for the next coalesced flush (see `EVENT_FLUSH_MS`). */
  let pending: NiniEvent[] = [];
  let flushTimer: ReturnType<typeof setTimeout> | null = null;
  /** `resync()` is single-flight: a burst of `resync.required` must collapse. */
  let resyncing = false;
  /** Timestamps of recent rebuilds; a service that keeps demanding one gets backed off. */
  let resyncStamps: number[] = [];

  const cancelFlush = (): void => {
    if (flushTimer !== null) clearTimeout(flushTimer);
    flushTimer = null;
    pending = [];
  };

  /**
   * Fold every buffered event into one store write. Later events in the batch
   * see the patches of earlier ones (a `part.delta` that follows its
   * `part.updated` must append, not create), so the fold works on a draft.
   */
  const flushEvents = (): void => {
    if (flushTimer !== null) {
      clearTimeout(flushTimer);
      flushTimer = null;
    }
    if (pending.length === 0) return;
    const batch = pending;
    pending = [];

    // Dedupe (seq monotonic + per-part accumulation) lives in `applyEvents`;
    // this layer only decides when to write.
    const { patch, resyncNeeded } = applyEvents(dataStateOf(get()), batch);
    if (patch) set(patch);
    if (resyncNeeded) void get().resync();
  };

  const scheduleFlush = (): void => {
    if (flushTimer !== null) return;
    flushTimer = setTimeout(() => {
      flushTimer = null;
      flushEvents();
    }, EVENT_FLUSH_MS);
  };

  /**
   * Pump the SDK's async event stream into the store. The AbortController is
   * the console's detach handle: relay keeps the bridge, direct closes the WS.
   */
  const startEvents = (client: NiniClient, since: number, hooks: StreamHooks): StreamHandle => {
    const controller = new AbortController();
    const iterable = client.events(since, {
      signal: controller.signal,
      onStatus: (status, detail) => set({ status, statusDetail: detail }),
      ...hooks,
    });
    void (async () => {
      try {
        for await (const event of iterable) get().handleEvent(event);
      } catch (error) {
        get().notify(`事件流中断：${errorMessage(error)}`, 'error');
      }
    })();
    return { close: () => controller.abort() };
  };

  /** Snapshot-first hydration (contract v1.1 §11.2); older services fall back to messages. */
  const hydrate = async (id: string): Promise<Partial<WebStore>> => {
    const transport = get().transport;
    if (!transport) return {};
    try {
      const snapshot = parseSnapshot(await transport.snapshot(id));
      if (!snapshot) throw new NiniApiError(500, 'bad_payload', 'service 返回了无法解析的快照');
      return {
        ...mergeHistory(get(), id, snapshot.messages, snapshot.parts),
        sessions: { ...get().sessions, [snapshot.session.id]: snapshot.session },
        historyLoaded: { ...get().historyLoaded, [id]: true },
      };
    } catch {
      const { messages, parts } = parseMessagesResponse({
        messages: await transport.listMessages(id),
      });
      return {
        ...mergeHistory(get(), id, messages, parts),
        historyLoaded: { ...get().historyLoaded, [id]: true },
      };
    }
  };

  const bootstrap = async (
    transport: NiniClient,
    mode: Mode,
    connectionMode: ConnectionMode | null,
    hooks: StreamHooks,
  ): Promise<void> => {
    get().stream?.close();
    get().transport?.close();
    cancelFlush();
    set({
      transport,
      mode,
      connectionMode,
      stream: null,
      status: 'connecting',
      booted: false,
      statusDetail:
        connectionMode === 'relay' ? '连接 relay 并校验 /api/info' : '校验 /health 与 /api/info',
      error: undefined,
      server: undefined,
      relayMachine: undefined,
      lastSeq: 0,
      ...emptyData,
    });
    try {
      const health = await transport.health();
      if (!health.ok) throw new Error(`${health.name} 报告自身不健康`);
      const info = await transport.info();
      const sessions = await transport.listSessions();
      const { sessions: index, sessionOrder } = indexSessions(sessions);
      const activeSessionId = sessionOrder[0];
      set({ server: info, sessions: index, sessionOrder, activeSessionId });

      // Cold start: snapshot first, then attach the event stream at `last_seq`.
      let since = 0;
      if (activeSessionId) {
        const snapshot = parseSnapshot(await transport.snapshot(activeSessionId));
        if (snapshot) {
          since = snapshot.last_seq;
          set((state) => ({
            ...mergeHistory(state, activeSessionId, snapshot.messages, snapshot.parts),
            sessions: { ...state.sessions, [snapshot.session.id]: snapshot.session },
            lastSeq: snapshot.last_seq,
            historyLoaded: { ...state.historyLoaded, [activeSessionId]: true },
          }));
        } else {
          set(await hydrate(activeSessionId));
          get().notify('service 未提供 snapshot，已回退到消息列表接口', 'info');
        }
      }
      set({
        stream: startEvents(transport, since, hooks),
        status: 'connected',
        statusDetail: undefined,
        booted: true,
      });
    } catch (error) {
      const message = errorMessage(error);
      transport.close();
      set({
        transport: null,
        stream: null,
        mode: null,
        connectionMode: null,
        status: 'error',
        error: message,
        statusDetail: message,
      });
    }
  };

  return {
    ...emptyData,
    lastSeq: 0,
    transport: null,
    stream: null,
    mode: null,
    connectionMode: null,
    status: 'idle',
    booted: false,

    connectLive: async (config) => {
      // Re-entrancy guard: React StrictMode double-invokes effects, and a second
      // connect would open a second stream and duplicate every event.
      if (get().status === 'connecting') return;
      const hooks: StreamHooks = {
        onMachine: (machine) => set({ relayMachine: machine }),
        onFatal: (message) => {
          const state = get();
          if (state.status === 'connecting' || state.status === 'idle') {
            // Bootstrap's catch will surface it on the connect page.
            set({ error: message, statusDetail: message });
            return;
          }
          set({ status: 'error', statusDetail: message, error: message });
          get().notify(`中继断开：${message}`, 'error');
        },
      };
      // §22: the relay hands back a `client_token` on the first route. Persist it
      // next to the code so a reload reconnects without consuming the code.
      let issuedToken: string | undefined;
      const relayHooks: RelayHooks = {
        onClientToken: (token) => {
          issuedToken = token;
        },
        onInvalidToken: () => {
          clearClientToken();
          set({ error: '重连令牌已失效（过期或机器重启），请用配对码重新配对' });
        },
      };
      await bootstrap(createClient(config, relayHooks), 'live', config.mode, hooks);
      if (get().status === 'connected') {
        saveConnection(
          config.mode === 'relay'
            ? { ...config, clientToken: issuedToken ?? config.clientToken }
            : config,
        );
      }
    },

    connectMock: async () => {
      if (get().status === 'connecting') return;
      const client = NiniClient.fromTransport(new MockTransport(), 'web');
      await bootstrap(client, 'mock', null, {});
    },

    disconnect: () => {
      get().stream?.close();
      get().transport?.close();
      cancelFlush();
      set({
        transport: null,
        stream: null,
        mode: null,
        connectionMode: null,
        relayMachine: undefined,
        status: 'disconnected',
        booted: false,
        statusDetail: undefined,
        server: undefined,
        ...emptyData,
      });
    },

    selectSession: async (id) => {
      if (!get().sessions[id]) return;
      set({ activeSessionId: id });
      const { transport, historyLoaded } = get();
      if (!transport || historyLoaded[id]) return;
      set({ historyLoaded: { ...get().historyLoaded, [id]: true } });
      try {
        set(await hydrate(id));
      } catch (error) {
        set({ historyLoaded: { ...get().historyLoaded, [id]: false } });
        get().notify(`加载会话失败：${errorMessage(error)}`, 'error');
      }
    },

    refreshSessions: async () => {
      const transport = get().transport;
      if (!transport) return;
      try {
        const sessions = await transport.listSessions();
        const { sessions: index, sessionOrder } = indexSessions(sessions);
        set({ sessions: index, sessionOrder });
      } catch (error) {
        get().notify(`刷新会话失败：${errorMessage(error)}`, 'error');
      }
    },

    newSession: async (title) => {
      const transport = get().transport;
      if (!transport) return;
      try {
        const session = await transport.createSession({ title: title?.trim() || undefined });
        set((state) => ({
          sessions: { ...state.sessions, [session.id]: session },
          sessionOrder: [session.id, ...state.sessionOrder.filter((item) => item !== session.id)],
          activeSessionId: session.id,
          historyLoaded: { ...state.historyLoaded, [session.id]: true },
        }));
      } catch (error) {
        get().notify(`新建会话失败：${errorMessage(error)}`, 'error');
      }
    },

    deleteSession: async (id) => {
      const transport = get().transport;
      if (!transport) return;
      try {
        await transport.deleteSession(id);
        const state = get();
        const sessions = { ...state.sessions };
        delete sessions[id];
        const sessionOrder = state.sessionOrder.filter((item) => item !== id);
        set({
          sessions,
          sessionOrder,
          activeSessionId: state.activeSessionId === id ? sessionOrder[0] : state.activeSessionId,
        });
      } catch (error) {
        get().notify(`删除会话失败：${errorMessage(error)}`, 'error');
      }
    },

    sendPrompt: async (text) => {
      const state = get();
      const id = state.activeSessionId;
      const transport = state.transport;
      const trimmed = text.trim();
      if (!id || !transport || !trimmed) return;
      set({ sending: { ...state.sending, [id]: true } });
      const session = state.sessions[id];
      if (session)
        set({ sessions: { ...state.sessions, [id]: { ...session, status: 'running' } } });
      try {
        await transport.prompt(id, trimmed);
      } catch (error) {
        set({ sending: { ...get().sending, [id]: false } });
        if (session) set({ sessions: { ...get().sessions, [id]: { ...session, status: 'idle' } } });
        get().notify(`发送失败：${errorMessage(error)}`, 'error');
      }
    },

    abort: async () => {
      const id = get().activeSessionId;
      const transport = get().transport;
      if (!id || !transport) return;
      try {
        await transport.abort(id);
        get().notify('已请求中断当前回合', 'info');
      } catch (error) {
        get().notify(`中断失败：${errorMessage(error)}`, 'error');
      }
    },

    resolvePermission: async (id, decision) => {
      const transport = get().transport;
      if (!transport) return;
      set((state) => ({
        permissions: state.permissions.map((entry) =>
          entry.request.id === id ? { ...entry, submitting: true } : entry,
        ),
      }));
      try {
        await transport.resolvePermission(id, decision);
      } catch (error) {
        set((state) => ({
          permissions: state.permissions.map((entry) =>
            entry.request.id === id ? { ...entry, submitting: false } : entry,
          ),
        }));
        get().notify(`提交审批失败：${errorMessage(error)}`, 'error');
      }
    },

    handleEvent: (event) => {
      // Never write the store once per event: a hot stream would interleave
      // store writes with React's commit/passive phases and trip React #185.
      // Buffer and fold into a single `set` (see `EVENT_FLUSH_MS` above).
      pending.push(event);
      if (pending.length >= EVENT_FLUSH_MAX) flushEvents();
      else scheduleFlush();
    },

    resync: async () => {
      const transport = get().transport;
      if (!transport || resyncing) return;
      resyncing = true;
      // Events buffered before the rebuild belong to the old cursor; the
      // snapshot cannot contain them, so drop them instead of applying twice.
      cancelFlush();
      get().notify('事件流缺口超出补发上限，正在用快照重建', 'info');
      // `close()` reports `disconnected` synchronously. Mark the rebuild as a
      // reconnect (not a fresh `connecting`): the shell must not treat it as a
      // lost connection and bounce the user to /connect, and a cold-start screen
      // must not replace the mounted console.
      get().stream?.close();
      set({
        stream: null,
        status: 'reconnecting',
        statusDetail: '正在用快照重建事件流',
        messages: {},
        messageById: {},
        parts: {},
        partById: {},
        historyLoaded: {},
        permissions: [],
      });
      try {
        const sessions = await transport.listSessions();
        const { sessions: index, sessionOrder } = indexSessions(sessions);
        const current = get().activeSessionId;
        const active = current && index[current] ? current : sessionOrder[0];
        set({ sessions: index, sessionOrder, activeSessionId: active });

        let since = 0;
        let historyLoaded: Record<string, boolean> = {};
        if (active) {
          const snapshot = parseSnapshot(await transport.snapshot(active));
          if (snapshot) {
            since = snapshot.last_seq;
            historyLoaded = { ...get().historyLoaded, [active]: true };
            set((state) => ({
              ...mergeHistory(state, active, snapshot.messages, snapshot.parts),
              sessions: { ...state.sessions, [snapshot.session.id]: snapshot.session },
              historyLoaded,
            }));
          }
        }
        const hooks: StreamHooks = {
          onMachine: (machine) => set({ relayMachine: machine }),
          onFatal: (message) => {
            set({ status: 'error', statusDetail: message, error: message });
            get().notify(`中继断开：${message}`, 'error');
          },
        };
        // The user may have disconnected (or opened another connection) while
        // the rebuild was in flight; never resurrect a stale transport.
        if (get().transport !== transport) return;
        // A service that keeps demanding a rebuild (snapshot lagging the live
        // seq, replay misconfigured) must not turn into a reconnect storm:
        // allow a few rebuilds per window, then back off exponentially.
        const now = Date.now();
        resyncStamps = resyncStamps.filter((stamp) => now - stamp < 10_000);
        resyncStamps.push(now);
        if (resyncStamps.length > 5) {
          const backoff = Math.min(250 * 2 ** (resyncStamps.length - 6), 5000);
          await new Promise<void>((resolve) => setTimeout(resolve, backoff));
        }
        // Re-anchor the cursor on the snapshot: if the snapshot was missing the
        // old `lastSeq` would silently drop every replayed event.
        set({
          stream: startEvents(transport, since, hooks),
          status: 'connected',
          statusDetail: undefined,
          lastSeq: since,
          historyLoaded,
        });
      } catch (error) {
        const message = errorMessage(error);
        // The stream is gone and was not rebuilt: say so instead of pretending
        // to be connected while no events arrive.
        set({ status: 'error', statusDetail: message, error: message });
        get().notify(`重新同步失败：${message}`, 'error');
      } finally {
        resyncing = false;
      }
    },

    notify: (text, kind = 'info') =>
      set((state) => ({ toasts: [...state.toasts, toast(kind, text)].slice(-4) })),

    dismissToast: (id) =>
      set((state) => ({ toasts: state.toasts.filter((item) => item.id !== id) })),
  };
});

export function activeSession(state: WebStore) {
  return state.activeSessionId ? state.sessions[state.activeSessionId] : undefined;
}
