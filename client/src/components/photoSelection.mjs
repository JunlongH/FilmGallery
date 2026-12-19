const sameSet = (a, b) => a === b || (a.size === b.size && [...a].every(id => b.has(id)));

export function selectPhoto(photos, selection, index, anchor, extend, startIndex = index) {
  const photo = photos[index];
  if (!photo) return { selection, anchor };
  if (extend) {
    const valid = anchor && selection.has(anchor.id) && sameSet(selection, anchor.expected) && photos.some(item => item.id === anchor.id);
    let nextAnchor = valid ? anchor : null;
    if (!nextAnchor && startIndex !== index && photos[startIndex]) {
      const base = new Set(selection);
      const id = photos[startIndex].id;
      base.delete(id);
      nextAnchor = { id, base };
    }
    if (nextAnchor) {
      const next = new Set(nextAnchor.base);
      const anchorIndex = photos.findIndex(item => item.id === nextAnchor.id);
      for (let i = Math.min(anchorIndex, index); i <= Math.max(anchorIndex, index); i++) next.add(photos[i].id);
      return { selection: next, anchor: { ...nextAnchor, expected: next } };
    }
  }
  const next = new Set(selection);
  if (next.has(photo.id)) next.delete(photo.id);
  else next.add(photo.id);
  const base = new Set(next);
  base.delete(photo.id);
  return { selection: next, anchor: { id: photo.id, base, expected: next } };
}
