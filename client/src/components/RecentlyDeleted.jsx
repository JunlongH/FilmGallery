import React, { useEffect, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Button, Spinner } from '@heroui/react';
import { buildUploadUrl, postJson, searchPhotos } from '../api';
import { refreshPhotoVisibility } from '../lib/photoVisibility';

const PAGE_SIZE = 48;

export default function RecentlyDeleted({ mode }) {
  const queryClient = useQueryClient();
  const [page, setPage] = useState(1);
  const [selected, setSelected] = useState(new Set());
  const [notice, setNotice] = useState('');
  const { data, isLoading, isError, refetch, isFetching } = useQuery({
    queryKey: ['deleted-photos', mode, page],
    queryFn: () => searchPhotos({ deleted: 'only', mode, page, pageSize: PAGE_SIZE }),
    staleTime: 0,
    refetchOnMount: 'always',
    refetchOnWindowFocus: 'always',
  });
  const photos = (Array.isArray(data?.data) ? data.data : []).filter(photo => photo.deleted_at);
  const unsupported = data?.data?.length > 0 && !photos.length;
  useEffect(() => {
    if (!isFetching && !isError && page > 1 && data?.data?.length === 0) {
      const lastPage = Math.max(1, Math.ceil(data.total / PAGE_SIZE));
      if (lastPage < page) {
        setPage(lastPage);
        setSelected(new Set());
      }
    }
  }, [data, page, isFetching, isError]);
  const visibleIds = new Set(photos.map(photo => photo.id));
  const selectedVisible = [...selected].filter(id => visibleIds.has(id));
  const restore = useMutation({
    mutationFn: async ids => {
      const result = await postJson('/api/photos/restore-batch', { photo_ids: ids });
      if (result?.ok !== true || !Array.isArray(result.restored_ids) || !Array.isArray(result.already_active_ids) || !Array.isArray(result.unavailable_ids)) {
        throw new Error('Unexpected restore response');
      }
      const reported = [...result.restored_ids, ...result.already_active_ids, ...result.unavailable_ids];
      const requested = new Set(ids);
      if (reported.length !== requested.size || new Set(reported).size !== requested.size || reported.some(id => !requested.has(id))) {
        throw new Error('Incomplete restore response. Refresh the list and retry.');
      }
      return result;
    },
    onSuccess: async (result, ids) => {
      const restored = result.restored_ids || [];
      const active = result.already_active_ids || [];
      const unavailable = result.unavailable_ids || [];
      const completed = new Set([...restored, ...active]);
      setSelected(new Set(ids.filter(id => !completed.has(id))));
      setNotice(`Restored ${restored.length}. Already active: ${active.length}. Unavailable: ${unavailable.length}.${unavailable.length ? ' You can retry unavailable photos.' : ''}`);
      await refreshPhotoVisibility(queryClient);
    },
    onError: error => setNotice(`Restore failed: ${error.message || 'Please try again.'}`),
  });

  const toggle = id => setSelected(previous => {
    const next = new Set(previous);
    if (next.has(id)) next.delete(id); else next.add(id);
    return next;
  });
  const changePage = next => { setSelected(new Set()); setNotice(''); setPage(next); };
  const restoreIds = ids => { setNotice(''); restore.mutate(ids); };

  return (
    <div className="h-full overflow-y-auto p-6 text-zinc-900 dark:text-zinc-100">
      <div className="flex flex-wrap items-center justify-between gap-4 mb-6">
        <div><h1 className="text-2xl font-semibold">Recently Deleted</h1><p className="text-sm text-zinc-500">Deleted {mode} photos can be restored here.</p></div>
        <div className="flex gap-2">
          <Button size="sm" variant="flat" isDisabled={!photos.length || restore.isPending} onPress={() => setSelected(new Set(photos.map(photo => photo.id)))}>Select page</Button>
          <Button size="sm" color="primary" isDisabled={!selectedVisible.length || restore.isPending || isFetching} onPress={() => restoreIds(selectedVisible)}>Restore selected ({selectedVisible.length})</Button>
        </div>
      </div>
      {notice && <p role="status" className="mb-4 text-sm text-zinc-600 dark:text-zinc-300">{notice}</p>}
      {isLoading ? <Spinner label="Loading deleted photos" /> : isError ? (
        <div role="alert">Could not load deleted photos. <Button size="sm" onPress={() => refetch()}>Retry</Button></div>
      ) : (
        <>
          {!photos.length && <p className="text-zinc-500">{unsupported ? 'Update the server to browse deleted photos.' : 'No deleted photos on this page.'}</p>}
          <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-5 xl:grid-cols-6 gap-4">
            {photos.map(photo => {
              const path = photo.positive_thumb_rel_path || photo.thumb_rel_path || photo.positive_rel_path || photo.full_rel_path || photo.negative_thumb_rel_path || photo.negative_rel_path;
              return <div key={photo.id} className="rounded-lg border border-zinc-200 dark:border-zinc-700 overflow-hidden">
                <label className="block cursor-pointer">
                  <div className="relative aspect-square bg-zinc-100 dark:bg-zinc-800">
                    {path && <img className="w-full h-full object-contain" src={buildUploadUrl(path)} alt="" loading="lazy" />}
                    <input className="absolute top-2 left-2 w-4 h-4" type="checkbox" checked={selected.has(photo.id)} onChange={() => toggle(photo.id)} disabled={restore.isPending} aria-label={`Select ${photo.original_filename || photo.filename || `photo ${photo.id}`}`} />
                  </div>
                  <span className="block truncate px-2 pt-2 text-sm">{photo.original_filename || photo.filename || `Photo ${photo.id}`}</span>
                </label>
                <div className="p-2"><Button size="sm" variant="flat" isDisabled={restore.isPending || isFetching} onPress={() => restoreIds([photo.id])}>Restore</Button></div>
              </div>;
            })}
          </div>
          <div className="flex items-center gap-3 mt-6">
            <Button size="sm" variant="flat" isDisabled={page === 1 || isFetching || restore.isPending} onPress={() => changePage(page - 1)}>Previous</Button>
            <span className="text-sm">Page {page}</span>
            <Button size="sm" variant="flat" isDisabled={!data?.hasMore || !photos.length || isFetching || restore.isPending} onPress={() => changePage(page + 1)}>Next</Button>
          </div>
        </>
      )}
    </div>
  );
}
