/**
 * A storyboard: frames stacked vertically, loaded lazily, failures isolated.
 *
 * The list virtualises (`FlatList`) and only asks for the cells around the
 * viewport (`panelLoadPlan`). Each cell keeps its own phase in `panelsReducer`,
 * so a broken frame shows its own retry and the rest of the storyboard keeps
 * painting — this is the "单格失败只影响那一格" requirement, not a page-level
 * error state.
 */

import { useReducer, useRef } from 'react';
import { ActivityIndicator, FlatList, StyleSheet, Text, View } from 'react-native';

import { t } from '../../i18n';
import type { MediaArtifact, MediaPanel } from '../../media/capabilities';
import { initialPanels, panelLoadPlan, panelsReducer, type PanelsState } from '../../media/panels';
import { MEDIA_TOUCH_TARGET } from '../../media/player';
import { spacing, useThemedStyles, type Palette } from '../../theme';
import { MediaImage } from './MediaImage';

const PANEL_HEIGHT = 200;

export interface StoryboardPanelsProps {
  artifact: MediaArtifact & { panels: MediaPanel[] };
}

export function StoryboardPanels({ artifact }: StoryboardPanelsProps) {
  const styles = useThemedStyles(makeStyles);
  const [state, dispatch] = useReducer(panelsReducer, artifact.panels.length, initialPanels);
  // `onViewableItemsChanged` is captured by the native list once; reading the
  // latest reducer state through a ref keeps it from going stale.
  const stateRef = useRef<PanelsState>(state);
  stateRef.current = state;

  const onViewableItemsChanged = useRef(
    ({ viewableItems }: { viewableItems: { index?: number }[] }) => {
      const indices = viewableItems
        .map((entry) => entry.index)
        .filter((index): index is number => typeof index === 'number');
      if (indices.length === 0) return;
      const first = Math.min(...indices);
      for (const panelIndex of panelLoadPlan(stateRef.current, first, 1)) {
        dispatch({ type: 'load', index: panelIndex });
      }
    },
  ).current;

  const viewabilityConfig = useRef({ itemVisiblePercentThreshold: 10 }).current;

  return (
    <View style={styles.root} testID={`storyboard-${artifact.id}`}>
      <Text style={styles.title}>{t('mobile.media.storyboard.title')}</Text>
      <FlatList
        data={artifact.panels}
        keyExtractor={(panel) => panel.id}
        initialNumToRender={1}
        windowSize={3}
        onViewableItemsChanged={onViewableItemsChanged}
        viewabilityConfig={viewabilityConfig}
        contentContainerStyle={styles.list}
        renderItem={({ item, index }) => {
          const panel = state[index];
          return (
            <View style={styles.cell} testID={`storyboard-panel-${item.id}`}>
              <Text style={styles.caption}>{t('mobile.media.panel', { index: index + 1 })}</Text>
              {panel && panel.phase !== 'idle' ? (
                <MediaImage
                  artifact={{ ...artifact, id: item.id, path: item.path, kind: 'image' }}
                  height={PANEL_HEIGHT}
                  onLoaded={(etag) => dispatch({ type: 'loaded', index, etag })}
                  onFailed={() => dispatch({ type: 'failed', index })}
                />
              ) : (
                <View style={[styles.placeholder, { height: PANEL_HEIGHT }]}>
                  <ActivityIndicator size="small" />
                </View>
              )}
            </View>
          );
        }}
      />
    </View>
  );
}

const makeStyles = (colors: Palette) =>
  StyleSheet.create({
    root: {
      gap: spacing.sm,
    },
    title: {
      fontSize: 13,
      fontWeight: '600',
      color: colors.text,
    },
    list: {
      gap: spacing.md,
    },
    cell: {
      gap: spacing.xs,
    },
    caption: {
      minHeight: MEDIA_TOUCH_TARGET / 2,
      fontSize: 12,
      color: colors.faint,
    },
    placeholder: {
      width: '100%',
      borderRadius: 12,
      backgroundColor: colors.surface,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: colors.line,
      alignItems: 'center',
      justifyContent: 'center',
    },
  });
