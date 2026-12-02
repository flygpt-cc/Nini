/**
 * Single zustand store for the console.
 *
 * Everything on screen is derived from `DataState` (see ./events.ts), which is
 * fed exclusively by protocol events + REST snapshots. UI-only state (status,
 * toasts, panel visibility) lives here too, but no view keeps a copy of the
 * domain data.
 */

import { create } from 'zustand';

import {
  HttpError,
  LiveTransport,
  saveConnection,
  type ConnectionConfig,
  type ConnectionHandle,
  type Transport,
} from '../lib/api';
import { MockTransport } from '../lib/mock';
import type { ConnState, Decision, NiniEvent, Session } from '../lib/types';
import {
  applyEvent,
  mergeHistory,
  toast,
  type DataState,
  type ToastKind,
} from './events';

export type Mode = 'live' | 'mock';

export interface WebStore extends DataState {
  transport: Transport | null;
  stream: ConnectionHandle | null;
  mode: Mode | null;
  status: ConnState;
  statusDetail?: string;
  error?: string;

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
  if (error instanceof HttpError) return `${error.message}（HTTP ${error.status}）`;
  if (error instanceof Error) return error.message;
  return String(error);
}

function indexSessions(sessions: Session[]): { sessions: Record<string, Session>; sessionOrder: string[] } {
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

export const useStore = create<WebStore>()((set, get) => {
  const openStream = (transport: Transport, since: number): ConnectionHandle =>
    transport.openStream(since, {
      onEvent: (event) => get().handleEvent(event),
      onStatus: (status, detail) => set({ status, statusDetail: detail }),
    });

  /** Snapshot-first hydration (contract v1.1 §11.2); older services fall back to messages. */
  const hydrate = async (id: string): Promise<Partial<WebStore>> => {
    const transport = get().transport;
    if (!transport) return {};
    try {
      const snapshot = await transport.snapshot(id);
      return {
        ...mergeHistory(get(), id, snapshot.messages, snapshot.parts),
        sessions: { ...get().sessions, [snapshot.session.id]: snapshot.session },
        historyLoaded: { ...get().historyLoaded, [id]: true },
      };
    } catch {
      const { messages, parts } = await transport.listMessages(id);
      return {
        ...mergeHistory(get(), id, messages, parts),
        historyLoaded: { ...get().historyLoaded, [id]: true },
      };
    }
  };

  const bootstrap = async (transport: Transport, mode: Mode): Promise<void> => {
    get().stream?.close();
    set({
      transport,
      mode,
      stream: null,
      status: 'connecting',
      statusDetail: '校验 /health 与 /api/info',
      error: undefined,
      server: undefined,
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
        const snapshot = await transport.snapshot(activeSessionId).catch(() => null);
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
      set({ stream: openStream(transport, since), status: 'connected', statusDetail: undefined });
    } catch (error) {
      const message = errorMessage(error);
      set({ transport: null, stream: null, mode: null, status: 'error', error: message, statusDetail: message });
    }
  };

  return {
    ...emptyData,
    lastSeq: 0,
    transport: null,
    stream: null,
    mode: null,
    status: 'idle',

    connectLive: async (config) => {
      // Re-entrancy guard: React StrictMode double-invokes effects, and a second
      // connect would open a second stream and duplicate every event.
      if (get().status === 'connecting') return;
      const transport = new LiveTransport(config.baseUrl, config.token);
      await bootstrap(transport, 'live');
      if (get().status === 'connected') saveConnection(config);
    },

    connectMock: async () => {
      if (get().status === 'connecting') return;
      await bootstrap(new MockTransport(), 'mock');
    },

    disconnect: () => {
      get().stream?.close();
      set({
        transport: null,
        stream: null,
        mode: null,
        status: 'disconnected',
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
      if (session) set({ sessions: { ...state.sessions, [id]: { ...session, status: 'running' } } });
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
      if (event.type === 'resync.required') {
        // v1.1 §11.3: rebuild from a snapshot, then reconnect with since=last_seq.
        void get().resync();
        return;
      }
      const state = get();
      const seq = typeof event.seq === 'number' ? event.seq : undefined;
      // Contract §1: replay is at-least-once, so drop anything already applied.
      if (seq !== undefined && seq > 0 && seq <= state.lastSeq) return;
      const patch = applyEvent(state, event);
      set({ ...(patch ?? {}), lastSeq: Math.max(state.lastSeq, seq ?? 0) });
    },

    resync: async () => {
      const transport = get().transport;
      if (!transport) return;
      get().notify('事件流缺口超出补发上限，正在用快照重建', 'info');
      get().stream?.close();
      set({
        stream: null,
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
        if (active) {
          const snapshot = await transport.snapshot(active);
          since = snapshot.last_seq;
          set((state) => ({
            ...mergeHistory(state, active, snapshot.messages, snapshot.parts),
            sessions: { ...state.sessions, [snapshot.session.id]: snapshot.session },
            historyLoaded: { ...state.historyLoaded, [active]: true },
            lastSeq: snapshot.last_seq,
          }));
        }
        set({ stream: openStream(transport, since), status: 'connected' });
      } catch (error) {
        get().notify(`重新同步失败：${errorMessage(error)}`, 'error');
      }
    },

    notify: (text, kind = 'info') =>
      set((state) => ({ toasts: [...state.toasts, toast(kind, text)].slice(-4) })),

    dismissToast: (id) => set((state) => ({ toasts: state.toasts.filter((item) => item.id !== id) })),
  };
});

export function activeSession(state: WebStore) {
  return state.activeSessionId ? state.sessions[state.activeSessionId] : undefined;
}
