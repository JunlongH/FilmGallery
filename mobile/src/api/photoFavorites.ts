import { orderAlbumPhotosByDate } from '@filmgallery/shared/albumPhotoOrder';
import type { DigitalPhoto } from '../components/digital/DigitalPhotoGrid';
import type { AppMode } from '../context/AppModeContext';
import { patchDigitalTimelinePhoto } from './digitalTimeline';
import { updateMatchingQueries } from './queryCache';
import { overviewPhotoPrefix } from './stats';

export function applyPhotoFavorite(baseUrl: string, mode: AppMode, photo: DigitalPhoto, rating: 0 | 1, sourceKey?: string) {
  const scope = '@' + baseUrl;
  const favorites = 'favorites' + scope + '#' + mode;
  const albumPrefix = 'digitalAlbumPhotos' + scope + '.';
  const samePhoto = (row: DigitalPhoto) => String(row.id) === String(photo.id);
  const matchesGallery = (key: string) => {
    if (key === favorites) return false;
    if (key === sourceKey || key === overviewPhotoPrefix(baseUrl, mode) + 'random') return true;
    if (key.startsWith('tagPhotos:')) return key.endsWith(scope + '#' + mode);
    if (mode === 'film') return key === 'negatives' + scope || key.startsWith('rollPhotos:') && key.endsWith(scope);
    return key === 'digitalPhotosAggregate' + scope ||
      key.startsWith(albumPrefix) && /^\d+(?:\.recursive)?$/.test(key.slice(albumPrefix.length));
  };
  updateMatchingQueries<DigitalPhoto[]>(matchesGallery, rows => {
    const index = rows.findIndex(samePhoto);
    if (index < 0 || rows[index].rating === rating) return rows;
    const updated = [...rows];
    updated[index] = { ...rows[index], rating };
    return updated;
  });
  if (mode === 'digital') patchDigitalTimelinePhoto(baseUrl, photo.id, { rating });
  updateMatchingQueries<DigitalPhoto[]>(key => key === favorites, rows => {
    const existing = rows.find(samePhoto);
    if (!rating) return existing ? rows.filter(row => !samePhoto(row)) : rows;
    const updated = rows.filter(row => !samePhoto(row));
    updated.push({ ...photo, ...existing, rating });
    return mode === 'digital' ? orderAlbumPhotosByDate(updated) : updated.sort((a, b) => Number(b.id) - Number(a.id));
  });
}
