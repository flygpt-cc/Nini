import { useCallback, useEffect, useState } from 'react';
import {
  ActivityIndicator,
  Alert,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { BUILD_INFO, aboutFacts } from '../build-info';
import { formatElapsed, formatStamp } from '../format/time';
import { t } from '../i18n';
import {
  parseMcpConfig,
  saveMcpConfig,
  switchToEdit,
  switchToForm,
  type McpConfigError,
  type McpServerForm,
} from './mcp-config';
import { serviceErrorCopy } from '../lib/error-banner';
import {
  identityLeaveOutcome,
  identitySavedContent,
  identitySwitchTarget,
  identityTabTarget,
  isIdentityDirty,
  type IdentityLeaveChoice,
} from '../settings/identity-guard';
import { setLangChoice, type LangChoice } from '../lang/runtime';
import { useLang, useLangChoice } from '../lang/useLang';
import {
  MOBILE_CACHE_CAP_DEFAULT_MIB,
  MOBILE_CACHE_CAP_MIN_MIB,
  MOBILE_RETENTION_DEFAULT_MONTHS,
  RETENTION_PERMANENT,
  parseCacheCapSetting,
  parseRetentionSetting,
  type RetentionValue,
} from '../local/retention';
import {
  readMobileCacheCap,
  readMobileRetentionSetting,
  saveMobileCacheCap,
  saveMobileRetentionSetting,
} from '../local/retentionRuntime';
import {
  PAIRING_FAILURE_COPY,
  PAIRING_RETRY_DELAY_MS,
  canManagePairings,
  isSuperAdminRole,
  liveCodeCount,
  pairingFailure,
  pairingPollDelay,
  parsePairCode,
  refreshActorRoleOnForbidden,
  parseRevokedCount,
  parseRoster,
  parseRotateResult,
  visibleSettingsTabs,
  type PairingCode,
  type PairingCodeRow,
  type PairingRoster,
} from '../pairings/admin';
import { buildPairLink, formatCode as formatPairCode } from '../pairings/link';
import {
  codeExpired,
  countdownText,
  missingQrReason,
  pairCodeRequest,
  secondsLeft,
  shownCodeRequest,
  shownPairQrInput,
} from '../pairings/present';
import { QrCode } from '../components/QrCode';
import { UsageStatsBlock } from '../components/UsageStatsBlock';
import { useStore } from '../store/StoreProvider';
import {
  mono,
  radius,
  spacing,
  useTheme,
  useThemedStyles,
  type Palette,
  type ThemePref,
} from '../theme';
import { formatBytes } from '../uploads/limits';

/**
 * T761 — one tab per kind of thing, and no card that repeats a tab.
 *
 * 外观 / 存储 / 连接器 / 导入 / 身份 / 服务. The first five are the console's
 * sections (`apps/web` Settings dialog); `storage` is the one T761 split out,
 * because 本地保留期 and 本地容量 are **storage** and were sitting under 外观.
 *
 * Adding `storage` in the middle keeps every existing key (`appearance`,
 * `connectors`, `import`, `identity`, `service`) — the tests and `settings-tab-*`
 * testIDs are keyed by these strings, so nothing else had to move.
 */
type Tab = 'appearance' | 'storage' | 'connectors' | 'import' | 'identity' | 'pairing' | 'service';

/** T779 — where the user was trying to go when the identity editor was dirty. */
type IdentityLeaveIntent =
  | { kind: 'tab'; tab: Tab }
  | { kind: 'file'; file: string }
  | { kind: 'back' };

interface McpServer {
  name: string;
  state: string;
  error?: string | null;
  tool_count?: number;
}

interface ImportStatus {
  running?: boolean;
  last_run_at?: string | null;
  counts?: { sessions?: number; messages?: number };
  processed_sessions?: number;
  processed_messages?: number;
}

const TABS: readonly { key: Tab; labelKey: string }[] = [
  { key: 'appearance', labelKey: 'settings.tab.appearance' },
  { key: 'storage', labelKey: 'settings.tab.storage' },
  { key: 'connectors', labelKey: 'settings.tab.connectors' },
  { key: 'import', labelKey: 'settings.tab.import' },
  { key: 'identity', labelKey: 'settings.tab.identity' },
  // T801 — 配对管理（contract §49）。这一项**不是**恒定的：`visibleSettingsTabs`
  // 只在 `/api/info.capabilities` 含 `relay.pairings` **且** `actor_role` 是
  // host/admin 时保留它；member 连这个 tab 键都不出现（§49.5，不是禁用按钮）。
  { key: 'pairing', labelKey: 'settings.tab.pairing' },
  { key: 'service', labelKey: 'settings.tab.service' },
];

const THEME_OPTIONS: readonly { pref: ThemePref; key: string; glyph: string }[] = [
  { pref: 'system', key: 'settings.theme.system', glyph: '◐' },
  { pref: 'light', key: 'settings.theme.light', glyph: '☀' },
  { pref: 'dark', key: 'settings.theme.dark', glyph: '☾' },
];

const LANG_OPTIONS: readonly LangChoice[] = ['system', 'zh', 'en'];

function langLabel(choice: LangChoice): string {
  if (choice === 'system') return t('settings.lang.system');
  return choice === 'zh' ? t('settings.lang.zh') : t('settings.lang.en');
}

type ScreenStyles = ReturnType<typeof makeStyles>;

/**
 * T761 — 每块说明一行，长解释收进 ⓘ。
 *
 * The reported bug was density: 保留期 and 容量 each carried a three-line
 * paragraph, which pushed the controls below the fold. A block now states one
 * line; the paragraph is behind a ⓘ that starts **collapsed** (`open` comes
 * from an empty map in the screen, and switching tab/language clears it), so
 * the long text is available without being in the way.
 */
function Hint({
  summary,
  details,
  open,
  onToggle,
  toggleTestID,
  detailsTestID,
  styles,
}: {
  summary: string;
  details?: string;
  open: boolean;
  onToggle: () => void;
  toggleTestID: string;
  detailsTestID: string;
  styles: ScreenStyles;
}) {
  return (
    <View style={styles.hintBlock}>
      <View style={styles.hintRow}>
        <Text style={styles.hintText}>{summary}</Text>
        {details ? (
          <Pressable
            onPress={onToggle}
            accessibilityRole="button"
            accessibilityState={{ expanded: open }}
            accessibilityLabel={t('settings.disclosure.title')}
            accessibilityHint={
              open ? t('settings.disclosure.collapse') : t('settings.disclosure.expand')
            }
            hitSlop={10}
            testID={toggleTestID}
            style={({ pressed }) => [styles.infoButton, pressed ? styles.pressed : null]}
          >
            <Text style={styles.infoGlyph}>ⓘ</Text>
          </Pressable>
        ) : null}
      </View>
      {details && open ? (
        <Text style={styles.detailsText} testID={detailsTestID}>
          {details}
        </Text>
      ) : null}
    </View>
  );
}

/**
 * The console's Settings dialog, on the phone.
 *
 * 用户要求（2026-12-10）：「多端设置功能要统一，现在APP都没有这些功能」。与 Web /
 * 桌面同一套分区（外观 / 存储 / 连接器 / 导入 / 身份 / 服务），同一组 daemon 接口：
 * `/api/mcp/*`、`/api/import/opencode*`、`/api/identity`、`/api/service/restart`。
 * 只做客户端侧渲染，服务端没有为手机新增任何路由。
 *
 * T761（2026-12-12）——用户实测「设置页展示的信息很乱，要有取舍」。两张快卡片
 * （主题 / 语言）和 外观 tab 里的同一组控件在一屏里各画一次，配对又只存在于卡片里
 * （和 tab 口径不一致），因此整条左栏被删掉：**一个设置项只留一处**，配对作为
 * 服务 tab 里的一行（同一个地址簿 / 配对码流程，`onOpenPairing`）。理由与取舍见
 * `docs` 与本任务的回报：跳转式卡片（方案 a）仍然让「9 个入口、两个主题控件」
 * 留在屏幕上，而删卡片让内容区拿回 96pt 宽度——这正是那些三行说明折行的原因。
 *
 * 可达性（QA 2026-12-10, P3）：本页**只在已连接时可达**——入口是 `ConnectionBar`
 * 的 ⚙，而 `ConnectionBar` 只在 `screen.name !== 'connect'` 时渲染（App.tsx），
 * 且 `config === null` 会被 App.tsx 的 effect 打回连接页。因此这里不写「未连接
 * daemon」的降级 UI（那是不可达分支）；`api` 为空的唯一后果是 `request()` 抛错，
 * 走 notice 显示，不需要第二个空态。若将来加了「断开后仍可进设置」的入口，再把
 * 降级态加回来。
 */
export function SettingsScreen({
  onBack,
  address,
  onOpenPairing,
}: {
  onBack: () => void;
  address: string;
  /** 服务 tab 的「配对与机器」：打开现有的配对 / 机器流程（地址簿 + 配对码）。 */
  onOpenPairing?: () => void;
}) {
  const { api, state, disconnect, evictLocalBodies, capabilities, actorRole } = useStore();
  // T909 — refresh callback for a `403 admin_required` (kept on its own line so
  // the existing single-line destructuring contract stays untouched).
  const { refreshActorRole } = useStore();
  // T777 — read-only estimate shown in the cache-clear confirm (own line for
  // the same reason as `refreshActorRole`).
  const { previewEvictLocalBodies } = useStore();
  const { colors, pref, setPref } = useTheme();
  const langChoice = useLangChoice();
  const styles = useThemedStyles(makeStyles);
  const insets = useSafeAreaInsets();
  // Copy: the whole screen re-renders when the language flips.
  useLang();

  const [tab, setTab] = useState<Tab>('appearance');
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<{ ok: boolean; text: string } | null>(null);

  /**
   * T761 — which ⓘ blocks are open. An **empty** map is the rule: every long
   * explanation starts collapsed, and the state is deliberately not persisted
   * (there is no storage key for it) — leaving the page is the reset.
   */
  const [openNotes, setOpenNotes] = useState<Record<string, boolean>>({});

  /**
   * T801 — 配对入口的**唯一**判据（contract §49.5）：daemon 的 capability 列表
   * 含 `relay.pairings` **且** `/api/info.actor_role ∈ {host, admin}`。
   *
   * `tabs` is what the strip maps, not `TABS`: a member sees no pairing key at
   * all (not a disabled chip, not an empty section). A daemon that predates §49
   * has no bit and therefore no entry — its `rotate-key` never had this gate.
   */
  const pairingAllowed = canManagePairings(capabilities, actorRole);
  // T1301 — import / identity / service-restart are super-admin only; a member
  // (or an old daemon with no actor_role) gets no tab / button at all.
  const superAdminAllowed = isSuperAdminRole(actorRole);
  const tabs = visibleSettingsTabs(TABS, {
    canManagePairings: pairingAllowed,
    superAdmin: superAdminAllowed,
  });

  // A notice belongs to the section that produced it *and* to the copy that was
  // on screen at that moment. Switching section or language must drop it —
  // otherwise "扫描到 1059 会话" hangs over the identity tab, and a Chinese
  // "已保存" shows up in the English UI (QA 2026-12-10, P2). The expanded ⓘ
  // blocks are reset for the same reason: they belong to the page you were on.
  useEffect(() => {
    setNotice(null);
    setOpenNotes({});
  }, [tab, langChoice]);

  // §49.4: a demotion takes effect on the next call, so a tab that was legal a
  // moment ago may not be any more. Fall back instead of painting a 403 page.
  useEffect(() => {
    if (!pairingAllowed && tab === 'pairing') setTab('appearance');
    else if (!superAdminAllowed && (tab === 'import' || tab === 'identity')) {
      setTab('appearance');
    }
  }, [pairingAllowed, superAdminAllowed, tab]);

  const toggleNote = useCallback((id: string) => {
    setOpenNotes((current) => ({ ...current, [id]: current[id] !== true }));
  }, []);

  /**
   * T761 — the **one** confirmation path for low-frequency / destructive work
   * (清缓存、永久保留、清空身份文件、重启服务、断开连接). One `Alert.alert` in the
   * whole screen, always destructive-styled, always with a body that says what
   * the tap will do — 「确定吗？」 is not a consequence.
   */
  const confirmDanger = useCallback(
    (
      copy: { title: string; message: string; confirm: string },
      action: () => void,
      options?: {
        /** T779 — custom buttons for a non-destructive choice (保存/放弃/取消). */
        buttons?: {
          text: string;
          style?: 'default' | 'cancel' | 'destructive';
          onPress?: () => void;
        }[];
      },
    ) => {
      Alert.alert(
        copy.title,
        copy.message,
        options?.buttons ?? [
          { text: t('action.cancel'), style: 'cancel' },
          { text: copy.confirm, style: 'destructive', onPress: action },
        ],
      );
    },
    [],
  );

  /**
   * T665 — how long a transcript body may stay on this device.
   *
   * `value` is what is in force (`3..N` months or `'permanent'`); `draft` is the
   * text in the number box, kept **even while 永久保留 disables that box**, so
   * turning it off restores the user's own number instead of an arbitrary one.
   * `fallback` marks a stored value that did not survive parsing (the screen says
   * so instead of pretending the default was the user's pick).
   */
  const [retention, setRetention] = useState<{
    value: RetentionValue;
    draft: string;
    fallback: boolean;
  }>({
    value: MOBILE_RETENTION_DEFAULT_MONTHS,
    draft: String(MOBILE_RETENTION_DEFAULT_MONTHS),
    fallback: false,
  });

  /**
   * T677 — how much transcript body may stay on this device (MiB). `mib` is the
   * value in force, `draft` the text in the box (kept so a cleared field is not
   * rewritten on blur), `fallback` marks a stored value that did not survive
   * parsing.
   */
  const [cacheCap, setCacheCap] = useState<{
    mib: number;
    draft: string;
    fallback: boolean;
  }>({
    mib: MOBILE_CACHE_CAP_DEFAULT_MIB,
    draft: String(MOBILE_CACHE_CAP_DEFAULT_MIB),
    fallback: false,
  });

  // Read the stored preferences once. `alive` guards the setState after the async
  // read, so leaving the page mid-read cannot warn (or paint a stale value).
  useEffect(() => {
    let alive = true;
    void (async () => {
      const [stored, storedCap] = await Promise.all([
        readMobileRetentionSetting(),
        readMobileCacheCap(),
      ]);
      if (!alive) return;
      setRetention({
        value: stored.retention,
        // 永久保留 persists no month count, so the box keeps the product default
        // (6) as the number「切回来」restores — never a number the user did not pick.
        draft:
          stored.retention === RETENTION_PERMANENT
            ? String(MOBILE_RETENTION_DEFAULT_MONTHS)
            : String(stored.retention),
        fallback: stored.fallback === 'invalid',
      });
      setCacheCap({
        mib: storedCap.mib,
        draft: String(storedCap.mib),
        fallback: storedCap.fallback === 'invalid',
      });
    })();
    return () => {
      alive = false;
    };
  }, []);

  /**
   * T665 — commit one retention value.
   *
   * The floor is a **reject, not a clamp** (the same rule the Web dialog
   * applies): `parseRetentionSetting` answers `below-min` with the floor, the
   * notice names it, and this returns **before** `saveMobileRetentionSetting`,
   * so a rejected number is never persisted. An accepted value is saved, painted,
   * then applied to the already-open database by one sweep — a new number takes
   * effect without reopening the store.
   */
  const applyRetention = useCallback(
    async (next: string | number) => {
      const parsed = parseRetentionSetting(next);
      if (!parsed.ok) {
        setNotice({
          ok: false,
          text: t('settings.localRetention.belowMin', { min: parsed.minimum }),
        });
        return;
      }
      await saveMobileRetentionSetting(parsed.retention);
      setRetention((current) => ({
        value: parsed.retention,
        draft:
          parsed.retention === RETENTION_PERMANENT
            ? current.draft
            : String(parsed.retention),
        fallback: false,
      }));
      let evicted = 0;
      let freed = 0;
      try {
        const report = await evictLocalBodies(parsed.retention);
        evicted = report?.sessions ?? 0;
        freed = report?.bytesFreed ?? 0;
      } catch {
        // The preference is saved; a failed sweep is maintenance and the next
        // boot runs it again — not a failed save (evicted stays 0).
      }
      setNotice({
        ok: true,
        text:
          evicted > 0
            ? t('settings.localRetention.evicted', {
                sessions: evicted,
                size: formatBytes(freed),
              })
            : t('settings.localRetention.saved'),
      });
    },
    [evictLocalBodies],
  );

  /**
   * T677 — commit one cache cap (MiB).
   *
   * Same rule as the retention above: the floor/ceiling are a **reject, not a
   * clamp**, so `parseCacheCapSetting`'s `!parsed.ok` branch names the bound and
   * returns **before** `saveMobileCacheCap`, and a refused number is never
   * persisted. An accepted value is saved, painted, then applied to the already
   * open database by one sweep — `evictLocalBodies()` with no arguments makes
   * boot re-read both stored preferences, so the new cap takes effect without
   * reopening the store (and without a second policy resolution here).
   */
  const applyCacheCap = useCallback(
    async (next: string | number) => {
      const parsed = parseCacheCapSetting(next);
      if (!parsed.ok) {
        const text =
          parsed.reason === 'below-min'
            ? t('settings.localCache.belowMin', { min: parsed.minimumMib })
            : t('settings.localCache.notNumber', { min: parsed.minimumMib });
        setNotice({ ok: false, text });
        return;
      }
      await saveMobileCacheCap(parsed.mib);
      setCacheCap({ mib: parsed.mib, draft: String(parsed.mib), fallback: false });
      let evicted = 0;
      let freed = 0;
      try {
        const report = await evictLocalBodies();
        evicted = report?.sessions ?? 0;
        freed = report?.bytesFreed ?? 0;
      } catch {
        // The preference is saved; a failed sweep is maintenance and the next
        // boot runs it again — not a failed save (evicted stays 0).
      }
      setNotice({
        ok: true,
        text:
          evicted > 0
            ? t('settings.localCache.evicted', {
                sessions: evicted,
                size: formatBytes(freed),
              })
            : t('settings.localCache.saved', { mib: parsed.mib }),
      });
    },
    [evictLocalBodies],
  );

  const request = useCallback(
    async (method: string, path: string, body?: unknown): Promise<unknown> => {
      if (!api) throw new Error(t('settings.notConnected'));
      try {
        return await api.transport.request<unknown>(method, path, body);
      } catch (error) {
        // T909 — `actor_role` is a connect-time snapshot. Any 403
        // `admin_required` means the server disagrees (demoted): re-read
        // `/api/info` once now and let `pairingAllowed` collapse the tab.
        refreshActorRoleOnForbidden(error, () => void refreshActorRole());
        throw error;
      }
    },
    [api, refreshActorRole],
  );
  const run = useCallback(async (task: () => Promise<void>) => {
    setBusy(true);
    setNotice(null);
    try {
      await task();
    } catch (error) {
      const service = serviceErrorCopy(error);
      setNotice({
        ok: false,
        text: service
          ? `${service.title} · ${service.hint}`
          : error instanceof Error
            ? error.message
            : String(error),
      });
    } finally {
      setBusy(false);
    }
  }, []);

  // ---------------------------------------------------------------- pairing
  /**
   * T801 — 本机发出的配对码（contract §49）。
   *
   * 与 `src/pairings/` 的地址簿相反：那是「这台手机配对到过哪些机器」，这里是
   * 「这台机器发出过哪些码」。三件事只在这里发生一次：
   *
   *   - 行只按 `pairing_id` 寻址（`DELETE` / `PATCH` 都带它）；
   *   - `POST /api/relay/pair` 的明文码只进 `generatedCode`（页面状态），离开
   *     这一页即消失，不写 storage / 日志；响应里的摘要字段根本不被读取；
   *   - 撤销 / 全撤销 / 轮换密钥的后果按 §49.3（T875 三层）写文案：已打开的
   *     通道不踢；断线后的 `?ct=` 重连会被 service 以 `e2e_failed` 拒绝（必须
   *     重新配对）；要**现在**断开只有「轮换密钥」（换机器密钥 + 重连，旧 token 失效）。
   */
  const [roster, setRoster] = useState<PairingRoster | null>(null);
  const [pairingLoading, setPairingLoading] = useState(false);
  const [pairingError, setPairingError] = useState<string | null>(null);
  /** T910 — bounded retry counter while the relay reports `connected: false`. */
  const [pairingPollRetries, setPairingPollRetries] = useState(0);
  const [generatedCode, setGeneratedCode] = useState<PairingCode | null>(null);
  /**
   * T826 — 「让别人连这台」的那一张：10 分钟、一码一用。
   *
   * 和 `generatedCode` 分开是刻意的：那张是不限期、可多次使用的通用码，
   * 这张会变成二维码。两者都只活在这个组件的 state 里（见下面的 effect）。
   */
  const [pairQr, setPairQr] = useState<PairingCode | null>(null);
  /** 1 Hz tick, only while a QR is on screen (no timer on an idle tab). */
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [renaming, setRenaming] = useState<{ pairingId: string; draft: string } | null>(null);

  // The plaintext is shown once (§49.1): leaving the tab drops it from state
  // instead of keeping a credential in memory behind another section.
  useEffect(() => {
    if (tab !== 'pairing') {
      setGeneratedCode(null);
      setPairQr(null);
    }
  }, [tab]);

  // Countdown for the QR card. A single interval while the card is visible; it
  // is cleared the moment the code is dropped, so an idle settings tab has no
  // running timer.
  useEffect(() => {
    if (!pairQr) return;
    setNowMs(Date.now());
    const timer = setInterval(() => setNowMs(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [pairQr]);

  /**
   * Minting needs a live relay: `request_pair` refuses while it is off/redialling.
   * T910: reachability comes from the same roster response (no status GET).
   */
  const canCreateCode = roster ? roster.enabled && roster.connected : true;

  /** Failure → one readable line (403 / 502 / 503 / 409 / 断网). */
  const pairingText = useCallback((error: unknown): string => {
    const kind = pairingFailure(error);
    if (kind === 'unknown' && error instanceof Error && error.message) return error.message;
    return t(PAIRING_FAILURE_COPY[kind]);
  }, []);

  const loadPairings = useCallback(async () => {
    if (!api) return;
    setPairingLoading(true);
    try {
      // T910: one `GET /api/relay/pairings` carries the rows and relay
      // reachability (§49.2); the live-code count is derived from the same rows.
      setRoster(parseRoster(await request('GET', '/api/relay/pairings')));
      setPairingError(null);
    } catch (error) {
      setPairingError(pairingText(error));
    } finally {
      setPairingLoading(false);
    }
  }, [api, pairingText, request]);

  // T910 — relay disconnected ⇒ at most 3 re-reads (5 s apart), then stop.
  // The manual 「刷新」 button is the only way beyond that (it resets the budget).
  useEffect(() => {
    if (tab !== 'pairing' || !pairingAllowed) return;
    const delay = pairingPollDelay(roster, pairingPollRetries);
    if (delay === null) return;
    const timer = setTimeout(() => {
      setPairingPollRetries((current) => current + 1);
      void loadPairings();
    }, PAIRING_RETRY_DELAY_MS);
    return () => clearTimeout(timer);
  }, [tab, pairingAllowed, roster, pairingPollRetries, loadPairings]);

  /** Same shape as `run`, but every failure goes through the pairing copy. */
  const pairingRun = useCallback(
    async (task: () => Promise<void>) => {
      setBusy(true);
      setNotice(null);
      try {
        await task();
      } catch (error) {
        setNotice({ ok: false, text: pairingText(error) });
      } finally {
        setBusy(false);
      }
    },
    [pairingText],
  );

  const rowLabel = useCallback(
    (row: PairingCodeRow) => row.label || row.userName || t('settings.pairing.defaultLabel'),
    [],
  );

  const createCode = () =>
    void pairingRun(async () => {
      // T1331: only the real local host asks for a host-level code (so the
      // paired device gets projects.list/select); everyone else sends `{}`.
      const raw = await request('POST', '/api/relay/pair', pairCodeRequest(actorRole === 'host'));
      const code = parsePairCode(raw);
      if (!code) throw new Error(t('settings.pairing.failed'));
      setGeneratedCode(code);
      setNotice({ ok: true, text: t('settings.pairing.generatedNotice') });
      await loadPairings();
    });

  /**
   * T826 — mint the QR card's code: `{ttl: 600, single_use: true}`.
   *
   * Deliberately a **separate** call from `createCode`: the general code is
   * unlimited and reusable (one code onboards CLI + web + mobile), while this
   * one is a ten-minute secret that dies on first use. Same endpoint, different
   * contract — see `src/pairings/present.ts` for the frozen request.
   *
   * The plaintext lands in `pairQr` (component state) and nowhere else: no
   * storage write, no log line, no store dispatch.
   *
   * T1331: the local host adds `host: true` so the phone gets
   * projects.list/select; a host-level guest answers actor_role 'admin' and
   * the daemon refuses it (403 guest_forbidden, T1303).
   */
  const createPairQr = () =>
    void pairingRun(async () => {
      const raw = await request(
        'POST',
        '/api/relay/pair',
        shownCodeRequest(actorRole === 'host'),
      );
      const code = parsePairCode(raw);
      if (!code) throw new Error(t('settings.pairing.failed'));
      setPairQr(code);
      setNowMs(Date.now());
      await loadPairings();
    });

  const revokeCode = (row: PairingCodeRow) =>
    confirmDanger(
      {
        title: t('settings.pairing.revokeTitle', { label: rowLabel(row) }),
        message: t('settings.pairing.revokeMessage'),
        confirm: t('settings.pairing.revoke'),
      },
      () =>
        void pairingRun(async () => {
          // The path is the row's `pairing_id`; nothing else addresses a code.
          await request('DELETE', `/api/relay/pairings/${row.pairingId}`);
          await loadPairings();
          setNotice({ ok: true, text: t('settings.pairing.revokedNotice') });
        }),
    );

  const confirmRevokeAll = () =>
    confirmDanger(
      {
        title: t('settings.pairing.revokeAllTitle'),
        message: t('settings.pairing.revokeAllMessage'),
        confirm: t('settings.pairing.revokeAll'),
      },
      () =>
        void pairingRun(async () => {
          const raw = await request('POST', '/api/relay/pairings/revoke-all');
          await loadPairings();
          setNotice({
            ok: true,
            text: t('settings.pairing.revokeAllDone', { n: parseRevokedCount(raw) }),
          });
        }),
    );

  /**
   * §19 — the only "kick everyone". The response carries the **new machine
   * key**; it is never read (only `rotated_at` is), so it cannot leak into
   * state, a notice or a log line.
   */
  const confirmRotate = () =>
    confirmDanger(
      {
        title: t('settings.pairing.rotateTitle'),
        message: t('settings.pairing.rotateMessage'),
        confirm: t('settings.pairing.rotate'),
      },
      () =>
        void pairingRun(async () => {
          const raw = await request('POST', '/api/relay/rotate-key');
          void parseRotateResult(raw);
          await loadPairings();
          setNotice({ ok: true, text: t('settings.pairing.rotated') });
        }),
    );

  /** PATCH is addressed by `pairing_id`; a 403 here is the §49.4 fallback. */
  const saveRename = (row: PairingCodeRow) =>
    void pairingRun(async () => {
      const label = renaming?.pairingId === row.pairingId ? renaming.draft.trim() : '';
      await request('PATCH', `/api/relay/pairings/${row.pairingId}`, { label });
      setRenaming(null);
      await loadPairings();
      setNotice({ ok: true, text: t('settings.pairing.renamed') });
    });

  // T826 — everything the QR card paints, derived once (`present.ts`, tested).
  const pairQrLeft = pairQr ? secondsLeft(pairQr.expiresAt, nowMs) : null;
  const pairQrExpired = codeExpired(pairQrLeft);
  const pairQrInput = pairQr ? shownPairQrInput(pairQr) : null;
  const pairQrLink = pairQrInput ? buildPairLink(pairQrInput) : null;
  const pairQrMissing = pairQr ? missingQrReason(pairQr) : null;
  const pairQrMissingCopy =
    pairQrMissing === 'relay'
      ? t('settings.pairing.qrNoRelay')
      : pairQrMissing === 'machine'
        ? t('settings.pairing.qrNoMachine')
        : t('settings.pairing.qrNoCode');

  // ------------------------------------------------------------- connectors
  const [servers, setServers] = useState<McpServer[]>([]);
  const [configPath, setConfigPath] = useState('');
  const [configRaw, setConfigRaw] = useState('');
  // T778 — form-first MCP config; the JSON editor is the advanced mode.
  const [mcpMode, setMcpMode] = useState<'form' | 'edit'>('form');
  const [mcpForm, setMcpForm] = useState<McpServerForm[]>([]);
  const [mcpDocument, setMcpDocument] = useState<Record<string, unknown>>({ mcpServers: {} });
  const [mcpServersKey, setMcpServersKey] = useState('mcpServers');
  const [mcpOriginalRaw, setMcpOriginalRaw] = useState('');
  const [mcpErrors, setMcpErrors] = useState<McpConfigError[]>([]);
  const [mcpShowJson, setMcpShowJson] = useState(false);

  const mcpErrorText = (error: McpConfigError): string => {
    const params = {
      ...(error.params ?? {}),
      ...(error.line !== undefined ? { line: error.line } : {}),
      ...(error.column !== undefined ? { column: error.column } : {}),
    };
    return t('settings.connectors.error.withField', {
      field: error.field,
      message: t(error.messageKey, params),
    });
  };

  const updateMcpServer = (index: number, patch: Partial<McpServerForm>) => {
    setMcpForm((current) =>
      current.map((row, at) => (at === index ? { ...row, ...patch } : row)),
    );
  };

  const loadServers = useCallback(async () => {
    const raw = (await request('GET', '/api/mcp/servers')) as { items?: McpServer[] };
    setServers(raw.items ?? []);
  }, [request]);

  const loadConfig = useCallback(async () => {
    const raw = (await request('GET', '/api/mcp/config')) as {
      path?: string;
      raw?: string;
    };
    setConfigPath(raw.path ?? '');
    const text = raw.raw ?? '';
    setConfigRaw(text);
    const parsed = parseMcpConfig(text);
    if (parsed.ok) {
      setMcpForm(parsed.servers);
      setMcpDocument(parsed.document);
      setMcpServersKey(parsed.serversKey);
      setMcpOriginalRaw(parsed.raw);
      setMcpMode('form');
      setMcpErrors([]);
    } else {
      // A file the form cannot model (broken JSON) opens in the JSON editor so
      // it stays fixable in place; nothing the user typed is discarded.
      setMcpForm([]);
      setMcpDocument({ mcpServers: {} });
      setMcpServersKey('mcpServers');
      setMcpOriginalRaw(text);
      setMcpMode('edit');
      setMcpErrors(parsed.errors);
    }
  }, [request]);

  const saveConfig = () =>
    run(async () => {
      const input =
        mcpMode === 'form'
          ? {
              mode: 'form' as const,
              form: mcpForm,
              baseDocument: mcpDocument,
              serversKey: mcpServersKey,
              originalRaw: mcpOriginalRaw,
            }
          : { mode: 'edit' as const, raw: configRaw };
      // T778 — validation happens BEFORE any request; a broken config sends
      // nothing and the notice names the exact field.
      const result = await saveMcpConfig(
        input,
        (method, path, body) => request(method, path, body),
        { config: '/api/mcp/config', reload: '/api/mcp/reload' },
      );
      if (!result.ok) {
        setMcpErrors(result.errors);
        setNotice({
          ok: false,
          text: `${t('settings.connectors.error.title')} ${result.errors.map(mcpErrorText).join('；')}`,
        });
        return;
      }
      setMcpErrors([]);
      await loadConfig();
      await loadServers();
      setNotice({ ok: true, text: t('settings.connectors.saved') });
    });

  const serverAction = (name: string, action: 'start' | 'stop' | 'restart') =>
    run(async () => {
      await request('POST', `/api/mcp/servers/${encodeURIComponent(name)}/${action}`);
      await loadServers();
    });

  // ----------------------------------------------------------------- import
  const [status, setStatus] = useState<ImportStatus | null>(null);

  const loadStatus = useCallback(async () => {
    const raw = (await request('GET', '/api/import/opencode/status')) as ImportStatus;
    setStatus(raw);
    return raw;
  }, [request]);

  const scanImport = () =>
    run(async () => {
      const raw = (await request('POST', '/api/import/opencode', {
        dry_run: true,
        include_config: false,
      })) as { sessions_scanned?: number; messages_scanned?: number };
      setNotice({
        ok: true,
        text: t('settings.import.counts', {
          sessions: raw.sessions_scanned ?? 0,
          messages: raw.messages_scanned ?? 0,
        }),
      });
      await loadStatus();
    });

  const startImport = () =>
    run(async () => {
      const raw = (await request('POST', '/api/import/opencode', {
        dry_run: false,
        include_config: true,
      })) as { sessions_imported?: number; messages_imported?: number };
      setNotice({
        ok: true,
        text: t('settings.import.counts', {
          sessions: raw.sessions_imported ?? 0,
          messages: raw.messages_imported ?? 0,
        }),
      });
      await loadStatus();
    });

  // --------------------------------------------------------------- identity
  const [identityFiles, setIdentityFiles] = useState<Record<string, string>>({});
  const [identityFile, setIdentityFile] = useState('SOUL.md');
  const [identityDraft, setIdentityDraft] = useState('');
  // T779 — derived from the saved server copy, so it can never drift out of sync
  // with what 保存 would send.
  const identityDirty = isIdentityDirty(identityDraft, identityFiles, identityFile);

  const loadIdentity = useCallback(async () => {
    const raw = (await request('GET', '/api/identity')) as {
      files?: Record<string, string>;
    };
    const files = raw.files ?? {};
    setIdentityFiles(files);
    setIdentityDraft(files[identityFile] ?? '');
  }, [identityFile, request]);

  const saveIdentity = async (): Promise<boolean> => {
    let saved = false;
    await run(async () => {
      await request('PUT', '/api/identity', { file: identityFile, content: identityDraft });
      await loadIdentity();
      setNotice({ ok: true, text: t('settings.connectors.saved') });
      saved = true;
    });
    return saved;
  };

  /** T761 — 删除身份：写回空内容（同一个 PUT，没有新的服务端语义）。 */
  const clearIdentity = () =>
    run(async () => {
      await request('PUT', '/api/identity', { file: identityFile, content: '' });
      await loadIdentity();
      setNotice({ ok: true, text: t('settings.danger.identityCleared', { file: identityFile }) });
    });

  // T779 — dirty guard. Switching tab, switching identity file or going back
  // with unsaved identity text asks 保存并离开 / 放弃改动 / 取消 instead of
  // silently dropping the draft. Clean edits keep the old one-tap behaviour.
  const applyIdentityLeave = (intent: IdentityLeaveIntent) => {
    if (intent.kind === 'tab') {
      setTab(intent.tab);
    } else if (intent.kind === 'file') {
      setIdentityFile(intent.file);
      setIdentityDraft(identitySavedContent(identityFiles, intent.file));
    } else {
      onBack();
    }
  };

  const promptIdentityLeave = (intent: IdentityLeaveIntent) => {
    const choose = (choice: IdentityLeaveChoice) => {
      const outcome = identityLeaveOutcome(choice);
      if (outcome.draft === 'rollback') {
        setIdentityDraft(identitySavedContent(identityFiles, identityFile));
      }
      if (outcome.save) {
        // Leave only after the PUT + reload succeeded; a failed save keeps the
        // draft and shows `run`'s readable notice so it can be retried.
        void saveIdentity().then((ok) => {
          if (ok) applyIdentityLeave(intent);
        });
        return;
      }
      if (outcome.leave) applyIdentityLeave(intent);
    };
    confirmDanger(
      {
        title: t('settings.identity.unsavedTitle'),
        message: t('settings.identity.unsavedMessage', { file: identityFile }),
        confirm: t('settings.identity.discard'),
      },
      () => choose('discard'),
      {
        buttons: [
          { text: t('settings.identity.saveAndLeave'), onPress: () => choose('save') },
          {
            text: t('settings.identity.discard'),
            style: 'destructive',
            onPress: () => choose('discard'),
          },
          { text: t('action.cancel'), style: 'cancel', onPress: () => choose('cancel') },
        ],
      },
    );
  };

  const requestIdentityLeave = (intent: IdentityLeaveIntent) => {
    if (identityDirty) {
      promptIdentityLeave(intent);
      return;
    }
    applyIdentityLeave(intent);
  };

  const selectTab = (next: Tab) => {
    // Hidden tabs are not selectable (deep link / initial intent / demotion).
    if (!tabs.some((item) => item.key === next)) return;
    const target = identityTabTarget({ currentTab: tab, nextTab: next, dirty: identityDirty });
    if (target.kind === 'stay') return;
    if (target.kind === 'confirm') {
      requestIdentityLeave({ kind: 'tab', tab: target.tab });
      return;
    }
    setTab(target.tab);
  };

  const selectIdentityFile = (next: string) => {
    const target = identitySwitchTarget({
      files: identityFiles,
      currentFile: identityFile,
      nextFile: next,
      draft: identityDraft,
    });
    if (target.kind === 'stay') return;
    if (target.kind === 'confirm') {
      requestIdentityLeave({ kind: 'file', file: target.file });
      return;
    }
    setIdentityFile(target.file);
    setIdentityDraft(target.draft);
  };

  // Load the active tab's data (the console dialog does the same on mount).
  useEffect(() => {
    if (!api) return;
    if (tab === 'connectors') {
      void loadServers().catch(() => undefined);
      void loadConfig().catch(() => undefined);
    } else if (tab === 'import') {
      if (!superAdminAllowed) return;
      void loadStatus().catch(() => undefined);
    } else if (tab === 'identity') {
      if (!superAdminAllowed) return;
      void loadIdentity().catch(() => undefined);
    } else if (tab === 'pairing') {
      void loadPairings();
    }
  }, [
    tab,
    api,
    superAdminAllowed,
    loadServers,
    loadConfig,
    loadStatus,
    loadIdentity,
    loadPairings,
  ]);

  // ------------------------------------------------------------- danger ops
  /**
   * 清缓存（T777）：按当前保留期 / 容量策略立刻清算一次 —— **不是清空全部正文**。
   * 只删超期或超量的会话正文，设置不变，重开时重新同步。
   */
  const sweepCache = () =>
    run(async () => {
      const report = await evictLocalBodies();
      const sessions = report?.sessions ?? 0;
      const freed = report?.bytesFreed ?? 0;
      setNotice({
        ok: true,
        text:
          sessions > 0
            ? t('settings.danger.cacheCleared', {
                sessions,
                size: formatBytes(freed),
              })
            : t('settings.danger.cacheClearEmpty'),
      });
    });

  /**
   * T777 — estimate first (read-only, same planner), then one confirm whose
   * copy says 「按当前策略」/「不是清空全部正文」 and 「重新同步」.
   */
  const confirmCacheSweep = () => {
    void (async () => {
      const estimate = await previewEvictLocalBodies().catch(() => null);
      const message =
        estimate === null
          ? t('settings.danger.cacheClearMessage')
          : `${t('settings.danger.cacheClearMessage')}\n\n${t(
              'settings.danger.cacheClearEstimate',
              {
                sessions: estimate.sessions,
                size: formatBytes(estimate.bytesFreed),
              },
            )}`;
      confirmDanger(
        {
          title: t('settings.danger.cacheClearTitle'),
          message,
          confirm: t('action.confirm'),
        },
        () => void sweepCache(),
      );
    })();
  };

  /** 永久保留 = 不再按时间清理；开启是单向的「不再回收」，所以要确认。 */
  const togglePermanent = () => {
    if (retention.value !== RETENTION_PERMANENT) {
      confirmDanger(
        {
          title: t('settings.danger.permanentTitle'),
          message: t('settings.danger.permanentMessage'),
          confirm: t('action.confirm'),
        },
        () => void applyRetention(RETENTION_PERMANENT),
      );
      return;
    }
    void applyRetention(retention.draft.trim() || String(MOBILE_RETENTION_DEFAULT_MONTHS));
  };

  const confirmClearIdentity = () =>
    confirmDanger(
      {
        title: t('settings.danger.identityClearTitle', { file: identityFile }),
        message: t('settings.danger.identityClearMessage'),
        confirm: t('action.confirm'),
      },
      () => void clearIdentity(),
    );

  const confirmRestart = () =>
    confirmDanger(
      {
        title: t('settings.service.restart'),
        message: t('settings.service.restartMessage'),
        confirm: t('action.confirm'),
      },
      () =>
        void run(async () => {
          await request('POST', '/api/service/restart', { wait: false });
          setNotice({ ok: true, text: t('settings.service.restart') });
        }),
    );

  const confirmDisconnect = () =>
    confirmDanger(
      {
        title: t('settings.service.disconnect'),
        message: t('settings.service.disconnectMessage'),
        confirm: t('action.confirm'),
      },
      () => {
        onBack();
        disconnect();
      },
    );

  // T778 — the read-only JSON panel previews what 保存 would send: the current
  // edit text in edit mode, the validated serialisation of the form otherwise.
  const mcpPreview =
    mcpMode === 'form'
      ? switchToEdit({
          mode: 'form',
          form: mcpForm,
          baseDocument: mcpDocument,
          serversKey: mcpServersKey,
          originalRaw: mcpOriginalRaw,
        })
      : { ok: true as const, raw: configRaw };

  return (
    <View style={styles.root} testID="settings-screen">
      <View style={styles.header}>
        <Pressable
          onPress={() => requestIdentityLeave({ kind: 'back' })}
          accessibilityRole="button"
          accessibilityLabel={t('settings.back')}
          style={({ pressed }) => [styles.back, pressed ? styles.pressed : null]}
        >
          <Text style={styles.backGlyph}>‹</Text>
        </Pressable>
        <View style={styles.headerCopy}>
          <Text style={styles.title}>{t('settings.title')}</Text>
          <Text style={styles.subtitle} numberOfLines={2}>
            {t('settings.subtitle')}
          </Text>
        </View>
        {busy ? <ActivityIndicator color={colors.muted} size="small" /> : <View style={styles.back} />}
      </View>

      <View style={styles.content}>
        {/* Section strip. It *wraps* instead of scrolling sideways: in English
            the labels are wider than one 390pt row, so a horizontal ScrollView
            hid `Service` with no affordance (QA 2026-12-10, P3). Wrapping keeps
            every section on screen. A plain View has `flexGrow: 0`, so it can
            never eat the body's height again (QA P1). */}
        <View style={styles.tabsBar} testID="settings-tabs">
          <View style={styles.tabs}>
            {tabs.map((item) => {
              const active = item.key === tab;
              return (
                <Pressable
                  key={item.key}
                  onPress={() => selectTab(item.key)}
                  accessibilityRole="tab"
                  accessibilityState={{ selected: active }}
                  testID={`settings-tab-${item.key}`}
                  style={({ pressed }) => [
                    styles.tab,
                    active ? styles.tabActive : null,
                    pressed ? styles.pressed : null,
                  ]}
                >
                  <Text style={[styles.tabText, active ? styles.tabTextActive : null]}>
                    {t(item.labelKey)}
                  </Text>
                </Pressable>
              );
            })}
          </View>
        </View>

        <ScrollView
          style={styles.body}
          contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, spacing.lg) + 24 }}
          keyboardShouldPersistTaps="handled"
          automaticallyAdjustKeyboardInsets={Platform.OS === 'ios'}
          keyboardDismissMode="interactive"
        >
          {notice ? (
            <Text style={[styles.notice, notice.ok ? styles.noticeOk : styles.noticeError]}>
              {notice.text}
            </Text>
          ) : null}

          {/* T761 — 外观只留 主题 / 语言。本地保留期 + 本地容量 moved to 存储. */}
          {tab === 'appearance' ? (
            <View style={styles.section}>
              <View style={styles.block}>
                <Text style={styles.sectionTitle}>{t('settings.appearance.theme')}</Text>
                <View style={styles.chips} testID="settings-theme">
                  {THEME_OPTIONS.map((option) => {
                    const active = option.pref === pref;
                    return (
                      <Pressable
                        key={option.pref}
                        onPress={() => setPref(option.pref)}
                        accessibilityRole="button"
                        accessibilityState={{ selected: active }}
                        style={({ pressed }) => [
                          styles.chip,
                          active ? styles.chipActive : null,
                          pressed ? styles.pressed : null,
                        ]}
                      >
                        <Text style={[styles.chipText, active ? styles.chipTextActive : null]}>
                          {option.glyph} {t(option.key)}
                        </Text>
                      </Pressable>
                    );
                  })}
                </View>
                <Text style={styles.hintText}>{t('settings.appearance.themeHint')}</Text>
              </View>

              <View style={[styles.block, styles.sectionGap]}>
                <Text style={styles.sectionTitle}>{t('settings.appearance.language')}</Text>
                <View style={styles.chips} testID="settings-language">
                  {LANG_OPTIONS.map((choice) => {
                    const active = choice === langChoice;
                    return (
                      <Pressable
                        key={choice}
                        onPress={() => setLangChoice(choice)}
                        accessibilityRole="button"
                        accessibilityState={{ selected: active }}
                        style={({ pressed }) => [
                          styles.chip,
                          active ? styles.chipActive : null,
                          pressed ? styles.pressed : null,
                        ]}
                      >
                        <Text style={[styles.chipText, active ? styles.chipTextActive : null]}>
                          {langLabel(choice)}
                        </Text>
                      </Pressable>
                    );
                  })}
                </View>
                <Text style={styles.hintText}>{t('settings.appearance.languageHint')}</Text>
              </View>
            </View>
          ) : null}

          {/* T761 — 存储：本地保留期 + 本地容量。Both keep their T665/T677 rules
              (floor is a reject, not a clamp; a saved value sweeps immediately). */}
          {tab === 'storage' ? (
            <View style={styles.section}>
              <View style={styles.block} testID="settings-retention">
                <Text style={styles.sectionTitle}>{t('settings.localRetention.title')}</Text>
                <Hint
                  summary={t('settings.storage.retentionHint')}
                  details={t('settings.localRetention.hint')}
                  open={openNotes.retention === true}
                  onToggle={() => toggleNote('retention')}
                  toggleTestID="settings-retention-info"
                  detailsTestID="settings-retention-details"
                  styles={styles}
                />
                <View style={styles.retentionRow}>
                  <TextInput
                    value={retention.draft}
                    // Digits only: a pasted 「12 months」 must not reach the
                    // parser as `invalid` (which would silently save 6).
                    onChangeText={(text) =>
                      setRetention((current) => ({
                        ...current,
                        draft: text.replace(/[^0-9]/g, ''),
                      }))
                    }
                    // An empty box is 「not answered yet」, not 「6」 — same call as
                    // the Web dialog, so a cleared field is not rewritten on blur.
                    onBlur={() => {
                      if (retention.draft.trim() !== '') void applyRetention(retention.draft);
                    }}
                    onSubmitEditing={() => void applyRetention(retention.draft)}
                    keyboardType="number-pad"
                    maxLength={3}
                    editable={retention.value !== RETENTION_PERMANENT}
                    placeholder={String(MOBILE_RETENTION_DEFAULT_MONTHS)}
                    placeholderTextColor={colors.faint}
                    accessibilityLabel={t('settings.localRetention.title')}
                    style={[
                      styles.monthInput,
                      retention.value === RETENTION_PERMANENT ? styles.disabled : null,
                    ]}
                    testID="settings-retention-months"
                  />
                  <Text style={styles.muted}>{t('settings.localRetention.monthsUnit')}</Text>
                  <Pressable
                    onPress={togglePermanent}
                    accessibilityRole="button"
                    accessibilityState={{ selected: retention.value === RETENTION_PERMANENT }}
                    style={({ pressed }) => [
                      styles.chip,
                      retention.value === RETENTION_PERMANENT ? styles.chipActive : null,
                      pressed ? styles.pressed : null,
                    ]}
                    testID="settings-retention-permanent"
                  >
                    <Text
                      style={[
                        styles.chipText,
                        retention.value === RETENTION_PERMANENT ? styles.chipTextActive : null,
                      ]}
                    >
                      {t('settings.localRetention.permanent')}
                    </Text>
                  </Pressable>
                </View>
                {retention.value === RETENTION_PERMANENT ? (
                  <Text style={styles.noteText}>{t('settings.localRetention.permanentHint')}</Text>
                ) : null}
                {retention.fallback ? (
                  <Text style={styles.warnNote}>
                    {t('settings.localRetention.invalidFallback', {
                      months:
                        retention.value === RETENTION_PERMANENT
                          ? MOBILE_RETENTION_DEFAULT_MONTHS
                          : retention.value,
                    })}
                  </Text>
                ) : null}
              </View>

              <View style={[styles.block, styles.sectionGap]} testID="settings-cache">
                <Text style={styles.sectionTitle}>{t('settings.localCache.title')}</Text>
                <Hint
                  summary={t('settings.storage.cacheHint')}
                  details={t('settings.localCache.hint', {
                    def: MOBILE_CACHE_CAP_DEFAULT_MIB,
                    min: MOBILE_CACHE_CAP_MIN_MIB,
                  })}
                  open={openNotes.cache === true}
                  onToggle={() => toggleNote('cache')}
                  toggleTestID="settings-cache-info"
                  detailsTestID="settings-cache-details"
                  styles={styles}
                />
                <View style={styles.retentionRow}>
                  <TextInput
                    value={cacheCap.draft}
                    // Digits and a dot: 「512.9」 is floored to whole MiB by the
                    // parser, and a pasted 「512 MiB」 must not reach it as
                    // `not-a-number`.
                    onChangeText={(text) =>
                      setCacheCap((current) => ({
                        ...current,
                        draft: text.replace(/[^0-9.]/g, ''),
                      }))
                    }
                    // An empty box is 「not answered yet」, not 「256」.
                    onBlur={() => {
                      if (cacheCap.draft.trim() !== '') void applyCacheCap(cacheCap.draft);
                    }}
                    onSubmitEditing={() => void applyCacheCap(cacheCap.draft)}
                    keyboardType="numbers-and-punctuation"
                    maxLength={8}
                    placeholder={String(MOBILE_CACHE_CAP_DEFAULT_MIB)}
                    placeholderTextColor={colors.faint}
                    accessibilityLabel={t('settings.localCache.title')}
                    style={styles.monthInput}
                    testID="settings-cache-cap"
                  />
                  <Text style={styles.muted}>{t('settings.localCache.unit')}</Text>
                  <Pressable
                    onPress={() =>
                      void applyCacheCap(
                        cacheCap.draft.trim() || String(MOBILE_CACHE_CAP_DEFAULT_MIB),
                      )
                    }
                    accessibilityRole="button"
                    style={({ pressed }) => [styles.chip, pressed ? styles.pressed : null]}
                    testID="settings-cache-cap-save"
                  >
                    <Text style={styles.chipText}>{t('settings.localCache.save')}</Text>
                  </Pressable>
                  <Pressable
                    onPress={() => void applyCacheCap(String(MOBILE_CACHE_CAP_DEFAULT_MIB))}
                    accessibilityRole="button"
                    style={({ pressed }) => [styles.chip, pressed ? styles.pressed : null]}
                    testID="settings-cache-cap-default"
                  >
                    <Text style={styles.chipText}>{t('settings.localCache.restoreDefault')}</Text>
                  </Pressable>
                </View>
                {cacheCap.fallback ? (
                  <Text style={styles.warnNote}>
                    {t('settings.localCache.invalidFallback', {
                      mib: MOBILE_CACHE_CAP_DEFAULT_MIB,
                    })}
                  </Text>
                ) : null}
              </View>
            </View>
          ) : null}

          {tab === 'connectors' ? (
            <View style={styles.section}>
              <View style={styles.rowBetween}>
                <Text style={styles.sectionTitle}>{t('settings.connectors.servers')}</Text>
                <Pressable
                  onPress={() => void run(async () => { await loadServers(); await loadConfig(); })}
                  style={({ pressed }) => [styles.linkButton, pressed ? styles.pressed : null]}
                >
                  <Text style={styles.link}>{t('settings.connectors.refresh')}</Text>
                </Pressable>
              </View>
              {servers.length === 0 ? <Text style={styles.muted}>{t('settings.connectors.empty')}</Text> : null}
              {servers.map((server) => (
                <View key={server.name} style={styles.card}>
                  <View style={styles.rowBetween}>
                    <Text style={styles.cardTitle}>{server.name}</Text>
                    <Text style={styles.muted}>{server.state}</Text>
                  </View>
                  {server.error ? <Text style={styles.errorText}>{server.error}</Text> : null}
                  <View style={styles.chips}>
                    <Pressable
                      onPress={() => serverAction(server.name, 'start')}
                      style={({ pressed }) => [styles.smallButton, pressed ? styles.pressed : null]}
                    >
                      <Text style={styles.smallButtonText}>{t('settings.connectors.start')}</Text>
                    </Pressable>
                    <Pressable
                      onPress={() => serverAction(server.name, 'stop')}
                      style={({ pressed }) => [styles.smallButton, pressed ? styles.pressed : null]}
                    >
                      <Text style={styles.smallButtonText}>{t('settings.connectors.stop')}</Text>
                    </Pressable>
                    <Pressable
                      onPress={() => serverAction(server.name, 'restart')}
                      style={({ pressed }) => [styles.smallButton, pressed ? styles.pressed : null]}
                    >
                      <Text style={styles.smallButtonText}>{t('settings.connectors.restart')}</Text>
                    </Pressable>
                  </View>
                </View>
              ))}

              <Text style={[styles.sectionTitle, styles.sectionGap]}>
                {t('settings.connectors.config')}
              </Text>
              {configPath ? <Text style={styles.muted}>{configPath}</Text> : null}
              <View style={styles.chips}>
                <Pressable
                  onPress={() => {
                    if (mcpMode === 'form') return;
                    const switched = switchToForm(configRaw);
                    if (!switched.ok) {
                      setMcpErrors(switched.errors);
                      return;
                    }
                    setMcpForm(switched.servers);
                    setMcpDocument(switched.document);
                    setMcpServersKey(switched.serversKey);
                    setMcpOriginalRaw(switched.raw);
                    setMcpErrors([]);
                    setMcpMode('form');
                  }}
                  accessibilityRole="button"
                  accessibilityState={{ selected: mcpMode === 'form' }}
                  style={({ pressed }) => [
                    styles.chip,
                    mcpMode === 'form' ? styles.chipActive : null,
                    pressed ? styles.pressed : null,
                  ]}
                  testID="settings-mcp-config-form"
                >
                  <Text style={[styles.chipText, mcpMode === 'form' ? styles.chipTextActive : null]}>
                    {t('settings.connectors.mode.form')}
                  </Text>
                </Pressable>
                <Pressable
                  onPress={() => {
                    if (mcpMode === 'edit') return;
                    const switched = switchToEdit({
                      mode: 'form',
                      form: mcpForm,
                      baseDocument: mcpDocument,
                      serversKey: mcpServersKey,
                      originalRaw: mcpOriginalRaw,
                    });
                    if (!switched.ok) {
                      setMcpErrors(switched.errors);
                      return;
                    }
                    setConfigRaw(switched.raw);
                    setMcpMode('edit');
                    setMcpErrors([]);
                  }}
                  accessibilityRole="button"
                  accessibilityState={{ selected: mcpMode === 'edit' }}
                  style={({ pressed }) => [
                    styles.chip,
                    mcpMode === 'edit' ? styles.chipActive : null,
                    pressed ? styles.pressed : null,
                  ]}
                  testID="settings-mcp-config-edit"
                >
                  <Text style={[styles.chipText, mcpMode === 'edit' ? styles.chipTextActive : null]}>
                    {t('settings.connectors.mode.edit')}
                  </Text>
                </Pressable>
              </View>
              <Text style={styles.muted}>
                {mcpMode === 'form'
                  ? t('settings.connectors.formHint')
                  : t('settings.connectors.editHint')}
              </Text>

              {mcpMode === 'form' ? (
                <>
                  {mcpForm.length === 0 ? (
                    <Text style={styles.muted}>{t('settings.connectors.empty')}</Text>
                  ) : null}
                  {mcpForm.map((server, index) => (
                    <View key={index} style={styles.card}>
                      <View style={styles.rowBetween}>
                        <Text style={styles.fieldLabel}>{t('settings.connectors.field.name')}</Text>
                        <Pressable
                          onPress={() =>
                            setMcpForm((current) => current.filter((_, at) => at !== index))
                          }
                          style={({ pressed }) => [styles.linkButton, pressed ? styles.pressed : null]}
                          testID={`mcp-server-remove-${index}`}
                        >
                          <Text style={[styles.link, styles.dangerText]}>
                            {t('settings.connectors.removeServer')}
                          </Text>
                        </Pressable>
                      </View>
                      <TextInput
                        value={server.name}
                        onChangeText={(value) => {
                          updateMcpServer(index, { name: value });
                          setMcpErrors([]);
                        }}
                        autoCapitalize="none"
                        autoCorrect={false}
                        style={styles.fieldInput}
                        testID={`mcp-server-name-${index}`}
                      />
                      <Text style={styles.fieldLabel}>{t('settings.connectors.field.command')}</Text>
                      <TextInput
                        value={server.command}
                        onChangeText={(value) => {
                          updateMcpServer(index, { command: value });
                          setMcpErrors([]);
                        }}
                        autoCapitalize="none"
                        autoCorrect={false}
                        style={styles.fieldInput}
                        testID={`mcp-server-command-${index}`}
                      />
                      <Text style={styles.fieldLabel}>{t('settings.connectors.field.args')}</Text>
                      <TextInput
                        value={server.args}
                        onChangeText={(value) => {
                          updateMcpServer(index, { args: value });
                          setMcpErrors([]);
                        }}
                        multiline
                        autoCapitalize="none"
                        autoCorrect={false}
                        style={styles.fieldMultiline}
                        testID={`mcp-server-args-${index}`}
                      />
                      <Text style={styles.fieldLabel}>{t('settings.connectors.field.env')}</Text>
                      <TextInput
                        value={server.env}
                        onChangeText={(value) => {
                          updateMcpServer(index, { env: value });
                          setMcpErrors([]);
                        }}
                        multiline
                        autoCapitalize="none"
                        autoCorrect={false}
                        style={styles.fieldMultiline}
                        testID={`mcp-server-env-${index}`}
                      />
                    </View>
                  ))}
                  <View style={styles.chips}>
                    <Pressable
                      onPress={() => {
                        setMcpForm((current) => [
                          ...current,
                          { name: '', command: '', args: '', env: '' },
                        ]);
                        setMcpErrors([]);
                      }}
                      style={({ pressed }) => [styles.smallButton, pressed ? styles.pressed : null]}
                      testID="settings-mcp-add-server"
                    >
                      <Text style={styles.smallButtonText}>
                        {t('settings.connectors.addServer')}
                      </Text>
                    </Pressable>
                  </View>
                </>
              ) : (
                <TextInput
                  value={configRaw}
                  onChangeText={(value) => {
                    setConfigRaw(value);
                    setMcpErrors([]);
                  }}
                  multiline
                  autoCapitalize="none"
                  autoCorrect={false}
                  style={styles.codeInput}
                  testID="settings-mcp-config"
                />
              )}

              <View style={styles.chips}>
                <Pressable
                  onPress={() => setMcpShowJson((open) => !open)}
                  accessibilityRole="button"
                  accessibilityState={{ expanded: mcpShowJson }}
                  style={({ pressed }) => [styles.smallButton, pressed ? styles.pressed : null]}
                  testID="settings-mcp-json-view"
                >
                  <Text style={styles.smallButtonText}>
                    {mcpShowJson
                      ? t('settings.connectors.hideJson')
                      : t('settings.connectors.viewJson')}
                  </Text>
                </Pressable>
              </View>
              {mcpShowJson ? (
                <TextInput
                  value={mcpPreview.ok ? mcpPreview.raw : ''}
                  editable={false}
                  multiline
                  style={styles.codeInput}
                  testID="settings-mcp-json-panel"
                />
              ) : null}

              {mcpErrors.length > 0 ? (
                <View style={styles.block} testID="settings-mcp-errors">
                  <Text style={styles.errorText}>{t('settings.connectors.error.title')}</Text>
                  {mcpErrors.map((error, index) => (
                    <Text key={`${error.field}-${index}`} style={styles.errorText}>
                      {mcpErrorText(error)}
                    </Text>
                  ))}
                </View>
              ) : null}

              <Pressable
                onPress={saveConfig}
                disabled={busy}
                style={({ pressed }) => [
                  styles.primaryButton,
                  busy ? styles.disabled : null,
                  pressed ? styles.pressed : null,
                ]}
              >
                <Text style={styles.primaryButtonText}>{t('settings.connectors.save')}</Text>
              </Pressable>
            </View>
          ) : null}

          {tab === 'import' && superAdminAllowed ? (
            <View style={styles.section}>
              <Text style={styles.sectionTitle}>{t('settings.import.status')}</Text>
              <Text style={styles.muted}>
                {status?.running
                  ? t('settings.import.running')
                  : `${t('settings.import.last')} · ${formatElapsed(status?.last_run_at)}`}
              </Text>
              {status?.counts ? (
                <Text style={styles.muted}>
                  {t('settings.import.counts', {
                    sessions: status.counts.sessions ?? 0,
                    messages: status.counts.messages ?? 0,
                  })}
                </Text>
              ) : null}
              <View style={styles.chips}>
                <Pressable
                  onPress={scanImport}
                  disabled={busy}
                  style={({ pressed }) => [
                    styles.smallButton,
                    busy ? styles.disabled : null,
                    pressed ? styles.pressed : null,
                  ]}
                >
                  <Text style={styles.smallButtonText}>{t('settings.import.scan')}</Text>
                </Pressable>
                <Pressable
                  onPress={startImport}
                  disabled={busy}
                  style={({ pressed }) => [
                    styles.smallButton,
                    busy ? styles.disabled : null,
                    pressed ? styles.pressed : null,
                  ]}
                >
                  <Text style={styles.smallButtonText}>{t('settings.import.start')}</Text>
                </Pressable>
              </View>
            </View>
          ) : null}

          {tab === 'identity' && superAdminAllowed ? (
            <View style={styles.section}>
              <Text style={styles.sectionTitle}>{t('settings.identity.files')}</Text>
              <Text style={styles.hintText}>{t('settings.identity.hint')}</Text>
              <View style={styles.chips}>
                {Object.keys(identityFiles).map((file) => {
                  const active = file === identityFile;
                  return (
                    <Pressable
                      key={file}
                      onPress={() => selectIdentityFile(file)}
                      style={({ pressed }) => [
                        styles.chip,
                        active ? styles.chipActive : null,
                        pressed ? styles.pressed : null,
                      ]}
                    >
                      <Text style={[styles.chipText, active ? styles.chipTextActive : null]}>{file}</Text>
                    </Pressable>
                  );
                })}
              </View>
              <TextInput
                value={identityDraft}
                onChangeText={setIdentityDraft}
                multiline
                autoCapitalize="none"
                autoCorrect={false}
                style={styles.codeInput}
                testID="settings-identity-editor"
              />
              <Pressable
                onPress={saveIdentity}
                disabled={busy}
                style={({ pressed }) => [
                  styles.primaryButton,
                  busy ? styles.disabled : null,
                  pressed ? styles.pressed : null,
                ]}
              >
                <Text style={styles.primaryButtonText}>{t('settings.identity.save')}</Text>
              </Pressable>
              <Pressable
                onPress={confirmClearIdentity}
                disabled={busy}
                accessibilityRole="button"
                style={({ pressed }) => [
                  styles.smallButton,
                  styles.dangerButton,
                  busy ? styles.disabled : null,
                  pressed ? styles.pressed : null,
                ]}
                testID="settings-identity-clear"
              >
                <Text style={[styles.smallButtonText, styles.dangerText]}>
                  {t('settings.danger.identityClear')}
                </Text>
              </Pressable>
            </View>
          ) : null}

          {/* T801 — 配对管理（contract §49）。整个 tab 只在 host / admin 时存在，
              所以这里不需要「无权」空态；403 仍是兜底（降级在下一帧生效）。 */}
          {tab === 'pairing' ? (
            <View style={styles.section} testID="settings-pairing">
              <View style={styles.rowBetween}>
                <Text style={styles.sectionTitle}>{t('settings.pairing.title')}</Text>
                <Pressable
                  onPress={() => {
                    setPairingPollRetries(0);
                    void loadPairings();
                  }}
                  disabled={pairingLoading}
                  accessibilityRole="button"
                  style={({ pressed }) => [styles.linkButton, pressed ? styles.pressed : null]}
                  testID="settings-pairing-refresh"
                >
                  <Text style={styles.link}>{t('settings.pairing.refresh')}</Text>
                </Pressable>
              </View>

              {pairingLoading ? (
                <Text style={styles.muted} testID="settings-pairing-loading">
                  {t('settings.pairing.loading')}
                </Text>
              ) : null}

              {pairingError ? (
                <Text style={styles.errorText} testID="settings-pairing-error">
                  {pairingError}
                </Text>
              ) : null}

              {roster ? (
                <View style={styles.card} testID="settings-pairing-status">
                  <View style={styles.infoRow}>
                    <Text style={styles.muted}>{t('settings.pairing.relay')}</Text>
                    <Text style={styles.infoValue} testID="settings-pairing-relay">
                      {!roster.enabled
                        ? t('settings.pairing.disabled')
                        : roster.connected
                          ? t('settings.pairing.connected')
                          : t('settings.pairing.disconnected')}
                    </Text>
                  </View>
                  <View style={styles.infoRow}>
                    <Text style={styles.muted}>{t('settings.pairing.liveCodes')}</Text>
                    <Text style={styles.infoValue} testID="settings-pairing-count">
                      {t('settings.pairing.liveCodesValue', { n: liveCodeCount(roster) })}
                    </Text>
                  </View>
                </View>
              ) : null}

              <Text style={styles.warnNote} testID="settings-pairing-warning">
                {t('settings.pairing.warning')}
              </Text>
              <Text style={styles.noteText}>{t('settings.pairing.deviceHint')}</Text>

              {/* T826 — 「让别人连这台」：一张 10 分钟、一码一用的码，配二维码。
                  和下面的「生成配对码」是两个不同的承诺（那张不限时、可复用），
                  所以是两个入口、两张卡，不合并。 */}
              <View style={styles.card} testID="settings-pairing-qr-entry">
                <Text style={styles.cardTitle}>{t('settings.pairing.showQr')}</Text>
                <Text style={styles.muted}>{t('settings.pairing.showQrHint')}</Text>
                <Pressable
                  onPress={createPairQr}
                  disabled={busy || !canCreateCode}
                  accessibilityRole="button"
                  accessibilityLabel={t('settings.pairing.showQr')}
                  style={({ pressed }) => [
                    styles.primaryButton,
                    busy || !canCreateCode ? styles.disabled : null,
                    pressed ? styles.pressed : null,
                  ]}
                  testID="settings-pairing-show-qr"
                >
                  <Text style={styles.primaryButtonText}>{t('settings.pairing.showQr')}</Text>
                </Pressable>
              </View>

              {/* 这张卡里的明文码与二维码只显示一次（§49.1）：不写 storage、
                  不进 store、不打日志；离开这一页即从 state 消失。 */}
              {pairQr ? (
                <View style={styles.card} testID="settings-pairing-qr-card">
                  <Text style={styles.cardTitle}>{t('settings.pairing.qrTitle')}</Text>
                  {pairQrExpired ? (
                    <Text style={styles.errorText} testID="settings-pairing-qr-expired">
                      {t('settings.pairing.qrExpired')}
                    </Text>
                  ) : pairQrLink ? (
                    <View style={styles.qrWrap}>
                      <QrCode
                        value={pairQrLink}
                        size={220}
                        accessibilityLabel={t('settings.pairing.qrTitle')}
                        testID="settings-pairing-qr"
                      />
                    </View>
                  ) : (
                    <Text style={styles.noteText} testID="settings-pairing-qr-missing">
                      {pairQrMissingCopy}
                    </Text>
                  )}

                  {!pairQrExpired && pairQrLeft !== null ? (
                    <Text style={styles.cardTitle} testID="settings-pairing-qr-countdown">
                      {t('settings.pairing.qrCountdown', { time: countdownText(pairQrLeft) })}
                    </Text>
                  ) : null}

                  {!pairQrExpired ? (
                    <>
                      <Text
                        selectable
                        style={styles.pairingCode}
                        testID="settings-pairing-qr-code"
                      >
                        {formatPairCode(pairQr.code)}
                      </Text>
                      <Text style={styles.noteText}>{t('settings.pairing.qrSingleUse')}</Text>
                    </>
                  ) : (
                    <Pressable
                      onPress={createPairQr}
                      disabled={busy || !canCreateCode}
                      accessibilityRole="button"
                      style={({ pressed }) => [
                        styles.smallButton,
                        busy || !canCreateCode ? styles.disabled : null,
                        pressed ? styles.pressed : null,
                      ]}
                      testID="settings-pairing-qr-again"
                    >
                      <Text style={styles.smallButtonText}>{t('settings.pairing.qrAgain')}</Text>
                    </Pressable>
                  )}
                </View>
              ) : null}

              <Pressable
                onPress={createCode}
                disabled={busy || !canCreateCode}
                accessibilityRole="button"
                style={({ pressed }) => [
                  styles.primaryButton,
                  busy || !canCreateCode ? styles.disabled : null,
                  pressed ? styles.pressed : null,
                ]}
                testID="settings-pairing-generate"
              >
                <Text style={styles.primaryButtonText}>{t('settings.pairing.generate')}</Text>
              </Pressable>

              {/* 明文码只在这里出现一次（§49.1）；它不写 storage，离开即消失。 */}
              {generatedCode ? (
                <View style={styles.card} testID="settings-pairing-generated">
                  <Text style={styles.cardTitle}>{t('settings.pairing.generated')}</Text>
                  <Text selectable style={styles.pairingCode} testID="settings-pairing-code">
                    {generatedCode.code}
                  </Text>
                  <Text style={styles.noteText}>{t('settings.pairing.generatedHint')}</Text>
                </View>
              ) : null}

              {roster && roster.rows.length === 0 && !pairingLoading ? (
                <View style={styles.block} testID="settings-pairing-empty">
                  <Text style={styles.cardTitle}>{t('settings.pairing.empty')}</Text>
                  <Text style={styles.muted}>{t('settings.pairing.emptyHint')}</Text>
                </View>
              ) : null}

              {(roster?.rows ?? []).map((row) => {
                const revoked = row.revokedAt !== null;
                return (
                  <View
                    // The row key is the stable uuid; the pair response's digest
                    // field never reaches this list (§49.2 / T866).
                    key={row.pairingId}
                    style={styles.card}
                    testID={`settings-pairing-row-${row.pairingId}`}
                  >
                    <View style={styles.rowBetween}>
                      <Text style={styles.cardTitle}>{rowLabel(row)}</Text>
                      {revoked ? (
                        <Text style={styles.muted}>{t('settings.pairing.revoked')}</Text>
                      ) : null}
                    </View>
                    <Text style={styles.muted}>
                      {t('settings.pairing.created', { when: formatElapsed(row.createdAt) })}
                    </Text>
                    <Text style={styles.muted}>
                      {row.expiresAt
                        ? t('settings.pairing.expires', { when: formatStamp(row.expiresAt) })
                        : t('settings.pairing.neverExpires')}
                    </Text>
                    {revoked ? null : renaming?.pairingId === row.pairingId ? (
                      <View style={styles.chips}>
                        <TextInput
                          value={renaming.draft}
                          onChangeText={(text) =>
                            setRenaming((current) =>
                              current && current.pairingId === row.pairingId
                                ? { ...current, draft: text.slice(0, 64) }
                                : current,
                            )
                          }
                          maxLength={64}
                          autoCapitalize="none"
                          accessibilityLabel={t('settings.pairing.renameLabel')}
                          placeholder={t('settings.pairing.renameLabel')}
                          placeholderTextColor={colors.faint}
                          style={styles.renameInput}
                          testID="settings-pairing-rename-input"
                        />
                        <Pressable
                          onPress={() => saveRename(row)}
                          disabled={busy}
                          accessibilityRole="button"
                          style={({ pressed }) => [
                            styles.smallButton,
                            busy ? styles.disabled : null,
                            pressed ? styles.pressed : null,
                          ]}
                          testID="settings-pairing-rename-save"
                        >
                          <Text style={styles.smallButtonText}>{t('settings.pairing.save')}</Text>
                        </Pressable>
                        <Pressable
                          onPress={() => setRenaming(null)}
                          accessibilityRole="button"
                          style={({ pressed }) => [
                            styles.smallButton,
                            pressed ? styles.pressed : null,
                          ]}
                          testID="settings-pairing-rename-cancel"
                        >
                          <Text style={styles.smallButtonText}>{t('settings.pairing.cancel')}</Text>
                        </Pressable>
                      </View>
                    ) : (
                      <View style={styles.chips}>
                        <Pressable
                          onPress={() =>
                            setRenaming({ pairingId: row.pairingId, draft: row.label })
                          }
                          accessibilityRole="button"
                          style={({ pressed }) => [
                            styles.smallButton,
                            pressed ? styles.pressed : null,
                          ]}
                          testID="settings-pairing-rename"
                        >
                          <Text style={styles.smallButtonText}>{t('settings.pairing.rename')}</Text>
                        </Pressable>
                        <Pressable
                          onPress={() => revokeCode(row)}
                          disabled={busy}
                          accessibilityRole="button"
                          style={({ pressed }) => [
                            styles.smallButton,
                            styles.dangerButton,
                            busy ? styles.disabled : null,
                            pressed ? styles.pressed : null,
                          ]}
                          testID="settings-pairing-revoke"
                        >
                          <Text style={[styles.smallButtonText, styles.dangerText]}>
                            {t('settings.pairing.revoke')}
                          </Text>
                        </Pressable>
                      </View>
                    )}
                  </View>
                );
              })}

              <View style={styles.dangerBlock} testID="settings-pairing-danger">
                <Text style={styles.dangerTitle}>{t('settings.pairing.danger')}</Text>
                <Text style={styles.hintText}>{t('settings.pairing.dangerHint')}</Text>
                <View style={styles.chips}>
                  <Pressable
                    onPress={confirmRevokeAll}
                    disabled={busy}
                    accessibilityRole="button"
                    style={({ pressed }) => [
                      styles.smallButton,
                      busy ? styles.disabled : null,
                      pressed ? styles.pressed : null,
                    ]}
                    testID="settings-pairing-revoke-all"
                  >
                    <Text style={styles.smallButtonText}>{t('settings.pairing.revokeAll')}</Text>
                  </Pressable>
                  <Pressable
                    onPress={confirmRotate}
                    disabled={busy}
                    accessibilityRole="button"
                    style={({ pressed }) => [
                      styles.smallButton,
                      styles.dangerButton,
                      busy ? styles.disabled : null,
                      pressed ? styles.pressed : null,
                    ]}
                    testID="settings-pairing-rotate"
                  >
                    <Text style={[styles.smallButtonText, styles.dangerText]}>
                      {t('settings.pairing.rotate')}
                    </Text>
                  </Pressable>
                </View>
              </View>
            </View>
          ) : null}

          {tab === 'service' ? (
            <View style={styles.section}>
              {/* T757 — 关于：本机这个包是「哪一次构建」。build 号来自产物
                  Info.plist（构建时注入），commit 是打包时的 HEAD。没有经过
                  scripts/ios-build-stamp.sh 的包没有自己的号，这里显示
                  「未标注 / 未知」，而不是继承上一个包的号（T1199）。它和下面的
                  daemon 版本是两件不同的事，所以各占一行，标签也不同。 */}
              <Text style={styles.sectionTitle}>{t('settings.about.title')}</Text>
              <View style={styles.infoRow}>
                <Text style={styles.muted}>{t('settings.about.appLabel')}</Text>
                <Text style={styles.infoValue} numberOfLines={1} testID="settings-about-build">
                  {t(
                    'settings.about.buildLine',
                    aboutFacts(BUILD_INFO, {
                      unstamped: t('settings.about.unstamped'),
                      unknown: t('settings.about.unknown'),
                    }),
                  )}
                </Text>
              </View>

              <Text style={[styles.sectionTitle, styles.sectionGap]}>
                {t('settings.service.info')}
              </Text>
              <View style={styles.infoRow}>
                <Text style={styles.muted}>{t('settings.service.name')}</Text>
                <Text style={styles.infoValue}>{state.hello?.name ?? '—'}</Text>
              </View>
              <View style={styles.infoRow}>
                <Text style={styles.muted}>{t('settings.service.version')}</Text>
                <Text style={styles.infoValue} testID="settings-daemon-version">
                  {state.hello?.version ?? '—'}
                </Text>
              </View>
              <View style={styles.infoRow}>
                <Text style={styles.muted}>{t('settings.service.workspace')}</Text>
                <Text style={styles.infoValue} numberOfLines={1}>
                  {state.hello?.workspace ?? '—'}
                </Text>
              </View>
              <View style={styles.infoRow}>
                <Text style={styles.muted}>{t('settings.service.address')}</Text>
                <Text style={styles.infoValue} numberOfLines={1}>
                  {address}
                </Text>
              </View>

              {/* T823 — token usage (project / agent / code / user), token
                  counts only; an old daemon without `usage.stats` shows the
                  "not supported" line instead of a blank block. */}
              <UsageStatsBlock request={request} capabilities={capabilities} />

              {/* T761 — 配对：整页唯一的配对入口（原来只在左栏卡片里，和 tab 口径
                  不一致）。仍走 App.tsx 的地址簿 / 配对码流程。 */}
              <Pressable
                onPress={onOpenPairing}
                accessibilityRole="button"
                accessibilityLabel={t('settings.quick.pairing')}
                accessibilityHint={t('settings.quick.pairingHint')}
                style={({ pressed }) => [styles.linkRow, pressed ? styles.pressed : null]}
                testID="settings-pairing-row"
              >
                <Text style={styles.cardTitle}>{t('settings.quick.pairing')}</Text>
                <Text style={styles.muted}>{t('settings.quick.pairingHint')}</Text>
                <Text style={styles.link}>{'›'}</Text>
              </Pressable>

              {/* T761 — 危险 / 低频操作集中：清缓存、重启服务、断开连接。全部走
                  confirmDanger（一个 Alert.alert，destructive，文案写清后果）。 */}
              <View style={styles.dangerBlock} testID="settings-danger">
                <Text style={styles.dangerTitle}>{t('settings.service.danger')}</Text>
                <Text style={styles.hintText}>{t('settings.service.dangerHint')}</Text>
                <View style={styles.chips}>
                  <Pressable
                    onPress={confirmCacheSweep}
                    disabled={busy}
                    accessibilityRole="button"
                    style={({ pressed }) => [
                      styles.smallButton,
                      busy ? styles.disabled : null,
                      pressed ? styles.pressed : null,
                    ]}
                    testID="settings-cache-clear"
                  >
                    <Text style={styles.smallButtonText}>{t('settings.danger.cacheClear')}</Text>
                  </Pressable>
                  {superAdminAllowed ? (
                    <Pressable
                      onPress={confirmRestart}
                      disabled={busy}
                      accessibilityRole="button"
                      style={({ pressed }) => [
                        styles.smallButton,
                        busy ? styles.disabled : null,
                        pressed ? styles.pressed : null,
                      ]}
                      testID="settings-service-restart"
                    >
                      <Text style={styles.smallButtonText}>{t('settings.service.restart')}</Text>
                    </Pressable>
                  ) : null}
                  <Pressable
                    onPress={confirmDisconnect}
                    accessibilityRole="button"
                    style={({ pressed }) => [
                      styles.smallButton,
                      styles.dangerButton,
                      pressed ? styles.pressed : null,
                    ]}
                  >
                    <Text style={[styles.smallButtonText, styles.dangerText]}>
                      {t('settings.service.disconnect')}
                    </Text>
                  </Pressable>
                </View>
              </View>
            </View>
          ) : null}
        </ScrollView>
      </View>
    </View>
  );
}

const makeStyles = (colors: Palette) =>
  StyleSheet.create({
    root: { flex: 1, backgroundColor: colors.bg },
    header: {
      flexDirection: 'row',
      alignItems: 'center',
      paddingTop: 6,
      paddingHorizontal: spacing.sm,
      paddingBottom: 8,
      gap: 8,
    },
    back: {
      width: 44,
      height: 44,
      alignItems: 'center',
      justifyContent: 'center',
      borderRadius: radius.md,
    },
    backGlyph: { color: colors.text, fontSize: 30, lineHeight: 34 },
    headerCopy: { flex: 1, minWidth: 0 },
    title: { color: colors.text, fontSize: 17, fontWeight: '700' },
    subtitle: { marginTop: 1, color: colors.muted, fontSize: 11.5 },
    pressed: { opacity: 0.6 },
    /* T761 — 左栏已删除：内容区独享整宽（390pt 屏上多出 96pt，长说明不再折成
       三行）。 */
    content: { flex: 1, minWidth: 0 },
    tabsBar: { flexGrow: 0, flexShrink: 0, paddingTop: 2, paddingBottom: 6 },
    tabs: {
      flexDirection: 'row',
      flexWrap: 'wrap',
      alignItems: 'center',
      gap: 8,
      paddingHorizontal: spacing.md,
    },
    tab: {
      paddingHorizontal: 14,
      height: 34,
      justifyContent: 'center',
      borderRadius: radius.pill,
      backgroundColor: colors.surface,
      borderWidth: 1,
      borderColor: colors.line,
    },
    tabActive: { backgroundColor: colors.selected, borderColor: colors.indigo },
    tabText: { color: colors.muted, fontSize: 13, fontWeight: '600' },
    tabTextActive: { color: colors.text },
    body: { flex: 1, paddingHorizontal: spacing.md },
    section: { paddingTop: 10, gap: 10 },
    block: { gap: 8 },
    sectionTitle: { color: colors.text, fontSize: 14, fontWeight: '700' },
    sectionGap: { marginTop: 14 },
    muted: { color: colors.muted, fontSize: 13 },
    /* T761 — 一行摘要 + 默认折叠的 ⓘ。 */
    hintBlock: { gap: 6 },
    hintRow: { flexDirection: 'row', alignItems: 'flex-start', gap: 6 },
    hintText: { flex: 1, color: colors.muted, fontSize: 12.5, lineHeight: 17 },
    infoButton: { width: 28, height: 22, alignItems: 'center', justifyContent: 'center' },
    infoGlyph: { color: colors.indigoText, fontSize: 14 },
    detailsText: { color: colors.muted, fontSize: 12, lineHeight: 17 },
    noteText: { color: colors.muted, fontSize: 12 },
    rowBetween: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 8 },
    chips: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
    chip: {
      paddingHorizontal: 12,
      height: 36,
      justifyContent: 'center',
      borderRadius: radius.md,
      backgroundColor: colors.surface,
      borderWidth: 1,
      borderColor: colors.line,
    },
    chipActive: { backgroundColor: colors.selected, borderColor: colors.indigo },
    chipText: { color: colors.muted, fontSize: 13 },
    chipTextActive: { color: colors.text },
    /* T665 — 本地保留期：数字框 + 「个月」 + 永久保留开关（一行，窄屏可折行）。 */
    retentionRow: { flexDirection: 'row', alignItems: 'center', flexWrap: 'wrap', gap: 8 },
    monthInput: {
      minWidth: 72,
      height: 36,
      paddingHorizontal: 10,
      textAlign: 'center',
      color: colors.text,
      fontSize: 14,
      borderRadius: radius.md,
      backgroundColor: colors.surface,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: colors.line,
    },
    card: {
      padding: 12,
      gap: 8,
      borderRadius: radius.md,
      backgroundColor: colors.surface,
      borderWidth: 1,
      borderColor: colors.line,
    },
    cardTitle: { color: colors.text, fontSize: 14, fontWeight: '600' },
    /* T761 — 配对入口：整行可点（>= 44pt），值在右。 */
    linkRow: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      gap: 8,
      minHeight: 44,
      paddingVertical: 4,
    },
    /* T761 — 危险操作块：红框，和普通设置项分开。 */
    dangerBlock: {
      marginTop: 14,
      padding: 12,
      gap: 8,
      borderRadius: radius.md,
      backgroundColor: colors.surface,
      borderWidth: 1,
      borderColor: colors.error,
    },
    dangerTitle: { color: colors.error, fontSize: 13, fontWeight: '700' },
    smallButton: {
      paddingHorizontal: 12,
      height: 34,
      justifyContent: 'center',
      borderRadius: radius.md,
      backgroundColor: colors.surface,
      borderWidth: 1,
      borderColor: colors.lineStrong,
    },
    smallButtonText: { color: colors.text, fontSize: 13 },
    dangerButton: { borderColor: colors.error },
    dangerText: { color: colors.error },
    primaryButton: {
      height: 44,
      alignItems: 'center',
      justifyContent: 'center',
      borderRadius: radius.md,
      backgroundColor: colors.primary,
    },
    primaryButtonText: { color: colors.onPrimary, fontSize: 14, fontWeight: '700' },
    disabled: { opacity: 0.45 },
    linkButton: { paddingVertical: 4 },
    link: { color: colors.indigoText, fontSize: 13 },
    codeInput: {
      minHeight: 180,
      // Long identity files used to grow the editor until 保存 fell off the
      // screen; cap it and let the text scroll inside (QA 2026-12-10, P1).
      maxHeight: 320,
      padding: 10,
      color: colors.text,
      fontFamily: mono,
      fontSize: 12,
      textAlignVertical: 'top',
      borderRadius: radius.md,
      backgroundColor: colors.codeBg,
      borderWidth: 1,
      borderColor: colors.line,
    },
    /* T778 — MCP form rows: one input per field, same shape as the rename box. */
    fieldLabel: { color: colors.text, fontSize: 12, fontWeight: '600' },
    fieldInput: {
      minHeight: 36,
      paddingHorizontal: 10,
      paddingVertical: 6,
      color: colors.text,
      fontSize: 13,
      borderRadius: radius.md,
      backgroundColor: colors.codeBg,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: colors.line,
    },
    fieldMultiline: {
      minHeight: 64,
      maxHeight: 160,
      padding: 10,
      color: colors.text,
      fontFamily: mono,
      fontSize: 12,
      textAlignVertical: 'top',
      borderRadius: radius.md,
      backgroundColor: colors.codeBg,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: colors.line,
    },
    /* T801 — 明文码：等宽、大字号、可长按选择（只显示一次）。 */
    pairingCode: {
      color: colors.text,
      fontFamily: mono,
      fontSize: 22,
      fontWeight: '700',
      letterSpacing: 1,
      paddingVertical: 4,
    },
    /* T826 — 二维码：白底居中。背景由 QrCode 自己保证（黑码白底，不跟主题），
       这里只负责留白与居中对齐，扫码时才不会被卡片边框挤到取景框外。 */
    qrWrap: {
      alignItems: 'center',
      justifyContent: 'center',
      paddingVertical: spacing.md,
    },
    /* 行内改名输入框：和数字框同高，宽度吃掉剩余空间。 */
    renameInput: {
      flexGrow: 1,
      flexShrink: 1,
      minWidth: 120,
      height: 34,
      paddingHorizontal: 10,
      color: colors.text,
      fontSize: 13,
      borderRadius: radius.md,
      backgroundColor: colors.surface,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: colors.line,
    },
    notice: { marginTop: 8, fontSize: 13 },
    noticeOk: { color: colors.mint },
    noticeError: { color: colors.error },
    /* A stored-value diagnostic (not a refusal, not a failure). */
    warnNote: { color: colors.warn, fontSize: 12 },
    errorText: { color: colors.error, fontSize: 12 },
    infoRow: { flexDirection: 'row', justifyContent: 'space-between', gap: 12, paddingVertical: 2 },
    infoValue: { flex: 1, color: colors.text, fontSize: 13, textAlign: 'right' },
  });
