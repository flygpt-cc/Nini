/**
 * ADR-0006 bottom sheet: which agent a **new** session runs on.
 *
 * The sheet is only opened from a chip that is itself rendered only when
 * `/api/info` advertises `agents.multi`, so a single-agent daemon never mounts
 * it. Picking a row changes the store's `selectedAgent`; the next
 * `createSession()` sends that id. An open session keeps its own binding — the
 * sheet never re-binds an existing conversation.
 */

import { Modal, Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';

import type { AgentCatalogue } from '../agents/agents';
import { agentLabel, agentState, agentStateKey, agentTooltip } from '../agents/agents';
import { t } from '../i18n';
import { mono, radius, spacing, useThemedStyles, type Palette } from '../theme';

export interface AgentSheetProps {
  visible: boolean;
  onClose: () => void;
  catalogue: AgentCatalogue | null;
  selected: string | null;
  onSelect(id: string): void;
}

export function AgentSheet({ visible, onClose, catalogue, selected, onSelect }: AgentSheetProps) {
  const styles = useThemedStyles(makeStyles);
  const items = catalogue?.items ?? [];

  return (
    <Modal visible={visible} transparent animationType="fade" onRequestClose={onClose}>
      <Pressable
        style={styles.backdrop}
        onPress={onClose}
        accessibilityLabel={t('agents.sheetClose')}
      />
      <View style={styles.sheet} accessibilityViewIsModal>
        <View style={styles.grab} />
        <View style={styles.head}>
          <Text style={styles.title}>{t('agents.sheetTitle')}</Text>
          <Text style={styles.subtitle} numberOfLines={1}>
            {t('agents.newSession')}
          </Text>
          <Pressable onPress={onClose} hitSlop={12} accessibilityLabel={t('agents.sheetClose')}>
            <Text style={styles.close}>×</Text>
          </Pressable>
        </View>

        <ScrollView style={styles.body}>
          {items.length === 0 ? (
            <View style={styles.empty}>
              <Text style={styles.emptyText}>{t('model.loading')}</Text>
            </View>
          ) : (
            items.map((agent) => {
              const current = agent.id === selected;
              const state = agentState(agent);
              // A stopped ACP agent is the normal state: it starts on demand,
              // so only a real start failure is worth a warning colour.
              const warn = state === 'error';
              return (
                <Pressable
                  key={agent.id}
                  onPress={() => {
                    onSelect(agent.id);
                    onClose();
                  }}
                  accessibilityRole="button"
                  accessibilityLabel={t('agents.badgeAria', { name: agentLabel(agent) })}
                  accessibilityState={{ selected: current }}
                  testID={`agent-row-${agent.id}`}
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
                      {agentLabel(agent)}
                      {agent.default ? ` (${t('agents.defaultTag')})` : ''}
                    </Text>
                    <Text style={[styles.rowMeta, warn ? styles.rowWarn : null]} numberOfLines={1}>
                      {[agent.transport, t(agentStateKey(agent)), agent.error]
                        .filter(Boolean)
                        .join(' · ')}
                    </Text>
                  </View>
                  <Text
                    style={styles.rowId}
                    numberOfLines={1}
                    accessibilityLabel={agentTooltip(agent, t(agentStateKey(agent)))}
                  >
                    {agent.id}
                  </Text>
                </Pressable>
              );
            })
          )}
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
    empty: { padding: spacing.lg, alignItems: 'center' },
    emptyText: { fontSize: 12, color: colors.muted },
    row: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: spacing.sm,
      paddingHorizontal: spacing.sm,
      paddingVertical: spacing.sm,
      borderRadius: radius.sm,
    },
    rowCurrent: { backgroundColor: colors.selected },
    rowPressed: { backgroundColor: colors.selected },
    check: { width: 16, textAlign: 'center', fontSize: 12, color: colors.indigoText },
    checkOn: { color: colors.indigoText },
    rowMain: { flex: 1, minWidth: 0 },
    rowName: { fontSize: 13, color: colors.text },
    rowMeta: { fontFamily: mono, fontSize: 10, color: colors.faint },
    rowWarn: { color: colors.warn },
    rowId: { fontFamily: mono, fontSize: 10, color: colors.muted },
  });
