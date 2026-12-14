/**
 * `⋯` details sheet (phone homes the top bar's overflow here).
 *
 * Bottom sheet, four groups in this order, then the disconnect action:
 *
 *   1. 外观   — follow system / light / dark, current one ticked; switching
 *              applies immediately (same `setPref` as the ⌘K palette action)
 *   2. 语言   — follow system / 中文 / English, current one ticked; switching
 *              applies immediately and is persisted (`nini.app.lang`)
 *   3. 连接   — transport, server name, address, live status (relay status)
 *   4. 工作区 — the service's project path, long-press selectable so it can be
 *              copied without adding a clipboard dependency
 *   5. 重启服务 — service-level action (only when `/api/info` advertises
 *              `service.restart`): native confirm → `POST /api/service/restart`
 *              → poll `/api/info` behind the sheet. It sits next to 断开连接
 *              because both are the two deliberate ways to drop this socket.
 *   6. 断开连接 — the *only* disconnect entry, a low-emphasis text action behind
 *              a divider at the very bottom. It asks for confirmation in a
 *              native `Alert`; nothing destructive lives in the thumb zone.
 *
 * A visible 44pt ✕ in the header *and* a filled Close button at the foot: the
 * sheet never traps the user, and dismissing is a single tap on either the
 * button, the scrim, or (iOS) the system back gesture.
 */

import {
  ActivityIndicator,
  Alert,
  Modal,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  View,
  useWindowDimensions,
} from 'react-native';
import { useEffect, useRef, useState } from 'react';
import type { ComponentRef } from 'react';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { steerEvictedText } from '../composer/steer-chip';
import { disconnectAlertButtons, disconnectCopy } from '../connection/disconnect';
import {
  isRestartActive,
  restartAlertButtons,
  restartCopy,
  restartStatus,
  restartWarning,
  type RestartState,
} from '../service/restart';
import { PairingList } from './PairingList';
import { countRevokedPairings, type Pairing } from '../pairings/store';
import { systemLang, t } from '../i18n';
import { setLangChoice, type LangChoice } from '../lang/runtime';
import { useLangChoice } from '../lang/useLang';
import { detailsModel, type ConnectionPhaseName, type TransportName } from '../layout/details';
import {
  mono,
  radius,
  spacing,
  useTheme,
  useThemedStyles,
  type Palette,
  type ThemePref,
} from '../theme';

export interface DetailsSheetProps {
  visible: boolean;
  onClose(): void;
  phase: ConnectionPhaseName;
  detail?: string;
  transport?: TransportName;
  serverName?: string | null;
  /** What the app dialled (`http://…` / `wss://… · code …`). */
  address?: string;
  workspace?: string;
  /** Address book rows (paired machines); passing `undefined` hides the group. */
  pairings?: Pairing[];
  /** The machine currently connected, so its row shows the Current tick. */
  currentPairingId?: string;
  /** A switch is in flight: rows are not tappable. */
  pairingBusy?: boolean;
  onSelectPairing?(pairing: Pairing): void;
  onManagePairing?(pairing: Pairing): void;
  /**
   * T972 — one-tap cleanup of revoked address-book rows. Returns the real
   * number removed so the sheet can show it (never a hardcoded 0).
   */
  onClearRevoked?(): number;
  /** Open on a specific group (the top-bar machine tap lands on the address book). */
  focus?: 'addressbook' | null;
  /**
   * ADR-0007 §7.6 / §8: `turn.finished.steers_evicted` for the open chat. The
   * phone shows「N 条插话已滑出上下文」here — never in the transcript.
   */
  steersEvicted?: number;
  /** Confirmed disconnect — the shell drops the connection and returns to connect. */
  onDisconnect(): void;
  /** `service.restart` advertised — without the bit the row does not exist. */
  canRestart?: boolean;
  /** Restart flow state (posting / polling / done / timeout / in_progress). */
  restart?: RestartState;
  /** Port the recovery command names: `null` (relay) falls back to 4096. */
  restartPort?: number | null;
  /** Confirmed restart — the shell POSTs and starts polling. */
  onRestart?(): void;
}

/** Widest the sheet gets on an iPad; on a phone it is the full window width. */
const SHEET_MAX_WIDTH = 520;

export function DetailsSheet({
  visible,
  onClose,
  phase,
  detail,
  transport,
  serverName,
  address,
  workspace,
  pairings,
  currentPairingId,
  pairingBusy = false,
  onSelectPairing,
  onManagePairing,
  onClearRevoked,
  focus = null,
  steersEvicted = 0,
  onDisconnect,
  canRestart = false,
  restart = { phase: 'idle' },
  restartPort = null,
  onRestart,
}: DetailsSheetProps) {
  const { colors, pref, resolved, setPref } = useTheme();
  const langChoice = useLangChoice();
  const styles = useThemedStyles(makeStyles);
  const insets = useSafeAreaInsets();
  const { width } = useWindowDimensions();
  const scrollRef = useRef<ComponentRef<typeof ScrollView>>(null);
  const [addressBookY, setAddressBookY] = useState<number | null>(null);
  // T972 — the real count last cleaned by the address-book entry.
  const [clearedRevoked, setClearedRevoked] = useState<number | null>(null);
  const model = detailsModel({
    pref,
    resolved,
    lang: langChoice,
    systemLang: systemLang(),
    phase,
    detail,
    transport,
    serverName,
    address,
    workspace,
  });
  const sheetWidth = Math.min(width, SHEET_MAX_WIDTH);
  // ADR-0007 §7.6: the line only exists when the service counted evictions.
  const steerEvictedLine = steerEvictedText(steersEvicted);
  // 「重启服务」: while posting/polling the row is not tappable (a second tap
  // must not become a second POST); the status line is the only feedback.
  const restartBusy = isRestartActive(restart.phase);
  const restartLine = restartStatus(restart, restartPort);
  const restartFault = restartWarning(restart.lastError, restartPort);
  const restartToneStyle =
    restartLine?.tone === 'ok'
      ? styles.restartOk
      : restartLine?.tone === 'warn'
        ? styles.restartWarn
        : restartLine?.tone === 'error'
          ? styles.restartError
          : styles.restartBusy;

  const pick = (next: ThemePref) => {
    // Applies immediately — the provider re-renders every screen in place, and
    // the sheet's own ✓ moves on the same frame. The sheet stays open so the
    // change can be judged in the panel itself.
    setPref(next);
  };

  const pickLang = (next: LangChoice) => {
    // Persists (`nini.app.lang`) *and* applies: this sheet re-renders into the
    // newly chosen language on the same frame, which is the clearest proof the
    // switch took.
    setLangChoice(next);
  };

  // The top-bar machine tap opens this sheet and asks to land on the address
  // book. The section is measured (`onLayout`), so the scroll is exact and
  // re-runs when a language switch changes the copy height.
  useEffect(() => {
    if (!visible || focus !== 'addressbook' || addressBookY === null) return;
    const timer = setTimeout(() => {
      scrollRef.current?.scrollTo({ y: Math.max(0, addressBookY - 8), animated: true });
    }, 120);
    return () => clearTimeout(timer);
  }, [visible, focus, addressBookY]);

  // A cleanup notice belongs to the session that produced it.
  useEffect(() => {
    if (!visible) setClearedRevoked(null);
  }, [visible]);

  /**
   * T972 — 「一键清理失效行」: confirm first, then delete only rows stamped
   * `tokenRevokedAt` and paint the real number the store returned.
   */
  const confirmClearRevoked = () => {
    if (!onClearRevoked) return;
    const n = pairings ? countRevokedPairings(pairings) : 0;
    Alert.alert(
      t('mobile.addressbook.clearRevokedTitle'),
      t('mobile.addressbook.clearRevokedMessage', { n }),
      [
        { text: t('action.cancel'), style: 'cancel' },
        {
          text: t('mobile.addressbook.clearRevokedConfirm'),
          style: 'destructive',
          onPress: () => {
            const removed = onClearRevoked();
            setClearedRevoked(removed);
          },
        },
      ],
    );
  };

  const confirmDisconnect = () => {
    const copy = disconnectCopy();
    // Cancel carries no handler, so dismissing never touches the connection.
    Alert.alert(
      copy.title,
      copy.message,
      disconnectAlertButtons(() => {
        onClose();
        onDisconnect();
      }),
    );
  };

  const confirmRestart = () => {
    if (!onRestart || restartBusy) return;
    const copy = restartCopy();
    // Same rule: cancel has no handler, so it cannot POST.
    Alert.alert(copy.title, copy.message, restartAlertButtons(onRestart));
  };

  return (
    <Modal visible={visible} transparent animationType="slide" onRequestClose={onClose}>
      <View style={styles.overlay}>
        <Pressable
          style={StyleSheet.absoluteFill}
          onPress={onClose}
          testID="details-scrim"
          accessibilityRole="button"
          accessibilityLabel={t('mobile.details.close')}
        />
        <View
          accessibilityViewIsModal
          testID="details-sheet"
          style={[
            styles.sheet,
            { width: sheetWidth, paddingBottom: Math.max(insets.bottom, spacing.md) },
          ]}
        >
          <View style={styles.grab} />
          <View style={styles.head}>
            <View style={styles.headTexts}>
              <Text style={styles.title}>{t('mobile.details.title')}</Text>
              <Text style={styles.subtitle} numberOfLines={1}>
                {t('mobile.details.subtitle')}
              </Text>
            </View>
            <Pressable
              onPress={onClose}
              testID="details-close"
              accessibilityRole="button"
              accessibilityLabel={t('mobile.details.close')}
              style={({ pressed }) => [styles.closeButton, pressed && styles.pressed]}
            >
              <Text style={styles.closeGlyph}>✕</Text>
            </Pressable>
          </View>

          <ScrollView
            ref={scrollRef}
            style={styles.body}
            contentContainerStyle={styles.bodyContent}
            bounces={false}
          >
            <Text style={styles.groupTitle}>{t('mobile.theme.title')}</Text>
            <View style={styles.card}>
              {model.appearance.map((option, index) => (
                <Pressable
                  key={option.pref}
                  onPress={() => pick(option.pref)}
                  testID={`details-theme-${option.pref}`}
                  accessibilityRole="radio"
                  accessibilityState={{ selected: option.selected }}
                  accessibilityLabel={`${option.label} — ${option.hint}`}
                  style={({ pressed }) => [
                    styles.option,
                    index > 0 ? styles.divider : null,
                    pressed ? styles.pressedRow : null,
                  ]}
                >
                  <Text style={styles.glyph}>{option.glyph}</Text>
                  <View style={styles.optionTexts}>
                    <Text
                      style={[styles.optionLabel, option.selected ? styles.optionLabelOn : null]}
                      numberOfLines={1}
                    >
                      {option.label}
                    </Text>
                    <Text style={styles.optionHint} numberOfLines={1}>
                      {option.hint}
                    </Text>
                  </View>
                  <Text
                    style={[styles.check, option.selected ? null : styles.checkOff]}
                    accessibilityElementsHidden
                  >
                    ✓
                  </Text>
                </Pressable>
              ))}
            </View>

            <Text style={styles.groupTitle}>{t('lang.title')}</Text>
            <View style={styles.card}>
              {model.language.map((option, index) => (
                <Pressable
                  key={option.choice}
                  onPress={() => pickLang(option.choice)}
                  testID={`details-lang-${option.choice}`}
                  accessibilityRole="radio"
                  accessibilityState={{ selected: option.selected }}
                  accessibilityLabel={`${option.label} — ${option.hint}`}
                  style={({ pressed }) => [
                    styles.option,
                    index > 0 ? styles.divider : null,
                    pressed ? styles.pressedRow : null,
                  ]}
                >
                  <Text style={styles.glyph}>{option.glyph}</Text>
                  <View style={styles.optionTexts}>
                    <Text
                      style={[styles.optionLabel, option.selected ? styles.optionLabelOn : null]}
                      numberOfLines={1}
                    >
                      {option.label}
                    </Text>
                    <Text style={styles.optionHint} numberOfLines={1}>
                      {option.hint}
                    </Text>
                  </View>
                  <Text
                    style={[styles.check, option.selected ? null : styles.checkOff]}
                    accessibilityElementsHidden
                  >
                    ✓
                  </Text>
                </Pressable>
              ))}
            </View>

            <Text style={styles.groupTitle}>{t('mobile.details.connection')}</Text>
            <View style={styles.card}>
              {model.connection.map((row, index) => (
                <View
                  key={row.key}
                  testID={`details-row-${row.key}`}
                  style={[styles.row, index > 0 ? styles.divider : null]}
                >
                  <Text style={styles.rowLabel}>{row.label}</Text>
                  <Text
                    style={[styles.rowValue, row.mono ? styles.rowValueMono : null]}
                    numberOfLines={2}
                    selectable={row.selectable}
                  >
                    {row.value}
                  </Text>
                </View>
              ))}
            </View>

            <Text style={styles.groupTitle}>{t('mobile.details.workspace')}</Text>
            <View style={styles.card}>
              <View testID="details-row-workspace" style={styles.row}>
                <Text style={styles.rowLabel}>{t('mobile.details.projectPath')}</Text>
                <Text
                  style={[styles.rowValue, styles.rowValueMono]}
                  numberOfLines={2}
                  selectable={model.workspace.selectable}
                >
                  {model.workspace.value}
                </Text>
              </View>
              <Text style={[styles.copyHint, styles.divider]}>{t('mobile.details.copyHint')}</Text>
            </View>

            {/* ADR-0007 §8: eviction is a details-sheet fact, not a toast. */}
            {steerEvictedLine ? (
              <View testID="details-steers-evicted" style={styles.card}>
                <View style={styles.row}>
                  <Text style={styles.rowLabel}>{t('mobile.steer.evictedLabel')}</Text>
                  <Text style={styles.rowValue} numberOfLines={2}>
                    {steerEvictedLine}
                  </Text>
                </View>
              </View>
            ) : null}

            {pairings ? (
              <View
                testID="details-addressbook"
                onLayout={(event) => setAddressBookY(event.nativeEvent.layout.y)}
              >
                <Text style={styles.groupTitle}>{t('mobile.addressbook.title')}</Text>
                <PairingList
                  pairings={pairings}
                  activeId={currentPairingId ?? ''}
                  disabled={pairingBusy}
                  showLabel={false}
                  emptyHint={t('mobile.pairings.emptyHintAddressbook')}
                  onSelect={(pairing) => onSelectPairing?.(pairing)}
                  onManage={(pairing) => onManagePairing?.(pairing)}
                  onClearRevoked={onClearRevoked ? confirmClearRevoked : undefined}
                />
                {clearedRevoked !== null ? (
                  <Text testID="addressbook-cleared" style={styles.copyHint}>
                    {t('mobile.addressbook.clearRevokedDone', { n: clearedRevoked })}
                  </Text>
                ) : null}
              </View>
            ) : null}
          </ScrollView>

          {/* Service-level action: only exists when the daemon advertises
              `service.restart`. Confirm → 202 → 1s polls; the row disables
              itself while that runs and reports the outcome inline. */}
          {canRestart && onRestart ? (
            <>
              <View style={styles.disconnectDivider} />
              <Pressable
                onPress={confirmRestart}
                disabled={restartBusy}
                testID="details-restart"
                accessibilityRole="button"
                accessibilityLabel={t('mobile.restart.action')}
                accessibilityHint={t('mobile.restart.hint')}
                accessibilityState={{ disabled: restartBusy, busy: restartBusy }}
                style={({ pressed }) => [
                  styles.disconnectAction,
                  pressed && !restartBusy ? styles.pressedRow : null,
                  restartBusy ? styles.restartRowBusy : null,
                ]}
              >
                <View style={styles.restartTexts}>
                  <Text style={styles.restartLabel}>{t('mobile.restart.action')}</Text>
                  <Text style={styles.disconnectHint}>{t('mobile.restart.hint')}</Text>
                  {restartLine ? (
                    <Text
                      testID="details-restart-status"
                      style={[styles.restartStatus, restartToneStyle]}
                    >
                      {restartLine.text}
                    </Text>
                  ) : null}
                  {restartLine?.command ? (
                    <Text testID="details-restart-command" style={styles.restartCommand}>
                      {t('mobile.restart.recovery', { command: restartLine.command })}
                    </Text>
                  ) : null}
                  {restartFault ? (
                    <Text testID="details-restart-warning" style={styles.restartWarn}>
                      {restartFault.text}
                    </Text>
                  ) : null}
                  {restartFault?.command && !restartLine?.command ? (
                    <Text testID="details-restart-warning-command" style={styles.restartCommand}>
                      {t('mobile.restart.recovery', { command: restartFault.command })}
                    </Text>
                  ) : null}
                </View>
                {restartBusy ? <ActivityIndicator size="small" color={colors.muted} /> : null}
              </Pressable>
            </>
          ) : null}

          {/* The only disconnect entry: a text action at the very bottom,
              separated from the groups above and deliberately not a filled
              button. Pinned above Close so it cannot hide behind the footer. */}
          <View style={styles.disconnectDivider} />
          <Pressable
            onPress={confirmDisconnect}
            testID="details-disconnect"
            accessibilityRole="button"
            accessibilityLabel={t('mobile.details.disconnect')}
            accessibilityHint={t('mobile.details.disconnectHint')}
            style={({ pressed }) => [styles.disconnectAction, pressed ? styles.pressedRow : null]}
          >
            <Text style={styles.disconnectLabel}>{t('mobile.details.disconnect')}</Text>
            <Text style={styles.disconnectHint}>{t('mobile.details.disconnectHint')}</Text>
          </Pressable>

          <Pressable
            onPress={onClose}
            testID="details-footer-close"
            accessibilityRole="button"
            style={({ pressed }) => [styles.footer, pressed ? styles.pressed : null]}
          >
            <Text style={styles.footerText}>{t('mobile.details.close')}</Text>
          </Pressable>
        </View>
      </View>
    </Modal>
  );
}

const makeStyles = (colors: Palette) =>
  StyleSheet.create({
    overlay: {
      flex: 1,
      justifyContent: 'flex-end',
      alignItems: 'center',
      backgroundColor: 'rgba(0,0,0,0.55)',
    },
    sheet: {
      maxHeight: '86%',
      backgroundColor: colors.elevated,
      borderTopWidth: StyleSheet.hairlineWidth,
      borderColor: colors.lineStrong,
      borderTopLeftRadius: radius.lg,
      borderTopRightRadius: radius.lg,
      paddingHorizontal: spacing.lg,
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
      alignItems: 'center',
      gap: spacing.sm,
      paddingTop: spacing.md,
      paddingBottom: spacing.sm,
    },
    headTexts: {
      flex: 1,
      gap: 1,
    },
    title: {
      fontSize: 16,
      fontWeight: '700',
      color: colors.text,
    },
    subtitle: {
      fontSize: 11,
      color: colors.faint,
    },
    /** 44×44 hit target that still reads as an icon, not a filled button. */
    closeButton: {
      width: 44,
      height: 44,
      alignItems: 'center',
      justifyContent: 'center',
      borderRadius: radius.md,
    },
    closeGlyph: {
      fontSize: 17,
      lineHeight: 20,
      color: colors.muted,
    },
    pressed: {
      opacity: 0.6,
    },
    body: {
      flexGrow: 0,
      flexShrink: 1,
    },
    bodyContent: {
      paddingBottom: spacing.sm,
      gap: 6,
    },
    groupTitle: {
      marginTop: spacing.sm,
      marginBottom: 2,
      fontSize: 11,
      fontWeight: '700',
      letterSpacing: 0.4,
      color: colors.faint,
    },
    card: {
      borderRadius: radius.md,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: colors.lineStrong,
      backgroundColor: colors.surface,
      overflow: 'hidden',
    },
    option: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 10,
      minHeight: 52,
      paddingHorizontal: spacing.md,
    },
    divider: {
      borderTopWidth: StyleSheet.hairlineWidth,
      borderTopColor: colors.line,
    },
    pressedRow: {
      backgroundColor: colors.selected,
    },
    glyph: {
      width: 22,
      textAlign: 'center',
      fontSize: 16,
      color: colors.text,
    },
    optionTexts: {
      flex: 1,
      gap: 1,
      minWidth: 0,
    },
    optionLabel: {
      fontSize: 14,
      color: colors.text,
    },
    optionLabelOn: {
      fontWeight: '700',
    },
    optionHint: {
      fontSize: 10,
      color: colors.faint,
    },
    check: {
      width: 18,
      textAlign: 'center',
      fontSize: 13,
      color: colors.indigoText,
    },
    checkOff: {
      opacity: 0,
    },
    row: {
      flexDirection: 'row',
      alignItems: 'flex-start',
      gap: spacing.sm,
      paddingHorizontal: spacing.md,
      paddingVertical: 10,
    },
    rowLabel: {
      width: 76,
      fontSize: 11,
      color: colors.faint,
      lineHeight: 17,
    },
    rowValue: {
      flex: 1,
      minWidth: 0,
      fontSize: 13,
      lineHeight: 18,
      color: colors.text,
    },
    rowValueMono: {
      fontFamily: mono,
      fontSize: 11,
      lineHeight: 16,
    },
    copyHint: {
      paddingHorizontal: spacing.md,
      paddingVertical: 6,
      fontSize: 10,
      color: colors.faint,
    },
    /** A hairline separates the groups from the (rarely used) disconnect. */
    disconnectDivider: {
      marginTop: spacing.md,
      borderTopWidth: StyleSheet.hairlineWidth,
      borderTopColor: colors.lineStrong,
    },
    disconnectAction: {
      marginTop: spacing.xs,
      paddingVertical: spacing.sm,
      paddingHorizontal: spacing.xs,
      gap: 2,
    },
    /** Text, not a filled button — red ink is the only destructive cue. */
    disconnectLabel: {
      fontSize: 13,
      fontWeight: '600',
      color: colors.error,
    },
    disconnectHint: {
      fontSize: 10,
      lineHeight: 15,
      color: colors.faint,
    },
    restartTexts: {
      flex: 1,
      minWidth: 0,
      gap: 2,
    },
    /** Neutral ink: restarting is a service action, not a destructive one. */
    restartLabel: {
      fontSize: 13,
      fontWeight: '600',
      color: colors.text,
    },
    restartRowBusy: {
      opacity: 0.85,
    },
    restartStatus: {
      marginTop: 2,
      fontSize: 11,
      lineHeight: 16,
    },
    restartBusy: {
      color: colors.muted,
    },
    restartOk: {
      color: colors.mint,
      fontWeight: '600',
    },
    restartWarn: {
      color: colors.warn,
      fontWeight: '600',
    },
    restartError: {
      color: colors.error,
      fontWeight: '600',
    },
    restartCommand: {
      fontFamily: mono,
      fontSize: 10,
      lineHeight: 15,
      color: colors.muted,
    },
    footer: {
      marginTop: spacing.sm,
      marginBottom: spacing.xs,
      minHeight: 44,
      alignItems: 'center',
      justifyContent: 'center',
      borderRadius: radius.lg,
      backgroundColor: colors.primary,
    },
    footerText: {
      fontSize: 14,
      fontWeight: '700',
      color: colors.onPrimary,
    },
  });
