/**
 * Thumbnail for a stored image attachment (the `file` part) + full-screen view.
 *
 * The bytes come from `imageSourceFor`: a direct attachment resolves to
 * `GET /api/uploads/{id}` with the bearer in `source.headers` (an `<Image>` URL
 * never carries a credential), a relay attachment carries inline base64.
 * When neither is resolvable (e.g. a relay-sent message opened on a direct
 * connection) the component degrades to the filename chip instead of a broken
 * image.
 */

import { useMemo, useState } from 'react';
import { Image, Modal, Pressable, StyleSheet, Text, View } from 'react-native';

import { t } from '../i18n';
import { useStore } from '../store/StoreProvider';
import { radius, spacing, useThemedStyles, type Palette } from '../theme';
import { storedImageFromState } from '../uploads/attachment';
import { imageConnectionFrom, imageSourceFor } from '../uploads/render';

const THUMB_MAX_WIDTH = 232;
const THUMB_MAX_HEIGHT = 300;

export function AttachmentImage({ state }: { state: Record<string, unknown> | null }) {
  const styles = useThemedStyles(makeStyles);
  const { config } = useStore();
  const [open, setOpen] = useState(false);
  const stored = storedImageFromState(state);
  // One source object per (attachment, connection): the URL is now token-free, so
  // re-renders hand `<Image>` the same `uri` and RN reuses one cache entry
  // instead of kicking off a reload (T1056).
  //
  // T1079 on-device measurement (2026-12-15): one upload as the thumbnail plus
  // 8 fresh full-screen mounts (open/close the viewer each time, same URL +
  // Authorization header):
  //   · iOS 27.2 simulator — Expo Go 58.0.7 (SDK 58): 1 GET /api/uploads/{id} total
  //   · Android 16 / API 36 emulator — debug build (RN 0.88.1): 1 GET total
  // So on both platforms headers do not defeat the native cache key: repeated
  // renders reuse the cached bytes instead of re-fetching. (URL stability across
  // token rotation is pinned by `scripts/upload.test.mjs`.)
  const connection = useMemo(() => imageConnectionFrom(config), [config]);
  const source = useMemo(() => imageSourceFor(state, connection), [state, connection]);

  if (!stored) return null;

  const ratio = stored.width && stored.height ? stored.width / stored.height : 4 / 3;
  const width = Math.min(THUMB_MAX_WIDTH, THUMB_MAX_HEIGHT * ratio);
  const height = Math.min(THUMB_MAX_HEIGHT, width / ratio);

  if (!source) {
    return (
      <View style={styles.fileChip}>
        <Text style={styles.fileText} numberOfLines={1}>
          {stored.name}
        </Text>
      </View>
    );
  }

  return (
    <View style={styles.wrap}>
      <Pressable
        onPress={() => setOpen(true)}
        accessibilityRole="imagebutton"
        accessibilityLabel={t('mobile.upload.openImage', { name: stored.name })}
        testID="attachment-thumb"
        style={({ pressed }) => [styles.thumb, pressed ? styles.pressed : null]}
      >
        <Image
          source={{ uri: source.uri, headers: source.headers }}
          style={[styles.image, { width, height }]}
          resizeMode="cover"
          accessibilityIgnoresInvertColors
        />
      </Pressable>
      {stored.size ? (
        <Text style={styles.caption} numberOfLines={1}>
          {stored.name}
        </Text>
      ) : null}

      <Modal
        visible={open}
        transparent
        animationType="fade"
        onRequestClose={() => setOpen(false)}
        supportedOrientations={['portrait', 'landscape']}
      >
        <Pressable
          style={styles.backdrop}
          onPress={() => setOpen(false)}
          accessibilityRole="button"
          accessibilityLabel={t('mobile.upload.closeImage')}
          testID="attachment-viewer"
        >
          <Image
            source={{ uri: source.uri, headers: source.headers }}
            style={styles.full}
            resizeMode="contain"
          />
          <Text style={styles.fullCaption} numberOfLines={1}>
            {stored.name}
          </Text>
        </Pressable>
      </Modal>
    </View>
  );
}

const makeStyles = (colors: Palette) =>
  StyleSheet.create({
    wrap: {
      alignSelf: 'flex-start',
      gap: 2,
    },
    thumb: {
      borderRadius: radius.md,
      overflow: 'hidden',
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: colors.lineStrong,
    },
    pressed: {
      opacity: 0.85,
    },
    image: {
      backgroundColor: colors.inlineCodeBg,
    },
    caption: {
      fontSize: 10,
      color: colors.faint,
    },
    backdrop: {
      flex: 1,
      backgroundColor: 'rgba(0,0,0,0.94)',
      alignItems: 'center',
      justifyContent: 'center',
      padding: spacing.lg,
    },
    full: {
      width: '100%',
      height: '100%',
    },
    fullCaption: {
      position: 'absolute',
      bottom: spacing.xl,
      left: spacing.lg,
      right: spacing.lg,
      textAlign: 'center',
      fontSize: 12,
      color: '#CCCCCC',
    },
    fileChip: {
      alignSelf: 'flex-start',
      paddingHorizontal: spacing.sm,
      paddingVertical: spacing.xs,
      borderRadius: radius.sm,
      backgroundColor: colors.inlineCodeBg,
    },
    fileText: {
      fontSize: 12,
      color: colors.muted,
    },
  });
