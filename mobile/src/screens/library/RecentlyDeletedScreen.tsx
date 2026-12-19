import React, { useCallback, useContext, useRef, useState } from 'react';
import { ActivityIndicator, FlatList, StyleSheet, TouchableOpacity, View } from 'react-native';
import { Button, Text, useTheme } from 'react-native-paper';
import { useFocusEffect } from '@react-navigation/native';
import { ApiContext } from '../../context/ApiContext';
import { useAppMode } from '../../context/AppModeContext';
import { getAuthRevision, getAuthToken, getDeletedPhotos, restorePhotos } from '../../api/client';
import CachedImage from '../../components/CachedImage';
import { getPhotoUrl } from '../../utils/urls';
import { Icon } from '../../components/ui';
import { invalidateQueries } from '../../api/queryCache';
import { overviewPhotoPrefix } from '../../api/stats';
import { useT } from '../../i18n';

const PAGE_SIZE = 40;
type Photo = { id: number | string; deleted_at?: string; positive_thumb_rel_path?: string; thumb_rel_path?: string; negative_thumb_rel_path?: string; negative_rel_path?: string; positive_rel_path?: string; full_rel_path?: string; filename?: string; roll_id?: number | string; [key: string]: any };

function photoRows(response: any): Photo[] {
  if (Array.isArray(response)) return response;
  if (Array.isArray(response?.data)) return response.data;
  if (Array.isArray(response?.photos)) return response.photos;
  return [];
}

function invalidateRestoredPhotos(baseUrl: string, mode: 'digital' | 'film') {
  const scope = `${baseUrl}#${mode}`;
  invalidateQueries(overviewPhotoPrefix(baseUrl, mode));
  invalidateQueries(`favorites@${scope}`);
  invalidateQueries(key => key === `tags@${scope}` || (key.startsWith('tagPhotos:') && key.slice(key.indexOf('@') + 1) === scope));
  if (mode === 'film') {
    invalidateQueries(key => key === `negatives@${baseUrl}` || (key.startsWith('rollPhotos:') && key.slice(key.indexOf('@') + 1) === baseUrl));
    return;
  }
  invalidateQueries(`digitalPhotos@${baseUrl}?`);
  const albumPhotos = `digitalAlbumPhotos@${baseUrl}`;
  invalidateQueries(key =>
    key === `digitalFacets@${baseUrl}` || key === `digitalAlbums@${baseUrl}`
    || key.replace(/\.\d+(?:\.recursive)?$/, '') === albumPhotos
  );
}

export default function RecentlyDeletedScreen({ route }: any) {
  const { baseUrl } = useContext(ApiContext);
  const { mode: appMode } = useAppMode();
  const mode = route?.params?.mode || appMode;
  const scope = JSON.stringify([baseUrl, mode, getAuthToken()]);
  return <TrashGrid key={scope} baseUrl={baseUrl} mode={mode} />;
}

function TrashGrid({ baseUrl, mode }: { baseUrl: string; mode: 'film' | 'digital' }) {
  const theme = useTheme();
  const t = useT();
  const [photos, setPhotos] = useState<Photo[]>([]);
  const cursor = useRef({ page: 0, hasMore: true });
  const [retry, setRetry] = useState<'refresh' | 'more' | null>(null);
  const [selected, setSelected] = useState<Array<number | string>>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [statusIsError, setStatusIsError] = useState(false);
  const active = useRef<symbol | null>(null);
  const beginRequest = useCallback(() => {
    if (active.current) return null;
    const request = Symbol();
    active.current = request;
    const token = getAuthToken();
    setBusy(true);
    setError('');
    setStatusIsError(false);
    const isCurrent = () => active.current === request && getAuthToken() === token;
    return { isCurrent, finish() {
      if (isCurrent()) {
        active.current = null;
        setBusy(false);
      }
    } };
  }, []);

  const loadRows = useCallback(async (kind: 'refresh' | 'more', isCurrent: () => boolean) => {
    const first = kind === 'refresh' ? 1 : cursor.current.page + 1;
    const last = kind === 'refresh' ? Math.max(1, cursor.current.page) : first;
    const fetched = new Map<string, Photo>();
    let page = first;
    let hasMore = false;
    for (; page <= last; page += 1) {
      const response: any = await getDeletedPhotos(mode, page, PAGE_SIZE);
      if (!isCurrent()) return;
      const rows = photoRows(response);
      const deleted = rows.filter(photo => !!photo.deleted_at);
      if (rows.length && !deleted.length) throw new Error(t('trash.unsupported'));
      for (const photo of deleted) fetched.set(String(photo.id), photo);
      hasMore = deleted.length > 0 && (typeof response?.hasMore === 'boolean' ? response.hasMore : rows.length >= PAGE_SIZE);
      if (!hasMore || page === last) break;
    }
    cursor.current = { page, hasMore };
    if (kind === 'refresh') {
      setPhotos([...fetched.values()]);
      setSelected(current => current.filter(id => fetched.has(String(id))));
    } else {
      setPhotos(current => {
        const existing = new Set(current.map(photo => String(photo.id)));
        return [...current, ...[...fetched.values()].filter(photo => !existing.has(String(photo.id)))];
      });
    }
    setRetry(null);
  }, [mode, t]);

  const load = useCallback(async (kind: 'refresh' | 'more') => {
    if (kind === 'more' && (!cursor.current.page || !cursor.current.hasMore)) return;
    const request = beginRequest();
    if (!request) return;
    try {
      await loadRows(kind, request.isCurrent);
    } catch (err: any) {
      if (request.isCurrent()) {
        setError(err?.message || t('trash.loadFailed'));
        setStatusIsError(true);
        setRetry(kind);
      }
    } finally {
      request.finish();
    }
  }, [beginRequest, loadRows, t]);

  useFocusEffect(useCallback(() => {
    void load('refresh');
    return () => { active.current = null; };
  }, [load]));

  const toggle = (id: number | string) => setSelected((items) =>
    items.some((item) => String(item) === String(id))
      ? items.filter((item) => String(item) !== String(id))
      : [...items, id],
  );

  const restore = async (ids: Array<number | string>) => {
    if (!ids.length) return;
    const request = beginRequest();
    if (!request) return;
    const { isCurrent } = request;
    const authRevision = getAuthRevision();
    try {
      const result: any = await restorePhotos(ids);
      if (getAuthRevision() !== authRevision) return;
      const resultGroups = [result?.restored_ids, result?.already_active_ids, result?.unavailable_ids];
      const validIds = resultGroups.every((group) => Array.isArray(group) && group.every((id) => typeof id === 'string' || typeof id === 'number'));
      const requested = new Set(ids.map(String));
      const allResults: string[] = validIds ? resultGroups.flat().map(String) : [];
      if (result?.ok !== true || !validIds || allResults.length !== requested.size || new Set(allResults).size !== requested.size || allResults.some((id) => !requested.has(id))) {
        throw new Error(t('trash.incomplete'));
      }
      invalidateRestoredPhotos(baseUrl, mode);
      if (!isCurrent()) return;
      const restored = new Set<string>([...(result?.restored_ids || []), ...(result?.already_active_ids || [])].map(String));
      const unavailable = new Set<string>((result?.unavailable_ids || []).map(String));
      const unavailableIds = ids.filter((id) => unavailable.has(String(id)));
      const applyRestoreSelection = () => setSelected(current => [...current.filter(id => !requested.has(String(id))), ...unavailableIds]);
      try {
        await loadRows('refresh', isCurrent);
      } catch {
        if (!isCurrent()) return;
        applyRestoreSelection();
        setPhotos(current => current.filter(photo => !restored.has(String(photo.id))));
        setRetry('refresh');
        setError(t('trash.refreshFailed'));
        setStatusIsError(true);
        return;
      }
      if (!isCurrent()) return;
      applyRestoreSelection();
      const unavailableCount = unavailableIds.length;
      setError(t('trash.result', { restored: result.restored_ids.length, active: result.already_active_ids.length, unavailable: unavailableCount }));
      setStatusIsError(unavailableCount > 0);
    } catch (err: any) {
      if (isCurrent()) {
        setError(err?.message || t('trash.restoreFailed'));
        setStatusIsError(true);
      }
    } finally {
      request.finish();
    }
  };

  const renderPhoto = ({ item }: { item: Photo }) => {
    const isSelected = selected.some((id) => String(id) === String(item.id));
    const name = item.original_filename || item.filename || t('trash.photoFallback', { id: item.id });
    return <View style={styles.tile} testID={`trash-photo-${item.id}`}>
      <TouchableOpacity onPress={() => toggle(item.id)} style={[styles.thumbnail, { backgroundColor: theme.colors.surfaceVariant }]} accessibilityRole="checkbox" accessibilityState={{ checked: isSelected }} accessibilityLabel={t('trash.selectPhoto', { name })}>
        <CachedImage uri={getPhotoUrl(baseUrl, item, 'thumb') || ''} style={styles.image} contentFit="contain" />
        <View style={[styles.check, { backgroundColor: isSelected ? theme.colors.primary : 'rgba(0,0,0,0.55)' }]}>
          <Icon name={isSelected ? 'check' : 'circle'} size={15} color={isSelected ? theme.colors.onPrimary : '#fff'} />
        </View>
      </TouchableOpacity>
      <TouchableOpacity onPress={() => restore([item.id])} disabled={busy} hitSlop={4} style={styles.restore} testID={`restore-photo-${item.id}`} accessibilityRole="button" accessibilityLabel={t('trash.restorePhoto', { name })}>
        <Icon name="rotate-ccw" size={15} color="#fff" />
      </TouchableOpacity>
    </View>;
  };

  return <View style={[styles.container, { backgroundColor: theme.colors.background }]}>
    <View style={[styles.actions, { borderBottomColor: theme.colors.outlineVariant }]}>
      <Text testID="trash-selected-count" style={{ color: theme.colors.onSurfaceVariant, flex: 1 }}>{t('trash.selected', { count: selected.length })}</Text>
      {selected.length > 0 && <Button mode="contained" compact disabled={busy} onPress={() => restore(selected)}>{t('trash.restoreSelected')}</Button>}
    </View>
    {!!error && <Text testID="trash-status" style={[styles.error, { color: statusIsError ? theme.colors.error : theme.colors.onSurfaceVariant }]}>{error}</Text>}
    {retry && !busy && <Button onPress={() => load(retry)} testID="trash-retry">{t('common.retry')}</Button>}
    {photos.length === 0 && !busy && !retry ? <View style={styles.empty}><Text style={{ color: theme.colors.onSurfaceVariant }}>{t('trash.empty')}</Text></View> : null}
    <FlatList data={photos} renderItem={renderPhoto} keyExtractor={(item) => String(item.id)} numColumns={3}
      initialNumToRender={PAGE_SIZE}
      onEndReached={() => {
        if (busy) return;
        if (!retry) return load('more');
        if (retry === 'refresh' && cursor.current.page > 0) return load('refresh');
      }} onEndReachedThreshold={0.4}
      ListFooterComponent={<View style={styles.footer}>{busy && <ActivityIndicator />}</View>} />
  </View>;
}

const styles = StyleSheet.create({
  container: { flex: 1 }, actions: { borderBottomWidth: StyleSheet.hairlineWidth, minHeight: 52, flexDirection: 'row', alignItems: 'center', paddingHorizontal: 12, gap: 8 },
  error: { paddingHorizontal: 12, paddingBottom: 8 }, empty: { flex: 1, alignItems: 'center', justifyContent: 'center', padding: 24 },
  tile: { width: '33.333333%', aspectRatio: 1, padding: 2 }, thumbnail: { flex: 1 }, image: { width: '100%', height: '100%' },
  footer: { height: 48, justifyContent: 'center' },
  check: { position: 'absolute', right: 6, top: 6, width: 26, height: 26, borderRadius: 13, alignItems: 'center', justifyContent: 'center' },
  restore: { position: 'absolute', bottom: 6, right: 6, width: 36, height: 36, borderRadius: 18, alignItems: 'center', justifyContent: 'center', backgroundColor: 'rgba(0,0,0,0.65)' },
});
