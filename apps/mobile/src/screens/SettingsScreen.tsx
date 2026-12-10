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

import { formatElapsed } from '../format/time';
import { t } from '../i18n';
import { setLangChoice, type LangChoice } from '../lang/runtime';
import { useLang, useLangChoice } from '../lang/useLang';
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

type Tab = 'appearance' | 'connectors' | 'import' | 'identity' | 'service';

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
  { key: 'connectors', labelKey: 'settings.tab.connectors' },
  { key: 'import', labelKey: 'settings.tab.import' },
  { key: 'identity', labelKey: 'settings.tab.identity' },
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
  return choice === 'zh' ? '中文' : 'English';
}

/**
 * The console's Settings dialog, on the phone.
 *
 * 用户要求（2026-12-10）：「多端设置功能要统一，现在APP都没有这些功能」。与 Web /
 * 桌面同一套分区（外观 / 连接器 / 导入 / 身份 / 服务），同一组 daemon 接口：
 * `/api/mcp/*`、`/api/import/opencode*`、`/api/identity`、`/api/service/restart`。
 * 只做客户端侧渲染，服务端没有为手机新增任何路由。
 *
 * 可达性（QA 2026-12-10, P3）：本页**只在已连接时可达**——入口是 `ConnectionBar`
 * 的 ⚙，而 `ConnectionBar` 只在 `screen.name !== 'connect'` 时渲染（App.tsx），
 * 且 `config === null` 会被 App.tsx 的 effect 打回连接页。因此这里不写「未连接
 * daemon」的降级 UI（那是不可达分支）；`api` 为空的唯一后果是 `request()` 抛错，
 * 走 notice 显示，不需要第二个空态。若将来加了「断开后仍可进设置」的入口，再把
 * 降级态加回来。
 */
export function SettingsScreen({ onBack, address }: { onBack: () => void; address: string }) {
  const { api, state, disconnect } = useStore();
  const { colors, pref, setPref } = useTheme();
  const langChoice = useLangChoice();
  const styles = useThemedStyles(makeStyles);
  const insets = useSafeAreaInsets();
  // Copy: the whole screen re-renders when the language flips.
  useLang();

  const [tab, setTab] = useState<Tab>('appearance');
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<{ ok: boolean; text: string } | null>(null);

  // A notice belongs to the section that produced it *and* to the copy that was
  // on screen at that moment. Switching section or language must drop it —
  // otherwise "扫描到 1059 会话" hangs over the identity tab, and a Chinese
  // "已保存" shows up in the English UI (QA 2026-12-10, P2).
  useEffect(() => {
    setNotice(null);
  }, [tab, langChoice]);

  const request = useCallback(
    async (method: string, path: string, body?: unknown): Promise<unknown> => {
      if (!api) throw new Error(t('settings.notConnected'));
      return api.transport.request<unknown>(method, path, body);
    },
    [api],
  );

  const run = useCallback(async (task: () => Promise<void>) => {
    setBusy(true);
    setNotice(null);
    try {
      await task();
    } catch (error) {
      setNotice({ ok: false, text: error instanceof Error ? error.message : String(error) });
    } finally {
      setBusy(false);
    }
  }, []);

  // ------------------------------------------------------------- connectors
  const [servers, setServers] = useState<McpServer[]>([]);
  const [configPath, setConfigPath] = useState('');
  const [configRaw, setConfigRaw] = useState('');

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
    setConfigRaw(raw.raw ?? '');
  }, [request]);

  const saveConfig = () =>
    run(async () => {
      await request('PUT', '/api/mcp/config', { raw: configRaw });
      await request('POST', '/api/mcp/reload');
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

  const loadIdentity = useCallback(async () => {
    const raw = (await request('GET', '/api/identity')) as {
      files?: Record<string, string>;
    };
    const files = raw.files ?? {};
    setIdentityFiles(files);
    setIdentityDraft(files[identityFile] ?? '');
  }, [identityFile, request]);

  const saveIdentity = () =>
    run(async () => {
      await request('PUT', '/api/identity', { file: identityFile, content: identityDraft });
      await loadIdentity();
      setNotice({ ok: true, text: t('settings.connectors.saved') });
    });

  // Load the active tab's data (the console dialog does the same on mount).
  useEffect(() => {
    if (!api) return;
    if (tab === 'connectors') {
      void loadServers().catch(() => undefined);
      void loadConfig().catch(() => undefined);
    } else if (tab === 'import') {
      void loadStatus().catch(() => undefined);
    } else if (tab === 'identity') {
      void loadIdentity().catch(() => undefined);
    }
  }, [tab, api, loadServers, loadConfig, loadStatus, loadIdentity]);

  const confirmRestart = () =>
    Alert.alert(t('settings.service.restart'), t('settings.service.restartMessage'), [
      { text: t('action.cancel'), style: 'cancel' },
      {
        text: t('action.confirm'),
        onPress: () =>
          void run(async () => {
            await request('POST', '/api/service/restart', { wait: false });
            setNotice({ ok: true, text: t('settings.service.restart') });
          }),
      },
    ]);

  const confirmDisconnect = () =>
    Alert.alert(t('settings.service.disconnect'), t('settings.service.disconnectMessage'), [
      { text: t('action.cancel'), style: 'cancel' },
      {
        text: t('action.confirm'),
        style: 'destructive',
        onPress: () => {
          onBack();
          disconnect();
        },
      },
    ]);

  return (
    <View style={styles.root} testID="settings-screen">
      <View style={styles.header}>
        <Pressable
          onPress={onBack}
          accessibilityRole="button"
          accessibilityLabel={t('settings.back')}
          style={({ pressed }) => [styles.back, pressed ? styles.pressed : null]}
        >
          <Text style={styles.backGlyph}>‹</Text>
        </Pressable>
        <Text style={styles.title}>{t('settings.title')}</Text>
        {busy ? <ActivityIndicator color={colors.muted} size="small" /> : <View style={styles.back} />}
      </View>

      {/* Section strip. It *wraps* instead of scrolling sideways: in English
          the five labels are 456pt wide, so a horizontal ScrollView hid
          `Service` past 390pt with no affordance (QA 2026-12-10, P3). Wrapping
          keeps every section on screen; Chinese still fits on one 302pt row,
          so the layout is unchanged there. A plain View has `flexGrow: 0`, so
          it can never eat the body's height again (QA P1). */}
      <View style={styles.tabsBar} testID="settings-tabs">
        <View style={styles.tabs}>
          {TABS.map((item) => {
            const active = item.key === tab;
            return (
              <Pressable
                key={item.key}
                onPress={() => setTab(item.key)}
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

        {tab === 'appearance' ? (
          <View style={styles.section}>
            <Text style={styles.sectionTitle}>{t('settings.appearance.theme')}</Text>
            <View style={styles.chips}>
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

            <Text style={[styles.sectionTitle, styles.sectionGap]}>
              {t('settings.appearance.language')}
            </Text>
            <View style={styles.chips}>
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
            <TextInput
              value={configRaw}
              onChangeText={setConfigRaw}
              multiline
              autoCapitalize="none"
              autoCorrect={false}
              style={styles.codeInput}
              testID="settings-mcp-config"
            />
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

        {tab === 'import' ? (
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

        {tab === 'identity' ? (
          <View style={styles.section}>
            <Text style={styles.sectionTitle}>{t('settings.identity.files')}</Text>
            <View style={styles.chips}>
              {Object.keys(identityFiles).map((file) => {
                const active = file === identityFile;
                return (
                  <Pressable
                    key={file}
                    onPress={() => {
                      setIdentityFile(file);
                      setIdentityDraft(identityFiles[file] ?? '');
                    }}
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
          </View>
        ) : null}

        {tab === 'service' ? (
          <View style={styles.section}>
            <Text style={styles.sectionTitle}>{t('settings.service.info')}</Text>
            <View style={styles.infoRow}>
              <Text style={styles.muted}>{t('settings.service.name')}</Text>
              <Text style={styles.infoValue}>{state.hello?.name ?? '—'}</Text>
            </View>
            <View style={styles.infoRow}>
              <Text style={styles.muted}>{t('settings.service.version')}</Text>
              <Text style={styles.infoValue}>{state.hello?.version ?? '—'}</Text>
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

            <View style={styles.chips}>
              <Pressable
                onPress={confirmRestart}
                disabled={busy}
                style={({ pressed }) => [
                  styles.smallButton,
                  busy ? styles.disabled : null,
                  pressed ? styles.pressed : null,
                ]}
              >
                <Text style={styles.smallButtonText}>{t('settings.service.restart')}</Text>
              </Pressable>
              <Pressable
                onPress={confirmDisconnect}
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
        ) : null}
      </ScrollView>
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
    title: { flex: 1, color: colors.text, fontSize: 17, fontWeight: '700' },
    pressed: { opacity: 0.6 },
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
    sectionTitle: { color: colors.text, fontSize: 14, fontWeight: '700' },
    sectionGap: { marginTop: 14 },
    muted: { color: colors.muted, fontSize: 13 },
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
    card: {
      padding: 12,
      gap: 8,
      borderRadius: radius.md,
      backgroundColor: colors.surface,
      borderWidth: 1,
      borderColor: colors.line,
    },
    cardTitle: { color: colors.text, fontSize: 14, fontWeight: '600' },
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
    notice: { marginTop: 8, fontSize: 13 },
    noticeOk: { color: colors.mint },
    noticeError: { color: colors.error },
    errorText: { color: colors.error, fontSize: 12 },
    infoRow: { flexDirection: 'row', justifyContent: 'space-between', gap: 12, paddingVertical: 2 },
    infoValue: { flex: 1, color: colors.text, fontSize: 13, textAlign: 'right' },
  });
