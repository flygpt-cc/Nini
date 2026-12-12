/**
 * The `＋` attach menu: photo library / camera (`docs/UPLOADS.md`).
 *
 * Rendered in normal flow directly above the chips, inside the composer card —
 * *not* a `Modal`: a native picker presented while a modal is dismissing is the
 * classic "attempt to present … while a presentation is in progress" bug, and
 * an in-flow panel keeps the keyboard, the draft and the input focus exactly
 * where they were. Two 38pt rows, the same hairline panel as `ComposerMenu`, so
 * the two sheets read as one family.
 *
 * Both rows sit on the same slot budget (`maxImages`), so each one quotes the
 * transport's limit — the camera is not a way around the 4 × 10 MiB cap.
 */

import { Pressable, StyleSheet, Text, View } from 'react-native';

import { MENU_ROW_HEIGHT } from '../composer/menu-layout';
import { t } from '../i18n';
import { radius, spacing, useThemedStyles, type Palette } from '../theme';

export interface AttachMenuProps {
  /** `4 × 10 MiB` / `2 × 1.5 MiB` — quoted on both rows. */
  limitLabel: string;
  onPickLibrary(): void;
  onTakePhoto(): void;
}

export function AttachMenu({ limitLabel, onPickLibrary, onTakePhoto }: AttachMenuProps) {
  const styles = useThemedStyles(makeStyles);
  const rows = [
    {
      key: 'library',
      glyph: '▤',
      label: t('mobile.upload.library'),
      detail: t('mobile.upload.addHint', { limit: limitLabel }),
      onPress: onPickLibrary,
    },
    {
      key: 'camera',
      glyph: '◉',
      label: t('mobile.upload.camera'),
      detail: t('mobile.upload.cameraHint', { limit: limitLabel }),
      onPress: onTakePhoto,
    },
  ];
  return (
    <View testID="attach-menu" style={styles.menu}>
      {rows.map((row) => (
        <Pressable
          key={row.key}
          testID={`attach-menu-${row.key}`}
          accessibilityRole="button"
          accessibilityLabel={`${row.label} — ${row.detail}`}
          onPress={row.onPress}
          style={({ pressed }) => [styles.row, pressed ? styles.pressed : null]}
        >
          <Text style={styles.icon}>{row.glyph}</Text>
          <Text style={styles.label} numberOfLines={1}>
            {row.label}
          </Text>
          <Text style={styles.detail} numberOfLines={1}>
            {row.detail}
          </Text>
        </Pressable>
      ))}
    </View>
  );
}

const makeStyles = (colors: Palette) =>
  StyleSheet.create({
    menu: {
      // Matches the `/` sheet: one row of air above, hairline border, small
      // radius; the parent supplies the horizontal insets.
      marginBottom: spacing.xs,
      borderRadius: radius.sm,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: colors.lineStrong,
      backgroundColor: colors.surface,
      overflow: 'hidden',
    },
    row: {
      // 38pt rows like `ComposerMenu`; the panel is two rows, so it never needs
      // to scroll and never reaches the sheet floor height.
      minHeight: MENU_ROW_HEIGHT,
      flexDirection: 'row',
      alignItems: 'center',
      gap: spacing.xs,
      paddingHorizontal: spacing.md,
    },
    pressed: {
      backgroundColor: colors.selected,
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
    detail: {
      marginLeft: 'auto',
      // The row is ~300dp wide on a 360dp phone: 50% for the hint leaves the
      // label (Photo library / 从相册选择) room to finish, and only the hint
      // is ever ellipsised.
      maxWidth: '50%',
      fontSize: 11,
      color: colors.faint,
      textAlign: 'right',
    },
  });
