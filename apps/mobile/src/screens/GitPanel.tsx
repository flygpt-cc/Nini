/**
 * Git panel (phone, T755) — 只读 + 暂存 / 取消暂存 / 丢弃。
 *
 * 交互基准：
 *
 *   * 入口在对话页现有的工具面板体系里（与 文件 / 终端 同一排），**只有**
 *     探测回答「这是仓库根目录」才出现；探测失败 / 非仓库 / 老 daemon（404）
 *     一律没有入口，绝不给一个空面板。
 *   * 列表分三段：已暂存 / 未暂存 / 未跟踪；点一行单指打开操作单，点「查看
 *     Diff」进入全屏预览（200 KiB / 3000 行封顶，超限明确标注「已截断」）。
 *   * stage / unstage / discard 的请求由 `git/panel.ts` 构造（与 web 同一份
 *     body / 路径）；`discard` 在模块里就要求「已确认」标记，所以**没有经过二次
 *     确认的丢弃根本构造不出请求**。
 *   * 所有可点区域 ≥ `GIT_TOUCH`（44pt）；网络失败给可读文案 + 重试。
 */

import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  ActivityIndicator,
  Alert,
  Modal,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  View,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import type { NiniClient } from '@nini/sdk-ts';

import { t } from '../i18n';
import { useLang } from '../lang/useLang';
import { Toast } from '../components/Toast';
import {
  GIT_DIFF_MAX_BYTES,
  GIT_DIFF_MAX_LINES,
  GIT_GROUP_ORDER,
  GIT_TOUCH,
  changeBadge,
  diffRequest,
  gitEntryVisible,
  gitErrorText,
  groupChanges,
  parseGitProbe,
  parseGitStatus,
  probeRequest,
  statusRequest,
  truncateDiff,
  writeRequest,
  type GitChange,
  type GitChangeGroup,
  type GitStatus,
  type GitWriteIntent,
  type TruncatedDiff,
} from '../git/panel';
import { mono, radius, spacing, useTheme, useThemedStyles, type Palette } from '../theme';

export interface GitPanelProps {
  visible: boolean;
  /** 面板属于这个会话：请求一律带 `?session=`（与 web 一致）。 */
  sessionId: string;
  client: NiniClient | null;
  onClose(): void;
}

const GROUP_LABEL: Record<GitChangeGroup, string> = {
  staged: 'git.group.staged',
  unstaged: 'git.group.unstaged',
  untracked: 'git.group.untracked',
};

const GROUP_BADGE: Record<GitChangeGroup, string> = {
  staged: 'staged',
  unstaged: 'unstaged',
  untracked: 'untracked',
};

interface DiffView extends TruncatedDiff {
  path: string;
}

export function GitPanel({ visible, sessionId, client, onClose }: GitPanelProps) {
  const { colors } = useTheme();
  const styles = useThemedStyles(makeStyles);
  useLang();
  const insets = useSafeAreaInsets();

  const [status, setStatus] = useState<GitStatus | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [menu, setMenu] = useState<GitChange | null>(null);
  const [diffTarget, setDiffTarget] = useState<GitChange | null>(null);
  const [diff, setDiff] = useState<DiffView | null>(null);
  const [diffLoading, setDiffLoading] = useState(false);
  const [diffError, setDiffError] = useState<string | null>(null);
  /** Retry a failed diff without closing the preview (just rerun the load). */
  const [diffNonce, setDiffNonce] = useState(0);
  const online = client !== null;

  const refresh = useCallback(async () => {
    if (!client) {
      setError(t('git.error.offline'));
      return;
    }
    setLoading(true);
    setError(null);
    try {
      // Probe first: a directory that stopped being a repository root closes
      // the panel instead of leaving the previous repo's rows on screen.
      const probeRequestSpec = probeRequest(sessionId);
      const probeAnswer = await client.transport.request<unknown>(
        probeRequestSpec.method,
        probeRequestSpec.path,
      );
      const probe = parseGitProbe(probeAnswer);
      if (!gitEntryVisible(probe, true)) {
        setStatus(null);
        setError(t('git.unavailable'));
        return;
      }
      const request = statusRequest(sessionId);
      const raw = await client.transport.request<unknown>(request.method, request.path);
      const next = parseGitStatus(raw);
      if (!next.isGit || !next.isRoot) {
        setStatus(null);
        setError(t('git.unavailable'));
        return;
      }
      setStatus(next);
    } catch (cause) {
      setStatus(null);
      setError(gitErrorText(cause, t));
    } finally {
      setLoading(false);
    }
  }, [client, sessionId]);

  // Lazy: one read per opening, no timers after close.
  useEffect(() => {
    if (!visible) {
      setStatus(null);
      setError(null);
      setMenu(null);
      setDiffTarget(null);
      setDiff(null);
      setNotice(null);
      return;
    }
    void refresh();
  }, [visible, refresh]);

  // A diff preview belongs to the row it was opened from; a refresh that
  // replaced the rows closes it rather than showing another file's content.
  useEffect(() => {
    if (!diffTarget) return;
    let cancelled = false;
    const load = async () => {
      if (!client) {
        setDiffError(t('git.error.offline'));
        setDiffLoading(false);
        return;
      }
      setDiffLoading(true);
      setDiffError(null);
      setDiff(null);
      try {
        const request = diffRequest(
          sessionId,
          diffTarget.path,
          diffTarget.staged,
          diffTarget.untracked,
        );
        const raw = await client.transport.request<unknown>(request.method, request.path);
        if (cancelled) return;
        const data = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
        const text = typeof data.diff === 'string' ? data.diff : '';
        setDiff({ path: diffTarget.path, ...truncateDiff(text) });
      } catch (cause) {
        if (!cancelled) setDiffError(gitErrorText(cause, t));
      } finally {
        if (!cancelled) setDiffLoading(false);
      }
    };
    void load();
    return () => {
      cancelled = true;
    };
  }, [client, diffTarget, diffNonce, sessionId]);

  /**
   * One write, then a refresh. `writeRequest` returns `null` for a discard that
   * has not been confirmed — that `return` is what makes the missing-dialog bug
   * impossible instead of merely unlikely.
   */
  const runWrite = useCallback(
    async (intent: GitWriteIntent, success: string) => {
      const request = writeRequest(intent, sessionId);
      if (!request) return;
      if (!client) {
        setNotice(t('git.error.offline'));
        return;
      }
      setBusy(true);
      setNotice(null);
      try {
        await client.transport.request<unknown>(request.method, request.path, request.body);
        setNotice(success);
        await refresh();
      } catch (cause) {
        setNotice(gitErrorText(cause, t));
      } finally {
        setBusy(false);
      }
    },
    [client, refresh, sessionId],
  );

  /**
   * One native Modal only (iOS presents from the root VC): the action menu and
   * the diff preview are layers inside the panel's Modal, so the diff opens in
   * the same tick — no dismiss-then-present hand-off and no timer.
   */
  const openDiff = useCallback((change: GitChange) => {
    setMenu(null);
    setDiff(null);
    setDiffError(null);
    setDiffLoading(true);
    setDiffTarget(change);
  }, []);

  const closeDiff = useCallback(() => {
    setDiffTarget(null);
    setDiff(null);
    setDiffError(null);
    setDiffLoading(false);
  }, []);

  /** Android back: close the diff, then the menu, then the panel itself. */
  const onModalRequestClose = useCallback(() => {
    if (diffTarget) {
      closeDiff();
      return;
    }
    if (menu) {
      setMenu(null);
      return;
    }
    onClose();
  }, [closeDiff, diffTarget, menu, onClose]);

  const confirmDiscard = useCallback(
    (change: GitChange) => {
      const title = t('git.discard.title');
      const message = change.untracked
        ? t('git.discard.confirmUntracked', { path: change.path })
        : t('git.discard.confirm', { path: change.path });
      // Cancel first + `cancel` style: the default focus stays on keeping the
      // changes. Only the destructive button passes the confirmed flag.
      Alert.alert(
        title,
        message,
        [
          { text: t('action.cancel'), style: 'cancel' },
          {
            text: t('git.action.discard'),
            style: 'destructive',
            onPress: () => {
              void runWrite(
                {
                  kind: 'discard',
                  paths: [change.path],
                  untracked: change.untracked,
                  confirmed: true,
                },
                t('git.toast.discarded'),
              );
            },
          },
        ],
        { cancelable: true },
      );
    },
    [runWrite],
  );

  const buckets = useMemo(() => groupChanges(status?.changes ?? []), [status]);
  const total = status?.changes.length ?? 0;
  const rows: { group: GitChangeGroup; items: GitChange[] }[] = useMemo(
    () =>
      GIT_GROUP_ORDER.map((group) => ({ group, items: buckets[group] })).filter(
        (entry) => entry.items.length > 0,
      ),
    [buckets],
  );

  const diffBytes = Math.round(GIT_DIFF_MAX_BYTES / 1024);
  // Web's `gitBranchLabel`: a detached HEAD shows the short sha, not a blank.
  const branchLabel = status
    ? status.branch || (status.detached ? `@${status.sha}` : 'HEAD')
    : '';

  return (
    <Modal visible={visible} animationType="slide" onRequestClose={onModalRequestClose}>
      <View style={styles.screen} testID="git-panel">
          <View style={[styles.head, { paddingTop: insets.top + spacing.sm }]}>
            <Pressable
              onPress={onClose}
              hitSlop={12}
              accessibilityRole="button"
              accessibilityLabel={t('git.close')}
              testID="git-close"
              style={({ pressed }) => [styles.headButton, pressed ? styles.pressed : null]}
            >
              <Text style={styles.headGlyph}>×</Text>
            </Pressable>
            <View style={styles.headTexts}>
              <Text style={styles.headTitle} numberOfLines={1}>
                {'⑂ '}
                {branchLabel ? t('git.branch.current', { branch: branchLabel }) : t('git.title')}
              </Text>
              {status ? (
                <Text style={styles.headMeta} numberOfLines={1}>
                  {status.root}
                </Text>
              ) : null}
            </View>
            <Pressable
              onPress={() => void refresh()}
              disabled={loading || busy}
              hitSlop={8}
              accessibilityRole="button"
              accessibilityLabel={t('git.refresh')}
              testID="git-refresh"
              style={({ pressed }) => [styles.headButton, pressed ? styles.pressed : null]}
            >
              {loading ? (
                <ActivityIndicator size="small" color={colors.faint} />
              ) : (
                <Text style={styles.headGlyph}>⟳</Text>
              )}
            </Pressable>
          </View>

          {!online ? (
            <View style={styles.center}>
              <Text style={styles.errorText}>{t('git.offline')}</Text>
              <RetryButton onPress={() => void refresh()} styles={styles} />
            </View>
          ) : error ? (
            <View style={styles.center}>
              <Text style={styles.errorText}>{t('git.error', { message: error })}</Text>
              <RetryButton onPress={() => void refresh()} styles={styles} />
            </View>
          ) : loading && !status ? (
            <View style={styles.center}>
              <ActivityIndicator color={colors.indigo} />
              <Text style={styles.muted}>{t('git.loading')}</Text>
            </View>
          ) : !status ? null : total === 0 ? (
            <View style={styles.center}>
              <Text style={styles.muted}>{t('git.empty.changes')}</Text>
            </View>
          ) : (
            <ScrollView
              style={styles.flex}
              contentContainerStyle={[styles.body, { paddingBottom: insets.bottom + spacing.xl }]}
            >
              {rows.map(({ group, items }) => (
                <View key={group} style={styles.group} testID={`git-group-${group}`}>
                  <Text style={styles.groupTitle}>
                    {t(GROUP_LABEL[group], { n: items.length })}
                  </Text>
                  {items.map((change) => (
                    <Pressable
                      key={`${group}:${change.path}`}
                      onPress={() => setMenu(change)}
                      disabled={busy}
                      accessibilityRole="button"
                      accessibilityLabel={change.path}
                      testID="git-change"
                      style={({ pressed }) => [styles.row, pressed ? styles.pressed : null]}
                    >
                      <Text style={styles.rowPath} numberOfLines={2}>
                        {change.renameFrom ? `${change.renameFrom} → ${change.path}` : change.path}
                      </Text>
                      <Text
                        style={[
                          styles.badge,
                          GROUP_BADGE[group] === 'staged'
                            ? styles.badgeStaged
                            : GROUP_BADGE[group] === 'untracked'
                              ? styles.badgeUntracked
                              : styles.badgeChanged,
                        ]}
                      >
                        {changeBadge(change)}
                      </Text>
                    </Pressable>
                  ))}
                </View>
              ))}
            </ScrollView>
          )}

          {busy ? (
            <View style={styles.busyBar} pointerEvents="none">
              <ActivityIndicator size="small" color={colors.indigo} />
            </View>
          ) : null}
          <Toast message={notice} onHide={() => setNotice(null)} />

          {/* Full-screen diff preview; truncation is stated, never silent.
              A layer inside the panel's native Modal (see openDiff). */}
          {diffTarget !== null ? (
            <View style={styles.diffLayer}>
              <View style={[styles.head, { paddingTop: insets.top + spacing.sm }]}>
                <Pressable
                  onPress={closeDiff}
                  hitSlop={12}
                  accessibilityRole="button"
                  accessibilityLabel={t('git.close')}
                  testID="git-diff-close"
                  style={({ pressed }) => [styles.headButton, pressed ? styles.pressed : null]}
                >
                  <Text style={styles.headGlyph}>×</Text>
                </Pressable>
                <Text style={styles.headTitle} numberOfLines={1}>
                  {t('git.diff.title', { path: diffTarget.path })}
                </Text>
              </View>
              {diff?.truncated ? (
                <Text style={styles.truncated} testID="git-diff-truncated">
                  {t('git.diff.truncated', { lines: GIT_DIFF_MAX_LINES, bytes: diffBytes })}
                </Text>
              ) : null}
              {diffLoading ? (
                <View style={styles.center}>
                  <ActivityIndicator color={colors.indigo} />
                  <Text style={styles.muted}>{t('git.diff.loading')}</Text>
                </View>
              ) : diffError ? (
                <View style={styles.center}>
                  <Text style={styles.errorText}>{t('git.error', { message: diffError })}</Text>
                  <RetryButton
                    onPress={() => {
                      setDiffError(null);
                      setDiffLoading(true);
                      setDiffNonce((value) => value + 1);
                    }}
                    styles={styles}
                  />
                </View>
              ) : !diff || diff.text === '' ? (
                <View style={styles.center}>
                  <Text style={styles.muted}>{t('git.diff.empty')}</Text>
                </View>
              ) : (
                <ScrollView
                  style={styles.flex}
                  contentContainerStyle={{ paddingBottom: insets.bottom + spacing.xl }}
                >
                  <ScrollView horizontal contentContainerStyle={styles.diffScroll}>
                    <Text style={styles.diffText} testID="git-diff-text">
                      {diff.text}
                    </Text>
                  </ScrollView>
                </ScrollView>
              )}
            </View>
          ) : null}

          {/* One row's actions — the phone's replacement for web's context menu.
              A layer inside the panel's Modal: one native modal at a time. */}
          {menu !== null ? (
            <View style={styles.menuLayer}>
              <Pressable
                style={styles.backdrop}
                onPress={() => setMenu(null)}
                testID="git-menu-scrim"
              />
              <View style={[styles.sheet, { paddingBottom: insets.bottom + spacing.md }]}>
                <Text style={styles.sheetTitle} numberOfLines={2}>
                  {menu?.path ?? ''}
                </Text>
                <ScrollView style={styles.sheetScroll}>
                  <SheetAction
                    label={t('git.action.viewDiff')}
                    testID="git-menu-diff"
                    styles={styles}
                    onPress={() => {
                      const change = menu;
                      if (change) openDiff(change);
                    }}
                  />
                  {menu?.staged ? (
                    <SheetAction
                      label={t('git.action.unstage')}
                      testID="git-menu-unstage"
                      styles={styles}
                      disabled={busy}
                      onPress={() => {
                        const change = menu;
                        setMenu(null);
                        if (change) {
                          void runWrite(
                            { kind: 'unstage', paths: [change.path] },
                            t('git.toast.unstaged'),
                          );
                        }
                      }}
                    />
                  ) : menu && !menu.untracked ? (
                    <SheetAction
                      label={t('git.action.stage')}
                      testID="git-menu-stage"
                      styles={styles}
                      disabled={busy}
                      onPress={() => {
                        const change = menu;
                        setMenu(null);
                        if (change) {
                          void runWrite(
                            { kind: 'stage', paths: [change.path] },
                            t('git.toast.staged'),
                          );
                        }
                      }}
                    />
                  ) : null}
                  <SheetAction
                    label={t('git.action.discard')}
                    testID="git-menu-discard"
                    danger
                    styles={styles}
                    disabled={busy}
                    onPress={() => {
                      const change = menu;
                      setMenu(null);
                      if (change) confirmDiscard(change);
                    }}
                  />
                  <SheetAction
                    label={t('action.cancel')}
                    testID="git-menu-cancel"
                    styles={styles}
                    onPress={() => setMenu(null)}
                  />
                </ScrollView>
              </View>
            </View>
          ) : null}
      </View>
    </Modal>
  );
}

function RetryButton({
  onPress,
  styles,
}: {
  onPress(): void;
  styles: ReturnType<typeof makeStyles>;
}) {
  return (
    <Pressable
      onPress={onPress}
      accessibilityRole="button"
      testID="git-retry"
      style={({ pressed }) => [styles.retry, pressed ? styles.pressed : null]}
    >
      <Text style={styles.retryText}>{t('git.retry')}</Text>
    </Pressable>
  );
}

function SheetAction({
  label,
  testID,
  styles,
  danger = false,
  disabled = false,
  onPress,
}: {
  label: string;
  testID: string;
  styles: ReturnType<typeof makeStyles>;
  danger?: boolean;
  disabled?: boolean;
  onPress(): void;
}) {
  return (
    <Pressable
      onPress={onPress}
      disabled={disabled}
      accessibilityRole="button"
      accessibilityLabel={label}
      testID={testID}
      style={({ pressed }) => [
        styles.sheetAction,
        pressed ? styles.pressed : null,
        disabled ? styles.sheetActionDisabled : null,
      ]}
    >
      <Text style={[styles.sheetActionText, danger ? styles.dangerText : null]}>{label}</Text>
    </Pressable>
  );
}

const makeStyles = (colors: Palette) =>
  StyleSheet.create({
    flex: { flex: 1 },
    screen: {
      flex: 1,
      backgroundColor: colors.bg,
    },
    /** Diff preview: a full-screen layer inside the panel's single Modal. */
    diffLayer: {
      position: 'absolute',
      top: 0,
      right: 0,
      bottom: 0,
      left: 0,
      backgroundColor: colors.bg,
      zIndex: 2,
    },
    /** Action sheet scrim + bottom sheet, layered over the panel. */
    menuLayer: {
      position: 'absolute',
      top: 0,
      right: 0,
      bottom: 0,
      left: 0,
      justifyContent: 'flex-end',
      zIndex: 3,
    },
    head: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: spacing.sm,
      paddingHorizontal: spacing.md,
      paddingBottom: spacing.sm,
      borderBottomWidth: StyleSheet.hairlineWidth,
      borderBottomColor: colors.line,
    },
    headButton: {
      width: GIT_TOUCH,
      height: GIT_TOUCH,
      alignItems: 'center',
      justifyContent: 'center',
      borderRadius: radius.sm,
    },
    headGlyph: {
      fontSize: 22,
      color: colors.text,
    },
    headTexts: { flex: 1, minWidth: 0 },
    headTitle: {
      fontSize: 15,
      fontWeight: '600',
      color: colors.text,
    },
    headMeta: {
      marginTop: 2,
      fontSize: 11,
      color: colors.faint,
    },
    body: {
      padding: spacing.md,
      gap: spacing.lg,
    },
    group: { gap: spacing.xs },
    groupTitle: {
      fontSize: 12,
      fontWeight: '600',
      color: colors.faint,
      textTransform: 'uppercase',
    },
    row: {
      minHeight: GIT_TOUCH,
      flexDirection: 'row',
      alignItems: 'center',
      gap: spacing.sm,
      paddingHorizontal: spacing.md,
      paddingVertical: spacing.sm,
      borderRadius: radius.md,
      backgroundColor: colors.elevated,
    },
    rowPath: {
      flex: 1,
      fontSize: 13,
      color: colors.text,
    },
    badge: {
      minWidth: 30,
      paddingHorizontal: spacing.xs,
      paddingVertical: 2,
      borderRadius: radius.sm,
      fontFamily: mono,
      fontSize: 11,
      textAlign: 'center',
      overflow: 'hidden',
    },
    badgeStaged: { backgroundColor: colors.selected, color: colors.indigoText },
    badgeChanged: { backgroundColor: colors.selected, color: colors.warn },
    badgeUntracked: { backgroundColor: colors.selected, color: colors.muted },
    center: {
      flex: 1,
      alignItems: 'center',
      justifyContent: 'center',
      gap: spacing.md,
      padding: spacing.xl,
    },
    muted: { fontSize: 13, color: colors.faint, textAlign: 'center' },
    errorText: { fontSize: 13, color: colors.error, textAlign: 'center' },
    retry: {
      minHeight: GIT_TOUCH,
      paddingHorizontal: spacing.xl,
      alignItems: 'center',
      justifyContent: 'center',
      borderRadius: radius.md,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: colors.lineStrong,
    },
    retryText: { fontSize: 13, color: colors.text },
    pressed: { opacity: 0.6 },
    busyBar: {
      position: 'absolute',
      top: GIT_TOUCH + spacing.xl,
      right: spacing.lg,
    },
    backdrop: {
      flex: 1,
      backgroundColor: 'rgba(0,0,0,0.42)',
    },
    sheet: {
      backgroundColor: colors.elevated,
      borderTopLeftRadius: radius.lg,
      borderTopRightRadius: radius.lg,
      paddingTop: spacing.md,
      paddingHorizontal: spacing.md,
      maxHeight: '60%',
    },
    sheetTitle: {
      fontSize: 12,
      color: colors.faint,
      paddingHorizontal: spacing.sm,
      paddingBottom: spacing.sm,
    },
    sheetScroll: { flexGrow: 0 },
    sheetAction: {
      minHeight: GIT_TOUCH,
      justifyContent: 'center',
      paddingHorizontal: spacing.sm,
      borderRadius: radius.sm,
    },
    sheetActionDisabled: { opacity: 0.5 },
    sheetActionText: { fontSize: 15, color: colors.text },
    dangerText: { color: colors.error },
    truncated: {
      paddingHorizontal: spacing.md,
      paddingVertical: spacing.sm,
      fontSize: 12,
      color: colors.warn,
      backgroundColor: colors.selected,
    },
    diffScroll: { padding: spacing.md },
    diffText: {
      fontFamily: mono,
      fontSize: 11,
      lineHeight: 16,
      color: colors.text,
    },
  });
