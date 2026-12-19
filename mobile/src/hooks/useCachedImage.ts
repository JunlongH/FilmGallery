import { useState, useContext, useMemo, useSyncExternalStore } from 'react';
import { ApiContext } from '../context/ApiContext';
import { galleryImageSource } from '../utils/galleryImageSource';
import { getAuthToken, getAuthRevision, subscribeAuthChanges } from '../api/client';

const loadedCache = new Set<string>();

export interface CachedImageSource {
  uri: string;
  headers?: Record<string, string>;
  cacheKey?: string;
}

export interface UseCachedImageResult {
  source: CachedImageSource | undefined;
  loaded: boolean;
  error: any;
  onLoadEnd: () => void;
  onError: (e: any) => void;
  loadDuration: number | null;
}

export function useCachedImage(uri: string): UseCachedImageResult {
  const { baseUrl, backupUrl } = useContext(ApiContext);
  const revision = useSyncExternalStore(subscribeAuthChanges, getAuthRevision, getAuthRevision);
  const source = useMemo(() => uri ? galleryImageSource(uri, baseUrl, backupUrl, getAuthToken(), revision) : undefined,
    [uri, baseUrl, backupUrl, revision]);
  const key = source?.cacheKey ?? uri;
  const started = useMemo(() => Date.now(), [key]);
  const [completed, setCompleted] = useState<{ key: string; duration: number }>();
  const [failure, setFailure] = useState<{ key: string; reason: unknown }>();
  const loaded = loadedCache.has(key);
  const onLoadEnd = () => {
    if (!uri) return;
    if (loadedCache.size >= 4096) loadedCache.delete(loadedCache.values().next().value!);
    loadedCache.add(key);
    setCompleted({ key, duration: Date.now() - started });
  };
  return {
    source, loaded, error: failure?.key === key ? failure.reason : null, onLoadEnd,
    onError: e => setFailure({ key, reason: e?.nativeEvent || e }),
    loadDuration: completed?.key === key ? completed.duration : null,
  };
}
