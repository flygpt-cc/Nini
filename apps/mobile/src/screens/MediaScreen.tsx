/**
 * 媒体 — the artifacts a session produced, and the only place they play.
 *
 * The list is read straight from the transcript (`file` parts carrying a media
 * descriptor), so it works offline and needs no extra route. Rendering is gated
 * per capability: an old daemon lists the files and says why nothing plays; a
 * daemon with `files.raw` mounts the players; a daemon without
 * `media.generate` shows 「未配置生成器」 instead of a button.
 */

import { ActivityIndicator, Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { t } from '../i18n';
import { mediaArtifactsFromMessages, mediaCaps } from '../media/capabilities';
import { MEDIA_TOUCH_TARGET } from '../media/player';
import { useStore } from '../store/StoreProvider';
import { messagesFor } from '../store/selectors';
import { spacing, useThemedStyles, type Palette } from '../theme';
import { GenerateButton } from '../components/media/GenerateButton';
import { MediaArtifactView } from '../components/media/MediaArtifactView';

export interface MediaScreenProps {
  sessionId: string;
  onBack(): void;
}

export function MediaScreen({ sessionId, onBack }: MediaScreenProps) {
  const styles = useThemedStyles(makeStyles);
  const insets = useSafeAreaInsets();
  const { state, capabilities, phase } = useStore();
  const messages = messagesFor(state, sessionId);
  const artifacts = mediaArtifactsFromMessages(messages);
  const caps = mediaCaps(capabilities);
  const loading = phase === 'connecting' || phase === 'reconnecting';

  return (
    <View style={styles.root} testID="media-screen">
      <View style={styles.header}>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={t('mobile.media.back')}
          hitSlop={12}
          onPress={onBack}
          style={({ pressed }) => [styles.back, pressed ? styles.pressed : null]}
        >
          <Text style={styles.backText}>{t('mobile.media.back')}</Text>
        </Pressable>
        <Text style={styles.title}>{t('mobile.media.title')}</Text>
        <Text style={styles.count}>
          {artifacts.length > 0 ? t('mobile.media.count', { count: artifacts.length }) : ''}
        </Text>
      </View>

      <ScrollView
        style={styles.body}
        contentContainerStyle={[styles.content, { paddingBottom: insets.bottom + spacing.xl }]}
      >
        {artifacts.length === 0 ? (
          <View style={styles.empty}>
            <Text style={styles.emptyTitle}>{t('mobile.media.empty.title')}</Text>
            <Text style={styles.emptyBody}>{t('mobile.media.empty.body')}</Text>
            {loading ? <ActivityIndicator size="small" /> : null}
          </View>
        ) : (
          artifacts.map((artifact) => <MediaArtifactView key={artifact.id} artifact={artifact} />)
        )}

        <View style={styles.footer}>
          {caps.canGenerate ? null : (
            <Text style={styles.degraded}>{t('mobile.media.reason.service')}</Text>
          )}
          <GenerateButton sessionId={sessionId} />
        </View>
      </ScrollView>
    </View>
  );
}

const makeStyles = (colors: Palette) =>
  StyleSheet.create({
    root: {
      flex: 1,
      backgroundColor: colors.bg,
    },
    header: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: spacing.sm,
      paddingHorizontal: spacing.lg,
      paddingVertical: spacing.sm,
      borderBottomWidth: StyleSheet.hairlineWidth,
      borderBottomColor: colors.line,
      backgroundColor: colors.elevated,
    },
    back: {
      minHeight: MEDIA_TOUCH_TARGET,
      minWidth: MEDIA_TOUCH_TARGET,
      justifyContent: 'center',
    },
    backText: {
      fontSize: 14,
      color: colors.indigoText,
    },
    title: {
      flex: 1,
      minWidth: 0,
      fontSize: 16,
      fontWeight: '600',
      color: colors.text,
    },
    count: {
      fontSize: 12,
      color: colors.faint,
      fontVariant: ['tabular-nums'],
    },
    body: {
      flex: 1,
    },
    content: {
      padding: spacing.lg,
      gap: spacing.md,
    },
    empty: {
      gap: spacing.sm,
      paddingVertical: spacing.xl,
      alignItems: 'center',
    },
    emptyTitle: {
      fontSize: 15,
      fontWeight: '600',
      color: colors.text,
      textAlign: 'center',
    },
    emptyBody: {
      maxWidth: 320,
      fontSize: 12,
      lineHeight: 19,
      color: colors.faint,
      textAlign: 'center',
    },
    footer: {
      gap: spacing.sm,
      marginTop: spacing.md,
      alignItems: 'flex-start',
    },
    degraded: {
      fontSize: 12,
      lineHeight: 18,
      color: colors.faint,
    },
    pressed: {
      opacity: 0.6,
    },
  });
