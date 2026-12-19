import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { useQueries, useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import {
  Button, Input, Select, SelectItem, Spinner,
  Modal, ModalContent, ModalHeader, ModalBody, ModalFooter,
} from '@heroui/react';
import {
  Images, Search, Heart, ChevronDown, ChevronRight, X,
  History, CheckSquare, Square, BookMarked, Trash2,
  CalendarDays, LayoutGrid,
} from 'lucide-react';
import {
  searchPhotos, getPhotoFacets, getDigitalSessions,
  getAlbums, addAlbumPhotos, updatePhoto, deletePhoto, getTags,
} from '../../api';
import { getCacheStrategy } from '../../lib';
import { groupPhotosByDate } from '../../lib/dateGroups';
import { refreshPhotoVisibility } from '../../lib/photoVisibility';
import { buildLibraryDateFilters } from '../../lib/libraryDateFilters.mjs';
import { unfiledCameraFilter } from '../../lib/unfiledCameraFilter.mjs';
import { agentUi } from '../AIPanel/agentUi.mjs';
import { libraryPhotoState } from '../../lib/libraryPhotoState.mjs';
import { albumAdditionSummary, refreshAlbumMembership } from '../../lib/albumMembership';
import PhotoGrid from '../PhotoGrid';
import AdaptivePhotoGrid from '../AdaptivePhotoGrid';
import usePhotoGridFocus from '../../hooks/usePhotoGridFocus';
import PhotoItem from '../PhotoItem';
import TagEditModal from '../TagEditModal';
import ImageViewer from '../common/LazyImageViewer';
import SelectedAlbumReview from './albums/SelectedAlbumReview';

const PAGE_SIZE = 100;

const SORT_OPTIONS = [
  { key: 'date_desc', label: 'Date taken (new→old)', sort: 'date_taken', order: 'desc' },
  { key: 'date_asc', label: 'Date taken (old→new)', sort: 'date_taken', order: 'asc' },
  { key: 'import_desc', label: 'Import time', sort: 'id', order: 'desc' },
];

const VIEW_MODE_KEY = 'libraryViewMode';
const GROUP_BY_KEY = 'libraryGroupBy';

function readPref(key, fallback) {
  try {
    const v = localStorage.getItem(key);
    return v === null ? fallback : v;
  } catch {
    return fallback;
  }
}

function writePref(key, value) {
  try { localStorage.setItem(key, value); } catch { /* ignore */ }
}

// Keep every loaded offset page subscribed. A removal on page one can move
// a photo across each later page boundary.
function combinePages(pages) {
  const rows = new Map();
  for (const result of pages) {
    for (const photo of result.data?.data || []) rows.set(photo.id, photo);
  }
  const data = pages[pages.length - 1].data;
  const libraryId = data?.libraryId && pages.every(page => page.data?.libraryId === data.libraryId) ? data.libraryId : null;
  return {
    photos: [...rows.values()], libraryId, data, total: data?.total ?? pages[0].data?.total ?? 0,
    isLoading: pages.some(result => result.isLoading),
    isFetching: pages.some(result => result.isFetching),
    isError: pages.some(result => result.isError),
  };
}

export default function LibraryView() {
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const [searchParams] = useSearchParams();

  const [keyword, setKeyword] = useState('');
  const [search, setSearch] = useState('');
  const [sortKey, setSortKey] = useState('date_desc');
  const [viewMode, setViewMode] = useState(() => {
    const v = readPref(VIEW_MODE_KEY, 'date');
    return v === 'grid' || v === 'date' ? v : 'date';
  });
  const [groupBy, setGroupBy] = useState(() => {
    const v = readPref(GROUP_BY_KEY, 'month');
    return v === 'month' || v === 'day' ? v : 'month';
  });
  const [favoriteOnly, setFavoriteOnly] = useState(false);
  const [unfiled, setUnfiled] = useState(false);
  const [yearsSel, setYearsSel] = useState([]);
  const [monthsSel, setMonthsSel] = useState([]);
  const [camerasSel, setCamerasSel] = useState([]);
  const [lensesSel, setLensesSel] = useState([]);
  const [sessionFilter, setSessionFilter] = useState(() => {
    const sid = searchParams.get('session_id');
    return sid ? { id: Number(sid), label: null } : null;
  });
  const [page, setPage] = useState(1);
  // Bound NAS reads when returning to a library with many pages already open.
  const readLanes = useRef(Array.from({ length: 4 }, () => Promise.resolve()));
  const [selectionMode, setSelectionMode] = useState(false);
  const [selection, setSelection] = useState(new Set());
  const [selectionLibrary, setSelectionLibrary] = useState(null);
  const [showAlbumPicker, setShowAlbumPicker] = useState(false);
  const [albumNotice, setAlbumNotice] = useState('');
  const [viewerIndex, setViewerIndex] = useState(null);
  const { setThumbnail, setGrid, restoreFocus } = usePhotoGridFocus();
  const returnToPhoto = useRef(null);
  const openedPhoto = useRef(null);

  useEffect(() => {
    if (viewerIndex !== null || returnToPhoto.current == null) return;
    const { id } = returnToPhoto.current;
    returnToPhoto.current = null;
    restoreFocus(id, openedPhoto.current);
    openedPhoto.current = null;
  }, [viewerIndex, restoreFocus]);
  const [editingTagsPhoto, setEditingTagsPhoto] = useState(null);

  const searchRef = useRef('');
  const selectionEpoch = useRef(0);
  const [batchError, setBatchError] = useState('');

  useEffect(() => {
    writePref(VIEW_MODE_KEY, viewMode);
  }, [viewMode]);

  useEffect(() => {
    writePref(GROUP_BY_KEY, groupBy);
  }, [groupBy]);

  useEffect(() => {
    const timer = setTimeout(() => {
      const next = keyword.trim();
      if (next !== searchRef.current) {
        searchRef.current = next;
        resetPages();
        setSearch(next);
      }
    }, 300);
    return () => clearTimeout(timer);
  }, [keyword]);

  const resetPages = useCallback(() => {
    selectionEpoch.current++;
    setAlbumNotice('');
    setBatchError('');
    setSelection(new Set());
    setShowAlbumPicker(false);
    setPage(1);
  }, []);

  function toggleValue(list, setList, value) {
    resetPages();
    setList(list.includes(value) ? list.filter(v => v !== value) : [...list, value]);
  }

  function changeViewMode(next) {
    if (next === viewMode) return;
    setViewMode(next);
    if (next === 'date' && sortKey === 'import_desc') {
      resetPages();
      setSortKey('date_desc');
    }
  }

  const effectiveSortKey = (viewMode === 'date' && sortKey === 'import_desc')
    ? 'date_desc'
    : sortKey;
  const sortSpec = SORT_OPTIONS.find(o => o.key === effectiveSortKey) || SORT_OPTIONS[0];
  const dateFilters = useMemo(
    () => buildLibraryDateFilters(yearsSel, monthsSel),
    [yearsSel, monthsSel]
  );

  const filtersKey = useMemo(() => JSON.stringify({
    q: search,
    sort: sortSpec.sort,
    order: sortSpec.order,
    favorite: favoriteOnly,
    unfiled,
    year: dateFilters.year || null,
    ym: dateFilters.ym || null,
    dateFilterEmpty: dateFilters.isEmpty,
    camera: [...camerasSel].sort(),
    lens: [...lensesSel].sort(),
    session_id: sessionFilter?.id || null,
  }), [search, sortSpec, favoriteOnly, unfiled, dateFilters, camerasSel, lensesSel, sessionFilter]);

  const { photos, libraryId: gridLibrary, data, total, isLoading, isFetching, isError } = useQueries({
    queries: Array.from({ length: page }, (_, index) => ({
      queryKey: ['library-photos', filtersKey, index + 1],
      queryFn: ({ signal }) => {
        if (dateFilters.isEmpty) return { data: [], total: 0, hasMore: false };
        const lane = index % readLanes.current.length;
        const read = readLanes.current[lane].then(() => {
          signal.throwIfAborted();
          return searchPhotos({
            mode: 'digital',
            include_library_id: '1',
            page: index + 1,
            pageSize: PAGE_SIZE,
            q: search || undefined,
            sort: sortSpec.sort,
            order: sortSpec.order,
            favorite: favoriteOnly ? 'true' : undefined,
            album_id: unfiled ? 'none' : undefined,
            year: dateFilters.year,
            // Preserve exact YYYY-MM matches from the year/month facet.
            ym: dateFilters.ym,
            camera: camerasSel.length ? camerasSel : undefined,
            lens: lensesSel.length ? lensesSel.join(',') : undefined,
            session_id: sessionFilter?.id || undefined,
          }, { signal });
        });
        readLanes.current[lane] = read.catch(() => {});
        return read;
      },
      ...getCacheStrategy('digitalPhotos'),
      refetchOnWindowFocus: 'always',
      refetchOnMount: 'always',
    })),
    combine: combinePages,
  });
  const refetch = () => queryClient.refetchQueries({ queryKey: ['library-photos', filtersKey], type: 'active' });
  useEffect(() => {
    if (page > 1 && data && !data.data.length && !isFetching && !isError) {
      setPage(Math.max(1, Math.min(page, Math.ceil(data.total / (data.pageSize || PAGE_SIZE)))));
    }
  }, [page, data, isFetching, isError]);

  useEffect(() => {
    if (!data || isFetching || isError || !selection.size) return;
    const visible = new Set(photos.map(photo => photo.id));
    const remaining = [...selection].filter(id => visible.has(id));
    if (remaining.length !== selection.size) setSelection(new Set(remaining));
  }, [data, photos, isFetching, isError, selection]);

  const { data: facets } = useQuery({
    queryKey: ['photo-facets', 'digital'],
    queryFn: () => getPhotoFacets({ mode: 'digital' }),
    ...getCacheStrategy('digitalPhotos'),
  });

  useLayoutEffect(() => {
    if (!facets?.cameras?.length || selectionMode || viewerIndex !== null || editingTagsPhoto || showAlbumPicker) return;
    return agentUi.register('library_search', {
      active: 'digital_library',
      actions: { find_unfiled_by_camera(message) {
        const filter = unfiledCameraFilter(message, facets.cameras);
        if (filter.notice) return filter;
        resetPages();
        setKeyword('');
        searchRef.current = '';
        setSearch('');
        setYearsSel([filter.year]);
        setMonthsSel([]);
        setCamerasSel([filter.camera]);
        setLensesSel([]);
        setSessionFilter(null);
        setFavoriteOnly(false);
        setUnfiled(true);
        return { notice: `已按拍摄年 ${filter.year}、相机「${filter.camera}」、未加入任何有效相册筛选。结果显示在图库中。` };
      } },
    });
  }, [facets, selectionMode, viewerIndex, editingTagsPhoto, showAlbumPicker, resetPages, filtersKey, keyword]);

  const { data: sessions = [] } = useQuery({
    queryKey: ['digital-sessions'],
    queryFn: () => getDigitalSessions(),
    ...getCacheStrategy('digitalSessions'),
  });

  const { data: allTags = [] } = useQuery({
    queryKey: ['tags'],
    queryFn: getTags,
    ...getCacheStrategy('tags'),
  });

  const dateSections = useMemo(() => {
    if (viewMode !== 'date') return [];
    const raw = groupPhotosByDate(photos, groupBy, 'Unknown date');
    let offset = 0;
    return raw.map(s => {
      const out = { ...s, startIndex: offset };
      offset += s.photos.length;
      return out;
    });
  }, [photos, groupBy, viewMode]);

  const hasMore = data?.hasMore ?? false;

  const sessionLabel = useMemo(() => {
    if (!sessionFilter) return null;
    if (sessionFilter.label) return sessionFilter.label;
    const row = sessions.find(s => s.id === sessionFilter.id);
    return row?.label || row?.session_date || `Session #${sessionFilter.id}`;
  }, [sessionFilter, sessions]);

  const hasRailFilter = yearsSel.length > 0 || monthsSel.length > 0
    || camerasSel.length > 0 || lensesSel.length > 0 || favoriteOnly || unfiled;

  function clearFilters() {
    resetPages();
    setUnfiled(false);
    setYearsSel([]);
    setMonthsSel([]);
    setCamerasSel([]);
    setLensesSel([]);
    setFavoriteOnly(false);
  }

  function applyLastImport() {
    const latest = sessions[0];
    if (!latest) return;
    resetPages();
    setSessionFilter({ id: latest.id, label: latest.label || latest.session_date || `Session #${latest.id}` });
  }

  function toggleSelectionMode() {
    selectionEpoch.current++;
    setBatchError('');
    setSelectionMode(prev => !prev);
    setSelection(new Set());
  }

  function updateVisiblePages(ids, fields, remove) {
    queryClient.setQueriesData({ queryKey: ['library-photos', filtersKey] }, old => {
      if (!old || !old.data.some(photo => ids.has(photo.id))) return old;
      const rows = remove ? old.data.filter(photo => !ids.has(photo.id))
        : old.data.map(photo => ids.has(photo.id) ? { ...photo, ...fields } : photo);
      return { ...old, data: rows };
    });
  }

  const batchMutation = useMutation({
    mutationFn: async ({ ids, action, rating }) => {
      const succeeded = new Set();
      for (let i = 0; i < ids.length; i += 5) {
        const batch = ids.slice(i, i + 5);
        const results = await Promise.allSettled(batch.map(id =>
          action === 'delete' ? deletePhoto(id) : updatePhoto(id, { rating })));
        results.forEach((result, index) => {
          if (result.status === 'fulfilled') succeeded.add(batch[index]);
        });
      }
      return succeeded;
    },
    onSuccess: (succeeded, { ids, action, rating, epoch }) => {
      const deleting = action === 'delete';
      if (selectionEpoch.current === epoch) {
        updateVisiblePages(succeeded, { rating }, deleting || (favoriteOnly && !rating));
        setSelection(prev => new Set([...prev].filter(id => !succeeded.has(id))));
      }
      refreshPhotoVisibility(queryClient, !deleting);
      if (selectionEpoch.current !== epoch || succeeded.size === ids.length) return;
      const verb = deleting ? 'Removed' : 'Updated';
      setBatchError(`${verb} ${succeeded.size} of ${ids.length} photos. ${ids.length - succeeded.size} failed. Retry the remaining photos using the same action.`);
    },
  });

  function startBatch(action, rating) {
    if (batchMutation.isPending || !selection.size) return;
    setBatchError('');
    batchMutation.mutate({ ids: [...selection], action, rating, epoch: selectionEpoch.current });
  }

  const addToAlbumMutation = useMutation({
    retry: false,
    mutationFn: ({ album, ids }) => addAlbumPhotos(album.id, ids),
    onSuccess: (result, { album, ids, epoch }) => {
      refreshAlbumMembership(queryClient, album.id, ids);
      if (selectionEpoch.current !== epoch) return;
      setAlbumNotice(`${album.title} · ${albumAdditionSummary(result, ids)}`);
      setSelection(new Set());
      setShowAlbumPicker(false);
    },
    onError: error => {
      if (error.status === 404) queryClient.invalidateQueries({ queryKey: ['albums'] });
    },
  });

  function openAlbumPicker() {
    selectionEpoch.current++;
    addToAlbumMutation.reset();
    setAlbumNotice('');
    setShowAlbumPicker(true);
  }

  function closeAlbumPicker() {
    selectionEpoch.current++;
    setShowAlbumPicker(false);
  }

  function submitAlbum(album) {
    if (!selection.size || addToAlbumMutation.isPending) return;
    addToAlbumMutation.mutate({ album, ids: [...selection], epoch: selectionEpoch.current });
  }

  const updatePhotoMutation = useMutation({
    mutationFn: ({ id, data }) => updatePhoto(id, data),
    onSuccess: (_res, { id, data }) => {
      if (data.tags) {
        window.dispatchEvent(new Event('refresh-tags'));
      } else {
        updateVisiblePages(new Set([id]), data, favoriteOnly && data.rating === 0);
      }
      refreshPhotoVisibility(queryClient, data.rating !== undefined);
    },
  });

  function removeDeletedPhoto(id) {
    updateVisiblePages(new Set([id]), {}, true);
    setSelection(prev => new Set([...prev].filter(selected => selected !== id)));
    refreshPhotoVisibility(queryClient);
  }

  const singleDeleteMutation = useMutation({
    mutationFn: (id) => deletePhoto(id),
    onSuccess: (_res, id) => {
      removeDeletedPhoto(id);
    },
  });

  function handleDeleteOne(photoId) {
    if (window.confirm('Delete this photo? It will be removed from the library (disk files are kept).')) {
      singleDeleteMutation.mutate(photoId);
    }
  }

  function handleBatchDelete() {
    const ids = [...selection];
    if (ids.length === 0) return;
    if (window.confirm(`Delete the ${ids.length} selected photo(s)? They will be removed from the library (disk files are kept).`)) {
      startBatch('delete');
    }
  }

  const photoState = libraryPhotoState({ data, isLoading, isFetching, isError, photoCount: photos.length,
    hasFilters: hasRailFilter || !!sessionFilter || !!search });
  const clearReviewedSelection = useCallback(() => {
    selectionEpoch.current++;
    setSelection(new Set());
    setShowAlbumPicker(false);
  }, []);
  const livePhotoIds = useMemo(() => new Set(photos.map(photo => photo.id)), [photos]);
  useLayoutEffect(() => {
    if (selection.size && gridLibrary && selectionLibrary !== gridLibrary) clearReviewedSelection();
  }, [selection, selectionLibrary, gridLibrary, clearReviewedSelection]);
  const albumReview = <SelectedAlbumReview selection={selection} libraryId={gridLibrary} clearSelection={clearReviewedSelection}
    eligible={selectionMode && viewerIndex === null && !showAlbumPicker && !editingTagsPhoto && !isError &&
      !!gridLibrary && selectionLibrary === gridLibrary &&
      !batchMutation.isPending && !addToAlbumMutation.isPending && [...selection].every(id => livePhotoIds.has(id))} />;

  if (photoState.showEmptyLibrary) {
    return (
      <div className="flex flex-col min-h-full bg-white dark:bg-zinc-900 text-zinc-900 dark:text-zinc-100 p-6 md:p-8">
        <div className="mb-8">
          <h2 className="text-3xl font-bold tracking-tight">Library</h2>
          <p className="text-zinc-500 dark:text-zinc-400 mt-1">Your digital photo collection</p>
          {albumReview}
        </div>
        <div className="flex-1 flex flex-col items-center justify-center text-center">
          <div className="w-24 h-24 rounded-full bg-zinc-100/50 dark:bg-zinc-800/50 flex items-center justify-center mb-6">
            <Images className="w-12 h-12 text-zinc-300 dark:text-zinc-600" />
          </div>
          <h3 className="text-xl font-semibold mb-2">No Photos Yet</h3>
          <p className="text-zinc-500 dark:text-zinc-400 max-w-md mb-6">
            Import your first digital photos to get started.
          </p>
          <Button color="primary" variant="flat" onPress={() => navigate('/digital-import')}>
            Import Digital Photos
          </Button>
        </div>
      </div>
    );
  }

  return (
    <div className="flex flex-col min-h-full bg-white dark:bg-zinc-900 text-zinc-900 dark:text-zinc-100 p-6 md:p-8">
      <div className="flex items-start justify-between mb-6 gap-4 flex-wrap">
        <div>
          <h2 className="text-3xl font-bold tracking-tight">Library</h2>
          <p className="text-zinc-500 dark:text-zinc-400 mt-1">{total} photos</p>
        </div>
        <div className="flex items-center gap-2 flex-wrap justify-end">
          <div className="inline-flex items-center gap-1 rounded-lg border border-zinc-200 dark:border-zinc-700 p-0.5">
            <Button
              size="sm"
              radius="sm"
              variant={viewMode === 'date' ? 'solid' : 'light'}
              color={viewMode === 'date' ? 'primary' : 'default'}
              onPress={() => changeViewMode('date')}
            >
              <CalendarDays className="w-3.5 h-3.5" /> By date
            </Button>
            <Button
              size="sm"
              radius="sm"
              variant={viewMode === 'grid' ? 'solid' : 'light'}
              color={viewMode === 'grid' ? 'primary' : 'default'}
              onPress={() => changeViewMode('grid')}
            >
              <LayoutGrid className="w-3.5 h-3.5" /> Grid
            </Button>
          </div>
          {viewMode === 'date' && (
            <div className="inline-flex items-center gap-1 rounded-lg border border-zinc-200 dark:border-zinc-700 p-0.5">
              <Button
                size="sm"
                radius="sm"
                variant={groupBy === 'month' ? 'solid' : 'light'}
                color={groupBy === 'month' ? 'primary' : 'default'}
                onPress={() => setGroupBy('month')}
              >
                Month
              </Button>
              <Button
                size="sm"
                radius="sm"
                variant={groupBy === 'day' ? 'solid' : 'light'}
                color={groupBy === 'day' ? 'primary' : 'default'}
                onPress={() => setGroupBy('day')}
              >
                Day
              </Button>
            </div>
          )}
          <Input
            value={keyword}
            onValueChange={setKeyword}
            placeholder="Search photos"
            startContent={<Search className="w-4 h-4 text-zinc-400" />}
            isClearable
            size="sm"
            className="w-52"
          />
          <Select
            size="sm"
            aria-label="Sort"
            className="w-44"
            selectedKeys={[sortKey]}
            onSelectionChange={(keys) => {
              const key = [...keys][0];
              if (!key || key === sortKey) return;
              resetPages();
              setSortKey(key);
            }}
          >
            {SORT_OPTIONS.map(o => (
              <SelectItem
                key={o.key}
                textValue={o.label}
                isDisabled={viewMode === 'date' && o.key === 'import_desc'}
              >
                {o.label}
              </SelectItem>
            ))}
          </Select>
          <Button
            size="sm"
            variant={favoriteOnly ? 'solid' : 'flat'}
            color={favoriteOnly ? 'danger' : 'default'}
            onPress={() => {
              resetPages();
              setFavoriteOnly(v => !v);
            }}
          >
            <Heart className={`w-4 h-4 ${favoriteOnly ? 'fill-current' : ''}`} /> Favorites
          </Button>
          <Button
            size="sm"
            variant="flat"
            isDisabled={sessions.length === 0}
            onPress={applyLastImport}
          >
            <History className="w-4 h-4" /> Last import
          </Button>
          <Button
            size="sm"
            variant={selectionMode ? 'solid' : 'flat'}
            color={selectionMode ? 'primary' : 'default'}
            onPress={toggleSelectionMode}
          >
            {selectionMode ? <CheckSquare className="w-4 h-4" /> : <Square className="w-4 h-4" />} Select
          </Button>
          {albumReview}
        </div>
      </div>

      {batchError && <p role="alert" className="text-sm text-danger mb-3">{batchError}</p>}
      <div className="flex gap-6 items-start">
        <aside className="w-56 shrink-0">
          <div className="flex items-center justify-between mb-3">
            <span className="text-sm font-semibold">Filters</span>
            {hasRailFilter && (
              <button
                type="button"
                onClick={clearFilters}
                className="text-xs text-primary hover:underline"
              >
                Clear filters
              </button>
            )}
          </div>
          <label className="mb-3 flex items-center gap-2 text-sm">
            <input type="checkbox" checked={unfiled} onChange={event => { resetPages(); setUnfiled(event.target.checked); }} />
            未加入任何相册
          </label>
          <FilterSection title="Date" defaultOpen>
            {(facets?.years || []).map(y => (
              <YearGroup
                key={y.year}
                year={y}
                yearsSel={yearsSel}
                monthsSel={monthsSel}
                onToggleYear={() => toggleValue(yearsSel, setYearsSel, y.year)}
                onToggleMonth={(m) => toggleValue(monthsSel, setMonthsSel, `${y.year}-${m.month}`)}
              />
            ))}
            {facets && (facets.years || []).length === 0 && (
              <div className="text-xs text-zinc-400 dark:text-zinc-500 px-1">No date taken info</div>
            )}
          </FilterSection>
          <FilterSection title="Camera">
            <FacetValueList
              rows={facets?.cameras || []}
              selected={camerasSel}
              onToggle={(v) => toggleValue(camerasSel, setCamerasSel, v)}
            />
          </FilterSection>
          <FilterSection title="Lens">
            <FacetValueList
              rows={facets?.lenses || []}
              selected={lensesSel}
              onToggle={(v) => toggleValue(lensesSel, setLensesSel, v)}
            />
          </FilterSection>
        </aside>

        <main className="flex-1 min-w-0">
          {sessionFilter && (
            <div className="mb-4">
              <span className="inline-flex items-center gap-1.5 rounded-full bg-primary/10 text-primary px-3 py-1 text-xs">
                Last import: {sessionLabel}
                <button
                  type="button"
                  aria-label="Clear session filter"
                  onClick={() => {
                    resetPages();
                    setSessionFilter(null);
                  }}
                  className="hover:text-primary/70"
                >
                  <X className="w-3.5 h-3.5" />
                </button>
              </span>
            </div>
          )}

          {photoState.showError && (
            <div role="alert" className="flex items-center justify-between gap-4 rounded-lg border border-red-300 dark:border-red-800 p-4 mb-4 text-sm text-red-700 dark:text-red-300">
              <span>Could not load {page === 1 ? 'photos' : 'more photos'}. Please try again.</span>
              <Button size="sm" variant="flat" onPress={() => refetch()}>Retry</Button>
            </div>
          )}
          {photoState.showInitialLoading ? (
            <div className="flex justify-center py-16">
              <Spinner size="lg" color="primary" />
            </div>
          ) : photoState.showNoMatches ? (
            <div className="py-16 text-center text-sm text-zinc-500 dark:text-zinc-400">
              No matching photos — try adjusting your filters.
            </div>
          ) : photos.length > 0 ? (
            <>
              {selectionMode ? (
                <PhotoGrid
                  photos={photos}
                  selection={selection}
                  onSelectionChange={next => { setSelectionLibrary(gridLibrary); setSelection(next); }}
                />
              ) : viewMode === 'date' ? (
                <div>
                  {dateSections.flatMap(section => [
                    <h3
                      key={`${section.key}-h`}
                      className="text-sm font-semibold text-zinc-600 dark:text-zinc-300 mt-6 mb-3 first:mt-0"
                    >
                      {section.label}
                      <span className="ml-1.5 text-zinc-400 dark:text-zinc-500 font-normal">· {section.photos.length}</span>
                    </h3>,
                    <AdaptivePhotoGrid key={`${section.key}-g`} className="mb-6" photos={section.photos} gallerySize={photos.length}
                      ref={grid => setGrid(section.key, section.photos, grid)} renderPhoto={(p, i) => (
                      <PhotoItem
                        key={p.id}
                        thumbnailRef={node => setThumbnail(p.id, node)}
                        p={p}
                        index={section.startIndex + i}
                        viewMode="positive"
                        onSelect={(idx) => { openedPhoto.current = p.id; setViewerIndex(idx); }}
                        onUpdatePhoto={(photoId, data) => updatePhotoMutation.mutate({ id: photoId, data })}
                        onEditTags={(photo) => setEditingTagsPhoto(photo)}
                        onDeletePhoto={handleDeleteOne}
                      />
                    )} />,
                  ])}
                </div>
              ) : (
                <AdaptivePhotoGrid photos={photos} ref={grid => setGrid('all', photos, grid)} renderPhoto={(p, idx) => (
                  <PhotoItem
                    key={p.id}
                    thumbnailRef={node => setThumbnail(p.id, node)}
                    p={p}
                    index={idx}
                    viewMode="positive"
                    onSelect={(i) => { openedPhoto.current = p.id; setViewerIndex(i); }}
                    onUpdatePhoto={(photoId, data) => updatePhotoMutation.mutate({ id: photoId, data })}
                    onEditTags={(photo) => setEditingTagsPhoto(photo)}
                    onDeletePhoto={handleDeleteOne}
                  />
                )} />
              )}
              <div className="flex flex-col items-center gap-2 mt-6">
                <span className="text-xs text-zinc-500 dark:text-zinc-400">
                  {photos.length} / {total} loaded
                </span>
                {hasMore && !isError && (
                  <Button
                    size="sm"
                    variant="flat"
                    isLoading={isFetching}
                    onPress={() => setPage(p => p + 1)}
                  >
                    Load more
                  </Button>
                )}
              </div>
            </>
          ) : null}
        </main>
      </div>

      {selectionMode && selection.size > 0 && (
        <div className="fixed bottom-4 left-1/2 -translate-x-1/2 z-50 flex items-center gap-2 rounded-xl bg-white dark:bg-zinc-800 shadow-lg border border-zinc-200 dark:border-zinc-700 px-4 py-2">
          <span className="text-sm text-zinc-600 dark:text-zinc-300 mr-1">{selection.size} selected</span>
          <Button size="sm" variant="flat" isDisabled={batchMutation.isPending} onPress={openAlbumPicker}>
            <BookMarked className="w-4 h-4" /> Add to album
          </Button>
          <Button
            size="sm"
            variant="flat"
            isDisabled={batchMutation.isPending}
            isLoading={batchMutation.isPending && batchMutation.variables?.rating === 1}
            onPress={() => startBatch('favorite', 1)}
          >
            <Heart className="w-4 h-4" /> Favorite
          </Button>
          <Button
            size="sm"
            variant="flat"
            isDisabled={batchMutation.isPending}
            isLoading={batchMutation.isPending && batchMutation.variables?.rating === 0}
            onPress={() => startBatch('favorite', 0)}
          >
            <Heart className="w-4 h-4" /> Unfavorite
          </Button>
          <Button
            size="sm"
            variant="flat"
            color="danger"
            isDisabled={batchMutation.isPending}
            isLoading={batchMutation.isPending && batchMutation.variables?.action === 'delete'}
            onPress={handleBatchDelete}
          >
            <Trash2 className="w-4 h-4" /> Delete
          </Button>
          <Button size="sm" variant="light" onPress={() => { selectionEpoch.current++; setBatchError(''); setSelection(new Set()); }}>
            Clear
          </Button>
        </div>
      )}

      {editingTagsPhoto && (
        <TagEditModal
          photo={editingTagsPhoto}
          allTags={allTags}
          onClose={() => setEditingTagsPhoto(null)}
          onSave={async (photoId, newTags) => {
            try {
              await updatePhotoMutation.mutateAsync({ id: photoId, data: { tags: newTags } });
            } catch (err) {
              console.error('[LibraryView] Failed to save tags:', err);
            }
            setEditingTagsPhoto(null);
          }}
        />
      )}

      {viewerIndex !== null && (
        <ImageViewer images={photos} index={viewerIndex} preserveIdentity onPhotoUpdate={change => change?.rating === undefined && queryClient.invalidateQueries({ queryKey: ['library-photos'] })} onPhotoDeleted={removeDeletedPhoto} onClose={(id) => {
          returnToPhoto.current = { id };
          setViewerIndex(null);
        }} />
      )}

      <AlbumPickerModal
        isOpen={showAlbumPicker}
        onClose={closeAlbumPicker}
        isPending={addToAlbumMutation.isPending}
        error={addToAlbumMutation.error}
        failedAlbum={addToAlbumMutation.variables?.album}
        onPick={submitAlbum}
      />
      {albumNotice && (
        <div role="status" className="fixed bottom-4 right-4 z-50 flex items-center gap-2 rounded-lg bg-zinc-900 px-4 py-2 text-sm text-white shadow-lg">
          {albumNotice}
          <button type="button" aria-label="Dismiss" onClick={() => setAlbumNotice('')}><X size={16} /></button>
        </div>
      )}
    </div>
  );
}

function FilterSection({ title, defaultOpen = false, children }) {
  const [open, setOpen] = useState(defaultOpen);
  return (
    <div className="mb-3">
      <button
        type="button"
        onClick={() => setOpen(v => !v)}
        className="flex items-center gap-1 w-full text-left text-sm font-medium text-zinc-700 dark:text-zinc-300 py-1"
      >
        {open ? <ChevronDown className="w-4 h-4" /> : <ChevronRight className="w-4 h-4" />}
        {title}
      </button>
      {open && <div className="mt-1 pl-1 max-h-64 overflow-y-auto">{children}</div>}
    </div>
  );
}

function YearGroup({ year, yearsSel, monthsSel, onToggleYear, onToggleMonth }) {
  const [open, setOpen] = useState(false);
  const yearActive = yearsSel.includes(year.year);
  return (
    <div>
      <div className="flex items-center gap-1 py-0.5">
        <button
          type="button"
          onClick={() => setOpen(v => !v)}
          className="p-0.5 text-zinc-400 hover:text-zinc-600 dark:hover:text-zinc-200"
        >
          {open ? <ChevronDown className="w-3.5 h-3.5" /> : <ChevronRight className="w-3.5 h-3.5" />}
        </button>
        <button
          type="button"
          onClick={onToggleYear}
          className={`flex-1 flex items-center justify-between rounded px-1.5 py-0.5 text-xs ${yearActive ? 'bg-primary/10 text-primary font-medium' : 'text-zinc-600 dark:text-zinc-300 hover:bg-zinc-100 dark:hover:bg-zinc-800'}`}
        >
          <span>{year.year}</span>
          <span className="text-zinc-400 dark:text-zinc-500">{year.count}</span>
        </button>
      </div>
      {open && (
        <div className="pl-6">
          {(year.months || []).map(m => {
            const key = `${year.year}-${m.month}`;
            const active = monthsSel.includes(key);
            return (
              <button
                key={key}
                type="button"
                onClick={() => onToggleMonth(m)}
                className={`w-full flex items-center justify-between rounded px-1.5 py-0.5 text-xs ${active ? 'bg-primary/10 text-primary font-medium' : 'text-zinc-500 dark:text-zinc-400 hover:bg-zinc-100 dark:hover:bg-zinc-800'}`}
              >
                <span>{Number(m.month)}</span>
                <span className="text-zinc-400 dark:text-zinc-500">{m.count}</span>
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}

function FacetValueList({ rows, selected, onToggle }) {
  if (!rows.length) {
    return <div className="text-xs text-zinc-400 dark:text-zinc-500 px-1">No data</div>;
  }
  return (
    <div className="flex flex-wrap gap-1.5 py-0.5">
      {rows.map(row => {
        const active = selected.includes(row.value);
        return (
          <button
            key={row.value}
            type="button"
            onClick={() => onToggle(row.value)}
            className={`rounded-full border px-2 py-0.5 text-xs ${active ? 'border-primary bg-primary/10 text-primary' : 'border-zinc-200 dark:border-zinc-700 text-zinc-600 dark:text-zinc-300 hover:border-zinc-400 dark:hover:border-zinc-500'}`}
          >
            {row.value} <span className="text-zinc-400 dark:text-zinc-500">{row.count}</span>
          </button>
        );
      })}
    </div>
  );
}

function AlbumPickerModal({ isOpen, onClose, error, failedAlbum, isPending, onPick }) {
  const { data: albums = [], isLoading, isError, refetch } = useQuery({
    queryKey: ['albums'],
    queryFn: () => getAlbums(),
    enabled: isOpen,
    ...getCacheStrategy('digitalAlbums'),
  });

  return (
    <Modal isOpen={isOpen} onClose={onClose} size="md" scrollBehavior="inside">
      <ModalContent>
        <ModalHeader>Add to album</ModalHeader>
        <ModalBody>
          {error && <div role="alert" className="text-sm text-danger">
            Could not add photos to {failedAlbum?.title}. {error.message}
            {failedAlbum && albums.some(album => album.id === failedAlbum.id) && (
              <Button size="sm" variant="light" onPress={() => onPick(failedAlbum)}>Retry</Button>
            )}
          </div>}
          {isLoading ? (
            <div className="flex justify-center py-10">
              <Spinner size="lg" color="primary" />
            </div>
          ) : isError ? (
            <div role="alert">Could not load albums. <Button size="sm" onPress={() => refetch()}>Reload albums</Button></div>
          ) : albums.length === 0 ? (
            <div className="py-10 text-center text-sm text-zinc-500 dark:text-zinc-400">
              No albums yet — create one on the Albums page first.
            </div>
          ) : (
            <div className="flex flex-col gap-1">
              {albums.map(album => (
                <button
                  key={album.id}
                  type="button"
                  disabled={isPending}
                  onClick={() => onPick(album)}
                  className="flex items-center justify-between rounded-lg px-3 py-2 text-left text-sm hover:bg-zinc-100 dark:hover:bg-zinc-800 disabled:opacity-50"
                >
                  <span className="truncate">{album.title}</span>
                  <span className="text-xs text-zinc-400 dark:text-zinc-500 shrink-0 ml-2">
                    {album.photo_count ?? 0}
                  </span>
                </button>
              ))}
            </div>
          )}
        </ModalBody>
        <ModalFooter>
          <Button variant="light" onPress={onClose}>Cancel</Button>
        </ModalFooter>
      </ModalContent>
    </Modal>
  );
}
