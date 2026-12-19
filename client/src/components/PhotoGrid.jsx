import React, { useState, useMemo, useCallback, useRef } from 'react';
import { Check } from 'lucide-react';
import AdaptivePhotoGrid from './AdaptivePhotoGrid';
import { buildUploadUrl } from '../api';
import HorizontalScroller from './HorizontalScroller';
import ImageViewer from './common/LazyImageViewer';
import { selectPhoto } from './photoSelection.mjs';

function GridTile({ photo, index, onClick, onKeyDown, onMount, renderTile, selection, fit }) {
  const tile = <PhotoThumb photo={photo} index={index} fit={fit} onClick={selection ? undefined : onClick} />;
  const content = renderTile ? renderTile(photo, index, tile) : tile;
  if (!selection) return content;
  const selected = selection.has(photo.id);
  return (
    <div className="relative w-full h-full group/select focus-visible:outline focus-visible:outline-2 focus-visible:outline-primary" role="checkbox" tabIndex={0}
      aria-checked={selected} aria-label={photo.caption || photo.filename || `Photo ${index + 1}`}
      ref={(node) => onMount?.(node, index)} data-selection-index={index}
      onClick={(event) => onClick(index, event)} onKeyDown={(event) => onKeyDown(event, index)}>
      {content}
      <div
        className={`pointer-events-none absolute inset-0 rounded-[4px] transition-shadow ${selected ? 'ring-2 ring-inset ring-primary' : ''}`}
      />
      <div
        className={[
          'absolute top-1.5 left-1.5 z-10 w-5 h-5 rounded-full border flex items-center justify-center transition-opacity',
          selected
            ? 'bg-primary border-primary text-white opacity-100'
            : 'bg-black/40 border-white/70 text-transparent opacity-0 group-hover/select:opacity-100',
        ].join(' ')}
      >
        <Check className="w-3.5 h-3.5" />
      </div>
    </div>
  );
}

function PhotoGridInner({ photos = [], horizontal = false, renderTile, selection = null, onSelectionChange }) {
  const [viewerIndex, setViewerIndex] = useState(null);
  const anchorRef = useRef(null);
  const containerRef = useRef(null);
  const gridRef = useRef(null);
  const pendingFocus = useRef(null);
  const handleMount = useCallback((node, index) => {
    if (node && pendingFocus.current === index) {
      pendingFocus.current = null;
      node.focus();
    }
  }, []);

  const liveRef = useRef({ photos, selection, onSelectionChange });
  liveRef.current = { photos, selection, onSelectionChange };

  // 稳定回调：PhotoThumb 的 React.memo 依赖此引用稳定性
  const handleThumbClick = useCallback((idx, event) => {
    const { photos: list, selection: sel, onSelectionChange: onChange } = liveRef.current;
    if (sel) {
      if (!list[idx] || !onChange) return;
      const result = selectPhoto(list, sel, idx, anchorRef.current, event?.shiftKey);
      anchorRef.current = result.anchor;
      onChange(result.selection);
      return;
    }
    setViewerIndex(idx);
  }, []);
  const handleKeyDown = useCallback((event, index) => {
    if (event.key === ' ' || event.key === 'Enter') {
      event.preventDefault();
      handleThumbClick(index, event);
      return;
    }
    if (!['ArrowRight', 'ArrowLeft', 'ArrowUp', 'ArrowDown'].includes(event.key)) return;
    const vertical = event.key === 'ArrowUp' || event.key === 'ArrowDown';
    if (vertical && !gridRef.current) return;
    const direction = event.key === 'ArrowDown' || event.key === 'ArrowRight' ? 1 : -1;
    const target = vertical ? gridRef.current.verticalNeighbor(index, direction)
      : Math.max(0, Math.min(liveRef.current.photos.length - 1, index + direction));
    event.preventDefault();
    if (event.shiftKey) {
      const { photos: list, selection: sel, onSelectionChange: onChange } = liveRef.current;
      if (sel && onChange) {
        const result = selectPhoto(list, sel, target, anchorRef.current, true, index);
        anchorRef.current = result.anchor;
        onChange(result.selection);
      }
    }
    pendingFocus.current = target;
    const mounted = containerRef.current?.querySelector(`[data-selection-index="${target}"]`);
    if (mounted) handleMount(mounted, target);
    else gridRef.current?.scrollToIndex(target);
  }, [handleThumbClick, handleMount]);
  const handleViewerClose = useCallback(id => {
    setViewerIndex(null);
    const index = liveRef.current.photos.findIndex(photo => photo.id === id);
    if (index < 0 || !gridRef.current) return;
    gridRef.current.scrollToIndex(index);
    requestAnimationFrame(() => {
      containerRef.current?.querySelector(`[data-adaptive-index="${index}"] [role="button"]`)?.focus({ preventScroll: true });
    });
  }, []);

  const renderThumb = useCallback((p, idx) => (
    <GridTile photo={p} index={idx} fit="contain" onClick={handleThumbClick} onKeyDown={handleKeyDown}
      onMount={handleMount} renderTile={renderTile} selection={selection} />
  ), [handleThumbClick, handleKeyDown, handleMount, renderTile, selection]);

  if (!Array.isArray(photos) || photos.length === 0) {
    return <div className="text-zinc-500 dark:text-zinc-400">No photos found.</div>;
  }

  if (horizontal) {
    return (
      <div ref={containerRef}>
        <HorizontalScroller height={220} padding={8} loop={photos.length >= 4} showEdges={photos.length >= 4}>
          {photos.map((p, idx) => (
            <div key={p.id || idx} style={{ width: 220, minWidth: 220, height: '100%' }}>
              {selection ? <GridTile photo={p} index={idx} onClick={handleThumbClick} onKeyDown={handleKeyDown} onMount={handleMount} renderTile={renderTile} selection={selection} /> : <PhotoThumb photo={p} index={idx} onClick={handleThumbClick} />}
            </div>
          ))}
        </HorizontalScroller>
        {viewerIndex !== null && (
          <ImageViewer images={photos} index={viewerIndex} onClose={handleViewerClose} />
        )}
      </div>
    );
  }

  return (
    <div ref={containerRef}>
      <AdaptivePhotoGrid ref={gridRef} photos={photos} renderPhoto={renderThumb} />
      {viewerIndex !== null && (
        <ImageViewer images={photos} preserveIdentity index={viewerIndex} onClose={handleViewerClose} />
      )}
    </div>
  );
}

const PhotoThumb = React.memo(function PhotoThumb({ photo, index, onClick, fit = 'cover' }) {
  const url = useMemo(() => {
    let candidate = null;
    if (photo.positive_thumb_rel_path) candidate = `/uploads/${photo.positive_thumb_rel_path}`;
    else if (photo.thumb_rel_path) candidate = `/uploads/${photo.thumb_rel_path}`;
    else if (photo.positive_rel_path) candidate = `/uploads/${photo.positive_rel_path}`;
    else if (photo.full_rel_path) candidate = `/uploads/${photo.full_rel_path}`;
    else if (photo.filename) candidate = photo.filename;
    return buildUploadUrl(candidate);
  }, [photo]);

  const handleClick = useCallback((event) => onClick?.(index, event), [onClick, index]);

  return (
    <div className="photo-item" onClick={handleClick} role={onClick ? 'button' : undefined} tabIndex={onClick ? 0 : undefined}
      aria-label={onClick ? (photo.caption || photo.filename || `Photo ${index + 1}`) : undefined}
      onKeyDown={onClick ? event => {
        if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); handleClick(event); }
      } : undefined} style={{ width: '100%', height: '100%' }}>
      <div className="photo-thumb" style={{ width: '100%', height: '100%' }}>
        <img src={url} alt={photo.caption || ''} loading="lazy" decoding="async" draggable={false} style={{ width:'100%', height:'100%', objectFit:fit, display:'block' }} />
      </div>
    </div>
  );
});

export default React.memo(PhotoGridInner);
