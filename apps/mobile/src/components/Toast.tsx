import { useEffect } from 'react';
import { Pressable, StyleSheet, Text } from 'react-native';

import { radius, spacing, useThemedStyles, type Palette } from '../theme';

export interface ToastProps {
  /** `null` hides the toast. */
  message: string | null;
  /** Called on tap or after the 2.6 s timeout. */
  onHide(): void;
}

/**
 * One-line transient message over the list (contract §32 pin failures).
 *
 * The phone list and the iPad sidebar each own a controller (`useSessionActions`)
 * and render this at their root, so a failed pin never becomes a blocking alert:
 * the optimistic row has already been rolled back and this only explains why.
 */
export function Toast({ message, onHide }: ToastProps) {
  const styles = useThemedStyles(makeStyles);

  useEffect(() => {
    if (!message) return;
    const timer = setTimeout(onHide, 2600);
    return () => clearTimeout(timer);
  }, [message, onHide]);

  if (!message) return null;
  return (
    <Pressable
      onPress={onHide}
      accessibilityRole="alert"
      accessibilityLabel={message}
      style={styles.wrap}
      testID="session-toast"
    >
      <Text style={styles.text} numberOfLines={3}>
        {message}
      </Text>
    </Pressable>
  );
}

const makeStyles = (colors: Palette) =>
  StyleSheet.create({
    wrap: {
      position: 'absolute',
      left: spacing.lg,
      right: spacing.lg,
      bottom: spacing.lg,
      alignItems: 'center',
      paddingHorizontal: spacing.md,
      paddingVertical: spacing.sm,
      borderRadius: radius.md,
      backgroundColor: colors.elevated,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: colors.lineStrong,
      shadowColor: '#000000',
      shadowOpacity: 0.25,
      shadowRadius: 8,
      shadowOffset: { width: 0, height: 2 },
      elevation: 4,
    },
    text: {
      fontSize: 12,
      lineHeight: 17,
      color: colors.text,
      textAlign: 'center',
    },
  });
