/**
 * The podcast player: progress, ±15s, speed, ended callback, loading, errors.
 *
 * `expo-audio` owns the native session; this component owns the product rules
 * the task asks for, and keeps them honest:
 *
 *  - **background playback** — `setAudioModeAsync({ shouldPlayInBackground:
 *    true })` is awaited before the 「支持后台播放」 line appears. If the mode is
 *    rejected the line never renders, so the UI never promises something the
 *    build cannot do (the iOS side also needs the `expo-audio` config plugin,
 *    which `app.json` carries — that takes a new dev build, not an OTA patch).
 *  - **seek** — offered only when the service answered `Accept-Ranges: bytes`.
 *    Without Range the thumb is inert and the copy says why; we never fake a
 *    draggable bar over a byte stream that cannot seek.
 *  - **errors** — missing file / no Range / decode are three distinct lines
 *    (`player.ts#errorKey`), never one generic "failed".
 *  - **one soundtrack** — claiming the audio focus pauses a running video, and a
 *    video claiming it pauses this player (`media/focus.ts`).
 */

import { useEffect, useReducer, useRef, useState } from 'react';
import { ActivityIndicator, PanResponder, Pressable, StyleSheet, Text, View } from 'react-native';
import { setAudioModeAsync, useAudioPlayer, useAudioPlayerStatus } from 'expo-audio';

import { t } from '../../i18n';
import { etagForPath, probeMedia, rememberEtag } from '../../media/cache';
import type { MediaArtifact } from '../../media/capabilities';
import { formatFileSize } from '../../media/capabilities';
import { mediaFocus, shouldPause } from '../../media/focus';
import {
  MEDIA_TOUCH_TARGET,
  SEEK_STEP_SECONDS,
  canSeek,
  clampSeek,
  classifyMediaError,
  errorKey,
  formatClock,
  initialPlayerState,
  nextSpeed,
  playerReducer,
} from '../../media/player';
import { useMediaSource } from './useMediaSource';
import { useStore } from '../../store/StoreProvider';
import { radius, spacing, useThemedStyles, type Palette } from '../../theme';

export interface AudioPlayerCardProps {
  artifact: MediaArtifact;
  /** Fired once when the track reaches its end. */
  onEnded?(): void;
}

export function AudioPlayerCard({ artifact, onEnded }: AudioPlayerCardProps) {
  const styles = useThemedStyles(makeStyles);
  const { config } = useStore();
  const connection = config && config.mode === 'direct' ? config : null;

  const [etag, setEtag] = useState<string | null>(null);
  const [rangeSupported, setRangeSupported] = useState(false);
  const [background, setBackground] = useState(false);
  const [trackWidth, setTrackWidth] = useState(0);
  const [state, dispatch] = useReducer(playerReducer, undefined, initialPlayerState);
  const probed = useRef(false);
  const finished = useRef(false);

  // §41.8: bytes need a short-lived media token, signed before the player mounts.
  const { source, phase, retry } = useMediaSource(connection, artifact.path, etag);
  const audioSource = source ? { uri: source.uri, headers: source.headers } : null;
  const player = useAudioPlayer(audioSource, { updateInterval: 250 });
  const status = useAudioPlayerStatus(player);

  const duration = status.duration > 0 ? status.duration : state.duration;
  const seekable = canSeek(state, rangeSupported) && duration > 0;
  const errorKind = status.error
    ? classifyMediaError({ message: status.error, rangeSupported })
    : state.error;

  // Probe once: learn the ETag and whether the service answers Range.
  useEffect(() => {
    if (!connection || !source || probed.current) return;
    probed.current = true;
    let live = true;
    void (async () => {
      const stored = await etagForPath(artifact.path);
      if (!live) return;
      const probe = await probeMedia(fetch, source.uri, source.headers);
      if (!live) return;
      setRangeSupported(probe.rangeSupported);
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

  // Background playback is configured before we promise it in the UI.
  useEffect(() => {
    let live = true;
    void setAudioModeAsync({ playsInSilentMode: true, shouldPlayInBackground: true })
      .then(() => {
        if (live) setBackground(true);
      })
      .catch(() => {
        if (live) setBackground(false);
      });
    return () => {
      live = false;
    };
  }, []);

  // Mutual exclusion: a video claim pauses this player.
  useEffect(() => {
    return mediaFocus.subscribe((owner) => {
      if (shouldPause('audio', owner)) player.pause();
    });
  }, [player]);

  // Native status → reducer. `loaded` is latched: a duration tick must not drag
  // a playing player back to `ready`.
  useEffect(() => {
    if (!status.isLoaded || !(status.duration > 0)) return;
    dispatch({ type: 'loaded', duration: status.duration });
  }, [status.isLoaded, status.duration]);

  useEffect(() => {
    dispatch({ type: 'tick', position: status.currentTime });
  }, [status.currentTime]);

  useEffect(() => {
    if (!status.didJustFinish || finished.current) return;
    finished.current = true;
    dispatch({ type: 'ended' });
    onEnded?.();
  }, [status.didJustFinish, onEnded]);

  useEffect(() => {
    if (!status.error) return;
    dispatch({
      type: 'fail',
      error: classifyMediaError({ message: status.error, rangeSupported }),
    });
  }, [status.error, rangeSupported]);

  const toggle = () => {
    if (status.playing) {
      player.pause();
      dispatch({ type: 'pause' });
      return;
    }
    finished.current = false;
    mediaFocus.claim('audio');
    if (state.phase === 'ended') void player.seekTo(0);
    player.play();
    dispatch({ type: 'play' });
  };

  const jump = (delta: number) => {
    if (!seekable) return;
    const position = clampSeek(status.currentTime + delta, duration);
    void player.seekTo(position);
    dispatch({ type: 'seek', position });
  };

  const cycleSpeed = () => {
    const next = nextSpeed(state.speed);
    player.setPlaybackRate(next);
    dispatch({ type: 'speed' });
  };

  // Latest closures for the PanResponder, created once.
  const seekableRef = useRef(seekable);
  seekableRef.current = seekable;
  const seekToRef = useRef<(x: number) => void>(() => {});
  seekToRef.current = (x: number) => {
    if (!seekableRef.current || trackWidth <= 0 || duration <= 0) return;
    const position = clampSeek((Math.max(0, x) / trackWidth) * duration, duration);
    void player.seekTo(position);
    dispatch({ type: 'seek', position });
  };
  const panResponder = useRef(
    PanResponder.create({
      onStartShouldSetPanResponder: () => seekableRef.current,
      onMoveShouldSetPanResponder: () => seekableRef.current,
      onPanResponderGrant: (event) => seekToRef.current(event.nativeEvent.locationX),
      onPanResponderMove: (event) => seekToRef.current(event.nativeEvent.locationX),
    }),
  ).current;

  if (!source) {
    // §41.8: a missing URL is「正在准备媒体」/「此文件需要重新授权」— not a dead player.
    return (
      <View style={styles.blocked} testID={`audio-player-auth-${artifact.id}`}>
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

  const loading = !status.isLoaded || status.isBuffering;
  const progress = duration > 0 ? clampSeek(state.position, duration) / duration : 0;

  return (
    <View style={styles.root} testID={`audio-player-${artifact.id}`}>
      <View style={styles.head}>
        <Text style={styles.title} numberOfLines={1}>
          {artifact.title}
        </Text>
        <Text style={styles.time}>
          {formatClock(state.position)} /{' '}
          {duration > 0 ? formatClock(duration) : t('mobile.media.audio.noDuration')}
        </Text>
      </View>

      <View
        style={styles.trackHit}
        onLayout={(event) => setTrackWidth(Math.round(event.nativeEvent.layout.width))}
        {...panResponder.panHandlers}
        accessibilityRole="adjustable"
        accessibilityLabel={t('mobile.media.audio.title')}
        accessibilityValue={{ min: 0, max: Math.round(duration), now: Math.round(state.position) }}
      >
        <View style={styles.track}>
          <View style={[styles.trackFill, { width: `${Math.round(progress * 1000) / 10}%` }]} />
        </View>
      </View>

      <View style={styles.controls}>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={t('mobile.media.audio.back15')}
          testID={`audio-back-${artifact.id}`}
          disabled={!seekable}
          onPress={() => jump(-SEEK_STEP_SECONDS)}
          style={({ pressed }) => [styles.button, pressed ? styles.pressed : null]}
        >
          <Text style={[styles.buttonText, seekable ? null : styles.disabledText]}>−15</Text>
        </Pressable>

        <Pressable
          accessibilityRole="button"
          accessibilityLabel={t(
            status.playing ? 'mobile.media.audio.pause' : 'mobile.media.audio.play',
          )}
          testID={`audio-toggle-${artifact.id}`}
          onPress={toggle}
          style={({ pressed }) => [styles.playButton, pressed ? styles.pressed : null]}
        >
          {loading && !status.playing ? (
            <ActivityIndicator size="small" />
          ) : (
            <Text style={styles.playText}>{status.playing ? '❚❚' : '▶'}</Text>
          )}
        </Pressable>

        <Pressable
          accessibilityRole="button"
          accessibilityLabel={t('mobile.media.audio.forward15')}
          testID={`audio-forward-${artifact.id}`}
          disabled={!seekable}
          onPress={() => jump(SEEK_STEP_SECONDS)}
          style={({ pressed }) => [styles.button, pressed ? styles.pressed : null]}
        >
          <Text style={[styles.buttonText, seekable ? null : styles.disabledText]}>+15</Text>
        </Pressable>

        <Pressable
          accessibilityRole="button"
          accessibilityLabel={t('mobile.media.audio.speed', { rate: state.speed })}
          testID={`audio-speed-${artifact.id}`}
          onPress={cycleSpeed}
          style={({ pressed }) => [
            styles.button,
            styles.speedButton,
            pressed ? styles.pressed : null,
          ]}
        >
          <Text style={styles.buttonText}>{state.speed}×</Text>
        </Pressable>
      </View>

      {errorKind ? <Text style={styles.error}>{t(errorKey(errorKind))}</Text> : null}
      {!errorKind && loading ? (
        <Text style={styles.hint}>{t('mobile.media.audio.loading')}</Text>
      ) : null}
      {!errorKind && state.phase === 'ended' ? (
        <Text style={styles.hint}>{t('mobile.media.audio.ended')}</Text>
      ) : null}
      {!errorKind && duration > 0 && !rangeSupported ? (
        <Text style={styles.hint}>{t('mobile.media.audio.noRange')}</Text>
      ) : null}
      {background ? <Text style={styles.hint}>{t('mobile.media.audio.background')}</Text> : null}
    </View>
  );
}

const makeStyles = (colors: Palette) =>
  StyleSheet.create({
    root: {
      gap: spacing.sm,
      padding: spacing.md,
      borderRadius: radius.md,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: colors.line,
      backgroundColor: colors.surface,
    },
    head: {
      flexDirection: 'row',
      alignItems: 'baseline',
      justifyContent: 'space-between',
      gap: spacing.sm,
    },
    title: {
      flex: 1,
      minWidth: 0,
      fontSize: 14,
      fontWeight: '600',
      color: colors.text,
    },
    time: {
      fontVariant: ['tabular-nums'],
      fontSize: 12,
      color: colors.faint,
    },
    trackHit: {
      height: MEDIA_TOUCH_TARGET,
      justifyContent: 'center',
    },
    track: {
      height: 4,
      borderRadius: 2,
      backgroundColor: colors.line,
      overflow: 'hidden',
    },
    trackFill: {
      height: 4,
      backgroundColor: colors.indigo,
    },
    controls: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      gap: spacing.sm,
    },
    button: {
      minWidth: MEDIA_TOUCH_TARGET,
      minHeight: MEDIA_TOUCH_TARGET,
      alignItems: 'center',
      justifyContent: 'center',
      borderRadius: radius.sm,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: colors.line,
    },
    speedButton: {
      paddingHorizontal: spacing.sm,
    },
    playButton: {
      minWidth: MEDIA_TOUCH_TARGET,
      minHeight: MEDIA_TOUCH_TARGET,
      alignItems: 'center',
      justifyContent: 'center',
      borderRadius: radius.pill,
      backgroundColor: colors.primary,
    },
    playText: {
      fontSize: 16,
      color: colors.onPrimary,
    },
    buttonText: {
      fontSize: 13,
      fontWeight: '600',
      color: colors.text,
    },
    disabledText: {
      color: colors.faint,
    },
    hint: {
      fontSize: 12,
      color: colors.faint,
    },
    error: {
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
