export function refreshAlbumMembership(queryClient, albumId, photoIds) {
  const photos = new Set(photoIds.map(String));
  const target = String(albumId);
  const affected = ({ queryKey: [kind, id, , view] }) => {
    switch (kind) {
      case 'albums': return true;
      case 'album': return String(id) === target;
      case 'album-photos': return String(id) === target || view === 'recursive';
      case 'photo-albums': return photos.has(String(id));
      case 'album-photo-picker': return view === true;
      default: return false;
    }
  };
  queryClient.removeQueries({ predicate: query => !query.getObserversCount() && affected(query) });
  return queryClient.invalidateQueries({ predicate: affected });
}

export function albumAdditionCounts(result, ids) {
  const requested = new Set(ids.map(String)).size;
  const valid = result.valid_photos ?? requested;
  return {
    added: result.added,
    present: result.already_present ?? Math.max(0, valid - result.added),
    unavailable: result.unavailable ?? Math.max(0, requested - valid),
  };
}

export function albumAdditionSummary(result, ids) {
  const { added, present, unavailable } = albumAdditionCounts(result, ids);
  return [`${added} added`, present && `${present} already in album`, unavailable && `${unavailable} unavailable`].filter(Boolean).join(' · ');
}
