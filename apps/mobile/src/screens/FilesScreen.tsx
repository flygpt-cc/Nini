import { useCallback, useEffect, useState } from 'react';
import {
  ActivityIndicator,
  FlatList,
  Modal,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  View,
} from 'react-native';

import type { FileContent, FileEntry } from '../api/types';
import { t } from '../i18n';
import { useStore } from '../store/StoreProvider';
import { mono, radius, spacing, useTheme, useThemedStyles, type Palette } from '../theme';

const FILE_PREVIEW_MAX_BYTES = 1024 * 1024;

function utf8ByteLength(text: string): number {
  let bytes = 0;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code < 0x80) bytes += 1;
    else if (code < 0x800) bytes += 2;
    else if (code >= 0xd800 && code <= 0xdbff) {
      bytes += 4;
      i += 1;
    } else bytes += 3;
  }
  return bytes;
}

export interface FilesScreenProps {
  onBack(): void;
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function FilesScreen({ onBack }: FilesScreenProps) {
  const { colors } = useTheme();
  const styles = useThemedStyles(makeStyles);
  const { api, canUseRest, phase, transport, state } = useStore();
  const ready = canUseRest && phase === 'online';
  const [stack, setStack] = useState<string[]>(['.']);
  const [entries, setEntries] = useState<FileEntry[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [preview, setPreview] = useState<FileContent | null>(null);

  const path = stack[stack.length - 1];

  useEffect(() => {
    if (!api || !ready) return;
    let cancelled = false;
    setLoading(true);
    setError(null);
    void (async () => {
      try {
        const tree = await api.fileTree({ path, depth: 1 });
        const list = tree.children;
        if (cancelled) return;
        list.sort((a, b) => {
          if (a.type !== b.type) return a.type === 'dir' ? -1 : 1;
          return a.name.localeCompare(b.name);
        });
        setEntries(list);
      } catch (cause) {
        if (!cancelled) setError(errorText(cause));
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [api, path, ready]);

  const open = useCallback(
    async (entry: FileEntry) => {
      if (entry.type === 'dir') {
        setStack((prev) => [...prev, entry.path]);
        return;
      }
      if (!api) return;
      setError(null);
      if (typeof entry.size === 'number' && entry.size > FILE_PREVIEW_MAX_BYTES) {
        setError(t('mobile.files.tooLarge', { size: Math.round(entry.size / 1024) }));
        return;
      }
      try {
        const content = await api.fileContent(entry.path);
        const bytes = utf8ByteLength(content.content);
        if (bytes > FILE_PREVIEW_MAX_BYTES) {
          throw new Error(t('mobile.files.tooLarge', { size: Math.round(bytes / 1024) }));
        }
        setPreview(content);
      } catch (cause) {
        setError(errorText(cause));
      }
    },
    [api],
  );

  const goUp = useCallback(() => {
    setStack((prev) => (prev.length > 1 ? prev.slice(0, -1) : prev));
  }, []);

  return (
    <View style={styles.flex}>
      <View style={styles.header}>
        <Pressable
          onPress={onBack}
          hitSlop={12}
          style={({ pressed }) => (pressed ? styles.pressed : null)}
        >
          <Text style={styles.back}>{t('mobile.chat.back')}</Text>
        </Pressable>
        <Text style={styles.title} numberOfLines={1}>
          {t('mobile.files.title')}
        </Text>
      </View>

      <View style={styles.pathRow}>
        <Pressable
          onPress={goUp}
          disabled={stack.length <= 1}
          style={({ pressed }) => [
            styles.upButton,
            stack.length <= 1 ? styles.disabled : null,
            pressed ? styles.pressed : null,
          ]}
        >
          <Text style={styles.upText}>{t('mobile.files.up')}</Text>
        </Pressable>
        <Text style={styles.path} numberOfLines={1}>
          {path}
        </Text>
        {loading ? <ActivityIndicator size="small" color={colors.muted} /> : null}
      </View>

      {state.protocolTooNew ? (
        <Text style={styles.notice}>{t('mobile.files.protocolTooNew')}</Text>
      ) : null}
      {!ready ? <Text style={styles.notice}>{t('mobile.files.waitReady')}</Text> : null}
      {transport === 'relay' ? (
        <Text style={styles.relayHint}>{t('mobile.files.relayHint')}</Text>
      ) : null}
      {error ? <Text style={styles.error}>{error}</Text> : null}

      <FlatList
        data={entries}
        keyExtractor={(item) => item.path}
        contentContainerStyle={styles.list}
        renderItem={({ item }) => (
          <Pressable
            onPress={() => void open(item)}
            style={({ pressed }) => [styles.row, pressed ? styles.rowPressed : null]}
          >
            <Text style={styles.icon}>{item.type === 'dir' ? '▸' : '·'}</Text>
            <Text style={styles.name} numberOfLines={1}>
              {item.name}
              {item.type === 'dir' ? '/' : ''}
            </Text>
            {typeof item.size === 'number' ? <Text style={styles.size}>{item.size}B</Text> : null}
          </Pressable>
        )}
        ListEmptyComponent={
          <Text style={styles.empty}>
            {loading
              ? t('common.loading')
              : ready
                ? t('empty.mobile.files')
                : t('mobile.files.noData')}
          </Text>
        }
      />

      <Modal
        visible={preview !== null}
        animationType="slide"
        transparent
        onRequestClose={() => setPreview(null)}
      >
        <View style={styles.modalBackdrop}>
          <View style={styles.modalCard}>
            <View style={styles.modalHeader}>
              <Text style={styles.modalTitle} numberOfLines={1}>
                {preview?.path ?? ''}
              </Text>
              <Pressable
                onPress={() => setPreview(null)}
                hitSlop={10}
                style={({ pressed }) => (pressed ? styles.pressed : null)}
              >
                <Text style={styles.close}>{t('action.close')}</Text>
              </Pressable>
            </View>
            <ScrollView style={styles.modalBody} contentContainerStyle={styles.modalBodyInner}>
              <ScrollView horizontal>
                <Text style={styles.code} selectable>
                  {preview?.content ?? ''}
                </Text>
              </ScrollView>
            </ScrollView>
          </View>
        </View>
      </Modal>
    </View>
  );
}

const makeStyles = (colors: Palette) =>
  StyleSheet.create({
  flex: {
    flex: 1,
  },
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.md,
    paddingHorizontal: spacing.lg,
    paddingVertical: spacing.sm,
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: colors.line,
  },
  back: {
    fontSize: 14,
    color: colors.indigoText,
  },
  title: {
    fontSize: 15,
    fontWeight: '700',
    color: colors.text,
  },
  pathRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.sm,
    paddingHorizontal: spacing.lg,
    paddingVertical: spacing.sm,
  },
  upButton: {
    paddingHorizontal: spacing.sm,
    paddingVertical: 5,
    borderRadius: radius.sm,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: colors.line,
  },
  upText: {
    fontSize: 11,
    color: colors.muted,
  },
  disabled: {
    opacity: 0.35,
  },
  path: {
    flex: 1,
    fontFamily: mono,
    fontSize: 12,
    color: colors.muted,
  },
  pressed: {
    opacity: 0.65,
  },
  notice: {
    marginHorizontal: spacing.lg,
    marginBottom: spacing.xs,
    fontSize: 11,
    lineHeight: 16,
    color: colors.warn,
  },
  relayHint: {
    marginHorizontal: spacing.lg,
    marginBottom: spacing.xs,
    fontSize: 10,
    lineHeight: 15,
    color: colors.faint,
  },
  error: {
    marginHorizontal: spacing.lg,
    marginBottom: spacing.xs,
    fontSize: 12,
    color: colors.error,
  },
  list: {
    paddingHorizontal: spacing.lg,
    paddingBottom: spacing.xl,
  },
  row: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.sm,
    paddingVertical: 11,
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: colors.line,
  },
  rowPressed: {
    backgroundColor: colors.selected,
  },
  icon: {
    width: 14,
    fontSize: 12,
    color: colors.faint,
  },
  name: {
    flex: 1,
    fontSize: 14,
    color: colors.text,
  },
  size: {
    fontSize: 10,
    color: colors.faint,
  },
  empty: {
    marginTop: spacing.xl,
    textAlign: 'center',
    fontSize: 12,
    color: colors.faint,
  },
  modalBackdrop: {
    flex: 1,
    justifyContent: 'flex-end',
    backgroundColor: 'rgba(0,0,0,0.5)',
  },
  modalCard: {
    maxHeight: '85%',
    borderTopLeftRadius: radius.lg,
    borderTopRightRadius: radius.lg,
    backgroundColor: colors.surface,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: colors.line,
  },
  modalHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.md,
    padding: spacing.md,
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: colors.line,
  },
  modalTitle: {
    flex: 1,
    fontFamily: mono,
    fontSize: 12,
    color: colors.text,
  },
  close: {
    fontSize: 13,
    color: colors.indigoText,
  },
  modalBody: {
    maxHeight: 480,
  },
  modalBodyInner: {
    padding: spacing.md,
  },
  code: {
    fontFamily: mono,
    fontSize: 11,
    lineHeight: 17,
    color: colors.muted,
  },
  });
