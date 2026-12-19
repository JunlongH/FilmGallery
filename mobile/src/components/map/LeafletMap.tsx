import React, { useRef, useEffect, useState, useContext } from 'react';
import { View, StyleSheet, ActivityIndicator, TouchableOpacity, Text } from 'react-native';
import { WebView } from 'react-native-webview';
import { useTheme } from 'react-native-paper';
import { getLeafletHtml } from './leafletHtml';
import { useT } from '../../i18n';
import { ApiContext, type MapProvider } from '../../context/ApiContext';
import { wgs84ToGcj02, gcj02ToWgs84 } from '@filmgallery/shared/coordTransform';
import { getAuthRevision, subscribeAuthChanges } from '../../api/client';
import { loadMapThumbnail } from './loadMapThumbnail';

const MAP_READY_TIMEOUT_MS = 15000;

interface CenterOnPayload {
  lat: number;
  lng: number;
  zoom?: number;
  /** Monotonic nonce: the effect fires only when this changes, so re-sending
   * the same coordinates still re-centers the map. */
  nonce: number;
}

interface LeafletMapProps {
  tileProvider?: MapProvider;
  onSwitchTiles?: () => void;
  photos?: any[];
  region?: any;
  onMarkerPress?: (photo: any) => void;
  onMapReady?: () => void;
  mode?: 'view' | 'pick';
  onPick?: (lat: number, lng: number) => void;
  initialLatLng?: [number, number] | null;
  /** Pick-mode-only: imperatively pan the map + marker to a WGS-84 coordinate.
   * This is the GPS-button / auto-locate channel (initialLatLng is captured
   * once and cannot drive subsequent moves). */
  centerOn?: CenterOnPayload | null;
}

const LeafletMap = ({
  tileProvider,
  onSwitchTiles,
  photos = [],
  region,
  onMarkerPress,
  onMapReady,
  mode = 'view',
  onPick,
  initialLatLng = null,
  centerOn = null,
}: LeafletMapProps) => {
  const theme = useTheme();
  const t = useT();
  const webViewRef = useRef<any>(null);
  const [isMapReady, setIsMapReady] = useState(false);
  const [loadFailed, setLoadFailed] = useState(false);
  const [tilesUnavailable, setTilesUnavailable] = useState(false);
  const [reloadNonce, setReloadNonce] = useState(0);
  const { mapProvider: preferredProvider, baseUrl, backupUrl } = useContext(ApiContext);
  const revision = React.useSyncExternalStore(subscribeAuthChanges, getAuthRevision);
  const thumbnailUrls = React.useMemo(() => new Map(photos.map(photo => [photo.id, photo.thumbnailUrls])), [photos]);
  const markerData = React.useMemo(() => photos.map(({ id, latitude, longitude, thumbnailUrls: urls }) =>
    ({ id, latitude, longitude, hasThumbnail: !!urls?.length })), [photos]);
  const mapProvider = tileProvider ?? preferredProvider;
  const darkMode = theme.dark;
  const requests = useRef<AbortController | null>(null);
  useEffect(() => {
    const controller = new AbortController();
    requests.current = controller;
    return () => controller.abort();
  }, [baseUrl, backupUrl, revision, reloadNonce, markerData, mapProvider, darkMode]);

  // For pick mode, convert WGS-84 initialLatLng to GCJ-02 for display on
  // AMap tiles (coordTransform returns { lat, lng } objects, not arrays).
  // IMPORTANT: only capture the FIRST initialLatLng value. If this changed
  // on every pick, the useMemo below would regenerate HTML and the WebView
  // would reload on every tap. The WebView's own JS manages the marker
  // after initial load via click/drag events. (Review finding C3)
  const displayInitialLatLngRef = useRef<[number, number] | null>(null);
  if (displayInitialLatLngRef.current === null && initialLatLng) {
    const init = initialLatLng;
    displayInitialLatLngRef.current = mapProvider === 'amap'
      ? (() => { const c = wgs84ToGcj02(init[0], init[1]); return [c.lat, c.lng]; })()
      : init;
  }
  const displayInitialLatLng = displayInitialLatLngRef.current;

  // Generate HTML with initial region, map provider, mode, and initial marker.
  // displayInitialLatLng is intentionally excluded from deps — it's captured
  // once via ref to avoid WebView reloads on every pick.
  const htmlContent = React.useMemo(
    () => getLeafletHtml(
      region || { latitude: 31.2304, longitude: 121.4737 },
      mapProvider,
      !!darkMode,
      mode,
      displayInitialLatLng
    ),
    [mapProvider, darkMode, mode] // re-generate when config changes
  );

  // Fail gracefully if the map never signals readiness (e.g. WebView error)
  useEffect(() => {
    if (isMapReady) return;
    setLoadFailed(false);
    const timer = setTimeout(() => setLoadFailed(true), MAP_READY_TIMEOUT_MS);
    return () => clearTimeout(timer);
  }, [isMapReady, reloadNonce]);

  // Update photos when they change (only if map is ready, view mode only)
  useEffect(() => {
    if (mode === 'view' && isMapReady && webViewRef.current) {
      const message = JSON.stringify({
        type: 'UPDATE_PHOTOS',
        payload: markerData
      });
      webViewRef.current.postMessage(message);
    }
  }, [markerData, isMapReady, mode]);

  // Update region if changed externally (view mode only)
  useEffect(() => {
    if (mode === 'view' && isMapReady && webViewRef.current && region) {
       if (region.bounds) {
         webViewRef.current.postMessage(JSON.stringify({ type: 'FIT_BOUNDS', payload: region.bounds }));
         return;
       }
       const zoom = Math.round(Math.log2(360 / (region.longitudeDelta || 0.05))) + 1;
       const message = JSON.stringify({
         type: 'CENTER_MAP',
         payload: {
             lat: region.latitude,
             lng: region.longitude,
             zoom: Math.min(Math.max(zoom, 3), 18)
         }
       });
       webViewRef.current.postMessage(message);
    }
  }, [region, isMapReady, mode]);

  // Pick-mode centering (GPS button / auto-locate). centerOn carries WGS-84
  // coordinates; this component is the single WGS-84 ↔ GCJ-02 boundary (see
  // displayInitialLatLngRef above and the MAP_PICK handler below), so for
  // AMap we convert WGS-84 → GCJ-02 before posting — otherwise the map lands
  // a few hundred meters off (PRC coordinate offset).
  useEffect(() => {
    if (mode !== 'pick' || !isMapReady || !webViewRef.current || !centerOn) return;
    let lat = centerOn.lat;
    let lng = centerOn.lng;
    if (mapProvider === 'amap') {
      const c = wgs84ToGcj02(lat, lng);
      lat = c.lat;
      lng = c.lng;
    }
    webViewRef.current.postMessage(JSON.stringify({
      type: 'CENTER_MAP',
      payload: { lat, lng, zoom: centerOn.zoom ?? 15 },
    }));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [centerOn, isMapReady, mode, mapProvider]);

  const handleMessage = (event: any) => {
    try {
      const data = JSON.parse(event.nativeEvent.data);
      if (data.type === 'MAP_READY') {
        setIsMapReady(true);
        if (onMapReady) onMapReady();

      } else if (data.type === 'GET_THUMBNAIL' && mode === 'view') {
        const id = data.payload?.id;
        const urls = thumbnailUrls.get(id);
        const target = webViewRef.current;
        const signal = requests.current?.signal;
        if (!signal || signal.aborted) return;
        const reply = (image: string | null) => {
          if (!signal.aborted && target === webViewRef.current && revision === getAuthRevision()) {
            target?.postMessage(JSON.stringify({ type: 'THUMBNAIL', payload: { id, image } }));
          }
        };
        void loadMapThumbnail(urls ?? [], baseUrl, backupUrl, signal).then(reply, () => reply(null));
      } else if (data.type === 'TILES_UNAVAILABLE') {
        setTilesUnavailable(data.payload === true);
      } else if (data.type === 'MARKER_PRESS') {
        if (onMarkerPress) onMarkerPress(data.payload);
      } else if (data.type === 'MAP_PICK') {
        // In pick mode, the WebView reports GCJ-02 coordinates when using
        // AMap tiles (the click event is in tile coordinate space). Convert
        // back to WGS-84 so the caller always receives WGS-84.
        if (onPick) {
          const { lat, lng } = data.payload;
          if (mapProvider === 'amap') {
            const wgs = gcj02ToWgs84(lat, lng);
            onPick(wgs.lat, wgs.lng);
          } else {
            onPick(lat, lng);
          }
        }
      }
    } catch (e) {
      console.error('Error parsing map message', e);
    }
  };

  return (
    <View style={styles.container}>
      <WebView
        key={JSON.stringify([revision, reloadNonce, mapProvider, darkMode])}
        ref={webViewRef}
        applicationNameForUserAgent="FilmGalleryMobile/4.1 (+https://filmgallery.cloud)"
        originWhitelist={['*']}
        source={{ html: htmlContent }}
        style={styles.webview}
        javaScriptEnabled={true}
        domStorageEnabled={true}
        onLoadStart={() => { setIsMapReady(false); setTilesUnavailable(false); }}
        onMessage={handleMessage}
        onError={() => setLoadFailed(true)}
        androidLayerType="hardware"
        mixedContentMode="always"
        cacheEnabled={true}
        startInLoadingState={true}
      />
      {isMapReady && tilesUnavailable && (
        <View style={[styles.tileNotice, { backgroundColor: theme.colors.surface, borderColor: theme.colors.outlineVariant }]}>
          <Text accessibilityLiveRegion="polite" style={[styles.tileMessage, { color: theme.colors.onSurface }]}>{t('map.tilesUnavailable')}</Text>
          <View style={styles.tileActions}>
            <TouchableOpacity accessibilityRole="button" style={styles.tileButton} onPress={() => {
              setTilesUnavailable(false);
              webViewRef.current?.postMessage(JSON.stringify({ type: 'RETRY_TILES' }));
            }}><Text style={{ color: theme.colors.primary }}>{t('common.retry')}</Text></TouchableOpacity>
            {onSwitchTiles && <TouchableOpacity accessibilityRole="button" style={styles.tileButton} onPress={onSwitchTiles}>
              <Text style={{ color: theme.colors.primary }}>{t('map.changeTiles', { provider: t(mapProvider === 'osm' ? 'settings.amap' : 'settings.osm') })}</Text>
            </TouchableOpacity>}
          </View>
        </View>
      )}
      {!isMapReady && !loadFailed && (
        <View style={[styles.loadingOverlay, { backgroundColor: theme.colors.surfaceVariant }]}>
          <ActivityIndicator size="large" color={theme.colors.primary} />
        </View>
      )}
      {!isMapReady && loadFailed && (
        <View style={[styles.loadingOverlay, { backgroundColor: theme.colors.surfaceVariant }]}>
          <Text style={{ color: theme.colors.onSurfaceVariant, marginBottom: 12 }}>
            {t('common.mapLoadFailed')}
          </Text>
          <TouchableOpacity
            onPress={() => {
              setIsMapReady(false);
              setLoadFailed(false);
              setReloadNonce((n) => n + 1);
            }}
            style={{
              paddingHorizontal: 16,
              paddingVertical: 8,
              borderRadius: 16,
              backgroundColor: theme.colors.primary,
            }}
          >
            <Text style={{ color: theme.colors.onPrimary }}>{t('common.retry')}</Text>
          </TouchableOpacity>
        </View>
      )}
    </View>
  );
};

const styles = StyleSheet.create({
  tileNotice: { position: 'absolute', left: 8, top: 27, right: 66, borderRadius: 7, borderWidth: StyleSheet.hairlineWidth, paddingHorizontal: 10, paddingTop: 6 },
  tileMessage: { fontSize: 13, lineHeight: 18 },
  tileActions: { flexDirection: 'row', flexWrap: 'wrap', gap: 6 },
  tileButton: { minHeight: 44, justifyContent: 'center', paddingHorizontal: 5 },
  container: {
    flex: 1,
    backgroundColor: '#fff',
  },
  webview: {
    flex: 1,
    backgroundColor: 'transparent',
  },
  loadingOverlay: {
    ...StyleSheet.absoluteFillObject,
    justifyContent: 'center',
    alignItems: 'center',
    backgroundColor: '#f0f0f0',
  },
});

export default LeafletMap;
