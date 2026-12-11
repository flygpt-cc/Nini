import { StyleSheet, Text, View } from 'react-native';

import { t } from '../i18n';
import { spacing, useThemedStyles, type Palette } from '../theme';

/**
 * 娱乐 — skeleton only (T659).
 *
 * Deliberately empty: no list, no fake rows, no request. The version that ships
 * here only promises the destination exists (icon + title + one line of copy);
 * the real feature is a separate task. Keeping it free of `useStore` / `fetch`
 * is what makes that promise honest, and the test asserts it.
 */
export function EntertainmentScreen() {
  const styles = useThemedStyles(makeStyles);
  return (
    <View testID="entertainment-empty" style={styles.root}>
      <Text style={styles.glyph} aria-hidden>
        ◆
      </Text>
      <Text style={styles.title}>{t('entertainment.empty.title')}</Text>
      <Text style={styles.body}>{t('entertainment.empty.body')}</Text>
    </View>
  );
}

const makeStyles = (colors: Palette) =>
  StyleSheet.create({
    root: {
      flex: 1,
      alignItems: 'center',
      justifyContent: 'center',
      gap: spacing.sm,
      paddingHorizontal: spacing.xl,
      paddingVertical: spacing.xl,
      backgroundColor: colors.bg,
    },
    glyph: {
      fontSize: 34,
      lineHeight: 40,
      color: colors.lineStrong,
    },
    title: {
      fontSize: 16,
      fontWeight: '600',
      color: colors.text,
      textAlign: 'center',
    },
    body: {
      maxWidth: 320,
      fontSize: 12,
      lineHeight: 19,
      color: colors.faint,
      textAlign: 'center',
    },
  });
