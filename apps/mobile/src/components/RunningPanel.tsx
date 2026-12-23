/**
 * 「进行中」底部面板（2026-12-07）：当前会话里**未结束**的子代理 + 后台任务，
 * 在这里手动结束。
 *
 * 用户要求原话：
 *   「增加当前会话子代理 + 后台任务 进行中未结束的收纳图标，用来手动结束。
 *    子代理点开以模态框进行内容展示」
 *
 * 三条硬规则：
 *
 *   1. 两段固定：`子代理 (N)` / `后台任务 (M)`，每行有标题、耗时、「结束」；
 *   2. 结束子代理 → 原生 Alert 二次确认 → `POST /api/sessions/{child}/abort`；
 *      结束后台任务 → 一次点击 `DELETE /api/shell/jobs/{id}`（不弹确认）；
 *   3. 面板可见时每 2 s 刷新（`createRunningPoller`），关闭即停；空态
 *      「当前没有未结束的任务」。
 *
 * 只读的 transcript 不在这里：点子代理行打开 `SubagentModal`。既有尾部
 * `SubagentRow` 的点击（导航到只读会话）与本面板互不影响。
 */

import { useCallback, useEffect, useRef, useState } from 'react';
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

import type { NiniClient } from '@nini/sdk-ts';

import { t } from '../i18n';
import { useLang } from '../lang/useLang';
import { childElapsedMs, formatSpan, type SubagentChild } from '../sessions/subagents';
import { type ShellJobLike } from '../transcript/blocks';
import {
  abortSubagent,
  childTitle,
  createRunningPoller,
  endJob,
  hasSessionJobsCapability,
  hasShellJobsCapability,
  hasSubagentsCapability,
  jobElapsedMs,
  jobTitle,
  panelData,
  subagentConfirmButtons,
} from '../sessions/running';
import { fetchRunningChildren } from '../sessions/running-fetch';
import { radius, spacing, useTheme, useThemedStyles, type Palette } from '../theme';

export interface RunningPanelProps {
  visible: boolean;
  /** 面板属于当前打开的会话。 */
  sessionId: string | null;
  client: NiniClient | null;
  /** `/api/info.capabilities`；没有 `sessions.subagents` / `shell.background` 的那段不请求。 */
  capabilities: readonly string[] | null;
  /**
   * ADR-0006: this session's agent declares `sessions.subagents`. `false`
   * hides the 子代理段 (and stops `/children`); `undefined` keeps the daemon
   * union's decision (unknown agent ⇒ unchanged).
   */
  subagentsSupported?: boolean;
  /**
   * T1376: this session's agent may show background jobs — daemon
   * `shell.background`, or its own `sessions.jobs` (opencode). `false` hides
   * the 后台任务 section and its rows; `undefined` keeps the union's decision.
   */
  jobsSupported?: boolean;
  /** T1382：主回合运行中（即使子代理 / 后台任务两段都为 0，面板也要说明在跑）。 */
  turnRunning?: boolean;
  /** 后台任务行来自 store（`state.jobs`），与尾部 `background` 行同一份数据。 */
  jobs: readonly ShellJobLike[];
  /** T1381：会话挂载期间轮询拉到的实时子代理行（与 summary 合并前的全量）。 */
  liveChildren?: readonly SubagentChild[];
  /** 触发 store 的 `loadJobs`（它自己按能力位与在飞去重）。 */
  onRefreshJobs(): void;
  onClose(): void;
  /** 点子代理行 → 只读内容模态框（本面板保持打开）。 */
  onOpenChild(child: SubagentChild): void;
}

export function RunningPanel({
  visible,
  sessionId,
  client,
  capabilities,
  subagentsSupported,
  jobsSupported,
  turnRunning = false,
  jobs,
  liveChildren,
  onRefreshJobs,
  onClose,
  onOpenChild,
}: RunningPanelProps) {
  const { colors } = useTheme();
  const styles = useThemedStyles(makeStyles);
  // `t()` is a plain function: subscribe so a language flip repaints the sheet.
  useLang();

  const canSubagents = subagentsSupported !== false && hasSubagentsCapability(capabilities);
  const canJobs =
    jobsSupported !== false &&
    (hasShellJobsCapability(capabilities) || hasSessionJobsCapability(capabilities));
  const canAbort = canSubagents;

  const [children, setChildren] = useState<SubagentChild[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [now, setNow] = useState(() => Date.now());
  const [ending, setEnding] = useState<readonly string[]>([]);
  const [actionError, setActionError] = useState<string | null>(null);

  /** One refresh: both sections, one clock stamp for the durations. */
  const refresh = useCallback(async () => {
    if (!sessionId) return;
    setNow(Date.now());
    onRefreshJobs();
    if (!canSubagents || !client) {
      setLoaded(true);
      return;
    }
    try {
      const items = await fetchRunningChildren(client, sessionId);
      setChildren(items);
      setError(null);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setLoaded(true);
    }
  }, [sessionId, canSubagents, client, onRefreshJobs]);

  // The poller captures `load` once; the ref keeps it pointing at the current
  // closure without restarting the 2 s loop on every render.
  const refreshRef = useRef(refresh);
  refreshRef.current = refresh;

  // T1381: the parent session already polls `/children` while mounted; paint
  // those rows immediately (the panel's own refresh still updates them after
  // an abort / session switch).
  useEffect(() => {
    if (liveChildren !== undefined) setChildren([...liveChildren]);
  }, [liveChildren]);

  useEffect(() => {
    if (!visible) return;
    // A fresh open starts from the live rows we already have (the previous
    // session's rows must not paint under the new title).
    setChildren(liveChildren !== undefined ? [...liveChildren] : []);
    setError(null);
    setActionError(null);
    setLoaded(false);
    const poller = createRunningPoller({ load: () => refreshRef.current() });
    poller.start();
    return () => poller.stop();
  }, [visible, sessionId, canSubagents, client]);

  const data = panelData(children, jobs);
  const isEnding = (id: string) => ending.includes(id);

  /** Run one end action, then refresh; a failure shows one line, never a fake success. */
  const finish = useCallback(async (id: string, action: () => Promise<void>) => {
    setEnding((list) => [...list, id]);
    setActionError(null);
    try {
      await action();
      await refreshRef.current();
    } catch (cause) {
      setActionError(
        t('running.endFailed', {
          message: cause instanceof Error ? cause.message : String(cause),
        }),
      );
    } finally {
      setEnding((list) => list.filter((entry) => entry !== id));
    }
  }, []);

  /** 子代理：原生 Alert 二次确认。取消按钮没有 `onPress`，不发请求。 */
  const confirmEndChild = useCallback(
    (child: SubagentChild) => {
      if (!client || !canAbort) return;
      Alert.alert(
        t('running.confirm.title'),
        t('running.confirm.message', { label: childTitle(child) }),
        subagentConfirmButtons(
          { cancel: t('action.cancel'), ok: t('running.confirm.ok') },
          () => void finish(child.id, () => abortSubagent(client, child.id)),
        ),
      );
    },
    [canAbort, client, finish],
  );

  /** 后台任务：一次点击直接 `DELETE`，没有确认。 */
  const endBackgroundJob = useCallback(
    (job: ShellJobLike) => {
      if (!client) return;
      void finish(job.id, () => endJob(client, job.id));
    },
    [client, finish],
  );

  const empty =
    (canSubagents ? data.subagents.length === 0 : true) &&
    (canJobs ? data.jobs.length === 0 : true);

  return (
    <Modal visible={visible} transparent animationType="slide" onRequestClose={onClose}>
      <Pressable
        style={styles.backdrop}
        onPress={onClose}
        accessibilityLabel={t('running.close')}
        testID="running-panel-scrim"
      />
      <View style={styles.sheet} accessibilityViewIsModal testID="running-panel">
        <View style={styles.grab} />
        <View style={styles.head}>
          <View style={styles.headTexts}>
            <Text style={styles.title} numberOfLines={1}>
              {t('running.panel.title')}
            </Text>
            <Text style={styles.hint}>{t('running.panel.hint')}</Text>
          </View>
          <Pressable
            onPress={onClose}
            hitSlop={12}
            accessibilityRole="button"
            accessibilityLabel={t('running.close')}
            testID="running-panel-close"
          >
            <Text style={styles.close}>×</Text>
          </Pressable>
        </View>

        <ScrollView style={styles.body} contentContainerStyle={styles.bodyContent}>
          {!loaded ? (
            <View style={styles.statusRow} testID="running-loading">
              <ActivityIndicator color={colors.muted} />
              <Text style={styles.statusText}>{t('running.loading')}</Text>
            </View>
          ) : null}

          {loaded && error && data.subagents.length === 0 ? (
            <View style={styles.errorRow} testID="running-load-error">
              <Text style={styles.errorText} numberOfLines={2}>
                {t('running.loadFailed')}
                {error ? `（${error}）` : ''}
              </Text>
            </View>
          ) : null}

          {actionError ? (
            <Text style={styles.errorText} testID="running-action-error">
              {actionError}
            </Text>
          ) : null}

          {/* 第一段：子代理 (N) — 该 agent 没有 `sessions.subagents` 时整段不渲染 */}
          {canSubagents ? (
            <Text style={styles.sectionTitle} testID="running-section-subagents">
              {t('running.panel.subagents', { count: data.subagents.length })}
            </Text>
          ) : null}
          {(canSubagents ? data.subagents : []).map((child) => {
            const elapsed = childElapsedMs(child, now);
            return (
              <Pressable
                key={child.id}
                onPress={() => onOpenChild(child)}
                accessibilityRole="button"
                accessibilityLabel={childTitle(child)}
                testID={`running-subagent-${child.id}`}
                style={({ pressed }) => [styles.row, pressed ? styles.rowPressed : null]}
              >
                <View style={styles.rowTexts}>
                  <Text style={styles.rowTitle} numberOfLines={1}>
                    {childTitle(child)}
                  </Text>
                  {elapsed !== null ? (
                    <Text style={styles.rowMeta} numberOfLines={1}>
                      {t('running.elapsed', { span: formatSpan(elapsed) })}
                    </Text>
                  ) : null}
                </View>
                <Pressable
                  onPress={() => confirmEndChild(child)}
                  disabled={isEnding(child.id) || !canAbort}
                  accessibilityRole="button"
                  accessibilityLabel={t('running.end')}
                  testID={`running-end-subagent-${child.id}`}
                  hitSlop={8}
                  style={({ pressed }) => [
                    styles.endButton,
                    pressed ? styles.pressed : null,
                    isEnding(child.id) ? styles.endButtonBusy : null,
                  ]}
                >
                  {isEnding(child.id) ? (
                    <ActivityIndicator size="small" color={colors.error} />
                  ) : (
                    <Text style={styles.endText}>{t('running.end')}</Text>
                  )}
                </Pressable>
              </Pressable>
            );
          })}

          {/* 第二段：后台任务 (M) — 该 agent 没有任务位时整段不渲染 */}
          {canJobs ? (
            <Text style={[styles.sectionTitle, styles.sectionTitleGap]} testID="running-section-jobs">
              {t('running.panel.jobs', { count: data.jobs.length })}
            </Text>
          ) : null}
          {(canJobs ? data.jobs : []).map((job) => {
            const elapsed = jobElapsedMs(job, now);
            return (
              <View key={job.id} style={styles.row} testID={`running-job-${job.id}`}>
                <View style={styles.rowTexts}>
                  <Text style={styles.rowTitle} numberOfLines={1}>
                    {jobTitle(job)}
                  </Text>
                  {elapsed !== null ? (
                    <Text style={styles.rowMeta} numberOfLines={1}>
                      {t('running.elapsed', { span: formatSpan(elapsed) })}
                    </Text>
                  ) : null}
                </View>
                <Pressable
                  onPress={() => endBackgroundJob(job)}
                  disabled={isEnding(job.id) || !canJobs}
                  accessibilityRole="button"
                  accessibilityLabel={t('running.end')}
                  testID={`running-end-job-${job.id}`}
                  hitSlop={8}
                  style={({ pressed }) => [
                    styles.endButton,
                    pressed ? styles.pressed : null,
                    isEnding(job.id) ? styles.endButtonBusy : null,
                  ]}
                >
                  {isEnding(job.id) ? (
                    <ActivityIndicator size="small" color={colors.error} />
                  ) : (
                    <Text style={styles.endText}>{t('running.end')}</Text>
                  )}
                </Pressable>
              </View>
            );
          })}

          {turnRunning ? (
            <Text style={styles.statusText} testID="running-turn-active">
              {t('running.turn.active')}
            </Text>
          ) : null}

          {loaded && empty && !turnRunning ? (
            <Text style={styles.empty} testID="running-empty">
              {t('running.empty')}
            </Text>
          ) : null}
        </ScrollView>
      </View>
    </Modal>
  );
}

const makeStyles = (colors: Palette) =>
  StyleSheet.create({
    backdrop: {
      flex: 1,
      backgroundColor: 'rgba(0,0,0,0.42)',
    },
    sheet: {
      maxHeight: '72%',
      borderTopLeftRadius: radius.lg,
      borderTopRightRadius: radius.lg,
      backgroundColor: colors.bg,
      borderTopWidth: StyleSheet.hairlineWidth,
      borderColor: colors.lineStrong,
      paddingBottom: spacing.xl,
    },
    grab: {
      alignSelf: 'center',
      width: 36,
      height: 4,
      borderRadius: radius.pill,
      backgroundColor: colors.lineStrong,
      marginTop: spacing.sm,
      marginBottom: spacing.xs,
    },
    head: {
      flexDirection: 'row',
      alignItems: 'flex-start',
      gap: spacing.sm,
      paddingHorizontal: spacing.lg,
      paddingVertical: spacing.sm,
    },
    headTexts: {
      flex: 1,
      gap: 3,
    },
    title: {
      fontSize: 15,
      fontWeight: '700',
      color: colors.text,
    },
    hint: {
      fontSize: 11,
      lineHeight: 16,
      color: colors.faint,
    },
    close: {
      fontSize: 22,
      lineHeight: 24,
      color: colors.muted,
    },
    body: {
      flexGrow: 0,
    },
    bodyContent: {
      paddingHorizontal: spacing.lg,
      paddingBottom: spacing.md,
      gap: 2,
    },
    statusRow: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: spacing.sm,
      paddingVertical: spacing.md,
    },
    statusText: {
      fontSize: 12,
      color: colors.muted,
    },
    errorRow: {
      paddingVertical: spacing.sm,
    },
    errorText: {
      fontSize: 11,
      color: colors.error,
    },
    sectionTitle: {
      fontSize: 11,
      fontWeight: '700',
      color: colors.muted,
      letterSpacing: 0.4,
      paddingTop: spacing.sm,
      paddingBottom: 4,
    },
    sectionTitleGap: {
      paddingTop: spacing.md,
    },
    row: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: spacing.sm,
      paddingVertical: spacing.md,
      borderBottomWidth: StyleSheet.hairlineWidth,
      borderBottomColor: colors.line,
    },
    rowPressed: {
      backgroundColor: colors.selected,
    },
    rowTexts: {
      flex: 1,
      minWidth: 0,
      gap: 1,
    },
    rowTitle: {
      fontSize: 13,
      fontWeight: '600',
      color: colors.text,
    },
    rowMeta: {
      fontSize: 11,
      color: colors.faint,
    },
    endButton: {
      minWidth: 44,
      alignItems: 'center',
      paddingHorizontal: spacing.md,
      paddingVertical: 5,
      borderRadius: radius.sm,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: colors.lineStrong,
    },
    endButtonBusy: {
      borderColor: colors.error,
    },
    endText: {
      fontSize: 12,
      fontWeight: '700',
      color: colors.error,
    },
    pressed: {
      opacity: 0.6,
    },
    empty: {
      paddingVertical: spacing.xl,
      textAlign: 'center',
      fontSize: 12,
      color: colors.faint,
    },
  });
