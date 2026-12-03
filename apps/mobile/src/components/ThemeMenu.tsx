import { Modal, Pressable, StyleSheet, Text, View, useWindowDimensions } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { t } from '../i18n';
import { useTheme, useThemedStyles, type Palette, type ThemePref } from '../theme';

/** Header-button glyph: ◐ follow system / ☀ light / ☾ dark. */
export function themeGlyph(pref: ThemePref): string {
  if (pref === 'light') return '☀';
  if (pref === 'dark') return '☾';
  return '◐';
}

const OPTIONS: readonly { pref: ThemePref; glyph: string; labelKey: string; hintKey: string }[] = [
  { pref: 'system', glyph: '◐', labelKey: 'mobile.theme.system', hintKey: 'mobile.theme.systemHint' },
  { pref: 'light', glyph: '☀', labelKey: 'mobile.theme.light', hintKey: 'mobile.theme.lightHint' },
  { pref: 'dark', glyph: '☾', labelKey: 'mobile.theme.dark', hintKey: 'mobile.theme.darkHint' },
];

export interface ThemeMenuProps {
  visible: boolean;
  onClose(): void;
}

/**
 * The one appearance panel, opened from the header button *or* the ⌘K palette.
 *
 * It is a top-anchored popover, not a bottom sheet: at 3 rows it ends well above
 * the composer on a 390pt phone, so it can never cover the input or fight the
 * keyboard. Width is clamped to the window (`min(320, width - 24)`), and it is
 * inset by the safe area, so it stays inside an iPad Split View pane too.
 */
export function ThemeMenu({ visible, onClose }: ThemeMenuProps) {
  const { pref, resolved, setPref } = useTheme();
  const styles = useThemedStyles(makeStyles);
  const insets = useSafeAreaInsets();
  const { width } = useWindowDimensions();
  const panelWidth = Math.min(320, Math.max(240, width - 24));

  const pick = (next: ThemePref) => {
    setPref(next);
    onClose();
  };

  return (
    <Modal visible={visible} transparent animationType="fade" onRequestClose={onClose}>
      <View style={styles.overlay} testID="theme-menu">
        <Pressable
          style={StyleSheet.absoluteFill}
          onPress={onClose}
          accessibilityLabel={t('mobile.theme.dismiss')}
        />
        <View
          accessibilityViewIsModal
          style={[
            styles.panel,
            { width: panelWidth, top: insets.top + 52, right: 12 },
          ]}
        >
          <View style={styles.head}>
            <Text style={styles.title}>{t('mobile.theme.title')}</Text>
            <Text style={styles.subtitle} numberOfLines={1}>
              {t('mobile.theme.subtitle')}
            </Text>
          </View>
          {OPTIONS.map((option) => {
            const selected = option.pref === pref;
            return (
              <Pressable
                key={option.pref}
                testID={`theme-option-${option.pref}`}
                onPress={() => pick(option.pref)}
                accessibilityRole="button"
                accessibilityState={{ selected }}
                accessibilityLabel={`${t(option.labelKey)} — ${t(option.hintKey)}`}
                style={({ pressed }) => [
                  styles.row,
                  selected ? styles.rowSelected : null,
                  pressed ? styles.rowPressed : null,
                ]}
              >
                <Text style={styles.glyph}>{option.glyph}</Text>
                <View style={styles.rowTexts}>
                  <Text style={[styles.rowLabel, selected ? styles.rowLabelSelected : null]}>
                    {t(option.labelKey)}
                  </Text>
                  <Text style={styles.rowHint} numberOfLines={1}>
                    {option.pref === 'system' && pref === 'system'
                      ? `${t('mobile.theme.systemHint')} · ${t(
                          resolved === 'light' ? 'mobile.theme.light' : 'mobile.theme.dark',
                        )}`
                      : t(option.hintKey)}
                  </Text>
                </View>
                {selected ? (
                  <Text style={styles.check} accessibilityElementsHidden>
                    ✓
                  </Text>
                ) : null}
              </Pressable>
            );
          })}
        </View>
      </View>
    </Modal>
  );
}

const makeStyles = (colors: Palette) =>
  StyleSheet.create({
    overlay: {
      flex: 1,
      backgroundColor: 'rgba(0,0,0,0.35)',
    },
    panel: {
      position: 'absolute',
      paddingVertical: 6,
      borderRadius: 16,
      backgroundColor: colors.elevated,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: colors.lineStrong,
      shadowColor: '#000000',
      shadowOpacity: 0.25,
      shadowRadius: 18,
      shadowOffset: { width: 0, height: 8 },
      elevation: 8,
    },
    head: {
      paddingHorizontal: 14,
      paddingTop: 8,
      paddingBottom: 6,
      gap: 2,
    },
    title: {
      fontSize: 13,
      fontWeight: '700',
      color: colors.text,
    },
    subtitle: {
      fontSize: 10,
      color: colors.faint,
    },
    row: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 10,
      minHeight: 52,
      marginHorizontal: 6,
      paddingHorizontal: 10,
      borderRadius: 12,
    },
    rowSelected: {
      backgroundColor: colors.selected,
    },
    rowPressed: {
      opacity: 0.7,
    },
    glyph: {
      width: 22,
      textAlign: 'center',
      fontSize: 16,
      color: colors.text,
    },
    rowTexts: {
      flex: 1,
      gap: 1,
    },
    rowLabel: {
      fontSize: 14,
      color: colors.text,
    },
    rowLabelSelected: {
      fontWeight: '700',
    },
    rowHint: {
      fontSize: 10,
      color: colors.faint,
    },
    check: {
      fontSize: 13,
      color: colors.indigoText,
    },
  });
