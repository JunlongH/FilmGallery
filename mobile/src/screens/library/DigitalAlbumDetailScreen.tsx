// DigitalAlbumDetailScreen — photos in a digital album.
//
// NOTE: server-side GET /api/albums/:id/photos ignores pagination params (the
// prepared statement doesn't read req.query), so it returns ALL photos of the
// album in one shot. We therefore fetch once into `digitalAlbumPhotos@...` and
// let the FlatList windowize rendering (initialNumToRender / maxToRenderPerBatch
// / windowSize are set inside DigitalPhotoGrid).

import React, { useCallback, useContext, useLayoutEffect, useMemo, useState } from 'react';
import { orderAlbumPhotosByDate } from '@filmgallery/shared/albumPhotoOrder';
import {
  View,
  Text,
  StyleSheet,
  TouchableOpacity,
  ActivityIndicator,
  ScrollView,
  Platform,
} from 'react-native';
import {
  useTheme,
  Modal,
  Snackbar,
  IconButton,
  Menu,
  Button,
} from 'react-native-paper';
import { useNavigation, useRoute } from '@react-navigation/native';
import { ApiContext } from '../../context/ApiContext';
import { api } from '../../api/client';
import { useApiQuery } from '../../hooks/useApiQuery';
import { getQueryData, invalidateQueries, setQueryData } from '../../api/queryCache';
import { useT } from '../../i18n';
import { Icon } from '../../components/ui';
import CachedImage from '../../components/CachedImage';
import DigitalPhotoGrid, { type DigitalPhoto } from '../../components/digital/DigitalPhotoGrid';
import AlbumPickerSheet from '../../components/digital/AlbumPickerSheet';
import CreateAlbumModal, {
  type AlbumRow,
} from '../../components/library/CreateAlbumModal';
import { computeAncestorChain } from '../../components/library/parentTree';
import { useGalleryPalette } from '../../theme/gallery';
import { buildUploadUrl } from '../../utils/urlHelper';

const sortLabels = {
  desc: 'digital.albumNewestFirst',
  asc: 'digital.albumOldestFirst',
  manual: 'digital.albumManualOrder',
  manualReverse: 'digital.albumManualReverse',
} as const;
type SortOrder = keyof typeof sortLabels;
const dateOrders: SortOrder[] = ['desc', 'asc'];
const leafOrders: SortOrder[] = [...dateOrders, 'manual', 'manualReverse'];

export default function DigitalAlbumDetailScreen() {
  const theme = useTheme();
  const palette = useGalleryPalette();
  const navigation = useNavigation<any>();
  const route = useRoute<any>();
  const { baseUrl } = useContext(ApiContext);
  const t = useT();

  const albumId: number = route.params?.id;
  const routeTitle: string | undefined = route.params?.title;

  const albumKey = baseUrl ? `digitalAlbum@${baseUrl}.${albumId}` : null;
  const albumsKey = baseUrl ? `digitalAlbums@${baseUrl}` : null;

  const albumQuery = useApiQuery<AlbumRow>(
    albumKey,
    () => api.http.get(`/api/albums/${albumId}`),
  );
  const albumsQuery = useApiQuery<AlbumRow[]>(
    albumsKey,
    () => api.http.get('/api/albums', { include_deleted: false }),
  );

  const [sortOrder, setSortOrder] = useState<SortOrder>('desc');
  const [sortMenuOpen, setSortMenuOpen] = useState(false);

  const children = useMemo(
    () => (albumsQuery.data ?? []).filter(
      (a) => a.parent_id != null && Number(a.parent_id) === Number(albumId),
    ),
    [albumsQuery.data, albumId],
  );

  const hasChildren = children.length > 0;
  const photosKey = baseUrl
    ? `digitalAlbumPhotos@${baseUrl}.${albumId}${hasChildren ? '.recursive' : ''}`
    : null;

  const photosQuery = useApiQuery<DigitalPhoto[]>(
    photosKey,
    () =>
      api.http.get(
        `/api/albums/${albumId}/photos${hasChildren ? '?recursive=1' : ''}`,
      ),
  );

  const order = hasChildren && !dateOrders.includes(sortOrder) ? 'desc' : sortOrder;
  const dateOrder = order === 'desc' || order === 'asc' ? order : undefined;
  const reversed = order === 'manualReverse';
  const photos = useMemo(() => {
    const base = photosQuery.data ?? [];
    if (dateOrder) return orderAlbumPhotosByDate(base, dateOrder);
    return reversed ? [...base].reverse() : base;
  }, [photosQuery.data, dateOrder, reversed]);

  const breadcrumb = useMemo(
    () => computeAncestorChain(albumsQuery.data ?? [], albumId),
    [albumsQuery.data, albumId],
  );

  const openChild = useCallback(
    (album: AlbumRow) => {
      navigation.push('DigitalAlbumDetail', { id: album.id, title: album.title });
    },
    [navigation],
  );

  const [activePhoto, setActivePhoto] = useState<DigitalPhoto | null>(null);
  const [pickerVisible, setPickerVisible] = useState(false);
  const [snack, setSnack] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [createOpen, setCreateOpen] = useState(false);
  const [newTitle, setNewTitle] = useState('');
  const [newParentId, setNewParentId] = useState<number | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [albumActionsOpen, setAlbumActionsOpen] = useState(false);

  const headerTitle = albumQuery.data?.title || routeTitle || t('digital.albumDetailTitle');
  const parentPath = [t('tab.albums'), ...breadcrumb.slice(0, -1).map(album => album.title)].join(' / ');
  const photoCount = photos.length;
  const importPhotos = () => {
    setAlbumActionsOpen(false);
    navigation.navigate('DigitalImport', { albumId, albumTitle: headerTitle });
  };

  const handleCreateSubAlbum = useCallback(async () => {
    const title = newTitle.trim();
    if (!title || submitting) return;
    setSubmitting(true);
    try {
      const payload: { title: string; parent_id?: number } = { title };
      if (newParentId != null) payload.parent_id = newParentId;
      await api.http.post('/api/albums', payload);
      invalidateQueries(`digitalAlbums@`);
      setCreateOpen(false);
      setNewTitle('');
      setNewParentId(null);
    } catch {
      /* surfaced via ApiErrorSnackbar */
    } finally {
      setSubmitting(false);
    }
  }, [newTitle, submitting, newParentId]);

  useLayoutEffect(() => {
    navigation.setOptions({
      title: parentPath,
      headerTitleAlign: 'left',
      headerTintColor: palette.text,
      headerShadowVisible: false,
      headerStyle: { backgroundColor: palette.background },
      headerTitleStyle: { color: palette.secondary, fontSize: 16, fontWeight: '400' },
      headerRight: () => (
        <IconButton icon="dots-horizontal" iconColor={palette.text} size={24}
          accessibilityLabel={t('tab.more')} onPress={() => setAlbumActionsOpen(true)} />
      ),
    });
  }, [navigation, parentPath, palette, t]);

  const onPhotoPress = useCallback(
    (photo: DigitalPhoto, index: number) => {
      navigation.navigate('PhotoView', {
        photo,
        photosKey,
        initialIndex: index,
        albumDateOrder: dateOrder,
        reversed,
        viewMode: 'positive',
        source_type: 'digital',
      });
    },
    [navigation, photosKey, dateOrder, reversed],
  );

  const onPhotoLongPress = useCallback((photo: DigitalPhoto) => {
    setActivePhoto(photo);
  }, []);

  const closeAction = useCallback(() => setActivePhoto(null), []);

  const handleAddToAlbum = useCallback(() => {
    setPickerVisible(true);
  }, []);

  const handlePickerSelect = useCallback(
    async (targetId: number) => {
      const photo = activePhoto;
      if (!photo) return;
      setPickerVisible(false);
      setBusy(true);
      try {
        await api.http.post(`/api/albums/${targetId}/photos`, { photo_ids: [photo.id] });
        invalidateQueries(`digitalAlbums@`);
        if (targetId !== albumId) {
          invalidateQueries(`digitalAlbumPhotos@${baseUrl}.${targetId}`);
        }
        setSnack(t('digital.addedToAlbum'));
      } catch {
        /* surfaced via ApiErrorSnackbar */
      } finally {
        setBusy(false);
        setActivePhoto(null);
      }
    },
    [activePhoto, albumId, baseUrl, t],
  );

  const handleRemoveFromAlbum = useCallback(async () => {
    const photo = activePhoto;
    if (!photo) return;
    setActivePhoto(null);
    setBusy(true);
    try {
      await api.http.delete(`/api/albums/${albumId}/photos/${photo.id}`);
      if (photosKey) {
        const current = getQueryData<DigitalPhoto[]>(photosKey) ?? [];
        setQueryData<DigitalPhoto[]>(
          photosKey,
          current.filter((p) => p.id !== photo.id),
        );
      }
      invalidateQueries(`digitalAlbums@`);
      invalidateQueries(`digitalAlbum@${baseUrl}.${albumId}`);
      setSnack(t('digital.removedFromAlbum'));
    } catch {
      /* surfaced via ApiErrorSnackbar */
    } finally {
      setBusy(false);
    }
  }, [activePhoto, albumId, baseUrl, photosKey, t]);

  const handleSetCover = useCallback(async () => {
    const photo = activePhoto;
    if (!photo) return;
    setActivePhoto(null);
    setBusy(true);
    try {
      await api.http.post(`/api/albums/${albumId}/cover`, { photo_id: photo.id });
      invalidateQueries(`digitalAlbums@`);
      invalidateQueries(`digitalAlbum@${baseUrl}.${albumId}`);
      setSnack(t('digital.coverSet'));
    } catch {
      /* surfaced via ApiErrorSnackbar */
    } finally {
      setBusy(false);
    }
  }, [activePhoto, albumId, baseUrl, t]);

  const header = (
    <View style={styles.header}>
      <Text accessibilityRole="header" style={[styles.albumTitle, { color: palette.text }]} numberOfLines={2}>
        {headerTitle}
      </Text>
      {hasChildren && (
        <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={styles.subAlbumsList}>
          {children.map(child => {
            const cover = child.cover_thumb ? buildUploadUrl(child.cover_thumb, baseUrl) : null;
            return (
              <TouchableOpacity key={child.id} accessibilityRole="button" accessibilityLabel={child.title}
                style={styles.subAlbumCard} onPress={() => openChild(child)}>
                <View style={[styles.subAlbumCover, { backgroundColor: palette.mutedSurface }]}>
                  {cover ? <CachedImage uri={cover} style={StyleSheet.absoluteFill} contentFit="cover" />
                    : <Icon name="folder" size={19} color={palette.secondary} />}
                </View>
                <Text style={[styles.subAlbumTitle, { color: palette.text }]} numberOfLines={1}>{child.title}</Text>
                <Icon name="chevron-right" size={15} color={palette.secondary} />
              </TouchableOpacity>
            );
          })}
        </ScrollView>
      )}
      <View style={[styles.albumMetaRow, { borderTopColor: palette.border }]}>
        <Text style={[styles.albumMeta, { color: palette.secondary }]}>
          {t('digital.albumPhotosCount', { count: photoCount })}
        </Text>
        <Menu
          visible={sortMenuOpen}
          onDismiss={() => setSortMenuOpen(false)}
          anchorPosition="bottom"
          contentStyle={{ backgroundColor: palette.surface }}
          anchor={(
            <TouchableOpacity accessibilityRole="button" accessibilityLabel={t(sortLabels[order])}
              accessibilityState={{ expanded: sortMenuOpen }} onPress={() => setSortMenuOpen(true)} style={styles.sortButton}>
              <Text style={{ color: palette.text }}>
                {t(dateOrder ? 'digital.exif.dateTaken' : 'digital.albumManualOrder')}
              </Text>
              <Icon name={order === 'desc' || reversed ? 'arrow-down' : 'arrow-up'} size={16} color={palette.text} />
            </TouchableOpacity>
          )}
        >
          {(hasChildren ? dateOrders : leafOrders).map(option => (
            <Menu.Item
              key={option}
              title={t(sortLabels[option])}
              trailingIcon={option === order ? 'check' : undefined}
              accessibilityState={{ selected: option === order }}
              onPress={() => { setSortOrder(option); setSortMenuOpen(false); }}
            />
          ))}
        </Menu>
      </View>
    </View>
  );

  const refresh = () => {
    albumsQuery.refresh();
    albumQuery.refresh();
    photosQuery.refresh();
  };
  const empty = (
    <View style={styles.empty}>
      {baseUrl && photosQuery.loading ? <ActivityIndicator color={palette.accent} /> : (
        <>
          <Icon name="image" size={36} color={palette.secondary} />
          <Text style={[styles.emptyTitle, { color: palette.text }]}>
            {t(photosQuery.error || !baseUrl ? 'digital.albumsLoadFailed' : 'overview.emptyTitle')}
          </Text>
          {photosQuery.error || !baseUrl
            ? <Button textColor={palette.accent} onPress={refresh}>{t('common.retry')}</Button>
            : <Button textColor={palette.accent} onPress={importPhotos}>{t('digital.import.title')}</Button>}
        </>
      )}
    </View>
  );

  return (
    <View style={[styles.container, { backgroundColor: palette.background }]}>
      <DigitalPhotoGrid
        photos={photos}
        baseUrl={baseUrl}
        onPhotoPress={onPhotoPress}
        onPhotoLongPress={onPhotoLongPress}
        refreshing={photosQuery.refreshing || albumsQuery.refreshing || albumQuery.refreshing}
        onRefresh={refresh}
        ListHeaderComponent={header}
        ListEmptyComponent={empty}
      />

      <Modal visible={albumActionsOpen} onDismiss={() => setAlbumActionsOpen(false)}
        contentContainerStyle={[styles.actionSheet, { backgroundColor: palette.surface }]}>
        <ActionButton icon="upload" label={t('digital.import.title')} onPress={importPhotos} />
        <ActionButton icon="folder-plus" label={t('digital.newSubAlbum')} onPress={() => {
          setAlbumActionsOpen(false);
          setNewParentId(albumId);
          setCreateOpen(true);
        }} />
        <ActionButton label={t('common.cancel')} onPress={() => setAlbumActionsOpen(false)} />
      </Modal>

      <Modal
        visible={!!activePhoto}
        onDismiss={closeAction}
        contentContainerStyle={[styles.actionSheet, { backgroundColor: palette.surface }]}
      >
        <Text style={[styles.actionTitle, { color: palette.text }]}>
          {t('digital.photoActions')}
        </Text>
        <ActionButton
          label={t('digital.addToAlbum')}
          icon="folder-plus"
          onPress={handleAddToAlbum}
        />
        <ActionButton
          label={t('digital.setCover')}
          icon="image"
          onPress={handleSetCover}
        />
        {!hasChildren && (
          <ActionButton
            label={t('digital.removeFromAlbum')}
            icon="trash-2"
            destructive
            onPress={handleRemoveFromAlbum}
          />
        )}
        <View style={[styles.actionDivider, { backgroundColor: palette.border }]} />
        <ActionButton label={t('common.cancel')} onPress={closeAction} />
      </Modal>

      <AlbumPickerSheet
        visible={pickerVisible}
        onDismiss={() => {
          setPickerVisible(false);
          setActivePhoto(null);
        }}
        onSelect={handlePickerSelect}
        excludeAlbumId={albumId}
      />

      <CreateAlbumModal
        visible={createOpen}
        onDismiss={() => {
          setCreateOpen(false);
          setNewTitle('');
          setNewParentId(null);
        }}
        albums={albumsQuery.data ?? []}
        title={newTitle}
        onTitleChange={setNewTitle}
        parentId={newParentId}
        onParentChange={setNewParentId}
        submitting={submitting}
        onSubmit={handleCreateSubAlbum}
        initialParentId={albumId}
      />

      <Snackbar
        visible={!!snack}
        onDismiss={() => setSnack(null)}
        duration={2000}
        style={{ backgroundColor: theme.colors.secondaryContainer }}
      >
        {snack ?? ''}
      </Snackbar>

      {busy && (
        <View style={styles.busyOverlay}>
          <ActivityIndicator size="large" color={palette.accent} />
        </View>
      )}
    </View>
  );
}

interface ActionButtonProps {
  label: string;
  icon?: string;
  onPress: () => void;
  destructive?: boolean;
}

function ActionButton({ label, icon, onPress, destructive }: ActionButtonProps) {
  const theme = useTheme();
  const palette = useGalleryPalette();
  const color = destructive ? theme.colors.error : palette.text;
  return (
    <TouchableOpacity
      onPress={onPress}
      accessibilityRole="button"
      style={styles.actionBtn}
    >
      {icon ? <Icon name={icon} size={20} color={color} /> : <View style={{ width: 20 }} />}
      <Text style={[styles.actionBtnText, { color }]}>{label}</Text>
    </TouchableOpacity>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1 },
  header: { paddingHorizontal: 16, paddingTop: 2 },
  albumTitle: {
    fontSize: 29,
    fontFamily: Platform.select({ ios: 'Georgia', android: 'serif' }),
    marginBottom: 10,
  },
  albumMeta: { fontSize: 14, flexShrink: 1 },
  albumMetaRow: {
    minHeight: 48,
    borderTopWidth: StyleSheet.hairlineWidth,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8,
  },
  sortButton: { minHeight: 48, flexDirection: 'row', gap: 5, alignItems: 'center', paddingLeft: 6 },
  subAlbumsList: { gap: 12, paddingBottom: 9 },
  subAlbumCard: { maxWidth: 166, minHeight: 48, flexDirection: 'row', gap: 7, alignItems: 'center' },
  subAlbumCover: {
    width: 44, height: 39, borderRadius: 4, overflow: 'hidden',
    justifyContent: 'center', alignItems: 'center',
  },
  subAlbumTitle: { flexShrink: 1, fontSize: 15, fontWeight: '500' },
  empty: {
    alignItems: 'center',
    justifyContent: 'center',
    paddingVertical: 60,
    paddingHorizontal: 24,
  },
  emptyTitle: {
    fontSize: 16,
    fontWeight: '600',
    marginTop: 12,
  },
  actionSheet: {
    margin: 24,
    borderRadius: 14,
    paddingVertical: 8,
  },
  actionTitle: {
    fontSize: 13,
    fontWeight: '600',
    textAlign: 'center',
    paddingVertical: 10,
    paddingHorizontal: 16,
    textTransform: 'uppercase',
    opacity: 0.7,
  },
  actionBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 14,
    paddingVertical: 14,
    paddingHorizontal: 20,
  },
  actionBtnText: {
    fontSize: 15,
    fontWeight: '500',
  },
  actionDivider: {
    height: StyleSheet.hairlineWidth,
    marginVertical: 4,
  },
  busyOverlay: {
    ...StyleSheet.absoluteFillObject,
    backgroundColor: 'rgba(0,0,0,0.25)',
    alignItems: 'center',
    justifyContent: 'center',
  },
});
