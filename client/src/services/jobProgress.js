export function classifyProgressError(error) {
  return error?.status === 404 ? 'missing' : 'offline';
}

export function retryablePhotoIds(progress) {
  const issues = progress.failedItems?.length ? progress.failedItems : (progress.errors || []);
  return [...new Set(issues.filter(item => !item.skipped && !item.uncertain).map(item => item.photoId).filter(id => id != null))];
}

export function selectRenderPhotoIds(rollPhotos, scope) {
  const photos = Array.isArray(rollPhotos) ? rollPhotos : Array.isArray(rollPhotos?.value) ? rollPhotos.value : [];
  const eligible = scope === 'no-positive' ? photos.filter(photo => !photo.positive_rel_path) : photos;
  return eligible.map(photo => photo.id).filter(id => id != null);
}
