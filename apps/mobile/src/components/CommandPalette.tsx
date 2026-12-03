import { useMemo, useState } from 'react';
import {
  FlatList,
  Pressable,
  StyleSheet,
  Text,
  TextInput,
  View,
  useWindowDimensions,
} from 'react-native';

import type { Session } from '../api/types';
import { t } from '../i18n';
import { mono, radius, spacing, useTheme, useThemedStyles, type Palette } from '../theme';

export type PaletteActionId =
  | 'new'
  | 'sessions'
  | 'files'
  | 'terminal'
  | 'model'
  | 'theme'
  | 'stop';

export interface PaletteAction {
  id: PaletteActionId;
  label: string;
  hint?: string;
  disabled?: boolean;
  /**
   * Extra search terms that are not rendered. Lets a Chinese label match the
   * English query ("theme") and vice versa, without duplicating rows.
   */
  keywords?: string[];
}

export interface CommandPaletteProps {
  visible: boolean;
  onClose(): void;
  actions: PaletteAction[];
  sessions: Session[];
  onAction(id: PaletteActionId): void;
  onOpenSession(sessionId: string): void;
  /** Platform-formatted hint shown in the header (`⌘K`). */
  shortcutLabel: string;
}

type Row =
  | { kind: 'action'; key: string; action: PaletteAction }
  | { kind: 'session'; key: string; session: Session };

/**
 * iPad command palette (`⌘K`).
 *
 * It is an in-app overlay rather than a `Modal` so it inherits the archive
 * palette and the safe-area padding of the shell, and so the composer behind it
 * keeps its state. Matching is a plain case-insensitive substring over the
 * label and the session title — no fuzzy scoring to explain in review.
 */
export function CommandPalette({
  visible,
  onClose,
  actions,
  sessions,
  onAction,
  onOpenSession,
  shortcutLabel,
}: CommandPaletteProps) {
  const [query, setQuery] = useState('');
  const { colors } = useTheme();
  const styles = useThemedStyles(makeStyles);
  const { width } = useWindowDimensions();
  const panelWidth = Math.min(560, Math.max(320, width - 48));

  const rows = useMemo<Row[]>(() => {
    const needle = query.trim().toLowerCase();
    const actionRows: Row[] = actions
      .filter((action) => {
        if (!needle) return true;
        const haystack = [action.label, ...(action.keywords ?? [])].join(' ').toLowerCase();
        return haystack.includes(needle);
      })
      .map((action) => ({ kind: 'action', key: `action:${action.id}`, action }));
    const sessionRows: Row[] = sessions
      .filter((session) => {
        if (!needle) return true;
        const haystack =
          `${session.title ?? ''} ${session.cwd ?? ''} ${session.model ?? ''}`.toLowerCase();
        return haystack.includes(needle);
      })
      .slice(0, 8)
      .map((session) => ({ kind: 'session', key: `session:${session.id}`, session }));
    return [...actionRows, ...sessionRows];
  }, [actions, query, sessions]);

  if (!visible) return null;

  const pick = (row: Row) => {
    setQuery('');
    if (row.kind === 'action') {
      onClose();
      onAction(row.action.id);
      return;
    }
    onClose();
    onOpenSession(row.session.id);
  };

  return (
    <View style={styles.overlay} testID="command-palette">
      <Pressable
        style={StyleSheet.absoluteFill}
        onPress={onClose}
        accessibilityLabel={t('mobile.palette.dismiss')}
      />
      <View style={[styles.panel, { width: panelWidth }]}>
        <View style={styles.header}>
          <Text style={styles.title}>{t('mobile.palette.title')}</Text>
          <View style={styles.keyChip}>
            <Text style={styles.keyChipText}>{shortcutLabel}</Text>
          </View>
          <Pressable
            onPress={onClose}
            accessibilityRole="button"
            accessibilityLabel={t('mobile.palette.dismiss')}
            hitSlop={10}
            style={({ pressed }) => [styles.close, pressed ? styles.pressed : null]}
          >
            <Text style={styles.closeText}>✕</Text>
          </Pressable>
        </View>
        <TextInput
          autoFocus
          value={query}
          onChangeText={setQuery}
          placeholder={t('mobile.palette.placeholder')}
          placeholderTextColor={colors.faint}
          style={styles.input}
          autoCorrect={false}
          autoCapitalize="none"
          returnKeyType="go"
          testID="palette-input"
          onSubmitEditing={() => {
            const first = rows[0];
            if (first) pick(first);
          }}
        />
        <FlatList
          data={rows}
          keyExtractor={(row) => row.key}
          keyboardShouldPersistTaps="handled"
          style={styles.list}
          ListEmptyComponent={<Text style={styles.empty}>{t('mobile.palette.empty')}</Text>}
          renderItem={({ item }) =>
            item.kind === 'action' ? (
              <PaletteRow
                key={item.key}
                label={item.action.label}
                hint={item.action.hint}
                disabled={item.action.disabled}
                onPress={() => pick(item)}
              />
            ) : (
              <PaletteRow
                key={item.key}
                label={item.session.title || item.session.id}
                hint={item.session.cwd || item.session.model || ''}
                onPress={() => pick(item)}
              />
            )
          }
        />
        <Text style={styles.footer}>{t('mobile.palette.footer')}</Text>
      </View>
    </View>
  );
}

function PaletteRow({
  label,
  hint,
  disabled = false,
  onPress,
}: {
  label: string;
  hint?: string;
  disabled?: boolean;
  onPress(): void;
}) {
  const [hovered, setHovered] = useState(false);
  const styles = useThemedStyles(makeStyles);
  return (
    <Pressable
      onPress={onPress}
      disabled={disabled}
      onHoverIn={() => setHovered(true)}
      onHoverOut={() => setHovered(false)}
      style={({ pressed }) => [
        styles.row,
        hovered ? styles.rowHovered : null,
        disabled ? styles.rowDisabled : null,
        pressed ? styles.pressed : null,
      ]}
    >
      <Text style={styles.rowLabel} numberOfLines={1}>
        {label}
      </Text>
      {hint ? (
        <Text style={styles.rowHint} numberOfLines={1}>
          {hint}
        </Text>
      ) : null}
    </Pressable>
  );
}

const makeStyles = (colors: Palette) =>
  StyleSheet.create({
  overlay: {
    position: 'absolute',
    top: 0,
    right: 0,
    bottom: 0,
    left: 0,
    alignItems: 'center',
    paddingTop: 72,
    backgroundColor: 'rgba(0,0,0,0.55)',
    zIndex: 40,
  },
  panel: {
    maxHeight: 460,
    borderRadius: radius.lg,
    backgroundColor: colors.elevated,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: colors.lineStrong,
    overflow: 'hidden',
  },
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.sm,
    paddingHorizontal: spacing.md,
    paddingTop: spacing.md,
  },
  title: {
    fontSize: 13,
    fontWeight: '700',
    color: colors.text,
  },
  keyChip: {
    paddingHorizontal: 6,
    paddingVertical: 2,
    borderRadius: radius.sm,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: colors.lineStrong,
  },
  keyChipText: {
    fontFamily: mono,
    fontSize: 10,
    color: colors.muted,
  },
  close: {
    marginLeft: 'auto',
    paddingHorizontal: 4,
  },
  closeText: {
    fontSize: 14,
    color: colors.muted,
  },
  input: {
    margin: spacing.md,
    marginBottom: spacing.sm,
    paddingHorizontal: spacing.md,
    paddingVertical: 10,
    borderRadius: radius.md,
    backgroundColor: colors.inlineCodeBg,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: colors.lineStrong,
    fontSize: 14,
    color: colors.text,
  },
  list: {
    maxHeight: 320,
  },
  row: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.sm,
    paddingHorizontal: spacing.lg,
    paddingVertical: 10,
  },
  rowHovered: {
    backgroundColor: colors.selected,
  },
  rowDisabled: {
    opacity: 0.4,
  },
  rowLabel: {
    flex: 1,
    fontSize: 13,
    color: colors.text,
  },
  rowHint: {
    fontSize: 11,
    color: colors.faint,
    maxWidth: 200,
  },
  empty: {
    padding: spacing.lg,
    fontSize: 12,
    color: colors.faint,
    textAlign: 'center',
  },
  footer: {
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.sm,
    borderTopWidth: StyleSheet.hairlineWidth,
    borderTopColor: colors.line,
    fontSize: 10,
    color: colors.faint,
  },
  pressed: {
    opacity: 0.65,
  },
  });
