import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import type { RowBreak } from '../utils/photoRows';
import { Image } from 'expo-image';
import { getAuthToken, getAuthRevision, subscribeAuthChanges } from '../api/client';
import { galleryImageSource } from '../utils/galleryImageSource';
import { getPhotoUrl, type PhotoPathSource } from '../utils/urls';
import { isFavoritePhoto } from '../utils/photoFavorite';

export interface GalleryPhoto extends PhotoPathSource {
  id: string | number;
  width?: number;
  height?: number;
  orientation?: number;
  rating?: number | string | null;
  caption?: string;
  is_negative_source?: number;
}

export function galleryImageUrl(base: string, photo: GalleryPhoto, negative = false) {
  if (!negative) return getPhotoUrl(base, photo, 'thumb') || getPhotoUrl(base, photo, 'full');
  if (photo.negative_thumb_rel_path) return getPhotoUrl(base, photo, 'negative');
  if (photo.is_negative_source && photo.thumb_rel_path) return base ? base + '/uploads/' + photo.thumb_rel_path : null;
  return getPhotoUrl(base, photo, 'negativeFull') || getPhotoUrl(base, photo, 'thumb') || getPhotoUrl(base, photo, 'full');
}

export function featuredImageUrl(base: string, photo: GalleryPhoto, negative = false) {
  return isFavoritePhoto(photo) ? getPhotoUrl(base, photo, negative ? 'negativeFull' : 'full') : null;
}

/** Only probe small display-oriented thumbnails, never full-resolution scans. */
function thumbnailForMeasurement(base: string, photo: GalleryPhoto, negative: boolean) {
  if (negative) {
    if (photo.negative_thumb_rel_path || (photo.is_negative_source && photo.thumb_rel_path))
      return galleryImageUrl(base, photo, true);
    return null;
  }
  return getPhotoUrl(base, photo, 'thumb');
}

const PAGE = 24;
const BATCH = 4;

interface DimensionPool {
  base: string;
  revision: number;
  readers: number;
  active: number;
  known: Map<string, number>;
  pending: Map<string, Promise<number>>;
  waiting: Set<() => void>;
  listeners: Set<() => void>;
}
const pools = new Map<string, DimensionPool>();
function poolFor(base: string, revision: number): DimensionPool {
  const key = JSON.stringify([base, revision]);
  const existing = pools.get(key);
  if (existing) return existing;
  for (const [id, pool] of pools) {
    if (!pool.readers && (pool.revision !== revision || pools.size >= 4)) pools.delete(id);
  }
  const pool = { base, revision, readers: 0, active: 0, known: new Map(), pending: new Map(), waiting: new Set<() => void>(), listeners: new Set<() => void>() };
  pools.set(key, pool);
  return pool;
}

function metadataRatio(photo: GalleryPhoto, negative: boolean) {
  if (negative) return undefined; // A developed positive can have a separate crop.
  const width = Number(photo.width), height = Number(photo.height);
  if (!(width > 0 && height > 0 && Number.isFinite(width) && Number.isFinite(height))) return undefined;
  return [5, 6, 7, 8].includes(Number(photo.orientation)) ? height / width : width / height;
}

export type ImageSizeReporter = (uri: string, width: number, height: number) => void;

function rememberRatio(pool: DimensionPool, uri: string, ratio: number) {
  const previous = pool.known.get(uri);
  // Native decoders round sampled thumbnails to physical pixels. A sub-percent
  // difference after resizing the same image must not trigger another layout.
  if (previous !== undefined && Math.abs(ratio / previous - 1) < 0.01) return false;
  if (!pool.known.has(uri) && pool.known.size >= 4096) pool.known.delete(pool.known.keys().next().value!);
  pool.known.set(uri, ratio);
  return true;
}

function measure(pool: DimensionPool, uri: string): Promise<number> {
  const { known, pending, waiting } = pool;
  const token = getAuthToken();
  const current = () => pool.readers > 0 && pool.revision === getAuthRevision();
  if (!current()) return Promise.resolve(1);
  const cached = known.get(uri);
  if (cached !== undefined) return Promise.resolve(cached);
  const existing = pending.get(uri);
  if (existing) return existing;
  const source = galleryImageSource(uri, pool.base, undefined, token, pool.revision);
  const request = new Promise<number>(resolve => {
    let timedOut = false;
    const start = async () => {
      waiting.delete(start);
      if (!current()) { clearTimeout(deadline); resolve(1); return; }
      pool.active++;
      try {
        const image = await Image.loadAsync(source, { maxWidth: 512, maxHeight: 512 });
        try {
          const ratio = image.width / image.height;
          if (current() && Number.isFinite(ratio) && ratio > 0) {
            // A displayed image can beat a slow probe and already has the
            // authoritative ratio for this source.
            if (!known.has(uri)) {
              rememberRatio(pool, uri, ratio);
              if (timedOut) pool.listeners.forEach(notify => notify());
            }
            resolve(known.get(uri)!);
          }
        } finally {
          image.release();
        }
      } catch {
        // The cell can still display and report its dimensions on a later load.
      } finally {
        clearTimeout(deadline);
        resolve(1);
        pool.active--;
        waiting.values().next().value?.();
      }
    };
    const deadline = setTimeout(() => { timedOut = true; waiting.delete(start); resolve(1); }, 2400);
    if (pool.active < BATCH) void start();
    else waiting.add(start);
  }).finally(() => pending.delete(uri));
  pending.set(uri, request);
  return request;
}

export function usePhotoDimensions<T extends GalleryPhoto>(photos: T[], base: string, negative = false, morePages = false) {
  const revision = useSyncExternalStore(subscribeAuthChanges, getAuthRevision, getAuthRevision);
  const pool = useMemo(() => poolFor(base, revision), [base, revision]);
  const session = useMemo(() => new Map<string, number>(), [pool]);
  const [version, setVersion] = useState(0);
  useLayoutEffect(() => {
    let frame: number | undefined;
    const notify = () => {
      if (frame !== undefined) return;
      frame = requestAnimationFrame(() => {
        frame = undefined;
        setVersion(value => value + 1);
      });
    };
    pool.readers++;
    pool.listeners.add(notify);
    return () => {
      pool.readers--;
      pool.listeners.delete(notify);
      if (frame !== undefined) cancelAnimationFrame(frame);
    };
  }, [pool]);

  const reportImageSize: ImageSizeReporter = useCallback((uri, width, height) => {
    if (!pool.readers || revision !== getAuthRevision() || !(width > 0 && height > 0)) return;
    const ratio = width / height;
    if (Number.isFinite(ratio) && ratio > 0 && rememberRatio(pool, uri, ratio)) {
      pool.listeners.forEach(notify => notify());
    }
  }, [pool, revision]);

  const [demand, setDemand] = useState({ pool, count: PAGE });
  const requested = demand.pool === pool ? demand.count : PAGE;
  const entries = useMemo(() => photos.map(photo => {
    const metadata = metadataRatio(photo, negative);
    const uri = galleryImageUrl(base, photo, negative);
    const probe = metadata === undefined ? thumbnailForMeasurement(base, photo, negative) : null;
    return { uri, featured: featuredImageUrl(base, photo, negative), probe, ratio: metadata ?? (probe ? undefined : 1) };
  }), [photos, base, negative]);
  const { ratios, count } = useMemo(() => {
    const result = new Map<T['id'], number>();
    let length = 0;
    for (let i = 0; i < entries.length; i++) {
      const { uri, featured, ratio } = entries[i];
      const value = (featured ? pool.known.get(featured) : undefined)
        ?? (uri ? pool.known.get(uri) ?? session.get(uri) : undefined) ?? ratio;
      if (value === undefined) break;
      if (uri && !featured) session.set(uri, value);
      result.set(photos[i].id, value);
      length++;
    }
    return { ratios: result, count: length };
  }, [photos, entries, session, pool, version]);
  const limit = Math.min(requested, photos.length);
  useEffect(() => {
    if (count >= limit) return;
    let active = true;
    const uris = [...new Set(entries.slice(count, Math.min(count + BATCH, limit))
      .flatMap(({ probe }) => probe && !session.has(probe) ? [probe] : []))];
    Promise.all(uris.map(uri => measure(pool, uri))).then(values => {
      if (!active) return;
      uris.forEach((uri, i) => session.set(uri, values[i]));
      setVersion(value => value + 1);
    });
    return () => { active = false; };
  }, [entries, count, limit, pool, session]);

  const visible = useMemo(() => photos.slice(0, count), [photos, count]);
  // Once the end of a page has been displayed, later appends must leave its
  // final row unchanged. Unfinished rows inside a measurement batch stay hidden.
  const previous = useRef<{ pool: DimensionPool; last?: T; count: number; breaks: Map<T['id'], RowBreak> }>(
    { pool, count: 0, breaks: new Map() });
  const breaks = useMemo(() => {
    const prev = previous.current;
    const same = prev.pool === pool && prev.last && visible[prev.count - 1]?.id === prev.last.id;
    const retained = same ? prev.breaks : new Map<T['id'], RowBreak>();
    const last = visible[count - 1];
    if (!last || count < limit || retained.has(last.id)) return retained;
    // Keep the height the reader saw, even if a refresh appends more photos.
    return new Map(retained).set(last.id, count < photos.length || morePages ? 'fill' : 'tail');
  }, [visible, count, limit, pool, photos.length, morePages]);
  useLayoutEffect(() => {
    previous.current = { pool, last: visible[count - 1], count, breaks };
  }, [visible, count, breaks, pool]);

  return { visible, ratios, breaks, reportImageSize, preparing: count < limit, hasHidden: count < photos.length,
    revealMore: () => setDemand({ pool, count: Math.max(requested, count + PAGE) }) };
}
