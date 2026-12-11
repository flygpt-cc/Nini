import { StyleSheet, Text, View } from 'react-native';

import { t } from '../i18n';
import { spacing, useThemedStyles, type Palette } from '../theme';

/**
 * 创作 — skeleton only (T659).
 *
 * Same rule as 娱乐: one icon, one title, one line of copy, nothing else. No
 * list, no editor, no backend call — the empty state is the whole screen.
 */
export function CreationScreen() {
  const styles = useThemedStyles(makeStyles);
  return (
    <View testID="creation-empty" style={styles.root}>
      <Text style={styles.glyph} aria-hidden>
        ◇
      </Text>
      <Text style={styles.title}>{t('creation.empty.title')}</Text>
      <Text style={styles.body}>{t('creation.empty.body')}</Text>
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
