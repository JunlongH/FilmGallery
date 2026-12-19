import React, { useContext, useLayoutEffect } from 'react';
import { orderAlbumPhotosByDate } from '@filmgallery/shared/albumPhotoOrder';
import { ActivityIndicator, View, StyleSheet, TouchableOpacity, Text } from 'react-native';
import { Button } from 'react-native-paper';
import { ApiContext } from '../../context/ApiContext';
import { api } from '../../api/client';
import { Icon } from '../../components/ui';
import DigitalPhotoGrid from '../../components/digital/DigitalPhotoGrid';
import { useApiQuery } from '../../hooks/useApiQuery';
import { useLibraryMode } from '../../hooks/useLibraryMode';
import { useGalleryPalette } from '../../theme/gallery';
import { useT } from '../../i18n';

export default function FavoritesScreen({ navigation }: any) {
  const palette = useGalleryPalette();
  const t = useT();
  const { baseUrl } = useContext(ApiContext);
  const mode = useLibraryMode();
  const photosKey = baseUrl ? `favorites@${baseUrl}#${mode}` : null;
  const { data, loading, error, refreshing, refresh } = useApiQuery<any[]>(photosKey, async () => {
    const response = await api.http.get('/api/photos/favorites', { mode });
    const rows = response.map((photo: any) => photo.rating == null ? { ...photo, rating: 1 } : photo);
    return mode === 'digital' ? orderAlbumPhotosByDate(rows) : rows;
  });
  useLayoutEffect(() => {
    navigation.setOptions({ headerRight: () => (
      <TouchableOpacity onPress={refresh} style={styles.refresh} accessibilityRole="button" accessibilityLabel={t('common.refresh')}>
        <Icon name="refresh-cw" size={18} color={palette.secondary} />
      </TouchableOpacity>
    ) });
  }, [navigation, palette, refresh, t]);
  return <DigitalPhotoGrid key={photosKey} photos={data ?? []} baseUrl={baseUrl}
    refreshing={refreshing} onRefresh={refresh}
    onPhotoPress={(photo, index) => navigation.navigate('PhotoView', {
      photo, rollId: photo.roll_id, photosKey, initialIndex: index, viewMode: 'positive', source_type: mode,
    })}
    ListHeaderComponent={data ? <View style={[styles.summary, { borderColor: palette.border }]}>
      <Text style={{ color: palette.text, fontSize: 14 }}>{t(mode === 'digital' ? 'digital.modeDigital' : 'digital.modeFilm')}</Text>
      <Text style={{ color: palette.secondary, fontSize: 12 }}>{t('favorites.count', { count: data.length })}</Text>
    </View> : null}
    ListEmptyComponent={<View style={styles.empty}>
      {baseUrl && loading ? <ActivityIndicator color={palette.accent} /> : <>
        <Icon name="heart" size={32} color={palette.secondary} />
        <Text style={[styles.emptyTitle, { color: palette.text }]}>{t(!baseUrl || error ? 'home.error' : 'favorites.emptyTitle')}</Text>
        {!baseUrl ? <Button onPress={() => navigation.navigate('Settings')}>{t('gallery.serverSettings')}</Button>
          : error ? <Button onPress={refresh}>{t('common.retry')}</Button>
          : <Text style={[styles.emptyNote, { color: palette.secondary }]}>{t('favorites.emptySubtitle')}</Text>}
      </>}
    </View>} />;
}

const styles = StyleSheet.create({
  refresh: { width: 44, height: 44, alignItems: 'center', justifyContent: 'center' },
  summary: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', paddingHorizontal: 14,
    minHeight: 42, borderBottomWidth: StyleSheet.hairlineWidth, marginBottom: 6 },
  empty: { padding: 40, alignItems: 'center', gap: 8 },
  emptyTitle: { fontSize: 16, fontWeight: '500' },
  emptyNote: { fontSize: 13, textAlign: 'center' },
});
