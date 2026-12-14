/**
 * New-session sheet (T818) — agent · model · project · 开始.
 *
 * This is the phone's "新建会话 UI". It is deliberately dumb: `NewSessionSheet`
 * only paints the view model from `sessions/new-session.ts` (where the
 * three-state rules are pinned) and reports taps upward. In particular it never
 * decides whether a model sheet may open or whether a create may be sent.
 *
 *   - the built-in engine (「Nini 主引擎」) is pinned first and keeps the model
 *     picker; every other agent's model is read-only copy;
 *   - `echo` is never a row, and an echo session never reaches this sheet;
 *   - the project block is rendered **only** when the view says so (a caller
 *     without `projects.select` sees no project, not even 全部项目);
 *   - 开始 is disabled with a readable sentence when `sessions.create` is
 *     missing — the user never has to tap to learn they cannot create.
 */

import { useEffect, useState } from 'react';
import {
  ActivityIndicator,
  Modal,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  View,
} from 'react-native';

import { t } from '../i18n';
import type { NewSessionView } from '../sessions/new-session';
import { mono, radius, spacing, useTheme, useThemedStyles, type Palette } from '../theme';

export interface NewSessionSheetProps {
  visible: boolean;
  onClose(): void;
  view: NewSessionView;
  creating: boolean;
  /** Binds the next create to this agent (`store.selectAgent`). */
  onSelectAgent(id: string): void;
  /** Opens the existing `ModelSheet` (only the view's `picker` state calls this). */
  onOpenModel(): void;
  onCreate(projectId: string | null): void;
}

export function NewSessionSheet({
  visible,
  onClose,
  view,
  creating,
  onSelectAgent,
  onOpenModel,
  onCreate,
}: NewSessionSheetProps) {
  const { colors } = useTheme();
  const styles = useThemedStyles(makeStyles);
  // The project pick is local to the sheet: it decides this one create and only
  // commits through `onCreate` (the list's persisted scope is a different thing).
  const [pickedProject, setPickedProject] = useState<string | null>(null);
  const defaultProject = view.projects.rows.find((row) => row.selected)?.id ?? null;

  useEffect(() => {
    if (visible) setPickedProject(defaultProject);
  }, [visible, defaultProject]);

  const canCreate = view.create.enabled && !creating;

  return (
    <Modal visible={visible} transparent animationType="fade" onRequestClose={onClose}>
      <Pressable
        style={styles.backdrop}
        onPress={onClose}
        accessibilityLabel={t('mobile.newSession.close')}
      />
      <View style={styles.sheet} accessibilityViewIsModal>
        <View style={styles.grab} />
        <View style={styles.head}>
          <Text style={styles.title}>{t('mobile.newSession.title')}</Text>
          <Text style={styles.subtitle} numberOfLines={1}>
            {t('mobile.newSession.subtitle')}
          </Text>
          <Pressable
            onPress={onClose}
            hitSlop={12}
            accessibilityLabel={t('mobile.newSession.close')}
          >
            <Text style={styles.close}>×</Text>
          </Pressable>
        </View>

        <ScrollView style={styles.body} keyboardShouldPersistTaps="handled">
          <Text style={styles.section}>{t('mobile.newSession.agent')}</Text>
          {view.agents.map((agent) => {
            const current = agent.id === view.selectedAgent;
            return (
              <Pressable
                key={agent.id}
                onPress={() => onSelectAgent(agent.id)}
                accessibilityRole="button"
                accessibilityLabel={agent.label}
                accessibilityState={{ selected: current }}
                testID={`new-session-agent-${agent.id}`}
                style={({ pressed }) => [
                  styles.row,
                  current ? styles.rowCurrent : null,
                  pressed ? styles.rowPressed : null,
                ]}
              >
                <Text style={[styles.check, current ? styles.checkOn : null]}>
                  {current ? '✓' : ''}
                </Text>
                <View style={styles.rowMain}>
                  <Text style={styles.rowName} numberOfLines={1}>
                    {agent.label}
                  </Text>
                  {agent.primary ? (
                    <Text style={styles.rowMeta} numberOfLines={1}>
                      {t('mobile.newSession.primaryHint')}
                    </Text>
                  ) : null}
                </View>
              </Pressable>
            );
          })}

          {view.model.mode !== 'hidden' ? (
            <>
              <Text style={styles.section}>{t('mobile.newSession.model')}</Text>
              {view.model.mode === 'picker' ? (
                <Pressable
                  onPress={onOpenModel}
                  accessibilityRole="button"
                  accessibilityLabel={t('mobile.newSession.modelAria', { model: view.model.label })}
                  accessibilityHint={t('mobile.newSession.modelChange')}
                  testID="new-session-model"
                  style={({ pressed }) => [styles.row, pressed ? styles.rowPressed : null]}
                >
                  <Text style={styles.rowName} numberOfLines={1}>
                    {view.model.label}
                  </Text>
                  <Text style={styles.rowAction}>{t('mobile.newSession.modelChange')}</Text>
                  <Text style={styles.caret} aria-hidden>
                    ▾
                  </Text>
                </Pressable>
              ) : (
                // Read-only: the agent owns its model. No press target at all —
                // there is nothing here that may open the model picker.
                <View style={styles.readonly} testID="new-session-model-readonly">
                  <Text style={styles.rowName} numberOfLines={1}>
                    {view.model.label}
                  </Text>
                  <Text style={styles.noteText} numberOfLines={2}>
                    {view.model.note ?? t('mobile.newSession.modelManaged')}
                  </Text>
                </View>
              )}
            </>
          ) : null}

          {view.projects.visible ? (
            <>
              <Text style={styles.section}>{t('mobile.newSession.project')}</Text>
              <View style={styles.chips}>
                {view.projects.rows.map((project) => {
                  const current = project.id === pickedProject;
                  return (
                    <Pressable
                      key={project.id ?? 'all'}
                      onPress={() => setPickedProject(project.id)}
                      accessibilityRole="button"
                      accessibilityLabel={project.label}
                      accessibilityState={{ selected: current }}
                      testID={`new-session-project-${project.id ?? 'all'}`}
                      style={({ pressed }) => [
                        styles.chip,
                        current ? styles.chipCurrent : null,
                        pressed ? styles.rowPressed : null,
                      ]}
                    >
                      <Text style={[styles.chipText, current ? styles.chipTextOn : null]}>
                        {project.label}
                      </Text>
                    </Pressable>
                  );
                })}
              </View>
            </>
          ) : null}

          {!view.create.enabled && view.create.note ? (
            <View style={styles.blocked} testID="new-session-blocked">
              <Text style={styles.blockedText}>{view.create.note}</Text>
            </View>
          ) : null}

          {view.policySource ? (
            <Text style={styles.policySource} testID="new-session-policy-source">
              {view.policySource}
            </Text>
          ) : null}
        </ScrollView>

        <View style={styles.foot}>
          <Pressable
            onPress={() => onCreate(pickedProject)}
            disabled={!canCreate}
            accessibilityRole="button"
            accessibilityLabel={t('mobile.newSession.create')}
            accessibilityHint={view.create.note ?? undefined}
            accessibilityState={{ disabled: !canCreate }}
            testID="new-session-create"
            style={({ pressed }) => [
              styles.createButton,
              !canCreate ? styles.createDisabled : null,
              pressed && canCreate ? styles.rowPressed : null,
            ]}
          >
            {creating ? (
              <ActivityIndicator color={colors.onPrimary} size="small" />
            ) : (
              <Text style={styles.createText}>{t('mobile.newSession.create')}</Text>
            )}
          </Pressable>
        </View>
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
      maxHeight: '82%',
      backgroundColor: colors.elevated,
      borderTopWidth: StyleSheet.hairlineWidth,
      borderColor: colors.lineStrong,
      borderTopLeftRadius: radius.lg,
      borderTopRightRadius: radius.lg,
      paddingBottom: spacing.xl,
    },
    grab: {
      alignSelf: 'center',
      width: 36,
      height: 4,
      marginTop: spacing.sm,
      borderRadius: radius.pill,
      backgroundColor: colors.lineStrong,
    },
    head: {
      flexDirection: 'row',
      alignItems: 'baseline',
      gap: spacing.sm,
      paddingHorizontal: spacing.lg,
      paddingTop: spacing.md,
    },
    title: { fontSize: 15, fontWeight: '700', color: colors.text },
    subtitle: { flex: 1, fontSize: 11, color: colors.muted },
    close: { fontSize: 22, lineHeight: 22, color: colors.muted },
    body: { marginTop: spacing.sm, paddingHorizontal: spacing.sm },
    section: {
      marginTop: spacing.sm,
      marginBottom: 2,
      paddingHorizontal: spacing.sm,
      fontSize: 11,
      fontWeight: '600',
      color: colors.muted,
    },
    row: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: spacing.sm,
      paddingHorizontal: spacing.sm,
      paddingVertical: spacing.sm,
      borderRadius: radius.sm,
    },
    rowCurrent: { backgroundColor: colors.selected },
    rowPressed: { opacity: 0.72 },
    check: { width: 16, textAlign: 'center', fontSize: 12, color: colors.indigoText },
    checkOn: { color: colors.indigoText },
    rowMain: { flex: 1, minWidth: 0 },
    rowName: { flexShrink: 1, fontSize: 13, color: colors.text },
    rowMeta: { fontFamily: mono, fontSize: 10, color: colors.faint },
    rowAction: { fontSize: 11, color: colors.indigoText },
    caret: { fontSize: 9, lineHeight: 11, color: colors.faint },
    readonly: {
      gap: 2,
      paddingHorizontal: spacing.sm,
      paddingVertical: spacing.sm,
      borderRadius: radius.sm,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: colors.line,
      backgroundColor: colors.surface,
    },
    noteText: { fontSize: 10, color: colors.faint, lineHeight: 15 },
    chips: {
      flexDirection: 'row',
      flexWrap: 'wrap',
      gap: spacing.sm,
      paddingHorizontal: spacing.sm,
      paddingVertical: spacing.xs,
    },
    chip: {
      paddingHorizontal: spacing.sm,
      paddingVertical: 6,
      borderRadius: radius.pill,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: colors.lineStrong,
    },
    chipCurrent: { backgroundColor: colors.selected, borderColor: colors.indigoText },
    chipText: { fontSize: 12, color: colors.muted },
    chipTextOn: { color: colors.text },
    blocked: {
      marginTop: spacing.sm,
      marginHorizontal: spacing.sm,
      padding: spacing.sm,
      borderRadius: radius.sm,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: colors.lineStrong,
      backgroundColor: colors.surface,
    },
    blockedText: { fontSize: 11, color: colors.muted, lineHeight: 16 },
    policySource: {
      marginTop: spacing.xs,
      marginHorizontal: spacing.sm,
      fontSize: 10,
      color: colors.faint,
      lineHeight: 15,
    },
    foot: { paddingHorizontal: spacing.lg, paddingTop: spacing.sm },
    createButton: {
      height: 44,
      borderRadius: radius.md,
      alignItems: 'center',
      justifyContent: 'center',
      backgroundColor: colors.primary,
    },
    createDisabled: { opacity: 0.45 },
    createText: { fontSize: 15, fontWeight: '700', color: colors.onPrimary },
  });
