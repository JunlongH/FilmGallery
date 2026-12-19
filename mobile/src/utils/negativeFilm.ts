export function negativeFilmName(photo: { film_name?: string; film_type?: string }): string {
  return photo.film_name || photo.film_type || '未知';
}
