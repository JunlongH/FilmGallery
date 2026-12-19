export const PHOTO_GAP = 1;
export const PHOTO_INSET = 0;

export type RowBreak = 'fill' | 'tail';
const MAX_ROW_HEIGHT = 180;

function readableShortSide(width: number) {
  return Math.min(80, width / 5);
}

function readableRowHeight(ratio: number, width: number) {
  const third = Math.max(1, width - 2 * PHOTO_GAP) / 3;
  return Math.min(MAX_ROW_HEIGHT, readableShortSide(width) / Math.min(ratio, 1), third / ratio);
}

export interface PhotoFrame {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface PhotoRow<T> {
  photos: T[];
  widths: number[];
  frames?: PhotoFrame[];
  featured?: true;
  height: number;
  start: number;
  offset: number;
}

type AnchorRow<T> = Pick<PhotoRow<T>, 'photos' | 'frames' | 'height'>;

export function anchorAt<T>(row: AnchorRow<T>, within: number) {
  const frames = row.frames;
  let index = 0;
  let bestTop = -Infinity, bestLeft = Infinity, covered = false;
  const y = Math.max(0, within);
  frames?.forEach((frame, i) => {
    if (frame.y > y) return;
    const covers = y < frame.y + frame.height;
    if (covers !== covered ? covers : frame.y > bestTop || (frame.y === bestTop && frame.x < bestLeft)) {
      index = i;
      bestTop = frame.y;
      bestLeft = frame.x;
      covered = covers;
    }
  });
  return { photo: row.photos[index], distance: within - (frames?.[index]?.y ?? 0) };
}

export function anchorOffset<T>(row: AnchorRow<T>, index: number, distance: number) {
  const frame = row.frames?.[index];
  return (frame?.y ?? 0) + Math.min(distance, Math.max(0, (frame?.height ?? row.height) - 1));
}

function portraitBlock<T>(photos: readonly T[], start: number, width: number, ratioOf: (photo: T) => number,
  breakAfter: ((photo: T) => RowBreak | boolean | undefined) | undefined, awaitingMore: boolean): PhotoFrame[] | 'pending' | null {
  const ratios: number[] = [];
  let portrait = -1;
  for (let i = start; ratios.length < 5; i++) {
    if (i === photos.length) {
      if (awaitingMore) return 'pending';
      break;
    }
    const r = ratioOf(photos[i]);
    if (!Number.isFinite(r) || r <= 0 || r === 1 || r >= 2.4) break;
    if (r < 1) {
      if (portrait >= 0) {
        const next = photos[i + 1];
        if (breakAfter?.(photos[i]) || (next !== undefined && ratioOf(next) >= 2.4)) return null;
        if (next === undefined) return awaitingMore ? 'pending' : null;
        break;
      }
      portrait = ratios.length;
    }
    ratios.push(r);
    if (ratios.length === 3 && portrait < 0) return null;
    if (breakAfter?.(photos[i])) break;
  }
  if (portrait < 0 || ratios.length < 3) return null;
  for (let count = ratios.length; count >= 3; count--) {
    const topCount = portrait || Math.ceil((count - 1) / 2);
    const bottomCount = count - 1 - topCount;
    if (bottomCount < 1 || bottomCount > 2) continue;
    const neighbours = ratios.slice(0, count).filter((_, i) => i !== portrait);
    const upper = neighbours.slice(0, topCount), lower = neighbours.slice(topCount);
    const a = upper.reduce((sum, r) => sum + r, 0), b = lower.reduce((sum, r) => sum + r, 0);
    const p = ratios[portrait];
    const side = (width - PHOTO_GAP - p * PHOTO_GAP * (1 - (upper.length - 1) / a - (lower.length - 1) / b))
      / (1 + p * (1 / a + 1 / b));
    const top = (side - (upper.length - 1) * PHOTO_GAP) / a;
    const bottom = (side - (lower.length - 1) * PHOTO_GAP) / b;
    const height = top + PHOTO_GAP + bottom;
    const portraitWidth = height * p;
    const siblingX = portrait === 0 ? portraitWidth + PHOTO_GAP : 0;
    const frames: PhotoFrame[] = [];
    for (const [row, y, h] of [[upper, 0, top], [lower, top + PHOTO_GAP, bottom]] as const) {
      let x = siblingX;
      for (const r of row) {
        frames.push({ x, y, width: r * h, height: h });
        x += r * h + PHOTO_GAP;
      }
    }
    frames.splice(portrait, 0, { x: portrait === 0 ? 0 : side + PHOTO_GAP, y: 0, width: portraitWidth, height });
    if (height <= Math.min(width, 2 * MAX_ROW_HEIGHT + PHOTO_GAP)
      && frames.every((f, i) => f.height + PHOTO_GAP >= readableRowHeight(ratios[i], width))) return frames;
  }
  return null;
}

function buildRegularRows<T>(
  photos: readonly T[],
  availableWidth: number,
  ratioOf: (photo: T) => number,
  breakAfter?: (photo: T) => RowBreak | boolean | undefined,
  awaitingMore = false,
  fillBeforeFavorite = false,
): PhotoRow<T>[] {
  const width = Math.max(1, availableWidth);
  // Pixel rounding can make a 4:3 thumbnail slightly narrower, so allow some margin.
  const target = Math.max(1, Math.min(MAX_ROW_HEIGHT, (width - 2 * PHOTO_GAP) / (3 * 1.3)));
  const rows: PhotoRow<T>[] = [];
  let start = 0, totalRatio = 0, offset = 0;
  let ratios: number[] = [];
  let fillLastPair = false;
  const landscape = (ratio: number) => ratio > 1 && ratio < 2.4;
  const twoLandscapesAndPortraits = (items: number[]) => items.length >= 3 && items.filter(landscape).length === 2
    && items.some(r => r > 0 && r < 1);
  const neighboursAfter = (index: number, limit: number) => {
    for (let n = 0; n < limit; n++) {
      if (breakAfter?.(photos[index + n])) return n;
      const candidate = photos[index + n + 1];
      if (candidate === undefined) return awaitingMore ? undefined : n;
      if (ratioOf(candidate) >= 2.4) return n;
    }
    return limit;
  };
  const finish = (fill: boolean) => {
    if (!ratios.length) return;
    if (ratios.length === 2 && Math.max(...ratios) >= 2.4 && Math.min(...ratios) < 1 && width > 2 * PHOTO_GAP) {
      const portrait = ratios[0] < 1 ? 0 : 1;
      const fit = (width - PHOTO_GAP) / totalRatio;
      const minHeight = readableRowHeight(ratios[portrait], width);
      if (fit < minHeight) {
        const widths = [0, 0];
        widths[portrait] = ratios[portrait] * minHeight;
        widths[1 - portrait] = width - PHOTO_GAP - widths[portrait];
        const frames = widths.map((w, i) => ({ x: i === 0 ? 0 : widths[0] + PHOTO_GAP,
          y: 0, width: w, height: w / ratios[i] }));
        rows.push({ photos: photos.slice(start, start + 2), widths, frames, height: minHeight, start, offset });
        offset += minHeight + PHOTO_GAP;
        start += 2;
        ratios = [];
        totalRatio = 0;
        return;
      }
    }
    while (ratios.length) {
      let count = 1, sum = ratios[0], minimum = readableRowHeight(ratios[0], width);
      for (; count < ratios.length; count++) {
        const nextMinimum = Math.max(minimum, readableRowHeight(ratios[count], width));
        if ((sum + ratios[count]) * nextMinimum + count * PHOTO_GAP > width + 0.001) break;
        sum += ratios[count];
        minimum = nextMinimum;
      }
      if (count >= 3 && count === ratios.length - 1) {
        sum -= ratios[--count];
        minimum = Math.max(...ratios.slice(0, count).map(r => readableRowHeight(r, width)));
      }
      const part = ratios.splice(0, count);
      const fit = (width - (count - 1) * PHOTO_GAP) / sum;
      const stretch = (fill || ratios.length > 0) && (count > 1 || part[0] >= 1);
      const height = stretch ? fit : Math.min(fit, Math.max(target, minimum));
      rows.push({ photos: photos.slice(start, start + count), widths: part.map(r => r * height), height, start, offset });
      offset += height + PHOTO_GAP;
      start += count;
    }
    totalRatio = 0;
  };
  for (let i = 0; i < photos.length; i++) {
    if (!ratios.length) {
      const frames = portraitBlock(photos, i, width, ratioOf, breakAfter, awaitingMore);
      if (frames === 'pending') return rows;
      if (frames) {
        const height = Math.max(...frames.map(frame => frame.y + frame.height));
        rows.push({ photos: photos.slice(start, start + frames.length), widths: frames.map(frame => frame.width),
          frames, height, start, offset });
        start += frames.length;
        offset += height + PHOTO_GAP;
        i = start - 1;
        continue;
      }
    }
    const photo = photos[i];
    const boundary = breakAfter?.(photo);
    const raw = ratioOf(photo);
    const ratio = Number.isFinite(raw) && raw > 0 ? raw : 1;
    if (width <= ratios.length * PHOTO_GAP) finish(true);
    const next = photos[i + 1];
    if (ratios.length >= 2 && !boundary && next !== undefined) {
      const withCurrent = [...ratios, ratio];
      const nextRatio = ratioOf(next);
      const portraitAfterThreeLandscapes = withCurrent.filter(landscape).length === 3 && nextRatio > 0 && nextRatio < 1;
      if (withCurrent.length === 3 && withCurrent.every(landscape) && landscape(nextRatio) && !breakAfter?.(next)) {
        const afterFourth = photos[i + 2];
        if (afterFourth === undefined && awaitingMore) return rows;
        if (afterFourth !== undefined && ratioOf(afterFourth) >= 2.4) {
          finish(true);
          fillLastPair = true;
        }
      } else if (portraitAfterThreeLandscapes || (withCurrent.length === 3 && twoLandscapesAndPortraits(withCurrent) && landscape(nextRatio))) {
        const following = neighboursAfter(i + 1, portraitAfterThreeLandscapes ? 2 : 1);
        if (following === undefined) return rows;
        if (following === 0 || (portraitAfterThreeLandscapes && following === 1)) {
          finish(true);
          fillLastPair = following === 0;
        }
      }
    }
    // Keep panoramas on their own unless doing so would strand a very narrow
    // photo between panoramas. In that case both can share one full-width row.
    if (ratio >= 2.4 && (totalRatio * target >= width * 0.5 || (ratios.length === 1 && ratios[0] >= 1))) finish(true);
    ratios.push(ratio);
    totalRatio += ratio;
    const available = width - (ratios.length - 1) * PHOTO_GAP;
    const threeLandscapes = ratios.length >= 3 && ratios.filter(landscape).length >= 3;
    if (fillLastPair && ratios.length === 2) {
      finish(true);
      fillLastPair = false;
    } else if (ratio >= 2.4) {
      if (awaitingMore && !boundary && next === undefined) return rows;
      // A page can end directly after a panorama and one portrait. Keep that
      // portrait beside the panorama instead of stretching it to screen width.
      const nextBreak = next !== undefined && breakAfter?.(next);
      const joinLastPortrait = !boundary && next !== undefined && ratioOf(next) < 1
        && (nextBreak === 'fill' || nextBreak === true);
      if (!joinLastPortrait) finish(true);
    } else if (twoLandscapesAndPortraits(ratios) || threeLandscapes
      || totalRatio * target >= available - 0.001) {
      // A small portrait immediately before a panorama can usually share this
      // row. Two-photo lookahead leaves already closed pages untouched.
      const afterNext = photos[i + 2];
      const nextRatio = next === undefined ? 0 : ratioOf(next);
      const fitWithNext = (available - PHOTO_GAP) / (totalRatio + nextRatio);
      const canJoin = !threeLandscapes && nextRatio > 0 && nextRatio < 1 && fitWithNext >= 0.63 * target;
      const nextEndsSegment = next !== undefined && (breakAfter?.(next)
        || (afterNext === undefined ? !awaitingMore : ratioOf(afterNext) >= 2.4));
      const keepPortrait = !boundary && canJoin && nextEndsSegment;
      if (awaitingMore && !boundary && (next === undefined || (canJoin && afterNext === undefined))) return rows;
      if (!keepPortrait) finish(true);
    } else if (ratios.length >= 6 || boundary) finish(boundary !== 'tail');
  }
  if (!awaitingMore) finish(fillBeforeFavorite && ratios.length > 1);
  return rows;
}

export interface FeaturedPhotoOptions<T> {
  isFeatured: (photo: T) => boolean;
  maxFeaturedHeight?: number;
}

type Tile = { index: number; ratio: number };
type Band = { frames: PhotoFrame[]; indices: number[]; height: number; cost: number };

function sideBand(main: Tile, side: Tile[], width: number, limit: number): Band {
  const featuredWidth = (width * 2 - PHOTO_GAP) / 3;
  const height = Math.min(limit, featuredWidth / (main.ratio > 1 ? main.ratio : 1.5));
  const mainWidth = main.ratio * height;
  if (!side.length) {
    return { frames: [{ x: (width - mainWidth) / 2, y: 0, width: mainWidth, height }],
      indices: [main.index], height, cost: 1 - mainWidth / width };
  }
  const available = Math.max(0.1, width - mainWidth - PHOTO_GAP);
  let best: Band | undefined;
  for (let split = 1; split <= side.length; split++) {
    const lines = [side.slice(0, split), side.slice(split)].filter(line => line.length);
    if (lines.some(line => line.length > 3)) continue;
    const sums = lines.map(line => line.reduce((sum, tile) => sum + tile.ratio, 0));
    const gaps = lines.map(line => (line.length - 1) * PHOTO_GAP);
    const verticalGap = (lines.length - 1) * PHOTO_GAP;
    const slope = sums.reduce((sum, r) => sum + 1 / r, 0);
    const inset = gaps.reduce((sum, gap, i) => sum + gap / sums[i], 0);
    const maxTileWidth = width * 0.48;
    const tileLimit = Math.min(...lines.map((line, i) => gaps[i] + maxTileWidth * sums[i] / Math.max(...line.map(t => t.ratio))));
    const sideWidth = Math.min(available, tileLimit, (Math.min(limit, height * 1.06) - verticalGap + inset) / slope);
    if (gaps.some(gap => sideWidth <= gap)) continue;
    const heights = sums.map((r, i) => (sideWidth - gaps[i]) / r);
    const sideHeight = heights.reduce((a, b) => a + b, verticalGap);
    const bandHeight = Math.max(height, sideHeight);
    const left = (width - mainWidth - PHOTO_GAP - sideWidth) / 2;
    const frames = [{ x: left, y: 0, width: mainWidth, height }];
    let y = 0;
    lines.forEach((line, i) => {
      let x = left + mainWidth + PHOTO_GAP;
      for (const tile of line) {
        const w = tile.ratio * heights[i];
        frames.push({ x, y, width: w, height: heights[i] });
        x += w + PHOTO_GAP;
      }
      y += heights[i] + PHOTO_GAP;
    });
    const covered = frames.reduce((sum, f) => sum + f.width * f.height, 0) / (width * bandHeight);
    const smallest = Math.min(...frames.slice(1).map(f => Math.min(f.width, f.height)));
    if (smallest < readableShortSide(width) - 0.001) continue;
    const longest = Math.max(...frames.slice(1).map(f => Math.max(f.width, f.height)));
    const cost = 1 - covered + Math.max(0, longest / width - 0.42);
    if (!best || cost < best.cost) best = { frames, height: bandHeight, cost, indices: [main.index, ...side.map(t => t.index)] };
  }
  return best ?? { frames: [], height: 0, cost: Infinity, indices: [] };
}

function favoriteBand(main: Tile, neighbors: Tile[], width: number, limit: number): Band {
  let best = sideBand(main, neighbors, width, limit);
  if (neighbors.length < 2 || best.cost <= 0.08) return best;
  for (let start = 0; start < neighbors.length; start++) {
    for (let count = 1; count <= Math.min(4, neighbors.length - start); count++) {
      if (count === neighbors.length) continue;
      const below = neighbors.slice(start, start + count);
      const sum = below.reduce((total, t) => total + t.ratio, 0);
      const gaps = (count - 1) * PHOTO_GAP;
      const height = Math.min(limit, MAX_ROW_HEIGHT, (width - gaps) / sum,
        count === 1 ? width * 0.48 / sum : Infinity);
      if (below.some(t => Math.min(height, height * t.ratio) < readableShortSide(width))) continue;
      const upper = sideBand(main, [...neighbors.slice(0, start), ...neighbors.slice(start + count)], width, limit);
      if (!Number.isFinite(upper.cost)) continue;
      const totalHeight = upper.height + PHOTO_GAP + height;
      const empty = 1 - sum * height / width;
      const cost = (upper.cost * upper.height + empty * height) / totalHeight + 0.08;
      if (cost >= best.cost) continue;
      let x = (width - gaps - sum * height) / 2;
      const lower = below.map(t => {
        const frame = { x, y: upper.height + PHOTO_GAP, width: t.ratio * height, height };
        x += frame.width + PHOTO_GAP;
        return frame;
      });
      best = { frames: [...upper.frames, ...lower], indices: [...upper.indices, ...below.map(t => t.index)],
        height: totalHeight, cost };
    }
  }
  return best;
}

function favoriteFrames(tiles: Tile[], likes: number[], width: number, limit: number, fillEnd: boolean): PhotoFrame[] {
  const first = likes[0], second = likes[1];
  let anchors = 1;
  while (anchors < Math.min(4, likes.length) && likes[anchors] - likes[anchors - 1] <= 2) anchors++;
  const fillers = tiles.slice(0, likes[anchors] ?? tiles.length).filter(t => !likes.includes(t.index));
  type Plan = { cost: number; bands: Band[] };
  let plans = new Map<number, Plan>([[0, { cost: 0, bands: [] }]]);
  for (const anchor of likes.slice(0, anchors)) {
    const next = new Map<number, Plan>();
    for (const [used, plan] of plans) {
      for (let n = 1; n <= Math.min(6, fillers.length - used); n++) {
        const band = favoriteBand(tiles[anchor], fillers.slice(used, used + n), width, limit);
        const cost = plan.cost + band.cost;
        if (cost < (next.get(used + n)?.cost ?? Infinity)) next.set(used + n, { cost, bands: [...plan.bands, band] });
      }
    }
    plans = next;
  }
  let best: Band[] = [], bestCost = Infinity;
  const needed = likes[anchors - 1] - (anchors - 1);
  for (const [used, plan] of plans) {
    const stranded = fillEnd && used + anchors === tiles.length - 1 && !likes.includes(tiles.length - 1);
    const cost = plan.cost + (stranded ? 0.75 : 0);
    if (used >= needed && cost < bestCost) { best = plan.bands; bestCost = cost; }
  }
  if (!best.length) {
    const beforeNextLike = fillers.filter(t => t.index < (second ?? Infinity));
    for (let count = Math.max(first, 1); count <= Math.min(beforeNextLike.length, 6); count++) {
      const band = favoriteBand(tiles[first], beforeNextLike.slice(0, count), width, limit);
      if (band.cost < bestCost) { bestCost = band.cost; best = [band]; }
    }
  }
  if (!best.length && first === 0 && second === 1) {
    const sum = tiles[0].ratio + tiles[1].ratio;
    const h = Math.min(limit, width * 4 / 9, (width - PHOTO_GAP) / sum);
    let x = (width - h * sum - PHOTO_GAP) / 2;
    return tiles.slice(0, 2).map(t => {
      const frame = { x, y: 0, width: h * t.ratio, height: h };
      x += frame.width + PHOTO_GAP;
      return frame;
    });
  }
  if (!best.length && first > 0) return [];
  if (!best.length) best = [favoriteBand(tiles[first], [], width, limit)];
  const frames: PhotoFrame[] = [];
  let top = 0;
  for (const band of best) {
    band.frames.forEach((frame, i) => { frames[band.indices[i]] = { ...frame, y: frame.y + top }; });
    top += band.height + PHOTO_GAP;
  }
  return frames;
}

export function buildPhotoRows<T>(
  photos: readonly T[],
  availableWidth: number,
  ratioOf: (photo: T) => number,
  breakAfter?: (photo: T) => RowBreak | boolean | undefined,
  awaitingMore = false,
  options?: FeaturedPhotoOptions<T>,
): PhotoRow<T>[] {
  if (!options || !photos.some(options.isFeatured)) return buildRegularRows(photos, availableWidth, ratioOf, breakAfter, awaitingMore);
  const width = Math.max(1, availableWidth);
  const limit = Math.max(1, options.maxFeaturedHeight ?? Infinity);
  const rows: PhotoRow<T>[] = [];
  let start = 0, offset = 0;
  const append = (row: PhotoRow<T>) => {
    rows.push({ ...row, start, offset });
    start += row.photos.length;
    offset += row.height + PHOTO_GAP;
  };
  while (start < photos.length) {
    let favorite = start;
    while (favorite < photos.length && !options.isFeatured(photos[favorite])) favorite++;
    if (favorite > start) {
      const rest = favorite === photos.length;
      const before = photos.slice(start, favorite);
      const ordinary = buildRegularRows(before, width, ratioOf, breakAfter, rest && awaitingMore, !rest);
      const tail = ordinary[ordinary.length - 1];
      if (!rest && tail && tail.photos.length <= 2 && ratioOf(photos[favorite]) < 2.4
          && tail.photos.every(p => ratioOf(p) < 2.4 && !breakAfter?.(p))) ordinary.pop();
      for (const row of ordinary) {
        const aloneAfterFavorite = rows.at(-1)?.featured && row.photos.length === 1
          && ratioOf(row.photos[0]) < 2.4 && row.widths[0] >= width - PHOTO_GAP;
        append(aloneAfterFavorite ? buildRegularRows(row.photos, width, ratioOf)[0] : row);
      }
      if (rest) break;
    }
    const tiles: Tile[] = [], likes: number[] = [];
    const windowSize = 12;
    let closed = false, fillEnd = false;
    for (let i = start; i < photos.length && tiles.length < windowSize; i++) {
      const raw = ratioOf(photos[i]);
      if (raw >= 2.4 && i !== start) { closed = true; fillEnd = true; break; }
      if (options.isFeatured(photos[i])) likes.push(tiles.length);
      tiles.push({ index: tiles.length, ratio: Number.isFinite(raw) && raw > 0 ? raw : 1 });
      const boundary = breakAfter?.(photos[i]);
      if (raw >= 2.4 || boundary) { closed = true; fillEnd = boundary === true || boundary === 'fill'; break; }
    }
    if (awaitingMore && !closed && tiles.length < windowSize) break;
    if (tiles[0].ratio >= 2.4 || width < 8 || limit < 4) {
      append(buildRegularRows([photos[start]], width, ratioOf)[0]);
      continue;
    }
    const frames = favoriteFrames(tiles, likes, width, limit, fillEnd);
    if (!frames.length) {
      buildRegularRows(photos.slice(start, favorite), width, ratioOf).forEach(append);
      continue;
    }
    append({ photos: photos.slice(start, start + frames.length), widths: frames.map(f => f.width), frames,
      height: Math.max(...frames.map(f => f.y + f.height)), featured: true, start, offset });
  }
  return rows;
}
