import React from 'react';
import { View, PixelRatio, StyleSheet, TouchableOpacity } from 'react-native';
import CachedImage from '../CachedImage';
import { Icon } from '../ui';
import { useT } from '../../i18n';
import { featuredImageUrl, galleryImageUrl, type GalleryPhoto, type ImageSizeReporter } from '../../hooks/usePhotoDimensions';
import { isFavoritePhoto } from '../../utils/photoFavorite';
import { useGalleryPalette } from '../../theme/gallery';

export default function GridCell<T extends GalleryPhoto>({ photo, baseUrl, width, height, onPress,
  onLongPress, negative, label, children, reportImageSize, nativeID }: {
  photo: T;
  baseUrl: string;
  reportImageSize: ImageSizeReporter;
  width: number;
  height: number;
  onPress: (photo: T) => void;
  onLongPress?: (photo: T) => void;
  negative?: boolean;
  label?: string;
  nativeID?: string;
  children?: React.ReactNode;
}) {
  const palette = useGalleryPalette();
  const t = useT();
  const thumbnail = galleryImageUrl(baseUrl, photo, negative);
  const full = featuredImageUrl(baseUrl, photo, negative);
  const [failedFull, setFailedFull] = React.useState<string | null>(null);
  const uri = full && full !== failedFull ? full : thumbnail;
  // On Android a resize starts a second Glide target before the old view's
  // fade has finished. Bind a drawable to one physical tile size at a time.
  const imageKey = JSON.stringify([uri, PixelRatio.getPixelSizeForLayoutSize(width), PixelRatio.getPixelSizeForLayoutSize(height)]);
  return <TouchableOpacity
    nativeID={nativeID}
    accessibilityRole="imagebutton"
    accessibilityLabel={label || photo.caption || photo.filename || t('photo.unnamed', { id: photo.id })}
    onPress={() => onPress(photo)}
    onLongPress={onLongPress ? () => onLongPress(photo) : undefined}
    activeOpacity={0.85}
    style={[styles.cell, { width, height, backgroundColor: palette.mutedSurface }]}
  >
    {uri ? <CachedImage key={imageKey} uri={uri} style={{ width, height }} transition={0} contentFit={isFavoritePhoto(photo) ? 'contain' : 'cover'} placeholderColor={palette.mutedSurface}
      onError={full && uri === full && thumbnail && full !== thumbnail ? () => setFailedFull(full) : undefined}
      onLoad={({ source }) => reportImageSize(uri, source.width, source.height)} />
      : <View style={styles.placeholder}><Icon name="image" size={24} color={palette.secondary} /></View>}
    {children}
  </TouchableOpacity>;
}

const styles = StyleSheet.create({
  cell: { overflow: 'hidden' },
  placeholder: { flex: 1, alignItems: 'center', justifyContent: 'center' },
});
