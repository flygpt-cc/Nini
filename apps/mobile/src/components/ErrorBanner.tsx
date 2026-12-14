/**
 * T703 — the error banner: a readable sentence, with the raw failure one tap
 * away.
 *
 * Folded it shows only the family sentence (「连接失败」/「会话不存在」/…) or,
 * when the message already is a sentence, that sentence. The raw `code` /
 * `status` / `path` / message lives behind 「详情」 so it can still be copied
 * into a bug report — but no screen ever paints `[object Object]` or a bare
 * `NOT_FOUND /api/…` as the banner's headline.
 */

import { useEffect, useState } from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';

import { t } from '../i18n';
import { copyText } from '../lib/clipboard';
import { charCount } from '../lib/copy';
import { errorBannerCopy } from '../lib/error-banner';
import { mono, radius, spacing, useThemedStyles, type Palette } from '../theme';

export interface ErrorBannerProps {
  message: string;
  code?: string;
  /** Raw technical line (`code` / `status` / `path` / message), expanded only. */
  detail?: string;
  /** T1217: the §43 `capability` a refusal named (shows 「缺少权限：…」). */
  capability?: string;
  /** T1226: `"ask"` when the refusal is waiting for the host's approval. */
  reason?: string;
  /** T1226: the host approval request id carried by a `reason: "ask"` refusal. */
  approvalId?: string;
  /** v1.2 §15: timeouts / dropped links are safe-ish to retry — say so. */
  retryable?: boolean;
  /** Optional action (`409 session_busy` → 中止): label + handler. */
  actionLabel?: string;
  onAction?: () => void;
  onDismiss?: () => void;
}

export function ErrorBanner({
  message,
  code,
  detail,
  capability,
  reason,
  approvalId,
  retryable,
  actionLabel,
  onAction,
  onDismiss,
}: ErrorBannerProps) {
  const styles = useThemedStyles(makeStyles);
  const [expanded, setExpanded] = useState(false);
  const [copied, setCopied] = useState(false);
  const copy = errorBannerCopy({ message, code, detail, capability, reason, approvalId });

  // A *new* failure folds the previous one away: the user expanded the last
  // error to read its detail, not this one. Repeats of the same failure keep
  // the state (they are the same row, re-rendered).
  useEffect(() => {
    setExpanded(false);
    setCopied(false);
  }, [copy.title, copy.detail]);

  if (!message && !code && !detail) return null;
  const detailText = copy.detail || t('mobile.errorBanner.noDetail');

  const onCopy = (): void => {
    void copyText(detailText).then((ok) => {
      if (ok) setCopied(true);
    });
  };

  return (
    <View style={styles.wrap}>
      <View style={styles.texts}>
        <View style={styles.titleRow}>
          <Text style={styles.title} numberOfLines={2}>
            {copy.title}
          </Text>
          <Pressable
            onPress={() => setExpanded((value) => !value)}
            hitSlop={8}
            accessibilityRole="button"
            accessibilityState={{ expanded }}
            accessibilityLabel={
              expanded ? t('mobile.errorBanner.hideDetails') : t('mobile.errorBanner.details')
            }
          >
            <Text style={styles.toggle}>
              {expanded ? t('mobile.errorBanner.hideDetails') : t('mobile.errorBanner.details')}
            </Text>
          </Pressable>
        </View>
        {copy.hint ? (
          <Text style={styles.hint} accessibilityRole="text">
            {copy.hint}
          </Text>
        ) : null}
        {expanded ? (
          <View style={styles.detailBox}>
            <Text style={styles.detail} selectable>
              {detailText}
            </Text>
            <View style={styles.detailRow}>
              {retryable ? <Text style={styles.retry}>{t('mobile.retryable')}</Text> : null}
              <Pressable onPress={onCopy} hitSlop={8} accessibilityRole="button">
                <Text style={styles.copy}>
                  {copied ? t('copy.done', { count: charCount(detailText) }) : t('action.copy')}
                </Text>
              </Pressable>
            </View>
          </View>
        ) : null}
      </View>
      {actionLabel && onAction ? (
        <Pressable
          onPress={onAction}
          hitSlop={8}
          style={({ pressed }) => (pressed ? styles.pressed : null)}
        >
          <Text style={styles.action}>{actionLabel}</Text>
        </Pressable>
      ) : null}
      {onDismiss ? (
        <Pressable
          onPress={onDismiss}
          hitSlop={8}
          style={({ pressed }) => (pressed ? styles.pressed : null)}
        >
          <Text style={styles.close}>✕</Text>
        </Pressable>
      ) : null}
    </View>
  );
}

const makeStyles = (colors: Palette) =>
  StyleSheet.create({
  wrap: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.sm,
    marginHorizontal: spacing.md,
    marginBottom: spacing.sm,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.sm,
    borderRadius: radius.md,
    backgroundColor: colors.surface,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: colors.error,
  },
  texts: {
    flex: 1,
    gap: 2,
  },
  titleRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.sm,
  },
  title: {
    flexShrink: 1,
    fontSize: 12,
    lineHeight: 17,
    fontWeight: '600',
    color: colors.text,
  },
  hint: {
    fontSize: 11,
    lineHeight: 16,
    color: colors.muted,
  },
  toggle: {
    fontSize: 11,
    fontWeight: '700',
    color: colors.muted,
    textDecorationLine: 'underline',
  },
  detailBox: {
    marginTop: spacing.xs,
    gap: spacing.xs,
    paddingHorizontal: spacing.sm,
    paddingVertical: spacing.xs,
    borderRadius: radius.sm,
    backgroundColor: colors.bg,
  },
  detail: {
    fontFamily: mono,
    fontSize: 11,
    lineHeight: 16,
    color: colors.muted,
  },
  detailRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: spacing.sm,
  },
  retry: {
    paddingHorizontal: 6,
    paddingVertical: 1,
    borderRadius: 6,
    overflow: 'hidden',
    fontSize: 10,
    fontWeight: '700',
    color: colors.warn,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: colors.warn,
  },
  copy: {
    fontSize: 11,
    fontWeight: '700',
    color: colors.error,
  },
  close: {
    fontSize: 14,
    color: colors.muted,
  },
  action: {
    fontSize: 12,
    fontWeight: '700',
    color: colors.error,
  },
  pressed: {
    opacity: 0.6,
  },
  });
