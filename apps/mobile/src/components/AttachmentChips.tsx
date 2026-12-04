/**
 * Thumbnail chips for the composer's pending images.
 *
 * Each chip is one picked image: preview, remove (✕), spinner while it is being
 * prepared/uploaded, and a retry affordance when the upload failed. The counter
 * on the left is `n/max`; the limit (`4 × 10 MiB` or `2 × 1.5 MiB`) is appended
 * once there is at least one image, so the budget is visible before it bites.
 */

import {
  ActivityIndicator,
  Image,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  View,
} from 'react-native';

import { t } from '../i18n';
import {
  COMPOSER_CHIP_GAP,
  COMPOSER_CHIP_RADIUS,
  COMPOSER_CHIP_SIZE,
} from '../composer/card-layout';
import { radius, spacing, useThemedStyles, type Palette } from '../theme';
import type { ImageAttachmentsApi, PendingImage } from '../uploads/useImageAttachments';

const CHIP = COMPOSER_CHIP_SIZE;

function Chip({
  item,
  onRemove,
  onRetry,
}: {
  item: PendingImage;
  onRemove: () => void;
  onRetry: () => void;
}) {
  const styles = useThemedStyles(makeStyles);
  const failed = item.status === 'error';
  return (
    <View style={styles.chip}>
      <Image source={{ uri: item.previewUri }} style={styles.thumb} resizeMode="cover" />
      {item.status === 'preparing' ? (
        <View style={styles.overlay}>
          <ActivityIndicator size="small" color="#FFFFFF" />
        </View>
      ) : null}
      {failed ? (
        <Pressable
          onPress={onRetry}
          style={styles.overlay}
          accessibilityRole="button"
          accessibilityLabel={t('mobile.upload.retry')}
          testID="attachment-chip-retry"
        >
          <Text style={styles.retryGlyph}>!</Text>
          <Text style={styles.retryText}>{t('mobile.upload.retry')}</Text>
        </Pressable>
      ) : null}
      <Pressable
        onPress={onRemove}
        hitSlop={8}
        accessibilityRole="button"
        accessibilityLabel={t('mobile.upload.remove', { name: item.name })}
        testID="attachment-chip-remove"
        style={styles.remove}
      >
        <Text style={styles.removeGlyph}>✕</Text>
      </Pressable>
      {failed ? (
        <Text style={styles.errorText} numberOfLines={2}>
          {item.errorText ?? t('mobile.upload.failed')}
        </Text>
      ) : null}
    </View>
  );
}

export function AttachmentChips({ api }: { api: ImageAttachmentsApi }) {
  const styles = useThemedStyles(makeStyles);
  if (api.items.length === 0) return null;
  return (
    <View style={styles.row} testID="attachment-chips">
      <Text style={styles.counter} testID="attachment-counter">
        {t('mobile.upload.counter', { count: api.count, max: api.maxImages })}
      </Text>
      <ScrollView
        horizontal
        showsHorizontalScrollIndicator={false}
        keyboardShouldPersistTaps="always"
        contentContainerStyle={styles.list}
      >
        {api.items.map((item) => (
          <Chip
            key={item.key}
            item={item}
            onRemove={() => api.remove(item.key)}
            onRetry={() => void api.retry(item.key)}
          />
        ))}
      </ScrollView>
      <Text style={styles.limit} numberOfLines={1}>
        {api.limitLabel}
      </Text>
    </View>
  );
}

const makeStyles = (colors: Palette) =>
  StyleSheet.create({
    row: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: spacing.sm,
      paddingTop: spacing.xs,
    },
    counter: {
      fontSize: 10,
      fontWeight: '700',
      color: colors.muted,
    },
    list: {
      flexDirection: 'row',
      alignItems: 'flex-start',
      gap: COMPOSER_CHIP_GAP,
      paddingRight: spacing.sm,
    },
    chip: {
      width: CHIP,
      gap: 2,
    },
    thumb: {
      width: CHIP,
      height: CHIP,
      borderRadius: COMPOSER_CHIP_RADIUS,
      backgroundColor: colors.inlineCodeBg,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: colors.lineStrong,
    },
    overlay: {
      position: 'absolute',
      top: 0,
      left: 0,
      width: CHIP,
      height: CHIP,
      borderRadius: COMPOSER_CHIP_RADIUS,
      backgroundColor: 'rgba(0,0,0,0.55)',
      alignItems: 'center',
      justifyContent: 'center',
      gap: 1,
    },
    retryGlyph: {
      fontSize: 15,
      fontWeight: '800',
      color: '#FFFFFF',
    },
    retryText: {
      fontSize: 9,
      color: '#FFFFFF',
    },
    remove: {
      position: 'absolute',
      top: 2,
      right: 2,
      width: 18,
      height: 18,
      borderRadius: radius.pill,
      backgroundColor: colors.elevated,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: colors.lineStrong,
      alignItems: 'center',
      justifyContent: 'center',
    },
    removeGlyph: {
      fontSize: 9,
      fontWeight: '700',
      color: colors.text,
    },
    errorText: {
      fontSize: 9,
      color: colors.error,
    },
    limit: {
      flexShrink: 1,
      fontSize: 10,
      color: colors.faint,
    },
  });
