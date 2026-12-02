/**
 * Store provider: owns the HTTP client, the WebSocket client, and the event
 * reducer. Screens only talk to this context.
 */

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useReducer,
  useRef,
  useState,
} from 'react';
import type { PropsWithChildren } from 'react';

import { NiniHttpClient } from '../api/client';
import type { ApiTransportKind } from '../api/client';
import { clearConnection, loadConnection, saveConnection } from '../api/config';
import type { ConnectionConfig } from '../api/config';
import { RelayTransport, RpcClient } from '../api/rpc';
import type { EventEnvelope, PermissionDecision, Session } from '../api/types';
import { NiniSocket } from '../api/ws';
import type { ConnectionPhase } from '../api/ws';
import { chatReducer, initialChatState } from './reducer';
import type { ChatState } from './reducer';

function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  return String(error);
}

function errorCode(error: unknown): string | null {
  if (typeof error === 'object' && error !== null && 'code' in error) {
    const code = (error as { code?: unknown }).code;
    return typeof code === 'string' && code ? code : null;
  }
  return null;
}

function errorRetryable(error: unknown): boolean {
  if (typeof error === 'object' && error !== null && 'retryable' in error) {
    return (error as { retryable?: unknown }).retryable === true;
  }
  return false;
}

export interface StoreValue {
  state: ChatState;
  phase: ConnectionPhase;
  phaseDetail: string;
  config: ConnectionConfig | null;
  ready: boolean;
  /** Incremented after a resync so open screens re-pull their snapshot. */
  epoch: number;
  /**
   * True whenever the API surface is usable (direct HTTP or relay RPC).
   * v1.2 §15: relay mode is no longer read-only.
   */
  canUseRest: boolean;
  /** How REST calls travel: fetch (`http`) or WS RPC (`relay`). */
  transport: ApiTransportKind | null;
  connect(config: ConnectionConfig): Promise<void>;
  disconnect(): Promise<void>;
  refreshSessions(): Promise<boolean>;
  createSession(): Promise<string | null>;
  /** v1.1: cold start = one snapshot call, then WS resumes from `last_seq`. */
  openSession(sessionId: string): Promise<boolean>;
  sendPrompt(sessionId: string, text: string): Promise<boolean>;
  abort(sessionId: string): Promise<boolean>;
  resolvePermission(requestId: string, decision: PermissionDecision): Promise<boolean>;
  clearError(): void;
  api: NiniHttpClient | null;
}

const StoreContext = createContext<StoreValue | null>(null);

export function StoreProvider({ children }: PropsWithChildren) {
  const [state, dispatch] = useReducer(chatReducer, initialChatState);
  const [config, setConfig] = useState<ConnectionConfig | null>(null);
  const [phase, setPhase] = useState<ConnectionPhase>('idle');
  const [phaseDetail, setPhaseDetail] = useState('');
  const [ready, setReady] = useState(false);
  const [api, setApi] = useState<NiniHttpClient | null>(null);
  const [transport, setTransport] = useState<ApiTransportKind | null>(null);
  // Bumped after a resync snapshot so open screens re-pull history.
  const [epoch, setEpoch] = useState(0);

  const apiRef = useRef<NiniHttpClient | null>(null);
  const socketRef = useRef<NiniSocket | null>(null);
  const rpcRef = useRef<RpcClient | null>(null);
  const seqRef = useRef(0);

  const reportError = useCallback((code: string, error: unknown) => {
    dispatch({
      type: 'error',
      code: errorCode(error) ?? code,
      message: errorMessage(error),
      retryable: errorRetryable(error),
    });
  }, []);

  const handleEvent = useCallback((event: EventEnvelope) => {
    if (typeof event.seq === 'number' && event.seq > 0) {
      seqRef.current = Math.max(seqRef.current, event.seq);
    }
    dispatch({ type: 'event', event });
  }, []);

  const handlePhase = useCallback((next: ConnectionPhase, detail: string) => {
    setPhase(next);
    setPhaseDetail(detail);
  }, []);

  const connect = useCallback(
    async (nextConfig: ConnectionConfig) => {
      // Tear down the previous link first: pending RPCs belong to it.
      rpcRef.current?.failAll('已切换连接');
      rpcRef.current = null;
      socketRef.current?.stop();
      socketRef.current = null;
      seqRef.current = 0;
      dispatch({ type: 'reset-all' });
      setConfig(nextConfig);
      setPhase('connecting');
      setPhaseDetail('');
      await saveConnection(nextConfig);

      let client: NiniHttpClient;
      if (nextConfig.mode === 'direct') {
        const http = new NiniHttpClient({ baseUrl: nextConfig.baseUrl, token: nextConfig.token });
        // Fast failure beats a socket that silently retries an unreachable host.
        await http.health();
        client = http;
      } else {
        // v1.2 §15: no REST access in relay mode — every call is an RPC frame
        // on the relay WS. The sender reads socketRef lazily because the socket
        // is constructed one line below.
        const rpc = new RpcClient({
          send: (frame) => socketRef.current?.sendServiceFrame(frame) ?? false,
        });
        rpcRef.current = rpc;
        client = new NiniHttpClient({ transport: new RelayTransport(rpc) });
      }
      apiRef.current = client;
      setApi(client);
      setTransport(client.kind);

      const socket = new NiniSocket(nextConfig, {
        getSince: () => seqRef.current,
        onEvent: handleEvent,
        onPhase: handlePhase,
        onServiceFrame: (frame) => {
          rpcRef.current?.handleFrame(frame);
        },
        onLinkLost: (detail) => {
          rpcRef.current?.failAll(detail);
        },
      });
      socketRef.current = socket;
      socket.start();
    },
    [handleEvent, handlePhase],
  );

  const disconnect = useCallback(async () => {
    rpcRef.current?.failAll('连接已断开');
    rpcRef.current = null;
    socketRef.current?.stop();
    socketRef.current = null;
    apiRef.current = null;
    setApi(null);
    setTransport(null);
    setConfig(null);
    seqRef.current = 0;
    dispatch({ type: 'reset-all' });
    await clearConnection();
  }, []);

  const refreshSessions = useCallback(async () => {
    const http = apiRef.current;
    if (!http) return false;
    try {
      const sessions = await http.listSessions(50);
      dispatch({ type: 'sessions', sessions });
      return true;
    } catch (error) {
      reportError('sessions', error);
      return false;
    }
  }, [reportError]);

  const createSession = useCallback(async () => {
    const http = apiRef.current;
    if (!http) {
      reportError('sessions', new Error('未连接 service，无法新建会话'));
      return null;
    }
    try {
      const session: Session = await http.createSession({});
      dispatch({ type: 'session', session });
      return session.id;
    } catch (error) {
      reportError('sessions', error);
      return null;
    }
  }, [reportError]);

  const openSession = useCallback(
    async (sessionId: string) => {
      const http = apiRef.current;
      if (!http) return false;
      try {
        const snapshot = await http.snapshot(sessionId);
        // Advance the resume cursor before applying, so a reconnect uses
        // `?since=last_seq` and already-snapshotted events are not replayed.
        seqRef.current = Math.max(seqRef.current, snapshot.last_seq);
        dispatch({ type: 'snapshot', snapshot });
        return true;
      } catch (error) {
        reportError('snapshot', error);
        return false;
      }
    },
    [reportError],
  );

  const sendPrompt = useCallback(
    async (sessionId: string, text: string) => {
      const http = apiRef.current;
      if (!http) {
        reportError('prompt', new Error('未连接 service，无法发送消息'));
        return false;
      }
      try {
        await http.prompt(sessionId, text);
        dispatch({ type: 'session-status', sessionId, status: 'running' });
        return true;
      } catch (error) {
        reportError('prompt', error);
        return false;
      }
    },
    [reportError],
  );

  const abort = useCallback(
    async (sessionId: string) => {
      const http = apiRef.current;
      if (!http) {
        reportError('abort', new Error('未连接 service，无法停止回合'));
        return false;
      }
      try {
        await http.abort(sessionId);
        dispatch({ type: 'session-status', sessionId, status: 'idle' });
        return true;
      } catch (error) {
        reportError('abort', error);
        return false;
      }
    },
    [reportError],
  );

  const resolvePermission = useCallback(
    async (requestId: string, decision: PermissionDecision) => {
      const http = apiRef.current;
      if (!http) {
        reportError('permission', new Error('未连接 service，无法审批'));
        return false;
      }
      try {
        await http.resolvePermission(requestId, decision);
        dispatch({ type: 'permission-resolved', id: requestId });
        return true;
      } catch (error) {
        reportError('permission', error);
        return false;
      }
    },
    [reportError],
  );

  const clearError = useCallback(() => {
    dispatch({ type: 'clear-error' });
  }, []);

  /* boot: restore the last connection and reconnect */
  useEffect(() => {
    let cancelled = false;
    void (async () => {
      const stored = await loadConnection();
      if (cancelled) return;
      if (stored) {
        try {
          await connect(stored);
        } catch (error) {
          setPhase('error');
          setPhaseDetail(errorMessage(error));
          reportError('connect', error);
        }
      }
      if (!cancelled) setReady(true);
    })();
    return () => {
      cancelled = true;
      socketRef.current?.stop();
    };
  }, [connect, reportError]);

  /* resync.required: pull a fresh snapshot instead of replaying. */
  useEffect(() => {
    if (!state.resyncNeeded) return;
    const http = apiRef.current;
    if (!http) {
      dispatch({ type: 'resync-done' });
      return;
    }
    void (async () => {
      try {
        const sessions = await http.listSessions(50);
        dispatch({ type: 'sessions', sessions });
      } catch (error) {
        reportError('resync', error);
      } finally {
        dispatch({ type: 'resync-done' });
        setEpoch((value) => value + 1);
      }
    })();
  }, [state.resyncNeeded, reportError]);

  const value = useMemo<StoreValue>(
    () => ({
      state,
      phase,
      phaseDetail,
      config,
      ready,
      epoch,
      canUseRest: api !== null,
      transport,
      connect,
      disconnect,
      refreshSessions,
      createSession,
      openSession,
      sendPrompt,
      abort,
      resolvePermission,
      clearError,
      api,
    }),
    [
      state,
      phase,
      phaseDetail,
      config,
      ready,
      epoch,
      connect,
      disconnect,
      refreshSessions,
      createSession,
      openSession,
      sendPrompt,
      abort,
      resolvePermission,
      clearError,
      api,
      transport,
    ],
  );

  return <StoreContext.Provider value={value}>{children}</StoreContext.Provider>;
}

export function useStore(): StoreValue {
  const value = useContext(StoreContext);
  if (!value) throw new Error('useStore 必须在 <StoreProvider> 内使用');
  return value;
}
