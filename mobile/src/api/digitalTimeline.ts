import { api } from './client';
import { updateMatchingQueries } from './queryCache';
import type { DigitalPhoto } from '../components/digital/DigitalPhotoGrid';

export interface TimelinePhotos {
  items: DigitalPhoto[];
  page: number;
  hasMore: boolean;
}

const PAGE_SIZE = 60;

export async function fetchTimelinePhotos(
  year: string | null,
  month: string | null,
  previous?: TimelinePhotos,
): Promise<TimelinePhotos> {
  const page = (previous?.page ?? 0) + 1;
  const dates = year && month ? { ym: `${year}-${month}` } : year ? { year } : {};
  const response = await api.http.get('/api/photos', {
    mode: 'digital', sort: 'date_taken', order: 'desc', page, pageSize: PAGE_SIZE, ...dates,
  });
  const incoming: DigitalPhoto[] = Array.isArray(response) ? response : response.data;
  const items = previous ? [...previous.items] : [];
  const ids = new Set(items.map(photo => photo.id));
  for (const photo of incoming) {
    if (ids.has(photo.id)) continue;
    ids.add(photo.id);
    items.push(photo);
  }
  return {
    items, page,
    hasMore: Array.isArray(response)
      ? incoming.length >= PAGE_SIZE && items.length > (previous?.items.length ?? 0)
      : !!response.hasMore,
  };
}

export function patchDigitalTimelinePhoto(baseUrl: string, id: number | string, patch: Record<string, unknown>) {
  updateMatchingQueries<TimelinePhotos>(`digitalPhotos@${baseUrl}?`, feed => {
    const index = feed.items.findIndex(photo => String(photo.id) === String(id));
    if (index === -1) return feed;
    const items = [...feed.items];
    items[index] = { ...items[index], ...patch };
    return { ...feed, items };
  });
}
