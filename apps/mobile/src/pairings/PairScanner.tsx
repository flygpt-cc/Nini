/**
 * B's viewfinder: point the camera at A's QR (T826).
 *
 * `expo-camera` is a native dependency (added by this task), so this component
 * is the only part of the feature a node test cannot reach — which is exactly
 * why it holds no logic: the classification and the "one dial per code" latch
 * live in `pairings/scan.ts` (pure, tested), and this file only wires the camera
 * to them.
 *
 * The permission gate is not an afterthought: a phone that refused the camera
 * once must still be able to pair, so the denied state offers the manual code
 * field instead of a dead end.
 */

import { useEffect, useRef } from 'react';
import { ActivityIndicator, Modal, Pressable, StyleSheet, Text, View } from 'react-native';
import { CameraView, useCameraPermissions } from 'expo-camera';

import { t } from '../i18n';
import { spacing, useThemedStyles, type Palette } from '../theme';
import type { PairPayload } from './link';
import { SCAN_HINT_KEY, acceptFrame, latchScanGate, newScanGate, scanOnce } from './scan';

export interface PairScannerProps {
  visible: boolean;
  onClose(): void;
  /** A usable link was read. The caller connects; the scanner is done. */
  onPaired(payload: PairPayload): void;
  /** A `nini://pair` link this build cannot honour (e.g. `v=2`). */
  onError(message: string): void;
  /** Camera denied / unavailable: fall back to typing the code. */
  onManual(): void;
}

export function PairScanner({ visible, onClose, onPaired, onError, onManual }: PairScannerProps) {
  const styles = useThemedStyles(makeStyles);
  const [permission, requestPermission] = useCameraPermissions();
  // A ref, not state: `onBarcodeScanned` fires several times per second and a
  // state update would re-register the callback on every frame.
  const gate = useRef(newScanGate());

  // Every time the sheet opens, allow exactly one new dial.
  useEffect(() => {
    if (visible) gate.current = newScanGate();
  }, [visible]);

  const handleScan = ({ data }: { data: string }) => {
    if (!acceptFrame(gate.current, data, Date.now())) return;
    const outcome = scanOnce(data);
    if (outcome.kind === 'ignored') return;
    if (outcome.kind === 'error') {
      // Heading + reason on one line: 「这张码不能用：这张二维码来自更新的版本
      // （v2）…」. `detail` is the version number only — never the code itself.
      onError(`${t(outcome.headlineKey)}：${t(outcome.copyKey, { version: outcome.detail })}`);
      return;
    }
    // Latch before dialling: a second frame must not spend a single-use code.
    latchScanGate(gate.current, data, Date.now());
    onPaired(outcome.payload);
  };

  const denied = permission !== null && !permission.granted;
  const granted = permission?.granted === true;

  const renderBody = () => {
    if (!permission) {
      return (
        <View style={styles.center} testID="pair-scanner-loading">
          <ActivityIndicator color="#ffffff" />
          <Text style={styles.hint}>{t('mobile.scan.starting')}</Text>
        </View>
      );
    }
    if (denied) {
      return (
        <View style={styles.center} testID="pair-scanner-denied">
          <Text style={styles.title}>{t('mobile.scan.deniedTitle')}</Text>
          <Text style={styles.hint}>{t('mobile.scan.deniedBody')}</Text>
          {permission.canAskAgain ? (
            <Pressable
              onPress={() => void requestPermission()}
              accessibilityRole="button"
              style={({ pressed }) => [styles.button, pressed ? styles.pressed : null]}
              testID="pair-scanner-request"
            >
              <Text style={styles.buttonText}>{t('mobile.scan.grant')}</Text>
            </Pressable>
          ) : null}
          <Pressable
            onPress={onManual}
            accessibilityRole="button"
            style={({ pressed }) => [styles.secondary, pressed ? styles.pressed : null]}
            testID="pair-scanner-manual"
          >
            <Text style={styles.secondaryText}>{t('mobile.scan.typeInstead')}</Text>
          </Pressable>
        </View>
      );
    }
    if (!granted) return <View style={styles.center} />;
    return (
      <CameraView
        style={StyleSheet.absoluteFill}
        facing="back"
        barcodeScannerSettings={{ barcodeTypes: ['qr'] }}
        onBarcodeScanned={visible ? handleScan : undefined}
        testID="pair-scanner-camera"
      />
    );
  };

  return (
    <Modal visible={visible} animationType="slide" onRequestClose={onClose} transparent={false}>
      <View style={styles.root} testID="pair-scanner">
        {renderBody()}
        <View style={[styles.top, StyleSheet.absoluteFill]}>
          <View style={styles.frame} />
          <Text style={styles.hint}>{t(SCAN_HINT_KEY)}</Text>
          <Pressable
            onPress={onClose}
            accessibilityRole="button"
            accessibilityLabel={t('action.cancel')}
            style={({ pressed }) => [styles.close, pressed ? styles.pressed : null]}
            testID="pair-scanner-close"
          >
            <Text style={styles.closeText}>{t('action.cancel')}</Text>
          </Pressable>
        </View>
      </View>
    </Modal>
  );
}

function makeStyles(_palette: Palette) {
  return StyleSheet.create({
    root: { flex: 1, backgroundColor: '#000000' },
    // Everything above the camera must be `pointerEvents="none"`-ish: the frame
    // and hint are outlined boxes only, so taps still reach the shutter.
    top: { alignItems: 'center', justifyContent: 'space-between', paddingVertical: 72, paddingHorizontal: spacing.xl },
    frame: {
      width: 240,
      height: 240,
      borderRadius: 16,
      borderWidth: 2,
      borderColor: 'rgba(255,255,255,0.85)',
    },
    center: { flex: 1, alignItems: 'center', justifyContent: 'center', padding: spacing.xl, gap: spacing.md },
    title: { color: '#ffffff', fontSize: 17, fontWeight: '600', textAlign: 'center' },
    hint: { color: 'rgba(255,255,255,0.85)', fontSize: 14, textAlign: 'center' },
    button: {
      paddingHorizontal: spacing.xl,
      paddingVertical: spacing.md,
      borderRadius: 12,
      backgroundColor: '#ffffff',
    },
    buttonText: { color: '#000000', fontSize: 15, fontWeight: '600' },
    secondary: { paddingVertical: spacing.sm, paddingHorizontal: spacing.md },
    secondaryText: { color: 'rgba(255,255,255,0.85)', fontSize: 14 },
    close: {
      position: 'absolute',
      top: 48,
      right: spacing.lg,
      paddingVertical: spacing.sm,
      paddingHorizontal: spacing.md,
    },
    closeText: { color: '#ffffff', fontSize: 15 },
    pressed: { opacity: 0.6 },
  });
}
