/**
 * T1091 — rebind the open session's agent (`PATCH /api/sessions/{id} {agent}`).
 *
 * Presentational only: the screen owns the request and the outcome. Two
 * refusals are rendered differently, exactly like the web console:
 *
 *   - `unsupported` (501): one sentence, **no** choices and no control to try
 *     again (the daemon has no rebind hook);
 *   - `not_available` (422): the sentence plus one-click options from the
 *     outcome (`outcome.options`, derived from `/api/agents`);
 *   - `failed` (anything else): the sentence and the ordinary choices stay so
 *     another agent can still be picked.
 */

import { Modal, Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';

import { t } from '../i18n';
import type { SwitchAgentOption, SwitchAgentOutcome } from '../sessions/session-agent';
import { mono, radius, spacing, useThemedStyles, type Palette } from '../theme';

export interface AgentSwitchSheetProps {
  visible: boolean;
  choices: readonly SwitchAgentOption[];
  outcome: SwitchAgentOutcome | null;
  /** The id currently being switched to, or `null`. */
  busy: string | null;
  onClose(): void;
  onPick(agentId: string): void;
}

export function AgentSwitchSheet({
  visible,
  choices,
  outcome,
  busy,
  onClose,
  onPick,
}: AgentSwitchSheetProps) {
  const styles = useThemedStyles(makeStyles);
  const showChoices = !outcome || outcome.kind === 'failed';
  const available = outcome && outcome.kind === 'not_available' ? (outcome.options ?? []) : [];

  return (
    <Modal visible={visible} transparent animationType="fade" onRequestClose={onClose}>
      <Pressable
        style={styles.backdrop}
        onPress={onClose}
        accessibilityLabel={t('mobile.context.agent.switchTitle')}
      />
      <View style={styles.sheet} accessibilityViewIsModal testID="agent-switch-menu">
        <View style={styles.grab} />
        <View style={styles.head}>
          <Text style={styles.title}>{t('mobile.context.agent.switchTitle')}</Text>
          <Pressable onPress={onClose} hitSlop={12} accessibilityLabel={t('action.cancel')}>
            <Text style={styles.close}>×</Text>
          </Pressable>
        </View>

        <ScrollView style={styles.body} contentContainerStyle={styles.bodyContent}>
          {busy !== null ? (
            <Text style={styles.busy} testID="agent-switch-busy">
              {t('mobile.context.agent.switching')}
            </Text>
          ) : null}

          {showChoices ? (
            <View style={styles.options} testID="agent-switch-options">
              {choices.map((choice) => (
                <Pressable
                  key={choice.id}
                  testID={`agent-switch-option-${choice.id}`}
                  disabled={busy !== null}
                  onPress={() => onPick(choice.id)}
                  accessibilityRole="button"
                  accessibilityLabel={choice.label}
                  accessibilityState={{ disabled: busy !== null, busy: busy === choice.id }}
                  style={({ pressed }) => [
                    styles.option,
                    pressed ? styles.optionPressed : null,
                    busy !== null ? styles.optionDisabled : null,
                  ]}
                >
                  <Text style={styles.optionLabel} numberOfLines={1}>
                    {choice.label}
                  </Text>
                  <Text style={styles.optionId} numberOfLines={1}>
                    {choice.id}
                  </Text>
                </Pressable>
              ))}
            </View>
          ) : null}

          {outcome ? (
            <View style={styles.result} testID={`agent-switch-${outcome.kind}`}>
              <Text style={styles.resultText}>{outcome.message}</Text>
              {available.length > 0 ? (
                <View style={styles.options} testID="agent-switch-available">
                  {available.map((option) => (
                    <Pressable
                      key={option.id}
                      testID={`agent-switch-pick-${option.id}`}
                      disabled={busy !== null}
                      onPress={() => onPick(option.id)}
                      accessibilityRole="button"
                      accessibilityLabel={option.label}
                      accessibilityState={{ disabled: busy !== null }}
                      style={({ pressed }) => [
                        styles.option,
                        pressed ? styles.optionPressed : null,
                        busy !== null ? styles.optionDisabled : null,
                      ]}
                    >
                      <Text style={styles.optionLabel} numberOfLines={1}>
                        {option.label}
                      </Text>
                      <Text style={styles.optionId} numberOfLines={1}>
                        {option.id}
                      </Text>
                    </Pressable>
                  ))}
                </View>
              ) : null}
            </View>
          ) : null}
        </ScrollView>
      </View>
    </Modal>
  );
}

const makeStyles = (colors: Palette) =>
  StyleSheet.create({
    backdrop: {
      position: 'absolute',
      top: 0,
      left: 0,
      right: 0,
      bottom: 0,
      backgroundColor: 'rgba(0,0,0,0.72)',
    },
    sheet: {
      position: 'absolute',
      left: 0,
      right: 0,
      bottom: 0,
      maxHeight: '70%',
      backgroundColor: colors.elevated,
      borderTopWidth: StyleSheet.hairlineWidth,
      borderColor: colors.lineStrong,
      borderTopLeftRadius: radius.lg,
      borderTopRightRadius: radius.lg,
      paddingBottom: spacing.lg,
    },
    grab: {
      alignSelf: 'center',
      width: 36,
      height: 4,
      marginTop: spacing.sm,
      borderRadius: 2,
      backgroundColor: colors.lineStrong,
    },
    head: {
      flexDirection: 'row',
      alignItems: 'center',
      paddingHorizontal: spacing.lg,
      paddingVertical: spacing.sm,
      gap: spacing.sm,
    },
    title: {
      flex: 1,
      fontSize: 15,
      fontWeight: '700',
      color: colors.text,
    },
    close: {
      fontSize: 20,
      color: colors.muted,
      paddingHorizontal: 4,
    },
    body: {
      flexGrow: 0,
    },
    bodyContent: {
      paddingHorizontal: spacing.lg,
      paddingBottom: spacing.md,
      gap: spacing.sm,
    },
    busy: {
      fontSize: 12,
      color: colors.muted,
    },
    options: {
      gap: 4,
    },
    option: {
      flexDirection: 'row',
      alignItems: 'baseline',
      justifyContent: 'space-between',
      gap: spacing.sm,
      paddingVertical: 10,
      paddingHorizontal: spacing.md,
      borderRadius: radius.sm,
    },
    optionPressed: {
      backgroundColor: colors.selected,
    },
    optionDisabled: {
      opacity: 0.5,
    },
    optionLabel: {
      flex: 1,
      minWidth: 0,
      fontSize: 14,
      color: colors.text,
    },
    optionId: {
      flexShrink: 0,
      fontFamily: mono,
      fontSize: 10,
      color: colors.faint,
    },
    result: {
      gap: spacing.sm,
      paddingVertical: spacing.xs,
    },
    resultText: {
      fontSize: 12,
      lineHeight: 18,
      color: colors.text,
    },
  });
