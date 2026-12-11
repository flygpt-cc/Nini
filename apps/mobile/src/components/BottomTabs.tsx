import { Pressable, StyleSheet, Text, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { TABS, TABS_TEST_ID, type TabId } from '../layout/bottom-tabs';
import { t } from '../i18n';
import { spacing, useThemedStyles, type Palette } from '../theme';

export interface BottomTabsProps {
  active: TabId;
  /** Called with the tapped tab. The shell owns the state (never a remount). */
  onChange(id: TabId): void;
}

/**
 * 常驻底部 tab 栏 — 对话 / 娱乐 / 创作.
 *
 * 三个 tab 一直在这里（不是路由、不是弹层）：手机上没有别的主导航，切换只换
 * 前景面板（见 `layout/bottom-tabs.ts` 的 `paneDisplay`）。
 *
 * 安全区：`paddingBottom` 用 `insets.bottom` 顶起来，home indicator 之上才是
 * 可点区域；bar 本身固定在 shell 的最下面，把 `body` 挤上去而不是盖住它，
 * 所以会话列表的最后一屏永远滚得出来。
 */
export function BottomTabs({ active, onChange }: BottomTabsProps) {
  const styles = useThemedStyles(makeStyles);
  const insets = useSafeAreaInsets();

  return (
    <View
      testID={TABS_TEST_ID}
      accessibilityRole="tablist"
      style={[styles.root, { paddingBottom: insets.bottom }]}
    >
      {TABS.map((tab) => {
        const selected = tab.id === active;
        return (
          <Pressable
            key={tab.id}
            testID={tab.testID}
            accessibilityRole="tab"
            accessibilityState={{ selected }}
            accessibilityLabel={t(tab.labelKey)}
            onPress={() => onChange(tab.id)}
            style={({ pressed }) => [styles.tab, pressed ? styles.pressed : null]}
          >
            <Text style={[styles.glyph, selected ? styles.glyphOn : null]} aria-hidden>
              {tab.glyph}
            </Text>
            <Text numberOfLines={1} style={[styles.label, selected ? styles.labelOn : null]}>
              {t(tab.labelKey)}
            </Text>
            {/* Selection is a 2pt rule over the label, the same rail language the
                rest of the app uses — no filled pill, no colour block. */}
            <View style={[styles.marker, selected ? styles.markerOn : null]} />
          </Pressable>
        );
      })}
    </View>
  );
}

const makeStyles = (colors: Palette) =>
  StyleSheet.create({
    root: {
      flexDirection: 'row',
      alignItems: 'stretch',
      flex: 0,
      borderTopWidth: StyleSheet.hairlineWidth,
      borderTopColor: colors.line,
      backgroundColor: colors.elevated,
    },
    tab: {
      flex: 1,
      minWidth: 0,
      alignItems: 'center',
      justifyContent: 'center',
      paddingTop: 8,
      paddingBottom: 6,
      paddingHorizontal: spacing.sm,
      gap: 2,
    },
    pressed: {
      opacity: 0.6,
    },
    glyph: {
      fontSize: 17,
      lineHeight: 20,
      color: colors.faint,
    },
    glyphOn: {
      color: colors.text,
    },
    label: {
      fontSize: 10,
      lineHeight: 13,
      fontWeight: '600',
      color: colors.faint,
    },
    labelOn: {
      color: colors.text,
    },
    marker: {
      marginTop: 3,
      width: 16,
      height: 2,
      borderRadius: 1,
      backgroundColor: 'transparent',
    },
    markerOn: {
      backgroundColor: colors.indigo,
    },
  });
