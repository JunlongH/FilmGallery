async function restoreAlbumsIndividually(ids, restoreAlbum) {
  const results = await Promise.allSettled(ids.map(id => restoreAlbum(id)));
  return {
    restored: ids.filter((_id, index) => results[index].status === 'fulfilled'),
    failed: ids.filter((_id, index) => results[index].status === 'rejected'),
  };
}

module.exports = { restoreAlbumsIndividually };
