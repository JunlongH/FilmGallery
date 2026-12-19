import React, { useContext, useMemo, useState } from 'react';
import { ActivityIndicator, ScrollView, StyleSheet, Text, View } from 'react-native';
import { Button, Chip } from 'react-native-paper';
import { ApiContext } from '../../context/ApiContext';
import { api } from '../../api/client';
import PhotoRowList from '../../components/PhotoRowList';
import GridCell from '../../components/digital/GridCell';
import { useGalleryPalette } from '../../theme/gallery';
import { useApiQuery } from '../../hooks/useApiQuery';
import { useT } from '../../i18n';
import { negativeFilmName } from '../../utils/negativeFilm';

export default function NegativeScreen({ navigation }: any) {
  const palette = useGalleryPalette();
  const t = useT();
  const { baseUrl } = useContext(ApiContext);
  const [selectedFilm, setFilm] = useState<string | null>(null);
  const photosKey = baseUrl ? `negatives@${baseUrl}` : null;
  const { data, error, loading, refreshing, refresh } = useApiQuery<any[]>(photosKey, async () => {
    const res = await api.http.get('/api/photos/negatives');
    return Array.isArray(res) ? res : [];
  });
  const filmList = useMemo(() => {
    const counts = new Map<string, number>();
    for (const photo of data ?? []) {
      const film = negativeFilmName(photo);
      counts.set(film, (counts.get(film) ?? 0) + 1);
    }
    return [...counts].sort((a, b) => b[1] - a[1]).map(([film]) => film);
  }, [data]);
  const filtered = useMemo(() =>
    (data ?? []).filter(p => !selectedFilm || negativeFilmName(p) === selectedFilm), [data, selectedFilm]);
  return <View style={{ flex: 1, backgroundColor: palette.background }}>
    {filmList.length > 0 && <View><ScrollView horizontal showsHorizontalScrollIndicator={false}
      contentContainerStyle={styles.filters}>
      {[null, ...filmList].map(film => <Chip key={film ?? ''} compact selected={selectedFilm === film}
        accessibilityState={{ selected: selectedFilm === film }} onPress={() => setFilm(film)}
        style={{ backgroundColor: selectedFilm === film ? palette.mutedSurface : palette.background }}
        textStyle={{ color: selectedFilm === film ? palette.accent : palette.secondary, fontSize: 12 }}>
        {film ?? t('common.all')}
      </Chip>)}
    </ScrollView></View>}
    <PhotoRowList key={JSON.stringify([photosKey, selectedFilm])} photos={filtered} baseUrl={baseUrl} negative
      refreshing={refreshing} onRefresh={refresh}
      renderPhoto={(photo, index, width, height, reportImageSize, nativeID) => <GridCell nativeID={nativeID} reportImageSize={reportImageSize} photo={photo} baseUrl={baseUrl}
        width={width} height={height} negative onPress={() => navigation.navigate('PhotoView', {
          photo, rollId: photo.roll_id, photosKey, initialIndex: index, viewMode: 'negative', negativeFilm: selectedFilm,
        })}>
        <Text style={styles.frame}>{photo.frame_number ?? photo.id}</Text>
      </GridCell>}
      ListEmptyComponent={<View style={styles.empty}>
        {baseUrl && loading ? <ActivityIndicator color={palette.accent} /> : <>
          <Text style={{ color: palette.secondary }}>{t(!baseUrl || error ? 'negatives.loadFailed' : 'overview.emptyTitle')}</Text>
          {!baseUrl ? <Button onPress={() => navigation.navigate('Settings')}>{t('gallery.serverSettings')}</Button>
          : error ? <Button onPress={refresh}>{t('common.retry')}</Button> : null}
        </>}
      </View>} />
  </View>;
}
const styles = StyleSheet.create({
  filters: { paddingHorizontal: 8, alignItems: 'center', minHeight: 46, gap: 4 },
  empty: { padding: 32, alignItems: 'center' },
  frame: { position: 'absolute', bottom: 4, left: 4, color: '#fff', backgroundColor: 'rgba(0,0,0,0.60)',
    fontSize: 10, paddingHorizontal: 4, borderRadius: 2 },
});
