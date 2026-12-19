import React from 'react';
import type { GalleryPhoto } from '../../hooks/usePhotoDimensions';
import PhotoRowList from '../PhotoRowList';
import GridCell from './GridCell';

export interface DigitalPhoto extends GalleryPhoto {
  id: number;
  [key: string]: any;
}

export interface DigitalPhotoGridProps {
  photos: DigitalPhoto[];
  baseUrl: string;
  onPhotoPress: (photo: DigitalPhoto, index: number) => void;
  onPhotoLongPress?: (photo: DigitalPhoto, index: number) => void;
  onEndReached?: (info: { distanceFromEnd: number }) => void;
  refreshing?: boolean;
  onRefresh?: () => void;
  ListHeaderComponent?: React.ReactElement | React.ComponentType<any> | null;
  ListEmptyComponent?: React.ReactElement | React.ComponentType<any> | null;
  ListFooterComponent?: React.ReactElement | React.ComponentType<any> | null;
}

export default function DigitalPhotoGrid({ onPhotoPress, onPhotoLongPress, ...list }: DigitalPhotoGridProps) {
  return <PhotoRowList {...list} renderPhoto={(photo, index, width, height, reportImageSize, nativeID) =>
    <GridCell nativeID={nativeID} reportImageSize={reportImageSize} photo={photo} baseUrl={list.baseUrl} width={width} height={height}
      onPress={p => onPhotoPress(p, index)}
      onLongPress={onPhotoLongPress ? p => onPhotoLongPress(p, index) : undefined} />} />;
}
