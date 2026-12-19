export function libraryPhotoState({ data, isLoading, isFetching, isError, photoCount, hasFilters }) {
  const empty = data?.total === 0 && !isError && !isLoading && photoCount === 0;
  return {
    showInitialLoading: isLoading && photoCount === 0,
    showError: isError && !isFetching,
    showEmptyLibrary: empty && !hasFilters,
    showNoMatches: empty && !!hasFilters,
  };
}
