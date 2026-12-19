const MAX_ROW = 12;
const MAX_STACK_ROW = 5;
const WINDOW = 48;
const COMMIT = 30;

export function layoutPhotos(input, width, { targetHeight = 200, gap = 4 } = {}) {
  if (!input.length || !Number.isFinite(width) || width <= 0) return { items: [], height: 0 };
  const target = Math.min(Number.isFinite(targetHeight) && targetHeight > 0 ? targetHeight : 200, width * 0.57);
  gap = Math.min(Number.isFinite(gap) ? Math.max(0, gap) : 4, width / MAX_ROW);
  const ratios = input.map(r => Number.isFinite(r) && r > 0 ? r : 1.5);
  const count = ratios.length;
  const sums = [0], ideals = [0], squares = [0], landscapes = [0];
  for (const r of ratios) {
    const ideal = Math.log(Math.max(0.78, Math.min(1.95, Math.sqrt(1.5 / r) * (r < 0.88 ? 1.12 : 1))));
    sums.push(sums.at(-1) + r);
    ideals.push(ideals.at(-1) + ideal);
    squares.push(squares.at(-1) + ideal * ideal);
    landscapes.push(landscapes.at(-1) + Number(r >= 1));
  }
  function cost(start, end, h) {
    if (!(h > 0)) return Infinity;
    const log = Math.log(h / target);
    return (end - start) * log * log - 2 * log * (ideals[end] - ideals[start]) + squares[end] - squares[start];
  }
  function rowHeight(start, end, w) {
    return (w - (end - start - 1) * gap) / (sums[end] - sums[start]);
  }

  const items = new Array(count);
  let cursor = 0, y = 0;
  function placeRow(start, end, x, top, h) {
    for (let i = start; i < end; i++) {
      const tileWidth = ratios[i] * h;
      items[i] = { x, y: top, width: tileWidth, height: h };
      x += tileWidth + gap;
    }
  }

  while (cursor < count) {
    const first = cursor;
    const limit = Math.min(first + WINDOW, count);
    const scores = new Float64Array(limit - first + 1);
    const choices = new Array(limit - first);
    for (let i = limit - 1; i >= first; i--) {
      let best = Infinity;
      for (let end = i + 1; end <= Math.min(i + MAX_ROW, limit); end++) {
        let h = rowHeight(i, end, width);
        let whitespace = 0;
        if (end === count) {
          const natural = target * Math.exp((ideals[end] - ideals[i]) / (end - i));
          const stretchLimit = end === i + 1 && ratios[i] >= 2.4 ? 1.55 : 1.12;
          if (h > natural * stretchLimit) {
            h = natural;
            whitespace = (width - (sums[end] - sums[i]) * h - (end - i - 1) * gap) / width;
          }
        }
        const score = cost(i, end, h) + 1.6 * whitespace * whitespace + scores[end - first];
        if (score < best) {
          best = score;
          choices[i - first] = { end, height: h };
        }
      }

      function trySpan(portrait, topStart, topEnd, bottomStart, end) {
        if (ratios[portrait] >= 0.88 || landscapes[topStart] === landscapes[topEnd] ||
          landscapes[bottomStart] === landscapes[end]) return;
        const a = sums[topEnd] - sums[topStart], b = sums[end] - sums[bottomStart];
        const topGaps = (topEnd - topStart - 1) * gap, bottomGaps = (end - bottomStart - 1) * gap;
        const p = ratios[portrait];
        const sideWidth = (width - gap - p * (gap - topGaps / a - bottomGaps / b)) / (1 + p * (1 / a + 1 / b));
        const topHeight = (sideWidth - topGaps) / a, bottomHeight = (sideWidth - bottomGaps) / b;
        if (Math.min(topHeight, bottomHeight) < 0.58 * target) return;
        const height = topHeight + bottomHeight + gap;
        const score = cost(topStart, topEnd, topHeight) + cost(bottomStart, end, bottomHeight)
          + cost(portrait, portrait + 1, height) + scores[end - first];
        if (score < best) {
          best = score;
          choices[i - first] = { end, height, portrait, topStart, topEnd, bottomStart, topHeight, bottomHeight, sideWidth };
        }
      }

      if (width >= 2.6 * target) {
        for (let topCount = 1; topCount <= MAX_STACK_ROW && i + topCount + 1 < limit; topCount++) {
          const bottomStart = i + topCount + 1;
          for (let end = bottomStart + 1; end <= Math.min(bottomStart + MAX_STACK_ROW, limit); end++) {
            trySpan(i, i + 1, bottomStart, bottomStart, end);
            trySpan(i + topCount, i, i + topCount, bottomStart, end);
          }
        }
      }
      scores[i - first] = best;
    }

    const commitUntil = limit === count ? count : first + COMMIT;
    while (cursor < commitUntil) {
      const block = choices[cursor - first];
      if (block.portrait == null) {
        placeRow(cursor, block.end, 0, y, block.height);
      } else {
        const left = block.portrait === cursor;
        const portraitWidth = ratios[block.portrait] * block.height;
        const x = left ? portraitWidth + gap : 0;
        items[block.portrait] = { x: left ? 0 : block.sideWidth + gap, y, width: portraitWidth, height: block.height };
        placeRow(block.topStart, block.topEnd, x, y, block.topHeight);
        placeRow(block.bottomStart, block.end, x, y + block.topHeight + gap, block.bottomHeight);
      }
      cursor = block.end;
      y += block.height + gap;
    }
  }
  return { items, height: y - gap };
}
