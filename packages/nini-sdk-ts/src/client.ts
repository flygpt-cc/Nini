/**
 * `NiniClient` — typed client for `nini-service` (contract v1 §3/§4/§5 + v1.2 §15).
 *
 * All wire logic lives behind one `Transport` (direct HTTP/WS or relay bridge);
 * business methods never branch on mode:
 *
 * ```ts
 * const client = NiniClient.direct({ baseUrl, token });
 * const client = NiniClient.relay({ relayUrl, code, lastSeq });
 * const snapshot = await client.snapshot(id);
 * for await (const event of client.events(snapshot.last_seq)) { … }
 * ```
 *
 * Runtime requirements: any environment with global `fetch` + `WebSocket`
 * (browsers, React Native/Expo, Node >= 22). Both can be injected for tests.
 */

import { NiniApiError, messageForError } from './errors.js';
import { HttpTransport, type HttpTransportOptions } from './http-transport.js';
import { RelayTransport, type RelayTransportOptions } from './relay-transport.js';
import type { RequestOptions } from './request-cache.js';
import { isRetrySafe, retryOnTimeout } from './retry.js';
import {
  normalizeSearchRecentPage,
  type SearchRecentPage,
  type SearchRecentQuery,
} from './search-recent.js';
import type { EventOptions, PtyHandle, PtyOptions, Transport, TransportKind } from './transport.js';
import type {
  ClientKind,
  CreateSessionInput,
  EventEnvelope,
  FileContent,
  FileDiff,
  FileNode,
  FileTree,
  HealthResponse,
  Items,
  ListSessionsOptions,
  Message,
  PermissionDecision,
  PromptInput,
  PromptResult,
  PtyCreateInput,
  PtyCreateResult,
  SearchHit,
  SearchOptions,
  SearchResult,
  ServerHelloData,
  ServerInfo,
  Session,
  SessionSnapshot,
  SessionsPage,
  UpdateSessionInput,
  WriteFileInput,
  WriteFileResult,
} from './types.js';
import { PROTOCOL_VERSION } from './types.js';
import { newRequestId } from './util.js';

export interface DirectClientOptions extends HttpTransportOptions {
  clientKind?: ClientKind;
}

export interface RelayClientOptions extends RelayTransportOptions {
  clientKind?: ClientKind;
}

export interface NiniClientOptions {
  /** Explicit transport (direct / relay / mock / tests). */
  transport?: Transport;
  /** Convenience for direct mode when `transport` is omitted. */
  baseUrl?: string;
  token?: string;
  /** Which client is approving permissions (contract §2: `by`). */
  clientKind?: ClientKind;
}

export interface FileTreeQuery {
  path?: string;
  depth?: number;
}

/**
 * Contract v1.1 §11.4: list endpoints answer `{"items": [...]}`.
 * Bare arrays (v1) and legacy `{sessions|messages: []}` wrappers still unwrap.
 */
function unwrapItems<T>(body: Items<T> | T[] | unknown): T[] {
  if (Array.isArray(body)) return body as T[];
  if (body && typeof body === 'object') {
    const record = body as Record<string, unknown>;
    for (const key of ['items', 'sessions', 'messages', 'data', 'entries']) {
      const value = record[key];
      if (Array.isArray(value)) return value as T[];
    }
  }
  return [];
}

/**
 * `GET /api/search` body → {@link SearchResult}.
 *
 * `items` / `hasMore` / `degraded` are normalised (a missing flag is `false`,
 * a missing array is `[]`); the additive fields are copied **only when the
 * service actually sent them**, so `'cursor' in result` tells a caller whether
 * this daemon can page (an older one simply omits the key), while a paging
 * daemon's explicit `cursor: null` is preserved as the last page.
 */
function normalizeSearchResult(raw: unknown): SearchResult {
  const record =
    raw && typeof raw === 'object' && !Array.isArray(raw)
      ? (raw as Record<string, unknown>)
      : {};
  const items = Array.isArray(raw)
    ? (raw as SearchHit[])
    : Array.isArray(record.items)
      ? (record.items as SearchHit[])
      : [];
  const result: SearchResult = {
    items,
    hasMore: record.hasMore === true || record.has_more === true,
    degraded: record.degraded === true,
  };
  if ('cursor' in record) {
    result.cursor =
      typeof record.cursor === 'string' && record.cursor.length > 0 ? record.cursor : null;
  }
  if (typeof record.restarted === 'boolean') result.restarted = record.restarted;
  if (typeof record.restartReason === 'string' && record.restartReason) {
    result.restartReason = record.restartReason;
  }
  if (typeof record.degradedReason === 'string' && record.degradedReason) {
    result.degradedReason = record.degradedReason;
  }
  return result;
}

function normalizeFileTree(raw: unknown, path: string, depth: number): FileTree {
  if (Array.isArray(raw)) {
    return { path, depth, children: raw as FileNode[] };
  }
  const record = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  const children = Array.isArray(record.children)
    ? (record.children as FileNode[])
    : Array.isArray(record.entries)
      ? (record.entries as FileNode[])
      : Array.isArray(record.items)
        ? (record.items as FileNode[])
        : [];
  return {
    ...(record as Record<string, unknown>),
    path: typeof record.path === 'string' ? record.path : path,
    depth: typeof record.depth === 'number' ? record.depth : depth,
    children,
  };
}

function normalizeFileDiff(raw: unknown, path: string): FileDiff {
  if (typeof raw === 'string') return { path, diff: raw };
  const record = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  const diff =
    typeof record.diff === 'string'
      ? record.diff
      : typeof record.patch === 'string'
        ? record.patch
        : typeof record.text === 'string'
          ? record.text
          : '';
  return { ...(record as Record<string, unknown>), path, diff };
}

/**
 * `GET /api/uploads/{id}/preview` body (`docs/UPLOADS.md`): the stored image
 * bytes as base64 so a relay client can paint an id-only attachment as a data
 * URI. `encoding` is always `'base64'` when this shape is returned.
 */
export interface UploadPreview {
  id?: string;
  mime: string;
  encoding: 'base64';
  content: string;
  size?: number;
  sha256?: string;
}

/**
 * Normalise a preview body; anything that is not a complete base64 preview
 * (an older daemon, an unrelated JSON body) becomes `null` so the caller can
 * degrade to the filename chip instead of drawing a broken image.
 */
function normalizeUploadPreview(raw: unknown): UploadPreview | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const record = raw as Record<string, unknown>;
  const mime = typeof record.mime === 'string' ? record.mime.trim() : '';
  const content = typeof record.content === 'string' ? record.content.trim() : '';
  if (record.encoding !== 'base64' || !mime || !content) return null;
  const preview: UploadPreview = { mime, encoding: 'base64', content };
  if (typeof record.id === 'string' && record.id) preview.id = record.id;
  if (typeof record.size === 'number' && Number.isFinite(record.size) && record.size >= 0) {
    preview.size = record.size;
  }
  if (typeof record.sha256 === 'string' && record.sha256) preview.sha256 = record.sha256;
  return preview;
}

export class NiniClient {
  readonly transport: Transport;
  readonly clientKind: ClientKind;

  /** Highest `protocol` reported by the service (`info()` / `server.hello`). */
  private serverProtocol: number | null = null;

  constructor(options: NiniClientOptions) {
    this.clientKind = options.clientKind ?? 'web';
    if (options.transport) {
      this.transport = options.transport;
    } else {
      this.transport = new HttpTransport({
        baseUrl: options.baseUrl ?? '',
        token: options.token,
      });
    }
  }

  /** Direct mode: the service is reachable over HTTP/WS. */
  static direct(options: DirectClientOptions): NiniClient {
    return new NiniClient({
      transport: new HttpTransport(options),
      clientKind: options.clientKind,
    });
  }

  /** Relay mode: the service dialled out to a relay; we enter a pairing code. */
  static relay(options: RelayClientOptions): NiniClient {
    return new NiniClient({
      transport: new RelayTransport(options),
      clientKind: options.clientKind,
    });
  }

  /** Build a client around an injected transport (mock, tests). */
  static fromTransport(transport: Transport, clientKind: ClientKind = 'web'): NiniClient {
    return new NiniClient({ transport, clientKind });
  }

  /** Transport identity, handy for the UI (`direct` vs `relay` vs `mock`). */
  get kind(): TransportKind {
    return this.transport.kind;
  }

  /** Drop sockets and timers for good. */
  close(): void {
    this.transport.close();
  }

  /**
   * Background silence: close the event socket and its timers, keeping the
   * transport usable so a later `events(lastSeq)` resumes with `since`.
   * (iOS/Android background, browser `visibilitychange` → hidden.)
   */
  suspend(): void {
    this.transport.suspend();
  }

  /* ---------------------------- REST (contract §3) ---------------------------- */

  /** `GET /health` — no auth. Relay mode derives liveness from `/api/info`. */
  async health(options?: RequestOptions): Promise<HealthResponse> {
    if (this.transport.kind === 'relay') {
      const info = await this.info(options);
      return {
        ok: true,
        name: typeof info.name === 'string' ? info.name : 'nini',
        version: typeof info.version === 'string' ? info.version : '0.0.0',
      };
    }
    return this.transport.request<HealthResponse>('GET', '/health', undefined, options);
  }

  /** `GET /api/info`. Cached for 5 s (`cache:false` to force a fresh read). */
  async info(options?: RequestOptions): Promise<ServerInfo> {
    const info = await this.transport.request<ServerInfo>('GET', '/api/info', undefined, options);
    if (typeof info.protocol === 'number') this.serverProtocol = info.protocol;
    return info;
  }

  /**
   * `GET /api/sessions?limit=&before=` — one page, newest first (contract §27).
   *
   * ```ts
   * let page = await client.listSessions({ limit: 30 });
   * while (page.hasMore) page = await client.listSessions({ limit: 30, before: page.nextBefore });
   * ```
   *
   * The result is the item array (so `page.length`, `.filter`, `JSON.stringify`
   * and pre-cursor code keep working) plus `items`, `hasMore` and the opaque
   * `nextBefore` cursor (`null` on the last page). The positional form
   * `listSessions(limit, before, requestOptions)` still works for older callers.
   * Cached for 3 s.
   */
  async listSessions(
    options?: number | ListSessionsOptions,
    before?: string | null,
    requestOptions?: RequestOptions,
  ): Promise<SessionsPage> {
    const resolved: ListSessionsOptions =
      typeof options === 'number' ? { limit: options, before } : (options ?? {});
    const limit = resolved.limit ?? 50;
    const query = new URLSearchParams({ limit: String(limit) });
    if (resolved.before) query.set('before', resolved.before);
    const body = await this.transport.request<unknown>(
      'GET',
      `/api/sessions?${query.toString()}`,
      undefined,
      requestOptions,
    );
    const record =
      body && typeof body === 'object' && !Array.isArray(body)
        ? (body as Record<string, unknown>)
        : {};
    // Copy the array: the body may be a cached object shared with another caller.
    const page = unwrapItems<Session>(body).slice() as SessionsPage;
    // Non-enumerable so every pre-cursor array consumer (spread, JSON,
    // deep-equal, .map/.filter) sees exactly the old array.
    const descriptors: PropertyDescriptorMap = {
      items: { value: page, enumerable: false, configurable: true },
      hasMore: { value: record.has_more === true, enumerable: false, configurable: true },
      nextBefore: {
        value:
          typeof record.next_before === 'string' && record.next_before ? record.next_before : null,
        enumerable: false,
        configurable: true,
      },
    };
    // Contract §32 is additive: a service whose pin lookup failed omits
    // `pinned` outright. Absence means *unknown* (keep the local pin block),
    // so the key must stay off the page instead of being defaulted to `[]`.
    if (Array.isArray(record.pinned)) {
      descriptors.pinned = {
        value: record.pinned as Session[],
        enumerable: false,
        configurable: true,
      };
    }
    Object.defineProperties(page, descriptors);
    return page;
  }

  /**
   * `GET /api/search?q=&limit=[&cursor=]` — full-text search over every
   * transcript the daemon holds (`nini.db` under its `NINI_HOME`).
   *
   * ```ts
   * let page = await client.search('deploy gateway', { limit: 25 });
   * while (page.hasMore && page.cursor) page = await client.search(q, { cursor: page.cursor });
   * ```
   *
   * Scope is structural: the route takes the keyword (and paging) and nothing
   * else, so a search can never be aimed at another home or another machine.
   * The service clamps `limit` into `1..50` (default 20); pass a value and let
   * it decide rather than duplicating the bounds here.
   *
   * `cursor` / `restarted` / `degradedReason` are **optional** (additive
   * fields): an older service does not send them, and a key the service omitted
   * stays *absent* from the result. A paging daemon always includes `cursor`
   * and sends `null` on the last page, so `while (page.hasMore && page.cursor)`
   * is the loop; `degraded` means the answer came from a bounded scan, so
   * `hasMore === false` is not proof that nothing else matches.
   */
  async search(
    q: string,
    opts: SearchOptions = {},
    options?: RequestOptions,
  ): Promise<SearchResult> {
    const query = (q ?? '').trim();
    if (!query) {
      // The route answers `400 invalid_query`; fail here, before the round trip
      // (a full-history dump behind a search URL is exactly what it refuses).
      throw new NiniApiError(400, 'invalid_query', '搜索关键词不能为空');
    }
    const params = new URLSearchParams({ q: query });
    if (opts.limit !== undefined && opts.limit !== null) {
      params.set('limit', String(opts.limit));
    }
    if (opts.cursor) params.set('cursor', opts.cursor);const raw = await this.transport.request<unknown>(
      'GET',
      `/api/search?${params.toString()}`,
      undefined,
      options,
    );
    return normalizeSearchResult(raw);
  }

  /**
   * `GET /api/search/recent?q=&limit=[&beforeT=&beforeMessageId=]` — one
   * **newest-first** page over every transcript the daemon holds (T673).
   *
   * ```ts
   * let page = await client.searchRecent({ q, limit: 20 });
   * while (page.hasMore && page.next) {
   *   page = await client.searchRecent({
   *     q, limit: 20,                     // the same page size
   *     beforeT: page.next.t,             // verbatim — never reformat it
   *     beforeMessageId: page.next.messageId,
   *   });
   * }
   * ```
   *
   * This is the page a federated search merges across machines
   * ({@link federatedSearch} does the fan-out and the merge). The ordering is
   * `(createdAt DESC, messageId ASC)` on the **message's** time, and `next` is
   * that same key — which is what lets several machines' pages be stitched
   * without a second ordering to translate between.
   *
   * `beforeT` is compared **as a string** by the daemon, so echo `next.t` byte
   * for byte: `…10.412Z` and `…10.412000+00:00` are the same instant but
   * different strings, and rewriting one into the other moves the boundary.
   *
   * `order` is **not assumed**: an older daemon that ignores the ordering
   * answers `200` with its bm25 page. Check `page.order === 'recent'` before
   * merging (the federated layer maps anything else to `unsupported`).
   */
  async searchRecent(
    params: SearchRecentQuery,
    options?: RequestOptions,
  ): Promise<SearchRecentPage> {
    const query = (params?.q ?? '').trim();
    if (!query) {
      // `400 invalid_query` on the wire; also the only thing a caller can get
      // wrong here, so fail before the round trip (same rule as `search`).
      throw new NiniApiError(400, 'invalid_query', '搜索关键词不能为空');
    }
    if (params.beforeT && !params.beforeMessageId) {
      // `beforeMessageId` is what makes an anchor exact; the wire rejects the
      // reverse combination, and the merge layer always sends them as a pair.
      throw new NiniApiError(400, 'invalid_cursor', 'beforeMessageId 必须与 beforeT 一起传');
    }
    const search = new URLSearchParams({ q: query });
    if (params.limit !== undefined && params.limit !== null) {
      search.set('limit', String(params.limit));
    }
    if (params.beforeT) {
      search.set('beforeT', params.beforeT);
      search.set('beforeMessageId', params.beforeMessageId ?? '');
    }
    const raw = await this.transport.request<unknown>(
      'GET',
      `/api/search/recent?${search.toString()}`,
      undefined,
      options,
    );
    return normalizeSearchRecentPage(raw);
  }

  /** `POST /api/sessions`. */
  async createSession(input: CreateSessionInput = {}): Promise<Session> {
    this.assertWritable();
    const raw = await this.transport.request<unknown>('POST', '/api/sessions', input);
    const record = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
    const session = (record.session ?? raw) as Session;
    if (!session || typeof session.id !== 'string') {
      throw new NiniApiError(500, 'bad_payload', 'service 返回了无法解析的会话', raw);
    }
    return session;
  }

  /** `GET /api/sessions/{id}`. */
  getSession(sessionId: string, options?: RequestOptions): Promise<Session> {
    return this.transport.request<Session>(
      'GET',
      `/api/sessions/${encodeSegment(sessionId)}`,
      undefined,
      options,
    );
  }

  /**
   * `PATCH /api/sessions/{id}` → the renamed session (contract §35).
   *
   * Only the title changes: `updated_at`, `pinned_at` and `status` are left
   * exactly as they were, so a rename never reorders the list or invalidates a
   * paging cursor. A blank or >200-character title is rejected with
   * `422 invalid_title`; an unknown id is `404 not_found`.
   */
  async updateSession(sessionId: string, patch: UpdateSessionInput): Promise<Session> {
    this.assertWritable();
    const raw = await this.transport.request<unknown>(
      'PATCH',
      `/api/sessions/${encodeSegment(sessionId)}`,
      patch,
    );
    return unwrapSession(raw);
  }

  /**
   * Pin/unpin a session (contract §32), idempotently.
   *
   * `POST /api/sessions/{id}/pin` pins, `DELETE` unpins; both return the
   * session with its stored `pinned_at` (first write wins). Pinning does not
   * touch `updated_at`.
   */
  async setPin(sessionId: string, pinned: boolean): Promise<Session> {
    this.assertWritable();
    const raw = await this.transport.request<unknown>(
      pinned ? 'POST' : 'DELETE',
      `/api/sessions/${encodeSegment(sessionId)}/pin`,
    );
    return unwrapSession(raw);
  }

  /** `DELETE /api/sessions/{id}`. */
  async deleteSession(sessionId: string): Promise<void> {
    this.assertWritable();
    await this.transport.request<void>('DELETE', `/api/sessions/${encodeSegment(sessionId)}`);
  }

  /**
   * `GET /api/sessions/{id}/messages?limit=` — history with `parts` (v1.1 §11.1).
   * Prefer {@link snapshot} on cold start: one request instead of two.
   */
  async listMessages(sessionId: string, limit = 200, options?: RequestOptions): Promise<Message[]> {
    const body = await this.transport.request<Items<Message> | Message[]>(
      'GET',
      `/api/sessions/${encodeSegment(sessionId)}/messages?limit=${limit}`,
      undefined,
      options,
    );
    return unwrapItems<Message>(body);
  }

  /**
   * `GET /api/sessions/{id}/snapshot` (v1.1 §11.2) — session + messages(with parts)
   * + `last_seq`. Cold start: call this, then `events(snapshot.last_seq)`.
   * Cached for 3 s so a StrictMode double mount costs one request.
   */
  snapshot(sessionId: string, options?: RequestOptions): Promise<SessionSnapshot> {
    return this.transport.request<SessionSnapshot>(
      'GET',
      `/api/sessions/${encodeSegment(sessionId)}/snapshot`,
      undefined,
      options,
    );
  }

  /**
   * `POST /api/sessions/{id}/prompt` → `{message_id}`; the stream arrives via `events()`.
   *
   * **Retry-safe by construction.** Every call carries a `client_request_id`
   * (`input.clientRequestId`, or a fresh id) and the server answers a retry of
   * that id with the *original* `message_id`, without creating a second user
   * message or a second agent turn. That is why a timeout may be retried here
   * and nowhere else (see `retry.ts`).
   *
   * Pass your own `clientRequestId` when *you* retry across app restarts; the
   * generated one only covers retries inside this process.
   */
  async prompt(sessionId: string, input: string | PromptInput): Promise<PromptResult> {
    this.assertWritable();
    const clientRequestId =
      (typeof input === 'object'
        ? (input.clientRequestId ?? input.client_request_id)
        : undefined) ?? newRequestId('prompt');
    const body: PromptInput =
      typeof input === 'string'
        ? { text: input, client_request_id: clientRequestId }
        : {
            text: input.text,
            ...(input.attachments ? { attachments: input.attachments } : {}),
            client_request_id: clientRequestId,
          };
    const path = `/api/sessions/${encodeSegment(sessionId)}/prompt`;
    const send = () => this.transport.request<PromptResult>('POST', path, body);
    return isRetrySafe('POST', path, body) ? retryOnTimeout(send) : send();
  }

  /** `POST /api/sessions/{id}/abort`. */
  async abort(sessionId: string): Promise<void> {
    this.assertWritable();
    await this.transport.request<void>(
      'POST',
      `/api/sessions/${encodeSegment(sessionId)}/abort`,
      {},
    );
  }

  /**
   * `POST /api/permissions/{id}` — idempotent; `by` records this client (§2).
   *
   * The server applies the first decision and reports the current state for
   * later ones, so a timeout here is safe to retry (unlike most POSTs).
   */
  async resolvePermission(
    requestId: string,
    decision: PermissionDecision | { decision: PermissionDecision },
  ): Promise<void> {
    this.assertWritable();
    const value = typeof decision === 'string' ? decision : decision.decision;
    const path = `/api/permissions/${encodeSegment(requestId)}`;
    const body = { decision: value, by: this.clientKind };
    const send = () => this.transport.request<void>('POST', path, body);
    return isRetrySafe('POST', path, body) ? retryOnTimeout(send) : send();
  }

  /** `GET /api/files/tree?path=.&depth=2`. Cached for 3 s. */
  async fileTree(query: FileTreeQuery | string = {}, options?: RequestOptions): Promise<FileTree> {
    const normalized: FileTreeQuery = typeof query === 'string' ? { path: query } : query;
    const path = normalized.path ?? '.';
    const depth = normalized.depth ?? 2;
    const raw = await this.transport.request<unknown>(
      'GET',
      `/api/files/tree?path=${encodeURIComponent(path)}&depth=${depth}`,
      undefined,
      options,
    );
    return normalizeFileTree(raw, path, depth);
  }

  /** `GET /api/files/content?path=`. */
  fileContent(path: string, options?: RequestOptions): Promise<FileContent> {
    return this.transport.request<FileContent>(
      'GET',
      `/api/files/content?path=${encodeURIComponent(path)}`,
      undefined,
      options,
    );
  }

  /**
   * `GET /api/files/link-preview?path=&session=` (T1378) — read-only preview for
   * a local file link in a conversation. `session` resolves relative paths
   * against that session's cwd; the host may name absolute paths outside its
   * roots while a guest stays inside its own file scope (the service enforces it).
   */
  fileLinkPreview(
    path: string,
    options: RequestOptions & { session?: string | null } = {},
  ): Promise<FileContent> {
    const query = new URLSearchParams({ path });
    if (options.session) query.set('session', options.session);
    const requestOptions: RequestOptions = {};
    if (options.signal) requestOptions.signal = options.signal;
    if (options.cache !== undefined) requestOptions.cache = options.cache;
    return this.transport.request<FileContent>(
      'GET',
      `/api/files/link-preview?${query.toString()}`,
      undefined,
      requestOptions.signal || requestOptions.cache !== undefined ? requestOptions : undefined,
    );
  }

  /**
   * T1401: `GET /api/files/link-preview?media=true` — the base64 bytes of a
   * whitelisted image behind a chat file link. A daemon that predates the flag
   * ignores it and answers the *text* preview shape, so callers must check
   * `encoding === 'base64'` (see `LocalFilePreview`) before drawing it.
   */
  fileLinkMedia(
    path: string,
    options: RequestOptions & { session?: string | null } = {},
  ): Promise<FileContent> {
    const query = new URLSearchParams({ path, media: 'true' });
    if (options.session) query.set('session', options.session);
    const requestOptions: RequestOptions = {};
    if (options.signal) requestOptions.signal = options.signal;
    if (options.cache !== undefined) requestOptions.cache = options.cache;
    return this.transport.request<FileContent>(
      'GET',
      `/api/files/link-preview?${query.toString()}`,
      undefined,
      requestOptions.signal || requestOptions.cache !== undefined ? requestOptions : undefined,
    );
  }

  /**
   * `GET /api/uploads/{id}/preview` — an uploaded image's bytes as JSON base64
   * (`docs/UPLOADS.md` "Relay transport"). A relay connection cannot reach the
   * daemon's HTTP surface, so this is how an id-only attachment (uploaded over
   * a direct connection, e.g. the desktop web) is painted on a relayed client:
   * `data:${mime};base64,${content}`.
   *
   * Soft failure: a daemon that predates the route answers `404` / `405` (or an
   * unknown id answers `404 upload_not_found`) and a body that is not a
   * complete base64 preview is ignored — both return `null`, which callers
   * render as the filename chip. Every other failure (401/403/network) throws.
   */
  async uploadPreview(uploadId: string, options?: RequestOptions): Promise<UploadPreview | null> {
    const path = `/api/uploads/${encodeSegment(uploadId)}/preview`;
    let raw: unknown;
    try {
      raw = await this.transport.request<unknown>('GET', path, undefined, options);
    } catch (error) {
      if (error instanceof NiniApiError && (error.status === 404 || error.status === 405)) {
        return null;
      }
      throw error;
    }
    return normalizeUploadPreview(raw);
  }

  /** `PUT /api/files/content`; a stale `expected_hash` rejects with status 409. */
  async writeFile(input: WriteFileInput): Promise<WriteFileResult> {
    this.assertWritable();
    const raw = await this.transport.request<unknown>('PUT', '/api/files/content', input);
    const record = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
    return { hash: typeof record.hash === 'string' ? record.hash : '' };
  }

  /** `GET /api/files/diff?path=` (empty diff when git is unavailable). */
  async fileDiff(path: string, options?: RequestOptions): Promise<FileDiff> {
    const raw = await this.transport.request<unknown>(
      'GET',
      `/api/files/diff?path=${encodeURIComponent(path)}`,
      undefined,
      options,
    );
    return normalizeFileDiff(raw, path);
  }

  /** `POST /api/pty` → `{pty_id}` (low level; prefer {@link openPty}). */
  async createPty(input: Partial<PtyCreateInput> = {}): Promise<PtyCreateResult> {
    this.assertWritable();
    return this.transport.request<PtyCreateResult>('POST', '/api/pty', {
      cols: input.cols ?? 80,
      rows: input.rows ?? 24,
      cwd: input.cwd ?? undefined,
    });
  }

  /** Open a terminal: direct mode creates the PTY and connects its WS. */
  openPty(options: PtyOptions): Promise<PtyHandle> {
    this.assertWritable();
    return this.transport.openPty(options);
  }

  /* ------------------------------ WS stream (§4) ----------------------------- */

  /**
   * Subscribe to the main event stream.
   *
   * Contract §4: the service sends `server.hello` first, replays events `> since`,
   * then goes live. On any drop the transport reconnects with exponential backoff
   * (1s/2s/4s/8s …, capped at 30s) and resumes from the highest `seq` it already
   * yielded, so no event is lost or repeated.
   *
   * ```ts
   * for await (const event of client.events(lastSeq)) { … }
   * ```
   */
  events(since = 0, options: EventOptions = {}): AsyncIterable<EventEnvelope> {
    return this.transport.events(since, options);
  }

  /* -------------------------------- internals -------------------------------- */

  /** Contract §7: refuse writes against a newer protocol than this SDK understands. */
  private assertWritable(): void {
    if (this.serverProtocol !== null && this.serverProtocol > PROTOCOL_VERSION) {
      throw new NiniApiError(
        0,
        'upgrade_required',
        `Service speaks protocol v${this.serverProtocol}; refusing to write from a v${PROTOCOL_VERSION} client.`,
      );
    }
  }
}

function encodeSegment(value: string): string {
  return encodeURIComponent(value);
}

/**
 * `{ok, session}` (pin/rename) or a bare session → the session object.
 * Both verbs answer with the full session dump, so one helper is enough.
 */
function unwrapSession(raw: unknown): Session {
  const record = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  const session = (record.session ?? raw) as Session;
  if (!session || typeof session !== 'object' || typeof session.id !== 'string') {
    throw new NiniApiError(500, 'bad_payload', 'service 返回了无法解析的会话', raw);
  }
  return session;
}

export { NiniApiError, messageForError };
export type { ServerHelloData };
