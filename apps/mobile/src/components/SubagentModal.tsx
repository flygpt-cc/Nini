/**
 * 子代理内容模态框（2026-12-07）：从「进行中」面板点一行打开的全屏只读
 * transcript。
 *
 * 用户要求原话：
 *   「子代理点开以模态框进行内容展示」
 *
 * 形态（与 Web 的只读子会话同构）：
 *
 *   - 标题 = `子代理 · {label}` + 只读徽标；没有输入框、没有发送 / 停止；
 *   - 消息流复用主会话的同一套块：`group()` 折叠工具串，`MessageBubble` 画
 *     气泡，`ToolRunRow` 一行 `⚙ N 次工具调用`（展开才是卡片），`ErrorRow`
 *     保留失败结局；
 *   - `getSnapshot` 按需拉（`loadChildSnapshot`，**不写 store**，不会顶掉正在
 *     看的会话）；「加载更早」走 `GET …/messages?before=`；
 *   - 关闭按钮 + 下拉关闭（滚到顶部继续下拉 ~72 pt 即关）。
 *
 * 与既有 `SubagentRow` 的关系：那是会话尾部的聚合行，点开走**导航**到只读
 * 会话；本弹窗只由「进行中」面板触发，两条路径都只读，互不覆盖。
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ActivityIndicator,
  Modal,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  View,
  type NativeScrollEvent,
  type NativeSyntheticEvent,
  type ScrollViewInstance,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import type { NiniClient } from '@nini/sdk-ts';

import { ErrorRow } from './ErrorRow';
import { MessageBubble } from './MessageBubble';
import { ToolRunRow, type RunPartEntry } from './ToolRunRow';
import { t } from '../i18n';
import { useLang } from '../lang/useLang';
import {
  loadChildSnapshot,
  loadOlderChildPage,
  type ChildMessage,
  type ChildPage,
} from '../sessions/child-transcript';
import {
  childElapsedMs,
  childStatusKey,
  formatSpan,
  type SubagentChild,
} from '../sessions/subagents';
import { group, type TranscriptBlock } from '../transcript/blocks';
import { toTranscriptMessage } from '../transcript/entries';
import { reasoningStepMap } from '../transcript/reasoning';
import { radius, spacing, useTheme, useThemedStyles, type Palette } from '../theme';

/** 下拉关闭的阈值：滚到顶部再下拉这么多（pt）就关。 */
export const PULL_DOWN_CLOSE = 72;

export interface SubagentModalProps {
  visible: boolean;
  /** 被打开的子代理（面板行）。 */
  child: SubagentChild | null;
  client: NiniClient | null;
  onClose(): void;
}

type LoadState = 'loading' | 'ready' | 'error';

export function SubagentModal({ visible, child, client, onClose }: SubagentModalProps) {
  const { colors } = useTheme();
  const styles = useThemedStyles(makeStyles);
  const insets = useSafeAreaInsets();
  useLang();

  const [load, setLoad] = useState<LoadState>('loading');
  const [page, setPage] = useState<ChildPage | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [olderBusy, setOlderBusy] = useState(false);
  const [olderError, setOlderError] = useState<string | null>(null);
  const [now, setNow] = useState(() => Date.now());

  const childId = child?.id ?? null;

  const scrollRef = useRef<ScrollViewInstance | null>(null);
  const stickRef = useRef(true);
  const pendingOlder = useRef(false);
  const contentHeight = useRef(0);
  const scrollY = useRef(0);

  // First page: `getSnapshot` on demand, once per open.
  useEffect(() => {
    if (!visible || !childId) return;
    let alive = true;
    setLoad('loading');
    setPage(null);
    setError(null);
    setOlderError(null);
    setNow(Date.now());
    stickRef.current = true;
    if (!client) {
      setLoad('error');
      setError(t('running.child.loadFailed'));
      return () => {
        alive = false;
      };
    }
    loadChildSnapshot(client, childId)
      .then((result) => {
        if (!alive) return;
        setPage(result);
        setLoad('ready');
      })
      .catch((cause) => {
        if (!alive) return;
        setError(cause instanceof Error ? cause.message : String(cause));
        setLoad('error');
      });
    return () => {
      alive = false;
    };
  }, [visible, childId, client]);

  const messages: ChildMessage[] = useMemo(() => page?.messages ?? [], [page]);

  const blocks = useMemo(
    () => group(messages.map(toTranscriptMessage), { hasOlder: page?.hasMore === true }),
    [messages, page?.hasMore],
  );
  const messageById = useMemo(() => {
    const map = new Map<string, ChildMessage>();
    for (const message of messages) map.set(message.id, message);
    return map;
  }, [messages]);
  const runParts = useMemo(() => {
    const map = new Map<string, RunPartEntry>();
    for (const message of messages) {
      const streaming = message.status === 'streaming';
      for (const part of message.parts)
        map.set(part.id, { part, time: message.created_at, streaming });
    }
    return map;
  }, [messages]);
  const reasoningSteps = useMemo(
    () => reasoningStepMap(messages.map(toTranscriptMessage)),
    [messages],
  );

  const loadOlder = useCallback(async () => {
    if (!client || !childId || !page || olderBusy || !page.hasMore) return;
    setOlderBusy(true);
    setOlderError(null);
    try {
      const older = await loadOlderChildPage(client, childId, page);
      // An empty page always ends the paging: keeping `hasMore` would ask for
      // the same cursor forever (the row would look like it never loads).
      if (older.messages.length === 0) {
        setPage({ ...page, hasMore: false });
        return;
      }
      const known = new Set(page.messages.map((message) => message.id));
      const merged = [
        ...older.messages.filter((message) => !known.has(message.id)),
        ...page.messages,
      ];
      pendingOlder.current = true;
      setPage({ messages: merged, hasMore: older.hasMore, oldestSeq: older.oldestSeq });
    } catch (cause) {
      setOlderError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setOlderBusy(false);
    }
  }, [client, childId, page, olderBusy]);

  // Pull-down-to-close: the drag starts at the very top and the finger lands
  // far below the origin. Only on release, so normal scrolling never closes it.
  const dragStartY = useRef(0);
  const onScrollBeginDrag = useCallback((event: NativeSyntheticEvent<NativeScrollEvent>) => {
    dragStartY.current = event.nativeEvent.contentOffset.y;
  }, []);
  const onScrollEndDrag = useCallback(
    (event: NativeSyntheticEvent<NativeScrollEvent>) => {
      const y = event.nativeEvent.contentOffset.y;
      // Fling overscroll (negative) or a deliberate drag past the threshold.
      if (dragStartY.current <= 0 && y < -PULL_DOWN_CLOSE) onClose();
    },
    [onClose],
  );

  const onContentSizeChange = useCallback((_width: number, height: number) => {
    if (stickRef.current) {
      // A freshly opened snapshot: land on the newest message.
      scrollRef.current?.scrollToEnd({ animated: false });
      stickRef.current = false;
    } else if (pendingOlder.current) {
      // Older rows were prepended: shift the offset so the reader keeps their
      // place instead of being yanked to the top of the page.
      const delta = height - contentHeight.current;
      pendingOlder.current = false;
      if (delta > 0) {
        scrollRef.current?.scrollTo({ y: Math.max(0, scrollY.current + delta), animated: false });
      }
    }
    contentHeight.current = height;
  }, []);

  if (!child) return null;

  const elapsed = childElapsedMs(child, now);
  const meta = [
    t(childStatusKey(child.status)),
    elapsed !== null ? formatSpan(elapsed) : null,
    t('running.child.tools', { count: child.tool_calls }),
  ].filter((part): part is string => typeof part === 'string' && part.length > 0);

  return (
    <Modal
      visible={visible}
      animationType="slide"
      onRequestClose={onClose}
      presentationStyle="fullScreen"
    >
      <View style={[styles.root, { paddingTop: insets.top }]} testID="subagent-modal">
        <View style={styles.header}>
          <Pressable
            onPress={onClose}
            hitSlop={12}
            accessibilityRole="button"
            accessibilityLabel={t('running.close')}
            testID="subagent-modal-close"
            style={({ pressed }) => (pressed ? styles.pressed : null)}
          >
            <Text style={styles.close}>×</Text>
          </Pressable>
          <View style={styles.headerTexts}>
            <Text style={styles.title} numberOfLines={1}>
              {t('running.child.title', { label: child.label || child.id })}
            </Text>
            <Text style={styles.meta} numberOfLines={1}>
              {meta.join(' · ')}
            </Text>
          </View>
          <Text style={styles.readOnly} testID="subagent-modal-readonly">
            {t('running.child.readOnly')}
          </Text>
        </View>

        <ScrollView
          ref={scrollRef}
          style={styles.body}
          contentContainerStyle={[
            styles.bodyContent,
            { paddingBottom: insets.bottom + spacing.xl },
          ]}
          onScrollBeginDrag={onScrollBeginDrag}
          onScrollEndDrag={onScrollEndDrag}
          onScroll={(event) => {
            scrollY.current = event.nativeEvent.contentOffset.y;
          }}
          scrollEventThrottle={16}
          onContentSizeChange={onContentSizeChange}
          testID="subagent-modal-transcript"
        >
          {load === 'loading' ? (
            <View style={styles.statusRow} testID="subagent-modal-loading">
              <ActivityIndicator color={colors.muted} />
              <Text style={styles.statusText}>{t('running.child.loading')}</Text>
            </View>
          ) : null}

          {load === 'error' ? (
            <Text style={styles.errorText} testID="subagent-modal-error">
              {t('running.child.loadFailed')}
              {error ? `（${error}）` : ''}
            </Text>
          ) : null}

          {load === 'ready' && blocks.length === 0 ? (
            <Text style={styles.empty} testID="subagent-modal-empty">
              {t('subagents.transcriptEmpty')}
            </Text>
          ) : null}

          {load === 'ready' && page?.hasMore ? (
            <Pressable
              onPress={() => void loadOlder()}
              disabled={olderBusy}
              accessibilityRole="button"
              testID="subagent-modal-older"
              style={({ pressed }) => [styles.older, pressed ? styles.pressed : null]}
            >
              {olderBusy ? (
                <ActivityIndicator size="small" color={colors.muted} />
              ) : (
                <Text style={styles.olderText}>{t('running.child.older')}</Text>
              )}
            </Pressable>
          ) : null}

          {olderError ? (
            <Text style={styles.errorText} testID="subagent-modal-older-error">
              {olderError}
            </Text>
          ) : null}

          {blocks.map((block) => renderBlock(block, messageById, runParts, reasoningSteps))}
        </ScrollView>
      </View>
    </Modal>
  );
}

/** One block → the same views the main transcript uses. Unknown blocks are skipped. */
function renderBlock(
  block: TranscriptBlock,
  messageById: Map<string, ChildMessage>,
  runParts: Map<string, RunPartEntry>,
  reasoningSteps: Map<string, number>,
) {
  if (block.kind === 'message' || block.kind === 'system') {
    const message = messageById.get(block.id);
    if (!message) return null;
    return (
      <MessageBubble
        key={block.key}
        message={message}
        notice={block.kind === 'message' ? block.notice : undefined}
        reasoningSteps={reasoningSteps}
      />
    );
  }
  if (block.kind === 'run') {
    const entries = block.partIds
      .map((partId) => runParts.get(partId))
      .filter((entry): entry is RunPartEntry => entry !== undefined);
    return (
      <ToolRunRow
        key={block.key}
        parts={entries}
        durationMs={block.durationMs}
        reasoningSteps={reasoningSteps}
      />
    );
  }
  if (block.kind === 'error') return <ErrorRow key={block.key} block={block} />;
  // `subagent` / `background` tails belong to the parent session, not a child.
  return null;
}

const makeStyles = (colors: Palette) =>
  StyleSheet.create({
    root: {
      flex: 1,
      backgroundColor: colors.bg,
    },
    header: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: spacing.sm,
      paddingHorizontal: spacing.lg,
      paddingVertical: spacing.sm,
      borderBottomWidth: StyleSheet.hairlineWidth,
      borderBottomColor: colors.line,
    },
    headerTexts: {
      flex: 1,
      minWidth: 0,
      gap: 1,
    },
    close: {
      fontSize: 22,
      lineHeight: 24,
      color: colors.muted,
    },
    title: {
      fontSize: 15,
      fontWeight: '700',
      color: colors.text,
    },
    meta: {
      fontSize: 11,
      color: colors.faint,
    },
    readOnly: {
      flexShrink: 0,
      paddingHorizontal: 6,
      paddingVertical: 1,
      borderRadius: radius.sm,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: colors.lineStrong,
      fontSize: 10,
      fontWeight: '700',
      color: colors.muted,
    },
    body: {
      flex: 1,
    },
    bodyContent: {
      paddingTop: spacing.md,
      paddingBottom: spacing.xl,
    },
    statusRow: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: spacing.sm,
      paddingHorizontal: spacing.lg,
      paddingVertical: spacing.lg,
    },
    statusText: {
      fontSize: 12,
      color: colors.muted,
    },
    errorText: {
      paddingHorizontal: spacing.lg,
      paddingVertical: spacing.sm,
      fontSize: 11,
      color: colors.error,
    },
    empty: {
      paddingVertical: spacing.xl,
      textAlign: 'center',
      fontSize: 12,
      color: colors.faint,
    },
    older: {
      alignSelf: 'center',
      marginBottom: spacing.sm,
      paddingHorizontal: spacing.md,
      paddingVertical: 5,
      borderRadius: radius.sm,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: colors.lineStrong,
    },
    olderText: {
      fontSize: 12,
      fontWeight: '700',
      color: colors.indigoText,
    },
    pressed: {
      opacity: 0.6,
    },
  });
