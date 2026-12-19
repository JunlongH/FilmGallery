export function isFavoritePhoto(photo?: { rating?: number | string | null }) {
  const rating = Number(photo?.rating);
  return Number.isFinite(rating) && Math.trunc(rating) !== 0;
}
