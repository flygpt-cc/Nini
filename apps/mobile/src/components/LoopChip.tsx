/**
 * `/loop` 托管模式 — 手机端 chip / 入口 / sheet（设计 §5）。
 *
 * 位置：composer meta 行最前面（与 项目 · agent · 模型 同一行）。三态：
 *
 *   - 无 `loop` 能力位 → 渲染 `null`（连入口都不显示，老 daemon 诚实降级）；
 *   - 有 `loop` 位、无活跃 run → `⏳ 托管` 入口，点开启动表单；
 *   - 活跃 run → `⏳ 3/30 · 0→1`，点开 sheet：暂停 / 继续 / 停止（二次确认）。
 *
 * 手机不新增键位：全部从 chip 进入。停止确认走原生 `Alert`，只发一次 DELETE。
 */

import { useCallback, useEffect, useMemo, useState } from 'react';
import { Alert, Modal, Pressable, StyleSheet, Text, TextInput, View } from 'react-native';

import { t } from '../i18n';
import {
  loopChipText,
  loopChipVisible,
  loopEntryVisible,
  loopSheetModel,
  parseLoopState,
  planLoopAction,
  planLoopStart,
  stopLoop,
  type LoopClient,
  type LoopState,
} from '../sessions/loop';
import { mono, useThemedStyles, type Palette } from '../theme';

export interface LoopChipProps {
  capabilities: readonly string[] | null | undefined;
  sessionId: string;
  api: { transport: { request<T = unknown>(method: string, path: string, body?: unknown): Promise<T> } } | null;
  loop: LoopState | null;
  narrow?: boolean;
  onChange(loop: LoopState | null): void;
}

export function LoopChip({ capabilities, sessionId, api, loop, narrow = false, onChange }: LoopChipProps) {
  const styles = useThemedStyles(makeStyles);
  const [startOpen, setStartOpen] = useState(false);
  const [sheetOpen, setSheetOpen] = useState(false);
  const capable = loopEntryVisible(capabilities);

  // Restore the chip after a reload: one GET per session, gated by the bit.
  useEffect(() => {
    if (!capable || !api || !sessionId) return;
    let alive = true;
    void api.transport
      .request<unknown>('GET', `/api/sessions/${encodeURIComponent(sessionId)}/loop`)
      .then((raw) => {
        if (alive) onChange(parseLoopState(raw));
      })
      .catch(() => {
        if (alive) onChange(null);
      });
    return () => {
      alive = false;
    };
  }, [api, capable, onChange, sessionId]);

  // T1000: stable client object per `api` — a fresh object each render would
  // rebuild `act` / `askStop` on every render (the old eslint warning was a
  // real churn, not an intentional omission).
  const client: LoopClient | null = useMemo(
    () => (api ? { request: (m, p, b) => api.transport.request(m, p, b) } : null),
    [api],
  );

  const act = useCallback(
    async (action: 'pause' | 'resume' | 'done') => {
      if (!client) return;
      const plan = planLoopAction(sessionId, action);
      if (!plan) return;
      try {
        const raw = await client.request(plan.method, plan.path, plan.body);
        onChange(parseLoopState(raw) ?? loop);
      } catch {
        Alert.alert(t('mobile.loop.notice.failed'));
      }
    },
    [client, loop, onChange, sessionId],
  );

  const askStop = useCallback(() => {
    if (!client) return;
    Alert.alert(t('mobile.loop.action.stop'), t('mobile.loop.stop.confirm'), [
      { text: t('action.cancel'), style: 'cancel' },
      {
        text: t('mobile.loop.action.stop'),
        style: 'destructive',
        onPress: () => {
          void stopLoop(client, sessionId, () => true);
          onChange(null);
          setSheetOpen(false);
        },
      },
    ]);
  }, [client, onChange, sessionId]);

  if (!capable) return null;

  const active = loopChipVisible(loop);

  return (
    <>
      <Pressable
        testID={active ? 'loop-chip' : 'loop-entry'}
        accessibilityRole="button"
        accessibilityLabel={t('mobile.loop.entry')}
        onPress={() => (active ? setSheetOpen(true) : setStartOpen(true))}
        hitSlop={10}
        style={({ pressed }) => [styles.chip, pressed ? styles.pressed : null]}
      >
        <Text style={styles.chipText} numberOfLines={1}>
          {active && loop ? loopChipText(loop, { narrow }) : `⏳ ${t('mobile.loop.entry')}`}
        </Text>
      </Pressable>

      <Modal visible={startOpen} transparent animationType="fade" onRequestClose={() => setStartOpen(false)}>
        <LoopStartSheet
          sessionId={sessionId}
          client={client}
          onDone={(next) => {
            onChange(next);
            setStartOpen(false);
          }}
          onClose={() => setStartOpen(false)}
        />
      </Modal>

      <Modal visible={sheetOpen} transparent animationType="slide" onRequestClose={() => setSheetOpen(false)}>
        {loop ? (
          <View style={styles.sheet}>
            <Text style={styles.sheetTitle}>{loopSheetModel(loop).title}</Text>
            <Text style={styles.goal} numberOfLines={2}>
              {loop.goal}
            </Text>
            <Text style={styles.row}>{loopSheetModel(loop).round}</Text>
            <Text style={styles.row}>{loopSheetModel(loop).phase}</Text>
            <Text style={styles.row}>{loopSheetModel(loop).spent}</Text>
            <Text style={styles.row}>{loopSheetModel(loop).checks}</Text>
            <Text style={styles.reason}>{loopSheetModel(loop).reason}</Text>
            <View style={styles.actions}>
              {loop.status === 'running' ? (
                <Pressable testID="loop-pause" style={styles.btn} onPress={() => void act('pause')}>
                  <Text style={styles.btnText}>{t('mobile.loop.action.pause')}</Text>
                </Pressable>
              ) : (
                <Pressable testID="loop-resume" style={styles.btn} onPress={() => void act('resume')}>
                  <Text style={styles.btnText}>{t('mobile.loop.action.resume')}</Text>
                </Pressable>
              )}
              <Pressable testID="loop-stop" style={[styles.btn, styles.danger]} onPress={askStop}>
                <Text style={[styles.btnText, styles.dangerText]}>{t('mobile.loop.action.stop')}</Text>
              </Pressable>
            </View>
            <Pressable testID="loop-sheet-close" style={styles.close} onPress={() => setSheetOpen(false)}>
              <Text style={styles.closeText}>{t('action.close')}</Text>
            </Pressable>
          </View>
        ) : null}
      </Modal>
    </>
  );
}

function LoopStartSheet({
  sessionId,
  client,
  onDone,
  onClose,
}: {
  sessionId: string;
  client: LoopClient | null;
  onDone(loop: LoopState | null): void;
  onClose(): void;
}) {
  const styles = useThemedStyles(makeStyles);
  const [goal, setGoal] = useState('');
  const [ack, setAck] = useState(false);
  const canSubmit = goal.trim().length > 0 && ack;

  return (
    <View style={styles.sheet}>
      <Text style={styles.sheetTitle}>{t('mobile.loop.start.title')}</Text>
      <TextInput
        testID="loop-goal"
        value={goal}
        onChangeText={setGoal}
        placeholder={t('mobile.loop.start.goal')}
        multiline
        style={styles.input}
      />
      <Pressable testID="loop-ack" onPress={() => setAck((value) => !value)} style={styles.ackRow}>
        <Text style={styles.checkbox}>{ack ? '☑' : '☐'}</Text>
        <Text style={styles.ackText}>{t('mobile.loop.start.risk')}</Text>
      </Pressable>
      <View style={styles.actions}>
        <Pressable style={styles.btn} onPress={onClose}>
          <Text style={styles.btnText}>{t('action.close')}</Text>
        </Pressable>
        <Pressable
          testID="loop-start-submit"
          disabled={!canSubmit || !client}
          style={[styles.btn, styles.primary, !canSubmit ? styles.disabled : null]}
          onPress={() => {
            const plan = planLoopStart(sessionId, goal, ack);
            if (!plan || !client) return;
            void client
              .request(plan.method, plan.path, plan.body)
              .then((raw) => onDone(parseLoopState(raw)))
              .catch(() => {
                Alert.alert(t('mobile.loop.notice.failed'));
              });
          }}
        >
          <Text style={[styles.btnText, styles.primaryText]}>
            {t('mobile.loop.start.submit')}
          </Text>
        </Pressable>
      </View>
    </View>
  );
}

const makeStyles = (pal: Palette) =>
  StyleSheet.create({
    chip: {
      height: 24,
      justifyContent: 'center',
      paddingHorizontal: 4,
      marginRight: 6,
    },
    pressed: { opacity: 0.7 },
    chipText: {
      color: pal.text,
      fontSize: 12,
      fontFamily: mono,
    },
    sheet: {
      marginTop: 'auto',
      padding: 16,
      paddingBottom: 28,
      borderTopLeftRadius: 16,
      borderTopRightRadius: 16,
      backgroundColor: pal.surface,
      gap: 8,
    },
    sheetTitle: { color: pal.text, fontSize: 15, fontWeight: '600' },
    goal: { color: pal.muted, fontSize: 12 },
    row: { color: pal.text, fontSize: 13 },
    reason: { color: pal.muted, fontSize: 12, fontFamily: mono },
    actions: { flexDirection: 'row', justifyContent: 'flex-end', gap: 8, marginTop: 8 },
    btn: { paddingHorizontal: 12, paddingVertical: 8, borderRadius: 8, backgroundColor: pal.elevated },
    btnText: { color: pal.text, fontSize: 13 },
    primary: { backgroundColor: pal.primary },
    primaryText: { color: pal.onPrimary },
    danger: { backgroundColor: pal.elevated },
    dangerText: { color: pal.error },
    disabled: { opacity: 0.5 },
    close: { alignSelf: 'center', marginTop: 4, padding: 6 },
    closeText: { color: pal.muted, fontSize: 12 },
    input: {
      minHeight: 64,
      borderRadius: 8,
      padding: 8,
      color: pal.text,
      backgroundColor: pal.elevated,
      textAlignVertical: 'top',
    },
    ackRow: { flexDirection: 'row', gap: 8, alignItems: 'flex-start' },
    checkbox: { color: pal.text, fontSize: 16, lineHeight: 18 },
    ackText: { flex: 1, color: pal.muted, fontSize: 12, lineHeight: 18 },
  });
