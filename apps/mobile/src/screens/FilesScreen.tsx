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
import { useStore } from '../store/StoreProvider';
import { colors, mono, radius, spacing } from '../theme';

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
  }, [api, path]);

  const open = useCallback(
    async (entry: FileEntry) => {
      if (entry.type === 'dir') {
        setStack((prev) => [...prev, entry.path]);
        return;
      }
      if (!api) return;
      setError(null);
      if (typeof entry.size === 'number' && entry.size > FILE_PREVIEW_MAX_BYTES) {
        setError(`文件过大（${Math.round(entry.size / 1024)} KiB），请用 CLI 查看`);
        return;
      }
      try {
        const content = await api.fileContent(entry.path);
        const bytes = utf8ByteLength(content.content);
        if (bytes > FILE_PREVIEW_MAX_BYTES) {
          throw new Error(`文件过大（${Math.round(bytes / 1024)} KiB），请用 CLI 查看`);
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
          <Text style={styles.back}>‹ 会话</Text>
        </Pressable>
        <Text style={styles.title} numberOfLines={1}>
          文件（只读）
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
          <Text style={styles.upText}>上一级</Text>
        </Pressable>
        <Text style={styles.path} numberOfLines={1}>
          {path}
        </Text>
        {loading ? <ActivityIndicator size="small" color={colors.textMuted} /> : null}
      </View>

      {state.protocolTooNew ? (
        <Text style={styles.notice}>协议版本高于客户端，已禁止写入。</Text>
      ) : null}
      {!ready ? <Text style={styles.notice}>连接就绪后加载目录。</Text> : null}
      {transport === 'relay' ? (
        <Text style={styles.relayHint}>relay 模式：文件读取经 WS RPC（只读）。</Text>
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
          <Text style={styles.empty}>{loading ? '加载中…' : ready ? '目录为空' : '无数据'}</Text>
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
                <Text style={styles.close}>关闭</Text>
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

const styles = StyleSheet.create({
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
    borderBottomColor: colors.border,
  },
  back: {
    fontSize: 14,
    color: colors.accent,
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
    borderColor: colors.border,
  },
  upText: {
    fontSize: 11,
    color: colors.textMuted,
  },
  disabled: {
    opacity: 0.35,
  },
  path: {
    flex: 1,
    fontFamily: mono,
    fontSize: 12,
    color: colors.textMuted,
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
    color: colors.textFaint,
  },
  error: {
    marginHorizontal: spacing.lg,
    marginBottom: spacing.xs,
    fontSize: 12,
    color: colors.danger,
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
    borderBottomColor: colors.border,
  },
  rowPressed: {
    backgroundColor: colors.cardPressed,
  },
  icon: {
    width: 14,
    fontSize: 12,
    color: colors.textFaint,
  },
  name: {
    flex: 1,
    fontSize: 14,
    color: colors.text,
  },
  size: {
    fontSize: 10,
    color: colors.textFaint,
  },
  empty: {
    marginTop: spacing.xl,
    textAlign: 'center',
    fontSize: 12,
    color: colors.textFaint,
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
    backgroundColor: colors.card,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: colors.border,
  },
  modalHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.md,
    padding: spacing.md,
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: colors.border,
  },
  modalTitle: {
    flex: 1,
    fontFamily: mono,
    fontSize: 12,
    color: colors.text,
  },
  close: {
    fontSize: 13,
    color: colors.accent,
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
    color: colors.textMuted,
  },
});
