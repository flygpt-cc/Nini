/**
 * One image from `files.raw`, with its own loading / retry state.
 *
 * Used standalone (a single image artifact) and inside every storyboard cell.
 * Two rules matter:
 *
 *  - the bytes come from `useMediaSource` → `mediaSourceFor`
 *    (`/api/files/raw?path=…&mt=…`, a short-lived media token — §41.8),
 *    never a bare file path and never an inline copy of the bytes;
 *  - the ETag is replayed as `If-None-Match`, so re-opening a panel costs a
 *    `304` instead of a transfer. We probe once with `HEAD` and keep only the
 *    ETag on the device (`media/cache.ts`).
 *
 * A failure is contained here: the retry button re-mounts this one image, and
 * the caller (a panel cell) never has to re-render the page.
 */

import { useEffect, useRef, useState } from 'react';
import { ActivityIndicator, Image, Pressable, StyleSheet, Text, View } from 'react-native';

import { t } from '../../i18n';
import { etagForPath, probeMedia, rememberEtag } from '../../media/cache';
import type { MediaArtifact } from '../../media/capabilities';
import { formatFileSize } from '../../media/capabilities';
import { MEDIA_TOUCH_TARGET } from '../../media/player';
import { useMediaSource } from './useMediaSource';
import { useStore } from '../../store/StoreProvider';
import { radius, spacing, useThemedStyles, type Palette } from '../../theme';

export interface MediaImageProps {
  artifact: MediaArtifact;
  /** Fixed height for a storyboard cell; omit to let the image size itself. */
  height?: number;
  onLoaded?(etag: string | null): void;
  onFailed?(): void;
}

export function MediaImage({ artifact, height, onLoaded, onFailed }: MediaImageProps) {
  const styles = useThemedStyles(makeStyles);
  const { config } = useStore();
  const [etag, setEtag] = useState<string | null>(null);
  const [loaded, setLoaded] = useState(false);
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const probed = useRef(false);

  const connection = config && config.mode === 'direct' ? config : null;
  // §41.8: the URL carries a short-lived media token, signed before the image
  // mounts (and renewed ahead of expiry by `useMediaSource`).
  const { source, phase, retry } = useMediaSource(connection, artifact.path, etag);

  // One HEAD per path per mount: learn the ETag, remember it, and turn an
  // explicit status (404 / 410) into the panel's error state immediately.
  useEffect(() => {
    if (!connection || !source || probed.current) return;
    probed.current = true;
    let live = true;
    void (async () => {
      const stored = await etagForPath(artifact.path);
      if (!live) return;
      const probe = await probeMedia(fetch, source.uri, source.headers);
      if (!live) return;
      if (probe.etag) {
        setEtag(probe.etag);
        void rememberEtag(artifact.path, probe.etag);
      } else if (stored) {
        setEtag(stored);
      }
      if (probe.status === 404 || probe.status === 410) {
        setFailed(true);
        onFailed?.();
      }
    })();
    return () => {
      live = false;
    };
  }, [artifact.path, connection, onFailed, source]);

  if (!source) {
    if (phase === 'reauthorize') {
      return (
        <View style={styles.unavailable} testID={`media-image-auth-${artifact.id}`}>
          <Text style={styles.unavailableTitle}>{t('mobile.media.reauthorize')}</Text>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={t('mobile.media.reauthorize')}
            onPress={retry}
            style={({ pressed }) => [styles.retry, pressed ? styles.pressed : null]}
          >
            <Text style={styles.retryText}>{t('mobile.media.retry')}</Text>
          </Pressable>
        </View>
      );
    }
    return (
      <View style={styles.unavailable}>
        <Text style={styles.unavailableTitle}>
          {phase === 'pending' ? t('mobile.media.pending') : t('mobile.media.serviceUnsupported')}
        </Text>
        <Text style={styles.unavailableBody} numberOfLines={1}>
          {artifact.title} · {formatFileSize(artifact.size)}
        </Text>
      </View>
    );
  }

  if (failed) {
    return (
      <View style={styles.unavailable}>
        <Text style={styles.unavailableTitle}>{t('mobile.media.image.failed')}</Text>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={t('mobile.media.image.retry')}
          testID={`media-image-retry-${artifact.id}`}
          onPress={() => {
            setFailed(false);
            setLoaded(false);
            setAttempt((value) => value + 1);
          }}
          style={({ pressed }) => [styles.retry, pressed ? styles.pressed : null]}
        >
          <Text style={styles.retryText}>{t('mobile.media.image.retry')}</Text>
        </Pressable>
      </View>
    );
  }

  return (
    <View style={[styles.frame, { height: height ?? 220 }]}>
      <Image
        key={attempt}
        source={{ uri: source.uri, headers: source.headers }}
        style={styles.image}
        resizeMode="contain"
        accessibilityIgnoresInvertColors
        accessibilityLabel={artifact.title}
        onLoad={() => {
          setLoaded(true);
          onLoaded?.(etag);
        }}
        onError={() => {
          setFailed(true);
          onFailed?.();
        }}
      />
      {loaded ? null : (
        <View style={styles.loading} pointerEvents="none">
          <ActivityIndicator size="small" />
        </View>
      )}
    </View>
  );
}

const makeStyles = (colors: Palette) =>
  StyleSheet.create({
    frame: {
      width: '100%',
      minHeight: 120,
      borderRadius: radius.md,
      overflow: 'hidden',
      backgroundColor: colors.surface,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: colors.line,
    },
    image: {
      position: 'absolute',
      top: 0,
      right: 0,
      bottom: 0,
      left: 0,
    },
    loading: {
      position: 'absolute',
      top: 0,
      right: 0,
      bottom: 0,
      left: 0,
      alignItems: 'center',
      justifyContent: 'center',
    },
    unavailable: {
      minHeight: 88,
      borderRadius: radius.md,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: colors.line,
      backgroundColor: colors.surface,
      paddingHorizontal: spacing.md,
      paddingVertical: spacing.md,
      gap: spacing.xs,
      justifyContent: 'center',
    },
    unavailableTitle: {
      fontSize: 13,
      fontWeight: '600',
      color: colors.muted,
    },
    unavailableBody: {
      fontSize: 12,
      color: colors.faint,
    },
    retry: {
      alignSelf: 'flex-start',
      minHeight: MEDIA_TOUCH_TARGET,
      minWidth: MEDIA_TOUCH_TARGET,
      justifyContent: 'center',
      paddingHorizontal: spacing.md,
      marginTop: spacing.xs,
      borderRadius: radius.sm,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: colors.lineStrong,
    },
    retryText: {
      fontSize: 13,
      fontWeight: '600',
      color: colors.text,
    },
    pressed: {
      opacity: 0.6,
    },
  });
