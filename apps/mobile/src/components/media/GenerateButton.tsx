/**
 * The only 「生成」 entry — and it exists only with `media.generate`.
 *
 * Without the bit the component renders the reason (`未配置生成器`), not a
 * disabled-looking button and definitely not a spinner. With the bit it posts
 * to the generate route and shows a real in-flight state while the request is
 * actually running.
 */

import { useState } from 'react';
import { ActivityIndicator, Pressable, StyleSheet, Text, View } from 'react-native';

import { t } from '../../i18n';
import { requestMediaGenerate } from '../../media/api';
import { generateBlockReason, mediaCaps } from '../../media/capabilities';
import { MEDIA_TOUCH_TARGET } from '../../media/player';
import { useStore } from '../../store/StoreProvider';
import { radius, spacing, useThemedStyles, type Palette } from '../../theme';

export interface GenerateButtonProps {
  sessionId: string;
}

export function GenerateButton({ sessionId }: GenerateButtonProps) {
  const styles = useThemedStyles(makeStyles);
  const { api, capabilities } = useStore();
  const blocked = generateBlockReason(mediaCaps(capabilities));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  if (blocked) {
    return (
      <View style={styles.blocked} testID="media-generate-blocked">
        <Text style={styles.blockedText}>{t('mobile.media.generatorMissing')}</Text>
      </View>
    );
  }

  const run = async () => {
    if (!api || busy) return;
    setBusy(true);
    setError(null);
    const result = await requestMediaGenerate(api.transport, { sessionId });
    if (!result.ok) setError(t('mobile.media.generateFailed'));
    setBusy(false);
  };

  return (
    <View style={styles.root}>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={t('mobile.media.generate')}
        accessibilityState={{ disabled: busy, busy }}
        testID="media-generate"
        disabled={busy}
        onPress={() => {
          void run();
        }}
        style={({ pressed }) => [styles.button, pressed ? styles.pressed : null]}
      >
        {busy ? (
          <ActivityIndicator size="small" color={styles.buttonText.color} />
        ) : (
          <Text style={styles.buttonText}>{t('mobile.media.generate')}</Text>
        )}
      </Pressable>
      {error ? <Text style={styles.error}>{error}</Text> : null}
    </View>
  );
}

const makeStyles = (colors: Palette) =>
  StyleSheet.create({
    root: {
      gap: spacing.xs,
    },
    button: {
      minHeight: MEDIA_TOUCH_TARGET,
      minWidth: MEDIA_TOUCH_TARGET,
      alignItems: 'center',
      justifyContent: 'center',
      paddingHorizontal: spacing.lg,
      borderRadius: radius.pill,
      backgroundColor: colors.primary,
    },
    buttonText: {
      fontSize: 14,
      fontWeight: '600',
      color: colors.onPrimary,
    },
    pressed: {
      opacity: 0.7,
    },
    error: {
      fontSize: 12,
      color: colors.error,
    },
    blocked: {
      minHeight: MEDIA_TOUCH_TARGET,
      justifyContent: 'center',
      paddingHorizontal: spacing.md,
      borderRadius: radius.md,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: colors.line,
      backgroundColor: colors.surface,
    },
    blockedText: {
      fontSize: 13,
      color: colors.faint,
    },
  });
