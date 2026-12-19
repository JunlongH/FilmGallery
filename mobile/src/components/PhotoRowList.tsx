import React, { useLayoutEffect, useMemo, useRef, useState } from 'react';
import { ActivityIndicator, FlatList, View, useWindowDimensions, type FlatListProps } from 'react-native';
import { usePhotoDimensions, type GalleryPhoto, type ImageSizeReporter } from '../hooks/usePhotoDimensions';
import { useGalleryPalette } from '../theme/gallery';
import { useGalleryBottomPadding } from '../hooks/useGalleryBottomPadding';
import { anchorAt, anchorOffset, buildPhotoRows, PHOTO_GAP, PHOTO_INSET, type PhotoRow } from '../utils/photoRows';
import { renderPhotoRow } from './renderPhotoRow';
import { isFavoritePhoto } from '../utils/photoFavorite';

type Props<T extends GalleryPhoto> = Pick<FlatListProps<PhotoRow<T>>,
  'ListHeaderComponent' | 'ListEmptyComponent' | 'ListFooterComponent' | 'onEndReached' | 'onRefresh' | 'refreshing'> & {
    photos: T[];
    baseUrl: string;
    negative?: boolean;
  renderPhoto: (photo: T, index: number, width: number, height: number, reportImageSize: ImageSizeReporter, nativeID?: string) => React.ReactElement;
  };

export default function PhotoRowList<T extends GalleryPhoto>({ photos, baseUrl, negative, renderPhoto,
  ListHeaderComponent: Header, ListEmptyComponent, ListFooterComponent, onEndReached, ...refresh }: Props<T>) {
  const palette = useGalleryPalette();
  const paddingBottom = useGalleryBottomPadding();
  const { width: windowWidth, height: windowHeight } = useWindowDimensions();
  const [width, setWidth] = useState(windowWidth);
  const [headerHeight, setHeaderHeight] = useState(0);
  const list = useRef<FlatList<PhotoRow<T>>>(null);
  const scrollY = useRef(0);
  const accessibilityPrefix = React.useId();
  const { visible, ratios, breaks, preparing, hasHidden, revealMore, reportImageSize } = usePhotoDimensions(photos, baseUrl, negative);
  const rows = useMemo(() => buildPhotoRows(visible, width - 2 * PHOTO_INSET,
    p => ratios.get(p.id)!, p => breaks.get(p.id), preparing,
    { isFeatured: isFavoritePhoto, maxFeaturedHeight: windowHeight * 0.75 }),
    [visible, ratios, breaks, width, windowHeight, preparing]);
  const top = Header ? headerHeight : 0;
  const previous = useRef({ rows, top });
  useLayoutEffect(() => {
    const before = previous.current;
    previous.current = { rows, top };
    const y = scrollY.current;
    if (y <= before.top || !before.rows.length || !rows.length) return;
    const anchor = before.rows.find(row => before.top + row.offset + row.height + PHOTO_GAP > y);
    if (!anchor) return;
    const { photo, distance } = anchorAt(anchor, y - before.top - anchor.offset);
    const next = rows.find(row => row.photos.some(p => p.id === photo.id));
    if (!next) return;
    const offset = top + next.offset + anchorOffset(next, next.photos.findIndex(p => p.id === photo.id), distance);
    if (Math.abs(offset - y) < 0.5) return;
    scrollY.current = offset;
    list.current?.scrollToOffset({ offset, animated: false });
  }, [rows, top]);
  const spinner = <ActivityIndicator color={palette.accent} style={{ marginVertical: 16 }} />;
  return <FlatList
    ref={list}
    onScroll={event => { scrollY.current = event.nativeEvent.contentOffset.y; }}
    scrollEventThrottle={32}
    style={{ flex: 1, backgroundColor: palette.background }}
    contentContainerStyle={{ paddingHorizontal: PHOTO_INSET, paddingBottom }}
    onLayout={event => { const next = event.nativeEvent.layout.width; if (next > 0) setWidth(next); }}
    data={rows}
    keyExtractor={row => String(row.photos[0].id)}
    renderItem={({ item }) => renderPhotoRow(item, accessibilityPrefix,
      (photo, i, w, h, id) => renderPhoto(photo, item.start + i, w, h, reportImageSize, id))}
    getItemLayout={(_, index) => ({
      index, length: (rows[index]?.height ?? 0) + PHOTO_GAP, offset: top + (rows[index]?.offset ?? 0),
    })}
    onEndReached={info => {
      if (hasHidden) { if (!preparing) revealMore(); }
      else onEndReached?.(info);
    }}
    onEndReachedThreshold={1.2}
    ListHeaderComponent={Header ? <View onLayout={event => setHeaderHeight(event.nativeEvent.layout.height)}>
      {React.isValidElement(Header) ? Header : React.createElement(Header as React.ComponentType)}
    </View> : null}
    ListEmptyComponent={photos.length && preparing ? spinner : ListEmptyComponent}
    ListFooterComponent={preparing && rows.length ? spinner : ListFooterComponent}
    showsVerticalScrollIndicator={false} initialNumToRender={10} windowSize={9} maxToRenderPerBatch={8}
    {...refresh}
  />;
}
