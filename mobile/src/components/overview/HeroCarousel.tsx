import React, { useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  View,
  StyleSheet,
  useWindowDimensions,
  TouchableOpacity,
  FlatList,
  type NativeSyntheticEvent,
  type NativeScrollEvent,
} from 'react-native';
import { ActivityIndicator, Text } from 'react-native-paper';
import { useGalleryPalette } from '../../theme/gallery';
import { useNavigation } from '@react-navigation/native';
import type { AppMode } from '../../context/AppModeContext';
import { ApiContext } from '../../context/ApiContext';
import { getPhotoUrl } from '../../utils/urls';
import { useT } from '../../i18n';
import CachedImage from '../CachedImage';

export const CAROUSEL_LIMIT = 10;
const AUTOPLAY_MS = 4000;
// After the user manually swipes / taps, autoplay resumes once this much time
// has elapsed without further interaction.
const AUTOPLAY_RESUME_MS = 8000;

export interface HeroCarouselProps {
  photos: any[];
  loading: boolean;
  active: boolean;
  mode: AppMode;
  photosKey?: string | null;
}

export default function HeroCarousel({ photos, loading, active, mode, photosKey }: HeroCarouselProps) {
  const { width, height } = useWindowDimensions();
  const slideWidth = Math.max(1, Math.floor(width - 24));
  const slideHeight = Math.round(Math.min(slideWidth * 1.06, height * 0.5));
  const size = { width: slideWidth, height: slideHeight };
  const palette = useGalleryPalette();
  const t = useT();
  const navigation = useNavigation<any>();
  const { baseUrl } = useContext(ApiContext);

  const [index, setIndex] = useState(0);
  const [paused, setPaused] = useState(false);
  const flatListRef = useRef<FlatList<any>>(null);
  const resumeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const indexRef = useRef(0);

  const items = useMemo(() => (Array.isArray(photos) ? photos.slice(0, CAROUSEL_LIMIT) : []), [photos]);

  // Pad one clone on each end so autoplay forward past the last slide (and a
  // backward swipe past the first) snap back invisibly — a seamless loop
  // instead of a jarring full backward scroll.
  const loopData = useMemo(() => {
    if (items.length <= 1) return items;
    return [items[items.length - 1], ...items, items[0]];
  }, [items]);

  useLayoutEffect(() => {
    const validIndex = Math.min(indexRef.current, Math.max(0, items.length - 1));
    setIndex(validIndex);
    indexRef.current = validIndex;
    if (items.length > 1) flatListRef.current?.scrollToIndex({ index: validIndex + 1, animated: false });
  }, [items.length, slideWidth]);

  useEffect(() => {
    if (!active || paused || items.length <= 1) return;
    const timer = setInterval(() => {
      const nextPosition = indexRef.current + 2;
      indexRef.current = (indexRef.current + 1) % items.length;
      setIndex(indexRef.current);
      flatListRef.current?.scrollToIndex({ index: nextPosition, animated: true });
    }, AUTOPLAY_MS);
    return () => clearInterval(timer);
  }, [active, paused, items.length]);

  // Pause autoplay on user interaction, then auto-resume after a short idle
  // window. Re-invoking pause resets the recovery timer so continued swipes
  // keep autoplay paused.
  const beginDrag = useCallback(() => {
    setPaused(true);
    if (resumeTimerRef.current) clearTimeout(resumeTimerRef.current);
    resumeTimerRef.current = null;
  }, []);

  const resumeAfterIdle = useCallback(() => {
    if (resumeTimerRef.current) clearTimeout(resumeTimerRef.current);
    resumeTimerRef.current = setTimeout(() => {
      setPaused(false);
      resumeTimerRef.current = null;
    }, AUTOPLAY_RESUME_MS);
  }, []);

  // Clear any pending resume timer on unmount to avoid setState-after-unmount.
  useEffect(() => {
    return () => {
      if (resumeTimerRef.current) {
        clearTimeout(resumeTimerRef.current);
        resumeTimerRef.current = null;
      }
    };
  }, []);

  const onMomentumScrollEnd = useCallback(
    (e: NativeSyntheticEvent<NativeScrollEvent>) => {
      if (items.length <= 1) return;
      const pos = Math.round(e.nativeEvent.contentOffset.x / slideWidth);
      if (pos === 0) {
        // Landed on the leading clone (copy of the last real item).
        flatListRef.current?.scrollToIndex({ index: items.length, animated: false });
        setIndex(items.length - 1);
        indexRef.current = items.length - 1;
      } else if (pos === loopData.length - 1) {
        // Landed on the trailing clone (copy of the first real item).
        flatListRef.current?.scrollToIndex({ index: 1, animated: false });
        setIndex(0);
        indexRef.current = 0;
      } else {
        setIndex(pos - 1);
        indexRef.current = pos - 1;
      }
    },
    [items.length, loopData.length, slideWidth],
  );

  const onPhotoPress = useCallback(
    (photo: any, loopIdx: number) => {
      beginDrag();
      resumeAfterIdle();
      const realIdx = (loopIdx - 1 + items.length) % items.length;
      navigation.navigate('PhotoView', {
        photo,
        photosKey: photosKey ?? undefined,
        initialIndex: realIdx,
        viewMode: 'positive',
        source_type: mode,
      });
    },
    [navigation, beginDrag, resumeAfterIdle, photosKey, items.length, mode],
  );

  if (loading && items.length === 0) {
    return (
      <View style={[styles.wrapper, styles.placeholder, size, { backgroundColor: palette.mutedSurface }]}>
        <ActivityIndicator animating size="large" color={palette.accent} />
      </View>
    );
  }

  if (items.length === 0) return null;

  return (
    <View style={[styles.wrapper, size, { backgroundColor: palette.mutedSurface }]} testID="overview-carousel">
      <FlatList
        ref={flatListRef as any}
        data={loopData}
        keyExtractor={(_, i) => String(i)}
        horizontal
        pagingEnabled
        showsHorizontalScrollIndicator={false}
        onScrollBeginDrag={beginDrag}
        onScrollEndDrag={resumeAfterIdle}
        onMomentumScrollEnd={onMomentumScrollEnd}
        scrollEventThrottle={16}
        initialScrollIndex={items.length > 1 ? 1 : 0}
        getItemLayout={(_, i) => ({ length: slideWidth, offset: slideWidth * i, index: i })}
        onScrollToIndexFailed={() => {}}
        renderItem={({ item, index: i }) => {
          const uri = getPhotoUrl(baseUrl, item, 'full') ?? getPhotoUrl(baseUrl, item, 'thumb');
          return (
            <TouchableOpacity
              style={size}
              activeOpacity={0.92}
              onPress={() => onPhotoPress(item, i)}
              accessibilityRole="imagebutton"
              accessibilityLabel={item.caption || item.original_filename || t('overview.photo', { id: item.id })}
              testID={`hero-photo-${i}`}
            >
              {uri ? (
                <CachedImage uri={uri} style={StyleSheet.absoluteFill} contentFit="cover" />
              ) : (
                <View style={[StyleSheet.absoluteFill, { backgroundColor: palette.mutedSurface }]} />
              )}
            </TouchableOpacity>
          );
        }}
      />
      <View style={styles.counter} pointerEvents="none">
        <Text style={styles.counterText}>{String(index + 1).padStart(2, '0')} / {String(items.length).padStart(2, '0')}</Text>
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  wrapper: { alignSelf: 'center', overflow: 'hidden', borderRadius: 6 },
  placeholder: { alignItems: 'center', justifyContent: 'center' },
  counter: {
    position: 'absolute', right: 10, bottom: 10, paddingVertical: 3, paddingHorizontal: 8,
    borderRadius: 12, backgroundColor: 'rgba(0,0,0,0.54)',
  },
  counterText: { fontSize: 12, lineHeight: 17, color: '#fff', fontVariant: ['tabular-nums'] },
});
