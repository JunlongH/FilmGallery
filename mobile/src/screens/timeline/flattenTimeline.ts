import { buildPhotoRows, type PhotoFrame, type RowBreak } from '../../utils/photoRows';
import type { DigitalPhoto } from '../../components/digital/DigitalPhotoGrid';
import { getAlbumCaptureDate, orderAlbumPhotosByDate } from '@filmgallery/shared/albumPhotoOrder';
import { parseLocalDate } from '../../utils/date';
import { isFavoritePhoto } from '../../utils/photoFavorite';

export type GroupBy = 'month' | 'day';

export const MONTH_KEY_PREFIX = 'm-';
export const DAY_KEY_PREFIX = 'd-';
export const ROW_KEY_PREFIX = 'r-';

export interface MonthHeaderItem {
  type: 'header';
  key: string;
  monthKey: string;
  label: string;
}

export interface PhotoRowItem {
  type: 'row';
  key: string;
  monthKey: string;
  photos: DigitalPhoto[];
  height: number;
  widths: number[];
  frames?: PhotoFrame[];
}

export type TimelineSectionItem = MonthHeaderItem | PhotoRowItem;

export interface FlattenOptions {
  width?: number;
  maxFeaturedHeight?: number;
  ratios?: ReadonlyMap<string | number, number>;
  breaks?: ReadonlyMap<string | number, RowBreak>;
  preparing?: boolean;
  ordered?: boolean;
  locale?: string;
  unknownLabel?: string;
  groupBy?: GroupBy;
}

function captureFields(photo: DigitalPhoto): DigitalPhoto {
  if (photo.effective_date_taken !== undefined) return photo;
  const date = photo.date_taken || photo.dateTaken;
  const stamp = photo.taken_at || photo.takenAt;
  const normalized = date === photo.date_taken && stamp === photo.taken_at
    ? photo
    : { ...photo, date_taken: date, taken_at: stamp };
  if (getAlbumCaptureDate(normalized) || !date || /^\d{4}-/.test(date)) return normalized;
  const parsed = parseLocalDate(date);
  if (!parsed) return normalized;
  const legacyDay = [parsed.getFullYear(), parsed.getMonth() + 1, parsed.getDate()]
    .map(value => String(value).padStart(2, '0')).join('-');
  return { ...normalized, effective_date_taken: legacyDay };
}

export function getPhotoGroupKey(photo: DigitalPhoto, groupBy: GroupBy): string | null {
  const day = getAlbumCaptureDate(captureFields(photo));
  return day && (groupBy === 'day' ? day : day.slice(0, 7));
}

export function getPhotoMonthKey(photo: DigitalPhoto): string | null {
  return getPhotoGroupKey(photo, 'month');
}

export function formatGroupLabel(
  key: string,
  groupBy: GroupBy,
  locale: string,
  unknownLabel: string,
): string {
  if (groupBy === 'day') {
    const match = key.match(/^(\d{4})-(\d{2})-(\d{2})$/);
    if (!match) return unknownLabel;
    const year = Number(match[1]);
    const month = Number(match[2]) - 1;
    const day = Number(match[3]);
    if (
      !Number.isFinite(year) ||
      !Number.isFinite(month) ||
      !Number.isFinite(day) ||
      month < 0 ||
      month > 11 ||
      day < 1 ||
      day > 31
    ) {
      return unknownLabel;
    }
    try {
      return new Intl.DateTimeFormat(locale, {
        year: 'numeric',
        month: 'long',
        day: 'numeric',
      }).format(new Date(year, month, day));
    } catch {
      return key;
    }
  }
  const match = key.match(/^(\d{4})-(\d{2})$/);
  if (!match) return unknownLabel;
  const year = Number(match[1]);
  const month = Number(match[2]) - 1;
  if (!Number.isFinite(year) || !Number.isFinite(month) || month < 0 || month > 11) {
    return unknownLabel;
  }
  try {
    return new Intl.DateTimeFormat(locale, { year: 'numeric', month: 'long' }).format(
      new Date(year, month, 1),
    );
  } catch {
    return key;
  }
}

export function formatMonthLabel(monthKey: string, locale: string, unknownLabel: string): string {
  return formatGroupLabel(monthKey, 'month', locale, unknownLabel);
}

export function orderTimelinePhotos(photos: DigitalPhoto[]) {
  return orderAlbumPhotosByDate(photos.map(captureFields));
}

export function flattenPhotosToTimeline(
  photos: DigitalPhoto[],
  options: FlattenOptions = {},
): TimelineSectionItem[] {
  const locale = options.locale ?? 'zh';
  const unknownLabel = options.unknownLabel ?? '';
  const groupBy: GroupBy = options.groupBy ?? 'month';
  const headerPrefix = groupBy === 'day' ? DAY_KEY_PREFIX : MONTH_KEY_PREFIX;
  const out: TimelineSectionItem[] = [];
  const groups = new Map<string, DigitalPhoto[]>();
  const ordered = options.ordered ? photos : orderTimelinePhotos(photos);
  for (const photo of ordered) {
    const key = getPhotoGroupKey(photo, groupBy) ?? 'unknown';
    const group = groups.get(key);
    if (group) group.push(photo);
    else groups.set(key, [photo]);
  }
  const lastPhoto = ordered[ordered.length - 1];
  for (const [key, group] of groups) {
    const rows = buildPhotoRows(group, options.width ?? 366,
      photo => options.ratios?.get(photo.id) ?? 1, photo => options.breaks?.get(photo.id),
      options.preparing && group[group.length - 1] === lastPhoto,
      { isFeatured: isFavoritePhoto, maxFeaturedHeight: options.maxFeaturedHeight });
    if (!rows.length) continue;
    out.push({ type: 'header', key: headerPrefix + key, monthKey: key,
      label: formatGroupLabel(key, groupBy, locale, unknownLabel) });
    rows.forEach((row, index) => out.push({ type: 'row', key: ROW_KEY_PREFIX + key + '-' + index,
      monthKey: key, photos: row.photos, height: row.height, widths: row.widths, frames: row.frames }));
  }
  return out;
}
