import { Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';

import {
  MENU_CAPTION_HEIGHT,
  MENU_GAP,
  MENU_GUTTER,
  MENU_ROW_HEIGHT,
  sheetPanelMaxHeight,
} from '../composer/menu-layout';
import { t } from '../i18n';
import { radius, spacing, useThemedStyles, type Palette } from '../theme';

/**
 * The mobile completion sheet: `/` commands and `@` paths.
 *
 * Rendered in normal flow directly above the composer, so it sits *above the
 * keyboard* — the chat screen reserves the keyboard overlap and hands us a
 * `maxHeight` computed from what is actually left over (`composerLayout`), so a
 * tall Chinese keyboard never pushes the input underneath itself.
 *
 * Shape: a compact floating panel — 12pt gutters, hairline border, 8pt corner —
 * a 10pt micro caption, then 38pt rows that scroll after five. Descriptions sit
 * right-aligned on the same line, single-line and ellipsised: the sheet stays
 * ~1/5 of the screen instead of the old full-bleed 264pt list. Taps keep the
 * keyboard open (`keyboardShouldPersistTaps`).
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
  /** Space this panel may occupy (from `composerLayout`), incl. the caption. */
  maxHeight: number;
  /** Panel width in points; 0 = full width minus gutters. */
  width?: number;
}

export function ComposerMenu({ title, rows, onPick, maxHeight, width }: ComposerMenuProps) {
  const styles = useThemedStyles(makeStyles);
  // Snap the panel to whole rows: a half-clipped row reads as a rendering bug,
  // a clean edge reads as "the list scrolls".
  const panelMax = sheetPanelMaxHeight(maxHeight);
  const listHeight = Math.max(MENU_ROW_HEIGHT, panelMax - MENU_CAPTION_HEIGHT);
  if (panelMax <= 0) return null;
  return (
    <View
      testID="composer-menu"
      style={[
        styles.menu,
        width && width > 0 ? { width, alignSelf: 'center' } : styles.stretch,
        { maxHeight: panelMax },
      ]}
    >
      <Text style={styles.caption} numberOfLines={1} testID="composer-menu-caption">
        {title} · {t('mobile.composer.menu.captionFilter')}
      </Text>
      <ScrollView
        style={[styles.list, { maxHeight: listHeight }]}
        keyboardShouldPersistTaps="always"
        keyboardDismissMode="none"
        bounces={false}
      >
        {rows.map((row) =>
          row.kind === 'hint' ? (
            <View key={row.key} style={styles.hintRow} testID={`composer-row-${row.key}`}>
              <Text style={styles.hint} numberOfLines={1}>
                {row.label}
              </Text>
            </View>
          ) : (
            <Pressable
              key={row.key}
              testID={`composer-row-${row.key}`}
              accessibilityRole="button"
              accessibilityLabel={row.detail ? `${row.label} — ${row.detail}` : row.label}
              onPress={() => onPick(row)}
              style={({ pressed }) => [styles.row, pressed ? styles.pressed : null]}
            >
              {/* Commands carry their own `/` in the label, so only file rows
                  (which have a language glyph) get a glyph column. */}
              {row.icon ? <Text style={styles.icon}>{row.icon}</Text> : null}
              <Text style={styles.label} numberOfLines={1}>
                <Text style={styles.trigger}>{row.label.slice(0, 1)}</Text>
                {row.label.slice(1)}
              </Text>
              {row.detail ? (
                <Text style={styles.detail} numberOfLines={1}>
                  {row.detail}
                </Text>
              ) : null}
            </Pressable>
          ),
        )}
      </ScrollView>
    </View>
  );
}

const makeStyles = (colors: Palette) =>
  StyleSheet.create({
    menu: {
      marginBottom: MENU_GAP,
      backgroundColor: colors.surface,
      borderRadius: radius.sm,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: colors.lineStrong,
      overflow: 'hidden',
    },
    stretch: {
      alignSelf: 'stretch',
      marginHorizontal: MENU_GUTTER,
    },
    caption: {
      height: MENU_CAPTION_HEIGHT,
      paddingHorizontal: spacing.md,
      paddingTop: 5,
      fontSize: 9,
      letterSpacing: 0.6,
      textTransform: 'uppercase',
      color: colors.faint,
    },
    list: {
      flexGrow: 0,
    },
    row: {
      height: MENU_ROW_HEIGHT,
      flexDirection: 'row',
      alignItems: 'center',
      gap: spacing.xs,
      paddingHorizontal: spacing.md,
      borderTopWidth: StyleSheet.hairlineWidth,
      borderTopColor: colors.line,
    },
    pressed: {
      backgroundColor: colors.selected,
    },
    hintRow: {
      minHeight: MENU_ROW_HEIGHT,
      justifyContent: 'center',
      paddingHorizontal: spacing.md,
      borderTopWidth: StyleSheet.hairlineWidth,
      borderTopColor: colors.line,
    },
    hint: {
      fontSize: 12,
      color: colors.muted,
    },
    icon: {
      width: 14,
      textAlign: 'center',
      fontSize: 11,
      color: colors.faint,
    },
    label: {
      flexShrink: 1,
      fontSize: 13,
      color: colors.text,
    },
    trigger: {
      color: colors.faint,
    },
    detail: {
      marginLeft: 'auto',
      maxWidth: '48%',
      fontSize: 11,
      color: colors.faint,
      textAlign: 'right',
    },
  });
