/**
 * Settings is a **page**, not a modal (T658).
 *
 * 用户要求（2026-12-11）：两端统一「设置 = 整页」。顶栏的 ⚙ 因此改成一次真实
 * 的路由跳转（`/settings`）：深链直达、浏览器后退与「返回控制台」都由 router
 * 负责，没有遮罩、没有 `aria-modal`。
 *
 * T762（2026-12-13）— 用户拍板「Web 设置页对齐 App」（不是反过来）：
 *
 *   · **左栏整列已删除**。它上面只有 配对 / 语言 / 主题 三张卡；语言 / 主题只是
 *     跳到「外观」，控件本来就在 `appearance` 里，配对则按 App 的落点搬进
 *     `service`（App 的 `settings-pairing-row`）——删 rail 不丢任何入口；
 *   · **没有独立的 `danger` 分区**。危险 / 低频项按 App 的语义各自归段：
 *     清空界面缓存 / 重启服务入口 → `service`；永久保留 → `storage`；删除身份 →
 *     `identity`；清空主机清单（App **无此项**）→ `connectors`（紧挨它影响的
 *     主机列表）。安全性质不变：每条仍是**两步确认**（`DangerAction`），同一项
 *     只渲染**一个**控件；
 *   · 说明文案每块一行，长解释收进默认折叠的 `ⓘ`（`SettingsInfo.tsx`）。
 *
 * 分区清单与 `?tab=` 解析在 `lib/settingsSections.ts`（纯函数，node 测试直接编）；
 * 与 App 的 `TABS` 同序由 `scripts/settings-sections-parity.test.mjs` 守。
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';

import {
  DEFAULT_BASE_URL,
  DEFAULT_RELAY_URL,
  loadConnectionForm,
  normalizeRelayCode,
} from '../lib/connection';
import { t } from '../lib/i18n';
import { serviceErrorText } from '../lib/errorCopy';
import {
  CACHE_DEFAULT_MIB,
  CACHE_MIN_MIB,
  readCacheCap,
  type CacheFallback,
} from '../lib/cacheSetting';
import {
  RETENTION_DEFAULT_MONTHS,
  RETENTION_MIN_MONTHS,
  RETENTION_PERMANENT,
  readRetention,
  type RetentionFallback,
  type RetentionValue,
} from '../lib/retentionSetting';
import { clearSessionSnapshot } from '../lib/sessionSnapshot';
import {
  PAIRING_FAILURE_COPY,
  PAIRING_RETRY_DELAY_MS,
  canManagePairings,
  pairingFailureKind,
  pairingPollDelay,
  pairingRequestBody,
  parseRevokedCount,
  parseGeneratedCode,
  parseRoster,
  type GeneratedPairingCode,
  type PairingCodeRow,
  type PairingRoster,
  type PairingTtl,
} from '../lib/pairingAdmin';
import {
  DENIED_AUDIT_LIMIT,
  canManageGuestPolicy,
  parseDeniedAudit,
  parseGuestPolicy,
  parseHostOnlyApprovals,
  parseTimeoutSeconds,
  persistGuestPolicy,
  policyErrorText,
  submitHostOnlyDecision,
  withApprovalMode,
  withApprovalTimeout,
  withPolicyBit,
  type ApprovalMode,
  type DeniedAuditRow,
  type GuestPolicyState,
  type HostOnlyApproval,
  type PolicyState,
} from '../lib/guestPolicy';
import {
  isSuperAdminRole,
  sectionFrom,
  visibleSettingsSections,
  type SettingsSection,
} from '../lib/settingsSections';
import { hasSearchQuery, searchSettings, type SettingsSearchResult } from '../lib/settingsSearch';
import { useLang } from '../lib/useLang';
import { browserCaches, clearWebCaches, probeFavoritesServerOwned } from '../lib/webCache';
import { useStore } from '../store/useStore';
import { LangToggle } from './LangToggle';
import { GuestPolicyAdmin } from './GuestPolicyAdmin';
import { UsageStatsPanel } from './UsageStatsPanel';
import { PairingAdmin } from './PairingAdmin';
import { DangerAction, InfoHint } from './SettingsInfo';
import { ThemeToggle } from './ThemeToggle';

interface McpServer {
  name: string;
  state: string;
  error?: string | null;
  tool_count?: number;
  auto_approve?: boolean;
}

interface McpTool {
  name: string;
  description?: string;
}

interface ImportStatus {
  running?: boolean;
  last_run_at?: string | null;
  counts?: { sessions?: number; messages?: number };
  processed_sessions?: number;
  processed_messages?: number;
}

/** T841: a hung `/api/info` probe must not keep the clear click spinning forever. */
const FAVORITES_PROBE_TIMEOUT_MS = 3_000;

/** 本窗口清单的一行（渲染层形状；秘密永不进入这里，§8.4）。 */
interface HostRow {
  hostId: string;
  userId: string;
  label: string;
  target: string;
  persist: 'local' | 'session';
  searchRecent: boolean;
}

export function SettingsPage({ onOpenPairing }: { onOpenPairing?: () => void }) {
  useLang();
  const navigate = useNavigate();
  // `?tab=` is how the composer's `/theme` command lands on 外观 (and how a
  // deep link can name a section). It only sets the *initial* section; the
  // strip below owns the live one.
  const [params] = useSearchParams();
  const mode = useStore((state) => state.mode);
  const transport = useStore((state) => state.transport);
  const actorRole = useStore((state) => state.server?.actor_role);
  // T1301: host/admin see import + identity + the restart entry; a member (and
  // an old daemon without actor_role) does not — fail closed like pairing.
  const superAdmin = isSuperAdminRole(actorRole);
  const visibleSections = useMemo(() => visibleSettingsSections(actorRole), [actorRole]);
  const [requestedSection, setSection] = useState<SettingsSection>(() =>
    sectionFrom(params.get('tab')),
  );
  // The rendered section falls back to the first legal one when a deep link
  // (or a demotion) leaves us on a section this caller may not see.
  const section = visibleSections.some((item) => item.key === requestedSection)
    ? requestedSection
    : 'appearance';
  /* T780 — settings search: the index derives every title/hint from the i18n
     keys the page already renders (no second copy); Enter / a click switches
     to the result's section and highlights its row. */
  const [searchQuery, setSearchQuery] = useState('');
  const [pendingHit, setPendingHit] = useState<{ target: string } | null>(null);
  const searchResults = useMemo(
    () => searchSettings(searchQuery, { superAdmin }),
    [searchQuery, superAdmin],
  );
  const searching = hasSearchQuery(searchQuery);
  const jumpToHit = useCallback((hit: SettingsSearchResult) => {
    setSection(hit.section);
    setPendingHit({ target: hit.target });
  }, []);
  // The target may live in a section that was not mounted yet: wait until the
  // section switch renders it. Missing target (capability-gated block) falls
  // back to the section body so the user still lands in the right place.
  useEffect(() => {
    if (!pendingHit) return;
    const target =
      document.querySelector(pendingHit.target) ??
      document.querySelector(`[data-testid="settings-section-${section}"]`);
    if (!target) return;
    target.scrollIntoView?.({ block: 'center' });
    target.classList.add('is-search-hit');
    const timer = window.setTimeout(() => target.classList.remove('is-search-hit'), 2400);
    return () => {
      window.clearTimeout(timer);
      target.classList.remove('is-search-hit');
    };
  }, [pendingHit, section]);
  const [servers, setServers] = useState<McpServer[]>([]);
  const [configPath, setConfigPath] = useState('');
  const [configRaw, setConfigRaw] = useState('');
  const [warnings, setWarnings] = useState<string[]>([]);
  const [selected, setSelected] = useState<string | null>(null);
  const [tools, setTools] = useState<McpTool[]>([]);
  const [logs, setLogs] = useState<string[]>([]);
  const [status, setStatus] = useState<ImportStatus | null>(null);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<{ ok: boolean; text: string } | null>(null);
  const [identityFiles, setIdentityFiles] = useState<Record<string, string>>({});
  const [identityFile, setIdentityFile] = useState('SOUL.md');
  const [identityDraft, setIdentityDraft] = useState('');
  const [identityHome, setIdentityHome] = useState('');
  const [logName, setLogName] = useState<'service' | 'restart'>('service');
  const [localWorkspaces, setLocalWorkspaces] = useState<
    { name: string; url?: string | null; running?: boolean; active?: boolean }[]
  >([]);
  // T655 — local retention. `draft` is what the number input shows (it may be
  // invalid while typing); `value` is what is actually in force.
  const [retention, setRetentionState] = useState<{
    value: RetentionValue;
    draft: string;
    fallback: RetentionFallback;
  }>(() => {
    const { retention: value, fallback } = readRetention();
    return { value, draft: value === 'permanent' ? '' : String(value), fallback };
  });
  const [retentionError, setRetentionError] = useState<string | null>(null);
  const [retentionNotice, setRetentionNotice] = useState<string | null>(null);
  // T677 — local cache size cap (MiB). Same draft/in-force split as retention.
  const [cacheCap, setCacheCapState] = useState<{
    value: number;
    draft: string;
    fallback: CacheFallback;
  }>(() => {
    const { mib, fallback } = readCacheCap();
    return { value: mib, draft: String(mib), fallback };
  });
  const [cacheError, setCacheError] = useState<string | null>(null);
  const [cacheNotice, setCacheNotice] = useState<string | null>(null);
  const pollRef = useRef<number | null>(null);

  /* ---- T688 / R-2 远程主机（本窗口清单；注册表逻辑全在 lib/hosts.ts） ---- */
  const server = useStore((state) => state.server);

  /* ---- T800 配对管理（别人连我；contract §49） ---- */
  /**
   * §49.5 gate: the daemon bit answered **and** this caller is host/admin.
   * Everything else — old daemon, member — renders nothing at all. Read from
   * `/api/info` (`server`), so a demotion takes effect on the next bootstrap;
   * a 403 on the next call is still handled by `pairingText` below.
   */
  const pairingVisible = canManagePairings(server?.capabilities, server?.actor_role);
  const [pairingRoster, setPairingRoster] = useState<PairingRoster | null>(null);
  const [pairingLoading, setPairingLoading] = useState(false);
  const [pairingBusy, setPairingBusy] = useState(false);
  const [pairingError, setPairingError] = useState<string | null>(null);
  /** T910 — bounded retry counter while the relay reports `connected: false`. */
  const [pairingPollRetries, setPairingPollRetries] = useState(0);
  // Plaintext lives in this state only until you leave 服务; it is never
  // written to storage, the store, or a log (§49.1).
  const [pairingGenerated, setPairingGenerated] = useState<GeneratedPairingCode | null>(null);

  /* ---- T805 访客权限（contract §43）：策略 / host-only 待批 / 被拦记录 ---- */
  const guestPolicyVisible = canManageGuestPolicy(server?.capabilities, server?.actor_role);
  const [guestSaved, setGuestSaved] = useState<GuestPolicyState | null>(null);
  const [guestDraft, setGuestDraft] = useState<GuestPolicyState | null>(null);
  const [guestLoading, setGuestLoading] = useState(false);
  const [guestBusy, setGuestBusy] = useState(false);
  const [guestError, setGuestError] = useState<string | null>(null);
  const [guestNotice, setGuestNotice] = useState<string | null>(null);
  const [guestTimeoutText, setGuestTimeoutText] = useState('');
  const [guestApprovals, setGuestApprovals] = useState<HostOnlyApproval[]>([]);
  const [guestApprovalsError, setGuestApprovalsError] = useState<string | null>(null);
  const [guestDenied, setGuestDenied] = useState<DeniedAuditRow[]>([]);
  const [guestDeniedError, setGuestDeniedError] = useState<string | null>(null);
  const [guestNow, setGuestNow] = useState(() => Date.now());
  const guestTimeoutInvalid =
    Boolean(guestDraft?.approval) && parseTimeoutSeconds(guestTimeoutText) === null;
  const [hostRows, setHostRows] = useState<HostRow[] | null>(null);
  const [hostNotice, setHostNotice] = useState<{ ok: boolean; text: string } | null>(null);
  const [hostBusy, setHostBusy] = useState(false);
  const [hostMode, setHostMode] = useState<'direct' | 'relay'>('direct');
  const [hostBaseUrl, setHostBaseUrl] = useState(DEFAULT_BASE_URL);
  const [hostToken, setHostToken] = useState('');
  const [hostRelayUrl, setHostRelayUrl] = useState(DEFAULT_RELAY_URL);
  const [hostCode, setHostCode] = useState('');
  const [hostLabel, setHostLabel] = useState('');
  const [hostPersistSession, setHostPersistSession] = useState(false);
  const [hostPending, setHostPending] = useState<string | null>(null);
  const [currentHostId, setCurrentHostId] = useState<string | null>(null);

  // `?mock=1` is how the console boots without a daemon; the way back must
  // carry it or the guarded shell falls back to /connect.
  const homePath = mode === 'mock' ? '/?mock=1' : '/';
  // 洞察页（重启服务的确认卡在那里）同样要带上 mock 参数。
  const insightsPath = mode === 'mock' ? '/insights?mock=1' : '/insights';

  /**
   * T830 — 「清空界面缓存」. `lib/webCache.ts` owns the list of things this is
   * allowed to remove (list snapshots, float-window geometry, and the favourites
   * offline copy **only when the daemon owns the list**); the same module owns
   * the reasons everything else — transcripts, preferences, hosts, game saves —
   * is left alone.
   *
   * The in-process snapshot tier is dropped in the same click: the storage
   * sweep can enumerate `sessionStorage`, the module's `Map` cannot.
   */
  const clearWebCache = useCallback(async () => {
    // T841 — re-probe the capability at click time: the cached marker can be
    // stale during a daemon downgrade, and clearing a local favourites list
    // would delete the user's data. Fail-closed: no answer ⇒ keep favourites.
    const wire = transport?.transport;
    const favoritesServerOwned = wire
      ? await probeFavoritesServerOwned(() =>
          wire.request<unknown>('GET', '/api/info', undefined, {
            cache: false,
            signal: AbortSignal.timeout(FAVORITES_PROBE_TIMEOUT_MS),
          }),
        )
      : false;
    const { session, local } = browserCaches();
    const result = clearWebCaches({
      session,
      local,
      favoritesServerOwned,
      forgetSnapshot: () => clearSessionSnapshot(),
    });
    setNotice({ ok: true, text: t('settings.danger.cacheDone', { count: result.cleared }) });
  }, [transport]);

  const request = useCallback(
    async (method: string, path: string, body?: unknown): Promise<unknown> => {
      if (!transport) throw new Error(t('connectors.notConnected'));
      return transport.transport.request<unknown>(method, path, body);
    },
    [transport],
  );

  /* ---------------------------- T800 配对管理（§49） ---------------------------- */

  const pairingText = useCallback((error: unknown): string => {
    return t(PAIRING_FAILURE_COPY[pairingFailureKind(error)]);
  }, []);

  const loadPairings = useCallback(async () => {
    setPairingLoading(true);
    try {
      // §49.2: `enabled=false` / `connected=false` are **200**, not errors —
      // parse and render the state instead of treating it as "no pairings".
      setPairingRoster(parseRoster(await request('GET', '/api/relay/pairings')));
      setPairingError(null);
    } catch (error) {
      setPairingError(pairingText(error));
    } finally {
      setPairingLoading(false);
    }
  }, [request, pairingText]);

  // Only load while the block is actually reachable: no capability ⇒ no call.
  useEffect(() => {
    if (section !== 'service' || !pairingVisible) return;
    void loadPairings();
  }, [section, pairingVisible, loadPairings]);

  // T910 — relay disconnected ⇒ at most 3 re-reads (5 s apart), then stop.
  // The manual Refresh button remains the only way beyond that.
  useEffect(() => {
    if (section !== 'service' || !pairingVisible) return;
    const delay = pairingPollDelay(pairingRoster, pairingPollRetries);
    if (delay === null) return;
    const timer = window.setTimeout(() => {
      setPairingPollRetries((current) => current + 1);
      void loadPairings();
    }, PAIRING_RETRY_DELAY_MS);
    return () => window.clearTimeout(timer);
  }, [section, pairingVisible, pairingRoster, pairingPollRetries, loadPairings]);

  const mintPairing = useCallback(
    async (ttl: PairingTtl, singleUse: boolean) => {
      setPairingBusy(true);
      try {
        // §49.1: this response is the **only** place the plaintext exists. The
        // parse whitelists `code` + `expires_at`, so the digest the peer also
        // sends (`id`) never reaches state.
        // T1331: only the real local host (actor_role === 'host') mints a
        // host-level code so the paired device gets projects.list/select; a
        // host-level guest answers actor_role 'admin' and the daemon refuses
        // host:true with 403 guest_forbidden (T1303).
        const body = pairingRequestBody(ttl, singleUse, actorRole === 'host');
        const raw = await request('POST', '/api/relay/pair', body);
        const code = parseGeneratedCode(raw);
        if (!code) throw new Error(t('settings.pairing.failed'));
        setPairingGenerated(code);
        setPairingError(null);
        setNotice({ ok: true, text: t('settings.pairing.generatedNotice') });
        await loadPairings();
      } catch (error) {
        setPairingError(pairingText(error));
      } finally {
        setPairingBusy(false);
      }
    },
    [request, loadPairings, pairingText, actorRole],
  );

  const revokePairing = useCallback(
    async (row: PairingCodeRow) => {
      setPairingBusy(true);
      try {
        // §49.2 / T866: the path carries the stable uuid — never a digest.
        await request('DELETE', `/api/relay/pairings/${row.pairingId}`);
        await loadPairings();
        setNotice({ ok: true, text: t('settings.pairing.revokedNotice') });
      } catch (error) {
        setPairingError(pairingText(error));
      } finally {
        setPairingBusy(false);
      }
    },
    [request, loadPairings, pairingText],
  );

  const renamePairing = useCallback(
    async (row: PairingCodeRow, label: string) => {
      setPairingBusy(true);
      try {
        // T1015 — PATCH is addressed by the row's stable uuid, never a digest.
        await request('PATCH', `/api/relay/pairings/${row.pairingId}`, { label });
        await loadPairings();
        setNotice({ ok: true, text: t('settings.pairing.renamed') });
      } catch (error) {
        setPairingError(pairingText(error));
      } finally {
        setPairingBusy(false);
      }
    },
    [request, loadPairings, pairingText],
  );

  const revokeAllPairings = useCallback(async () => {
    setPairingBusy(true);
    try {
      // T1015 — batch revoke keeps T875: open channels stay; reconnect must pair.
      const raw = await request('POST', '/api/relay/pairings/revoke-all');
      await loadPairings();
      setNotice({
        ok: true,
        text: t('settings.pairing.revokeAllDone', { n: parseRevokedCount(raw) }),
      });
    } catch (error) {
      setPairingError(pairingText(error));
    } finally {
      setPairingBusy(false);
    }
  }, [request, loadPairings, pairingText]);

  const rotatePairingKey = useCallback(async () => {
    setPairingBusy(true);
    try {
      // §19 / §49.3 layer 3: the only action that actually drops every device.
      await request('POST', '/api/relay/rotate-key');
      await loadPairings();
      setNotice({ ok: true, text: t('settings.pairing.rotatedNotice') });
    } catch (error) {
      setPairingError(pairingText(error));
    } finally {
      setPairingBusy(false);
    }
  }, [request, loadPairings, pairingText]);

  /* ---------------------------- T805 访客权限（§43） ---------------------------- */

  const applyGuestPolicy = useCallback((state: GuestPolicyState) => {
    setGuestSaved(state);
    setGuestDraft(state);
    setGuestTimeoutText(state.approval ? String(state.approval.timeout_s) : '');
  }, []);

  const loadGuestPolicy = useCallback(async () => {
    setGuestLoading(true);
    try {
      const parsed = parseGuestPolicy(await request('GET', '/api/policy/guest'));
      if (!parsed) throw new Error(t('settings.guestPolicy.loadFailed'));
      applyGuestPolicy(parsed);
      setGuestError(null);
    } catch (error) {
      setGuestError(policyErrorText(error));
    } finally {
      setGuestLoading(false);
    }
  }, [request, applyGuestPolicy]);

  const loadGuestApprovals = useCallback(async () => {
    try {
      setGuestApprovals(parseHostOnlyApprovals(await request('GET', '/api/permissions')));
      setGuestApprovalsError(null);
    } catch (error) {
      setGuestApprovalsError(
        t('settings.guestPolicy.pending.loadFailed', { message: policyErrorText(error) }),
      );
    }
  }, [request]);

  const loadGuestDenied = useCallback(async () => {
    try {
      const raw = await request('GET', `/api/policy/guest/denied?limit=${DENIED_AUDIT_LIMIT}`);
      setGuestDenied(parseDeniedAudit(raw, DENIED_AUDIT_LIMIT));
      setGuestDeniedError(null);
    } catch (error) {
      setGuestDeniedError(policyErrorText(error));
    }
  }, [request]);

  useEffect(() => {
    if (section !== 'service' || !guestPolicyVisible) return;
    void loadGuestPolicy();
    void loadGuestApprovals();
    void loadGuestDenied();
  }, [section, guestPolicyVisible, loadGuestPolicy, loadGuestApprovals, loadGuestDenied]);

  // 待批准队列与倒计时：本地每秒刷新 now，服务器每 2 秒补一次队列与审计。
  // 超时的行在 `splitApprovalQueue` 里立刻离开 pending（不依赖下一次 poll）。
  useEffect(() => {
    if (section !== 'service' || !guestPolicyVisible) return;
    const tick = window.setInterval(() => setGuestNow(Date.now()), 1000);
    const poll = window.setInterval(() => {
      void loadGuestApprovals();
      void loadGuestDenied();
    }, 2000);
    return () => {
      window.clearInterval(tick);
      window.clearInterval(poll);
    };
  }, [section, guestPolicyVisible, loadGuestApprovals, loadGuestDenied]);

  const changeGuestBit = useCallback((capability: string, value: PolicyState) => {
    setGuestNotice(null);
    setGuestDraft((current) => (current ? withPolicyBit(current, capability, value) : current));
  }, []);

  const changeGuestApprovalMode = useCallback((mode: ApprovalMode) => {
    setGuestNotice(null);
    setGuestDraft((current) => (current ? withApprovalMode(current, mode) : current));
  }, []);

  const changeGuestTimeoutText = useCallback((text: string) => {
    setGuestNotice(null);
    setGuestTimeoutText(text);
    const seconds = parseTimeoutSeconds(text);
    if (seconds !== null) {
      setGuestDraft((current) => (current ? withApprovalTimeout(current, seconds) : current));
    }
  }, []);

  const discardGuestPolicy = useCallback(() => {
    setGuestNotice(null);
    setGuestError(null);
    if (guestSaved) applyGuestPolicy(guestSaved);
  }, [guestSaved, applyGuestPolicy]);

  const saveGuestPolicy = useCallback(async () => {
    if (!guestSaved || !guestDraft) return;
    if (guestDraft.approval && parseTimeoutSeconds(guestTimeoutText) === null) return;
    setGuestBusy(true);
    setGuestNotice(null);
    setGuestError(null);
    // Optimistic: apply the draft now; on failure both saved + draft roll back.
    const result = await persistGuestPolicy(guestSaved, guestDraft, {
      put: (body) => request('PUT', '/api/policy/guest', body),
      apply: (state) => applyGuestPolicy(state),
    });
    setGuestBusy(false);
    if (result.ok) {
      setGuestNotice(t('settings.guestPolicy.saved'));
      void loadGuestDenied();
    } else {
      setGuestError(policyErrorText(result.error));
      void loadGuestDenied();
    }
  }, [guestSaved, guestDraft, guestTimeoutText, request, applyGuestPolicy, loadGuestDenied]);

  const decideGuestApproval = useCallback(
    async (id: string, decision: 'allow' | 'deny') => {
      setGuestApprovalsError(null);
      // The card disappears optimistically; a failed POST puts it back.
      const result = await submitHostOnlyDecision(guestApprovals, id, decision, {
        post: (requestId, body) =>
          request('POST', `/api/permissions/${encodeURIComponent(requestId)}`, body),
        apply: (items) => setGuestApprovals(items),
      });
      if (!result.ok) {
        setGuestApprovalsError(
          t('settings.guestPolicy.pending.decisionFailed', {
            message: policyErrorText(result.error),
          }),
        );
        return;
      }
      void loadGuestApprovals();
      void loadGuestDenied();
    },
    [guestApprovals, request, loadGuestApprovals, loadGuestDenied],
  );

  const loadServers = useCallback(async () => {
    const raw = (await request('GET', '/api/mcp/servers')) as { items?: McpServer[] };
    setServers(raw.items ?? []);
  }, [request]);

  const loadConfig = useCallback(async () => {
    const raw = (await request('GET', '/api/mcp/config')) as {
      path?: string;
      raw?: string;
      warnings?: string[];
    };
    setConfigPath(raw.path ?? '');
    setConfigRaw(raw.raw ?? '');
    setWarnings(raw.warnings ?? []);
  }, [request]);

  const loadIdentity = useCallback(async () => {
    const raw = (await request('GET', '/api/identity')) as {
      files?: Record<string, string>;
      home?: string;
    };
    const files = raw.files ?? {};
    setIdentityFiles(files);
    setIdentityHome(raw.home ?? '');
    setIdentityDraft(files[identityFile] ?? '');
  }, [request, identityFile]);

  const loadLogs = useCallback(
    async (name: 'service' | 'restart') => {
      const raw = (await request('GET', `/api/logs?name=${name}&tail=200`)) as {
        lines?: string[];
      };
      setLogName(name);
      setLogs(raw.lines ?? []);
    },
    [request],
  );

  const loadWorkspaces = useCallback(async () => {
    const raw = (await request('GET', '/api/local-workspaces')) as {
      items?: { name: string; url?: string | null; running?: boolean; active?: boolean }[];
    };
    setLocalWorkspaces(raw.items ?? []);
  }, [request]);

  const loadStatus = useCallback(async () => {
    const raw = (await request('GET', '/api/import/opencode/status')) as ImportStatus;
    setStatus(raw);
    return raw;
  }, [request]);

  useEffect(() => {
    void loadServers().catch(() => undefined);
    void loadConfig().catch(() => undefined);
    void loadLogs('service').catch(() => undefined);
    void loadWorkspaces().catch(() => undefined);
    // A member's settings page must not fire requests it is refused (T1301).
    if (superAdmin) {
      void loadStatus().catch(() => undefined);
      void loadIdentity().catch(() => undefined);
    }
  }, [loadServers, loadConfig, loadStatus, loadIdentity, loadLogs, loadWorkspaces, superAdmin]);

  useEffect(
    () => () => {
      if (pollRef.current !== null) window.clearInterval(pollRef.current);
    },
    [],
  );

  const run = useCallback(async (task: () => Promise<void>) => {
    setBusy(true);
    setNotice(null);
    try {
      await task();
    } catch (error) {
      setNotice({
        ok: false,
        text: serviceErrorText(error) ?? (error instanceof Error ? error.message : String(error)),
      });
    } finally {
      setBusy(false);
    }
  }, []);

  // T655 — commit a retention value. Validation (`>= 3`, or `permanent`) and
  // persistence live in the store action; a reject writes nothing and is shown
  // here with the floor named. A successful change runs one purge with the new
  // value, so it applies to the already-open database (no page reload).
  const applyRetention = useCallback(async (next: string | number) => {
    const result = await useStore.getState().setLocalRetention(next);
    if (!result.ok) {
      setRetentionError(t('settings.localRetention.belowMin', { min: result.minimum }));
      setRetentionNotice(null);
      return;
    }
    setRetentionError(null);
    setRetentionNotice(t('settings.localRetention.saved'));
    setRetentionState((current) => ({
      value: result.retention,
      // Keep the last month count while `permanent` is on, so turning it off
      // restores the user's number instead of an arbitrary default.
      draft: result.retention === 'permanent' ? current.draft : String(result.retention),
      fallback: null,
    }));
  }, []);

  // T677 — commit a cache size cap. Validation (`>= 256 MiB`, no upper bound)
  // and persistence live in the store action; a reject writes nothing and is
  // shown here with the floor named. A successful change runs one purge with
  // the new cap, so it applies to the already-open database (no page reload).
  const applyCacheCap = useCallback(async (next: string | number) => {
    const result = await useStore.getState().setLocalCacheCap(next);
    if (!result.ok) {
      setCacheError(t('settings.localCache.belowMin', { min: result.minimum }));
      setCacheNotice(null);
      return;
    }
    setCacheError(null);
    setCacheNotice(t('settings.localCache.saved'));
    setCacheCapState({ value: result.mib, draft: String(result.mib), fallback: null });
  }, []);

  const serverAction = (name: string, action: 'start' | 'stop' | 'restart') =>
    run(async () => {
      await request('POST', `/api/mcp/servers/${encodeURIComponent(name)}/${action}`);
      await loadServers();
    });

  const selectServer = (name: string) =>
    run(async () => {
      setSelected(name);
      const [toolRaw, logRaw] = await Promise.all([
        request('GET', `/api/mcp/servers/${encodeURIComponent(name)}/tools`),
        request('GET', `/api/mcp/servers/${encodeURIComponent(name)}/logs?limit=80`),
      ]);
      setTools(((toolRaw as { items?: McpTool[] }).items ?? []).filter(Boolean));
      setLogs((logRaw as { lines?: string[] }).lines ?? []);
    });

  const saveConfig = () =>
    run(async () => {
      await request('PUT', '/api/mcp/config', { raw: configRaw });
      await loadConfig();
      await request('POST', '/api/mcp/reload');
      await loadServers();
      setNotice({ ok: true, text: t('connectors.mcp.saved') });
    });

  const startImport = () =>
    run(async () => {
      if (pollRef.current !== null) window.clearInterval(pollRef.current);
      pollRef.current = window.setInterval(() => {
        void loadStatus().catch(() => undefined);
      }, 1000);
      try {
        const raw = (await request('POST', '/api/import/opencode', {
          dry_run: false,
          include_config: true,
        })) as { sessions_imported?: number; messages_imported?: number };
        await loadStatus();
        setNotice({
          ok: true,
          text: t('connectors.import.done', {
            sessions: raw.sessions_imported ?? 0,
            messages: raw.messages_imported ?? 0,
          }),
        });
      } finally {
        if (pollRef.current !== null) window.clearInterval(pollRef.current);
        pollRef.current = null;
      }
    });

  const scanImport = () =>
    run(async () => {
      const raw = (await request('POST', '/api/import/opencode', {
        dry_run: true,
        include_config: false,
      })) as { sessions_scanned?: number; messages_scanned?: number };
      const sessions = raw.sessions_scanned ?? 0;
      const messages = raw.messages_scanned ?? 0;
      setNotice({
        ok: true,
        text: t('connectors.import.scanned', { sessions, messages }),
      });
    });

  /* ---------------------------- T688 / R-2 远程主机 ---------------------------- */

  // 清单读数与「当前连接」身份。`lib/hosts.ts` 一律**动态 import**（§6.1 M-3）。
  const refreshHosts = useCallback(async () => {
    const mod = await import('../lib/hosts');
    const loaded = mod.loadHosts(mod.browserHostsDeps());
    setHostRows(
      loaded.entries.map((entry) => ({
        hostId: entry.hostId,
        userId: entry.userId,
        label: entry.label,
        target: mod.targetKey(entry.config),
        persist: entry.persist,
        searchRecent: entry.probe?.searchRecent ?? false,
      })),
    );
    const userId = mod.userIdOf(server);
    setCurrentHostId(userId ? mod.hostIdFor(userId) : null);
    if (loaded.corrupt) {
      setHostNotice({ ok: false, text: t('hosts.corrupt') });
    } else if (loaded.droppedForMissingSecret > 0) {
      setHostNotice({
        ok: false,
        text: t('hosts.dropped.session', { count: loaded.droppedForMissingSecret }),
      });
    }
  }, [server]);

  useEffect(() => {
    let alive = true;
    void (async () => {
      const mod = await import('../lib/hosts');
      if (!alive) return;
      // `?e2e=1` 接缝：静态 dist 直接可用，`add` 走真的 addHost（含 G-ADD 探测）。
      if (new URLSearchParams(window.location.search).get('e2e') === '1') {
        mod.installE2eHostsSeam();
      }
      await refreshHosts();
    })();
    return () => {
      alive = false;
    };
  }, [refreshHosts]);

  const submitHost = useCallback(
    async (confirmTargetChange: boolean) => {
      setHostBusy(true);
      setHostNotice(null);
      setHostPending(null);
      try {
        const mod = await import('../lib/hosts');
        const config =
          hostMode === 'direct'
            ? { mode: 'direct' as const, baseUrl: hostBaseUrl.trim(), token: hostToken }
            : {
                mode: 'relay' as const,
                relayUrl: hostRelayUrl.trim(),
                code: normalizeRelayCode(hostCode),
              };
        const result = await mod.addHost({
          config,
          label: hostLabel,
          persist: hostPersistSession ? 'session' : 'local',
          confirmTargetChange,
        });
        if (result.ok) {
          setHostToken('');
          setHostCode('');
          setHostLabel('');
          await refreshHosts();
          setHostNotice({
            ok: true,
            text: t('settings.hosts.added', { label: result.entry.label }),
          });
          return;
        }
        if (result.code === 'target_changed') {
          // G-ADD #4b：不静默覆盖，先问「替换地址」还是「当作另一台」。
          setHostPending(result.message);
          return;
        }
        setHostNotice({ ok: false, text: result.message });
      } finally {
        setHostBusy(false);
      }
    },
    [
      hostMode,
      hostBaseUrl,
      hostToken,
      hostRelayUrl,
      hostCode,
      hostLabel,
      hostPersistSession,
      refreshHosts,
    ],
  );

  const removeHostRow = useCallback(
    async (hostId: string) => {
      const mod = await import('../lib/hosts');
      mod.removeHost(hostId);
      await refreshHosts();
      setHostNotice({ ok: true, text: t('settings.hosts.removed') });
    },
    [refreshHosts],
  );

  const clearHostRows = useCallback(async () => {
    const mod = await import('../lib/hosts');
    mod.clearHosts();
    await refreshHosts();
    setHostNotice({ ok: true, text: t('settings.hosts.cleared') });
  }, [refreshHosts]);

  // 当前连接以**只读行**出现（Q3：用户看得到「我连着哪台」，而注册表只有一个写入者）。
  const currentForm = loadConnectionForm();
  const currentTarget = currentForm
    ? currentForm.mode === 'direct'
      ? currentForm.baseUrl
      : currentForm.relayUrl
    : '';
  const showCurrentRow =
    currentHostId !== null && !(hostRows ?? []).some((row) => row.hostId === currentHostId);

  return (
    <div className="settings-page" data-testid="settings-page">
      <header className="settings-head">
        <div className="settings-head-copy">
          <h1 className="settings-title">{t('settings.title')}</h1>
          <p className="settings-subtitle">{t('settings.subtitle')}</p>
        </div>
        <div className="settings-head-actions">
          <button
            type="button"
            className="btn small ghost"
            data-testid="settings-back"
            onClick={() => navigate(homePath)}
          >
            ← {t('settings.back')}
          </button>
        </div>
      </header>

      <div className="settings-layout">
        <section className="settings-content" aria-label={t('settings.title')}>
          <div className="settings-search" role="search">
            <input
              className="settings-search-input"
              type="search"
              data-testid="settings-search"
              value={searchQuery}
              placeholder={t('settings.search.placeholder')}
              aria-label={t('settings.search.label')}
              autoComplete="off"
              spellCheck={false}
              onChange={(event) => {
                setSearchQuery(event.target.value);
                setPendingHit(null);
              }}
              onKeyDown={(event) => {
                if (event.key === 'Enter') {
                  event.preventDefault();
                  const first = searchResults[0];
                  if (first) jumpToHit(first);
                } else if (event.key === 'Escape') {
                  setSearchQuery('');
                  setPendingHit(null);
                }
              }}
            />
            {searching && searchResults.length > 0 && (
              <ul
                className="settings-search-results"
                data-testid="settings-search-results"
                role="listbox"
                aria-label={t('settings.search.label')}
              >
                {searchResults.map((hit) => (
                  <li key={hit.id}>
                    <button
                      type="button"
                      role="option"
                      aria-selected={false}
                      className="settings-search-hit-row"
                      data-testid={`settings-search-hit-${hit.id}`}
                      data-section={hit.section}
                      onClick={() => jumpToHit(hit)}
                    >
                      <span className="settings-search-hit-copy">
                        <span className="settings-search-hit-label">{hit.label}</span>
                        {hit.hint && (
                          <span className="settings-search-hit-hint muted small">{hit.hint}</span>
                        )}
                      </span>
                      <span className="settings-search-hit-section">{hit.sectionLabel}</span>
                    </button>
                  </li>
                ))}
              </ul>
            )}
            {searching && searchResults.length === 0 && (
              <p className="settings-search-empty" data-testid="settings-search-empty">
                {t('settings.search.empty')}
              </p>
            )}
          </div>
          <div className="settings-sections" role="tablist">
            {visibleSections.map((item) => {
              const active = item.key === section;
              return (
                <button
                  key={item.key}
                  type="button"
                  role="tab"
                  aria-selected={active}
                  className={active ? 'settings-section-tab is-current' : 'settings-section-tab'}
                  data-testid={`settings-tab-${item.key}`}
                  onClick={() => setSection(item.key)}
                >
                  {t(item.labelKey)}
                </button>
              );
            })}
          </div>

          {notice && (
            <p className={notice.ok ? 'connectors-notice is-ok' : 'connectors-notice is-error'}>
              {notice.text}
            </p>
          )}

          <div className="settings-body" data-testid={`settings-section-${section}`}>
            {section === 'appearance' && (
              <div className="connectors-body">
                {/* T822 ② — 外观只有 主题 / 语言。存储类不在这里。 */}
                <div className="settings-row" data-testid="settings-appearance-theme">
                  <div className="settings-row-text">
                    <span className="settings-row-label">{t('settings.appearance.theme')}</span>
                    <InfoHint
                      summary={t('settings.appearance.themeHint')}
                      detail={t('settings.appearance.themeDetail')}
                      moreLabel={t('settings.info.more')}
                      testId="appearance-theme"
                    />
                  </div>
                  <ThemeToggle />
                </div>
                <div className="settings-row" data-testid="settings-appearance-language">
                  <div className="settings-row-text">
                    <span className="settings-row-label">{t('settings.appearance.language')}</span>
                    <InfoHint
                      summary={t('settings.appearance.languageHint')}
                      detail={t('settings.appearance.languageDetail')}
                      moreLabel={t('settings.info.more')}
                      testId="appearance-language"
                    />
                  </div>
                  <LangToggle />
                </div>
              </div>
            )}

            {section === 'storage' && (
              <div className="connectors-body">
                {/* T655 / T677 — 本地保留期与本地容量。T762：永久保留的**开关**也在
                    这里（App 在存储段），仍是两步确认（DangerAction）。 */}
                <div className="settings-row" data-testid="settings-retention-row">
                  <div className="settings-row-text">
                    <span className="settings-row-label">{t('settings.localRetention.title')}</span>
                    <InfoHint
                      summary={t('settings.localRetention.summary')}
                      detail={t('settings.localRetention.hint')}
                      moreLabel={t('settings.info.more')}
                      testId="retention-info"
                    />
                    {retention.fallback === 'invalid' && (
                      <span className="settings-inline-note is-warn">
                        {t('settings.localRetention.invalidFallback', {
                          months:
                            typeof retention.value === 'number'
                              ? retention.value
                              : RETENTION_DEFAULT_MONTHS,
                        })}
                      </span>
                    )}
                    {retention.value === 'permanent' && (
                      <span className="settings-inline-note" data-testid="retention-permanent-on">
                        {t('settings.localRetention.permanentOn')}
                      </span>
                    )}
                    {retentionError && (
                      <span className="settings-inline-note is-error" data-testid="retention-error">
                        {retentionError}
                      </span>
                    )}
                    {!retentionError && retentionNotice && (
                      <span className="settings-inline-note" data-testid="retention-saved">
                        {retentionNotice}
                      </span>
                    )}
                  </div>
                  <div className="settings-retention">
                    <input
                      type="number"
                      className="settings-retention-input"
                      min={RETENTION_MIN_MONTHS}
                      step={1}
                      inputMode="numeric"
                      value={retention.draft}
                      disabled={retention.value === 'permanent'}
                      aria-label={t('settings.localRetention.title')}
                      data-testid="retention-months"
                      onChange={(event) => {
                        setRetentionError(null);
                        setRetentionNotice(null);
                        setRetentionState((current) => ({ ...current, draft: event.target.value }));
                      }}
                      onBlur={() => {
                        if (retention.draft.trim() !== '') void applyRetention(retention.draft);
                      }}
                      onKeyDown={(event) => {
                        if (event.key !== 'Enter') return;
                        event.preventDefault();
                        void applyRetention(retention.draft);
                      }}
                    />
                  </div>
                </div>
                {/* T762 — 永久保留（App 在存储段）：两步确认，按下 确认 才保存。 */}
                <DangerAction
                  testId="settings-retention-permanent"
                  label={t('settings.localRetention.permanent')}
                  hint={t('settings.danger.permanentHint')}
                  actionLabel={
                    retention.value === 'permanent'
                      ? t('settings.danger.permanentOff')
                      : t('settings.danger.permanentOn')
                  }
                  confirmLabel={t('settings.danger.confirm')}
                  cancelLabel={t('settings.danger.cancel')}
                  confirmQuestion={
                    retention.value === 'permanent'
                      ? t('settings.danger.permanentOff')
                      : t('settings.danger.permanentOn')
                  }
                  busy={busy}
                  onConfirm={() => {
                    void applyRetention(
                      retention.value === 'permanent'
                        ? retention.draft.trim() || RETENTION_DEFAULT_MONTHS
                        : RETENTION_PERMANENT,
                    );
                  }}
                />
                <div className="settings-row" data-testid="settings-cache-cap">
                  <div className="settings-row-text">
                    <span className="settings-row-label">{t('settings.localCache.title')}</span>
                    <InfoHint
                      summary={t('settings.localCache.summary')}
                      detail={t('settings.localCache.hint')}
                      moreLabel={t('settings.info.more')}
                      testId="cache-info"
                    />
                    {cacheCap.fallback === 'invalid' && (
                      <span className="settings-inline-note is-warn">
                        {t('settings.localCache.invalidFallback', { mib: cacheCap.value })}
                      </span>
                    )}
                    {cacheError && (
                      <span className="settings-inline-note is-error" data-testid="cache-cap-error">
                        {cacheError}
                      </span>
                    )}
                    {!cacheError && cacheNotice && (
                      <span className="settings-inline-note" data-testid="cache-cap-saved">
                        {cacheNotice}
                      </span>
                    )}
                  </div>
                  <div className="settings-cache-cap">
                    <input
                      type="number"
                      className="settings-retention-input"
                      min={CACHE_MIN_MIB}
                      step={1}
                      inputMode="numeric"
                      value={cacheCap.draft}
                      aria-label={t('settings.localCache.title')}
                      data-testid="settings-cache-cap-input"
                      onChange={(event) => {
                        setCacheError(null);
                        setCacheNotice(null);
                        setCacheCapState((current) => ({ ...current, draft: event.target.value }));
                      }}
                      onBlur={() => {
                        if (cacheCap.draft.trim() !== '') void applyCacheCap(cacheCap.draft);
                      }}
                      onKeyDown={(event) => {
                        if (event.key !== 'Enter') return;
                        event.preventDefault();
                        void applyCacheCap(cacheCap.draft);
                      }}
                    />
                    <span className="settings-cache-unit">{t('settings.localCache.unit')}</span>
                    <button
                      type="button"
                      className="btn small primary"
                      data-testid="settings-cache-cap-save"
                      onClick={() => void applyCacheCap(cacheCap.draft)}
                    >
                      {t('settings.localCache.save')}
                    </button>
                    <button
                      type="button"
                      className="btn small ghost"
                      data-testid="settings-cache-cap-default"
                      onClick={() => void applyCacheCap(CACHE_DEFAULT_MIB)}
                    >
                      {t('settings.localCache.restoreDefault')}
                    </button>
                  </div>
                </div>
              </div>
            )}

            {section === 'connectors' && (
              <div className="connectors-body">
                <div className="connectors-list" data-testid="settings-mcp">
                  <div className="connectors-list-head">
                    <span>{t('connectors.mcp.servers')}</span>
                    <button
                      type="button"
                      className="btn small ghost"
                      onClick={() => void run(loadServers)}
                      disabled={busy}
                    >
                      {t('connectors.refresh')}
                    </button>
                  </div>
                  {servers.length === 0 && (
                    <p className="muted small">{t('connectors.mcp.empty')}</p>
                  )}
                  {servers.map((server) => (
                    <div
                      key={server.name}
                      className={
                        selected === server.name ? 'connectors-row is-current' : 'connectors-row'
                      }
                      data-testid={`mcp-server-${server.name}`}
                    >
                      <button
                        type="button"
                        className="connectors-row-main"
                        onClick={() => void selectServer(server.name)}
                      >
                        <span className="connectors-row-name">{server.name}</span>
                        <span className="connectors-row-meta">
                          {server.state}
                          {server.tool_count
                            ? ` · ${server.tool_count} ${t('connectors.mcp.toolsUnit')}`
                            : ''}
                        </span>
                        {server.error && (
                          <span className="connectors-row-error">{server.error}</span>
                        )}
                      </button>
                      <span className="connectors-row-actions">
                        <button
                          type="button"
                          className="btn small ghost"
                          disabled={busy}
                          onClick={() => void serverAction(server.name, 'start')}
                        >
                          {t('connectors.mcp.start')}
                        </button>
                        <button
                          type="button"
                          className="btn small ghost"
                          disabled={busy}
                          onClick={() => void serverAction(server.name, 'stop')}
                        >
                          {t('connectors.mcp.stop')}
                        </button>
                        <button
                          type="button"
                          className="btn small ghost"
                          disabled={busy}
                          onClick={() => void serverAction(server.name, 'restart')}
                        >
                          {t('connectors.mcp.restart')}
                        </button>
                      </span>
                    </div>
                  ))}
                </div>

                {selected && (
                  <div className="connectors-detail">
                    <h3>{t('connectors.mcp.tools')}</h3>
                    {tools.length === 0 ? (
                      <p className="muted small">{t('connectors.mcp.noTools')}</p>
                    ) : (
                      <ul className="connectors-tools">
                        {tools.map((tool) => (
                          <li key={tool.name}>
                            <code>{tool.name}</code>
                            {tool.description ? ` — ${tool.description}` : ''}
                          </li>
                        ))}
                      </ul>
                    )}
                    <h3>{t('connectors.mcp.logs')}</h3>
                    <pre className="connectors-logs">
                      {logs.join('\n') || t('connectors.mcp.noLogs')}
                    </pre>
                  </div>
                )}

                <div className="connectors-config">
                  <h3>
                    {t('connectors.mcp.config')} <code>{configPath}</code>
                  </h3>
                  {warnings.length > 0 && <p className="connectors-warn">{warnings.join(' · ')}</p>}
                  <textarea
                    className="connectors-config-raw"
                    value={configRaw}
                    spellCheck={false}
                    onChange={(event) => setConfigRaw(event.target.value)}
                    placeholder={'{\n  "mcpServers": {}\n}'}
                    data-testid="mcp-config-raw"
                  />
                  <div className="modal-actions">
                    <button
                      type="button"
                      className="btn small primary"
                      disabled={busy}
                      onClick={() => void saveConfig()}
                    >
                      {t('action.save')}
                    </button>
                  </div>
                </div>

                {/* T688 / R-2 — 远程主机清单（本窗口；ADR §10.5 的接缝之外唯一入口）。
                    文案纪律（§8.5）：删除 = 「从本机清单移除」，绝不暗示远端凭据失效。 */}
                <div className="connectors-list" data-testid="settings-hosts">
                  <div className="connectors-list-head">
                    <span>{t('settings.hosts.title')}</span>
                    <button
                      type="button"
                      className="btn small ghost"
                      data-testid="hosts-refresh"
                      disabled={hostBusy}
                      onClick={() => void refreshHosts()}
                    >
                      {t('connectors.refresh')}
                    </button>
                  </div>
                  <p className="muted small">{t('settings.hosts.hint')}</p>

                  {hostNotice && (
                    <p
                      className={
                        hostNotice.ok ? 'connectors-notice is-ok' : 'connectors-notice is-error'
                      }
                      data-testid="hosts-notice"
                    >
                      {hostNotice.text}
                    </p>
                  )}

                  <div data-testid="settings-hosts-list">
                    {showCurrentRow && (
                      <div
                        className="connectors-row is-current"
                        data-testid="hosts-current-row"
                        data-host={currentHostId ?? ''}
                      >
                        <span className="connectors-row-main">
                          <span className="connectors-row-name">
                            {server?.name || t('settings.hosts.current')}
                          </span>
                          <span className="connectors-row-meta">
                            {currentTarget || currentHostId} · {t('settings.hosts.current')}
                          </span>
                        </span>
                      </div>
                    )}
                    {(hostRows ?? []).map((row) => (
                      <div
                        key={row.hostId}
                        className="connectors-row"
                        data-testid="host-row"
                        data-host={row.hostId}
                        data-persist={row.persist}
                      >
                        <span className="connectors-row-main">
                          <span className="connectors-row-name">{row.label}</span>
                          <span className="connectors-row-meta">
                            {row.target} · {row.hostId}
                          </span>
                          <span className="connectors-row-meta">
                            {row.searchRecent
                              ? t('settings.hosts.searchable')
                              : t('settings.hosts.notSearchable')}
                            {' · '}
                            {row.persist === 'session'
                              ? t('settings.hosts.persistSession')
                              : 'local'}
                          </span>
                        </span>
                        <span className="connectors-row-actions">
                          <button
                            type="button"
                            className="btn small ghost"
                            data-testid="hosts-remove"
                            data-host={row.hostId}
                            disabled={hostBusy}
                            onClick={() => void removeHostRow(row.hostId)}
                          >
                            {t('settings.hosts.remove')}
                          </button>
                        </span>
                      </div>
                    ))}
                    {hostRows !== null && hostRows.length === 0 && (
                      <p className="muted small" data-testid="hosts-empty">
                        {t('settings.hosts.empty')}
                      </p>
                    )}
                  </div>

                  <p className="muted small">{t('settings.hosts.removeHint')}</p>
                  {/* T762 — App 没有「清空主机清单」，所以它留在连接器段（紧挨它
                      影响的主机列表），仍是两步确认。 */}
                  <DangerAction
                    testId="settings-hosts-clear"
                    label={t('settings.danger.hosts')}
                    hint={t('settings.danger.hostsHint')}
                    actionLabel={t('settings.danger.hosts')}
                    confirmLabel={t('settings.danger.confirm')}
                    cancelLabel={t('settings.danger.cancel')}
                    confirmQuestion={t('settings.danger.hostsConfirm')}
                    busy={hostBusy}
                    onConfirm={() => {
                      void clearHostRows();
                    }}
                  />
                  <p className="muted small">{t('settings.hosts.clearHint')}</p>

                  <div className="connectors-config" data-testid="settings-hosts-add">
                    <h3>{t('settings.hosts.addTitle')}</h3>
                    <div className="connectors-tabs">
                      <button
                        type="button"
                        data-testid="hosts-mode-direct"
                        className={hostMode === 'direct' ? 'is-current' : ''}
                        onClick={() => setHostMode('direct')}
                      >
                        {t('settings.hosts.addDirect')}
                      </button>
                      <button
                        type="button"
                        data-testid="hosts-mode-relay"
                        className={hostMode === 'relay' ? 'is-current' : ''}
                        onClick={() => setHostMode('relay')}
                      >
                        {t('settings.hosts.addRelay')}
                      </button>
                    </div>

                    {hostMode === 'direct' ? (
                      <>
                        <label className="field">
                          <span>{t('settings.hosts.baseUrl')}</span>
                          <input
                            data-testid="hosts-base-url"
                            value={hostBaseUrl}
                            onChange={(event) => setHostBaseUrl(event.target.value)}
                            spellCheck={false}
                            autoComplete="off"
                          />
                        </label>
                        <label className="field">
                          <span>{t('settings.hosts.token')}</span>
                          <input
                            data-testid="hosts-token"
                            type="password"
                            value={hostToken}
                            onChange={(event) => setHostToken(event.target.value)}
                            spellCheck={false}
                            autoComplete="off"
                          />
                        </label>
                      </>
                    ) : (
                      <>
                        <label className="field">
                          <span>{t('settings.hosts.relayUrl')}</span>
                          <input
                            data-testid="hosts-relay-url"
                            value={hostRelayUrl}
                            onChange={(event) => setHostRelayUrl(event.target.value)}
                            spellCheck={false}
                            autoComplete="off"
                          />
                        </label>
                        <label className="field">
                          <span>{t('settings.hosts.code')}</span>
                          <input
                            data-testid="hosts-code"
                            value={hostCode}
                            onChange={(event) => setHostCode(event.target.value)}
                            spellCheck={false}
                            autoComplete="off"
                          />
                        </label>
                      </>
                    )}

                    <label className="field">
                      <span>{t('settings.hosts.label')}</span>
                      <input
                        data-testid="hosts-label"
                        value={hostLabel}
                        onChange={(event) => setHostLabel(event.target.value)}
                        spellCheck={false}
                        autoComplete="off"
                      />
                    </label>

                    <label className="settings-row-text">
                      <input
                        type="checkbox"
                        data-testid="hosts-persist-session"
                        checked={hostPersistSession}
                        onChange={(event) => setHostPersistSession(event.target.checked)}
                      />
                      <span className="muted small">{t('settings.hosts.persistSession')}</span>
                    </label>

                    <div className="modal-actions">
                      <button
                        type="button"
                        className="btn small primary"
                        data-testid="hosts-add-submit"
                        disabled={hostBusy}
                        onClick={() => void submitHost(false)}
                      >
                        {hostBusy ? t('settings.hosts.adding') : t('settings.hosts.add')}
                      </button>
                    </div>

                    {hostPending && (
                      <div data-testid="hosts-pending">
                        <p className="connectors-warn">{hostPending}</p>
                        <div className="modal-actions">
                          <button
                            type="button"
                            className="btn small primary"
                            data-testid="hosts-confirm"
                            disabled={hostBusy}
                            onClick={() => void submitHost(true)}
                          >
                            {t('settings.hosts.confirmReplace')}
                          </button>
                          <button
                            type="button"
                            className="btn small ghost"
                            data-testid="hosts-keep"
                            disabled={hostBusy}
                            onClick={() => setHostPending(null)}
                          >
                            {t('settings.hosts.keepOther')}
                          </button>
                        </div>
                      </div>
                    )}
                  </div>
                </div>
              </div>
            )}

            {section === 'import' && (
              <div className="connectors-body" data-testid="settings-import">
                <p className="muted small">{t('connectors.import.body')}</p>
                <div className="modal-actions">
                  <button
                    type="button"
                    className="btn small ghost"
                    disabled={busy}
                    onClick={() => void scanImport()}
                  >
                    {t('connectors.import.scan')}
                  </button>
                  <button
                    type="button"
                    className="btn small primary"
                    disabled={busy}
                    onClick={() => void startImport()}
                  >
                    {t('connectors.import.run')}
                  </button>
                </div>
                <dl className="connectors-status">
                  <dt>{t('connectors.import.state')}</dt>
                  <dd>
                    {status?.running ? t('connectors.import.running') : t('connectors.import.idle')}
                  </dd>
                  <dt>{t('connectors.import.sessions')}</dt>
                  <dd>{status?.processed_sessions ?? status?.counts?.sessions ?? 0}</dd>
                  <dt>{t('connectors.import.messages')}</dt>
                  <dd>{status?.processed_messages ?? status?.counts?.messages ?? 0}</dd>
                </dl>
              </div>
            )}

            {section === 'identity' && (
              <div className="connectors-body" data-testid="settings-identity">
                <p className="muted small">
                  {t('connectors.identity.body', { home: identityHome })}
                </p>
                <div className="connectors-tabs">
                  {['IDENTITY.md', 'SOUL.md', 'USER.md', 'MEMORY.md'].map((name) => (
                    <button
                      key={name}
                      type="button"
                      className={identityFile === name ? 'is-current' : ''}
                      onClick={() => {
                        setIdentityFile(name);
                        setIdentityDraft(identityFiles[name] ?? '');
                      }}
                    >
                      {name}
                    </button>
                  ))}
                </div>
                <textarea
                  className="connectors-config-raw"
                  value={identityDraft}
                  spellCheck={false}
                  onChange={(event) => setIdentityDraft(event.target.value)}
                  data-testid="identity-editor"
                />
                <div className="modal-actions">
                  <button
                    type="button"
                    className="btn small primary"
                    disabled={busy}
                    onClick={() =>
                      void run(async () => {
                        await request('PUT', '/api/identity', {
                          file: identityFile,
                          content: identityDraft,
                        });
                        setIdentityFiles((current) => ({
                          ...current,
                          [identityFile]: identityDraft,
                        }));
                        setNotice({ ok: true, text: t('connectors.identity.saved') });
                      })
                    }
                  >
                    {t('action.save')}
                  </button>
                </div>
                {/* T762 — 删除身份（App 在身份段）：两步确认，写回四个文件空内容。 */}
                <DangerAction
                  testId="settings-identity-delete"
                  label={t('settings.danger.identity')}
                  hint={t('settings.danger.identityHint')}
                  actionLabel={t('settings.danger.identity')}
                  confirmLabel={t('settings.danger.confirm')}
                  cancelLabel={t('settings.danger.cancel')}
                  confirmQuestion={t('settings.danger.identityConfirm')}
                  busy={busy}
                  onConfirm={() => {
                    void run(async () => {
                      for (const name of ['IDENTITY.md', 'SOUL.md', 'USER.md', 'MEMORY.md']) {
                        await request('PUT', '/api/identity', { file: name, content: '' });
                      }
                      setIdentityFiles({});
                      setIdentityDraft('');
                      setNotice({ ok: true, text: t('settings.danger.identityDone') });
                    });
                  }}
                />
              </div>
            )}

            {section === 'service' && (
              <div className="connectors-body">
                <div className="connectors-tabs">
                  {(['service', 'restart'] as const).map((name) => (
                    <button
                      key={name}
                      type="button"
                      className={logName === name ? 'is-current' : ''}
                      onClick={() =>
                        void run(async () => {
                          await loadLogs(name);
                        })
                      }
                    >
                      {t('connectors.service.logName', { name })}
                    </button>
                  ))}
                  <button
                    type="button"
                    className="btn small ghost"
                    disabled={busy}
                    onClick={() =>
                      void run(async () => {
                        await loadLogs(logName);
                      })
                    }
                  >
                    {t('connectors.refresh')}
                  </button>
                </div>
                <pre className="connectors-logs" data-testid="service-logs">
                  {logs.join('\n') || t('connectors.service.noLogs')}
                </pre>
                <h3>{t('connectors.service.workspaces')}</h3>
                {localWorkspaces.length === 0 ? (
                  <p className="muted small">{t('connectors.service.noWorkspaces')}</p>
                ) : (
                  <ul className="connectors-tools">
                    {localWorkspaces.map((workspace) => (
                      <li key={workspace.name}>
                        <code>{workspace.name}</code>
                        {workspace.active ? ` · ${t('connectors.service.active')}` : ''}
                        {` · ${
                          workspace.running
                            ? t('connectors.service.running')
                            : t('connectors.service.stopped')
                        }`}
                        {workspace.url ? ` · ${workspace.url}` : ''}
                      </li>
                    ))}
                  </ul>
                )}
                {/* T800 — 配对管理（别人连我；contract §49）。渲染顺序固定：
                    状态行 → 码列表 → 生成码 → 轮换密钥 → 诚实说明。
                    能力位缺失 / relay 未启用 / 空列表三种降级都在组件里。 */}
                <PairingAdmin
                  visible={pairingVisible}
                  roster={pairingRoster}
                  loading={pairingLoading}
                  error={pairingError}
                  generated={pairingGenerated}
                  busy={pairingBusy}
                  onRefresh={() => {
                    setPairingPollRetries(0);
                    void loadPairings();
                  }}
                  onGenerate={(ttlChoice, singleUse) => void mintPairing(ttlChoice, singleUse)}
                  onRevoke={(row) => void revokePairing(row)}
                  onRename={(row, label) => void renamePairing(row, label)}
                  onRevokeAll={() => void revokeAllPairings()}
                  onRotate={() => void rotatePairingKey()}
                />

                {/* T805 — 访客权限（contract §43），紧接「配对管理」下方。
                    能力位 `guest.policy` 缺失（老 daemon）⇒ 整个小节不出现。
                    策略开关 + 保存 / host-only 待批准队列 / 最近 guest.denied。 */}
                <GuestPolicyAdmin
                  visible={guestPolicyVisible}
                  loading={guestLoading}
                  error={guestError}
                  notice={guestNotice}
                  saved={guestSaved}
                  draft={guestDraft}
                  busy={guestBusy}
                  timeoutText={guestTimeoutText}
                  timeoutInvalid={guestTimeoutInvalid}
                  approvals={guestApprovals}
                  approvalsError={guestApprovalsError}
                  denied={guestDenied}
                  deniedError={guestDeniedError}
                  now={guestNow}
                  onRefresh={() => {
                    void loadGuestPolicy();
                    void loadGuestApprovals();
                    void loadGuestDenied();
                  }}
                  onChangeBit={changeGuestBit}
                  onChangeApprovalMode={changeGuestApprovalMode}
                  onTimeoutTextChange={changeGuestTimeoutText}
                  onDiscard={discardGuestPolicy}
                  onSave={() => void saveGuestPolicy()}
                  onDecideApproval={(id, decision) => void decideGuestApproval(id, decision)}
                />

                {/* T823 — token usage (project / agent / code / user), token
                    counts only; an older daemon without `usage.stats` shows the
                    "not supported" line instead of a blank block. */}
                <UsageStatsPanel />

                {/* T762 / T800 — 「远程机器」= **我连别人**（本窗口地址簿，
                    沿用 App 的 settings-pairing-row 标记）。它与上面的「配对管理」
                    （别人连我）是相反方向的两件事，文案不许混用。 */}
                <button
                  type="button"
                  className="settings-row settings-pairing-row"
                  data-testid="settings-pairing-row"
                  title={t('settings.service.remoteMachinesHint')}
                  onClick={() => onOpenPairing?.()}
                >
                  <span className="settings-row-text">
                    <span className="settings-row-label">
                      {t('settings.service.remoteMachines')}
                    </span>
                    <span className="muted small">{t('settings.service.remoteMachinesHint')}</span>
                  </span>
                  <span className="muted" aria-hidden="true">
                    ›
                  </span>
                </button>

                {/* T762 — 危险 / 低频（App 在服务段的 danger block）：清缓存 + 重启入口。
                    重启的唯一控件仍是 `/insights` 的确认卡，这里只给跳转。 */}
                <div data-testid="settings-service-danger">
                  <DangerAction
                    testId="settings-cache-clear"
                    label={t('settings.danger.cache')}
                    hint={t('settings.danger.cacheHint')}
                    actionLabel={t('settings.danger.cache')}
                    confirmLabel={t('settings.danger.confirm')}
                    cancelLabel={t('settings.danger.cancel')}
                    confirmQuestion={`${t('settings.danger.cacheConfirm')} ${t('settings.danger.cacheConfirmKeepFavorites')}`}
                    onConfirm={clearWebCache}
                  />
                  {superAdmin && (
                    <div
                      className="settings-row settings-danger-row"
                      data-testid="settings-restart"
                    >
                      <div className="settings-row-text">
                        <span className="settings-row-label">{t('settings.danger.restart')}</span>
                        <span className="settings-danger-hint muted small">
                          {t('settings.danger.restartHint')}
                        </span>
                      </div>
                      <button
                        type="button"
                        className="btn small ghost"
                        data-testid="settings-restart-jump"
                        onClick={() => navigate(insightsPath)}
                      >
                        {t('settings.danger.restart')} →
                      </button>
                    </div>
                  )}
                </div>
              </div>
            )}
          </div>
        </section>
      </div>
    </div>
  );
}
