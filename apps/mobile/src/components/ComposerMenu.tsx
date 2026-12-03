import { Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';

import { spacing, useThemedStyles, type Palette } from '../theme';

/**
 * The mobile completion sheet: `/` commands and `@` paths.
 *
 * Rendered in normal flow directly above the composer, so it sits *above the
 * keyboard* (the chat screen already reserves the keyboard overlap) and never
 * covers the input. Every row is 44 pt tall — the platform minimum touch target
 * — and taps keep the keyboard open (`keyboardShouldPersistTaps`).
 */

export interface ComposerRow {
  key: string;
  kind: 'command' | 'file' | 'hint';
  label: string;
  detail?: string;
  icon?: string;
  commandId?: string;
  path?: string;
  pathKind?: 'file' | 'dir';
}

export interface ComposerMenuProps {
  title: string;
  rows: ComposerRow[];
  onPick(row: ComposerRow): void;
}

export function ComposerMenu({ title, rows, onPick }: ComposerMenuProps) {
  const styles = useThemedStyles(makeStyles);
  return (
    <View style={styles.menu} testID="composer-menu">
      <Text style={styles.title} numberOfLines={1}>
        {title}
      </Text>
      <ScrollView
        style={styles.list}
        keyboardShouldPersistTaps="always"
        keyboardDismissMode="none"
      >
        {rows.map((row) => (
          <Pressable
            key={row.key}
            testID={`composer-row-${row.key}`}
            accessibilityRole="button"
            accessibilityLabel={row.label}
            onPress={() => onPick(row)}
            style={({ pressed }) => [styles.row, pressed ? styles.pressed : null]}
          >
            <Text style={styles.icon}>{row.icon ?? (row.kind === 'command' ? '/' : '·')}</Text>
            <Text style={[styles.label, row.kind === 'hint' ? styles.hintLabel : null]} numberOfLines={1}>
              {row.label}
            </Text>
            {row.detail ? (
              <Text style={styles.detail} numberOfLines={1}>
                {row.detail}
              </Text>
            ) : null}
          </Pressable>
        ))}
      </ScrollView>
    </View>
  );
}

const makeStyles = (colors: Palette) =>
  StyleSheet.create({
  menu: {
    maxHeight: 264,
    backgroundColor: colors.surface,
    borderTopWidth: StyleSheet.hairlineWidth,
    borderTopColor: colors.lineStrong,
  },
  title: {
    paddingHorizontal: spacing.md,
    paddingTop: spacing.xs,
    paddingBottom: 2,
    fontSize: 10,
    letterSpacing: 0.8,
    textTransform: 'uppercase',
    color: colors.faint,
  },
  list: {
    flexGrow: 0,
  },
  row: {
    minHeight: 44,
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.sm,
    paddingHorizontal: spacing.md,
    borderTopWidth: StyleSheet.hairlineWidth,
    borderTopColor: colors.line,
  },
  pressed: {
    backgroundColor: colors.inlineCodeBg,
  },
  icon: {
    width: 16,
    textAlign: 'center',
    fontSize: 12,
    color: colors.muted,
  },
  label: {
    flexShrink: 1,
    fontSize: 13,
    color: colors.text,
  },
  hintLabel: {
    color: colors.muted,
  },
  detail: {
    marginLeft: 'auto',
    maxWidth: '45%',
    fontSize: 11,
    color: colors.faint,
  },
  });
