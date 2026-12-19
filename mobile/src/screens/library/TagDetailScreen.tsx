import React, { useContext } from 'react';
import { ActivityIndicator, Text, View } from 'react-native';
import { Button } from 'react-native-paper';
import { ApiContext } from '../../context/ApiContext';
import { api } from '../../api/client';
import DigitalPhotoGrid from '../../components/digital/DigitalPhotoGrid';
import { useApiQuery } from '../../hooks/useApiQuery';
import { useLibraryMode } from '../../hooks/useLibraryMode';
import { useT } from '../../i18n';
import { useGalleryPalette } from '../../theme/gallery';

export default function TagDetailScreen({ route, navigation }: any) {
  const palette = useGalleryPalette();
  const t = useT();
  const { tagId } = route.params;
  const { baseUrl } = useContext(ApiContext);
  const mode = useLibraryMode();
  const photosKey = baseUrl ? `tagPhotos:${tagId}@${baseUrl}#${mode}` : null;
  const { data, loading, error, refreshing, refresh } = useApiQuery<any[]>(
    photosKey, () => api.http.get(`/api/tags/${tagId}/photos`, { mode }),
  );
  return <DigitalPhotoGrid key={photosKey} photos={data ?? []} baseUrl={baseUrl}
    refreshing={refreshing} onRefresh={refresh}
    onPhotoPress={(photo, index) => navigation.navigate('PhotoView', {
      photo, rollId: photo.roll_id, photosKey, initialIndex: index, viewMode: 'positive', source_type: mode,
    })}
    ListEmptyComponent={<View style={{ alignItems: 'center', padding: 32 }}>
      {baseUrl && loading ? <ActivityIndicator color={palette.accent} /> : <>
        <Text style={{ color: palette.secondary }}>{t(!baseUrl || error ? 'home.error' : 'overview.emptyTitle')}</Text>
        {!baseUrl ? <Button onPress={() => navigation.navigate('Settings')}>{t('gallery.serverSettings')}</Button>
          : error ? <Button onPress={refresh}>{t('common.retry')}</Button> : null}
      </>}
    </View>} />;
}
