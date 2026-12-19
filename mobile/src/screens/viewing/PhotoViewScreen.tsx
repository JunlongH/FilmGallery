import { getDownloadFilename } from '@filmgallery/shared/downloadFilename';
import { orderAlbumPhotosByDate } from '@filmgallery/shared/albumPhotoOrder';
import React, { useCallback, useContext, useState, useEffect, useMemo, useRef } from 'react';
import { View, StyleSheet, useWindowDimensions, ActivityIndicator, Platform, TouchableOpacity, ScrollView, Alert } from 'react-native';
import { ApiContext } from '../../context/ApiContext';
import { Modal, Text, Snackbar } from 'react-native-paper';
import { Icon } from '../../components/ui';
import * as FileSystem from 'expo-file-system/legacy';
import * as MediaLibrary from 'expo-media-library';
import ImageView from 'react-native-image-viewing';
import { Gesture, GestureDetector } from 'react-native-gesture-handler';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import PhotoGesturePage, { PagerGestureContext } from './PhotoGesturePage';
import TagEditModal from '../../components/TagEditModal';
import NoteEditModal from '../../components/NoteEditModal';
import AlbumPickerSheet, { type AlbumPickerAlbum } from '../../components/digital/AlbumPickerSheet';
import ExifSheet from '../../components/digital/ExifSheet';
import { api, getAuthRevision, getAuthToken } from '../../api/client';
import { patchDigitalTimelinePhoto } from '../../api/digitalTimeline';
import { applyPhotoFavorite } from '../../api/photoFavorites';
import { isFavoritePhoto } from '../../utils/photoFavorite';
import { colors } from '../../theme';
import { getPhotoUrl } from '../../utils/urls';
import { negativeFilmName } from '../../utils/negativeFilm';
import { parseLocalDate, isDateOnlyString, photoCaptureDate } from '../../utils/date';
import { useQueryData } from '../../hooks/useApiQuery';
import { getQueryData, setQueryData, invalidateQueries } from '../../api/queryCache';
import { overviewPhotoPrefix } from '../../api/stats';
import { useT } from '../../i18n';

export default function PhotoViewScreen({ route, navigation }: any) {
  const { photo: initialPhoto, photoId, viewMode: initialViewMode = 'positive', photosKey, initialIndex = 0 } = route.params || {};
  const { baseUrl } = useContext(ApiContext);
  const t = useT();
  const insets = useSafeAreaInsets();
  const cachedPhotos = useQueryData<any[]>(photosKey ?? null);
  const [session, setSession] = useState<any[]>(() => {
    if (!cachedPhotos?.length) return initialPhoto ? [initialPhoto] : [];
    if (route.params?.negativeFilm) return cachedPhotos.filter(p => negativeFilmName(p) === route.params.negativeFilm);
    if (route.params?.negativeOnly) return cachedPhotos.filter(p => p.negative_rel_path);
    if (route.params?.albumDateOrder) return orderAlbumPhotosByDate(cachedPhotos, route.params.albumDateOrder);
    return route.params?.reversed ? [...cachedPhotos].reverse() : cachedPhotos;
  });
  const [startIndex] = useState(() => {
    const byId = session.findIndex(p => p.id === initialPhoto?.id);
    return byId >= 0 ? byId : Math.max(0, Math.min(initialIndex, session.length - 1));
  });
  const [index, setIndex] = useState(startIndex);
  const photos = useMemo(() => {
    if (!cachedPhotos?.length) return session;
    const byId = new Map(cachedPhotos.map(p => [p.id, p]));
    return session.map(p => byId.get(p.id) ?? p);
  }, [session, cachedPhotos]);
  const summary = photos[index];
  const [details, setDetails] = useState<Record<string, any>>({});
  const [detailError, setDetailError] = useState<string | null>(null);
  const [detailAttempt, retryDetail] = useState(0);
  const detailsKey = route.params?.hydrateDetails && summary?.id != null
    ? JSON.stringify([baseUrl, getAuthRevision(), summary.id]) : null;
  const fullPhoto = detailsKey ? details[detailsKey] : undefined;
  const photo = useMemo(() => fullPhoto ? { ...summary, ...fullPhoto } : summary, [summary, fullPhoto]);
  const awaitingDetails = !!detailsKey && !fullPhoto;
  const detailId = summary?.id;
  useEffect(() => {
    if (!detailsKey || !awaitingDetails) return;
    let active = true;
    setDetailError(null);
    api.http.get(`/api/photos/single/${detailId}`)
      .then(record => {
        if (String(record?.id) !== String(detailId)) throw new Error('Photo details missing');
        if (active) setDetails(rows => ({ ...rows, [detailsKey]: record }));
      })
      .catch(() => { if (active) setDetailError(detailsKey); });
    return () => { active = false; };
  }, [detailsKey, detailId, awaitingDetails, detailAttempt]);
  const [loading, setLoading] = useState(!initialPhoto && !!photoId && !photosKey);
  const windowSize = useWindowDimensions();
  const [viewport, setViewport] = useState({ width: windowSize.width, height: windowSize.height });
  const [barsVisible, setBarsVisible] = useState(true);
  const pager = useMemo(() => Gesture.Native(), []);
  const wrapPager = useCallback((list: React.ReactElement) => <GestureDetector gesture={pager}>{list}</GestureDetector>, [pager]);
  const toggleBars = useCallback(() => setBarsVisible(v => !v), []);
  const closing = useRef(false);
  const close = useCallback(() => {
    if (closing.current || navigation.isFocused?.() === false) return;
    closing.current = true;
    navigation.goBack();
  }, [navigation]);
  const [viewMode, setViewMode] = useState(initialViewMode);
  const [tagModalVisible, setTagModalVisible] = useState(false);
  const [noteModalVisible, setNoteModalVisible] = useState(false);
  const [snack, setSnack] = useState({ visible: false, msg: '' });
  const [downloading, setDownloading] = useState(false);
  const [albumPickerVisible, setAlbumPickerVisible] = useState(false);
  const [exifSheetVisible, setExifSheetVisible] = useState(false);
  const [panel, setPanel] = useState<'more' | 'info' | null>(null);
  const [albumResult, setAlbumResult] = useState<{ id: any; albums: any[] } | null>(null);
  const albumsForPhoto = albumResult?.id === photo?.id ? albumResult?.albums ?? [] : [];
  const [busy, setBusy] = useState(false);
  const pendingLikes = useRef(new Set<string>());
  const [savingLikes, setSavingLikes] = useState<ReadonlySet<string>>(() => new Set());
  const photoRef = useRef(photo);
  photoRef.current = photo;
  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  const overlayRenderRef = useRef<{
    header: (() => React.ReactNode) | null;
    footer: (() => React.ReactNode) | null;
  }>({ header: null, footer: null });
  const HeaderComponent = useMemo(() => () => overlayRenderRef.current.header?.() ?? null, []);
  const FooterComponent = useMemo(() => () => overlayRenderRef.current.footer?.() ?? null, []);

  const isDigital = (photo?.source_type ?? route.params?.source_type) === 'digital';

  // Fetch photo data if only photoId was provided
  useEffect(() => {
    if (!initialPhoto && !photosKey && photoId && baseUrl) {
      let active = true;
      setLoading(true);
      api.http.get(`/api/photos/single/${photoId}`)
        .then((res) => { if (active) setSession([res]); })
        .catch(() => { if (active) setSnack({ visible: true, msg: t('photo.loadFailed') }); })
        .finally(() => { if (active) setLoading(false); });
      return () => { active = false; };
    }
  }, [initialPhoto, photosKey, photoId, baseUrl]);

  const token = getAuthToken();
  const images = useMemo(() => photos.map((p: any) => {
    const negative = viewMode === 'negative' && !!p.negative_rel_path;
    const uri = getPhotoUrl(baseUrl, p, negative ? 'negativeFull' : 'full') ?? '';
    return {
      id: p.id,
      variant: negative ? 'negative' : 'positive',
      uri,
      thumbUri: negative
        ? (p.negative_thumb_rel_path ? getPhotoUrl(baseUrl, p, 'negative') ?? undefined : undefined)
        : getPhotoUrl(baseUrl, p, 'thumb') ?? undefined,
      headers: token ? { Authorization: `Bearer ${token}` } : undefined,
    };
  }), [photos, baseUrl, viewMode, token]);

  const updateSession = (id: any, patch: Record<string, unknown>) => {
    if (detailsKey) setDetails(rows => rows[detailsKey] ? {
      ...rows, [detailsKey]: { ...rows[detailsKey], ...patch },
    } : rows);
    setSession(rows => rows.map(row => row.id === id ? { ...row, ...patch } : row));
  };
  const updatePhoto = (id: any, patch: Record<string, unknown>) => {
    updateSession(id, patch);
    const current = photosKey && getQueryData<any[]>(photosKey);
    if (current) setQueryData(photosKey, current.map((row: any) => row.id === id ? { ...row, ...patch } : row));
    if (isDigital && baseUrl) patchDigitalTimelinePhoto(baseUrl, id, patch);
  };

  const handleTagsSaved = (newTags: any) => {
    updatePhoto(photo.id, { tags: newTags });
    invalidateQueries('tags@');
  };

  const handleNoteSaved = async (newNote: any) => {
    try {
      await api.http.put(`/api/photos/${photo.id}`, { caption: newNote });
      updatePhoto(photo.id, { caption: newNote });
    } catch (e) {
      console.error('Failed saving note', (e as Error)?.message || e);
    }
  };

  const likeKey = JSON.stringify([baseUrl, getAuthRevision(), photo?.id]);
  const toggleLike = async () => {
    if (pendingLikes.current.has(likeKey)) return;
    pendingLikes.current.add(likeKey);
    setSavingLikes(new Set(pendingLikes.current));
    const next = isFavoritePhoto(photo) ? 0 : 1;
    const revision = getAuthRevision();
    try {
      await api.http.put(`/api/photos/${photo.id}`, { rating: next });
      if (getAuthRevision() !== revision) return;
      updateSession(photo.id, { rating: next });
      const digital = (photo.source_type ?? route.params?.source_type) === 'digital' || photosKey === `favorites@${baseUrl}#digital`;
      applyPhotoFavorite(baseUrl, digital ? 'digital' : 'film', photo, next, photosKey);
    } catch (e) {
      console.error('Failed toggling like', (e as Error)?.message || e);
    } finally {
      pendingLikes.current.delete(likeKey);
      if (mounted.current) setSavingLikes(new Set(pendingLikes.current));
    }
  };

  const isLiked = isFavoritePhoto(photo);

  // Digital: load albums containing this photo for the "所属相册" chips.
  useEffect(() => {
    if (!isDigital || !photo?.id || panel !== 'info') {
      return;
    }
    let cancelled = false;
    api.http.get('/api/albums', { photo_id: photo.id })
      .then((res: any) => {
        if (cancelled) return;
        const list: any[] = Array.isArray(res) ? res : (res?.data ?? []);
        setAlbumResult({ id: photo.id, albums: list });
      })
      .catch(() => { /* best-effort */ });
    return () => { cancelled = true; };
  }, [isDigital, photo?.id, panel]);


  const handlePickerSelect = async (albumId: number, album: AlbumPickerAlbum) => {
    const targetPhotoId = photo?.id;
    if (!targetPhotoId) return;
    setAlbumPickerVisible(false);
    setBusy(true);
    try {
      await api.http.post(`/api/albums/${albumId}/photos`, { photo_ids: [targetPhotoId] });
      invalidateQueries(`digitalAlbums@`);
      invalidateQueries(`digitalAlbumPhotos@${baseUrl}.${albumId}`);
      // Refresh chips so the newly-added album appears immediately — but only
      // if the user is still on the same photo (they may have swiped during
      // the POST).
      try {
        const res: any = await api.http.get('/api/albums', { photo_id: targetPhotoId });
        if (photoRef.current?.id === targetPhotoId) {
          const list: any[] = Array.isArray(res) ? res : (res?.data ?? []);
          setAlbumResult({ id: targetPhotoId, albums: list });
        }
      } catch { /* best-effort */ }
      if (mounted.current && photoRef.current?.id === targetPhotoId) {
        setSnack({ visible: true, msg: t('digital.photoView.addedToAlbum', { name: album?.title ?? '' }) });
      }
    } catch {
      /* surfaced via ApiErrorSnackbar */
    } finally {
      setBusy(false);
    }
  };

  const handleDeletePhoto = () => {
    if (!photo?.id) return;
    Alert.alert(
      t('digital.photoView.deleteConfirmTitle'),
      t('digital.photoView.deleteConfirmBody'),
      [
        { text: t('common.cancel'), style: 'cancel' },
        {
          text: t('common.delete'),
          style: 'destructive',
          onPress: async () => {
            if (!mounted.current || photoRef.current?.id !== photo.id) return;
            setBusy(true);
            try {
              await api.photos.delete(photo.id);
              invalidateQueries(overviewPhotoPrefix(baseUrl, 'digital'));
              invalidateQueries('favorites@');
              invalidateQueries(`digitalPhotos@`);
              invalidateQueries(`digitalPhotosAggregate@`);
              invalidateQueries(`digitalFacets@`);
              invalidateQueries(`digitalAlbumPhotos@`);
              invalidateQueries(`digitalAlbums@`);
              invalidateQueries(`geoPhotos@${baseUrl}#`);
              setSnack({ visible: true, msg: t('digital.photoView.movedToTrash') });
              if (mounted.current && photoRef.current?.id === photo.id) close();
            } catch {
              /* surfaced via ApiErrorSnackbar */
            } finally {
              setBusy(false);
            }
          },
        },
      ],
    );
  };

  const requestPermissionsIfNeeded = async () => {
    if (Platform.OS === 'android' || Platform.OS === 'ios') {
      const mediaPerm = await MediaLibrary.getPermissionsAsync();
      if (!mediaPerm.granted) {
        const req = await MediaLibrary.requestPermissionsAsync();
        if (!req.granted) throw new Error('MediaLibrary permission denied');
      }
    }
  };

  const downloadPhoto = async () => {
    if (downloading) return;
    setDownloading(true);
    try {
      const response = await fetch(`${baseUrl}/api/photos/${photo.id}/download-with-exif`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(getAuthToken() ? { Authorization: `Bearer ${getAuthToken()}` } : {}),
        },
      });

      if (!response.ok) {
        throw new Error(`Server error: ${response.status}`);
      }

      const blob = await response.blob();
      const fileName = getDownloadFilename(response.headers.get('content-disposition'),
        photo.original_filename || photo.filename || `photo_${photo.id}`, response.headers.get('content-type') || blob.type);
      const base64 = await new Promise<string>((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(String(reader.result).split(',')[1]);
        reader.onerror = () => reject(new Error(t('photo.processFailed')));
        reader.readAsDataURL(blob);
      });
      const tempDir = `${FileSystem.cacheDirectory}filmgallery-download-${Date.now()}-${Math.random().toString(36).slice(2)}/`;
      await FileSystem.makeDirectoryAsync(tempDir);
      try {
        const targetUri = tempDir + encodeURIComponent(fileName);
        await FileSystem.writeAsStringAsync(targetUri, base64, { encoding: 'base64' });
        await requestPermissionsIfNeeded();
        await MediaLibrary.saveToLibraryAsync(targetUri);
        setSnack({ visible: true, msg: t('photo.saved', { name: fileName }) });
      } finally {
        await FileSystem.deleteAsync(tempDir, { idempotent: true }).catch(() => {});
      }
    } catch (e) {
      setSnack({ visible: true, msg: (e as Error).message || t('photo.downloadError') });
    } finally {
      setDownloading(false);
    }
  };

  const chromeInsets = { paddingLeft: 8 + insets.left, paddingRight: 8 + insets.right };
  const header = () => (
    <View style={[styles.headerRow, chromeInsets, { paddingTop: insets.top }]}>
      <TouchableOpacity accessibilityRole="button" accessibilityLabel={t('common.back')} onPress={close} style={styles.iconButton}>
        <Icon name="chevron-left" size={27} color="#fff" />
      </TouchableOpacity>
      <Text style={styles.counter}>{String(index + 1).padStart(2, '0')} / {String(photos.length).padStart(2, '0')}</Text>
      <TouchableOpacity accessibilityRole="button" accessibilityLabel={t('tab.more')} disabled={awaitingDetails}
        accessibilityState={{ disabled: awaitingDetails }} onPress={() => setPanel('more')} style={styles.iconButton}>
        <Icon name="ellipsis" size={24} color={awaitingDetails ? '#aaa' : '#fff'} />
      </TouchableOpacity>
    </View>
  );

  const exifSummary = useMemo(() => {
    if (!photo) return '';
    const parts: string[] = [];
    const camera = photo.effective_camera !== undefined ? photo.effective_camera : photo.camera;
    if (camera) parts.push(camera);
    const lens = photo.effective_lens !== undefined ? photo.effective_lens : photo.lens;
    if (lens) parts.push(lens);
    if (photo.focal_length != null && photo.focal_length !== '') parts.push(`${photo.focal_length}mm`);
    if (photo.aperture != null && photo.aperture !== '') parts.push(`f/${photo.aperture}`);
    if (photo.shutter_speed) parts.push(`${photo.shutter_speed}s`);
    if (photo.iso != null && photo.iso !== '') parts.push(`ISO ${photo.iso}`);
    return parts.join(' · ');
  }, [photo]);

  const dateTakenText = useMemo(() => {
    const date = photoCaptureDate(photo);
    const d = parseLocalDate(date);
    if (!d) return '';
    return isDateOnlyString(date) ? d.toLocaleDateString() : d.toLocaleString();
  }, [photo]);

  const gpsText = useMemo(() => {
    if (photo?.latitude == null || photo?.longitude == null) return '';
    return `${Number(photo.latitude).toFixed(6)}, ${Number(photo.longitude).toFixed(6)}`;
  }, [photo?.latitude, photo?.longitude]);

  const footer = () => (
    <View style={[styles.toolbar, chromeInsets, { paddingBottom: Math.max(6, insets.bottom) }]}>
      {awaitingDetails ? <View style={styles.pendingDetails}>
        {detailError === detailsKey ? <TouchableOpacity accessibilityRole="button" onPress={() => retryDetail(n => n + 1)} style={styles.retryDetails}>
          <Icon name="refresh-cw" size={17} color="#fff" />
          <Text style={styles.toolLabel}>{t('photo.loadFailed')} · {t('common.retry')}</Text>
        </TouchableOpacity> : <ActivityIndicator accessibilityLabel={t('photo.loading')} size="small" color="#fff" />}
      </View> : <>
      <TouchableOpacity accessibilityRole="button" accessibilityLabel={t('photo.favorite')} disabled={savingLikes.has(likeKey)}
        accessibilityState={{ selected: isLiked, busy: savingLikes.has(likeKey), disabled: savingLikes.has(likeKey) }}
        onPress={toggleLike} style={styles.tool}>
        <Icon name="heart" size={23} color={isLiked ? '#efb979' : '#fff'} fill={isLiked ? '#efb979' : 'transparent'} />
        <Text style={[styles.toolLabel, isLiked && styles.activeLabel]}>{t('photo.favorite')}</Text>
      </TouchableOpacity>
      <TouchableOpacity accessibilityRole="button" accessibilityLabel={t('photo.info')} onPress={() => setPanel('info')} style={styles.tool}>
        <Icon name="info" size={23} color="#fff" />
        <Text style={styles.toolLabel}>{t('photo.info')}</Text>
      </TouchableOpacity>
      </>}
      <TouchableOpacity accessibilityRole="button" accessibilityLabel={t('photo.download')} accessibilityState={{ disabled: downloading, busy: downloading }}
        disabled={downloading} onPress={downloadPhoto} style={styles.tool}>
        {downloading ? <ActivityIndicator size="small" color="#fff" /> : <Icon name="download" size={23} color="#fff" />}
        <Text style={styles.toolLabel}>{t('photo.download')}</Text>
      </TouchableOpacity>
    </View>
  );

  function menuAction(label: string, icon: string, onPress: () => void, destructive = false) {
    const color = destructive ? '#ffa2a2' : '#f4eee7';
    return (
      <TouchableOpacity accessibilityRole="button" accessibilityLabel={label} style={styles.menuRow}
        onPress={() => { setPanel(null); onPress(); }}>
        <Icon name={icon} size={21} color={color} />
        <Text style={[styles.menuText, { color }]}>{label}</Text>
      </TouchableOpacity>
    );
  }

  if (loading) {
    return (
      <View style={[styles.container, styles.center]}>
        <ActivityIndicator size="large" color={colors.primary} />
        <Text style={{ marginTop: 16, color: colors.textSecondary }}>{t('photo.loading')}</Text>
      </View>
    );
  }

  if (!photo) {
    return (
      <View style={[styles.container, styles.center]}>
        <Icon name="alert" size={48} color={colors.error} />
        <Text style={{ marginTop: 16, color: colors.textSecondary }}>{t('photo.notFound')}</Text>
      </View>
    );
  }

  overlayRenderRef.current = { header: barsVisible ? header : null, footer: barsVisible ? footer : null };

  return (
    <View style={styles.container} onLayout={({ nativeEvent: { layout: { width, height } } }) => {
      if (width && height) setViewport(prev => prev.width === width && prev.height === height ? prev : { width, height });
    }}>
      <PagerGestureContext.Provider value={pager}>
        <ImageView
          images={images}
          imageIndex={startIndex}
          visible={true}
          keyExtractor={(item: any) => `${item.id}-${item.variant}`}
          embedded
          viewport={viewport}
          PageComponent={PhotoGesturePage}
          wrapPager={wrapPager}
          onSingleTap={toggleBars}
          onRequestClose={close}
          onImageIndexChange={(i) => {
            if (photos[i]) setIndex(i);
          }}
          swipeToCloseEnabled={true}
          doubleTapToZoomEnabled={true}
          backgroundColor="black"
          HeaderComponent={HeaderComponent}
          FooterComponent={FooterComponent}
        />
      </PagerGestureContext.Provider>

      {panel && (
        <Modal visible onDismiss={() => setPanel(null)} overlayAccessibilityLabel={t('common.close')}
          style={styles.sheetAnchor}
          contentContainerStyle={[styles.sheet, chromeInsets, { maxHeight: Math.max(120, viewport.height - insets.top - insets.bottom - 56) }]}>
          <View style={styles.sheetHeader}>
            <Text accessibilityRole="header" style={styles.sheetTitle}>{t(panel === 'more' ? 'tab.more' : 'photo.info')}</Text>
            <TouchableOpacity accessibilityRole="button" accessibilityLabel={t('common.close')}
              onPress={() => setPanel(null)} style={styles.iconButton}>
              <Icon name="x" size={22} color="#fff" />
            </TouchableOpacity>
          </View>
          <ScrollView keyboardShouldPersistTaps="handled" contentContainerStyle={styles.sheetBody}>
            {panel === 'more' ? (
              <>
                {!isDigital && !!photo.negative_rel_path && menuAction(
                  t(viewMode === 'negative' ? 'photo.showPositive' : 'photo.showNegative'),
                  viewMode === 'negative' ? 'palette' : 'contrast',
                  () => setViewMode(viewMode === 'negative' ? 'positive' : 'negative'),
                )}
                {isDigital && menuAction(t('digital.photoView.addToAlbum'), 'folder-plus', () => setAlbumPickerVisible(true))}
                {menuAction(t('photo.editNote'), 'file-text', () => setNoteModalVisible(true))}
                {menuAction(t('photo.editTags'), 'tags', () => setTagModalVisible(true))}
                {isDigital && menuAction(t('digital.photoView.deletePhoto'), 'trash-2', handleDeletePhoto, true)}
              </>
            ) : (
              <>
                {photo.caption ? <Text style={styles.infoText}>{photo.caption}</Text> : null}
                {photo.tags?.length > 0 && <Text style={styles.tags}>{photo.tags.map((tag: any) => '#' + (tag?.name ?? tag)).join('   ')}</Text>}
                {exifSummary ? <Text style={styles.infoText}>{exifSummary}</Text> : null}
                {dateTakenText ? <Text style={styles.infoText}>{dateTakenText}</Text> : null}
                {gpsText ? <Text style={styles.infoText}>GPS · {gpsText}</Text> : null}
                {photo.filename ? <Text style={styles.infoText}>{photo.filename}</Text> : null}
                {albumsForPhoto.length > 0 && <Text style={styles.tags}>{t('digital.albumsInTitle')}</Text>}
                {albumsForPhoto.map(album => (
                  <TouchableOpacity key={album.id} accessibilityRole="button" accessibilityLabel={album.title} style={styles.menuRow} onPress={() => {
                    setPanel(null);
                    navigation.push('DigitalAlbumDetail', { id: album.id, title: album.title });
                  }}>
                    <Icon name="folder" size={18} color="#efb979" />
                    <Text style={styles.menuText}>{album.title}</Text>
                  </TouchableOpacity>
                ))}
                {menuAction(t('digital.photoView.viewExif'), 'info', () => setExifSheetVisible(true))}
              </>
            )}
          </ScrollView>
        </Modal>
      )}

      <TagEditModal
        visible={tagModalVisible}
        onDismiss={() => setTagModalVisible(false)}
        photo={photo}
        onSave={handleTagsSaved}
      />

      <NoteEditModal
        visible={noteModalVisible}
        initialValue={photo.caption || ''}
        onCancel={() => setNoteModalVisible(false)}
        onSave={(val) => { setNoteModalVisible(false); handleNoteSaved(val); }}
      />
      <AlbumPickerSheet
        visible={albumPickerVisible}
        onDismiss={() => setAlbumPickerVisible(false)}
        onSelect={handlePickerSelect}
      />
      <ExifSheet
        visible={exifSheetVisible}
        onDismiss={() => setExifSheetVisible(false)}
        photo={photo}
      />
      <Snackbar
        visible={snack.visible}
        onDismiss={() => setSnack({ visible: false, msg: '' })}
        duration={3000}
      >{snack.msg}</Snackbar>
      {busy && (
        <View style={styles.busyOverlay} pointerEvents="auto" onStartShouldSetResponder={() => true}>
          <ActivityIndicator size="large" color={colors.primary} />
        </View>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  container: {
    flex: 1,
    backgroundColor: '#000',
  },
  center: {
    justifyContent: 'center',
    alignItems: 'center',
  },
  headerRow: {
    flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center',
    backgroundColor: 'rgba(0,0,0,0.72)',
  },
  iconButton: { width: 48, height: 48, alignItems: 'center', justifyContent: 'center' },
  counter: { color: '#fff', fontSize: 15, fontVariant: ['tabular-nums'], letterSpacing: 0.7 },
  toolbar: {
    flexDirection: 'row', alignItems: 'stretch', justifyContent: 'space-around',
    backgroundColor: 'rgba(0,0,0,0.76)', paddingTop: 4,
  },
  tool: { flex: 1, minHeight: 54, alignItems: 'center', justifyContent: 'center', gap: 4 },
  pendingDetails: { flex: 2, alignItems: 'center', justifyContent: 'center' },
  retryDetails: { minHeight: 48, justifyContent: 'center', alignItems: 'center', paddingHorizontal: 8, gap: 4 },
  toolLabel: { color: '#fff', textAlign: 'center', fontSize: 12 },
  activeLabel: { color: '#efb979' },
  sheetAnchor: { justifyContent: 'flex-end' },
  sheet: {
    borderTopLeftRadius: 18, borderTopRightRadius: 18, backgroundColor: '#211f1d',
    overflow: 'hidden', paddingBottom: 8,
  },
  sheetHeader: { paddingLeft: 12, flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' },
  sheetTitle: { fontSize: 18, fontWeight: '600', color: '#faf7f3' },
  sheetBody: { paddingHorizontal: 12, paddingBottom: 4 },
  menuRow: { flexDirection: 'row', alignItems: 'center', minHeight: 48, gap: 12, paddingVertical: 8 },
  menuText: { flexShrink: 1, color: '#f4eee7', fontSize: 15 },
  infoText: { fontSize: 15, color: '#f4eee7', paddingVertical: 5 },
  tags: { fontSize: 13, color: '#efb979', paddingVertical: 6 },
  busyOverlay: {
    ...StyleSheet.absoluteFillObject,
    backgroundColor: 'rgba(0,0,0,0.35)',
    alignItems: 'center',
    justifyContent: 'center',
  },
});
