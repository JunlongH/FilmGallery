import React, { useContext } from 'react';
import { View, FlatList, StyleSheet, useWindowDimensions, RefreshControl } from 'react-native';
import { ActivityIndicator, Button, Text } from 'react-native-paper';
import { useNavigation } from '@react-navigation/native';
import { ApiContext } from '../../context/ApiContext';
import { api } from '../../api/client';
import { useApiQuery } from '../../hooks/useApiQuery';
import { useLibraryMode } from '../../hooks/useLibraryMode';
import { useT } from '../../i18n';
import { Icon } from '../../components/ui';
import TagCard from '../../components/TagCard';
import { useGalleryPalette } from '../../theme/gallery';

interface PhotoTheme {
  id: number;
  name: string;
  photos_count: number;
  cover_thumb?: string;
  cover_full?: string;
}

export default function CollectionsAlbumsScreen() {
  const palette = useGalleryPalette();
  const t = useT();
  const navigation = useNavigation<any>();
  const { baseUrl } = useContext(ApiContext);
  const { width } = useWindowDimensions();
  const mode = useLibraryMode();
  const query = useApiQuery<PhotoTheme[]>(baseUrl ? `tags@${baseUrl}#${mode}` : null, async () => {
    const tags = await api.http.get('/api/tags', { mode });
    return Array.isArray(tags) ? tags.filter(tag => tag.photos_count > 0) : [];
  });
  const tags = query.data || [];
  const failed = !baseUrl || Boolean(query.error);
  return (
    <FlatList style={{ flex: 1, backgroundColor: palette.background }} data={tags}
      numColumns={2} keyExtractor={tag => String(tag.id)} columnWrapperStyle={styles.row} contentContainerStyle={styles.content}
      refreshControl={<RefreshControl refreshing={query.refreshing} onRefresh={query.refresh} tintColor={palette.accent} colors={[palette.accent]} />}
      ListHeaderComponent={tags.length ? <Text style={[styles.count, { color: palette.secondary }]}>{t('collections.count', { count: tags.length })}</Text> : null}
      ListEmptyComponent={<View style={styles.empty}>
        {query.loading && baseUrl ? <ActivityIndicator color={palette.accent} /> : <>
          <Icon name={failed ? 'wifi-off' : 'tags'} size={36} color={palette.secondary} />
          <Text style={[styles.title, { color: palette.text }]}>{t(failed ? 'home.error' : 'collections.emptyTitle')}</Text>
          {failed ? <Button onPress={baseUrl ? query.refresh : () => navigation.navigate('Settings')}>{t(baseUrl ? 'common.retry' : 'gallery.serverSettings')}</Button>
            : <Text style={[styles.note, { color: palette.secondary }]}>{t('collections.emptySubtitle')}</Text>}
        </>}
      </View>}
      renderItem={({ item }) => {
        const cover = item.cover_thumb || item.cover_full;
        return <TagCard coverUri={cover ? `${baseUrl}/uploads/${cover}` : null} title={item.name}
          subtitle={t('collections.photosCount', { count: item.photos_count })} style={{ width: (width - 40) / 2 }}
          onPress={() => navigation.navigate('TagDetail', { tagId: item.id, tagName: item.name, mode })} />;
      }} />
  );
}

const styles = StyleSheet.create({
  content: { flexGrow: 1, paddingHorizontal: 16, paddingBottom: 24 },
  row: { gap: 8, marginBottom: 18 },
  count: { fontSize: 12, paddingTop: 9, paddingBottom: 10 },
  empty: { flex: 1, justifyContent: 'center', alignItems: 'center', padding: 24, gap: 9 },
  title: { fontSize: 16, fontWeight: '600', textAlign: 'center' },
  note: { fontSize: 13, textAlign: 'center' },
});
