import React from 'react';
import { View } from 'react-native';
import { PHOTO_GAP, type PhotoRow } from '../utils/photoRows';

export function renderPhotoRow<T extends { id: string | number }>(row: Pick<PhotoRow<T>, 'photos' | 'height' | 'widths' | 'frames'>,
  prefix: string, render: (photo: T, index: number, width: number, height: number, nativeID?: string) => React.ReactElement) {
  const ids = row.frames && row.photos.map(photo => prefix + '-' + photo.id);
  return <View style={{ flexDirection: 'row', gap: PHOTO_GAP, height: row.height + PHOTO_GAP }} experimental_accessibilityOrder={ids}>
    {row.photos.map((photo, i) => {
    const frame = row.frames?.[i];
    if (!frame) return <React.Fragment key={photo.id}>{render(photo, i, row.widths[i], row.height)}</React.Fragment>;
    return <View key={photo.id} style={{ position: 'absolute', top: frame.y, left: frame.x, width: frame.width, height: frame.height }}>
      {render(photo, i, frame.width, frame.height, ids?.[i])}
    </View>;
    })}
  </View>;
}
