/**
 * 收藏面板（契约 §38）——会话列表顶栏与会话详情顶栏共用的一个 Modal。
 *
 * 一行 = 一个回合快照：会话标题 / 模型 / 时间 / 正文摘要。点行打开对应会话
 * （会话已被删除时由调用方给可读提示），行内可以复制 Markdown 或删除这一条，
 * 顶部可以清空（二次确认，`Alert` 是系统原生确认框，与既有删除会话同一套）。
 *
 * 面板本身不发请求：列表、可用性、加载态都来自 `useStore()`，由调用方传入；
 * 复制只走 `lib/clipboard`，反馈用面板自己的 notice 行 —— 这样列表页（没有
 * 全局 toast sink）和聊天页（有）行为一致。
 */

import { useEffect, useState } from 'react';
import { ActivityIndicator, Alert, Modal, Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';

import {
  FAVORITES_LIMIT,
  favoritesMarkdown,
  type FavoriteTurn,
} from '../favorites/api';
import { charCount, copyDoneNotice, copyFailedNotice } from '../lib/copy';
import { copyText } from '../lib/clipboard';
import { formatStamp } from '../format/time';
import { t } from '../i18n';
import { radius, spacing, useThemedStyles, type Palette } from '../theme';

export interface FavoritesSheetProps {
  visible: boolean;
  onClose(): void;
  items: readonly FavoriteTurn[];
  loading: boolean;
  /** `/api/info` advertised `favorites`; `false` shows the readable fallback. */
  available: boolean;
  /** Jump to the conversation this turn came from (the caller checks it exists). */
  onJump(item: FavoriteTurn): void;
  /** Delete one row. A refusal is shown here (the store already rolled back). */
  onRemove(id: string): Promise<{ ok: boolean; error?: string }>;
  /** Clear all (already confirmed). A refusal is shown here. */
  onClear(): Promise<{ ok: boolean; error?: string }>;
}

export function FavoritesSheet({
  visible,
  onClose,
  items,
  loading,
  available,
  onJump,
  onRemove,
  onClear,
}: FavoritesSheetProps) {
  const styles = useThemedStyles(makeStyles);
  const [notice, setNotice] = useState<string | null>(null);
  const untitled = t('mobile.favorites.untitled');

  // One transient line, the same 2.6 s the copy toast uses.
  useEffect(() => {
    if (!notice) return;
    const timer = setTimeout(() => setNotice(null), 2600);
    return () => clearTimeout(timer);
  }, [notice]);

  // A closed sheet must not keep a stale line for the next open.
  useEffect(() => {
    if (!visible) setNotice(null);
  }, [visible]);

  const copyOne = async (item: FavoriteTurn) => {
    const markdown = favoritesMarkdown([item], untitled);
    const ok = await copyText(markdown);
    setNotice(ok ? copyDoneNotice(charCount(markdown)) : copyFailedNotice());
  };

  /**
   * 删除 / 清空都不是静默操作：store 已经乐观回滚，这里把它的可读原因放在
   * notice 行（面板是 Modal，列表页的 Toast 在它下面看不到）。
   */
  const removeOne = (id: string) => {
    void (async () => {
      const outcome = await onRemove(id);
      if (!outcome.ok) setNotice(outcome.error ?? t('mobile.favorites.error.failed'));
    })();
  };

  const runClear = () => {
    void (async () => {
      const outcome = await onClear();
      if (!outcome.ok) setNotice(outcome.error ?? t('mobile.favorites.error.failed'));
    })();
  };

  const confirmClear = () => {
    if (items.length === 0) return;
    const body =
      items.length === 1
        ? t('mobile.favorites.clearBodyOne')
        : t('mobile.favorites.clearBody', { n: items.length });
    Alert.alert(t('mobile.favorites.clearTitle'), body, [
      { text: t('action.cancel'), style: 'cancel' },
      {
        text: t('mobile.favorites.clearConfirm'),
        style: 'destructive',
        onPress: runClear,
      },
    ]);
  };

  return (
    <Modal visible={visible} transparent animationType="fade" onRequestClose={onClose}>
      <Pressable
        style={styles.backdrop}
        onPress={onClose}
        accessibilityLabel={t('mobile.favorites.title')}
      />
      <View style={styles.sheet} accessibilityViewIsModal testID="favorites-sheet">
        <View style={styles.grab} />
        <View style={styles.head}>
          <Text style={styles.title}>{t('mobile.favorites.title')}</Text>
          <Text style={styles.count} testID="favorites-count">
            {t('mobile.favorites.count', {
              n: items.length,
              max: FAVORITES_LIMIT,
            })}
          </Text>
          {items.length > 0 ? (
            <Pressable
              onPress={confirmClear}
              hitSlop={8}
              accessibilityRole="button"
              accessibilityLabel={t('mobile.favorites.clear')}
              testID="favorites-clear"
              style={({ pressed }) => [styles.clear, pressed ? styles.pressed : null]}
            >
              <Text style={styles.clearText}>{t('mobile.favorites.clear')}</Text>
            </Pressable>
          ) : null}
          <Pressable onPress={onClose} hitSlop={12} accessibilityLabel={t('action.close')}>
            <Text style={styles.close}>×</Text>
          </Pressable>
        </View>

        {items.length >= FAVORITES_LIMIT ? (
          <Text style={styles.limit}>{t('mobile.favorites.limitHint', { max: FAVORITES_LIMIT })}</Text>
        ) : null}

        <ScrollView style={styles.body} contentContainerStyle={styles.bodyContent}>
          {!available && items.length === 0 ? (
            <Text style={styles.empty} testID="favorites-unavailable">
              {t('mobile.favorites.unavailable')}
            </Text>
          ) : loading && items.length === 0 ? (
            <View style={styles.loading} testID="favorites-loading">
              <ActivityIndicator size="small" />
              <Text style={styles.muted}>{t('mobile.favorites.loading')}</Text>
            </View>
          ) : items.length === 0 ? (
            <Text style={styles.empty} testID="favorites-empty">
              {t('mobile.favorites.empty')}
            </Text>
          ) : (
            items.map((item) => {
              const title = item.sessionTitle ?? untitled;
              const meta = [item.model ?? t('mobile.favorites.unknownModel'), formatStamp(item.savedAt || item.at || '')]
                .filter(Boolean)
                .join(' · ');
              return (
                <View key={item.id} style={styles.row}>
                  <Pressable
                    onPress={() => onJump(item)}
                    accessibilityRole="button"
                    accessibilityLabel={t('mobile.favorites.jumpAria', { title })}
                    testID={`favorite-row-${item.id}`}
                    style={({ pressed }) => [styles.rowMain, pressed ? styles.pressed : null]}
                  >
                    <View style={styles.rowHead}>
                      <Text style={styles.rowTitle} numberOfLines={1}>
                        {title}
                      </Text>
                      <Text style={styles.rowMeta} numberOfLines={1}>
                        {meta}
                      </Text>
                    </View>
                    <Text style={styles.excerpt} numberOfLines={3}>
                      {item.text}
                    </Text>
                  </Pressable>
                  <View style={styles.rowActions}>
                    <Pressable
                      onPress={() => void copyOne(item)}
                      hitSlop={8}
                      accessibilityRole="button"
                      accessibilityLabel={t('mobile.favorites.copy')}
                      testID={`favorite-copy-${item.id}`}
                      style={({ pressed }) => [styles.action, pressed ? styles.pressed : null]}
                    >
                      <Text style={styles.actionText}>{t('mobile.favorites.copy')}</Text>
                    </Pressable>
                    <Pressable
                      onPress={() => removeOne(item.id)}
                      hitSlop={8}
                      accessibilityRole="button"
                      accessibilityLabel={t('mobile.favorites.removeAria')}
                      testID={`favorite-remove-${item.id}`}
                      style={({ pressed }) => [styles.action, pressed ? styles.pressed : null]}
                    >
                      <Text style={[styles.actionText, styles.removeText]}>
                        {t('mobile.favorites.remove')}
                      </Text>
                    </Pressable>
                  </View>
                </View>
              );
            })
          )}
        </ScrollView>

        {notice ? (
          <Text style={styles.notice} testID="favorites-notice">
            {notice}
          </Text>
        ) : null}
      </View>
    </Modal>
  );
}

const makeStyles = (colors: Palette) =>
  StyleSheet.create({
    backdrop: {
      position: 'absolute',
      top: 0,
      left: 0,
      right: 0,
      bottom: 0,
      backgroundColor: 'rgba(0,0,0,0.45)',
    },
    sheet: {
      position: 'absolute',
      left: 0,
      right: 0,
      bottom: 0,
      maxHeight: '78%',
      backgroundColor: colors.elevated,
      borderTopLeftRadius: radius.lg,
      borderTopRightRadius: radius.lg,
      borderTopWidth: StyleSheet.hairlineWidth,
      borderColor: colors.lineStrong,
      paddingBottom: spacing.md,
    },
    grab: {
      alignSelf: 'center',
      width: 36,
      height: 4,
      borderRadius: 2,
      marginTop: spacing.sm,
      backgroundColor: colors.lineStrong,
    },
    head: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: spacing.sm,
      paddingHorizontal: spacing.lg,
      paddingTop: spacing.md,
      paddingBottom: spacing.sm,
    },
    title: {
      fontSize: 15,
      fontWeight: '700',
      color: colors.text,
    },
    count: {
      fontSize: 11,
      color: colors.faint,
    },
    clear: {
      marginLeft: 'auto',
      paddingHorizontal: 8,
      paddingVertical: 3,
      borderRadius: radius.sm,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: colors.line,
    },
    clearText: {
      fontSize: 11,
      fontWeight: '600',
      color: colors.muted,
    },
    close: {
      fontSize: 20,
      lineHeight: 22,
      color: colors.muted,
      paddingHorizontal: 2,
    },
    limit: {
      marginHorizontal: spacing.lg,
      marginBottom: spacing.xs,
      fontSize: 11,
      color: colors.warn,
    },
    body: {
      flexGrow: 0,
    },
    bodyContent: {
      paddingHorizontal: spacing.lg,
      paddingBottom: spacing.md,
      gap: spacing.sm,
    },
    loading: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'center',
      gap: spacing.sm,
      paddingVertical: spacing.xl,
    },
    empty: {
      paddingVertical: spacing.xl,
      paddingHorizontal: spacing.md,
      textAlign: 'center',
      fontSize: 12,
      lineHeight: 18,
      color: colors.faint,
    },
    muted: {
      fontSize: 12,
      color: colors.faint,
    },
    row: {
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: colors.line,
      borderRadius: radius.md,
      backgroundColor: colors.surface,
      paddingHorizontal: spacing.md,
      paddingVertical: spacing.sm,
      gap: spacing.xs,
    },
    rowMain: {
      gap: 2,
    },
    rowHead: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: spacing.sm,
    },
    rowTitle: {
      flexShrink: 1,
      fontSize: 13,
      fontWeight: '700',
      color: colors.text,
    },
    rowMeta: {
      marginLeft: 'auto',
      flexShrink: 1,
      fontSize: 10,
      color: colors.faint,
    },
    excerpt: {
      fontSize: 12,
      lineHeight: 17,
      color: colors.muted,
    },
    rowActions: {
      flexDirection: 'row',
      gap: spacing.md,
      marginTop: 2,
    },
    action: {
      paddingVertical: 3,
      paddingHorizontal: 6,
      borderRadius: radius.sm,
    },
    actionText: {
      fontSize: 11,
      fontWeight: '600',
      color: colors.indigoText,
    },
    removeText: {
      color: colors.error,
    },
    pressed: {
      opacity: 0.6,
    },
    notice: {
      marginHorizontal: spacing.lg,
      marginTop: spacing.sm,
      fontSize: 11,
      color: colors.muted,
      textAlign: 'center',
    },
  });
