/**
 * The video artifact: `expo-video` with native controls + fullscreen.
 *
 * Native controls give play/pause/scrub/fullscreen and a system way out of
 * fullscreen, which is exactly the "可全屏、可退出" requirement without writing
 * a second gesture layer. What we add is the app-level contract:
 *
 *  - the bytes come from `files.raw` with the ETag header (`If-None-Match`);
 *  - starting playback claims the media focus, which pauses a running podcast —
 *    the two never share a soundtrack;
 *  - a decode/HTTP failure renders one readable line instead of a dead frame.
 */

import { useEffect, useRef, useState } from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';
import type { ComponentRef } from 'react';
import { VideoView, useVideoPlayer } from 'expo-video';

import { t } from '../../i18n';
import { etagForPath, probeMedia, rememberEtag } from '../../media/cache';
import type { MediaArtifact } from '../../media/capabilities';
import { formatFileSize } from '../../media/capabilities';
import { mediaFocus } from '../../media/focus';
import { MEDIA_TOUCH_TARGET, classifyMediaError, errorKey } from '../../media/player';
import { useMediaSource } from './useMediaSource';
import { useStore } from '../../store/StoreProvider';
import { radius, spacing, useThemedStyles, type Palette } from '../../theme';

export interface VideoPlayerCardProps {
  artifact: MediaArtifact;
}

export function VideoPlayerCard({ artifact }: VideoPlayerCardProps) {
  const styles = useThemedStyles(makeStyles);
  const { config } = useStore();
  const connection = config && config.mode === 'direct' ? config : null;

  const [etag, setEtag] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const probed = useRef(false);
  const viewRef = useRef<ComponentRef<typeof VideoView>>(null);

  // §41.8: bytes need a short-lived media token, signed before the player mounts.
  const { source, phase, retry } = useMediaSource(connection, artifact.path, etag);
  const videoSource = source ? { uri: source.uri, headers: source.headers } : null;
  const player = useVideoPlayer(videoSource, (instance) => {
    instance.loop = false;
  });

  // Probe once for the ETag (same conditional request as images / audio).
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
    })();
    return () => {
      live = false;
    };
  }, [artifact.path, connection, source]);

  // Two soundtracks must never overlap: a playing video takes the focus, which
  // tells the audio card to pause itself.
  useEffect(() => {
    const sub = player.addListener('playingChange', ({ isPlaying }) => {
      if (isPlaying) mediaFocus.claim('video');
    });
    return () => sub.remove();
  }, [player]);

  useEffect(() => {
    const sub = player.addListener('statusChange', ({ status, error: playerError }) => {
      if (status === 'error') {
        setError(errorKey(classifyMediaError({ message: playerError?.message })));
      }
    });
    return () => sub.remove();
  }, [player]);

  if (!source) {
    // §41.8: a missing URL is「正在准备媒体」/「此文件需要重新授权」— not a dead player.
    return (
      <View style={styles.blocked} testID={`video-player-auth-${artifact.id}`}>
        <Text style={styles.blockedTitle}>
          {phase === 'reauthorize'
            ? t('mobile.media.reauthorize')
            : phase === 'pending'
              ? t('mobile.media.pending')
              : t('mobile.media.serviceUnsupported')}
        </Text>
        <Text style={styles.blockedBody}>
          {artifact.title} · {formatFileSize(artifact.size)}
        </Text>
        {phase === 'reauthorize' ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={t('mobile.media.retry')}
            onPress={retry}
            style={({ pressed }) => [styles.authRetry, pressed ? styles.pressed : null]}
          >
            <Text style={styles.authRetryText}>{t('mobile.media.retry')}</Text>
          </Pressable>
        ) : null}
      </View>
    );
  }

  return (
    <View style={styles.root} testID={`video-player-${artifact.id}`}>
      <VideoView
        ref={viewRef}
        player={player}
        style={styles.video}
        contentFit="contain"
        nativeControls
        fullscreenOptions={{ enable: true }}
        accessibilityLabel={artifact.title}
      />
      <View style={styles.footer}>
        <Text style={styles.title} numberOfLines={1}>
          {artifact.title}
        </Text>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={t('mobile.media.video.fullscreen')}
          testID={`video-fullscreen-${artifact.id}`}
          onPress={() => {
            void viewRef.current?.enterFullscreen();
          }}
          style={({ pressed }) => [styles.fullscreen, pressed ? styles.pressed : null]}
        >
          <Text style={styles.fullscreenText}>{t('mobile.media.video.fullscreen')}</Text>
        </Pressable>
      </View>
      {error ? <Text style={styles.error}>{t(error)}</Text> : null}
    </View>
  );
}

const makeStyles = (colors: Palette) =>
  StyleSheet.create({
    root: {
      gap: spacing.sm,
      borderRadius: radius.md,
      overflow: 'hidden',
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: colors.line,
      backgroundColor: colors.surface,
    },
    video: {
      width: '100%',
      aspectRatio: 16 / 9,
      backgroundColor: '#000000',
    },
    footer: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      gap: spacing.sm,
      paddingHorizontal: spacing.md,
      paddingBottom: spacing.sm,
    },
    title: {
      flex: 1,
      minWidth: 0,
      fontSize: 13,
      fontWeight: '600',
      color: colors.text,
    },
    fullscreen: {
      minHeight: MEDIA_TOUCH_TARGET,
      minWidth: MEDIA_TOUCH_TARGET,
      paddingHorizontal: spacing.sm,
      alignItems: 'center',
      justifyContent: 'center',
      borderRadius: radius.sm,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: colors.line,
    },
    fullscreenText: {
      fontSize: 13,
      color: colors.text,
    },
    error: {
      paddingHorizontal: spacing.md,
      paddingBottom: spacing.sm,
      fontSize: 12,
      color: colors.error,
    },
    pressed: {
      opacity: 0.6,
    },
    blocked: {
      gap: spacing.xs,
      padding: spacing.md,
      borderRadius: radius.md,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: colors.line,
      backgroundColor: colors.surface,
    },
    blockedTitle: {
      fontSize: 13,
      fontWeight: '600',
      color: colors.muted,
    },
    authRetry: {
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
    authRetryText: {
      fontSize: 13,
      fontWeight: '600',
      color: colors.text,
    },
    blockedBody: {
      fontSize: 12,
      color: colors.faint,
    },
  });
