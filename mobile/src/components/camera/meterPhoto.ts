type ReadBytes = (offset: number, length: number) => Promise<Uint8Array>;
type Exif = Record<string, any>;

function readTiff(bytes: Uint8Array): Exif | null {
  if (bytes.length < 14 || String.fromCharCode(...bytes.subarray(0, 6)) !== 'Exif\0\0') return null;
  const data = new DataView(bytes.buffer, bytes.byteOffset + 6, bytes.byteLength - 6);
  const byteOrder = data.getUint16(0);
  const little = byteOrder === 0x4949;
  if ((!little && byteOrder !== 0x4d4d) || data.getUint16(2, little) !== 42) return null;
  const u16 = (p: number) => data.getUint16(p, little);
  const u32 = (p: number) => data.getUint32(p, little);
  const fields: Exif = {};
  function entries(offset: number) {
    const n = u16(offset);
    if (offset + 2 + n * 12 > data.byteLength) throw new RangeError('Incomplete EXIF directory');
    return Array.from({ length: n }, (_, i) => offset + 2 + i * 12);
  }
  const pointer = entries(u32(4)).find(p => u16(p) === 0x8769 && u16(p + 2) === 4);
  if (pointer === undefined) return null;
  for (const p of entries(u32(pointer + 8))) {
    const tag = u16(p);
    const type = u16(p + 2);
    const count = u32(p + 4);
    if (tag === 0x8827 && type === 3 && count > 0) {
      fields.ISOSpeedRatings = u16(count > 2 ? u32(p + 8) : p + 8);
    }
    const key = tag === 0x829a ? 'ExposureTime' : tag === 0x829d ? 'FNumber' : tag === 0x9202 ? 'ApertureValue' : null;
    if (key && type === 5 && count === 1) {
      const value = u32(p + 8);
      const denominator = u32(value + 4);
      if (denominator) fields[key] = u32(value) / denominator;
    }
  }
  return fields;
}

export async function readJpegExif(read: ReadBytes): Promise<Exif | null> {
  let start = 0;
  let chunk = await read(0, 65536);
  const slice = async (at: number, length: number) => {
    if (at < start || at + length > start + chunk.length) {
      chunk = await read(at, Math.max(length, 65536));
      start = at;
    }
    return chunk.subarray(at - start, at - start + length);
  };
  if (chunk[0] !== 0xff || chunk[1] !== 0xd8) return null;
  for (let at = 2; ; ) {
    const head = await slice(at, 4);
    if (head.length < 4 || head[0] !== 0xff || head[1] === 0xda || head[1] === 0xd9) return null;
    if (head[1] === 0xff) { at++; continue; }
    const length = head[2] * 256 + head[3];
    if (length < 2) return null;
    if (head[1] === 0xe1) {
      const fields = readTiff(await slice(at + 4, length - 2));
      if (fields) return fields;
    }
    at += 2 + length;
  }
}

export function exposureFromExif(exif?: Exif | null) {
  if (!exif) return null;
  const isoValue = exif.ISOSpeedRatings ?? exif.ISO ?? exif.ISOSpeedRating;
  const iso = Number(Array.isArray(isoValue) ? isoValue[0] : isoValue);
  const shutterSpeed = Number(exif.ExposureTime);
  const aperture = Number(exif.FNumber) > 0 ? Number(exif.FNumber) :
    exif.ApertureValue != null ? 2 ** (Number(exif.ApertureValue) / 2) : NaN;
  if (![iso, shutterSpeed, aperture].every(v => Number.isFinite(v) && v > 0)) return null;
  const ev = Math.log2((aperture ** 2 / shutterSpeed) * (100 / iso));
  return Number.isFinite(ev) ? { ev, iso, shutterSpeed, aperture } : null;
}
