// DigitalImportScreen — mobile-side digital photo upload.
//
// Two-phase import backed by /api/digital/import/{preview,execute,progress}:
//   1. preview() uploads the originals (multipart "files") — server hashes
//      them, parses EXIF, returns per-item shape with duplicate flags + an
//      exif_summary. We display the summary + a filename list.
//   2. execute() hands the non-duplicate items (they carry the server tmp
//      file.path) back to the server; returns a jobId we poll every 1s.
// On completion / failure we invalidate the relevant digital photo query keys
// so timeline / album / sessions views refresh on return.

import React, { useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import {
  View,
  Text,
  StyleSheet,
  FlatList,
  TouchableOpacity,
  ActivityIndicator,
  KeyboardAvoidingView,
  Platform,
  Alert,
  Image,
} from 'react-native';
import { useTheme, Button, TextInput, ProgressBar, RadioButton } from 'react-native-paper';
import { useNavigation, useRoute } from '@react-navigation/native';
import * as ImagePicker from 'expo-image-picker';
import * as DocumentPicker from 'expo-document-picker';
import * as FileSystem from 'expo-file-system/legacy';
import { ApiContext } from '../../context/ApiContext';
import { api } from '../../api/client';
import { useApiQuery } from '../../hooks/useApiQuery';
import { invalidateQueries } from '../../api/queryCache';
import { overviewPhotoPrefix } from '../../api/stats';
import { useT, getLanguage } from '../../i18n';
import { Icon } from '../../components/ui';
import { parseLocalDate } from '../../utils/date';

// A cancelled worker may still be processing a file. Refresh once the server
// reaches a terminal state, even if the screen has already been unmounted.
function refreshAfterCancellation(jobId: string, refresh: () => void): void {
  let remaining = 120;
  const poll = async () => {
    try {
      const job = await api.digitalImport.progress(jobId);
      if (job.status === 'completed' || job.status === 'failed' || job.status === 'cancelled' || job.status === 'interrupted') {
        refresh();
        return;
      }
    } catch (err) {
      if ((err as { status?: number })?.status === 404) { refresh(); return; }
    }
    if (--remaining > 0) setTimeout(poll, 1000);
    else refresh();
  };
  setTimeout(poll, 1000);
}

type Phase = 'idle' | 'previewing' | 'reviewing' | 'importing' | 'done' | 'cancelled' | 'interrupted' | 'error';

interface PreviewFile {
  path: string;
  originalname: string;
  size?: number;
}
interface PreviewItem {
  localUri?: string;
  file: PreviewFile;
  hash: string;
  duplicate: boolean;
  isRaw?: boolean;
  exif?: any;
}
interface ExifSummary {
  dateRange?: { start: string; end: string } | null;
  cameras?: Array<{ name: string; count: number }>;
  hasGps?: boolean;
}
interface PreviewResponse {
  items: PreviewItem[];
  total: number;
  duplicates: number;
  raws: number;
  exif_summary?: ExifSummary;
}
interface ProgressResponse {
  status: 'pending' | 'running' | 'completed' | 'failed' | 'cancelled' | 'interrupted';
  total: number;
  done: number;
  failed: number;
  errors?: Array<{ file?: string; error?: string }>;
  result?: { sessionId?: number; imported?: number };
}

interface AlbumOption {
  id: number;
  title: string;
  parent_id?: number | null;
  photo_count?: number;
}

function importErrorMessage(error: unknown, t: ReturnType<typeof useT>) {
  const err = error as { status?: number; message?: string; body?: { code?: string } } | null;
  if (err?.status === 401) return t('digital.import.signIn');
  if (err?.status === 413) return t('digital.import.tooLarge');
  if (err?.body?.code === 'JPEG_REQUIRED') return t('digital.import.jpegOnly');
  if (err?.body?.code === 'PREVIEW_EXPIRED') return t('digital.import.previewExpired');
  if (err?.body?.code === 'E_NAS_NO_COMPUTE') return t('digital.import.unavailable');
  if (err?.status === 503) return t('digital.import.serviceUnavailable');
  return err?.message;
}

async function pickImportPhotos(jpegOnly: boolean) {
  if (Platform.OS === 'android') {
    const result = await DocumentPicker.getDocumentAsync({
      type: jpegOnly ? 'image/jpeg' : 'image/*',
      multiple: true,
      copyToCacheDirectory: true,
    });
    return result.assets?.map(asset => ({
      uri: asset.uri,
      fileName: asset.name,
      mimeType: asset.mimeType,
    })) ?? [];
  }
  const result = await ImagePicker.launchImageLibraryAsync({
    mediaTypes: ['images'],
    allowsMultipleSelection: true,
    selectionLimit: 0,
    quality: 1,
  });
  return result.assets ?? [];
}

export default function DigitalImportScreen() {
  const theme = useTheme();
  const navigation = useNavigation<any>();
  const route = useRoute<any>();
  const { baseUrl } = useContext(ApiContext);
  const t = useT();

  const routeAlbumId: number | undefined = route.params?.albumId;

  const [phase, setPhase] = useState<Phase>('idle');
  const [uploadPct, setUploadPct] = useState(0);
  const [preview, setPreview] = useState<PreviewResponse | null>(null);
  const [previewError, setPreviewError] = useState<string | null>(null);
  const pickInProgress = useRef(false);
  const allowLeave = useRef(false);
  const pickerCopies = useRef(new Set<string>());
  const mounted = useRef(true);
  const releasePickerCopies = useCallback((uris: Iterable<string>) => {
    for (const uri of uris) {
      if (pickerCopies.current.delete(uri)) void Promise.resolve(FileSystem.deleteAsync(uri, { idempotent: true })).catch(() => {});
    }
  }, []);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; releasePickerCopies(Array.from(pickerCopies.current)); };
  }, [releasePickerCopies]);

  const [selectedAlbumId, setSelectedAlbumId] = useState<number | null>(
    typeof routeAlbumId === 'number' ? routeAlbumId : null,
  );
  const [sessionTitle, setSessionTitle] = useState('');

  const [jobId, setJobId] = useState<string | null>(null);
  const [progress, setProgress] = useState<ProgressResponse | null>(null);
  const [importError, setImportError] = useState<string | null>(null);
  const [errorIsPartial, setErrorIsPartial] = useState(false);
  const [importedCount, setImportedCount] = useState(0);
  const [cancelRequested, setCancelRequested] = useState(false);

  const albumsKey = baseUrl ? `digitalAlbums@${baseUrl}` : null;
  const albumsQuery = useApiQuery<AlbumOption[]>(
    albumsKey,
    () => api.http.get('/api/albums', { include_deleted: false }),
  );
  const albums = useMemo(() => albumsQuery.data ?? [], [albumsQuery.data]);
  const { data: server } = useApiQuery<{ mode?: string; capabilities?: { jpegImport?: boolean; compute?: boolean } }>(
    baseUrl ? `digitalImportCapabilities@${baseUrl}` : null, () => api.http.get('/api/discover'),
  );
  const importAvailable = server?.capabilities?.jpegImport ?? server?.capabilities?.compute ?? (server?.mode !== 'nas');
  const jpegOnly = server?.mode === 'nas' && importAvailable;

  useEffect(() => {
    navigation.setOptions({ title: t('digital.import.title') });
  }, [navigation, t]);

  // ── Phase 1: pick + preview ──────────────────────────────────────────────

  const onUploadProgress = useCallback((pct: number) => {
    setUploadPct(Math.max(0, Math.min(100, Math.round(pct))));
  }, []);

  const handlePick = useCallback(async (append = false) => {
    if (pickInProgress.current || phase === 'previewing' || phase === 'importing') return;
    pickInProgress.current = true;
    setPreviewError(null);
    setPhase('previewing');
    setUploadPct(0);
    let cachedPhotos: string[] = [];
    try {
      const assets = await pickImportPhotos(jpegOnly);
      if (Platform.OS === 'android' && FileSystem.cacheDirectory) {
        const pickerCache = FileSystem.cacheDirectory + 'DocumentPicker/';
        cachedPhotos = assets.map(asset => asset.uri).filter(uri => {
          if (!uri.startsWith(pickerCache)) return false;
          const name = uri.slice(pickerCache.length);
          try { return !!name && !/[\\/]/.test(decodeURIComponent(name)) && !['.', '..'].includes(decodeURIComponent(name)); } catch { return false; }
        });
        cachedPhotos.forEach(uri => pickerCopies.current.add(uri));
      }
      if (!mounted.current) { releasePickerCopies(cachedPhotos); return; }
      if (assets.length === 0) {
        setPhase(preview ? 'reviewing' : 'idle');
        return;
      }
      // Upload one photo per request (with one retry each). The remote tunnel
      // path is slow, and a single batched request easily outlives the client
      // timeout for a handful of full-quality photos; per-file requests keep
      // every upload small enough to survive it.
      if (jpegOnly && assets.some(asset => asset.fileName
        ? !/\.jpe?g$/i.test(asset.fileName)
        : asset.mimeType?.startsWith('image/') && asset.mimeType !== 'image/jpeg')) {
        throw new Error(t('digital.import.jpegOnly'));
      }
      const allItems: PreviewItem[] = [];
      let duplicates = 0;
      let raws = 0;
      let lastSummary: ExifSummary | undefined;
      for (let i = 0; i < assets.length; i++) {
        if (!mounted.current) return;
        const asset = assets[i];
        const makeForm = () => {
          const form = new FormData();
          form.append('files', {
            uri: asset.uri,
            name: asset.fileName || `photo_${i + 1}.jpg`,
            type: asset.mimeType || 'image/jpeg',
          } as any);
          return form;
        };
        let res: PreviewResponse | null = null;
        for (let attempt = 0; attempt < 2 && !res; attempt++) {
          try {
            res = await api.digitalImport.preview(makeForm(), (pct) => {
              onUploadProgress(((i + pct / 100) / assets.length) * 100);
            });
          } catch (e) {
            if (attempt === 1 || (e as { status?: number })?.status) throw e;
          }
        }
        if (!mounted.current) return;
        if (!res) throw new Error(t('digital.import.errorPreview'));
        allItems.push(...res.items.map(item => ({ ...item, localUri: asset.uri })));
        duplicates += res.duplicates;
        raws += res.raws;
        if (res.exif_summary) lastSummary = res.exif_summary;
      }
      const res: PreviewResponse = {
        items: allItems,
        total: allItems.length,
        duplicates,
        raws,
        exif_summary: lastSummary,
      };
      if (!mounted.current) return;
      const nextPreview = append && preview ? { ...res, items: [...preview.items, ...res.items], total: preview.total + res.total, duplicates: preview.duplicates + res.duplicates, raws: preview.raws + res.raws } : res;
      const referenced = new Set(nextPreview.items.map(item => item.localUri));
      releasePickerCopies(Array.from(pickerCopies.current).filter(uri => !referenced.has(uri)));
      cachedPhotos = [];
      setPreview(nextPreview);
      setPreviewError(null);
      setPhase('reviewing');
    } catch (e) {
      if (!mounted.current) return;
      const msg = importErrorMessage(e, t);
      console.warn('[DigitalImport] preview failed:', msg || e);
      setPreviewError(msg || t('digital.import.errorPreview'));
      setPhase(preview ? 'reviewing' : 'idle');
    } finally {
      const existing = new Set((preview?.items ?? []).map(item => item.localUri));
      releasePickerCopies(cachedPhotos.filter(uri => !existing.has(uri)));
      pickInProgress.current = false;
    }
  }, [phase, preview, jpegOnly, onUploadProgress, releasePickerCopies, t]);

  useEffect(() => navigation.addListener('beforeRemove', (event: any) => {
    if (allowLeave.current || phase !== 'reviewing' && phase !== 'previewing' && phase !== 'importing') return;
    event.preventDefault();
    Alert.alert(t('digital.import.leaveTitle'), t('digital.import.leaveBody'), [
      { text: t('digital.import.stay'), style: 'cancel' },
      { text: t('digital.import.leave'), style: 'destructive', onPress: () => { allowLeave.current = true; navigation.dispatch(event.data.action); } },
    ]);
  }), [navigation, phase, t]);

  // ── Phase 2: execute + poll ──────────────────────────────────────────────

  const pollRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pollingJob = useRef<string | null>(null);
  const cancelledRef = useRef(false);

  const stopPolling = useCallback(() => {
    pollingJob.current = null;
    if (pollRef.current) {
      clearTimeout(pollRef.current);
      pollRef.current = null;
    }
  }, []);

  const refreshDigitalQueries = useCallback(() => {
    invalidateQueries(overviewPhotoPrefix(baseUrl, 'digital'));
    invalidateQueries(`digitalPhotos@`);
    invalidateQueries(`digitalFacets@`);
    invalidateQueries(`digitalPhotosAggregate@`);
    invalidateQueries(`digitalAlbumPhotos@`);
    invalidateQueries(`digitalAlbums@`);
  }, [baseUrl]);

  const finishJob = useCallback(
    (finalState: ProgressResponse | null, errorBody?: string) => {
      stopPolling();
      const failedCount = finalState?.failed ?? 0;
      const doneCount = finalState?.result?.imported ?? finalState?.done ?? 0;
      setImportedCount(doneCount);
      if (finalState?.status === 'cancelled') {
        refreshDigitalQueries();
        setPhase('cancelled');
        return;
      }
      if (finalState?.status === 'interrupted') {
        refreshDigitalQueries();
        setImportError(t('digital.import.interruptedBody', { count: doneCount }));
        setPhase('interrupted');
        return;
      }
      if (finalState?.status === 'completed' && failedCount === 0) {
        refreshDigitalQueries();
        setPhase('done');
      } else if (finalState?.status === 'completed' && failedCount > 0) {
        refreshDigitalQueries();
        setImportError(t('digital.import.partialBody', { done: doneCount, failed: failedCount }));
        setErrorIsPartial(true);
        setPhase('error');
      } else {
        setImportError(errorBody || finalState?.errors?.[0]?.error || t('digital.import.failedTitle'));
        setErrorIsPartial(false);
        setPhase('error');
      }
    },
    [navigation, refreshDigitalQueries, stopPolling, t],
  );

  const startPolling = useCallback(
    (id: string) => {
      stopPolling();
      pollingJob.current = id;
      const poll = async () => {
        try {
          const p: ProgressResponse = await api.digitalImport.progress(id);
          if (pollingJob.current !== id) return;
          setProgress(p);
          if (p.status === 'completed' || p.status === 'failed' || p.status === 'cancelled' || p.status === 'interrupted') {
            finishJob(p);
            return;
          }
        } catch (e) {
          if (pollingJob.current !== id) return;
          const status = (e as { status?: number })?.status;
          if (status === 404) {
            refreshDigitalQueries();
            finishJob(null, t('digital.import.jobMissing'));
            return;
          }
          if (status === 401 || status === 403) {
            finishJob(null, importErrorMessage(e, t));
            return;
          }
        }
        pollRef.current = setTimeout(poll, 1000);
      };
      pollRef.current = setTimeout(poll, 1000);
    },
    [finishJob, refreshDigitalQueries, stopPolling, t],
  );

  const handleImport = useCallback(async () => {
    if (!preview) return;
    const items = preview.items.filter((i) => !i.duplicate);
    if (items.length === 0) {
      setPreviewError(t('digital.import.errorNoFiles'));
      return;
    }
    setPhase('importing');
    setImportError(null);
    setCancelRequested(false);
    setErrorIsPartial(false);
    setProgress(null);
    cancelledRef.current = false;
    try {
      const payload: { items: PreviewItem[]; album_id?: number; session_title?: string } = {
        items,
      };
      if (selectedAlbumId != null) payload.album_id = selectedAlbumId;
      if (sessionTitle.trim()) payload.session_title = sessionTitle.trim();
      const res: { jobId: string } = await api.digitalImport.execute(payload);
      if (cancelledRef.current) {
        await api.digitalImport.cancel(res.jobId).catch(() => {});
        refreshDigitalQueries();
        refreshAfterCancellation(res.jobId, refreshDigitalQueries);
        return;
      }
      jobIdRef.current = res.jobId;
      phaseRef.current = 'importing';
      setJobId(res.jobId);
      startPolling(res.jobId);
    } catch (e: any) {
      const msg = importErrorMessage(e, t) || t('digital.import.errorExecute');
      setImportError(msg);
      setErrorIsPartial(false);
      setPhase('error');
    }
  }, [preview, selectedAlbumId, sessionTitle, startPolling, refreshDigitalQueries, t]);

  const handleCancelJob = useCallback(async () => {
    if (!jobId) return;
    setCancelRequested(true);
    try {
      await api.digitalImport.cancel(jobId);
    } catch (e) {
      setImportError(importErrorMessage(e, t) || t('digital.import.errorExecute'));
      setCancelRequested(false);
      return;
    }
    // The cancel endpoint only acknowledges the request. Keep polling until
    // the worker reports its terminal status and committed photo count.
  }, [jobId, t]);

  // Cancel any in-flight job on unmount (back gesture / navigation pop).
  const jobIdRef = useRef<string | null>(null);
  const phaseRef = useRef(phase);
  useEffect(() => {
    jobIdRef.current = jobId;
    phaseRef.current = phase;
  }, [jobId, phase]);
  useEffect(() => {
    return () => {
      cancelledRef.current = true;
      stopPolling();
      // We can't reliably await inside cleanup; fire-and-forget the cancel.
      if (jobIdRef.current && phaseRef.current === 'importing') {
        const id = jobIdRef.current;
        api.digitalImport.cancel(id).catch(() => {}).finally(() => {
          refreshDigitalQueries();
          refreshAfterCancellation(id, refreshDigitalQueries);
        });
      }
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // ── Derived preview state ────────────────────────────────────────────────

  const nonDuplicateItems = useMemo(
    () => (preview?.items ?? []).filter((i) => !i.duplicate),
    [preview],
  );
  const duplicateCount = preview?.duplicates ?? 0;
  const dateRange = preview?.exif_summary?.dateRange ?? null;
  const importableCount = nonDuplicateItems.length;

  const busy = phase === 'previewing' || phase === 'importing';

  // ── Render ───────────────────────────────────────────────────────────────

  const surfaceBg = { backgroundColor: theme.colors.surface };
  const onSurface = { color: theme.colors.onSurface };
  const onSurfaceVariant = { color: theme.colors.onSurfaceVariant };

  const renderEmpty = () => (
    <View style={styles.empty}>
      <Icon name="upload" size={44} color={theme.colors.onSurfaceVariant} />
      <Text style={[styles.emptyTitle, onSurface]}>{t('digital.import.title')}</Text>
      <Text style={[styles.emptyBody, onSurfaceVariant]}>
        {t(!importAvailable ? 'digital.import.unavailable' : jpegOnly ? 'digital.import.jpegOnly' : 'digital.import.emptyHint')}
      </Text>
      {previewError ? (
        <Text style={[styles.previewErrorText, { color: theme.colors.error }]}>
          {previewError}
        </Text>
      ) : null}
      <Button
        mode="contained"
        icon="image"
        onPress={() => handlePick(false)}
        loading={phase === 'previewing'}
        disabled={busy || !importAvailable}
        style={styles.ctaBtn}
      >
        {t('digital.import.pick')}
      </Button>
    </View>
  );

  const renderAlbumSelector = () => (
    <View style={[styles.card, surfaceBg]}>
      <Text style={[styles.sectionLabel, onSurfaceVariant]}>{t('digital.import.albumLabel')}</Text>
      <TouchableOpacity
        style={styles.noAlbumRow}
        onPress={() => setSelectedAlbumId(null)}
      >
        <RadioButton.Android
          value="none"
          status={selectedAlbumId == null ? 'checked' : 'unchecked'}
          onPress={() => setSelectedAlbumId(null)}
          color={theme.colors.primary}
        />
        <Text style={[styles.albumRowTitle, onSurface]}>{t('digital.import.noAlbum')}</Text>
      </TouchableOpacity>
      {albums.map((album) => (
        <TouchableOpacity
          key={album.id}
          style={styles.albumRow}
          onPress={() => setSelectedAlbumId(album.id)}
        >
          <RadioButton.Android
            value={String(album.id)}
            status={selectedAlbumId === album.id ? 'checked' : 'unchecked'}
            onPress={() => setSelectedAlbumId(album.id)}
            color={theme.colors.primary}
          />
          <View style={styles.albumRowBody}>
            <Text style={[styles.albumRowTitle, onSurface]} numberOfLines={1}>
              {album.title}
            </Text>
            {typeof album.photo_count === 'number' && (
              <Text style={[styles.albumRowMeta, onSurfaceVariant]}>
                {t('digital.albumPhotosCount', { count: album.photo_count })}
              </Text>
            )}
          </View>
        </TouchableOpacity>
      ))}
    </View>
  );

  const renderReviewing = () => (
    <KeyboardAvoidingView
      style={styles.body}
      behavior={Platform.OS === 'ios' ? 'padding' : undefined}
    >
      <FlatList
        style={styles.body}
        contentContainerStyle={styles.bodyContent}
        keyboardShouldPersistTaps="handled"
        data={preview?.items ?? []}
        keyExtractor={(item, index) => `${item.hash || item.file.originalname}-${index}`}
        ListHeaderComponent={<View style={styles.reviewHeader}>
          {/* Preview error banner (e.g. re-pick failed while reviewing) */}
          {previewError ? (
            <View style={[styles.card, { backgroundColor: theme.colors.errorContainer }]}>
              <Text style={[styles.previewErrorText, { color: theme.colors.onErrorContainer }]}>
                {previewError}
              </Text>
            </View>
          ) : null}

          {/* Summary */}
          <View style={[styles.card, surfaceBg]}>
            <Text style={[styles.summaryTitle, onSurface]}>
              {t('digital.import.summaryTotal', { count: preview?.total ?? 0 })}
            </Text>
            {duplicateCount > 0 && (
              <Text style={[styles.summaryNote, { color: theme.colors.secondary }]}>
                {t('digital.import.duplicatesNote', { count: duplicateCount })}
              </Text>
            )}
            {dateRange ? (
              <Text style={[styles.summaryNote, onSurfaceVariant]}>
                {t('digital.import.dateRange', {
                  start: formatDate(dateRange.start),
                  end: formatDate(dateRange.end),
                })}
              </Text>
            ) : (
              <Text style={[styles.summaryNote, onSurfaceVariant]}>
                {t('digital.import.noExifDate')}
              </Text>
            )}
          </View>
          {/* Album + session */}
          {renderAlbumSelector()}

          <View style={[styles.card, surfaceBg]}>
            <Text style={[styles.sectionLabel, onSurfaceVariant]}>
              {t('digital.import.sessionTitle')}
            </Text>
            <TextInput
              mode="outlined"
              value={sessionTitle}
              onChangeText={setSessionTitle}
              placeholder={t('digital.import.sessionPlaceholder')}
              style={styles.sessionInput}
            />
          </View>
          <View style={styles.actionRow}>
            <Button mode="outlined" compact style={styles.secondaryBtn} onPress={() => handlePick(true)} disabled={busy}>{t('digital.import.append')}</Button>
            <Button mode="outlined" compact style={styles.secondaryBtn} onPress={() => handlePick(false)} disabled={busy}>{t('digital.import.replace')}</Button>
          </View>
        </View>}
        renderItem={({ item, index }) => (
          <View style={[styles.fileRow, { borderBottomColor: theme.colors.outlineVariant }]}>
            {item.localUri ? <Image source={{ uri: item.localUri }} style={styles.thumbnail} /> : <Icon
              name={item.duplicate ? 'check' : 'image'}
              size={16}
              color={item.duplicate ? theme.colors.secondary : theme.colors.onSurfaceVariant}
            />}
            <Text
              style={[styles.fileName, item.duplicate ? onSurfaceVariant : onSurface]}
              numberOfLines={1}
            >
              {item.file.originalname}
            </Text>
            <Button compact onPress={() => {
              if (!preview) return;
              const items = preview.items.filter((_, i) => i !== index);
              const uri = item.localUri;
              if (uri && !items.some(other => other.localUri === uri)) releasePickerCopies([uri]);
              setPreview({ ...preview, items, total: items.length, duplicates: items.filter(i => i.duplicate).length });
            }}>{t('digital.import.remove')}</Button>
            {item.duplicate && (
              <View style={[styles.dupBadge, { backgroundColor: theme.colors.secondaryContainer }]}>
                <Text style={[styles.dupBadgeText, { color: theme.colors.secondary }]}>
                  {t('digital.import.duplicateBadge')}
                </Text>
              </View>
            )}
          </View>
        )}
      />
      <View style={[styles.submitBar, { borderColor: theme.colors.outlineVariant, backgroundColor: theme.colors.surface }]}>
        <Button mode="contained" onPress={handleImport} disabled={busy || importableCount === 0}>
          {t('digital.import.submit', { count: importableCount })}
        </Button>
      </View>
    </KeyboardAvoidingView>
  );

  const renderImporting = () => {
    const total = progress?.total ?? nonDuplicateItems.length;
    const done = progress?.done ?? 0;
    const pct = total > 0 ? done / total : 0;
    return (
      <View style={styles.centeredCard}>
        <ActivityIndicator size="large" color={theme.colors.primary} />
        <Text style={[styles.statusTitle, onSurface, { marginTop: 16 }]}>
          {t('digital.import.importing')}
        </Text>
        <Text style={[styles.summaryNote, onSurfaceVariant, { marginTop: 4 }]}>
          {t('digital.import.importProgress', { done, total })}
        </Text>
        <ProgressBar
          progress={pct}
          color={theme.colors.primary}
          style={styles.progressBar}
        />
        {importError ? <Text style={[styles.summaryNote, { color: theme.colors.error }]}>{importError}</Text> : null}
        <Button
          mode="text"
          onPress={handleCancelJob}
          disabled={cancelRequested}
          textColor={theme.colors.error}
          style={{ marginTop: 16 }}
        >
          {cancelRequested ? t('digital.import.cancelling') : t('digital.import.cancelJob')}
        </Button>
      </View>
    );
  };

  const renderPreviewing = () => (
    <View style={styles.centeredCard}>
      <ActivityIndicator size="large" color={theme.colors.primary} />
      <Text style={[styles.statusTitle, onSurface, { marginTop: 16 }]}>
        {uploadPct > 0
          ? t('digital.import.uploading', { percent: uploadPct })
          : t('digital.import.previewing')}
      </Text>
      {uploadPct > 0 && (
        <ProgressBar
          progress={uploadPct / 100}
          color={theme.colors.primary}
          style={styles.progressBar}
        />
      )}
    </View>
  );

  const renderDone = () => (
    <View style={styles.centeredCard}>
      <Icon name={phase === 'done' ? 'success' : phase === 'interrupted' ? 'alert' : 'success'} size={48} color={phase === 'interrupted' ? theme.colors.error : theme.colors.secondary} />
      <Text style={[styles.statusTitle, onSurface, { marginTop: 12 }]}>
        {t(phase === 'cancelled' ? 'digital.import.cancelledTitle' : phase === 'interrupted' ? 'digital.import.interruptedTitle' : 'digital.import.successTitle')}
      </Text>
      <Text style={[styles.summaryNote, onSurfaceVariant, { marginTop: 4 }]}>
        {phase === 'interrupted' ? importError : phase === 'cancelled' ? t('digital.import.cancelledBody', { count: importedCount }) : t('digital.import.successBody', { count: importedCount })}
      </Text>
      <Button
        mode="contained"
        onPress={() => {
          if (navigation.canGoBack()) navigation.goBack();
        }}
        style={styles.ctaBtn}
      >
        {t('digital.import.done')}
      </Button>
    </View>
  );

  const renderError = () => (
    <View style={styles.centeredCard}>
      <Icon name="alert" size={48} color={theme.colors.error} />
      <Text style={[styles.statusTitle, onSurface, { marginTop: 12 }]}>
        {t(errorIsPartial ? 'digital.import.partialTitle' : 'digital.import.failedTitle')}
      </Text>
      <Text style={[styles.summaryNote, onSurfaceVariant, { marginTop: 4 }]}>
        {importError ?? ''}
      </Text>
      <Button
        mode="contained"
        onPress={() => {
          if (navigation.canGoBack()) navigation.goBack();
        }}
        style={styles.ctaBtn}
      >
        {t('digital.import.done')}
      </Button>
    </View>
  );

  let content: React.ReactNode;
  if (phase === 'previewing') content = renderPreviewing();
  else if (phase === 'importing') content = renderImporting();
  else if (phase === 'done' || phase === 'cancelled' || phase === 'interrupted') content = renderDone();
  else if (phase === 'error') content = renderError();
  else if (preview && phase === 'reviewing') content = renderReviewing();
  else content = renderEmpty();

  return (
    <View style={[styles.container, { backgroundColor: theme.colors.background }]}>
      {content}
    </View>
  );
}

function formatDate(value: string): string {
  const locale = getLanguage() === 'en' ? 'en-US' : 'zh-CN';
  const d = parseLocalDate(value);
  if (!d) return value;
  try {
    return d.toLocaleDateString(locale, {
      year: 'numeric',
      month: 'short',
      day: 'numeric',
    });
  } catch {
    return value;
  }
}

const styles = StyleSheet.create({
  container: {
    flex: 1,
  },
  body: {
    flex: 1,
  },
  bodyContent: {
    padding: 12,
    paddingBottom: 16,
  },
  centeredCard: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    padding: 24,
  },
  empty: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    padding: 24,
  },
  emptyTitle: {
    fontSize: 19,
    fontFamily: 'serif',
    marginTop: 16,
  },
  emptyBody: {
    fontSize: 13,
    marginTop: 6,
    textAlign: 'center',
    lineHeight: 20,
  },
  previewErrorText: {
    fontSize: 13,
    marginTop: 12,
    textAlign: 'center',
    lineHeight: 18,
  },
  card: {
    borderRadius: 12,
    padding: 14,
  },
  reviewHeader: { gap: 10, marginBottom: 10 },
  thumbnail: { width: 40, height: 40, borderRadius: 4 },
  submitBar: { borderTopWidth: StyleSheet.hairlineWidth, padding: 12 },
  summaryTitle: {
    fontSize: 16,
    fontWeight: '600',
  },
  summaryNote: {
    fontSize: 13,
    marginTop: 4,
  },
  sectionLabel: {
    fontSize: 12,
    fontWeight: '600',
    textTransform: 'uppercase',
    opacity: 0.7,
    marginBottom: 6,
  },
  fileRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    paddingVertical: 8,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  fileName: {
    flex: 1,
    fontSize: 13,
  },
  dupBadge: {
    paddingHorizontal: 6,
    paddingVertical: 2,
    borderRadius: 6,
  },
  dupBadgeText: {
    fontSize: 10,
    fontWeight: '600',
  },
  albumRow: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingVertical: 6,
  },
  noAlbumRow: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingVertical: 6,
  },
  albumRowBody: {
    flex: 1,
    marginLeft: 4,
  },
  albumRowTitle: {
    fontSize: 14,
    fontWeight: '500',
  },
  albumRowMeta: {
    fontSize: 11,
    marginTop: 1,
  },
  sessionInput: {
    backgroundColor: 'transparent',
  },
  actionRow: {
    flexDirection: 'row',
    gap: 12,
    paddingBottom: 4,
  },
  secondaryBtn: {
    flex: 1,
  },
  ctaBtn: {
    marginTop: 24,
    width: 260,
    maxWidth: '80%',
  },
  statusTitle: {
    fontSize: 16,
    fontWeight: '600',
  },
  progressBar: {
    width: '100%',
    marginTop: 14,
    height: 6,
    borderRadius: 3,
  },
});
