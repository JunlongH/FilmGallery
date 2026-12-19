import { buildPhotoRows, PHOTO_GAP } from '../src/utils/photoRows';

const photo = (ratio: number, liked = false) => ({ ratio, liked });
type Photo = ReturnType<typeof photo>;
const ratioOf = (item: Photo) => item.ratio;
const isFeatured = (item: Photo) => item.liked;
const build = (photos: Photo[], pending = false, maxFeaturedHeight?: number) =>
  buildPhotoRows(photos, 360, ratioOf, undefined, pending, { isFeatured, maxFeaturedHeight });

it('doubles a liked landscape and fills the side in source order, at each position in a trio', () => {
  for (const ratio of [1.5, 4 / 3]) {
    for (const index of [0, 1, 2]) {
      const photos = Array.from({ length: 3 }, (_, i) => photo(ratio, i === index));
      const [row] = build(photos);
      const frames = row.frames!;
      const main = frames[index], [upper, lower] = frames.filter((_, i) => i !== index);
      expect(row.photos).toEqual(photos);
      expect(main.width).toBeCloseTo(240, 0);
      expect(main.width / main.height).toBeCloseTo(ratio);
      expect(main.x).toBeLessThan(1);
      expect(upper.x).toBeCloseTo(main.x + main.width + PHOTO_GAP);
      expect(lower.x).toBeCloseTo(upper.x);
      expect(lower.y).toBeCloseTo(upper.y + upper.height + PHOTO_GAP);
      expect(lower.y + lower.height).toBeCloseTo(main.height, 0);
    }
  }
});

it('fills two lines beside a whole liked portrait with nearby horizontal photos', () => {
  const photos = [photo(2 / 3, true), ...Array.from({ length: 4 }, () => photo(1.5))];
  const [row] = build(photos);
  const [portrait, a, b, c, d] = row.frames!;
  expect(row.photos).toEqual(photos);
  expect(portrait.height).toBeCloseTo(160, 0);
  expect(portrait.width / portrait.height).toBeCloseTo(2 / 3);
  expect(a.y).toBe(b.y);
  expect(c.y).toBe(d.y);
  expect(c.y).toBeCloseTo(a.y + a.height + PHOTO_GAP);
  expect(a.width).toBeLessThan(140);
  expect(c.x).toBeCloseTo(a.x);
  expect(d.x + d.width).toBeCloseTo(360);
  expect(build(photos, false, 90)[0].height).toBeLessThanOrEqual(90.0001);
});

it('allocates chronological fillers to consecutive likes without altering viewer indices', () => {
  for (const count of [2, 3, 4]) {
    const photos = Array.from({ length: count * 3 }, (_, i) => photo(1.5, i < count));
    const [block] = build(photos);
    const frames = block.frames!;
    expect(block.photos).toEqual(photos);
    for (let i = 0; i < count; i++) {
      const main = frames[i], a = frames[count + i * 2], b = frames[count + i * 2 + 1];
      expect(main.width).toBeCloseTo(240, 0);
      expect(main.y).toBeCloseTo(a.y);
      expect(b.y).toBeCloseTo(a.y + a.height + PHOTO_GAP);
    }
  }
});

it('keeps all-liked pairs balanced, fills ordinary rows, and honors an already sealed page', () => {
  for (const r of [2 / 3, 1, 1.5]) {
    const photos = Array.from({ length: 5 }, () => photo(r, true));
    const rows = build(photos);
    expect(rows.map(row => row.photos.length)).toEqual([2, 2, 1]);
    expect(rows[0].widths[0]).toBeCloseTo(rows[0].widths[1]);
    expect(rows[2].widths[0]).toBeLessThan(250);
  }
  const photos = Array.from({ length: 9 }, (_, i) => photo(1.5, i === 3));
  expect(build(photos).map(row => row.photos.length)).toEqual([3, 3, 3]);
  photos[3].liked = false;
  expect(build(photos)).toEqual(buildPhotoRows(photos, 360, ratioOf));
  photos[8].liked = true;
  const sealed = buildPhotoRows(photos, 360, ratioOf, p => p === photos[7] ? 'tail' : undefined, false, { isFeatured });
  expect(sealed.slice(0, -1)).toEqual(build(photos.slice(0, 8)));
  expect(sealed.at(-1)?.photos).toEqual([photos[8]]);
});

it('keeps published rows stable as dimensions and later favorites arrive', () => {
  const photos = [1.5, 2 / 3, 1.5, 1.5, 1.5, 3, 2 / 3, 1.5, 1.2, 1, 1.4, 1.5, 0.8, 1.5, 1.5, 1.5]
    .map((ratio, i) => photo(ratio, [2, 6, 7, 11].includes(i)));
  const finalRows = build(photos);
  for (let i = 1; i <= photos.length; i++) {
    const visible = build(photos.slice(0, i), true);
    expect(visible).toEqual(finalRows.slice(0, visible.length));
  }
});

it('keeps ordinary photos before a panorama in dense rows after favorite reflow', () => {
  const photos = Array.from({ length: 14 }, (_, i) => photo(i === 13 ? 3 : i === 5 ? 2 / 3 : 1.5, i === 0 || i === 5));
  const rows = build(photos);
  expect(rows.flatMap(row => row.photos)).toEqual(photos);
  expect(rows.at(-1)?.photos).toEqual([photos[13]]);
  expect(rows.slice(0, -1).every(row => row.photos.length > 1)).toBe(true);
});

it('avoids stranding an oversized ordinary tile before a panorama or a filled page', () => {
  const photos = [photo(1.5, true), photo(1.5), photo(1.5), photo(1.5)];
  for (const boundary of [true, 'fill', undefined] as const) {
    const input = boundary ? photos : [...photos, photo(3)];
    const rows = buildPhotoRows(input, 360, ratioOf, p => p === photos[3] ? boundary : undefined, false, { isFeatured });
    expect(rows.flatMap(row => row.photos)).toEqual(input);
    expect(rows.some(row => row.photos.length === 1 && row.photos[0] === photos[3] && row.widths[0] > 240)).toBe(false);
  }
});
