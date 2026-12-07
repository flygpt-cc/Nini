/**
 * One compact strip under the composer: `▤ 项目 · 路径 | ◆ agent | ◇ 模型`.
 *
 * It replaces the three context lines that used to crowd the chat header. The
 * strip is chrome of the composer band — the transcript never measures it, so
 * scrolling, the follow anchor and the reasoning block are untouched.
 *
 * A 390pt phone cannot fit three full labels, so the row scrolls horizontally
 * and every chip is a single truncated line (`numberOfLines={1}`, middle
 * ellipsis for the project). Nothing wraps, nothing pushes the others away.
 */

import { Alert, Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';

import { t } from '../i18n';
import { contextBarChips, type ContextChip, type ContextBarInput } from '../sessions/context-bar';
import { mono, radius, spacing, useThemedStyles, type Palette } from '../theme';

export interface ContextBarProps extends Omit<ContextBarInput, 'session'> {
  session: ContextBarInput['session'];
  /** Opens the project picker (same data / grouping as the session list). */
  onOpenProjects(): void;
  /** Opens the existing `ModelSheet`; absent when `/api/info` lacks the bit. */
  onOpenModel?(): void;
  /** Where the “agent is fixed” hint goes (the native Alert). */
  onAgentHint?(): void;
}

export function ContextBar({
  capabilities,
  session,
  projects,
  selectedProjectId,
  agentLabel,
  onOpenProjects,
  onOpenModel,
  onAgentHint,
}: ContextBarProps) {
  const styles = useThemedStyles(makeStyles);
  const chips = contextBarChips({
    capabilities,
    session,
    projects,
    selectedProjectId,
    agentLabel,
  });

  const press = (chip: ContextChip) => {
    if (chip.kind === 'project') {
      onOpenProjects();
      return;
    }
    if (chip.kind === 'agent') {
      if (onAgentHint) onAgentHint();
      else Alert.alert(t('mobile.context.agent.title'), t('mobile.context.agent.body'));
      return;
    }
    if (chip.interactive) onOpenModel?.();
  };

  return (
    <View style={styles.wrap} testID="context-bar" accessibilityLabel={t('mobile.context.barAria')}>
      <ScrollView
        horizontal
        showsHorizontalScrollIndicator={false}
        keyboardShouldPersistTaps="handled"
        contentContainerStyle={styles.row}
      >
        {chips.map((chip) => {
          const disabled = chip.kind === 'model' && !chip.interactive;
          return (
            <Pressable
              key={chip.kind}
              testID={chip.testID}
              accessibilityRole="button"
              accessibilityLabel={chip.aria}
              accessibilityState={{ disabled }}
              disabled={disabled}
              onPress={() => press(chip)}
              hitSlop={6}
              style={({ pressed }) => [
                styles.chip,
                chip.kind === 'project' ? styles.projectChip : null,
                chip.kind === 'agent' ? styles.agentChip : null,
                disabled ? styles.chipDisabled : null,
                pressed && !disabled ? styles.chipPressed : null,
              ]}
            >
              <Text style={[styles.glyph, disabled ? styles.textDisabled : null]}>
                {chip.glyph}
              </Text>
              <Text
                style={[styles.label, disabled ? styles.textDisabled : null]}
                numberOfLines={1}
                ellipsizeMode={chip.kind === 'project' ? 'middle' : 'tail'}
              >
                {chip.label}
              </Text>
            </Pressable>
          );
        })}
      </ScrollView>
    </View>
  );
}

const makeStyles = (colors: Palette) =>
  StyleSheet.create({
    wrap: {
      paddingHorizontal: spacing.lg,
      paddingBottom: spacing.xs,
    },
    row: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: spacing.sm,
    },
    chip: {
      flexDirection: 'row',
      alignItems: 'center',
      flexShrink: 0,
      gap: 4,
      height: 26,
      maxWidth: 150,
      paddingHorizontal: spacing.sm,
      borderRadius: radius.pill,
      backgroundColor: colors.elevated,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: colors.line,
    },
    projectChip: {
      maxWidth: 190,
    },
    agentChip: {
      maxWidth: 120,
    },
    chipPressed: {
      backgroundColor: colors.selected,
    },
    chipDisabled: {
      opacity: 0.55,
    },
    glyph: {
      fontSize: 10,
      color: colors.faint,
    },
    label: {
      flexShrink: 1,
      minWidth: 0,
      fontFamily: mono,
      fontSize: 11,
      color: colors.text,
    },
    textDisabled: {
      color: colors.muted,
    },
  });
