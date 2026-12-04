/**
 * 「全部子代理」 bottom sheet (contract §33).
 *
 * The parent row already carries a sample (`subagent_summary.children`), so the
 * sheet paints instantly and then lazily asks `GET /api/sessions/{id}/children`
 * for the complete list. A failure keeps the sample visible and offers 重试 —
 * never an empty sheet pretending the parent has no children.
 *
 * Read-only by construction: the only actions are 关闭 and opening a child's
 * transcript. There is no start / stop / reply button anywhere in this file.
 */

import { useCallback, useEffect, useState } from 'react';
import { ActivityIndicator, Modal, Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';

import type { Session } from '../api/types';
import { t } from '../i18n';
import { useLang } from '../lang/useLang';
import { childSheetMeta } from '../sessions/subagent-copy';
import {
  fetchSessionChildren,
  type SubagentChild,
  type SubagentSummary,
} from '../sessions/subagents';
import type { NiniClient } from '@nini/sdk-ts';
import { radius, spacing, useTheme, useThemedStyles, type Palette } from '../theme';

export interface SubagentSheetProps {
  visible: boolean;
  parent: Session | null;
  /** The summary the timeline already holds; seeds the list before the fetch. */
  summary: SubagentSummary | null;
  client: NiniClient | null;
  onClose(): void;
  /** Open the read-only child view (the sheet closes first). */
  onOpenChild(parent: Session, child: SubagentChild): void;
}

type LoadState = 'loading' | 'ready' | 'error';

export function SubagentSheet({
  visible,
  parent,
  summary,
  client,
  onClose,
  onOpenChild,
}: SubagentSheetProps) {
  const { colors } = useTheme();
  const styles = useThemedStyles(makeStyles);
  // Subscribe: `t()` is a plain function, so the language flip must repaint.
  useLang();

  const [load, setLoad] = useState<LoadState>('loading');
  const [children, setChildren] = useState<SubagentChild[]>(summary?.children ?? []);
  const [error, setError] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);

  const parentId = parent?.id ?? null;

  useEffect(() => {
    if (!visible || !parentId) return;
    let alive = true;
    const seed = summary?.children ?? [];
    setLoad('loading');
    setError(null);
    setChildren(seed);
    if (!client) {
      setLoad(seed.length > 0 ? 'ready' : 'error');
      setError(seed.length > 0 ? null : t('subagents.loadFailed'));
      return () => {
        alive = false;
      };
    }
    fetchSessionChildren(client, parentId)
      .then((items) => {
        if (!alive) return;
        // An empty answer keeps the inline sample usable instead of blanking.
        setChildren(items.length > 0 ? items : seed);
        setLoad('ready');
      })
      .catch((cause) => {
        if (!alive) return;
        const message = cause instanceof Error ? cause.message : String(cause);
        setError(message);
        setChildren(seed);
        // The sample still shows the children we already knew about; only a
        // parent with no sample has to render the retry-only state.
        setLoad(seed.length > 0 ? 'ready' : 'error');
      });
    return () => {
      alive = false;
    };
  }, [visible, parentId, client, summary, attempt]);

  const retry = useCallback(() => setAttempt((value) => value + 1), []);

  if (!parent) return null;

  return (
    <Modal visible={visible} transparent animationType="slide" onRequestClose={onClose}>
      <Pressable
        style={styles.backdrop}
        onPress={onClose}
        accessibilityLabel={t('subagents.close')}
        testID="subagent-sheet-scrim"
      />
      <View style={styles.sheet} accessibilityViewIsModal testID="subagent-sheet">
        <View style={styles.grab} />
        <View style={styles.head}>
          <View style={styles.headTexts}>
            <Text style={styles.title} numberOfLines={1}>
              {t('subagents.sheetTitle', { title: parent.title || parent.id })}
            </Text>
            <Text style={styles.hint}>{t('subagents.sheetHint')}</Text>
          </View>
          <Pressable
            onPress={onClose}
            hitSlop={12}
            accessibilityRole="button"
            accessibilityLabel={t('subagents.close')}
            testID="subagent-close"
          >
            <Text style={styles.close}>×</Text>
          </Pressable>
        </View>

        <ScrollView style={styles.body} contentContainerStyle={styles.bodyContent}>
          {load === 'loading' ? (
            <View style={styles.statusRow} testID="subagent-loading">
              <ActivityIndicator color={colors.muted} />
              <Text style={styles.statusText}>{t('subagents.loading')}</Text>
            </View>
          ) : null}

          {load === 'error' ? (
            <View style={styles.errorRow} testID="subagent-load-error">
              <Text style={styles.errorText} numberOfLines={2}>
                {t('subagents.loadFailed')}
                {error ? `（${error}）` : ''}
              </Text>
              <Pressable
                onPress={retry}
                accessibilityRole="button"
                style={({ pressed }) => [styles.retry, pressed ? styles.pressed : null]}
                testID="subagent-retry"
              >
                <Text style={styles.retryText}>{t('action.retry')}</Text>
              </Pressable>
            </View>
          ) : null}

          {load === 'ready' && children.length === 0 ? (
            <Text style={styles.empty} testID="subagent-empty">
              {t('subagents.empty')}
            </Text>
          ) : null}

          {children.map((child) => (
            <Pressable
              key={child.id}
              onPress={() => onOpenChild(parent, child)}
              accessibilityRole="button"
              accessibilityLabel={`${child.label} ${childSheetMeta(child)}`}
              testID={`subagent-sheet-row-${child.id}`}
              style={({ pressed }) => [styles.row, pressed ? styles.rowPressed : null]}
            >
              <View
                style={[
                  styles.dot,
                  {
                    backgroundColor:
                      child.status === 'running'
                        ? colors.warn
                        : child.status === 'error'
                          ? colors.error
                          : colors.faint,
                  },
                ]}
              />
              <Text style={styles.label} numberOfLines={1}>
                {child.label}
              </Text>
              <Text style={styles.meta} numberOfLines={1}>
                {childSheetMeta(child)}
              </Text>
            </Pressable>
          ))}

          {load === 'ready' && error ? (
            <View style={styles.sampleHint} testID="subagent-sample-hint">
              <Text style={styles.errorText} numberOfLines={2}>
                {t('subagents.loadFailed')}
                {error ? `（${error}）` : ''}
              </Text>
              <Pressable
                onPress={retry}
                accessibilityRole="button"
                style={({ pressed }) => [styles.retry, pressed ? styles.pressed : null]}
                testID="subagent-retry-inline"
              >
                <Text style={styles.retryText}>{t('action.retry')}</Text>
              </Pressable>
            </View>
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
      flexDirection: 'row',
      alignItems: 'center',
      gap: spacing.sm,
      paddingVertical: spacing.md,
    },
    sampleHint: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: spacing.sm,
      paddingTop: spacing.sm,
    },
    errorText: {
      flex: 1,
      fontSize: 11,
      color: colors.error,
    },
    retry: {
      paddingHorizontal: spacing.md,
      paddingVertical: 6,
      borderRadius: radius.sm,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: colors.lineStrong,
    },
    retryText: {
      fontSize: 12,
      fontWeight: '700',
      color: colors.indigoText,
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
    dot: {
      width: 6,
      height: 6,
      borderRadius: radius.pill,
    },
    label: {
      flexShrink: 0,
      maxWidth: '38%',
      fontSize: 13,
      fontWeight: '600',
      color: colors.text,
    },
    meta: {
      flex: 1,
      fontSize: 11,
      color: colors.faint,
    },
  });
