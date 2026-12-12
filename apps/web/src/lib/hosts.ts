/**
 * T688 / R-2 — 多主机注册表（ADR: `20261212-t685-multi-host-registry-adr.md` v3）。
 *
 * 这是一个**叠加式**清单：`nini.web.connection[.client]`（当前连接）一字不动，
 * 额外主机落在 `nini.web.hosts[.client]`。清单为空 ⇒ 单台路径是死代码
 * （§6.1 M-1：`hostsForFederation` 返回 `[]`，不是 `[current]`）。
 *
 * 三条不能改的规则（ADR 已定，实现照抄）：
 *
 *   1. **身份只由 `user_id` 产生**（§3.5 / Q7）：
 *      `hostId = "h_" + sha256("nini-host-v1\0" + userId)[:8]`。
 *      `user_id` 缺失 / 空 / 非字符串 ⇒ **拒绝入册**，没有 `machine_id` 回退。
 *      哈希手写同步实现（`crypto.subtle` 是异步的，而 cursor 语义要求同步可复算）。
 *   2. **秘密与条目分表**（§4.6 / Q1）：条目 JSON 里没有 `token/code/clientToken`；
 *      `persist:'local'` 的秘密在 `localStorage['nini.web.hostSecrets']`，
 *      `persist:'session'` 的在 `sessionStorage` 的同名表。加载时按 `persist`
 *      **只查那一张表**，查不到就整条丢弃（不留半条），并让调用方提示一次。
 *   3. **G-ADD 五道门禁**（§4.6）：形状 → 真探测 `/api/info` → `user_id` 存在 →
 *      同 hostId 同 userId 时按 target 分 4a（upsert）/ 4b（必须确认）→
 *      同 hostId 不同 userId 拒绝 → 上限 8。
 *
 * 模块不入 boot（§6.1 M-3）：`App` / `useStore` / `connection` / `ModeBadge` 都不许
 * 静态 import 本文件；页面和设置页都用 `await import('../lib/hosts')`。
 */

import type { ServerInfo } from '@nini/sdk-ts';

import { createClient, isRelayCode, type ConnectionConfig } from './connection';
import type { FederatedHostSpec } from './federatedSearch';
import { HOSTS_BACKUP_SUFFIX, HOST_SECRETS_KEY, HOSTS_STORAGE_KEY, HOSTS_CLIENT_STORAGE_KEY, hostsStorageKey } from './hostsStorage';
import { t } from './i18n';
import { currentWindowMode, type WindowMode } from './mode';

/* ------------------------------------------------------------------ 常量 */

export const HOST_LIMIT = 8;
/**
 * 存储键与 `hostsStorageKey()` 在 `hostsStorage.ts`（T686）：侧栏要在 boot 里数
 * 条目，又不能静态 import 本模块，所以键单独放一个 boot 安全的小模块。这里
 * 原样 re-export，`hosts.test.mjs` 与既有调用点一个字都不用改。
 */
export {
  HOSTS_STORAGE_KEY,
  HOSTS_CLIENT_STORAGE_KEY,
  HOSTS_BACKUP_SUFFIX,
  HOST_SECRETS_KEY,
  hostsStorageKey,
};

/** `h_` + 8 hex。冻结向量见 `apps/web/scripts/hosts.test.mjs`（改算法即红）。 */
export const HOST_ID_PATTERN = /^h_[0-9a-f]{8}$/;

const HOST_SALT = 'nini-host-v1\0';
/** relay `/api/info.name` 在这些值上算「通用名」，label 改用 userId 尾 6 位。 */
const GENERIC_HOST_NAMES = new Set(['nini', 'nini-mock', 'nini-service', 'localhost', '']);

/* --------------------------------------------------------------- sha256 */

const K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

const rotr = (value: number, bits: number): number => (value >>> bits) | (value << (32 - bits));

/** 同步 SHA-256（UTF-8 输入，小写 hex）。 */
export function sha256Hex(text: string): string {
  const data = new TextEncoder().encode(text);
  const bitLength = data.length * 8;
  const padded = (((data.length + 9) >> 6) + 1) << 6;
  const buffer = new Uint8Array(padded);
  buffer.set(data);
  buffer[data.length] = 0x80;
  const view = new DataView(buffer.buffer);
  view.setUint32(padded - 8, Math.floor(bitLength / 0x100000000), false);
  view.setUint32(padded - 4, bitLength >>> 0, false);

  const hash = new Uint32Array([
    0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
  ]);
  const w = new Uint32Array(64);

  for (let offset = 0; offset < padded; offset += 64) {
    for (let index = 0; index < 16; index += 1) {
      w[index] = view.getUint32(offset + index * 4, false);
    }
    for (let index = 16; index < 64; index += 1) {
      const s0 = rotr(w[index - 15], 7) ^ rotr(w[index - 15], 18) ^ (w[index - 15] >>> 3);
      const s1 = rotr(w[index - 2], 17) ^ rotr(w[index - 2], 19) ^ (w[index - 2] >>> 10);
      w[index] = (w[index - 16] + s0 + w[index - 7] + s1) >>> 0;
    }
    let a = hash[0];
    let b = hash[1];
    let c = hash[2];
    let d = hash[3];
    let e = hash[4];
    let f = hash[5];
    let g = hash[6];
    let h = hash[7];
    for (let index = 0; index < 64; index += 1) {
      const s1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
      const ch = (e & f) ^ (~e & g);
      const t1 = (h + s1 + ch + K[index] + w[index]) >>> 0;
      const s0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const t2 = (s0 + maj) >>> 0;
      h = g;
      g = f;
      f = e;
      e = (d + t1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (t1 + t2) >>> 0;
    }
    hash[0] = (hash[0] + a) >>> 0;
    hash[1] = (hash[1] + b) >>> 0;
    hash[2] = (hash[2] + c) >>> 0;
    hash[3] = (hash[3] + d) >>> 0;
    hash[4] = (hash[4] + e) >>> 0;
    hash[5] = (hash[5] + f) >>> 0;
    hash[6] = (hash[6] + g) >>> 0;
    hash[7] = (hash[7] + h) >>> 0;
  }
  return [...hash].map((value) => value.toString(16).padStart(8, '0')).join('');
}

/* ---------------------------------------------------------------- 身份 */

/**
 * I2：入册即冻结，进 cursor。**只**由 `user_id` 决定，`label/config/probe` 变化
 * 不改它（S1）；同一台机重复添加必然同 id（S3 / I3）。
 */
export function hostIdFor(userId: string): string {
  return `h_${sha256Hex(HOST_SALT + userId).slice(0, 8)}`;
}

/** `user_id` 是字符串且非空才算「机器能稳定识别」（G-ADD #3）。 */
export function userIdOf(info: Pick<ServerInfo, 'user_id'> | null | undefined): string | null {
  const value = info?.user_id;
  return typeof value === 'string' && value.length > 0 ? value : null;
}

/* --------------------------------------------------------------- 存储 */

/** localStorage / sessionStorage 的最小面（测试注入用）。 */
export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

export type HostPersist = 'local' | 'session';

export interface HostProbe {
  at: string;
  name: string;
  version?: string;
  searchRecent: boolean;
  pageable: boolean;
}

export interface HostLastError {
  at: string;
  status: string;
  reason?: string;
}

/** 一条主机（**内存形状**：`config` 已合并秘密；落盘时再拆开）。 */
export interface HostEntry {
  hostId: string;
  userId: string;
  label: string;
  config: ConnectionConfig;
  credential: { owner: 'registry' } | { owner: 'shell'; pairingId: string };
  persist: HostPersist;
  probe: HostProbe | null;
  addedAt: string;
  lastOkAt?: string;
  lastError?: HostLastError;
}

/** 序列化后的条目：`config` 不含任何秘密（S5）。 */
export interface StoredHostEntry {
  hostId: string;
  userId: string;
  label: string;
  config: { mode: 'direct'; baseUrl: string } | { mode: 'relay'; relayUrl: string };
  credential: { owner: 'registry' } | { owner: 'shell'; pairingId: string };
  persist: HostPersist;
  probe: HostProbe | null;
  addedAt: string;
  lastOkAt?: string;
  lastError?: HostLastError;
}

export interface HostEnvelopeV1 {
  v: 1;
  hosts: StoredHostEntry[];
}

type SecretEntry =
  | { mode: 'direct'; token: string }
  | { mode: 'relay'; code: string; clientToken?: string };

type SecretTable = Record<string, SecretEntry>;

export interface HostsDeps {
  storage: StorageLike;
  session: StorageLike;
  /** G-ADD #2：用**该主机自己的凭据**读 `GET /api/info`。 */
  probe: (config: ConnectionConfig) => Promise<ServerInfo>;
  now?: () => Date;
}

/** 探测失败时的错误分类（G-ADD #2 的文案分支）。 */
export interface ProbeFailure {
  kind: 'unauthorized' | 'unreachable';
  message: string;
}

function memoryStorage(): StorageLike {
  const map = new Map<string, string>();
  return {
    getItem: (key) => (map.has(key) ? (map.get(key) as string) : null),
    setItem: (key, value) => void map.set(key, String(value)),
    removeItem: (key) => void map.delete(key),
  };
}

async function probeWithClient(config: ConnectionConfig): Promise<ServerInfo> {
  const client = createClient(config);
  try {
    return await client.info({ cache: false });
  } finally {
    client.close();
  }
}

/** 浏览器默认依赖；非浏览器环境（node 单测）退化成内存表。 */
export function browserHostsDeps(overrides: Partial<HostsDeps> = {}): HostsDeps {
  const win = typeof window === 'undefined' ? null : window;
  return {
    storage: win?.localStorage ?? memoryStorage(),
    session: win?.sessionStorage ?? memoryStorage(),
    probe: probeWithClient,
    now: () => new Date(),
    ...overrides,
  };
}

function resolveMode(mode?: WindowMode | null): WindowMode | null {
  return mode === undefined ? currentWindowMode() : mode;
}

function readSecretTable(store: StorageLike): SecretTable {
  let raw: string | null = null;
  try {
    raw = store.getItem(HOST_SECRETS_KEY);
  } catch {
    return {};
  }
  if (!raw) return {};
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    return parsed as SecretTable;
  } catch {
    return {};
  }
}

function writeSecretTable(store: StorageLike, table: SecretTable): void {
  try {
    store.setItem(HOST_SECRETS_KEY, JSON.stringify(table));
  } catch {
    /* storage disabled — the entry will be dropped on the next load */
  }
}

function secretOf(entry: Pick<HostEntry, 'config'>): SecretEntry | null {
  const config = entry.config;
  if (config.mode === 'direct') {
    return typeof config.token === 'string' ? { mode: 'direct', token: config.token } : null;
  }
  if (typeof config.code !== 'string') return null;
  return {
    mode: 'relay',
    code: config.code,
    ...(typeof config.clientToken === 'string' ? { clientToken: config.clientToken } : {}),
  };
}

/** S5：条目 JSON 里没有 token / code / clientToken。 */
export function serializeEntry(entry: HostEntry): StoredHostEntry {
  const config: StoredHostEntry['config'] =
    entry.config.mode === 'direct'
      ? { mode: 'direct', baseUrl: entry.config.baseUrl }
      : { mode: 'relay', relayUrl: entry.config.relayUrl };
  return {
    hostId: entry.hostId,
    userId: entry.userId,
    label: entry.label,
    config,
    credential: entry.credential,
    persist: entry.persist,
    probe: entry.probe,
    addedAt: entry.addedAt,
    ...(entry.lastOkAt ? { lastOkAt: entry.lastOkAt } : {}),
    ...(entry.lastError ? { lastError: entry.lastError } : {}),
  };
}

/** 一条坏字段就丢这一条，保留其余（I5 / §5.3）。 */
function parseStoredEntry(value: unknown): StoredHostEntry | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  const hostId = record.hostId;
  const userId = record.userId;
  if (typeof hostId !== 'string' || typeof userId !== 'string' || !userId) return null;
  const config = record.config as Record<string, unknown> | undefined;
  if (!config || typeof config !== 'object') return null;
  const mode = config.mode === 'relay' ? 'relay' : config.mode === 'direct' ? 'direct' : null;
  if (mode === 'direct' && typeof config.baseUrl !== 'string') return null;
  if (mode === 'relay' && typeof config.relayUrl !== 'string') return null;
  if (!mode) return null;
  const persist = record.persist === 'session' ? 'session' : 'local';
  const probe =
    record.probe && typeof record.probe === 'object' && !Array.isArray(record.probe)
      ? (record.probe as HostProbe)
      : null;
  return {
    hostId,
    userId,
    label: typeof record.label === 'string' && record.label ? record.label : hostId,
    config:
      mode === 'direct'
        ? { mode: 'direct', baseUrl: String(config.baseUrl) }
        : { mode: 'relay', relayUrl: String(config.relayUrl) },
    credential: { owner: 'registry' },
    persist,
    probe,
    addedAt: typeof record.addedAt === 'string' ? record.addedAt : new Date().toISOString(),
    ...(typeof record.lastOkAt === 'string' ? { lastOkAt: record.lastOkAt } : {}),
    ...(record.lastError && typeof record.lastError === 'object'
      ? { lastError: record.lastError as HostLastError }
      : {}),
  };
}

/**
 * 读信封（不碰秘密表）。
 *
 * - **信封坏了**（坏 JSON / 未知 `v` / 非数组）⇒ `[]` + `corrupt`（I5：整份不可信）；
 * - **单条坏了** ⇒ 只丢这一条（`rejected` 计数），其余照读（§5.3，对齐
 *   `parseDesktopRecent` 的策略）。
 */
export function parseHostEnvelope(
  raw: string | null,
): { hosts: StoredHostEntry[]; corrupt: boolean; rejected: number } {
  if (!raw) return { hosts: [], corrupt: false, rejected: 0 };
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { hosts: [], corrupt: true, rejected: 0 };
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { hosts: [], corrupt: true, rejected: 0 };
  }
  const record = parsed as Record<string, unknown>;
  if (record.v !== 1 || !Array.isArray(record.hosts)) {
    return { hosts: [], corrupt: true, rejected: 0 };
  }
  const hosts = record.hosts
    .map(parseStoredEntry)
    .filter((entry): entry is StoredHostEntry => entry !== null);
  return { hosts, corrupt: false, rejected: record.hosts.length - hosts.length };
}

export interface LoadHostsResult {
  entries: HostEntry[];
  /** 本条会话里因缺秘密被丢弃的条数（调用方提示一次，§4.6 第 4 步）。 */
  droppedForMissingSecret: number;
  /** 单条字段坏、被丢掉的条数（其余照读）。 */
  rejected: number;
  /** 信封整体不可读（坏 JSON / 未知 v / 非数组）⇒ 调用方按空清单处理并提示。 */
  corrupt: boolean;
  raw: string | null;
}

/**
 * 加载 + 重水化：条目 × 秘密表按 `persist` 合并，缺秘密即丢弃。
 *
 * **不反写**（§4.6 第 5 步）：坏构建不该洗掉用户数据；下一次成功写入才落盘。
 */
export function loadHosts(deps: HostsDeps, mode?: WindowMode | null): LoadHostsResult {
  const key = hostsStorageKey(resolveMode(mode));
  let raw: string | null = null;
  try {
    raw = deps.storage.getItem(key);
  } catch {
    raw = null;
  }
  const { hosts, corrupt, rejected } = parseHostEnvelope(raw);
  const localSecrets = readSecretTable(deps.storage);
  const sessionSecrets = readSecretTable(deps.session);

  const entries: HostEntry[] = [];
  let dropped = 0;
  for (const stored of hosts) {
    const secret = (stored.persist === 'session' ? sessionSecrets : localSecrets)[stored.hostId];
    const merged = mergeSecret(stored, secret);
    if (!merged) {
      dropped += 1;
      continue;
    }
    entries.push(merged);
  }
  return { entries, droppedForMissingSecret: dropped, rejected, corrupt, raw };
}

function mergeSecret(stored: StoredHostEntry, secret: SecretEntry | undefined): HostEntry | null {
  if (!secret || secret.mode !== stored.config.mode) return null;
  const config: ConnectionConfig =
    secret.mode === 'direct'
      ? {
          mode: 'direct',
          baseUrl: (stored.config as { baseUrl: string }).baseUrl,
          token: secret.token,
        }
      : {
          mode: 'relay',
          relayUrl: (stored.config as { relayUrl: string }).relayUrl,
          code: secret.code,
          ...(secret.clientToken ? { clientToken: secret.clientToken } : {}),
        };
  return {
    hostId: stored.hostId,
    userId: stored.userId,
    label: stored.label,
    config,
    credential: stored.credential,
    persist: stored.persist,
    probe: stored.probe,
    addedAt: stored.addedAt,
    ...(stored.lastOkAt ? { lastOkAt: stored.lastOkAt } : {}),
    ...(stored.lastError ? { lastError: stored.lastError } : {}),
  };
}

function writeEnvelope(
  deps: HostsDeps,
  mode: WindowMode | null,
  entries: readonly HostEntry[],
  options: { backup?: boolean } = {},
): void {
  const key = hostsStorageKey(mode);
  const next = JSON.stringify({
    v: 1,
    hosts: entries.map(serializeEntry),
  } satisfies HostEnvelopeV1);

  if (options.backup !== false) {
    try {
      const previous = deps.storage.getItem(key);
      // 单槽备份（§5.3）：每次覆盖，不按时间戳增殖副本（那等于把凭据复制 N 份）。
      if (previous !== null && previous !== next) {
        deps.storage.setItem(`${key}${HOSTS_BACKUP_SUFFIX}`, previous);
      }
    } catch {
      /* best effort */
    }
  }

  // 写入顺序：先秘密表，再条目（条目是索引；崩溃时宁可「有条目没秘密」被丢弃）。
  const local: SecretTable = {};
  const session: SecretTable = {};
  for (const entry of entries) {
    const secret = secretOf(entry);
    if (!secret) continue;
    if (entry.persist === 'session') session[entry.hostId] = secret;
    else local[entry.hostId] = secret;
  }
  writeSecretTable(deps.storage, local);
  writeSecretTable(deps.session, session);

  try {
    deps.storage.setItem(key, next);
  } catch {
    /* storage disabled */
  }
}

/* ------------------------------------------------------------ targetKey */

/** 小写 scheme+host、去默认端口、去尾斜杠/路径（§4.5 规则 2/6）。 */
export function targetKey(config: ConnectionConfig): string {
  const raw = config.mode === 'direct' ? config.baseUrl : config.relayUrl;
  try {
    const url = new URL(raw);
    return `${url.protocol.toLowerCase()}//${url.host.toLowerCase()}`;
  } catch {
    return raw.trim().toLowerCase();
  }
}

function hostLabelOf(config: ConnectionConfig): string {
  try {
    return new URL(config.mode === 'direct' ? config.baseUrl : config.relayUrl).host;
  } catch {
    return config.mode === 'direct' ? config.baseUrl : config.relayUrl;
  }
}

/* ---------------------------------------------------------------- 添加 */

export interface AddHostInput {
  config: ConnectionConfig;
  label?: string;
  persist?: HostPersist;
  /** 4b：用户确认「把这台的地址改成新 target」后才允许替换。 */
  confirmTargetChange?: boolean;
  mode?: WindowMode | null;
}

export type AddHostErrorCode =
  | 'invalid_config'
  | 'probe_failed'
  | 'missing_user_id'
  | 'target_changed'
  | 'host_id_conflict'
  | 'limit_reached'
  | 'storage_failed';

export type AddHostResult =
  | { ok: true; entry: HostEntry; replaced: boolean; entries: HostEntry[] }
  | {
      ok: false;
      code: AddHostErrorCode;
      message: string;
      /** 4b 的待确认载荷：`existing` 是现在的条目，`next` 是这次要写进去的。 */
      pending?: { existing: HostEntry; next: HostEntry };
    };

function invalidConfigMessage(config: ConnectionConfig): string | null {
  if (config.mode === 'direct') {
    const url = safeUrl(config.baseUrl);
    if (!url || (url.protocol !== 'http:' && url.protocol !== 'https:')) {
      return t('hosts.error.invalidBaseUrl');
    }
    return null;
  }
  const url = safeUrl(config.relayUrl);
  if (!url || !['ws:', 'wss:', 'http:', 'https:'].includes(url.protocol)) {
    return t('hosts.error.invalidRelayUrl');
  }
  if (!isRelayCode(config.code)) return t('hosts.error.invalidCode');
  return null;
}

function safeUrl(value: string): URL | null {
  try {
    return new URL(value);
  } catch {
    return null;
  }
}

function probeFailureMessage(error: unknown): string {
  const status = (error as { status?: unknown } | null)?.status;
  if (status === 401 || status === 403) return t('hosts.error.unauthorized');
  return t('hosts.error.unreachable');
}

/**
 * G-ADD：添加一台主机（§4.6）。任何一步失败都**不写任何键**。
 *
 * 顺序固定：形状 → 真探测 → `user_id` → 同 hostId（4a/4b）→ 撞 id → 上限。
 */
export async function addHost(
  input: AddHostInput,
  deps: HostsDeps = browserHostsDeps(),
): Promise<AddHostResult> {
  const mode = resolveMode(input.mode);
  const config = input.config;
  const shapeError = invalidConfigMessage(config);
  if (shapeError) return { ok: false, code: 'invalid_config', message: shapeError };

  // G-ADD #2 — 添加即探测（D3）：没有「未探明」条目，就没有三处猜值。
  let info: ServerInfo;
  try {
    info = await deps.probe(config);
  } catch (error) {
    return { ok: false, code: 'probe_failed', message: probeFailureMessage(error) };
  }

  // G-ADD #3 — 身份只由 user_id 产生，缺失即拒绝（Q7，没有回退）。
  const userId = userIdOf(info);
  if (!userId) {
    return { ok: false, code: 'missing_user_id', message: t('hosts.error.missingUserId') };
  }

  const hostId = hostIdFor(userId);
  const loaded = loadHosts(deps, mode);
  const entries = loaded.entries;
  const existing = entries.find((entry) => entry.hostId === hostId);

  const now = (deps.now ?? (() => new Date()))().toISOString();
  const probe: HostProbe = {
    at: now,
    name: typeof info.name === 'string' ? info.name : hostLabelOf(config),
    ...(typeof info.version === 'string' ? { version: info.version } : {}),
    searchRecent: Array.isArray(info.capabilities) && info.capabilities.includes('search.recent'),
    pageable: Array.isArray(info.capabilities) && info.capabilities.includes('search.cursor'),
  };

  const named = typeof probe.name === 'string' ? probe.name : '';
  const fallbackLabel =
    config.mode === 'direct'
      ? hostLabelOf(config)
      : GENERIC_HOST_NAMES.has(named)
        ? userId.slice(-6)
        : named;
  const label = input.label?.trim() || fallbackLabel;
  // 重新添加同一台机时，没显式选 persist 就沿用原条目的（不把会话级悄悄升级成本地级）。
  const persist: HostPersist =
    input.persist === 'session' ? 'session' : input.persist === 'local' ? 'local' : (existing?.persist ?? 'local');

  if (existing && existing.userId === userId) {
    // G-ADD #4 — 同 hostId 同 userId：同 target 才 upsert，不同 target 必须确认。
    if (targetKey(existing.config) !== targetKey(config)) {
      if (!input.confirmTargetChange) {
        return {
          ok: false,
          code: 'target_changed',
          message: t('hosts.error.targetChanged', {
            from: hostLabelOf(existing.config),
            to: hostLabelOf(config),
          }),
          pending: {
            existing,
            next: { ...existing, config, probe, persist },
          },
        };
      }
      const replacedEntry: HostEntry = {
        ...existing,
        config,
        probe,
        persist,
        // `label` 与 `hostId` 保留（I2 / §4.5 规则 1）；换地址不改身份。
      };
      const nextEntries = entries.map((entry) => (entry.hostId === hostId ? replacedEntry : entry));
      writeEnvelope(deps, mode, nextEntries);
      return { ok: true, entry: replacedEntry, replaced: true, entries: nextEntries };
    }
    // 4a：同 target → upsert，刷新 probe（label 保留用户改过的值）。
    const updated: HostEntry = {
      ...existing,
      probe,
      persist,
      ...(input.label?.trim() ? { label: input.label.trim() } : {}),
    };
    const nextEntries = entries.map((entry) => (entry.hostId === hostId ? updated : entry));
    writeEnvelope(deps, mode, nextEntries);
    return { ok: true, entry: updated, replaced: true, entries: nextEntries };
  }

  if (existing && existing.userId !== userId) {
    // G-ADD #5 / S7 — 哈希碰撞或伪造：拒绝，不覆盖、不并存。
    return {
      ok: false,
      code: 'host_id_conflict',
      message: t('hosts.error.hostIdConflict', { hostId }),
    };
  }

  // S4 / Q2 — 第 9 台显式拒绝，不静默截断。
  if (entries.length >= HOST_LIMIT) {
    return { ok: false, code: 'limit_reached', message: t('hosts.error.limit', { limit: HOST_LIMIT }) };
  }

  const entry: HostEntry = {
    hostId,
    userId,
    label,
    config,
    credential: { owner: 'registry' },
    persist,
    probe,
    addedAt: now,
  };
  const nextEntries = [...entries, entry];
  writeEnvelope(deps, mode, nextEntries);
  return { ok: true, entry, replaced: false, entries: nextEntries };
}

/* ------------------------------------------------------------ 删除/清空 */

/** 把 `.bak` 里同一条的明文也去掉（P1-4：「删了但没删」是明确禁止的）。 */
function scrubBackup(deps: HostsDeps, mode: WindowMode | null, hostId: string): void {
  const key = `${hostsStorageKey(mode)}${HOSTS_BACKUP_SUFFIX}`;
  let raw: string | null = null;
  try {
    raw = deps.storage.getItem(key);
  } catch {
    return;
  }
  if (raw === null) return;
  const { hosts, corrupt } = parseHostEnvelope(raw);
  if (corrupt) {
    // 坏备份无法安全过滤：直接丢掉，绝不把可能含秘密的字节留在盘上。
    try {
      deps.storage.removeItem(key);
    } catch {
      /* ignore */
    }
    return;
  }
  const remaining = hosts.filter((entry) => entry.hostId !== hostId);
  if (remaining.length === hosts.length) return;
  try {
    deps.storage.setItem(key, JSON.stringify({ v: 1, hosts: remaining } satisfies HostEnvelopeV1));
  } catch {
    /* ignore */
  }
}

/**
 * 删除一条（**只动本机清单**，不承诺吊销远端凭据，I6 / §8.5）。
 *
 * 顺序与写入相反：先删条目，再删秘密；`.bak` 同步清（P1-4）。
 */
export function removeHost(
  hostId: string,
  deps: HostsDeps = browserHostsDeps(),
  mode?: WindowMode | null,
): { ok: boolean; entries: HostEntry[] } {
  const resolved = resolveMode(mode);
  const loaded = loadHosts(deps, resolved);
  const nextEntries = loaded.entries.filter((entry) => entry.hostId !== hostId);
  if (nextEntries.length === loaded.entries.length) {
    return { ok: false, entries: loaded.entries };
  }
  writeEnvelope(deps, resolved, nextEntries, { backup: false });
  // 两张表都删（该条可能因缺秘密未进 entries，但秘密表里仍有残留）。
  for (const store of [deps.storage, deps.session]) {
    const table = readSecretTable(store);
    if (table[hostId]) {
      delete table[hostId];
      writeSecretTable(store, table);
    }
  }
  scrubBackup(deps, resolved, hostId);
  forgetRegistryClient(hostId);
  return { ok: true, entries: nextEntries };
}

/**
 * 清空本机所有远程凭据：`hosts*` + 两张秘密表 + `.bak`。
 *
 * **不触碰** `nini.web.connection[.client]`（那是「当前连接」，不是清单；R2-12）。
 */
export function clearHosts(deps: HostsDeps = browserHostsDeps()): void {
  for (const key of [HOSTS_STORAGE_KEY, HOSTS_CLIENT_STORAGE_KEY]) {
    try {
      deps.storage.removeItem(key);
      deps.storage.removeItem(`${key}${HOSTS_BACKUP_SUFFIX}`);
    } catch {
      /* ignore */
    }
  }
  for (const store of [deps.storage, deps.session]) {
    try {
      store.removeItem(HOST_SECRETS_KEY);
    } catch {
      /* ignore */
    }
  }
  closeRegistryClients();
}

/* ------------------------------------------------------- client 复用表 */

interface CachedClient {
  fingerprint: string;
  client: ReturnType<typeof createClient>;
}

const registryClients = new Map<string, CachedClient>();

/** `mode | target | sha256(secret)[:8]`（§7.1 分支 2）。 */
export function fingerprintOf(config: ConnectionConfig): string {
  const secret =
    config.mode === 'direct' ? config.token : `${config.code}\0${config.clientToken ?? ''}`;
  return `${config.mode}|${targetKey(config)}|${sha256Hex(secret).slice(0, 8)}`;
}

/**
 * 清单内其它主机 → 复用的 `NiniClient`。同一 hostId 同 fingerprint 拿同一实例；
 * fingerprint 变了先 `close()` 旧的（恰好一次），不在 Map 里留残骸（P1-5）。
 *
 * 当前连接**不进这张表**（它是 `store.transport`，永不 close，D7 / I9）。
 */
export function clientFor(hostId: string, config: ConnectionConfig) {
  const fingerprint = fingerprintOf(config);
  const cached = registryClients.get(hostId);
  if (cached && cached.fingerprint === fingerprint) return cached.client;
  if (cached) {
    cached.client.close();
    registryClients.delete(hostId);
  }
  const client = createClient(config);
  registryClients.set(hostId, { fingerprint, client });
  return client;
}

export function hasRegistryClient(hostId: string): boolean {
  return registryClients.has(hostId);
}

/** 删除一条 / 卸载页面：关闭**该条**的 client（恰好一次）。 */
export function forgetRegistryClient(hostId: string): void {
  const cached = registryClients.get(hostId);
  if (!cached) return;
  registryClients.delete(hostId);
  cached.client.close();
}

/** 离开 `/search`：关闭全部（当前连接从来不在表里）。 */
export function closeRegistryClients(): void {
  const cached = [...registryClients.values()];
  registryClients.clear();
  for (const item of cached) item.client.close();
}

/* ------------------------------------------------ 清单 → 带 client 的规格 */

/**
 * 把 `hostsForFederation` 的纯规格补上可复用的 client：
 * - 当前连接（`spec.client` 已由调用方给出）**原样返回**，不进缓存、永不 close（I9）；
 * - 其余条目按 hostId 复用（`clientFor`）。
 */
export function withRegistryClients(specs: readonly FederatedHostSpec[]): FederatedHostSpec[] {
  return specs.map((spec) => {
    if (spec.client || !spec.config) return spec;
    return { ...spec, client: clientFor(spec.hostId, spec.config) };
  });
}

/**
 * 预热（§7.1 末段）：清单加载后对每台**非当前**主机调一次 `client.info()`，
 * 触发 relay 路由 / 握手并顺带刷新 probe。失败只 `lastError`，不删条目（I7）。
 */
export function prewarmRegistryHosts(specs: readonly FederatedHostSpec[]): void {
  for (const spec of specs) {
    const cached = registryClients.get(spec.hostId);
    if (!cached) continue; // 当前连接不在表里：它已经在跑，不重复问
    void cached.client.info({ cache: false }).catch(() => undefined);
  }
}

/* -------------------------------------------------------------- 接缝 */

export interface HostsSeam {
  add: (config: ConnectionConfig | AddHostInput) => Promise<AddHostResult>;
  list: () => Array<{
    hostId: string;
    userId: string;
    label: string;
    target: string;
    persist: HostPersist;
    probe: HostProbe | null;
    hasSecret: boolean;
  }>;
  remove: (hostId: string) => { ok: boolean };
  clear: () => void;
  hostIdFor: (userId: string) => string;
}

/**
 * `?e2e=1` 测试接缝（§10.5 / P2-3）。`add` 走**真的** `addHost`（含 G-ADD 探测），
 * 否则 e2e 测不到门禁本身。只能在页面 effect 里动态 import 后调用。
 */
export function installE2eHostsSeam(): void {
  if (typeof window === 'undefined') return;
  const target = window as Window & { __niniHosts?: HostsSeam };
  if (target.__niniHosts) return;
  const deps = browserHostsDeps();
  target.__niniHosts = {
    add: (configOrInput) =>
      addHost(
        'mode' in configOrInput
          ? { config: configOrInput as ConnectionConfig }
          : (configOrInput as AddHostInput),
        deps,
      ),
    list: () =>
      loadHosts(deps).entries.map((entry) => ({
        hostId: entry.hostId,
        userId: entry.userId,
        label: entry.label,
        target: targetKey(entry.config),
        persist: entry.persist,
        probe: entry.probe,
        hasSecret: secretOf(entry) !== null,
      })),
    remove: (hostId) => {
      const result = removeHost(hostId, deps);
      return { ok: result.ok };
    },
    clear: () => clearHosts(deps),
    hostIdFor,
  };
}

/** 凭据只以 `••••` + 尾 4 位出现（§8.4，对齐 Pairing::token_hint）。 */
export function secretHint(secret: string | undefined | null): string {
  if (!secret) return '';
  const tail = secret.slice(-4);
  return `••••${tail}`;
}
