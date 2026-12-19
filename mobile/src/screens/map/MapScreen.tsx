import React, { useContext, useMemo, useState } from 'react';
import { View, Text, StyleSheet, FlatList, TouchableOpacity } from 'react-native';
import { ActivityIndicator, Button } from 'react-native-paper';
import { useNavigation } from '@react-navigation/native';
import { wgs84ToGcj02 } from '@filmgallery/shared/coordTransform';
import { api, getAuthRevision, subscribeAuthChanges } from '../../api/client';
import { setQueryData } from '../../api/queryCache';
import { Icon } from '../../components/ui';
import CachedImage from '../../components/CachedImage';
import LeafletMap from '../../components/map/LeafletMap';
import { ApiContext, type MapProvider } from '../../context/ApiContext';
import { getPhotoUrl, type PhotoPathSource } from '../../utils/urls';
import { buildUploadUrl } from '../../utils/urlHelper';
import { useApiQuery } from '../../hooks/useApiQuery';
import { useAppMode, type AppMode } from '../../context/AppModeContext';
import { useT } from '../../i18n';
import { useGalleryPalette } from '../../theme/gallery';

type MapMode = AppMode | 'all';
const modes: MapMode[] = ['film', 'digital', 'all'];

interface MapPhoto extends PhotoPathSource {
  id: number;
  latitude: number;
  longitude: number;
  detail_location?: string;
  city?: string;
  country?: string;
  roll_name?: string;
  source_type?: AppMode;
}

function locationTitle(photo: MapPhoto) {
  return photo.detail_location || photo.city || photo.country || `${Number(photo.latitude).toFixed(4)}, ${Number(photo.longitude).toFixed(4)}`;
}

function placeKey(photo: MapPhoto) {
  return JSON.stringify([photo.country, photo.city, photo.detail_location, locationTitle(photo)]);
}

function mapThumbnails(baseUrl: string, photo: MapPhoto) {
  const stored = (path?: string) => path ? buildUploadUrl(path.replace(/\\/g, '/'), baseUrl) : null;
  const legacy = getPhotoUrl(baseUrl, { filename: photo.filename, roll_id: photo.roll_id }, 'thumb');
  return [...new Set([stored(photo.positive_thumb_rel_path), stored(photo.thumb_rel_path), stored(photo.negative_thumb_rel_path),
    legacy, stored(photo.positive_rel_path), stored(photo.full_rel_path)].filter((url): url is string => !!url))];
}

function PlaceThumbnail({ urls, compact = false }: { urls: string[]; compact?: boolean }) {
  const palette = useGalleryPalette();
  const [index, setIndex] = useState(0);
  const uri = urls[index];
  return <View style={[styles.photoFrame, compact ? styles.smallThumb : styles.thumb, { backgroundColor: palette.mutedSurface }]}>
    {uri
      ? <CachedImage key={uri} uri={uri} style={styles.photoImage} contentFit="contain"
          onError={() => setIndex(current => current === index ? current + 1 : current)} />
      : <Icon name="image" size={compact ? 18 : 24} color={palette.secondary} />}
  </View>;
}

function mapBounds(photos: MapPhoto[]) {
  if (!photos.length) return undefined;
  let west = Infinity, south = Infinity, east = -Infinity, north = -Infinity;
  for (const { latitude, longitude } of photos) {
    west = Math.min(west, longitude);
    east = Math.max(east, longitude);
    south = Math.min(south, latitude);
    north = Math.max(north, latitude);
  }
  return { latitude: (south + north) / 2, longitude: (west + east) / 2, bounds: [[south, west], [north, east]] };
}

export default function MapScreen() {
  const { mode, hydrated } = useAppMode();
  const { baseUrl, mapProvider } = useContext(ApiContext);
  const palette = useGalleryPalette();
  const revision = React.useSyncExternalStore(subscribeAuthChanges, getAuthRevision);
  if (!hydrated) return <View style={[styles.center, { backgroundColor: palette.background }]}><ActivityIndicator color={palette.accent} /></View>;
  return <MapSource key={JSON.stringify([baseUrl, mode, mapProvider, revision])} initialMode={mode} initialProvider={mapProvider} />;
}

function MapSource({ initialMode, initialProvider }: { initialMode: AppMode; initialProvider: MapProvider }) {
  const palette = useGalleryPalette();
  const t = useT();
  const [mode, setMode] = useState<MapMode>(initialMode);
  const [provider, setProvider] = useState(initialProvider);
  return <View style={[styles.fill, { backgroundColor: palette.background }]}>
    <View style={styles.modeBar}>
      {modes.map(value => <TouchableOpacity key={value} accessibilityRole="button" accessibilityState={{ selected: value === mode }}
        onPress={() => setMode(value)} style={[styles.modeButton, { backgroundColor: value === mode ? palette.accent : palette.mutedSurface }]}>
        <Text style={[styles.modeLabel, { color: value === mode ? palette.onAccent : palette.secondary }]}>
          {t(value === 'film' ? 'digital.modeFilm' : value === 'digital' ? 'digital.modeDigital' : 'digital.modeAll')}
        </Text>
      </TouchableOpacity>)}
    </View>
    <MapResults key={mode + provider} mode={mode} mapProvider={provider}
      onSwitchTiles={() => setProvider(provider === 'osm' ? 'amap' : 'osm')} />
  </View>;
}

function MapResults({ mode, mapProvider, onSwitchTiles }: { mode: MapMode; mapProvider: MapProvider; onSwitchTiles: () => void }) {
  const palette = useGalleryPalette();
  const { baseUrl } = useContext(ApiContext);
  const navigation = useNavigation<any>();
  const t = useT();
  const [selection, setSelection] = useState<number | null>(null);
  const [listOpen, setListOpen] = useState(false);
  const [regionOverride, setRegionOverride] = useState<ReturnType<typeof mapBounds>>();
  const key = baseUrl ? `geoPhotos@${baseUrl}#${mode}` : null;
  const query = useApiQuery<MapPhoto[]>(key, async () => {
    const result = await api.http.get('/api/photos/geo', { mode });
    const rows: MapPhoto[] = Array.isArray(result) ? result : result?.photos ?? [];
    return rows.filter(row => row.latitude != null && row.longitude != null && Number.isFinite(Number(row.latitude)) && Number.isFinite(Number(row.longitude)))
      .map(row => ({
        ...row, latitude: Number(row.latitude), longitude: Number(row.longitude),
        source_type: row.source_type || (mode === 'all' ? (row.roll_id == null ? 'digital' : 'film') : mode),
      }));
  });
  const photos = useMemo(() => query.data ?? [], [query.data]);
  const display = useMemo(() => photos.map(photo => {
    const coords = mapProvider === 'amap' ? wgs84ToGcj02(photo.latitude, photo.longitude) : null;
    return { id: photo.id, latitude: coords?.lat ?? photo.latitude, longitude: coords?.lng ?? photo.longitude,
      thumbnailUrls: mapThumbnails(baseUrl, photo) };
  }), [baseUrl, photos, mapProvider]);
  const allBounds = useMemo(() => mapBounds(display), [display]);
  const places = useMemo(() => {
    const groups = new Map<string, MapPhoto[]>();
    for (const photo of photos) {
      const group = placeKey(photo);
      const members = groups.get(group);
      if (members) members.push(photo);
      else groups.set(group, [photo]);
    }
    return groups;
  }, [photos]);
  const selected = photos.find(photo => photo.id === selection);
  const members = selected && places.get(placeKey(selected));
  const previewUrls = selected ? mapThumbnails(baseUrl, selected) : [];
  function openViewer() {
    if (!selected || !members?.length || !key) return;
    const photosKey = key + '#place';
    setQueryData(photosKey, members);
    navigation.navigate('PhotoView', { photo: selected, photosKey, initialIndex: members.findIndex(photo => photo.id === selected.id), viewMode: 'positive', hydrateDetails: true });
  }
  const failed = !baseUrl || !!query.error;
  if (!photos.length) return <View style={styles.center}>
    {query.loading && baseUrl ? <ActivityIndicator color={palette.accent} /> : <>
      <Icon name={failed ? 'wifi-off' : 'map-pin-off'} size={35} color={palette.secondary} />
      <Text style={[styles.stateText, { color: palette.secondary }]}>{t(failed ? 'map.loadFailed' : 'map.empty')}</Text>
      <Button onPress={baseUrl ? query.refresh : () => navigation.navigate('Settings')}>{t(baseUrl ? 'common.refresh' : 'gallery.serverSettings')}</Button>
    </>}
  </View>;
  return <View style={styles.fill}>
    <LeafletMap tileProvider={mapProvider} onSwitchTiles={onSwitchTiles} photos={display} region={regionOverride ?? allBounds}
      onMarkerPress={photo => { setSelection(photo.id); setListOpen(false); }} />
    <View style={styles.controls}>
      <TouchableOpacity accessibilityRole="button" accessibilityLabel={t('map.locations')} accessibilityState={{ expanded: listOpen }}
        onPress={() => setListOpen(!listOpen)} style={[styles.control, { backgroundColor: listOpen ? palette.accent : palette.surface, borderColor: palette.border }]}>
        <Icon name="list" size={19} color={listOpen ? palette.onAccent : palette.text} />
      </TouchableOpacity>
      <TouchableOpacity accessibilityRole="button" accessibilityLabel={t('map.fit')} style={[styles.control, { backgroundColor: palette.surface, borderColor: palette.border }]}
        onPress={() => { setSelection(null); setRegionOverride(mapBounds(display)); }}>
        <Icon name="maximize" size={18} color={palette.text} />
      </TouchableOpacity>
    </View>
    {selected && !listOpen && <View style={[styles.preview, { backgroundColor: palette.surface, borderColor: palette.border }]}>
      <TouchableOpacity accessibilityRole="button" style={styles.previewLink} onPress={openViewer}>
        <PlaceThumbnail key={JSON.stringify(previewUrls)} urls={previewUrls} />
        <View style={styles.body}>
          <Text numberOfLines={2} style={[styles.title, { color: palette.text }]}>{locationTitle(selected)}</Text>
          <Text style={[styles.note, { color: palette.secondary }]}>{t('common.photosCount', { count: members?.length || 1 })}</Text>
          {!!selected.roll_name && <Text numberOfLines={1} style={[styles.note, { color: palette.secondary }]}>{selected.roll_name}</Text>}
        </View>
        <Icon name="chevron-right" size={16} color={palette.secondary} />
      </TouchableOpacity>
      <TouchableOpacity accessibilityRole="button" accessibilityLabel={t('common.close')} onPress={() => setSelection(null)} style={styles.close}>
        <Icon name="x" size={16} color={palette.secondary} />
      </TouchableOpacity>
    </View>}
    {listOpen && <View style={[styles.list, { backgroundColor: palette.surface, borderColor: palette.border }]}>
      <View style={styles.listHeading}>
        <View style={styles.body}>
          <Text style={[styles.title, { color: palette.text }]}>{t('map.locationsCount', { count: places.size })}</Text>
          <Text style={[styles.note, { color: palette.secondary }]}>{t('common.photosCount', { count: photos.length })}</Text>
        </View>
        <TouchableOpacity accessibilityRole="button" accessibilityLabel={t('common.close')} style={styles.close} onPress={() => setListOpen(false)}>
          <Icon name="x" size={18} color={palette.secondary} />
        </TouchableOpacity>
      </View>
      <FlatList data={Array.from(places.values())} keyExtractor={group => String(group[0].id)} renderItem={({ item: group }) => {
        const photo = group[0];
        const urls = mapThumbnails(baseUrl, photo);
        return <TouchableOpacity accessibilityRole="button" style={[styles.placeRow, { borderColor: palette.border }]} onPress={() => {
          const ids = new Set(group.map(row => row.id));
          setRegionOverride(mapBounds(display.filter(row => ids.has(row.id))));
          setSelection(photo.id);
          setListOpen(false);
        }}>
          <PlaceThumbnail key={JSON.stringify(urls)} urls={urls} compact />
          <View style={styles.body}>
            <Text numberOfLines={1} style={[styles.title, { color: palette.text }]}>{locationTitle(photo)}</Text>
            <Text style={[styles.note, { color: palette.secondary }]}>{t('common.photosCount', { count: group.length })}</Text>
          </View>
          <Icon name="chevron-right" size={16} color={palette.secondary} />
        </TouchableOpacity>;
      }} />
    </View>}
  </View>;
}

const styles = StyleSheet.create({
  fill: { flex: 1 },
  center: { flex: 1, alignItems: 'center', justifyContent: 'center', padding: 20, gap: 10 },
  modeBar: { flexDirection: 'row', gap: 3, paddingHorizontal: 16, paddingTop: 4, paddingBottom: 8 },
  modeButton: { flex: 1, minHeight: 44, borderRadius: 7, alignItems: 'center', justifyContent: 'center' },
  modeLabel: { fontSize: 13, fontWeight: '500' },
  stateText: { fontSize: 14, textAlign: 'center', lineHeight: 21 },
  controls: { position: 'absolute', right: 12, top: 12, gap: 8 },
  control: { width: 44, height: 44, borderRadius: 22, alignItems: 'center', justifyContent: 'center', borderWidth: StyleSheet.hairlineWidth },
  preview: { position: 'absolute', left: 12, right: 12, bottom: 12, borderWidth: StyleSheet.hairlineWidth, borderRadius: 10, padding: 8, flexDirection: 'row', alignItems: 'center' },
  previewLink: { flex: 1, flexDirection: 'row', gap: 10, alignItems: 'center', minHeight: 62 },
  photoFrame: { borderRadius: 5, overflow: 'hidden', alignItems: 'center', justifyContent: 'center', flexShrink: 0 },
  photoImage: { width: '100%', height: '100%' },
  thumb: { width: 96, height: 76 },
  body: { flex: 1, gap: 2 },
  title: { fontSize: 15, fontWeight: '600' },
  note: { fontSize: 12, lineHeight: 17 },
  close: { minWidth: 44, minHeight: 44, justifyContent: 'center', alignItems: 'center' },
  list: { position: 'absolute', bottom: 0, left: 0, right: 0, maxHeight: '52%', borderWidth: StyleSheet.hairlineWidth, borderTopLeftRadius: 12, borderTopRightRadius: 12, paddingHorizontal: 16 },
  listHeading: { flexDirection: 'row', alignItems: 'center', paddingVertical: 8 },
  placeRow: { flexDirection: 'row', alignItems: 'center', gap: 10, minHeight: 56, paddingVertical: 6, borderTopWidth: StyleSheet.hairlineWidth },
  smallThumb: { width: 60, height: 48 },
});
