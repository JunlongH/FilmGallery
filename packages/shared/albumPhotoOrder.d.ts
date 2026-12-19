interface AlbumPhoto {
  id: number;
  effective_date_taken?: string | null;
  effective_time_taken?: string | null;
  date_taken?: string | null;
  time_taken?: string | null;
  taken_at?: string | null;
  capture_subseconds?: string | null;
  source_type?: string | null;
}

export function getAlbumCaptureDate(photo: AlbumPhoto): string | null;
export function orderAlbumPhotosByDate<T extends AlbumPhoto>(photos: readonly T[], direction?: 'asc' | 'desc'): T[];
