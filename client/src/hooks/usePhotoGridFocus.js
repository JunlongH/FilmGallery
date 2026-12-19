import { useCallback, useRef } from 'react';

export default function usePhotoGridFocus() {
  const thumbnails = useRef(new Map());
  const groups = useRef(new Map());
  const pending = useRef(null);

  const setThumbnail = useCallback((id, node) => {
    if (!node) {
      thumbnails.current.delete(id);
      return;
    }
    thumbnails.current.set(id, node);
    if (pending.current === id) {
      pending.current = null;
      node.focus({ preventScroll: true });
    }
  }, []);

  const setGrid = useCallback((key, photos, grid) => {
    if (grid) groups.current.set(key, { photos, grid });
    else groups.current.delete(key);
  }, []);

  const restoreFocus = useCallback((lastId, openedId) => {
    pending.current = null;
    for (const id of new Set([lastId, openedId])) {
      if (id == null) continue;
      const node = thumbnails.current.get(id);
      if (node) {
        if (id !== openedId) node.scrollIntoView({ block: 'nearest', inline: 'nearest' });
        node.focus({ preventScroll: true });
        return;
      }
      for (const { photos, grid } of groups.current.values()) {
        const index = photos.findIndex(photo => photo.id === id);
        if (index < 0) continue;
        pending.current = id;
        grid.scrollToIndex(index);
        return;
      }
    }
  }, []);

  return { setThumbnail, setGrid, restoreFocus };
}
