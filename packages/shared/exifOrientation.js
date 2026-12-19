'use strict';

// Offsets are relative to the supplied byte view (an IPC payload can be a slice).
function findOrientationInTiff(view, start, end) {
  if (end - start < 8) return null;
  const endian = view.getUint16(start);
  if (endian !== 0x4949 && endian !== 0x4d4d) return null;
  const little = endian === 0x4949;
  if (view.getUint16(start + 2, little) !== 42) return null;
  const directory = start + view.getUint32(start + 4, little);
  if (directory < start + 8 || directory + 2 > end) return null;
  const count = view.getUint16(directory, little);
  for (let i = 0; i < count; i++) {
    const entry = directory + 2 + i * 12;
    if (entry + 12 > end) break;
    if (view.getUint16(entry, little) !== 0x112 || view.getUint16(entry + 2, little) !== 3 ||
        view.getUint32(entry + 4, little) !== 1) continue;
    const offset = entry + 8;
    const value = view.getUint16(offset, little);
    if (value >= 1 && value <= 8) return { value, offset, little };
  }
  return null;
}

function findExifOrientation(buffer) {
  const view = ArrayBuffer.isView(buffer)
    ? new DataView(buffer.buffer, buffer.byteOffset, buffer.byteLength)
    : new DataView(buffer);
  const end = view.byteLength;
  if (end < 2) return null;
  if (view.getUint16(0) !== 0xffd8) return findOrientationInTiff(view, 0, end);
  let pos = 2;
  while (pos + 1 < end && view.getUint8(pos++) === 0xff) {
    while (pos < end && view.getUint8(pos) === 0xff) pos++;
    if (pos >= end) break;
    const marker = view.getUint8(pos++);
    if (marker === 0xda || marker === 0xd9 || pos + 2 > end) break;
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue;
    const length = view.getUint16(pos);
    if (length < 2 || pos + length > end) break;
    if (marker === 0xe1 && length >= 8 && view.getUint32(pos + 2) === 0x45786966 &&
        view.getUint16(pos + 6) === 0) {
      const tag = findOrientationInTiff(view, pos + 8, pos + length);
      if (tag) return tag;
    }
    pos += length;
  }
  return null;
}

function getExifOrientation(buffer) {
  return findExifOrientation(buffer)?.value ?? -1;
}

// The edit recipe refers to stored pixel coordinates, including mirrored JPEGs.
// Only the decoder's Blob has its inline EXIF SHORT replaced.
function storedJpegParts(bytes) {
  if (bytes[0] !== 0xff || bytes[1] !== 0xd8) return null;
  const tag = findExifOrientation(bytes);
  if (!tag || tag.value === 1) return [bytes];
  const identity = Uint8Array.from(tag.little ? [1, 0] : [0, 1]);
  return [bytes.subarray(0, tag.offset), identity, bytes.subarray(tag.offset + 2)];
}

module.exports = { findExifOrientation, getExifOrientation, storedJpegParts };
