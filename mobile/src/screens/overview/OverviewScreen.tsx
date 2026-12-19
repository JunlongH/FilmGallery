import React, { useCallback, useContext, useState } from 'react';
import { RefreshControl, ScrollView, StyleSheet, Text, TouchableOpacity, View } from 'react-native';
import { ActivityIndicator, Button } from 'react-native-paper';
import { useFocusEffect, useNavigation } from '@react-navigation/native';
import { ApiContext } from '../../context/ApiContext';
import { useAppMode } from '../../context/AppModeContext';
import { api } from '../../api/client';
import { overviewPhotoPrefix } from '../../api/stats';
import { useApiQuery } from '../../hooks/useApiQuery';
import { useT } from '../../i18n';
import { useGalleryPalette } from '../../theme/gallery';
import { getPhotoUrl, getRollCoverUrl, type RollCoverSource } from '../../utils/urls';
import type { AlbumRow } from '../../components/library/CreateAlbumModal';
import { Icon } from '../../components/ui';
import CachedImage from '../../components/CachedImage';
import LoadedRollBar from '../../components/metering/LoadedRollBar';
import HeroCarousel, { CAROUSEL_LIMIT } from '../../components/overview/HeroCarousel';

interface Roll extends RollCoverSource {
  id: number;
  title?: string;
}

const COVER_LIMIT = 4;

function CollectionCover({ baseUrl, uri, film, id }: { baseUrl: string; uri: string | null; film: boolean; id: number }) {
  const palette = useGalleryPalette();
  const key = !film && !uri ? `digitalAlbums@${baseUrl}/cover/${id}` : null;
  const preview = useApiQuery<string | null>(key, async () => {
    const result = await api.http.get('/api/photos', { mode: 'digital', album_id: id, page: 1, pageSize: 1 });
    const photo = (Array.isArray(result) ? result : result.data)?.[0];
    return getPhotoUrl(baseUrl, photo, 'thumb');
  });
  const source = uri || preview.data;
  return (
    <View style={[styles.cover, { backgroundColor: palette.mutedSurface }]}>
      {source ? <CachedImage uri={source} style={StyleSheet.absoluteFill} contentFit="cover" />
        : <Icon name={film ? 'film' : 'folder'} size={26} color={palette.secondary} />}
    </View>
  );
}

export default function OverviewScreen() {
  const palette = useGalleryPalette();
  const t = useT();
  const navigation = useNavigation<any>();
  const { baseUrl } = useContext(ApiContext);
  const { mode, hydrated } = useAppMode();
  const ready = hydrated && !!baseUrl;
  const film = mode === 'film';
  const randomKey = ready ? overviewPhotoPrefix(baseUrl, mode) + 'random' : null;
  const random = useApiQuery<any[]>(randomKey, async () => {
    const rows = await api.http.get('/api/photos/random', { limit: CAROUSEL_LIMIT, mode });
    return rows.slice(0, CAROUSEL_LIMIT);
  });
  const rolls = useApiQuery<Roll[]>(ready && film ? `rolls@${baseUrl}` : null, () => api.http.get('/api/rolls'));
  const albums = useApiQuery<AlbumRow[]>(ready && !film ? `digitalAlbums@${baseUrl}` : null,
    () => api.http.get('/api/albums', { include_deleted: false }));
  const collection = film ? rolls : albums;
  const [focused, setFocused] = useState(false);
  const [shootingOpen, setShootingOpen] = useState(false);
  useFocusEffect(useCallback(() => {
    setFocused(true);
    return () => setFocused(false);
  }, []));

  const populated = (albums.data ?? []).filter(album => (album.total_photo_count ?? album.photo_count) !== 0);
  const covers = film
    ? (rolls.data ?? []).slice(0, COVER_LIMIT).map(roll => ({
      id: roll.id, title: roll.title || t('home.rollFallback', { id: roll.id }),
      uri: getRollCoverUrl(baseUrl, roll) ?? getPhotoUrl(baseUrl, random.data?.find(photo => photo.roll_id === roll.id), 'thumb'),
    }))
    : [...populated.filter(album => album.cover_thumb), ...populated.filter(album => !album.cover_thumb)]
      .slice(0, COVER_LIMIT).map(album => ({
        id: album.id, title: album.title, uri: album.cover_thumb ? `${baseUrl}/uploads/${album.cover_thumb}` : null,
      }));
  const failed = !baseUrl || !!(random.error || random.refreshError || collection.error || collection.refreshError);
  const hasContent = !!random.data?.length || covers.length > 0;
  const refresh = () => { random.refresh(); collection.refresh(); };

  return (
    <ScrollView style={{ backgroundColor: palette.background }} contentContainerStyle={styles.content}
      refreshControl={<RefreshControl refreshing={random.refreshing || collection.refreshing} onRefresh={refresh}
        colors={[palette.accent]} tintColor={palette.accent} />}>
      {failed && <View style={[styles.notice, { backgroundColor: palette.mutedSurface }]}>
        <Text accessibilityLiveRegion="polite" style={{ color: palette.text }}>{t(hasContent ? 'gallery.refreshFailed' : 'home.error')}</Text>
        <View style={styles.actions}>
          <Button disabled={!baseUrl || random.refreshing || collection.refreshing} textColor={palette.accent} onPress={refresh}>{t('common.retry')}</Button>
          <Button textColor={palette.accent} onPress={() => navigation.navigate('Settings')}>{t('gallery.serverSettings')}</Button>
        </View>
      </View>}
      <HeroCarousel key={randomKey} photos={random.data ?? []} loading={!hydrated || (ready && random.loading)}
        active={focused && !shootingOpen} mode={mode} photosKey={randomKey} />
      {hydrated && film && <LoadedRollBar onOpenChange={setShootingOpen} />}
      {covers.length > 0 ? (
        <View style={styles.collection}>
          <View style={styles.sectionHeader}>
            <Text accessibilityRole="header" style={[styles.heading, { color: palette.text }]}>
              {t(film ? 'overview.recentRolls' : 'overview.featuredAlbums')}
            </Text>
            <TouchableOpacity testID="overview-see-all" accessibilityRole="button" hitSlop={6} onPress={() => film
              ? navigation.navigate('Timeline', { screen: 'TimelineHome' })
              : navigation.navigate('Albums', { screen: 'AlbumsHome' })}
              style={styles.seeAll}>
              <Text style={{ color: palette.secondary }}>{t('common.all')}</Text>
              <Icon name="chevron-right" size={15} color={palette.secondary} />
            </TouchableOpacity>
          </View>
          <View style={styles.grid}>
            {covers.map(cover => (
              <TouchableOpacity key={cover.id} testID={`overview-cover-${cover.id}`} accessibilityRole="button"
                accessibilityLabel={cover.title} activeOpacity={0.84} style={styles.card}
                onPress={() => film
                  ? navigation.navigate('RollDetail', { rollId: cover.id, rollName: cover.title })
                  : navigation.navigate('DigitalAlbumDetail', { id: cover.id, title: cover.title })}>
                <CollectionCover baseUrl={baseUrl} uri={cover.uri} film={film} id={cover.id} />
                <Text numberOfLines={1} style={[styles.caption, { color: palette.text }]}>{cover.title}</Text>
              </TouchableOpacity>
            ))}
          </View>
        </View>
      ) : ready && collection.loading && !random.loading ? <ActivityIndicator color={palette.accent} style={styles.message} /> : null}
      {ready && !failed && !random.loading && !collection.loading && !hasContent && (
        <Text style={[styles.message, { color: palette.secondary }]}>{t('overview.emptyTitle')}</Text>
      )}
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  content: { paddingTop: 2, paddingBottom: 26 },
  notice: { marginHorizontal: 12, marginBottom: 10, padding: 12, borderRadius: 6 },
  actions: { flexDirection: 'row', flexWrap: 'wrap' },
  collection: { marginHorizontal: 16, marginTop: 12 },
  sectionHeader: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', marginBottom: 8 },
  heading: { fontSize: 19, fontWeight: '600', flexShrink: 1 },
  seeAll: { minHeight: 40, flexDirection: 'row', gap: 2, alignItems: 'center', paddingLeft: 8 },
  grid: { flexDirection: 'row', flexWrap: 'wrap', justifyContent: 'space-between', rowGap: 14 },
  card: { width: '48.6%' },
  cover: { aspectRatio: 1.48, borderRadius: 5, overflow: 'hidden', justifyContent: 'center', alignItems: 'center' },
  caption: { fontSize: 14, fontWeight: '500', marginTop: 5 },
  message: { textAlign: 'center', margin: 24 },
});
