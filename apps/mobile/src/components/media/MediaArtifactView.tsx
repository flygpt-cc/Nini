/**
 * One artifact → the right renderer, or an honest degradation.
 *
 * The capability gate lives here once: `previewBlockReason` decides whether any
 * player may mount. Without `files.raw` (an older daemon) the card lists the
 * file name + size + reason — no `<Image>`, no `<VideoView>`, no spinner. With
 * the bit but a relay/demo connection (no byte route) the reason says so too.
 */

import { StyleSheet, Text, View } from 'react-native';

import { t } from '../../i18n';
import {
  formatFileSize,
  mediaCaps,
  previewBlockCopyKey,
  previewBlockReason,
  type MediaArtifact,
} from '../../media/capabilities';
import { useStore } from '../../store/StoreProvider';
import { radius, spacing, useThemedStyles, type Palette } from '../../theme';
import { AudioPlayerCard } from './AudioPlayerCard';
import { MediaImage } from './MediaImage';
import { StoryboardPanels } from './StoryboardPanels';
import { VideoPlayerCard } from './VideoPlayerCard';

export interface MediaArtifactViewProps {
  artifact: MediaArtifact;
}

export function MediaArtifactView({ artifact }: MediaArtifactViewProps) {
  const styles = useThemedStyles(makeStyles);
  const { capabilities, config } = useStore();
  const caps = mediaCaps(capabilities);

  const reason = previewBlockReason(caps, artifact);
  const noRoute = caps.canPreview && reason === null && (!config || config.mode !== 'direct');
  const blocked = reason !== null || noRoute;

  if (blocked) {
    return (
      <View style={styles.blocked} testID={`media-blocked-${artifact.id}`}>
        <Text style={styles.blockedTitle}>
          {reason ? t(previewBlockCopyKey(reason)) : t('mobile.media.serviceUnsupported')}
        </Text>
        <Text style={styles.blockedMeta} numberOfLines={1}>
          {artifact.title} · {formatFileSize(artifact.size)}
        </Text>
        <Text style={styles.blockedBody}>
          {reason ? t('mobile.media.reason.service') : t('mobile.media.reason.noRoute')}
        </Text>
      </View>
    );
  }

  if (artifact.kind === 'audio') return <AudioPlayerCard artifact={artifact} />;
  if (artifact.kind === 'video') return <VideoPlayerCard artifact={artifact} />;
  if (artifact.kind === 'storyboard') {
    if (artifact.panels && artifact.panels.length > 0) {
      return <StoryboardPanels artifact={{ ...artifact, panels: artifact.panels }} />;
    }
    return <MediaImage artifact={artifact} />;
  }
  return <MediaImage artifact={artifact} />;
}

const makeStyles = (colors: Palette) =>
  StyleSheet.create({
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
    blockedMeta: {
      fontSize: 12,
      color: colors.text,
    },
    blockedBody: {
      fontSize: 12,
      lineHeight: 18,
      color: colors.faint,
    },
  });
