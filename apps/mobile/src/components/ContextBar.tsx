/**
 * The context row *inside* the docked composer card:
 * `项目 · 路径 · agent · 模型 ▾`.
 *
 * It is not a strip of its own any more. The user's complaint (2026-12-07) was
 * that the input and the three selectors read as two blocks bolted together;
 * they now share one rounded, shadowed card, separated by a single 1px rule.
 * The row is chrome of the composer band — the transcript never measures it —
 * and it keeps every behaviour of the old strip:
 *
 *   - project chip → the same project picker, confirm, then `PATCH … {cwd}`;
 *   - agent chip   → T1091: opens the agent switch sheet (501/422 separated);
 *                    falls back to the explain hint only when there is no
 *                    other agent to pick;
 *   - model chip   → the existing `ModelSheet`, inert without `sessions.model`.
 *
 * The chips no longer paint a pill: text + `·` separators at 12pt faint/muted
 * ink, so three labels read as one sentence about the conversation instead of
 * three buttons competing with the input. A 390pt phone cannot fit three full
 * labels, so the row scrolls horizontally and every chip is one truncated line.
 */

import { Fragment, type ReactNode } from 'react';
import { Alert, Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';

import {
  COMPOSER_CARD_PAD_BOTTOM,
  COMPOSER_CONTEXT_CHIP_GAP,
  COMPOSER_CONTEXT_CHIP_HEIGHT,
  COMPOSER_CONTEXT_CHIP_RADIUS,
  COMPOSER_CONTEXT_DIVIDER_INSET,
  COMPOSER_CONTEXT_FONT_SIZE,
  COMPOSER_CONTEXT_HEIGHT,
} from '../composer/card-layout';
import { t } from '../i18n';
import { contextBarChips, type ContextChip, type ContextBarInput } from '../sessions/context-bar';
import { mono, useThemedStyles, type Palette } from '../theme';

export interface ContextBarProps extends Omit<ContextBarInput, 'session'> {
  session: ContextBarInput['session'];
  /** Opens the project picker (same data / grouping as the session list). */
  onOpenProjects(): void;
  /** Opens the existing `ModelSheet`; absent when `/api/info` lacks the bit. */
  onOpenModel?(): void;
  /** T1091: opens the agent switch sheet (the screen owns request/outcome). */
  onAgentPress?(): void;
  /** Leading slot: the `/loop` chip/entry (design §5) sits before the chips. */
  leading?: ReactNode;
  /**
   * Mid-turn steer copy (`⏎ 插话 · 长按 排队`), painted at the row's tail.
   * `null` the rest of the time: the input has no standing hint line any more.
   */
  hint?: string | null;
}

export function ContextBar({
  capabilities,
  transport,
  effective,
  session,
  projects,
  selectedProjectId,
  agentLabel,
  agentSupportsModel,
  onOpenProjects,
  onOpenModel,
  onAgentPress,
  leading = null,
  hint = null,
}: ContextBarProps) {
  const styles = useThemedStyles(makeStyles);
  const chips = contextBarChips({
    capabilities,
    transport,
    effective,
    session,
    projects,
    selectedProjectId,
    agentLabel,
    agentSupportsModel,
  });

  const press = (chip: ContextChip) => {
    if (chip.kind === 'project') {
      onOpenProjects();
      return;
    }
    if (chip.kind === 'agent') {
      if (onAgentPress) onAgentPress();
      else Alert.alert(t('mobile.context.agent.title'), t('mobile.context.agent.body'));
      return;
    }
    if (chip.interactive) onOpenModel?.();
  };

  return (
    <View style={styles.wrap} testID="context-bar" accessibilityLabel={t('mobile.context.barAria')}>
      {/* The card's one internal rule. Only this row needs a divider, so it is
          painted here instead of boxing the row in a second surface. */}
      <View style={styles.divider} testID="context-divider" />
      <View style={styles.row}>
        <ScrollView
          horizontal
          showsHorizontalScrollIndicator={false}
          keyboardShouldPersistTaps="handled"
          style={styles.scroller}
          contentContainerStyle={styles.chips}
        >
          {leading}
          {chips.map((chip, index) => {
            const disabled = chip.kind === 'model' && !chip.interactive;
            return (
              <Fragment key={chip.kind}>
                {index > 0 ? (
                  <Text style={styles.separator} accessibilityElementsHidden>
                    ·
                  </Text>
                ) : null}
                <Pressable
                  testID={chip.testID}
                  accessibilityRole="button"
                  accessibilityLabel={chip.aria}
                  accessibilityHint={chip.hint}
                  accessibilityState={{ disabled }}
                  disabled={disabled}
                  onPress={() => press(chip)}
                  hitSlop={10}
                  style={({ pressed }) => [
                    styles.chip,
                    pressed && !disabled ? styles.chipPressed : null,
                  ]}
                >
                  <Text
                    style={[styles.label, disabled ? styles.labelDisabled : null]}
                    numberOfLines={1}
                    ellipsizeMode={chip.kind === 'project' ? 'middle' : 'tail'}
                  >
                    {chip.label}
                  </Text>
                </Pressable>
                {chip.kind === 'model' && chip.interactive ? (
                  <Text style={styles.caret} accessibilityElementsHidden>
                    ▾
                  </Text>
                ) : null}
              </Fragment>
            );
          })}
        </ScrollView>
        {/* Only while a turn runs with a draft: the phone has no `ctrl`, so
            this line is the whole steer/queue discovery. It never owns a row
            of its own — the card is one line shorter without it. */}
        {hint ? (
          <Text style={styles.hint} numberOfLines={1} testID="context-steer-hint">
            {hint}
          </Text>
        ) : null}
      </View>
    </View>
  );
}

const makeStyles = (colors: Palette) =>
  StyleSheet.create({
    wrap: {
      flexShrink: 0,
      paddingBottom: COMPOSER_CARD_PAD_BOTTOM,
    },
    divider: {
      height: StyleSheet.hairlineWidth,
      marginHorizontal: COMPOSER_CONTEXT_DIVIDER_INSET,
      backgroundColor: colors.line,
    },
    row: {
      height: COMPOSER_CONTEXT_HEIGHT,
      flexDirection: 'row',
      alignItems: 'center',
      // The card already pads inline; the divider repeats that 14pt inset.
      paddingHorizontal: COMPOSER_CONTEXT_DIVIDER_INSET,
    },
    scroller: {
      flexShrink: 1,
    },
    chips: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: COMPOSER_CONTEXT_CHIP_GAP,
    },
    hint: {
      flexShrink: 0,
      marginLeft: COMPOSER_CONTEXT_CHIP_GAP,
      fontFamily: mono,
      fontSize: 11,
      color: colors.muted,
    },
    chip: {
      flexDirection: 'row',
      alignItems: 'center',
      flexShrink: 0,
      gap: 4,
      height: COMPOSER_CONTEXT_CHIP_HEIGHT,
      maxWidth: 150,
      paddingHorizontal: 8,
      borderRadius: COMPOSER_CONTEXT_CHIP_RADIUS,
      // Highlight the press only: on a floating card, three filled pills would
      // compete with the input (the Web chips are the same 24pt / 6pt gap).
    },
    projectChip: {
      maxWidth: 190,
    },
    agentChip: {
      maxWidth: 120,
    },
    chipPressed: {
      backgroundColor: colors.elevated,
    },
    label: {
      flexShrink: 1,
      minWidth: 0,
      fontFamily: mono,
      fontSize: COMPOSER_CONTEXT_FONT_SIZE,
      letterSpacing: 0.1,
      color: colors.muted,
    },
    labelDisabled: {
      color: colors.faint,
    },
    separator: {
      fontSize: COMPOSER_CONTEXT_FONT_SIZE,
      color: colors.faint,
    },
    caret: {
      fontSize: 9,
      lineHeight: 11,
      color: colors.faint,
    },
  });
