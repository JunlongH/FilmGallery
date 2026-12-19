// Keep loaded photos in order while matching the existing page boundaries.
export function removePhotoFromLoadedPages(pages, id) {
  const entries = [...pages.entries()].sort(([a], [b]) => a - b);
  const remaining = entries.flatMap(([, photos]) => photos).filter(photo => photo.id !== id);
  let offset = 0;
  return new Map(entries.map(([page, photos]) => {
    const slice = remaining.slice(offset, offset + photos.length);
    offset += photos.length;
    return [page, slice];
  }));
}
