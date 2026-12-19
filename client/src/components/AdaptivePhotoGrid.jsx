import React, { forwardRef, useCallback, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { layoutPhotos } from '../lib/adaptivePhotoLayout.mjs';

function estimatedRatio(photo, variant) {
  const width = Number(photo.width), height = Number(photo.height);
  if (variant === 'negative' || !(width > 0 && height > 0 && Number.isFinite(width / height))) return 1.5;
  return [5, 6, 7, 8].includes(Number(photo.orientation)) ? height / width : width / height;
}

function scrollParent(node) {
  for (let parent = node.parentElement; parent && parent !== document.body; parent = parent.parentElement) {
    if (/^(auto|scroll|overlay)$/.test(getComputedStyle(parent).overflowY)) return parent;
  }
  return window;
}

function viewport(grid, parent) {
  const gridTop = grid.getBoundingClientRect().top;
  if (parent === window) return { top: -gridTop, height: window.innerHeight };
  return { top: parent.getBoundingClientRect().top + parent.clientTop - gridTop, height: parent.clientHeight };
}

function firstAfter(length, predicate) {
  let low = 0, high = length;
  while (low < high) {
    const mid = Math.floor((low + high) / 2);
    if (predicate(mid)) high = mid;
    else low = mid + 1;
  }
  return low;
}

function verticalNeighbor(items, index, direction) {
  const source = items[index];
  if (!source) return index;
  let best = index, smallestGap = Infinity, nearestX = Infinity;
  const midX = source.x + source.width / 2;
  for (let i = 0; i < items.length; i++) {
    const rect = items[i];
    const gap = direction > 0 ? rect.y - (source.y + source.height) : source.y - (rect.y + rect.height);
    if (gap < -0.5 || gap > smallestGap + 0.5) continue;
    const distanceX = Math.max(rect.x - midX, midX - (rect.x + rect.width), 0);
    if (gap < smallestGap - 0.5 || distanceX < nearestX) {
      best = i;
      smallestGap = gap;
      nearestX = distanceX;
    }
  }
  return best;
}

const AdaptivePhotoGrid = forwardRef(function AdaptivePhotoGrid({
  photos, renderPhoto, className = '', imageVariant = 'positive', targetHeight = 175, gap = 6, virtualize = true,
  gallerySize = photos.length,
}, ref) {
  const grid = useRef(null);
  const scroll = useRef(null);
  const frame = useRef(0);
  const previous = useRef(null);
  const [width, setWidth] = useState(0);
  const [revision, setRevision] = useState(0);
  const [range, setRange] = useState([0, 0]);
  const [focused, setFocused] = useState(null);
  const windowed = virtualize && gallerySize > 400;
  const measured = useMemo(() => new WeakMap(), [imageVariant]);
  const ratios = useMemo(() => photos.map(p => measured.get(p) ?? estimatedRatio(p, imageVariant)),
    [photos, measured, revision, imageVariant]);
  const layout = useMemo(() => width > 0 ? layoutPhotos(ratios, width, { targetHeight, gap }) : { items: [], height: 0 },
    [ratios, width, targetHeight, gap]);
  const bottoms = useMemo(() => {
    let bottom = 0;
    return layout.items.map(rect => (bottom = Math.max(bottom, rect.y + rect.height)));
  }, [layout]);

  useLayoutEffect(() => {
    const el = grid.current;
    scroll.current = scrollParent(el);
    const measure = () => setWidth(el.clientWidth);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => { observer.disconnect(); cancelAnimationFrame(frame.current); };
  }, []);

  const updateRange = useCallback(() => {
    if (!windowed) return;
    const { top, height } = viewport(grid.current, scroll.current);
    const extra = Math.max(targetHeight * 3, height / 2);
    const first = firstAfter(bottoms.length, i => bottoms[i] > top - extra);
    const end = firstAfter(layout.items.length, i => layout.items[i].y > top + height + extra);
    setRange(old => old[0] === first && old[1] === end ? old : [first, end]);
  }, [windowed, layout, bottoms, targetHeight]);

  useLayoutEffect(() => {
    const old = previous.current;
    const parent = scroll.current;
    const { top } = viewport(grid.current, parent);
    if (old && old.layout !== layout && top > 0 && top < old.layout.height) {
      const anchor = firstAfter(old.bottoms.length, i => old.bottoms[i] > top);
      if (layout.items[anchor] && old.layout.items[anchor] && (old.photos === photos || old.photos[anchor]?.id === photos[anchor]?.id)) {
        const delta = layout.items[anchor].y - old.layout.items[anchor].y;
        if (Math.abs(delta) > 1) parent.scrollBy(0, delta);
      }
    }
    previous.current = { photos, layout, bottoms };
    updateRange();
  }, [photos, layout, bottoms, updateRange]);

  useLayoutEffect(() => {
    if (!windowed) return;
    const parent = scroll.current;
    let raf = 0;
    const schedule = () => {
      if (!raf) raf = requestAnimationFrame(() => { raf = 0; updateRange(); });
    };
    parent.addEventListener('scroll', schedule, { passive: true });
    window.addEventListener('resize', schedule);
    const observer = new ResizeObserver(schedule);
    if (parent !== window) observer.observe(parent);
    return () => {
      parent.removeEventListener('scroll', schedule);
      window.removeEventListener('resize', schedule);
      observer.disconnect();
      cancelAnimationFrame(raf);
    };
  }, [windowed, updateRange]);

  useImperativeHandle(ref, () => ({
    verticalNeighbor: (index, direction) => verticalNeighbor(layout.items, index, direction),
    scrollToIndex(index) {
      const cell = layout.items[index];
      if (!cell) return;
      const parent = scroll.current;
      const { top, height } = viewport(grid.current, parent);
      if (cell.y < top) parent.scrollBy(0, cell.y - top);
      else if (cell.y + cell.height > top + height) parent.scrollBy(0, cell.y + cell.height - top - height);
      updateRange();
    },
  }), [layout, updateRange]);

  const readImage = useCallback(img => {
    if (img.tagName !== 'IMG' || !(img.naturalWidth && img.naturalHeight)) return;
    const tile = img.closest('[data-adaptive-index]');
    if (tile?.parentElement !== grid.current) return;
    const index = Number(tile.dataset.adaptiveIndex);
    const photo = photos[index];
    if (!photo) return;
    const ratio = img.naturalWidth / img.naturalHeight;
    if (Math.abs(ratio / (measured.get(photo) ?? estimatedRatio(photo, imageVariant)) - 1) < 0.002) return;
    measured.set(photo, ratio);
    if (!frame.current) frame.current = requestAnimationFrame(() => {
      frame.current = 0;
      setRevision(value => value + 1);
    });
  }, [photos, measured, imageVariant]);

  useLayoutEffect(() => {
    for (const img of grid.current.querySelectorAll('img')) {
      if (img.complete) readImage(img);
    }
  }, [readImage]);

  const start = windowed ? range[0] : 0;
  const end = windowed ? Math.min(range[1], layout.items.length) : layout.items.length;
  const indices = [];
  if (windowed && focused !== null && focused < start && layout.items[focused]) indices.push(focused);
  for (let i = start; i < end; i++) indices.push(i);
  if (windowed && focused !== null && focused >= end && layout.items[focused]) indices.push(focused);
  return (
    <div className={`adaptive-photo-grid ${className}`} ref={grid} onLoadCapture={event => readImage(event.target)}
      onFocusCapture={event => {
        if (windowed) setFocused(Number(event.target.closest('[data-adaptive-index]')?.dataset.adaptiveIndex));
      }}
      onBlurCapture={event => { if (windowed && !event.currentTarget.contains(event.relatedTarget)) setFocused(null); }}
      style={{ width: '100%', minWidth: 0, position: 'relative', flexShrink: 0, height: layout.height, overflowAnchor: 'none' }}>
      {indices.map(index => {
        const { x, y, width: w, height: h } = layout.items[index];
        return <div key={photos[index].id ?? index} data-adaptive-index={index}
          style={{ position: 'absolute', left: x, top: y, width: w, height: h }}>
          {renderPhoto(photos[index], index)}
        </div>;
      })}
    </div>
  );
});

export default AdaptivePhotoGrid;
