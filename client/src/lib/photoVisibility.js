const ratingViews = new Set([
  'photos', 'library-photos', 'rollPhotos', 'favorites', 'album-photos',
  'album-photo-picker', 'tagPhotos',
]);
const collections = new Set([
  ...ratingViews, 'deleted-photos', 'photo-facets', 'tags',
  'roll', 'rolls', 'album', 'albums', 'photo-albums', 'digital-sessions',
  'quickStats', 'digitalOverviewStats', 'stats-summary', 'stats-gear',
  'stats-activity', 'stats-locations', 'stats-themes', 'stats-digital-cameras',
]);

export function refreshPhotoVisibility(queryClient, ratingOnly = false, additionalCollections = []) {
  const views = ratingOnly ? ratingViews : new Set([...collections, ...additionalCollections]);
  const affected = query => views.has(query.queryKey[0]);
  // Inactive lists use refetchOnMount: false in this app.
  queryClient.removeQueries({ predicate: query => !query.getObserversCount() && affected(query) });
  return queryClient.invalidateQueries({ predicate: affected });
}
